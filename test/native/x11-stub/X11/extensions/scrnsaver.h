/* Stand-in for <X11/extensions/scrnsaver.h> — see ../Xlib.h. */
#ifndef FAKE_SCRNSAVER_H
#define FAKE_SCRNSAVER_H
#include <X11/Xlib.h>
typedef struct { Window window; int state; int kind; unsigned long til_or_since; unsigned long idle; unsigned long eventMask; } XScreenSaverInfo;
XScreenSaverInfo *XScreenSaverAllocInfo(void);
Status XScreenSaverQueryInfo(Display *d, Window w, XScreenSaverInfo *info);
#endif
