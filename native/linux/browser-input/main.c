// browser-input — Linux X11 OS-level mouse/keyboard driver for Browser Agent.
//
// Mirrors the macOS Swift helper: newline-delimited JSON on stdin,
// newline-delimited JSON responses on stdout. Same op protocol, same
// response shape — os.js needs no structural changes.
//
// The guard (same contract as the macOS helper): every op that sends input
// takes an optional "pid", the process the input is meant for. When it is given
// the driver checks, immediately before the events go out, that the active
// window belongs to that process and — for a click, a button press or a scroll —
// that the window under the pointer does too. If not, nothing (further) is sent
// and the reply is ok:false with a "code" ("not-frontmost", "not-over-window",
// "pointer-moved") and data.done = how much had already gone out. click and the
// scroll ops take "x"/"y": the pointer is put there first if it is elsewhere.
//
// Requires: an X11 session with the XTEST and XScreenSaver extensions. Wayland
// sessions are not supported, Xwayland included.
// Link:     cc main.c -O2 -o browser-input $(pkg-config --cflags --libs x11 xtst xscrnsaver)
//
// The one non-trivial op is `type`: X11 has no "inject literal character"
// primitive, so we temporarily remap a spare keycode to the target codepoint's
// keysym (XK_Unicode prefix 0x01000000), send key down/up, then restore. This
// types any Unicode regardless of the current keyboard layout.
//
// Ops implemented (same contract as macos/browser-input/main.swift):
//   ping, pos, axtrusted, frontapp, raise
//   move, click, down, up
//   type, key, scroll, scrollGesture
//   idle, version
// (webarea and keycode are macOS-only: the page's position on screen is derived
// from the window bounds here, and keys already go through X keysyms.)

#define _POSIX_C_SOURCE 200809L   // getline, clock_gettime, nanosleep

#include <stdio.h>
#include <stdlib.h>
#include <sys/types.h>
#include <string.h>
#include <math.h>
#include <time.h>
#include <unistd.h>
#include <ctype.h>
#include <X11/Xlib.h>
#include <X11/Xatom.h>
#include <X11/Xutil.h>      // XClassHint, XGetClassHint, XFetchName
#include <X11/keysym.h>
#include <X11/extensions/XTest.h>
#include <X11/extensions/scrnsaver.h>

// Driver build version. Bump whenever the driver's input behavior changes. Kept
// in lockstep with EXPECTED_DRIVER_VERSION in lib/preflight.js and DRIVER_VERSION
// in the macOS main.swift; preflight rebuilds an outdated binary so a `git pull`
// that updates this source reaches the running driver.
//
//   3: input ops take "pid" (the guard) and click/scroll take x/y; replies are
//      properly escaped JSON; type reports how far it got; line breaks are the
//      Return key; text of any length; horizontal scroll goes the way asked.
#define DRIVER_VERSION 3

// ─── Minimal JSON parser ──────────────────────────────────────────────────────
// We only need: get string by key, get number by key, get string-array by key.
// Full-blown deps are out of scope for a tiny native helper; this is enough.

// Returns a pointer into `json` at the first char of the value for `key`,
// or NULL if not found. Handles one level of nesting only (flat object).
//
// A bare strstr for "key" is not enough: the same quoted token can appear as a
// *value* earlier in the object (e.g. {"op":"key","key":"a"} — the first "key"
// is op's value), and matching that would read the wrong field. So we require
// the match to sit in key position: immediately followed (after whitespace) by
// a ':'. If it isn't, we keep scanning for the next occurrence.
static const char *json_find(const char *json, const char *key) {
    char needle[256];
    snprintf(needle, sizeof(needle), "\"%s\"", key);
    size_t nlen = strlen(needle);
    const char *p = json;
    while ((p = strstr(p, needle)) != NULL) {
        const char *q = p + nlen;
        while (*q == ' ' || *q == '\t' || *q == '\n' || *q == '\r') q++;
        if (*q == ':') {
            q++;
            while (*q == ' ' || *q == '\t' || *q == '\n' || *q == '\r') q++;
            return *q ? q : NULL;
        }
        p += nlen;   // matched a value, not a key — keep searching
    }
    return NULL;
}

