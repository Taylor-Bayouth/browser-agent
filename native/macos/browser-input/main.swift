// browser-input — macOS OS-level mouse/keyboard driver for Browser Agent.
//
// Posts CGEvents at the HID-system level so the input is indistinguishable
// from a real mouse/keyboard to the in-page JavaScript world. Requires
// Accessibility permission for the calling process (Terminal, Node, etc.) in
// System Settings → Privacy & Security → Accessibility.
//
// Reads newline-delimited JSON commands on stdin, writes newline-delimited
// JSON responses on stdout. This avoids per-action process spawn overhead.
//
// Command shape:
//   { "id": "<corr>", "op": "move",   "x": 412, "y": 287,
//                     "speedPxPerSec": 1400, "jitterPx": 2 }
//   { "id": "<corr>", "op": "click",  "button": "left", "x": 412, "y": 287 }
//   { "id": "<corr>", "op": "down",   "button": "left" }
//   { "id": "<corr>", "op": "up",     "button": "left" }
//   { "id": "<corr>", "op": "type",   "text": "hello",
//                     "delayMsMin": 25, "delayMsMax": 85 }
//   { "id": "<corr>", "op": "key",    "key": "Return",
//                     "modifiers": ["cmd","shift"] }
//   { "id": "<corr>", "op": "scroll", "dx": 0, "dy": -120, "x": 412, "y": 287 }
//   { "id": "<corr>", "op": "scrollGesture", "dx": 0, "dy": -400,
//                     "durationMs": 400, "jitterPx": 3, "x": 412, "y": 287 }
//   { "id": "<corr>", "op": "pos" }                          // returns cursor
//   { "id": "<corr>", "op": "ping" }
//   { "id": "<corr>", "op": "axtrusted" }                    // Accessibility check
//   { "id": "<corr>", "op": "axprompt" }                     // request Accessibility prompt
//   { "id": "<corr>", "op": "frontapp" }                     // frontmost app: pid, name, bundle id
//   { "id": "<corr>", "op": "webarea", "pid": 123 }          // web areas of that app's front window
//   { "id": "<corr>", "op": "idle" }                         // real-user input idle
//   { "id": "<corr>", "op": "raise", "pid": 123 }            // foreground a pid
//   { "id": "<corr>", "op": "version" }                      // driver build version
//   { "id": "<corr>", "op": "keycode", "char": "a", "modifiers": ["cmd"] }   // which key that is (no input)
//
// Started with --status, it is instead a menu bar icon for a run: see
// "Status icon" near the end.
//
// The guard. Every op that sends input takes an optional "pid": the process the
// input is meant for. When it is given, the driver itself checks, immediately
// before each event goes out, that
//   - that process is the active (frontmost) app, and
//   - for a click, a button press or a scroll: the window under the pointer
//     belongs to that process, and the point is not under the menu bar or Dock.
// If not, nothing (further) is sent and the reply is ok:false with a "code"
// ("not-frontmost", "not-over-window" or "pointer-moved") and data.done saying
// how much of the op had already gone out (0 = nothing). The caller checks too,
// but only the driver can check at the instant the event is posted.
//
// click and the scroll ops take "x"/"y": where the pointer must be. If it is
// somewhere else by then — a person nudged the mouse — the driver moves it back
// first (at "moveSpeedPxPerSec", with "moveJitterPx"), so the event never lands
// "wherever the pointer happens to be".
//
// Response shape:
//   { "id": "<corr>", "ok": true,  "data": { ... } }
//   { "id": "<corr>", "ok": false, "error": "...", "code": "...", "data": { ... } }

import Foundation
import CoreGraphics
import AppKit
import Carbon.HIToolbox

// Driver build version. Bump whenever the driver's input behavior or protocol
// changes. preflight compares this against the version it expects and rebuilds
// an outdated binary, so a `git pull` that updates this source actually reaches
// the running driver. Keep in lockstep with DRIVER_VERSION in lib/driver.js.
//
//   3: frontapp is live and reports the pid; input ops take "pid" (the guard)
//      and click/scroll take x/y; keys follow the keyboard layout; typed
//      characters carry their own key codes; type reports how far it got.
let DRIVER_VERSION = 4

// ─── JSON I/O ────────────────────────────────────────────────────────────────

func writeResponse(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []) else { return }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

func ok(_ id: String, _ data: [String: Any] = [:]) {
    writeResponse(["id": id, "ok": true, "data": data])
}

func fail(_ id: String, _ msg: String, code: String? = nil, data: [String: Any]? = nil) {
    var obj: [String: Any] = ["id": id, "ok": false, "error": msg]
    if let code = code { obj["code"] = code }
    if let data = data { obj["data"] = data }
    writeResponse(obj)
}

// Reject NaN/±Infinity before they reach the geometry math. Swift traps when
// converting a non-finite Double to Int (e.g. `Int(ceil(NaN))` in humanMove's
// step count), which would kill this long-lived helper on a single bad command.
// A bad coordinate can reach us if the caller's page→screen mapping divides by
// an undefined viewport metric, so guard at the boundary rather than trust it.
func finite(_ v: Double?) -> Double? {
    guard let v = v, v.isFinite else { return nil }
    return v
}

func number(_ v: Any?) -> Double? {
    return finite((v as? NSNumber)?.doubleValue)
}

// A whole number that fits in Int32, or nil. Converting an out-of-range Double
// traps, so scroll deltas and pids are checked here.
func int32(_ v: Any?) -> Int32? {
    guard let d = number(v), d >= Double(Int32.min), d <= Double(Int32.max) else { return nil }
    return Int32(d.rounded())
}

// The point an op names with "x"/"y", when it names one.
func point(_ cmd: [String: Any]) -> CGPoint? {
    guard let x = number(cmd["x"]), let y = number(cmd["y"]) else { return nil }
    return CGPoint(x: x, y: y)
}

// ─── Which app is in front ───────────────────────────────────────────────────
//
// NSWorkspace.frontmostApplication is refreshed only while the main run loop
// runs, and this program never runs one: read as-is it keeps returning whatever
// was in front when the helper started. Two things here are live instead:
//   - a NEWLY CREATED NSRunningApplication reports the current isActive, and
//   - one pass of the run loop brings NSWorkspace up to date.
// (Both measured on macOS 27 with a long-running helper while switching apps.)

// Is this process the active app right now?
func isActiveApp(_ pid: pid_t) -> Bool {
    return NSRunningApplication(processIdentifier: pid)?.isActive ?? false
}

