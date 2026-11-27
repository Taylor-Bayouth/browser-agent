/* A scripted desktop standing in for X11, for test/linux-driver.test.js only.
 *
 * Implements the Xlib calls the Linux driver makes (declared in x11-stub/) so
 * the driver's own code can run on a machine with no X server. It sends no
 * input anywhere: every "event" is written to stderr as one line, which the
 * test reads back.
 *
 * The desktop is set through environment variables:
 *   FAKE_ACTIVE_PID     process that owns the active window        (default 4242)
 *   FAKE_ACTIVE_TITLE   that window's title                        (default "Example")
 *   FAKE_ACTIVE_CLASS   its WM_CLASS class                         (default "Google-chrome")
 *   FAKE_UNDER_PID      process owning the window under the pointer (default: FAKE_ACTIVE_PID;
 *                       0 = no window there states a process)
 *   FAKE_LOSE_FOCUS_AFTER_KEYS   after this many key presses the active window
 *                       passes to process 999                      (default: never)
 *   FAKE_POINTER        "x,y" where the pointer starts             (default 10,10)
 *   FAKE_POINTER_DRIFT_AFTER_BUTTONS  after this many button presses the
 *                       pointer jumps 50 px (a person moved it)    (default: never)
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <X11/Xlib.h>
#include <X11/Xatom.h>
#include <X11/Xutil.h>
#include <X11/extensions/XTest.h>
#include <X11/extensions/scrnsaver.h>

struct _FakeDisplay { int unused; };
static struct _FakeDisplay the_display;

#define ROOT_WINDOW   1UL
#define FRAME_WINDOW  10UL   /* a window-manager frame: states no process */
#define ACTIVE_WINDOW 11UL   /* the active app's client window */
#define OTHER_WINDOW  12UL   /* a window of another process, under the pointer when FAKE_UNDER_PID differs */

enum { ATOM_NET_ACTIVE = 100, ATOM_NET_PID, ATOM_NET_NAME, ATOM_UTF8, ATOM_CLIENT_LIST };

static int env_int(const char *name, int fallback) {
    const char *v = getenv(name);
    return (v && *v) ? atoi(v) : fallback;
}
static const char *env_str(const char *name, const char *fallback) {
    const char *v = getenv(name);
    return v ? v : fallback;
}

static int key_presses = 0, button_presses = 0;
static int pointer_x = 10, pointer_y = 10, pointer_ready = 0;
static KeySym keymap[256];   /* keycode → keysym */

static void init_pointer(void) {
    if (pointer_ready) return;
    pointer_ready = 1;
    sscanf(env_str("FAKE_POINTER", "10,10"), "%d,%d", &pointer_x, &pointer_y);
}

static int active_pid(void) {
    int lose = env_int("FAKE_LOSE_FOCUS_AFTER_KEYS", -1);
    if (lose >= 0 && key_presses >= lose) return 999;
    return env_int("FAKE_ACTIVE_PID", 4242);
}
static int under_pid(void) { return env_int("FAKE_UNDER_PID", env_int("FAKE_ACTIVE_PID", 4242)); }

Display *XOpenDisplay(const char *name) { (void)name; return &the_display; }
int XCloseDisplay(Display *d) { (void)d; return 0; }
int XDefaultScreen(Display *d) { (void)d; return 0; }
Window XRootWindow(Display *d, int screen) { (void)d; (void)screen; return ROOT_WINDOW; }
XErrorHandler XSetErrorHandler(XErrorHandler h) { (void)h; return NULL; }
int XGetErrorText(Display *d, int code, char *buf, int len) { (void)d; snprintf(buf, (size_t)len, "error %d", code); return 0; }
int XFlush(Display *d) { (void)d; return 0; }
int XFree(void *p) { free(p); return 1; }

Bool XQueryPointer(Display *d, Window w, Window *root_ret, Window *child_ret,
                   int *root_x, int *root_y, int *win_x, int *win_y, unsigned int *mask) {
    (void)d;
    init_pointer();
    *root_ret = ROOT_WINDOW;
    *root_x = *win_x = pointer_x; *root_y = *win_y = pointer_y; *mask = 0;
    /* root → frame → client: the frame states no process, the client does. */
    if (w == ROOT_WINDOW) *child_ret = FRAME_WINDOW;
    else if (w == FRAME_WINDOW) *child_ret = (under_pid() == env_int("FAKE_ACTIVE_PID", 4242)) ? ACTIVE_WINDOW : OTHER_WINDOW;
    else *child_ret = None;
    return True;
}

KeyCode XKeysymToKeycode(Display *d, KeySym ks) {
    (void)d;
    for (int kc = 9; kc < 200; kc++) if (keymap[kc] == ks) return (KeyCode)kc;
    for (int kc = 9; kc < 200; kc++) if (keymap[kc] == NoSymbol) { keymap[kc] = ks; return (KeyCode)kc; }
    return 0;
}
int XDisplayKeycodes(Display *d, int *min_kc, int *max_kc) { (void)d; *min_kc = 8; *max_kc = 255; return 1; }
KeySym *XGetKeyboardMapping(Display *d, KeyCode first, int count, int *per_code) {
    (void)d;
    *per_code = 1;
    KeySym *out = calloc((size_t)count, sizeof(KeySym));
    for (int i = 0; i < count; i++) out[i] = keymap[first + i];
    return out;
}
int XChangeKeyboardMapping(Display *d, int first, int per_code, KeySym *syms, int count) {
    (void)d; (void)per_code; (void)count;
    keymap[first & 0xFF] = syms[0];
    return 0;
}

