/* Stand-in for <X11/Xlib.h>, for test/linux-driver.test.js only.
 *
 * It declares just the parts of Xlib that native/linux/browser-input/main.c
 * uses, with the real signatures, so the driver's own logic (its JSON, the
 * guard, typing, scrolling) can be compiled and run on a machine that has no
 * X11 — a Mac, a CI box. The functions are implemented by ../fake-x11.c, which
 * plays a scripted desktop and logs the input it is asked to send.
 * It is NOT used to build the real driver. */
#ifndef FAKE_XLIB_H
#define FAKE_XLIB_H

typedef struct _FakeDisplay Display;
typedef unsigned long XID;
typedef XID Window;
typedef unsigned long Atom;
typedef XID KeySym;
typedef unsigned char KeyCode;
typedef unsigned long Time;
typedef int Bool;
typedef int Status;

#define True 1
#define False 0
#define None 0L
#define NoSymbol 0L
#define CurrentTime 0L
#define Success 0
#define ClientMessage 33
#define SubstructureNotifyMask (1L << 19)
#define SubstructureRedirectMask (1L << 20)

typedef struct {
    int type;
    Display *display;
    XID resourceid;
    unsigned long serial;
    unsigned char error_code;
    unsigned char request_code;
    unsigned char minor_code;
} XErrorEvent;

typedef struct {
    int type;
    unsigned long serial;
    Bool send_event;
    Display *display;
    Window window;
    Atom message_type;
    int format;
    union { char b[20]; short s[10]; long l[5]; } data;
} XClientMessageEvent;

typedef union _XEvent {
    int type;
    XClientMessageEvent xclient;
    long pad[24];
} XEvent;

typedef int (*XErrorHandler)(Display *, XErrorEvent *);

Display *XOpenDisplay(const char *name);
int XCloseDisplay(Display *d);
int XDefaultScreen(Display *d);
Window XRootWindow(Display *d, int screen);
#define DefaultScreen(d) XDefaultScreen(d)
#define RootWindow(d, s) XRootWindow(d, s)
XErrorHandler XSetErrorHandler(XErrorHandler h);
int XGetErrorText(Display *d, int code, char *buf, int len);
Bool XQueryPointer(Display *d, Window w, Window *root_ret, Window *child_ret,
                   int *root_x, int *root_y, int *win_x, int *win_y, unsigned int *mask);
int XFlush(Display *d);
KeyCode XKeysymToKeycode(Display *d, KeySym ks);
int XDisplayKeycodes(Display *d, int *min_kc, int *max_kc);
KeySym *XGetKeyboardMapping(Display *d, KeyCode first, int count, int *per_code);
int XChangeKeyboardMapping(Display *d, int first, int per_code, KeySym *syms, int count);
int XFree(void *p);
Atom XInternAtom(Display *d, const char *name, Bool only_if_exists);
int XGetWindowProperty(Display *d, Window w, Atom property, long offset, long length, Bool del,
                       Atom req_type, Atom *type_ret, int *format_ret, unsigned long *nitems_ret,
                       unsigned long *after_ret, unsigned char **prop_ret);
Status XFetchName(Display *d, Window w, char **name_ret);
Status XSendEvent(Display *d, Window w, Bool propagate, long mask, XEvent *ev);

#endif
