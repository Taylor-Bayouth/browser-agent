/* Stand-in for <X11/extensions/XTest.h> — see ../Xlib.h. */
#ifndef FAKE_XTEST_H
#define FAKE_XTEST_H
#include <X11/Xlib.h>
Bool XTestQueryExtension(Display *d, int *event_base, int *error_base, int *major, int *minor);
int XTestFakeMotionEvent(Display *d, int screen, int x, int y, unsigned long delay);
int XTestFakeButtonEvent(Display *d, unsigned int button, Bool is_press, unsigned long delay);
int XTestFakeKeyEvent(Display *d, unsigned int keycode, Bool is_press, unsigned long delay);
#endif