Atom XInternAtom(Display *d, const char *name, Bool only) {
    (void)d; (void)only;
    if (!strcmp(name, "_NET_ACTIVE_WINDOW")) return ATOM_NET_ACTIVE;
    if (!strcmp(name, "_NET_WM_PID")) return ATOM_NET_PID;
    if (!strcmp(name, "_NET_WM_NAME")) return ATOM_NET_NAME;
    if (!strcmp(name, "UTF8_STRING")) return ATOM_UTF8;
    if (!strcmp(name, "_NET_CLIENT_LIST")) return ATOM_CLIENT_LIST;
    return 999;
}

int XGetWindowProperty(Display *d, Window w, Atom property, long offset, long length, Bool del,
                       Atom req_type, Atom *type_ret, int *format_ret, unsigned long *nitems_ret,
                       unsigned long *after_ret, unsigned char **prop_ret) {
    (void)d; (void)offset; (void)length; (void)del; (void)req_type;
    *type_ret = 0; *format_ret = 32; *nitems_ret = 0; *after_ret = 0; *prop_ret = NULL;
    if (property == ATOM_NET_ACTIVE && w == ROOT_WINDOW) {
        unsigned long *v = malloc(sizeof(unsigned long)); *v = ACTIVE_WINDOW;
        *prop_ret = (unsigned char *)v; *nitems_ret = 1; return Success;
    }
    if (property == ATOM_NET_PID) {
        int pid = w == ACTIVE_WINDOW ? active_pid() : w == OTHER_WINDOW ? under_pid() : 0;
        if (pid <= 0) return Success;   /* property not set (frames, the root) */
        unsigned long *v = malloc(sizeof(unsigned long)); *v = (unsigned long)pid;
        *prop_ret = (unsigned char *)v; *nitems_ret = 1; return Success;
    }
    if (property == ATOM_NET_NAME && w == ACTIVE_WINDOW) {
        *prop_ret = (unsigned char *)strdup(env_str("FAKE_ACTIVE_TITLE", "Example"));
        *nitems_ret = strlen((char *)*prop_ret); *format_ret = 8; return Success;
    }
    if (property == ATOM_CLIENT_LIST && w == ROOT_WINDOW) {
        unsigned long *v = malloc(sizeof(unsigned long)); *v = ACTIVE_WINDOW;
        *prop_ret = (unsigned char *)v; *nitems_ret = 1; return Success;
    }
    return Success;
}

Status XGetClassHint(Display *d, Window w, XClassHint *hint) {
    (void)d;
    if (w != ACTIVE_WINDOW) return 0;
    hint->res_name = strdup("google-chrome");
    hint->res_class = strdup(env_str("FAKE_ACTIVE_CLASS", "Google-chrome"));
    return 1;
}
Status XFetchName(Display *d, Window w, char **name_ret) { (void)d; (void)w; *name_ret = NULL; return 0; }
Status XSendEvent(Display *d, Window w, Bool propagate, long mask, XEvent *ev) {
    (void)d; (void)w; (void)propagate; (void)mask;
    fprintf(stderr, "EVENT raise window=%lu\n", ev->xclient.window);
    return 1;
}

Bool XTestQueryExtension(Display *d, int *a, int *b, int *c, int *e) { (void)d; *a = *b = *c = *e = 0; return True; }
int XTestFakeMotionEvent(Display *d, int screen, int x, int y, unsigned long delay) {
    (void)d; (void)screen; (void)delay;
    init_pointer();
    pointer_x = x; pointer_y = y;
    return 1;
}
int XTestFakeButtonEvent(Display *d, unsigned int button, Bool is_press, unsigned long delay) {
    (void)d; (void)delay;
    init_pointer();
    if (is_press) {
        fprintf(stderr, "EVENT button %u at %d,%d\n", button, pointer_x, pointer_y);
        button_presses++;
        int drift = env_int("FAKE_POINTER_DRIFT_AFTER_BUTTONS", -1);
        if (drift >= 0 && button_presses == drift) { pointer_x += 50; pointer_y += 50; }
    }
    return 1;
}
int XTestFakeKeyEvent(Display *d, unsigned int keycode, Bool is_press, unsigned long delay) {
    (void)d; (void)delay;
    if (is_press) {
        fprintf(stderr, "EVENT key 0x%lx\n", (unsigned long)keymap[keycode & 0xFF]);
        key_presses++;
    }
    return 1;
}

XScreenSaverInfo *XScreenSaverAllocInfo(void) { return calloc(1, sizeof(XScreenSaverInfo)); }
Status XScreenSaverQueryInfo(Display *d, Window w, XScreenSaverInfo *info) { (void)d; (void)w; info->idle = 5000; return 1; }