// The active app right now, or nil when none can be confirmed (for example
// while the login window or a screen saver has the screen).
func frontmostApp() -> NSRunningApplication? {
    CFRunLoopRunInMode(CFRunLoopMode.defaultMode, 0, true)
    if let cached = NSWorkspace.shared.frontmostApplication,
       let fresh = NSRunningApplication(processIdentifier: cached.processIdentifier),
       fresh.isActive {
        return fresh
    }
    // The cached answer did not check out: ask every running app afresh.
    for app in NSWorkspace.shared.runningApplications {
        if let fresh = NSRunningApplication(processIdentifier: app.processIdentifier), fresh.isActive {
            return fresh
        }
    }
    return nil
}

func describe(_ app: NSRunningApplication?) -> [String: Any] {
    return [
        "pid": Int(app?.processIdentifier ?? 0),
        "bundleId": app?.bundleIdentifier ?? "",
        "name": app?.localizedName ?? "",
    ]
}

// ─── Which window is under a point ───────────────────────────────────────────

func executablePath(_ pid: pid_t) -> String {
    var buf = [CChar](repeating: 0, count: 4096)
    let n = proc_pidpath(pid, &buf, UInt32(buf.count))
    return n > 0 ? String(cString: buf) : ""
}

// Two system processes own surfaces that sit above every app and still let a
// click through to the window beneath: the Dock (its layer covers the whole
// desktop, not just the strip of icons) and the window server (the mouse
// pointer itself is a small window of its own, as is the menu bar strip). They
// are skipped; the strip of Dock icons and the menu bar are caught by
// onUsableScreen below instead.
func letsClicksThrough(_ pid: pid_t, ownerName: String) -> Bool {
    if NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.dock" { return true }
    let path = executablePath(pid)
    if !path.isEmpty { return path.hasSuffix("/WindowServer") }
    return ownerName == "Window Server"
}

// The owner of the frontmost window that covers `p`, or nil when there is none.
func windowOwner(at p: CGPoint) -> (pid: pid_t, name: String)? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    for w in list {   // front to back
        guard let b = w[kCGWindowBounds as String] as? [String: Any],
              let rect = CGRect(dictionaryRepresentation: b as CFDictionary),
              rect.contains(p) else { continue }
        let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
        if alpha <= 0 { continue }
        let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
        let name = (w[kCGWindowOwnerName as String] as? String) ?? ""
        if letsClicksThrough(pid, ownerName: name) { continue }
        return (pid, name)
    }
    return nil
}

// Is `p` (Quartz coordinates, origin top-left) on the part of a screen that
// apps can use — not under the menu bar, and not under a Dock that is showing?
func onUsableScreen(_ p: CGPoint) -> Bool {
    guard let primary = NSScreen.screens.first else { return true }
    // visibleFrame is in AppKit coordinates (origin bottom-left of the primary screen).
    let flipped = CGPoint(x: p.x, y: primary.frame.height - p.y)
    for screen in NSScreen.screens where screen.visibleFrame.contains(flipped) { return true }
    return false
}

// ─── The guard ───────────────────────────────────────────────────────────────

struct Refusal {
    let code: String
    let message: String
    var data: [String: Any]
}

// The process an op says its input is for, if it says.
func guardedPid(_ cmd: [String: Any]) -> pid_t? {
    guard let pid = int32(cmd["pid"]), pid > 0 else { return nil }
    return pid
}

// nil when input for `pid` may go out now; otherwise why not. With `at`, also
// checks that an event at that point would land on a window of that process.
func refusal(for pid: pid_t?, at p: CGPoint? = nil) -> Refusal? {
    guard let pid = pid else { return nil }   // the caller did not ask for the check
    if !isActiveApp(pid) {
        let front = frontmostApp()
        let name = front?.localizedName ?? "no app"
        return Refusal(code: "not-frontmost",
                       message: "process \(pid) is not the frontmost app (in front: \(name))",
                       data: ["front": describe(front)])
    }
    guard let p = p else { return nil }
    if !onUsableScreen(p) {
        return Refusal(code: "not-over-window",
                       message: "the point (\(Int(p.x)), \(Int(p.y))) is under the menu bar or the Dock, or off screen",
                       data: [:])
    }
    guard let owner = windowOwner(at: p) else {
        return Refusal(code: "not-over-window",
                       message: "no window at (\(Int(p.x)), \(Int(p.y)))", data: [:])
    }
    if owner.pid != pid {
        return Refusal(code: "not-over-window",
                       message: "the window at (\(Int(p.x)), \(Int(p.y))) belongs to \(owner.name), not to process \(pid)",
                       data: ["owner": ["pid": Int(owner.pid), "name": owner.name]])
    }
    return nil
}

func refuse(_ id: String, _ r: Refusal, done: Double = 0, extra: [String: Any] = [:]) {
    var data = r.data
    data["done"] = done
    for (k, v) in extra { data[k] = v }
    fail(id, r.message, code: r.code, data: data)
}

// ─── Accessibility geometry ─────────────────────────────────────────────────

func axString(_ el: AXUIElement, _ attr: CFString) -> String? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr, &value) == .success else { return nil }
    return value as? String
}

func axElement(_ el: AXUIElement, _ attr: CFString) -> AXUIElement? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr, &value) == .success,
          let v = value,
          CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &value) == .success else { return [] }
    return (value as? [AXUIElement]) ?? []
}

func axPoint(_ el: AXUIElement, _ attr: CFString) -> CGPoint? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr, &value) == .success,
          let v = value,
          CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    let axv = v as! AXValue
    guard AXValueGetType(axv) == .cgPoint else { return nil }
    var p = CGPoint.zero
    AXValueGetValue(axv, .cgPoint, &p)
    return p
}

func axSize(_ el: AXUIElement, _ attr: CFString) -> CGSize? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr, &value) == .success,
          let v = value,
          CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    let axv = v as! AXValue
    guard AXValueGetType(axv) == .cgSize else { return nil }
    var s = CGSize.zero
    AXValueGetValue(axv, .cgSize, &s)
    return s
}

// Every web area in a window, searched breadth-first. A web area is recorded
// but not searched inside (its children are page content, which can be huge);
// the rest of the tree is browser interface. `maxNodes` bounds the walk.
func findAXWebAreas(in root: AXUIElement, maxNodes: Int = 800) -> [AXUIElement] {
    var found: [AXUIElement] = []
    var queue = [root]
    var index = 0
    while index < queue.count && index < maxNodes {
        let el = queue[index]
        index += 1
        if axString(el, kAXRoleAttribute as CFString) == "AXWebArea" {
            found.append(el)
            continue
        }
        queue.append(contentsOf: axChildren(el))
    }
    return found
}