// Append one Unicode code point to `out` as UTF-8. Returns bytes written (0 if
// it does not fit; `out` always keeps room for the terminator).
static size_t put_utf8(char *out, size_t room, unsigned int cp) {
    if (cp < 0x80) {
        if (room < 2) return 0;
        out[0] = (char)cp; return 1;
    } else if (cp < 0x800) {
        if (room < 3) return 0;
        out[0] = (char)(0xC0 | (cp >> 6)); out[1] = (char)(0x80 | (cp & 0x3F)); return 2;
    } else if (cp < 0x10000) {
        if (room < 4) return 0;
        out[0] = (char)(0xE0 | (cp >> 12)); out[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
        out[2] = (char)(0x80 | (cp & 0x3F)); return 3;
    }
    if (room < 5) return 0;
    out[0] = (char)(0xF0 | (cp >> 18)); out[1] = (char)(0x80 | ((cp >> 12) & 0x3F));
    out[2] = (char)(0x80 | ((cp >> 6) & 0x3F)); out[3] = (char)(0x80 | (cp & 0x3F)); return 4;
}

// Read the four hex digits of a \uXXXX escape. Returns 1 on success.
static int hex4(const char *p, unsigned int *out) {
    unsigned int v = 0;
    for (int i = 0; i < 4; i++) {
        char c = p[i];
        v <<= 4;
        if (c >= '0' && c <= '9') v |= (unsigned int)(c - '0');
        else if (c >= 'a' && c <= 'f') v |= (unsigned int)(c - 'a' + 10);
        else if (c >= 'A' && c <= 'F') v |= (unsigned int)(c - 'A' + 10);
        else return 0;
    }
    *out = v;
    return 1;
}

// Extract a string value into `out` (max `outlen`), undoing every JSON escape
// (\n \t \r \b \f \/ \" \\ and \uXXXX, surrogate pairs included — JSON.stringify
// writes control characters as \u00XX). Returns 1 on success, 0 if the key is
// missing or the value does not fit.
static int json_str(const char *json, const char *key, char *out, size_t outlen) {
    const char *v = json_find(json, key);
    if (!v || *v != '"' || outlen == 0) return 0;
    v++;
    size_t i = 0;
    while (*v && *v != '"') {
        unsigned int cp;
        if (*v == '\\') {
            v++;
            switch (*v) {
                case 'n': cp = '\n'; break;
                case 't': cp = '\t'; break;
                case 'r': cp = '\r'; break;
                case 'b': cp = '\b'; break;
                case 'f': cp = '\f'; break;
                case 'u': {
                    if (!hex4(v + 1, &cp)) return 0;
                    v += 4;
                    // A high surrogate followed by an escaped low one is a single
                    // code point above U+FFFF.
                    unsigned int lo;
                    if (cp >= 0xD800 && cp <= 0xDBFF && v[1] == '\\' && v[2] == 'u' && hex4(v + 3, &lo)
                        && lo >= 0xDC00 && lo <= 0xDFFF) {
                        cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                        v += 6;
                    } else if (cp >= 0xD800 && cp <= 0xDFFF) {
                        cp = 0xFFFD;   // a lone surrogate is not a character
                    }
                    break;
                }
                case '\0': return 0;
                default:  cp = (unsigned char)*v; break;   // \" \\ \/
            }
            size_t n = put_utf8(out + i, outlen - i, cp);
            if (!n) return 0;
            i += n;
        } else {
            if (i + 1 >= outlen) return 0;
            out[i++] = *v;
        }
        v++;
    }
    out[i] = '\0';
    return 1;
}

// Extract a double. Returns 1 on success.
static int json_num(const char *json, const char *key, double *out) {
    const char *v = json_find(json, key);
    if (!v) return 0;
    char *end;
    double d = strtod(v, &end);
    if (end == v) return 0;
    *out = d;
    return 1;
}

// Extract an int. Returns 1 on success.
static int json_int(const char *json, const char *key, int *out) {
    double d;
    if (!json_num(json, key, &d)) return 0;
    *out = (int)d;
    return 1;
}

// Collect string values from a JSON array for `key` into `arr` (max `max`).
// Returns count found.
static int json_strarray(const char *json, const char *key, char arr[][64], int max) {
    const char *v = json_find(json, key);
    if (!v || *v != '[') return 0;
    v++;
    int n = 0;
    while (*v && *v != ']' && n < max) {
        while (*v && (*v == ' ' || *v == ',')) v++;
        if (*v == '"') {
            v++;
            int i = 0;
            while (*v && *v != '"' && i < 63) arr[n][i++] = *v++;
            arr[n][i] = '\0';
            if (*v == '"') v++;
            n++;
        } else if (*v == ']') {
            break;
        } else {
            v++;
        }
    }
    return n;
}

// ─── JSON output ─────────────────────────────────────────────────────────────

// Write `text` as the inside of a JSON string. Everything that comes from
// outside this program goes through here — a window title, an app class, the
// request id, an error message — because any of them may hold a quote, a
// backslash or a control character. (Unescaped, a page title with a quote in it
// broke the reply to `frontapp`, and a crafted title could have forged it.)
static void put_json_string(FILE *f, const char *text) {
    for (const unsigned char *p = (const unsigned char *)text; *p; p++) {
        switch (*p) {
            case '"':  fputs("\\\"", f); break;
            case '\\': fputs("\\\\", f); break;
            case '\n': fputs("\\n", f);  break;
            case '\r': fputs("\\r", f);  break;
            case '\t': fputs("\\t", f);  break;
            default:
                if (*p < 0x20) fprintf(f, "\\u%04x", *p);
                else fputc(*p, f);
        }
    }
}

static void write_head(const char *id, int ok) {
    fputs("{\"id\":\"", stdout);
    put_json_string(stdout, id);
    fputs(ok ? "\",\"ok\":true" : "\",\"ok\":false", stdout);
}

static void write_ok(const char *id, const char *body) {
    // body is pre-formatted key:value pairs (without outer braces), may be "".
    // Callers build it from numbers and literals only; strings go through
    // write_ok_front below.
    write_head(id, 1);
    printf(",\"data\":{%s}}\n", body ? body : "");
    fflush(stdout);
}

static void write_fail(const char *id, const char *msg) {
    write_head(id, 0);
    fputs(",\"error\":\"", stdout);
    put_json_string(stdout, msg);
    fputs("\"}\n", stdout);
    fflush(stdout);
}

// A refusal by the guard: why (code + message), how much of the op had already
// gone out, and optional extra data fields (pre-formatted, numbers only).
static void write_refusal(const char *id, const char *code, const char *msg,
                          double done, const char *extra) {
    write_head(id, 0);
    fputs(",\"error\":\"", stdout);
    put_json_string(stdout, msg);
    fputs("\",\"code\":\"", stdout);
    put_json_string(stdout, code);
    printf("\",\"data\":{\"done\":%g%s%s}}\n", done, (extra && *extra) ? "," : "", extra ? extra : "");
    fflush(stdout);
}

// ─── Timing helpers ───────────────────────────────────────────────────────────

static void sleep_ms(int ms) {
    if (ms <= 0) return;
    struct timespec ts = { ms / 1000, (long)(ms % 1000) * 1000000L };
    nanosleep(&ts, NULL);
}

// Monotonic clock in seconds (same role as Swift's monoNowSecs).
static double mono_now(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
}

// Random double in [lo, hi).
static double randf(double lo, double hi) {
    return lo + (hi - lo) * ((double)rand() / ((double)RAND_MAX + 1.0));
}

// ─── Global state ─────────────────────────────────────────────────────────────

static Display *dpy = NULL;
static int      screen_num = 0;
static Window   root = None;

// Mirrors Swift's leftButtonDown: while held, XTEST auto-sends MotionNotify
// as a drag (no distinction needed at the X11 level — we track it only to
// replicate the helper's gate logic for clarity).
static int left_button_down = 0;

// Timestamp of last event WE injected (for idle self-subtraction, same as
// Swift's lastSelfInputMono / markSelfInput).
static double last_self_input = 0.0;
static void mark_self_input(void) { last_self_input = mono_now(); }

// ─── Mouse ────────────────────────────────────────────────────────────────────

static void get_cursor_pos(int *x, int *y) {
    Window child;
    int rx, ry, wx, wy;
    unsigned int mask;
    XQueryPointer(dpy, root, &root, &child, &rx, &ry, &wx, &wy, &mask);
    *x = rx; *y = ry;
}

// Bézier ease-in-out — exact same formula as main.swift:180.
static double ease_inout(double t) {
    return t < 0.5 ? 2*t*t : -1 + (4 - 2*t)*t;
}

// Humanlike mouse motion — mirrors humanMove() in main.swift verbatim.
// X11 simplification: there is no leftMouseDragged vs mouseMoved distinction;
// XTEST moves with the button held are automatically treated as drags by
// receiving apps. The leftButtonDown branch in the Swift version disappears.
static void human_move(double tx, double ty, double speed_px_sec, double jitter_px) {
    int sx, sy;
    get_cursor_pos(&sx, &sy);

    double dx = tx - sx, dy = ty - sy;
    double dist = sqrt(dx*dx + dy*dy);

    if (dist < 0.5) {
        XTestFakeMotionEvent(dpy, screen_num, (int)tx, (int)ty, CurrentTime);
        XFlush(dpy);
        return;
    }

    double speed = speed_px_sec < 50 ? 50 : speed_px_sec;
    double dur_ms = (dist / speed) * 1000.0;
    int frame_ms = 16;
    int steps = (int)ceil(dur_ms / frame_ms);
    if (steps < 2) steps = 2;

    double nx = -dy / dist, ny = dx / dist;
    double sway = dist * 0.10 * randf(-1, 1);
    double c1x = sx + dx * 0.33 + nx * sway,    c1y = sy + dy * 0.33 + ny * sway;
    double c2x = sx + dx * 0.66 + nx * sway * 0.5, c2y = sy + dy * 0.66 + ny * sway * 0.5;

    for (int i = 1; i <= steps; i++) {
        double t  = (double)i / steps;
        double te = ease_inout(t);
        double u  = 1 - te;
        double bx = u*u*u*sx + 3*u*u*te*c1x + 3*u*te*te*c2x + te*te*te*tx;
        double by = u*u*u*sy + 3*u*u*te*c1y + 3*u*te*te*c2y + te*te*te*ty;
        double jx = jitter_px > 0 ? randf(-jitter_px, jitter_px) : 0;
        double jy = jitter_px > 0 ? randf(-jitter_px, jitter_px) : 0;
        XTestFakeMotionEvent(dpy, screen_num, (int)(bx+jx), (int)(by+jy), CurrentTime);
        XFlush(dpy);
        sleep_ms(frame_ms);
    }
    // Land exactly on target.
    XTestFakeMotionEvent(dpy, screen_num, (int)tx, (int)ty, CurrentTime);
    XFlush(dpy);
}

// X11 button numbers: 1=left, 2=middle, 3=right, 4=wheel-up, 5=wheel-down.
static int button_num(const char *name) {
    if (strcmp(name, "right") == 0)          return 3;
    if (strcmp(name, "center") == 0 ||
        strcmp(name, "middle") == 0)          return 2;
    return 1;
}

// ─── Keyboard ─────────────────────────────────────────────────────────────────

// Named keys → X11 keysyms. Mirrors main.swift NAMED_KEYS.
static KeySym named_keysym(const char *name) {
    // Navigation / control
    if (!strcmp(name,"return")||!strcmp(name,"enter")) return XK_Return;
    if (!strcmp(name,"tab"))       return XK_Tab;
    if (!strcmp(name,"space"))     return XK_space;
    if (!strcmp(name,"delete")||!strcmp(name,"backspace")) return XK_BackSpace;
    if (!strcmp(name,"escape")||!strcmp(name,"esc"))       return XK_Escape;
    if (!strcmp(name,"left"))      return XK_Left;
    if (!strcmp(name,"right"))     return XK_Right;
    if (!strcmp(name,"down"))      return XK_Down;
    if (!strcmp(name,"up"))        return XK_Up;
    if (!strcmp(name,"home"))      return XK_Home;
    if (!strcmp(name,"end"))       return XK_End;
    if (!strcmp(name,"pageup"))    return XK_Page_Up;
    if (!strcmp(name,"pagedown"))  return XK_Page_Down;
    // F-keys
    if (!strcmp(name,"f1"))  return XK_F1;
    if (!strcmp(name,"f2"))  return XK_F2;
    if (!strcmp(name,"f3"))  return XK_F3;
    if (!strcmp(name,"f4"))  return XK_F4;
    if (!strcmp(name,"f5"))  return XK_F5;
    if (!strcmp(name,"f6"))  return XK_F6;
    if (!strcmp(name,"f7"))  return XK_F7;
    if (!strcmp(name,"f8"))  return XK_F8;
    if (!strcmp(name,"f9"))  return XK_F9;
    if (!strcmp(name,"f10")) return XK_F10;
    if (!strcmp(name,"f11")) return XK_F11;
    if (!strcmp(name,"f12")) return XK_F12;
    // Letters — lowercase names only (executor sends lowercase).
    if (strlen(name) == 1 && name[0] >= 'a' && name[0] <= 'z')
        return XK_a + (name[0] - 'a');
    // Digits
    if (strlen(name) == 1 && name[0] >= '0' && name[0] <= '9')
        return XK_0 + (name[0] - '0');
    return NoSymbol;
}

// Modifier name → keycode. We press the modifier key itself around the target.
static KeyCode modifier_keycode(const char *name) {
    KeySym ks = NoSymbol;
    if (!strcmp(name,"ctrl")||!strcmp(name,"control"))  ks = XK_Control_L;
    else if (!strcmp(name,"shift"))                      ks = XK_Shift_L;
    else if (!strcmp(name,"alt")||!strcmp(name,"option"))ks = XK_Alt_L;
    // "cmd"/"meta"/"command" on Linux → Super (closest equivalent for accelerators)
    else if (!strcmp(name,"cmd")||!strcmp(name,"command")||!strcmp(name,"meta"))
                                                         ks = XK_Super_L;
    if (ks == NoSymbol) return 0;
    return XKeysymToKeycode(dpy, ks);
}

// Find a spare keycode — one that has no keysym bound — to temporarily
// remap for Unicode character injection. Scans from the server's highest
// keycode downward and returns the first (i.e. highest) unused one; high
// keycodes are the least likely to collide with anything the WM or apps grab.
// Returns 0 if none found (extremely unlikely on any real server).
static KeyCode find_spare_keycode(void) {
    int min_kc, max_kc;
    XDisplayKeycodes(dpy, &min_kc, &max_kc);
    int ks_per_kc;
    KeySym *map = XGetKeyboardMapping(dpy, min_kc, max_kc - min_kc + 1, &ks_per_kc);
    KeyCode spare = 0;
    for (int kc = max_kc; kc >= min_kc && !spare; kc--) {
        int all_nosymbol = 1;
        for (int i = 0; i < ks_per_kc; i++) {
            if (map[(kc - min_kc) * ks_per_kc + i] != NoSymbol) {
                all_nosymbol = 0;
                break;
            }
        }
        if (all_nosymbol) spare = (KeyCode)kc;
    }
    XFree(map);
    return spare;
}

// Press and release a key that already has a keycode on the current keymap.
static void tap_keysym(KeySym ks) {
    KeyCode kc = XKeysymToKeycode(dpy, ks);
    if (!kc) return;
    XTestFakeKeyEvent(dpy, kc, True,  CurrentTime);
    XTestFakeKeyEvent(dpy, kc, False, CurrentTime);
    XFlush(dpy);
}

// Type a single Unicode codepoint by temporarily mapping it onto a spare
// keycode. Serialized: we hold the X server's keyboard mapping, inject
// press+release, then restore — no real keystroke can interleave because the
// remap is live for only the two XTEST events.
static void type_codepoint(unsigned int cp, KeyCode spare) {
    // A line break is the Return key, as on a keyboard (and as on macOS). The
    // other control characters have no key; a tab goes the same way as any
    // other character below, so it is text and never the focus-moving Tab key.
    if (cp == '\n' || cp == '\r') { tap_keysym(XK_Return); return; }
    if (cp < 0x20 && cp != '\t') return;
    if (!spare) return;

    // Latin-1 keysyms equal their code point; everything else uses the Unicode
    // keysym form, 0x01000000 | codepoint.
    KeySym ks = (cp >= 0x20 && cp <= 0xFF && cp != 0x7F) ? (KeySym)cp : (KeySym)(0x01000000U | cp);

    // Remap the spare keycode to our keysym.
    XChangeKeyboardMapping(dpy, spare, 1, &ks, 1);
    XFlush(dpy);
    // Brief sync: let the X server process the remap before we fire the key.
    // 5ms is sufficient; less risks the server still having the old mapping.
    sleep_ms(5);

    XTestFakeKeyEvent(dpy, spare, True,  CurrentTime);
    XTestFakeKeyEvent(dpy, spare, False, CurrentTime);
    XFlush(dpy);
    sleep_ms(5);  // let key events land before we restore

    // Restore the spare keycode to NoSymbol.
    KeySym no = NoSymbol;
    XChangeKeyboardMapping(dpy, spare, 1, &no, 1);
    XFlush(dpy);
}

// Decode one UTF-8 sequence starting at *pp and advance past it. Never reads
// beyond the terminating NUL: a truncated or malformed sequence yields U+FFFD
// and consumes one byte.
static unsigned int next_codepoint(const unsigned char **pp) {
    const unsigned char *p = *pp;
    unsigned int cp;
    int extra;
    if      (p[0] < 0x80)           { cp = p[0];        extra = 0; }
    else if ((p[0] & 0xE0) == 0xC0) { cp = p[0] & 0x1F; extra = 1; }
    else if ((p[0] & 0xF0) == 0xE0) { cp = p[0] & 0x0F; extra = 2; }
    else if ((p[0] & 0xF8) == 0xF0) { cp = p[0] & 0x07; extra = 3; }
    else { *pp = p + 1; return 0xFFFD; }
    for (int i = 1; i <= extra; i++) {
        if ((p[i] & 0xC0) != 0x80) { *pp = p + 1; return 0xFFFD; }   // also stops at NUL
        cp = (cp << 6) | (p[i] & 0x3F);
    }
    *pp = p + 1 + extra;
    return cp;
}

// How many characters `text` holds (CR LF counted once, as it is typed once).
static int count_characters(const char *text) {
    const unsigned char *p = (const unsigned char *)text;
    int n = 0;
    while (*p) {
        unsigned int cp = next_codepoint(&p);
        if (cp == '\r' && *p == '\n') p++;
        n++;
    }
    return n;
}

static int is_frontmost(int pid);   // defined with the guard, below

// Type a UTF-8 string with per-character humanized delay. Before every
// character the guard is consulted (pid > 0): if that process no longer has the
// active window, typing stops there. Returns how many characters went out;
// *stopped is set to 1 when it was cut short.
static int type_text(const char *text, int delay_lo, int delay_hi, int settle_ms, int pid, int *stopped) {
    KeyCode spare = find_spare_keycode();
    const unsigned char *p = (const unsigned char *)text;
    int typed = 0;
    *stopped = 0;

    sleep_ms(settle_ms);
    while (*p) {
        if (pid > 0 && !is_frontmost(pid)) { *stopped = 1; break; }
        unsigned int cp = next_codepoint(&p);
        if (cp == '\r' && *p == '\n') p++;   // CR LF is one line break
        type_codepoint(cp, spare);
        typed++;
        mark_self_input();

        int lo = delay_lo < 0 ? 0 : delay_lo;
        int hi = delay_hi < lo ? lo : delay_hi;
        int d = (lo == hi) ? lo : lo + rand() % (hi - lo + 1);
        if (d > 0) sleep_ms(d);
    }
    return typed;
}

// ─── Scroll ───────────────────────────────────────────────────────────────────
//
// XTEST has no pixel-wheel primitive; X11 uses discrete button events.
// Button 4 = wheel up (content moves up = scroll down gesture → negative dy in
// os.js convention), button 5 = wheel down, 6 = left, 7 = right.
//
// os.js scroll sign (wheelDeltas): a NEGATIVE value means "scroll the content
// down / to the right" (same as a positive DOM wheel delta), mirroring the
// macOS wheel convention. On X11, button 5 scrolls down and button 7 scrolls
// right. So: dy > 0 → button 4 (up), dy < 0 → button 5 (down); and likewise
// dx > 0 → button 6 (left), dx < 0 → button 7 (right). (dx used to be mapped
// the other way round, so "scroll right" went left.)
//
// X11 has no pixel-wheel primitive, only whole notches. How far one notch moves
// the page is the browser's decision: Chromium's X11 event code uses 53 pixels
// per notch (kWheelScrollAmount in ui/events/x/events_x_utils.cc). The caller
// can state another size with "notchPx". The count is rounded DOWN, to at least
// one notch, so a scroll never goes further than asked — overshooting skips
// content the reader then never sees.

static void post_button_click(int btn) {
    XTestFakeButtonEvent(dpy, btn, True,  CurrentTime);
    XTestFakeButtonEvent(dpy, btn, False, CurrentTime);
    XFlush(dpy);
}

#define DEFAULT_NOTCH_PX 53.0

// Whole notches for a distance in pixels: rounded down, but at least one when
// any distance was asked for.
static int notches_for(int px, double notch_px) {
    int dist = abs(px);
    if (dist == 0) return 0;
    if (!(notch_px > 0)) notch_px = DEFAULT_NOTCH_PX;
    int n = (int)floor(dist / notch_px);
    return n < 1 ? 1 : n;
}

static void post_scroll(int dx, int dy, double notch_px) {
    int ny = notches_for(dy, notch_px);
    int nx = notches_for(dx, notch_px);
    int btn_y = (dy >= 0) ? 4 : 5;
    int btn_x = (dx >= 0) ? 6 : 7;
    for (int i = 0; i < ny; i++) post_button_click(btn_y);
    for (int i = 0; i < nx; i++) post_button_click(btn_x);
}

// Humanlike scroll: spread notches across durationMs with ease-in-out timing
// and per-notch jitter. Mirrors postScrollGesture() in main.swift.
// Note: X11 has no scroll-phase (Began/Changed/Ended) equivalent — Chrome
// doesn't need it here because XTEST scroll events go to whatever window is
// under the cursor, not requiring a phase latch like macOS trackpad events do.
//
// `still_safe` is asked before every frame (NULL = never stop); when it says no
// the gesture ends there. Returns the fraction of the notches that went out.
static double post_scroll_gesture(int dx, int dy, double dur_ms, double jitter_px, double notch_px,
                                  int (*still_safe)(void)) {
    int ny = notches_for(dy, notch_px);
    int nx = notches_for(dx, notch_px);
    int total = ny + nx;
    if (total == 0) return 1.0;

    int btn_y = (dy >= 0) ? 4 : 5;
    int btn_x = (dx >= 0) ? 6 : 7;
    int frame_ms = 16;
    int steps = (int)ceil(dur_ms / frame_ms);
    if (steps < 3) steps = 3;

    // Distribute notch firings using ease-in-out: fire a notch whenever the
    // cumulative eased fraction crosses the next notch threshold.
    double prev = 0;
    int fired_y = 0, fired_x = 0;
    for (int i = 1; i <= steps; i++) {
        if (still_safe && !still_safe()) return (double)(fired_y + fired_x) / total;
        double cur = ease_inout((double)i / steps);
        int target_y = (int)round(cur * ny);
        int target_x = (int)round(cur * nx);
        while (fired_y < target_y) { post_button_click(btn_y); fired_y++; }
        while (fired_x < target_x) { post_button_click(btn_x); fired_x++; }
        (void)prev; prev = cur;
        // Jitter: small random sleep per frame.
        int base = frame_ms;
        int jitter = jitter_px > 0 ? (int)(randf(0, jitter_px)) : 0;
        sleep_ms(base + jitter);
    }
    // Flush any remainder.
    while (fired_y < ny) { post_button_click(btn_y); fired_y++; }
    while (fired_x < nx) { post_button_click(btn_x); fired_x++; }
    return 1.0;
}

// ─── Window management ────────────────────────────────────────────────────────

// Read a cardinal property from a window, first long only.
static unsigned long get_cardinal(Window w, Atom a) {
    Atom type; int fmt; unsigned long n, after;
    unsigned char *data = NULL;
    if (XGetWindowProperty(dpy, w, a, 0, 1, False, XA_CARDINAL,
                           &type, &fmt, &n, &after, &data) == Success && data) {
        unsigned long v = *(unsigned long *)data;
        XFree(data);
        return v;
    }
    return 0;
}

// Get the active window via _NET_ACTIVE_WINDOW on the root.
static Window get_active_window(void) {
    Atom net_active = XInternAtom(dpy, "_NET_ACTIVE_WINDOW", False);
    Atom type; int fmt; unsigned long n, after;
    unsigned char *data = NULL;
    if (XGetWindowProperty(dpy, root, net_active, 0, 1, False, XA_WINDOW,
                           &type, &fmt, &n, &after, &data) == Success && data) {
        Window w = *(Window *)data;
        XFree(data);
        return w;
    }
    return None;
}

// Get WM_CLASS (instance and class name) for a window.
// Returns 1 on success; fills `cls` with the class part (e.g. "Google-chrome").
static int get_wm_class(Window w, char *cls, size_t cls_len,
                         char *inst, size_t inst_len) {
    XClassHint hint;
    if (!XGetClassHint(dpy, w, &hint)) return 0;
    if (inst) snprintf(inst, inst_len, "%s", hint.res_name  ? hint.res_name  : "");
    if (cls)  snprintf(cls,  cls_len,  "%s", hint.res_class ? hint.res_class : "");
    if (hint.res_name)  XFree(hint.res_name);
    if (hint.res_class) XFree(hint.res_class);
    return 1;
}

// Get _NET_WM_PID for a window.
static int get_wm_pid(Window w) {
    Atom net_pid = XInternAtom(dpy, "_NET_WM_PID", False);
    return (int)get_cardinal(w, net_pid);
}

// Get _NET_WM_NAME (UTF-8 window title) for a window. Returns 1 on success.
static int get_wm_name(Window w, char *out, size_t outlen) {
    Atom net_name = XInternAtom(dpy, "_NET_WM_NAME", False);
    Atom utf8 = XInternAtom(dpy, "UTF8_STRING", False);
    Atom type; int fmt; unsigned long n, after;
    unsigned char *data = NULL;
    if (XGetWindowProperty(dpy, w, net_name, 0, 256, False, utf8,
                           &type, &fmt, &n, &after, &data) == Success && data) {
        snprintf(out, outlen, "%s", (char *)data);
        XFree(data);
        return 1;
    }
    // Fallback to WM_NAME.
    char *name = NULL;
    if (XFetchName(dpy, w, &name) && name) {
        snprintf(out, outlen, "%s", name);
        XFree(name);
        return 1;
    }
    out[0] = '\0';
    return 0;
}

// Raise + focus a window by PID: walk _NET_CLIENT_LIST, match _NET_WM_PID,
// send a _NET_ACTIVE_WINDOW ClientMessage to the root (EWMH spec).
static int raise_by_pid(int target_pid) {
    Atom client_list = XInternAtom(dpy, "_NET_CLIENT_LIST", False);
    Atom type; int fmt; unsigned long n, after;
    unsigned char *data = NULL;
    if (XGetWindowProperty(dpy, root, client_list, 0, 1024, False, XA_WINDOW,
                           &type, &fmt, &n, &after, &data) != Success || !data)
        return 0;
    Window *wins = (Window *)data;
    Window found = None;
    for (unsigned long i = 0; i < n && found == None; i++) {
        if (get_wm_pid(wins[i]) == target_pid) found = wins[i];
    }
    XFree(data);
    if (found == None) return 0;

    // Send _NET_ACTIVE_WINDOW ClientMessage (EWMH). WMs like Mutter/KWin/
    // Openbox all honor this without any special permission.
    Atom net_active = XInternAtom(dpy, "_NET_ACTIVE_WINDOW", False);
    XEvent ev = { 0 };
    ev.xclient.type         = ClientMessage;
    ev.xclient.window       = found;
    ev.xclient.message_type = net_active;
    ev.xclient.format       = 32;
    ev.xclient.data.l[0]    = 2;  // source: pager/tool (not application)
    ev.xclient.data.l[1]    = CurrentTime;
    ev.xclient.data.l[2]    = 0;
    XSendEvent(dpy, root, False,
               SubstructureNotifyMask | SubstructureRedirectMask, &ev);
    XFlush(dpy);
    return 1;
}

// ─── The guard ────────────────────────────────────────────────────────────────

// Does the active window belong to process `pid`?
static int is_frontmost(int pid) {
    Window aw = get_active_window();
    return aw != None && get_wm_pid(aw) == pid;
}

// The process that owns the window under the pointer: walk down from the root
// through whatever is under the pointer and take the deepest window that states
// its process (_NET_WM_PID). Window-manager frames usually state none; the
// client window inside them does. Returns 0 when no window on the way down
// states one — the guard then does not refuse (it cannot tell).
static int pid_under_pointer(void) {
    Window w = root, root_ret, child;
    int rx, ry, wx, wy;
    unsigned int mask;
    int found = 0;
    for (int depth = 0; depth < 32; depth++) {
        if (!XQueryPointer(dpy, w, &root_ret, &child, &rx, &ry, &wx, &wy, &mask)) break;
        if (child == None) break;
        int pid = get_wm_pid(child);
        if (pid > 0) found = pid;
        w = child;
    }
    return found;
}

// The pid an op says its input is for (0 = it did not say: no check).
static int guarded_pid(const char *line) {
    int pid = 0;
    return (json_int(line, "pid", &pid) && pid > 0) ? pid : 0;
}

// Refuse (and return 1) unless input for `pid` may go out now. With
// `at_pointer`, also requires the window under the pointer to be that process's.
static int refused(const char *id, int pid, int at_pointer) {
    if (pid <= 0) return 0;
    if (!is_frontmost(pid)) {
        Window aw = get_active_window();
        int front = aw != None ? get_wm_pid(aw) : 0;
        char msg[160], extra[64];
        snprintf(msg, sizeof(msg), "process %d does not have the active window (it belongs to process %d)", pid, front);
        snprintf(extra, sizeof(extra), "\"front\":{\"pid\":%d}", front);
        write_refusal(id, "not-frontmost", msg, 0, extra);
        return 1;
    }
    if (at_pointer) {
        int under = pid_under_pointer();
        if (under > 0 && under != pid) {
            char msg[160], extra[64];
            snprintf(msg, sizeof(msg), "the window under the pointer belongs to process %d, not to process %d", under, pid);
            snprintf(extra, sizeof(extra), "\"owner\":{\"pid\":%d}", under);
            write_refusal(id, "not-over-window", msg, 0, extra);
            return 1;
        }
    }
    return 0;
}

// Put the pointer on the point an op names with "x"/"y", when it names one and
// the pointer is not already there (someone moved the mouse since it was
// parked). Fills *x, *y with where the pointer now is; returns 1 if the op
// named a point.
static int aim(const char *line, int *x, int *y) {
    double tx, ty;
    get_cursor_pos(x, y);
    if (!json_num(line, "x", &tx) || !json_num(line, "y", &ty) || !isfinite(tx) || !isfinite(ty)) return 0;
    if (abs(*x - (int)tx) > 0 || abs(*y - (int)ty) > 0) {
        double speed = 1400, jitter = 0;
        json_num(line, "moveSpeedPxPerSec", &speed);
        json_num(line, "moveJitterPx", &jitter);
        if (!isfinite(speed))  speed  = 1400;
        if (!isfinite(jitter)) jitter = 0;
        human_move(tx, ty, speed, jitter);
    }
    *x = (int)tx; *y = (int)ty;
    return 1;
}

// For the scroll gesture: where the pointer was parked and for whom.
static int gesture_pid = 0, gesture_parked = 0, gesture_x = 0, gesture_y = 0;
static const char *gesture_stop = NULL;
static int gesture_still_safe(void) {
    if (gesture_pid <= 0) return 1;
    if (!is_frontmost(gesture_pid)) { gesture_stop = "not-frontmost"; return 0; }
    if (gesture_parked) {
        int x, y;
        get_cursor_pos(&x, &y);
        if (abs(x - gesture_x) > 1 || abs(y - gesture_y) > 1) { gesture_stop = "pointer-moved"; return 0; }
    }
    return 1;
}

// ─── Idle detection ───────────────────────────────────────────────────────────
//
// XScreenSaverQueryInfo gives ms since any device event. Like CGEvent's
// secondsSinceLastEventType, XTEST events also reset this counter — so we use
// the same self-subtraction trick as main.swift:447-451:
//
//   userActive = (sysIdle + 50ms) < selfIdle
//
// i.e. the most recent system event is newer than our most recent injection →
// a real human moved/typed after we last acted.

static long get_sys_idle_ms(void) {
    XScreenSaverInfo *info = XScreenSaverAllocInfo();
    if (!info) return 86400000L;
    int ok = XScreenSaverQueryInfo(dpy, root, info);
    long idle = ok ? (long)info->idle : 86400000L;
    XFree(info);
    return idle;
}

// ─── X11 error handling ────────────────────────────────────────────────────────
//
// Xlib's *default* error handler prints to stderr and then calls exit() on any
// protocol error — fatal for a long-lived helper. We legitimately poke at
// windows that may vanish between listing and inspecting them (raise_by_pid
// walks _NET_CLIENT_LIST, then reads PID/class/name off each entry), so a
// BadWindow/BadValue is expected churn, not a reason to die. Swallow non-fatal
// protocol errors (log to stderr for debugging) and keep serving requests.
// IO errors (the X connection itself dropping) remain fatal — there's nothing
// left to drive, so we let those propagate.
static int x_error_handler(Display *d, XErrorEvent *e) {
    (void)d;
    char buf[256];
    XGetErrorText(e->display, e->error_code, buf, sizeof(buf));
    fprintf(stderr, "[browser-input] non-fatal X error: %s (request %d.%d)\n",
            buf, e->request_code, e->minor_code);
    return 0;  // ignored — do not exit
}

// ─── Op dispatch ─────────────────────────────────────────────────────────────

static void handle(const char *line) {
    char id[128]  = "";
    char op[64]   = "";
    json_str(line, "id", id, sizeof(id));
    if (!json_str(line, "op", op, sizeof(op))) {
        write_fail(id, "missing op");
        return;
    }
    int pid = guarded_pid(line);

    // ── ping ──────────────────────────────────────────────────────────────────
    if (!strcmp(op, "ping")) {
        write_ok(id, "\"pong\":true");
        return;
    }

    // ── version ─────────────────────────────────────────────────────────────────
    // Build version, so preflight can detect an outdated binary and rebuild it
    // (an older binary without this op replies ok:false → treated as v0).
    if (!strcmp(op, "version")) {
        // "wheel": X11 can only turn the wheel by whole notches; how far a notch
        // moves a page is the browser's choice, so the caller measures it.
        char buf[64];
        snprintf(buf, sizeof(buf), "\"version\":%d,\"wheel\":\"notches\"", DRIVER_VERSION);
        write_ok(id, buf);
        return;
    }

    // ── axtrusted ─────────────────────────────────────────────────────────────
    // On Linux: "trusted" = we have an X display and XTEST is available, and
    // this is not a Wayland session. XTEST through Xwayland does not reach the
    // desktop there (it sees only other Xwayland clients), so a Wayland session
    // is refused whether or not Xwayland is running.
    if (!strcmp(op, "axtrusted")) {
        const char *wayland = getenv("WAYLAND_DISPLAY");
        const char *session = getenv("XDG_SESSION_TYPE");
        int is_wayland = (wayland && *wayland) &&
                         (session && !strcmp(session, "wayland"));
        write_ok(id, is_wayland ? "\"trusted\":false" : "\"trusted\":true");
        return;
    }

    // ── pos ───────────────────────────────────────────────────────────────────
    if (!strcmp(op, "pos")) {
        int x, y;
        get_cursor_pos(&x, &y);
        char buf[64];
        snprintf(buf, sizeof(buf), "\"x\":%d,\"y\":%d", x, y);
        write_ok(id, buf);
        return;
    }

    // ── frontapp ──────────────────────────────────────────────────────────────
    // Returns {wmClass, pid, name} — os.js checks wmClass for Chrome bundle IDs;
    // we return the EWMH class string instead (os.js Linux branch checks this).
    if (!strcmp(op, "frontapp")) {
        Window aw = get_active_window();
        char cls[256] = "", inst[256] = "", title[512] = "";
        int wpid = 0;
        if (aw != None) {
            get_wm_class(aw, cls, sizeof(cls), inst, sizeof(inst));
            get_wm_name(aw, title, sizeof(title));
            wpid = get_wm_pid(aw);
        }
        // Every string is escaped: a window title is whatever the page says.
        write_head(id, 1);
        fputs(",\"data\":{\"wmClass\":\"", stdout);
        put_json_string(stdout, cls);
        fputs("\",\"wmInstance\":\"", stdout);
        put_json_string(stdout, inst);
        printf("\",\"pid\":%d,\"name\":\"", wpid);
        put_json_string(stdout, title);
        fputs("\"}}\n", stdout);
        fflush(stdout);
        return;
    }

    // ── raise ─────────────────────────────────────────────────────────────────
    if (!strcmp(op, "raise")) {
        if (pid <= 0) { write_fail(id, "raise requires pid"); return; }
        int raised = raise_by_pid(pid);
        write_ok(id, raised ? "\"raised\":true" : "\"raised\":false");
        return;
    }

    // ── move ──────────────────────────────────────────────────────────────────
    if (!strcmp(op, "move")) {
        double x, y;
        if (!json_num(line, "x", &x) || !json_num(line, "y", &y) ||
            !isfinite(x) || !isfinite(y)) {
            write_fail(id, "move requires finite x and y"); return;
        }
        double speed  = 1400, jitter = 0;
        json_num(line, "speedPxPerSec", &speed);
        json_num(line, "jitterPx", &jitter);
        if (!isfinite(speed))  speed  = 1400;
        if (!isfinite(jitter)) jitter = 0;
        if (refused(id, pid, 0)) return;
        human_move(x, y, speed, jitter);
        mark_self_input();
        write_ok(id, "");
        return;
    }

    // ── click ─────────────────────────────────────────────────────────────────
    if (!strcmp(op, "click")) {
        char bname[16] = "left";
        json_str(line, "button", bname, sizeof(bname));
        int btn = button_num(bname);
        if (refused(id, pid, 0)) return;
        int px, py;
        aim(line, &px, &py);
        // Checked with the pointer in place: the instant before the button goes down.
        if (refused(id, pid, 1)) return;
        XTestFakeButtonEvent(dpy, btn, True,  CurrentTime);
        XTestFakeButtonEvent(dpy, btn, False, CurrentTime);
        XFlush(dpy);
        mark_self_input();
        write_ok(id, "");
        return;
    }

    // ── down ──────────────────────────────────────────────────────────────────
    if (!strcmp(op, "down")) {
        char bname[16] = "left";
        json_str(line, "button", bname, sizeof(bname));
        int btn = button_num(bname);
        if (refused(id, pid, 0)) return;
        int px, py;
        aim(line, &px, &py);
        if (refused(id, pid, 1)) return;
        if (btn == 1) left_button_down = 1;
        XTestFakeButtonEvent(dpy, btn, True, CurrentTime);
        XFlush(dpy);
        mark_self_input();
        write_ok(id, "");
        return;
    }

    // ── up ────────────────────────────────────────────────────────────────────
    // Never refused: a button that is down has to come up.
    if (!strcmp(op, "up")) {
        char bname[16] = "left";
        json_str(line, "button", bname, sizeof(bname));
        int btn = button_num(bname);
        XTestFakeButtonEvent(dpy, btn, False, CurrentTime);
        if (btn == 1) left_button_down = 0;
        XFlush(dpy);
        mark_self_input();
        write_ok(id, "");
        return;
    }

    // ── type ──────────────────────────────────────────────────────────────────
    if (!strcmp(op, "type")) {
        // The unescaped text is never longer than the line it came in, so a
        // buffer the size of the line always fits it: text of any length is
        // typed in full (the macOS helper has no cap either).
        size_t cap = strlen(line) + 1;
        char *text = malloc(cap);
        if (!text) { write_fail(id, "out of memory"); return; }
        if (!json_str(line, "text", text, cap)) {
            free(text);
            write_fail(id, "type requires text"); return;
        }
        double lo = 25, hi = 85, settle = 50;
        json_num(line, "delayMsMin", &lo);
        json_num(line, "delayMsMax", &hi);
        json_num(line, "settleMs", &settle);
        if (!isfinite(lo)) lo = 25;
        if (!isfinite(hi)) hi = 85;
        if (!isfinite(settle) || settle < 0) settle = 50;
        int total = count_characters(text);
        int stopped = 0;
        int typed = type_text(text, (int)lo, (int)hi, (int)settle, pid, &stopped);
        free(text);
        mark_self_input();
        char counts[96];
        snprintf(counts, sizeof(counts), "\"typed\":%d,\"total\":%d", typed, total);
        if (stopped) {
            Window aw = get_active_window();
            char extra[160];
            snprintf(extra, sizeof(extra), "%s,\"front\":{\"pid\":%d}", counts, aw != None ? get_wm_pid(aw) : 0);
            write_refusal(id, "not-frontmost", "the active window changed while typing", typed, extra);
        } else {
            write_ok(id, counts);
        }
        return;
    }

    // ── key ───────────────────────────────────────────────────────────────────
    if (!strcmp(op, "key")) {
        char key[64] = "";
        if (!json_str(line, "key", key, sizeof(key))) {
            write_fail(id, "key requires key name"); return;
        }
        // Lowercase the key name.
        for (char *p = key; *p; p++) *p = (char)tolower((unsigned char)*p);

        KeySym ks = named_keysym(key);
        // Any other single printable ASCII character ("=", "-", …): its keysym
        // is its own code.
        if (ks == NoSymbol && strlen(key) == 1 && (unsigned char)key[0] > 0x20 && (unsigned char)key[0] < 0x7F)
            ks = (KeySym)(unsigned char)key[0];
        if (ks == NoSymbol) {
            char errbuf[128];
            snprintf(errbuf, sizeof(errbuf), "unknown key: %s", key);
            write_fail(id, errbuf); return;
        }
        KeyCode kc = XKeysymToKeycode(dpy, ks);
        if (!kc) { write_fail(id, "no keycode for keysym"); return; }
        if (refused(id, pid, 0)) return;

        char mods[8][64];
        int nmod = json_strarray(line, "modifiers", mods, 8);

        // Press modifier keys.
        KeyCode mod_kcs[8] = {0};
        for (int i = 0; i < nmod; i++) {
            char ml[64]; snprintf(ml, sizeof(ml), "%s", mods[i]);
            for (char *p = ml; *p; p++) *p = (char)tolower((unsigned char)*p);
            mod_kcs[i] = modifier_keycode(ml);
            if (mod_kcs[i]) XTestFakeKeyEvent(dpy, mod_kcs[i], True, CurrentTime);
        }

        XTestFakeKeyEvent(dpy, kc, True,  CurrentTime);
        XTestFakeKeyEvent(dpy, kc, False, CurrentTime);

        // Release modifier keys in reverse order.
        for (int i = nmod - 1; i >= 0; i--)
            if (mod_kcs[i]) XTestFakeKeyEvent(dpy, mod_kcs[i], False, CurrentTime);

        XFlush(dpy);
        mark_self_input();
        write_ok(id, "");
        return;
    }

    // ── scroll ────────────────────────────────────────────────────────────────
    if (!strcmp(op, "scroll")) {
        double dx = 0, dy = 0, notch_px = DEFAULT_NOTCH_PX;
        json_num(line, "dx", &dx);
        json_num(line, "dy", &dy);
        json_num(line, "notchPx", &notch_px);
        if (!isfinite(dx) || !isfinite(dy) || fabs(dx) > 1e9 || fabs(dy) > 1e9) {
            write_fail(id, "scroll requires finite dx and dy"); return;
        }
        if (refused(id, pid, 0)) return;
        int px, py;
        aim(line, &px, &py);
        if (refused(id, pid, 1)) return;
        post_scroll((int)dx, (int)dy, notch_px);
        mark_self_input();
        write_ok(id, "");
        return;
    }

    // ── scrollGesture ─────────────────────────────────────────────────────────
    if (!strcmp(op, "scrollGesture")) {
        double dx = 0, dy = 0, dur_ms = 400, jitter = 3, notch_px = DEFAULT_NOTCH_PX;
        json_num(line, "dx", &dx);
        json_num(line, "dy", &dy);
        json_num(line, "durationMs", &dur_ms);
        json_num(line, "jitterPx", &jitter);
        json_num(line, "notchPx", &notch_px);
        if (!isfinite(dx) || !isfinite(dy) || fabs(dx) > 1e9 || fabs(dy) > 1e9) {
            write_fail(id, "scrollGesture requires finite dx and dy"); return;
        }
        if (!isfinite(dur_ms) || dur_ms < 0 || dur_ms > 600000) dur_ms = 400;
        if (!isfinite(jitter)) jitter = 3;
        if (refused(id, pid, 0)) return;
        // A wheel event goes to whatever is under the pointer, so the gesture
        // stops if the window loses focus or the pointer is moved away.
        gesture_pid = pid;
        gesture_stop = NULL;
        gesture_parked = aim(line, &gesture_x, &gesture_y);
        if (refused(id, pid, 1)) return;
        double done = post_scroll_gesture((int)dx, (int)dy, dur_ms, jitter, notch_px, gesture_still_safe);
        mark_self_input();
        if (gesture_stop) write_refusal(id, gesture_stop, "the scroll was stopped part-way", done, "");
        else write_ok(id, "");
        return;
    }

    // ── idle ──────────────────────────────────────────────────────────────────
    if (!strcmp(op, "idle")) {
        long sys_idle_ms = get_sys_idle_ms();
        double self_idle_s = (last_self_input == 0.0)
            ? 86400.0
            : mono_now() - last_self_input;
        long self_idle_ms = (long)(self_idle_s * 1000);

        // Mirror main.swift:451 — 50ms epsilon absorbs the lag between our
        // XTEST event and the screensaver counter update.
        int user_active = (sys_idle_ms + 50) < self_idle_ms;

        // Clamp to 86400000ms max (same cap as Swift helper).
        if (sys_idle_ms  > 86400000L) sys_idle_ms  = 86400000L;
        if (self_idle_ms > 86400000L) self_idle_ms = 86400000L;

        char buf[256];
        snprintf(buf, sizeof(buf),
                 "\"userActive\":%s,"
                 "\"userIdleMs\":%ld,"
                 "\"sysIdleMs\":%ld,"
                 "\"selfIdleMs\":%ld",
                 user_active ? "true" : "false",
                 user_active ? sys_idle_ms : 86400000L,
                 sys_idle_ms,
                 self_idle_ms);
        write_ok(id, buf);
        return;
    }

    // ── unknown ───────────────────────────────────────────────────────────────
    char errbuf[128];
    snprintf(errbuf, sizeof(errbuf), "unknown op: %s", op);
    write_fail(id, errbuf);
}

// ─── Main loop ────────────────────────────────────────────────────────────────

int main(void) {
    // Seed RNG for humanization jitter.
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    srand((unsigned)(ts.tv_nsec ^ ts.tv_sec));

    const char *display_name = getenv("DISPLAY");
    dpy = XOpenDisplay(display_name);
    if (!dpy) {
        // Write a JSON error rather than silently dying — os.js reads stderr
        // but the ping sanity check (BrowserInputClient.init) reads the first
        // stdout line. Emit a fail response so init surfaces the real error.
        char msg[512];
        snprintf(msg, sizeof(msg), "cannot open X display: %s", display_name ? display_name : "(not set)");
        write_fail("", msg);
        return 1;
    }
    screen_num = DefaultScreen(dpy);
    root       = RootWindow(dpy, screen_num);

    // Survive transient protocol errors (e.g. inspecting a window that just
    // closed) instead of letting Xlib's default handler exit() the helper.
    XSetErrorHandler(x_error_handler);

    // Verify XTEST is present (required for all input injection).
    int evt, err, major, minor;
    if (!XTestQueryExtension(dpy, &evt, &err, &major, &minor)) {
        printf("{\"id\":\"\",\"ok\":false,\"error\":\"XTEST extension not available\"}\n");
        fflush(stdout);
        return 1;
    }

    // getline grows its buffer to fit, so a command of any length arrives
    // whole. (A fixed buffer split a long `type` in two: the first part was
    // typed cut short and the rest was then read as a broken command.)
    char *line = NULL;
    size_t cap = 0;
    ssize_t got;
    while ((got = getline(&line, &cap, stdin)) != -1) {
        size_t len = (size_t)got;
        // Strip trailing newline / CR.
        while (len > 0 && (line[len-1] == '\n' || line[len-1] == '\r'))
            line[--len] = '\0';
        if (!len) continue;
        handle(line);
    }
    free(line);

    XCloseDisplay(dpy);
    return 0;
}
