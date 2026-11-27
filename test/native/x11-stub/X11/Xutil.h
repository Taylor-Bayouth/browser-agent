/* Stand-in for <X11/Xutil.h> — see Xlib.h in this folder. */
#ifndef FAKE_XUTIL_H
#define FAKE_XUTIL_H
#include <X11/Xlib.h>
typedef struct { char *res_name; char *res_class; } XClassHint;
Status XGetClassHint(Display *d, Window w, XClassHint *hint);
#endif