// The on-screen frames of the web areas in the front window of process `pid`.
// A normal window has one: the page. A window with DevTools docked has two, so
// all are returned and the caller picks the one the size of the page's viewport.
func webAreaFrames(of pid: pid_t) -> [[String: Any]] {
    let axApp = AXUIElementCreateApplication(pid)
    let window = axElement(axApp, kAXFocusedWindowAttribute as CFString)
              ?? axElement(axApp, kAXMainWindowAttribute as CFString)
    guard let root = window else { return [] }
    var frames: [[String: Any]] = []
    for area in findAXWebAreas(in: root) {
        guard let p = axPoint(area, kAXPositionAttribute as CFString),
              let s = axSize(area, kAXSizeAttribute as CFString),
              p.x.isFinite, p.y.isFinite, s.width.isFinite, s.height.isFinite,
              s.width > 0, s.height > 0 else { continue }
        frames.append(["x": p.x, "y": p.y, "width": s.width, "height": s.height])
    }
    return frames
}

// ─── Mouse ───────────────────────────────────────────────────────────────────

// Where the pointer is now, in Quartz coordinates (origin top-left), read from
// the window server.
func currentMousePos() -> CGPoint {
    if let p = CGEvent(source: nil)?.location { return p }
    let m = NSEvent.mouseLocation
    guard let screen = NSScreen.screens.first else { return CGPoint(x: m.x, y: m.y) }
    return CGPoint(x: m.x, y: screen.frame.height - m.y)
}

func distance(_ a: CGPoint, _ b: CGPoint) -> Double {
    return Double(hypot(a.x - b.x, a.y - b.y))
}

func cgButton(_ name: String) -> CGMouseButton {
    switch name {
    case "right":  return .right
    case "center", "middle": return .center
    default:       return .left
    }
}

func mouseEventType(_ button: CGMouseButton, down: Bool) -> CGEventType {
    switch button {
    case .right:  return down ? .rightMouseDown : .rightMouseUp
    case .center: return down ? .otherMouseDown : .otherMouseUp
    default:      return down ? .leftMouseDown  : .leftMouseUp
    }
}

// Tracks whether the left button is currently held. While it is, motion must be
// posted as `.leftMouseDragged` (not `.mouseMoved`) or apps won't extend a text
// selection / drag — a plain move with the button down is ignored as a gesture.
var leftButtonDown = false

// Monotonic clock (unaffected by wall-clock adjustments), in seconds.
func monoNowSecs() -> Double {
    return Double(DispatchTime.now().uptimeNanoseconds) / 1_000_000_000
}

// Timestamp of the last input event WE injected. The agent posts events to the
// HID event tap, so they're indistinguishable from real hardware via
// secondsSinceLastEventType. The `idle` op compares the system's last-event time
// against this to tell the user's input apart from the agent's own. 0 = never.
var lastSelfInputMono: Double = 0
func markSelfInput() { lastSelfInputMono = monoNowSecs() }

// Every event this driver posts has its modifier flags set explicitly. An event
// created without them inherits whatever modifier is held at that moment — by a
// person, or left over from a chord — which would turn a click into a
// Command-click (a new tab), a scroll into a zoom, a letter into a shortcut.

func postMouseMove(to p: CGPoint) {
    let type: CGEventType = leftButtonDown ? .leftMouseDragged : .mouseMoved
    let ev = CGEvent(mouseEventSource: nil, mouseType: type,
                     mouseCursorPosition: p, mouseButton: .left)
    ev?.flags = []
    ev?.post(tap: .cghidEventTap)
}

func postMouseButton(_ button: CGMouseButton, down: Bool, at p: CGPoint, clickCount: Int64 = 1) {
    let type = mouseEventType(button, down: down)
    let ev = CGEvent(mouseEventSource: nil, mouseType: type,
                     mouseCursorPosition: p, mouseButton: button)
    ev?.setIntegerValueField(.mouseEventClickState, value: clickCount)
    ev?.flags = []
    ev?.post(tap: .cghidEventTap)
}

// Humanlike mouse motion. A teleport — `CGEvent(... mouseMoved ...)` posted
// once at the target — is the canonical bot tell. Instead we:
//
//   1. Build a cubic Bezier from current → target with two control points
//      offset perpendicular to the straight-line path. Magnitude of the
//      offset is ~10% of total distance, with a random sign so half the
//      moves curve "left" of the straight line and half "right". This gives
//      the path subtle arc-shape variation across clicks.
//   2. Sample the curve in 60Hz steps for `dist / speedPxPerSec` seconds.
//      Slow elements (1400 px/s default) take ~250ms to cross 350px — well
//      inside the human range.
//   3. Apply ease-in-out timing so the cursor accelerates from rest and
//      decelerates into the target instead of moving at constant velocity.
//   4. Add per-frame uniform jitter (`jitterPx`) so consecutive samples
//      don't sit exactly on the curve.
//
// All four ingredients are visible in the trace if a detector logs mouse
// events — leaving any of them off would fingerprint the agent.
func humanMove(to target: CGPoint, speedPxPerSec: Double, jitterPx: Double) {
    let start = currentMousePos()
    let dx = target.x - start.x
    let dy = target.y - start.y
    let dist = sqrt(dx*dx + dy*dy)
    if dist < 0.5 {
        // Already there. Single move keeps the cursor's reported position
        // exact (and avoids dividing by zero below).
        postMouseMove(to: target)
        return
    }

    let speed = max(speedPxPerSec, 50)  // floor prevents accidental hangs
    let durationMs = (dist / speed) * 1000.0
    let frameMs: Double = 16.0           // ~60Hz, matches a typical display
    let steps = max(2, Int(ceil(durationMs / frameMs)))

    // Perpendicular unit vector to the direct path. `(nx, ny) = (-dy, dx)/dist`
    // rotates the direction vector 90° — moving the control points along this
    // axis bows the curve sideways without affecting start/end.
    let nx = -dy / dist
    let ny = dx / dist
    let sway = dist * 0.10 * Double.random(in: -1...1)
    // Cubic Bezier control points at the 1/3 and 2/3 distance marks. The
    // second point's sway is halved so the curve relaxes back toward the
    // target — gives a "reach" shape rather than a symmetric arc.
    let c1 = CGPoint(x: start.x + dx * 0.33 + nx * sway,
                     y: start.y + dy * 0.33 + ny * sway)
    let c2 = CGPoint(x: start.x + dx * 0.66 + nx * sway * 0.5,
                     y: start.y + dy * 0.66 + ny * sway * 0.5)

    for i in 1...steps {
        let t = Double(i) / Double(steps)
        // Quadratic ease-in-out: te(0)=0, te(0.5)=0.5, te(1)=1, te'(0)=te'(1)=0.
        let te = t < 0.5 ? 2*t*t : -1 + (4 - 2*t)*t
        // Cubic Bezier: B(t) = (1-t)³·P₀ + 3(1-t)²·t·P₁ + 3(1-t)·t²·P₂ + t³·P₃
        let u = 1 - te
        let bx = u*u*u*start.x + 3*u*u*te*c1.x + 3*u*te*te*c2.x + te*te*te*target.x
        let by = u*u*u*start.y + 3*u*u*te*c1.y + 3*u*te*te*c2.y + te*te*te*target.y
        let jx = jitterPx > 0 ? Double.random(in: -jitterPx...jitterPx) : 0
        let jy = jitterPx > 0 ? Double.random(in: -jitterPx...jitterPx) : 0
        postMouseMove(to: CGPoint(x: bx + jx, y: by + jy))
        usleep(useconds_t(frameMs * 1000))
    }
    // Final exact-target move so the cursor lands precisely where the
    // caller asked, regardless of accumulated rounding.
    postMouseMove(to: target)
}

// Put the pointer on the point an op names, if it names one and the pointer is
// not already there (someone moved the mouse since it was parked). Returns
// where the pointer now is.
func aim(_ cmd: [String: Any]) -> CGPoint {
    guard let target = point(cmd) else { return currentMousePos() }
    if distance(currentMousePos(), target) > 0.5 {
        humanMove(to: target,
                  speedPxPerSec: number(cmd["moveSpeedPxPerSec"]) ?? 1400,
                  jitterPx: number(cmd["moveJitterPx"]) ?? 0)
    }
    return target
}

// ─── Keyboard ────────────────────────────────────────────────────────────────

// Keys that are the same physical key on every layout.
let NAMED_KEYS: [String: CGKeyCode] = [
    "return": 0x24, "enter": 0x24,
    "tab": 0x30,
    "space": 0x31,
    "delete": 0x33, "backspace": 0x33,
    "escape": 0x35, "esc": 0x35,
    "left": 0x7B, "right": 0x7C, "down": 0x7D, "up": 0x7E,
    "home": 0x73, "end": 0x77,
    "pageup": 0x74, "pagedown": 0x79,
    "f1": 0x7A, "f2": 0x78, "f3": 0x63, "f4": 0x76,
    "f5": 0x60, "f6": 0x61, "f7": 0x62, "f8": 0x64,
    "f9": 0x65, "f10": 0x6D, "f11": 0x67, "f12": 0x6F,
]

let KEY_RETURN: CGKeyCode = 0x24

// Letter and digit positions on a US keyboard: the last resort when no keyboard
// layout can be read. Everything else goes through the layout (below), because
// these positions are wrong elsewhere — on a French keyboard the key in the US
// "A" position types "q", so a select-all sent to it would be Command-Q.
let US_KEYS: [String: CGKeyCode] = [
    "a": 0x00, "b": 0x0B, "c": 0x08, "d": 0x02, "e": 0x0E, "f": 0x03,
    "g": 0x05, "h": 0x04, "i": 0x22, "j": 0x26, "k": 0x28, "l": 0x25,
    "m": 0x2E, "n": 0x2D, "o": 0x1F, "p": 0x23, "q": 0x0C, "r": 0x0F,
    "s": 0x01, "t": 0x11, "u": 0x20, "v": 0x09, "w": 0x0D, "x": 0x07,
    "y": 0x10, "z": 0x06,
    "0": 0x1D, "1": 0x12, "2": 0x13, "3": 0x14, "4": 0x15,
    "5": 0x17, "6": 0x16, "7": 0x1A, "8": 0x1C, "9": 0x19,
]

// The keys of the main typing block (letters, digits, punctuation, space),
// leaving out Return, Tab and Delete, which are named keys. The number pad is
// left out on purpose: its keys also produce digits and "+", and a keyboard may
// not have one.
let TYPING_KEYS: [UInt16] = (0x00...0x32).filter { ![0x24, 0x30, 0x33, 0x34].contains($0) }

func modifierFlags(_ names: [String]) -> CGEventFlags {
    var f: CGEventFlags = []
    for n in names {
        switch n.lowercased() {
        case "cmd", "command", "meta": f.insert(.maskCommand)
        case "shift":                   f.insert(.maskShift)
        case "alt", "option":           f.insert(.maskAlternate)
        case "ctrl", "control":         f.insert(.maskControl)
        case "fn":                      f.insert(.maskSecondaryFn)
        default: break
        }
    }
    return f
}

// The same modifiers in the form UCKeyTranslate takes (Carbon modifier bits).
func carbonModifiers(_ flags: CGEventFlags) -> UInt32 {
    var m: UInt32 = 0
    if flags.contains(.maskCommand)   { m |= UInt32(cmdKey) }
    if flags.contains(.maskShift)     { m |= UInt32(shiftKey) }
    if flags.contains(.maskAlternate) { m |= UInt32(optionKey) }
    if flags.contains(.maskControl)   { m |= UInt32(controlKey) }
    return m
}

// The layout data of a keyboard input source (nil for input methods that have none).
func layoutData(_ source: TISInputSource?) -> Data? {
    guard let source = source,
          let ptr = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return nil }
    return Unmanaged<CFData>.fromOpaque(ptr).takeUnretainedValue() as Data
}

// An installed keyboard layout by its id (for example "com.apple.keylayout.French"),
// whether or not it is switched on. Used by the `keycode` op, so the layout
// handling can be checked without changing anyone's keyboard settings.
func layoutData(named id: String) -> Data? {
    let filter = [kTISPropertyInputSourceID as String: id] as CFDictionary
    guard let list = TISCreateInputSourceList(filter, true)?.takeRetainedValue() as? [TISInputSource] else { return nil }
    return layoutData(list.first)
}

// The layouts to consult for a key, best first: the one in use, then the one
// macOS itself falls back to for shortcuts when the layout in use has no Latin
// letters (Greek, Arabic, …).
func activeLayouts() -> [Data] {
    // Layout changes reach this process through the run loop; turn it once.
    CFRunLoopRunInMode(CFRunLoopMode.defaultMode, 0, true)
    return [
        layoutData(TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue()),
        layoutData(TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue()),
    ].compactMap { $0 }
}

// What one key produces on a layout with the given (Carbon) modifiers held.
func translate(_ layout: Data, key: UInt16, modifiers: UInt32) -> String? {
    return layout.withUnsafeBytes { raw -> String? in
        guard let base = raw.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return nil }
        var deadKeys: UInt32 = 0
        var chars = [UniChar](repeating: 0, count: 4)
        var length = 0
        let status = UCKeyTranslate(base, key, UInt16(kUCKeyActionDown), (modifiers >> 8) & 0xFF,
                                    UInt32(LMGetKbdType()), OptionBits(1 << kUCKeyTranslateNoDeadKeysBit),
                                    &deadKeys, chars.count, &length, &chars)
        guard status == noErr, length > 0 else { return nil }
        return String(utf16CodeUnits: chars, count: length)
    }
}

// The key that carries `char` when `flags` are held, for a shortcut such as
// Command-A. Looked up in the keyboard layout, so it is the key a person would
// press: on a French keyboard Command-A is the key in the US "Q" position.
// Control is left out of the lookup because it turns letters into control codes.
func shortcutKey(_ char: String, flags: CGEventFlags, layouts: [Data]) -> CGKeyCode? {
    let wanted = char.lowercased()
    let held = carbonModifiers(flags) & ~UInt32(controlKey)
    for layout in layouts {
        // With the modifiers first: some layouts move letters while Command is
        // down (Dvorak – QWERTY ⌘). Then bare, for a layout that maps nothing there.
        for modifiers in [held, 0] {
            for key in TYPING_KEYS {
                if let s = translate(layout, key: key, modifiers: modifiers), s.lowercased() == wanted {
                    return CGKeyCode(key)
                }
            }
        }
    }
    return US_KEYS[wanted]
}

struct KeyStroke {
    let key: CGKeyCode
    let flags: CGEventFlags
}

// For typing: every character the layout can produce with a single key press,
// alone or with Shift, Option or both — whichever needs the fewest modifiers.
func typingMap(_ layout: Data) -> [String: KeyStroke] {
    var map: [String: KeyStroke] = [:]
    let states: [CGEventFlags] = [[], [.maskShift], [.maskAlternate], [.maskShift, .maskAlternate]]
    for flags in states {
        for key in TYPING_KEYS {
            guard let s = translate(layout, key: key, modifiers: carbonModifiers(flags)), map[s] == nil else { continue }
            if s.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) { continue }
            map[s] = KeyStroke(key: CGKeyCode(key), flags: flags)
        }
    }
    return map
}

// Press and release one key. The flags are set on both events; the key-up
// carries none, so a modifier never stays asserted in the system's state —
// otherwise Cmd+A would leave Command "held" and the characters typed next
// would be read as shortcuts (new tab, URL bar, DevTools).
func postKeyStroke(_ key: CGKeyCode, flags: CGEventFlags) {
    let down = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: true)
    let up   = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false)
    down?.flags = flags
    up?.flags = []
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
}

// A character no key on the layout produces (an emoji, a letter from another
// script): sent as a key event whose payload is the literal text — the path
// input methods use to commit composed text.
func postLiteral(_ s: String) {
    let utf16 = Array(s.utf16)
    let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
    let up   = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
    down?.flags = []
    up?.flags = []
    utf16.withUnsafeBufferPointer { buf in
        down?.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: buf.baseAddress)
        up?.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: buf.baseAddress)
    }
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
}

// Which key a `key` op names, or nil.
func keyCode(named keyName: String, flags: CGEventFlags, layouts: [Data]) -> CGKeyCode? {
    if let named = NAMED_KEYS[keyName.lowercased()] { return named }
    if keyName.count == 1 { return shortcutKey(keyName, flags: flags, layouts: layouts) }
    return nil
}

// Type text the way a keyboard does: each character is the key (and Shift or
// Option) that produces it on the current layout, so the page sees that key's
// own code. A line break is the Return key: sent as literal text, a line break
// is dropped by the browser. A tab is sent as literal text and lands in the
// field as a tab; the Tab key would move the focus to another control, and the
// rest of the text would be typed into that.
//
// Before every character the guard is consulted; if the app is no longer in
// front, typing stops there. Returns how many characters went out, how many
// there were, and the refusal that stopped it (nil when all of it was typed).
func typeText(_ text: String, delayMsMin: Int, delayMsMax: Int, settleMs: Int, pid: pid_t?) -> (typed: Int, total: Int, stopped: Refusal?) {
    let chars = Array(text)
    let map = activeLayouts().first.map(typingMap) ?? [:]
    let lo = max(0, min(delayMsMin, delayMsMax))
    let hi = max(lo, delayMsMax)

    // Settle before the first keystroke. The preceding focus-click and Cmd+A
    // select-all need a beat to commit in Chrome and to release the Command
    // modifier; posting the first char too soon makes it land as a Cmd-chord (or
    // before focus is committed) and get dropped. The inter-keystroke delay below
    // only runs *after* each char, so the first one has no cushion without this.
    if settleMs > 0 { usleep(useconds_t(settleMs * 1000)) }

    var typed = 0
    for ch in chars {
        if let r = refusal(for: pid) { return (typed, chars.count, r) }
        let s = String(ch)
        if s == "\n" || s == "\r" || s == "\r\n" {
            postKeyStroke(KEY_RETURN, flags: [])
        } else if let stroke = map[s] ?? map[s.precomposedStringWithCanonicalMapping] {
            postKeyStroke(stroke.key, flags: stroke.flags)
        } else {
            postLiteral(s)
        }
        typed += 1
        markSelfInput()
        let d = lo == hi ? lo : Int.random(in: lo...hi)
        if d > 0 { usleep(useconds_t(d * 1000)) }
    }
    return (typed, chars.count, nil)
}

// ─── Scroll ──────────────────────────────────────────────────────────────────

func scrollEvent(_ dy: Int32, _ dx: Int32) -> CGEvent? {
    // Pixel-precise scroll wheel event. `wheelCount: 2` to provide both axes.
    let ev = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
                     wheel1: dy, wheel2: dx, wheel3: 0)
    ev?.flags = []
    return ev
}

func postScroll(dx: Int32, dy: Int32) {
    scrollEvent(dy, dx)?.post(tap: .cghidEventTap)
}

// Humanlike trackpad-style scroll gesture. Distributes `dy`/`dx` across ~60fps
// frames with an ease-in-out curve, wrapped in the Began/Changed.../Ended phase
// sequence Chrome needs to latch onto inner sub-scrollers (overflow:auto divs).
// Per-frame jitter keeps the delta stream from looking machine-regular.
//
// `stillSafe` is asked before every frame; when it returns a refusal the
// gesture is closed properly (so the page is not left mid-gesture) and the
// fraction already sent is returned with it.
// A step of a scroll gesture, varied by up to jitterPx, but kept to the
// direction of the whole gesture (`total`): no step on an axis the gesture does
// not move along, and none that points back.
func alongOnly(_ step: Double, total: Int32, jitterPx: Double) -> Double {
    guard total != 0 else { return 0 }
    let varied = step + Double.random(in: -jitterPx...jitterPx)
    return total < 0 ? min(0, varied) : max(0, varied)
}

func postScrollGesture(dx: Int32, dy: Int32, durationMs: Double, jitterPx: Double,
                       stillSafe: () -> Refusal?) -> (done: Double, stopped: Refusal?) {
    let frameMs: Double = 16.0
    let steps = max(3, Int(ceil(durationMs / frameMs)))

    func easeInOut(_ t: Double) -> Double {
        t < 0.5 ? 2*t*t : -1 + (4-2*t)*t
    }
    func make(_ phase: Int64, _ w1: Int32, _ w2: Int32) -> CGEvent? {
        let e = scrollEvent(w1, w2)
        e?.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
        return e
    }
    // Zero-delta flush, then Ended: guarantees Chrome's fling-velocity sample
    // window ends at zero regardless of ease-in-out shape, preventing kinetic
    // scroll after Ended.
    func finish() {
        make(2, 0, 0)?.post(tap: .cghidEventTap)
        usleep(useconds_t(frameMs * 1000))
        make(4, 0, 0)?.post(tap: .cghidEventTap)
    }

    // kCGScrollPhaseBegan = 1, kCGScrollPhaseChanged = 2, kCGScrollPhaseEnded = 4
    make(1, 0, 0)?.post(tap: .cghidEventTap)
    usleep(useconds_t(frameMs * 1000))

    var prev: Double = 0
    for i in 1...steps {
        if let r = stillSafe() {
            finish()
            return (prev, r)
        }
        let cur = easeInOut(Double(i) / Double(steps))
        var dw1 = Double(dy) * (cur - prev)
        var dw2 = Double(dx) * (cur - prev)
        prev = cur
        if jitterPx > 0 {
            // Each step's size varies a little, as a hand's does — but only
            // along the way the gesture goes, and never back. A step that
            // pointed elsewhere (sideways, or the other way) makes Chrome give
            // the whole gesture to another scroller: measured, a frame at its
            // top then did not scroll half the time, because a first step that
            // pointed up went to the page around it.
            dw1 = alongOnly(dw1, total: dy, jitterPx: jitterPx)
            dw2 = alongOnly(dw2, total: dx, jitterPx: jitterPx)
        }
        make(2, Int32(dw1.rounded()), Int32(dw2.rounded()))?.post(tap: .cghidEventTap)
        markSelfInput()
        usleep(useconds_t(frameMs * 1000))
    }

    finish()
    return (1, nil)
}

// ─── Dispatch ────────────────────────────────────────────────────────────────

func handle(_ cmd: [String: Any]) {
    let id = (cmd["id"] as? String) ?? ""
    guard let op = cmd["op"] as? String else { fail(id, "missing op"); return }
    let pid = guardedPid(cmd)

    switch op {
    case "ping":
        ok(id, ["pong": true])

    case "version":
        // Build version, so preflight can detect an outdated binary and refresh
        // it (an older binary without this op replies ok:false → treated as v0).
        ok(id, ["version": DRIVER_VERSION])

    case "axtrusted":
        // Reports whether this process holds Accessibility permission. Without
        // it, CGEvent posting silently no-ops, so setup probes this up front.
        ok(id, ["trusted": AXIsProcessTrusted()])

    case "axprompt":
        // Ask macOS to show the Accessibility consent prompt for this process.
        // The user still has to approve it in System Settings; TCC cannot be
        // bypassed programmatically.
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        ok(id, ["trusted": AXIsProcessTrustedWithOptions(options)])

    case "frontapp":
        // The frontmost (foreground) app, read live — see "Which app is in
        // front" above. The executor compares its pid with the browser's.
        ok(id, describe(frontmostApp()))

    case "scroller":
        // How thick the Mac draws a scroll bar, in screen points, in the style
        // this Mac uses (overlaid on the content, or beside it). Chrome draws
        // its scroll bars at the Mac's size; an overlaid one appears over the
        // page's bottom and right edges when the page scrolls, and takes the
        // clicks there. (Version 4.)
        let style = NSScroller.preferredScrollerStyle
        ok(id, [
            "thickness": Double(NSScroller.scrollerWidth(for: .regular, scrollerStyle: style)),
            "overlay": style == .overlay,
        ])

    case "webarea":
        guard let target = pid else { fail(id, "webarea requires pid"); return }
        let frames = webAreaFrames(of: target)
        if frames.isEmpty {
            fail(id, "no web area found in the front window of process \(target)")
        } else {
            // AXWebArea is the rendered page viewport, so its top-left replaces
            // the inferred browser-toolbar offset in the JS coordinate mapper.
            ok(id, ["areas": frames, "source": "macos-ax-webarea"])
        }

    case "raise":
        // Bring a specific process to the foreground by PID. Permission-free
        // (NSRunningApplication.activate needs no Accessibility/Automation grant)
        // and PID-targeted, so preflight can foreground the browser-agent Chrome
        // without grabbing a different Chrome instance (e.g. a personal one).
        guard let target = pid else { fail(id, "raise requires pid"); return }
        if let app = NSRunningApplication(processIdentifier: target) {
            app.activate(options: [.activateAllWindows])
            ok(id, ["raised": true])
        } else {
            ok(id, ["raised": false])   // no live app for that pid — caller treats as best-effort
        }

    case "pos":
        let p = currentMousePos()
        ok(id, ["x": p.x, "y": p.y])

    case "keycode":
        // Which key a shortcut or a typed character resolves to. Sends nothing.
        // "layout" names an installed layout; without it the layout in use.
        guard let char = cmd["char"] as? String, !char.isEmpty else { fail(id, "keycode requires char"); return }
        let flags = modifierFlags((cmd["modifiers"] as? [String]) ?? [])
        var layouts = activeLayouts()
        if let name = cmd["layout"] as? String {
            guard let named = layoutData(named: name) else { fail(id, "no keyboard layout named \(name)"); return }
            layouts = [named]
        }
        var data: [String: Any] = [:]
        if let key = keyCode(named: char, flags: flags, layouts: layouts) { data["shortcutKey"] = Int(key) }
        if let stroke = layouts.first.map(typingMap)?[char] {
            data["typingKey"] = Int(stroke.key)
            data["typingShift"] = stroke.flags.contains(.maskShift)
            data["typingOption"] = stroke.flags.contains(.maskAlternate)
        }
        ok(id, data)

    case "move":
        guard let target = point(cmd) else { fail(id, "move requires finite x and y"); return }
        if let r = refusal(for: pid) { refuse(id, r); return }
        let speed = number(cmd["speedPxPerSec"]) ?? 1400
        let jitter = number(cmd["jitterPx"]) ?? 0
        humanMove(to: target, speedPxPerSec: speed, jitterPx: jitter)
        markSelfInput()
        ok(id)

    case "click":
        if let r = refusal(for: pid) { refuse(id, r); return }
        let b = cgButton((cmd["button"] as? String) ?? "left")
        let p = aim(cmd)
        // Checked after the pointer is in place: this is the instant before the
        // button goes down.
        if let r = refusal(for: pid, at: p) { refuse(id, r); return }
        postMouseButton(b, down: true, at: p)
        postMouseButton(b, down: false, at: p)
        markSelfInput()
        ok(id)

    case "down":
        if let r = refusal(for: pid) { refuse(id, r); return }
        let b = cgButton((cmd["button"] as? String) ?? "left")
        let p = aim(cmd)
        if let r = refusal(for: pid, at: p) { refuse(id, r); return }
        if b == .left { leftButtonDown = true }
        postMouseButton(b, down: true, at: p)
        markSelfInput()
        ok(id)

    case "up":
        // Never refused: a button that is down has to come up.
        let b = cgButton((cmd["button"] as? String) ?? "left")
        postMouseButton(b, down: false, at: currentMousePos())
        if b == .left { leftButtonDown = false }
        markSelfInput()
        ok(id)

    case "type":
        guard let text = cmd["text"] as? String else { fail(id, "type requires text"); return }
        let lo = Int(int32(cmd["delayMsMin"]) ?? 25)
        let hi = Int(int32(cmd["delayMsMax"]) ?? 85)
        let settle = Int(int32(cmd["settleMs"]) ?? 50)
        let result = typeText(text, delayMsMin: lo, delayMsMax: hi, settleMs: max(0, settle), pid: pid)
        markSelfInput()
        if let r = result.stopped {
            refuse(id, r, done: Double(result.typed), extra: ["typed": result.typed, "total": result.total])
        } else {
            ok(id, ["typed": result.typed, "total": result.total])
        }

    case "key":
        guard let key = cmd["key"] as? String else { fail(id, "key requires key name"); return }
        let flags = modifierFlags((cmd["modifiers"] as? [String]) ?? [])
        guard let code = keyCode(named: key, flags: flags, layouts: activeLayouts()) else {
            fail(id, "unknown key: \(key)"); return
        }
        if let r = refusal(for: pid) { refuse(id, r); return }
        postKeyStroke(code, flags: flags)
        markSelfInput()
        ok(id)

    case "scroll":
        guard let dx = int32(cmd["dx"] ?? 0), let dy = int32(cmd["dy"] ?? 0) else {
            fail(id, "scroll requires finite dx and dy"); return
        }
        if let r = refusal(for: pid) { refuse(id, r); return }
        let p = aim(cmd)
        if let r = refusal(for: pid, at: p) { refuse(id, r); return }
        postScroll(dx: dx, dy: dy)
        markSelfInput()
        ok(id)

    case "scrollGesture":
        guard let dx = int32(cmd["dx"] ?? 0), let dy = int32(cmd["dy"] ?? 0) else {
            fail(id, "scrollGesture requires finite dx and dy"); return
        }
        if let r = refusal(for: pid) { refuse(id, r); return }
        let durationMs = number(cmd["durationMs"]) ?? 400
        let jitterPx = number(cmd["jitterPx"]) ?? 3
        let p = aim(cmd)
        if let r = refusal(for: pid, at: p) { refuse(id, r); return }
        // A wheel event goes to whatever is under the pointer, so the gesture
        // stops if the app loses the foreground or the pointer is moved away.
        // The pointer check applies only when the caller said where it must be.
        let parked = point(cmd) != nil
        let result = postScrollGesture(dx: dx, dy: dy, durationMs: durationMs, jitterPx: jitterPx) {
            if let r = refusal(for: pid) { return r }
            if parked && pid != nil && distance(currentMousePos(), p) > 1 {
                return Refusal(code: "pointer-moved", message: "the pointer was moved during the scroll", data: [:])
            }
            return nil
        }
        markSelfInput()
        if let r = result.stopped { refuse(id, r, done: result.done) } else { ok(id) }

    case "idle":
        // Time since the user last touched the real mouse/keyboard, used by the
        // executor to pause while the human is actively using the machine. The
        // agent injects to the HID tap, so its own events also advance the system
        // counter — we subtract them by comparing against lastSelfInputMono: the
        // user is "active" only if the most recent system event is newer than our
        // most recent injection. When it isn't, the user has been quiet since we
        // last acted, so report a large idle time (safe to proceed).
        let inputTypes: [CGEventType] = [
            .mouseMoved, .leftMouseDown, .leftMouseUp, .leftMouseDragged,
            .rightMouseDown, .keyDown, .flagsChanged, .scrollWheel,
        ]
        var sysIdle = Double.greatestFiniteMagnitude
        for t in inputTypes {
            let s = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: t)
            if s < sysIdle { sysIdle = s }
        }
        let selfIdle = lastSelfInputMono == 0 ? Double.greatestFiniteMagnitude
                                              : monoNowSecs() - lastSelfInputMono
        // Epsilon absorbs the small lag between our post and the counter update,
        // so our own events don't read as the user pre-empting us.
        let userActive = sysIdle + 0.05 < selfIdle
        // secondsSinceLastEventType returns a huge value (≈ uptime) when no such
        // event has ever occurred; converting that to Int would trap, so clamp to
        // a finite cap that still reads as "long idle" on the JS side.
        let toMs: (Double) -> Int = { s in s.isFinite ? min(Int(min(s, 86_400) * 1000), 86_400_000) : 86_400_000 }
        ok(id, [
            "userActive": userActive,
            "userIdleMs": userActive ? toMs(sysIdle) : 86_400_000,
            "sysIdleMs": toMs(sysIdle),
            "selfIdleMs": toMs(selfIdle),
            // The longest pause the Mac itself counts as one action (two clicks
            // closer than this are a double-click): the person's own setting,
            // in System Settings. The executor waits this long after the last
            // human input before it carries on. (Version 4.)
            "doubleClickMs": Int((NSEvent.doubleClickInterval * 1000).rounded()),
        ])

    default:
        fail(id, "unknown op: \(op)")
    }
}

// ─── Status icon (browser-input --status) ───────────────────────────────────
//
// A second, separate use of this binary: an icon in the menu bar showing that
// a run is going and what it is doing, with a Stop item. It sends no input and
// answers none of the ops above. The input driver itself never runs an app
// event loop (see "Which app is in front"), and a menu bar icon needs one, so
// the icon is its own process: the runner starts `browser-input --status`
// beside the driver.
//
// Protocol, one JSON object per line:
//   out: { "status": "ready" }                                once the icon is up
//   in:  { "goal": "...", "state": "working" | "asking" | "waiting" | "away",
//          "detail": "...", "badge": "8s", "outline": "M…Z" } any of them, any time
//   out: { "event": "stop" }                                  Stop was chosen
// `outline` is the face to draw (see face() below); without one, or with one
// that cannot be read, the icon is one of the system's symbols for the state.
// The icon goes when standard input closes (the runner ended, or died).

final class StatusIcon: NSObject {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    let goalItem = NSMenuItem(title: "browser-agent", action: nil, keyEquivalent: "")
    let stateItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    let stopItem = NSMenuItem(title: "Stop the run", action: nil, keyEquivalent: "")
    var stopping = false

    override init() {
        super.init()
        let menu = NSMenu()
        menu.autoenablesItems = false
        goalItem.isEnabled = false
        stateItem.isEnabled = false
        stopItem.target = self
        stopItem.action = #selector(stop)
        menu.addItem(goalItem)
        menu.addItem(stateItem)
        menu.addItem(NSMenuItem.separator())
        menu.addItem(stopItem)
        item.menu = menu
        apply(["state": "working"])
    }

    @objc func stop() {
        stopping = true
        stopItem.isEnabled = false
        stateItem.title = "Stopping after the step in hand…"
        writeResponse(["event": "stop"])
    }

    // An outline as the runner writes it: M, L, Q, C and Z, each followed by its
    // numbers with spaces between them. Nil when it is anything else.
    static func path(_ outline: String) -> CGPath? {
        let path = CGMutablePath()
        var rest = Substring(outline)
        while let command = rest.popFirst() {
            let end = rest.firstIndex(where: { $0.isLetter }) ?? rest.endIndex
            let words = rest[..<end].split(separator: " ")
            let n = words.compactMap { Double($0) }.map { CGFloat($0) }
            guard n.count == words.count, command == "M" || !path.isEmpty else { return nil }
            rest = rest[end...]
            func point(_ i: Int) -> CGPoint { CGPoint(x: n[i], y: n[i + 1]) }
            switch (command, n.count) {
            case ("M", 2): path.move(to: point(0))
            case ("L", 2): path.addLine(to: point(0))
            case ("Q", 4): path.addQuadCurve(to: point(2), control: point(0))
            case ("C", 6): path.addCurve(to: point(4), control1: point(0), control2: point(2))
            case ("Z", 0): path.closeSubpath()
            default: return nil
            }
        }
        return path.isEmpty ? nil : path
    }

    // The face for what the run is doing (lib/faces.js): the logo's pointer with
    // its eyes cut out, which show the tool in use. In one colour, which the
    // menu bar picks, as it does for any icon there.
    static func face(_ outline: String) -> NSImage? {
        guard let path = path(outline) else { return nil }
        // On a grid of 512 by 512 the pointer reaches from its tip to the far corner.
        let box = CGRect(x: 92, y: 92, width: 420, height: 420)
        return NSImage(size: NSSize(width: 18, height: 18), flipped: true) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            context.scaleBy(x: rect.width / box.width, y: rect.height / box.height)
            context.translateBy(x: -box.minX, y: -box.minY)
            context.addPath(path)
            context.fillPath(using: .evenOdd)
            return true
        }
    }

    func apply(_ s: [String: Any]) {
        if let goal = s["goal"] as? String {
            goalItem.title = goal.count > 70 ? String(goal.prefix(69)) + "…" : goal
        }
        guard let state = s["state"] as? String else { return }
        let symbol: String
        let said: String
        switch state {
        case "asking":  symbol = "questionmark.bubble"; said = "Waiting for your answer"
        case "waiting": symbol = "hourglass";           said = "Waiting"
        case "away":    symbol = "pause.circle";        said = "Put away while you use the Mac"
        default:        symbol = "cursorarrow.rays";    said = "Working"
        }
        let detail = (s["detail"] as? String) ?? said
        if let button = item.button {
            let drawn = (s["outline"] as? String).flatMap { StatusIcon.face($0) }
            if let image = drawn ?? NSImage(systemSymbolName: symbol, accessibilityDescription: nil) {
                image.accessibilityDescription = "browser-agent: \(detail)"
                image.isTemplate = true
                button.image = image
                button.imagePosition = .imageLeading
                button.title = (s["badge"] as? String).map { " " + $0 } ?? ""
            } else {
                button.image = nil
                button.title = "BA" + ((s["badge"] as? String).map { " " + $0 } ?? "")
            }
            button.toolTip = "browser-agent: \(detail)"
        }
        if !stopping { stateItem.title = detail }
    }
}

func runStatusIcon() -> Never {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)   // no Dock icon, no menu bar of its own
    let icon = StatusIcon()
    Thread.detachNewThread {
        while let line = readLine(strippingNewline: true) {
            guard let data = line.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
            DispatchQueue.main.async { icon.apply(obj) }
        }
        DispatchQueue.main.async { exit(0) }
    }
    writeResponse(["status": "ready"])
    app.run()
    exit(0)
}

if CommandLine.arguments.contains("--status") { runStatusIcon() }

// ─── Main loop ───────────────────────────────────────────────────────────────

while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespaces)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let cmd = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        writeResponse(["id": "", "ok": false, "error": "invalid JSON"])
        continue
    }
    handle(cmd)
}
