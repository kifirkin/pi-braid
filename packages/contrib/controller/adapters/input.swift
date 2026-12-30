// Input event helper for the desktop controller: reads one JSON action and
// emits CGEvent / NSWorkspace / AX events only when the accessibility and
// post-event preflights both pass. Checks are preflight-only and never prompt.
//
// Usage:
//   input --status
//   input --json '<action>'
//   input '<action>'
//   input < action.json (stdin)
import Foundation
import AppKit
import CoreGraphics
import ApplicationServices
import Carbon.HIToolbox

func emit(_ object: [String: Any]) {
    let data =
        (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]))
        ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

func elapsedMs(_ startedNs: UInt64) -> Double {
    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startedNs) / 1_000_000.0
    return (elapsed * 100).rounded() / 100
}

func finish(
    kind: String, startedNs: UInt64, error: String? = nil, exitCode: Int32 = 0,
    extra: [String: Any] = [:]
) -> Never {
    var object: [String: Any] = [
        "ok": error == nil, "kind": kind, "ms": elapsedMs(startedNs),
    ]
    if let error = error { object["error"] = error }
    for (key, value) in extra { object[key] = value }
    emit(object)
    exit(exitCode)
}

struct Outcome {
    var error: String? = nil
    var exitCode: Int32 = 0
    var extra: [String: Any] = [:]
}

struct InputOptions {
    var status = false
    var json: String? = nil
    var selfTestTypeMap = false
}

func parseOptions(_ args: [String]) -> InputOptions {
    var options = InputOptions()
    var i = 0
    while i < args.count {
        let arg = args[i]
        if arg == "--status" {
            options.status = true
        } else if arg == "--self-test-type-map" {
            options.selfTestTypeMap = true
        } else if arg == "--json" {
            guard i + 1 < args.count else { finish(kind: "", startedNs: 0, error: "usage", exitCode: 2) }
            i += 1
            options.json = args[i]
        } else if arg == "--help" || arg == "-h" {
            print("usage: input --status | input --json '<action>' | input '<action>' | input < action.json")
            exit(0)
        } else if arg.hasPrefix("--") {
            finish(kind: "", startedNs: 0, error: "usage", exitCode: 2)
        } else if options.json == nil {
            options.json = arg
        } else {
            finish(kind: "", startedNs: 0, error: "usage", exitCode: 2)
        }
        i += 1
    }
    return options
}

let options = parseOptions(Array(CommandLine.arguments.dropFirst()))

if options.selfTestTypeMap {
    guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
        TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) != nil
    else {
        emit(["error": "keyboard_layout_unavailable"])
        exit(1)
    }
    let map = layoutKeyMapping()
    guard !map.isEmpty else {
        emit(["error": "keyboard_layout_empty"])
        exit(1)
    }
    let layoutData = Unmanaged<CFData>.fromOpaque(
        TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData)!
    ).takeUnretainedValue() as Data
    let ptr = (layoutData as NSData).bytes.bindMemory(
        to: UCKeyboardLayout.self, capacity: 1)
    var mismatches = 0
    for (str, entry) in map {
        var deadKeyState: UInt32 = 0
        var chars = [UniChar](repeating: 0, count: 4)
        var actualLen = 0
        let mods: UInt32 = entry.1 ? (UInt32(shiftKey) >> 8) : 0
        let err = UCKeyTranslate(
            ptr, UInt16(entry.0), UInt16(kUCKeyActionDown), mods,
            UInt32(LMGetKbdType()), OptionBits(kUCKeyTranslateNoDeadKeysBit),
            &deadKeyState, 4, &actualLen, &chars)
        let expected = Array(str.utf16)
        if err != noErr || actualLen != 1 || expected.count != 1
            || chars[0] != expected[0]
        {
            mismatches += 1
        }
    }
    emit(["mappedCount": map.count, "mismatches": mismatches])
    exit(0)
}

if options.status {
    emit([
        "accessibilityTrusted": AXIsProcessTrusted(),
        "postEventAccess": CGPreflightPostEventAccess(),
    ])
    exit(0)
}

let startedNs = DispatchTime.now().uptimeNanoseconds

let text: String
if let inline = options.json {
    text = inline
} else if !Array(CommandLine.arguments.dropFirst()).isEmpty && options.json == nil {
    if let positional = Array(CommandLine.arguments.dropFirst()).first(where: { !$0.hasPrefix("--") }) {
        text = positional
    } else {
        text = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8) ?? ""
    }
} else {
    text = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8) ?? ""
}

guard let parsed = try? JSONSerialization.jsonObject(with: Data(text.utf8)),
    let request = parsed as? [String: Any]
else {
    finish(kind: "", startedNs: startedNs, error: "invalid_json", exitCode: 2)
}

let kind = (request["kind"] as? String) ?? (request["action"] as? String) ?? ""
if kind.isEmpty {
    finish(kind: "", startedNs: startedNs, error: "invalid_request", exitCode: 2)
}

var prevalidatedAxTarget: AxTarget? = nil
if (kind == "click_element" || kind == "click_point"), let rawTarget = request["axTarget"] {
    guard let dict = rawTarget as? [String: Any] else {
        finish(kind: kind, startedNs: startedNs, error: "invalid_ax_target", exitCode: 2)
    }
    guard let pidNumber = number(dict["pid"]), pidNumber.isFinite,
        pidNumber.rounded() == pidNumber, pidNumber > 1,
        pidNumber <= Double(Int32.max)
    else {
        finish(kind: kind, startedNs: startedNs, error: "invalid_ax_target", exitCode: 2)
    }
    guard let path = dict["axPath"] as? String, let segments = parseAxPath(path) else {
        finish(kind: kind, startedNs: startedNs, error: "invalid_ax_target", exitCode: 2)
    }
    let fallback =
        (dict["allowCoordinateFallback"] as? Bool)
        ?? (request["allowCoordinateFallback"] as? Bool) ?? false
    let target = AxTarget(
        pid: pid_t(Int32(pidNumber)), segments: segments, axPath: path,
        allowCoordinateFallback: fallback)
    let resolved = resolveAxTargetApp(target.pid)
    guard resolved.0 != nil else {
        let reason = resolved.1 ?? "ax_target_not_found"
        finish(kind: kind, startedNs: startedNs, error: reason, exitCode: 2)
    }
    prevalidatedAxTarget = target
}

// Gate before any AX call or event: no event of any kind leaves without both grants.
// cursor_position only reads the pointer location, so it runs without the grants.
let readOnlyKinds: Set<String> = ["cursor_position"]
if !readOnlyKinds.contains(kind) && (!AXIsProcessTrusted() || !CGPreflightPostEventAccess()) {
    emit(["error": "accessibility_not_granted"])
    exit(3)
}

func number(_ value: Any?) -> Double? {
    if let number = value as? NSNumber {
        if CFGetTypeID(number) == CFBooleanGetTypeID() { return nil }
        return number.doubleValue
    }
    if let double = value as? Double { return double }
    if let int = value as? Int { return Double(int) }
    return nil
}

func clampedInt32(_ value: Double) -> Int32 {
    let rounded = value.rounded()
    if rounded >= 2_147_483_647 { return Int32.max }
    if rounded <= -2_147_483_648 { return Int32.min }
    return Int32(rounded)
}

func postEvent(_ event: CGEvent?) -> Bool {
    guard let event = event else { return false }
    event.post(tap: .cghidEventTap)
    return true
}

// SDL2/DOSBox-X ignore mouse events created with a nil source (source state -1,
// clickState 0). An explicit HID source plus delta fields and clickState makes
// the synthetic click look like real hardware input.
func mouseEventSource() -> CGEventSource? {
    CGEventSource(stateID: .hidSystemState)
        ?? CGEventSource(stateID: .combinedSessionState)
}

let DEFAULT_CLICK_HOLD_MS = 60.0
let MIN_CLICK_HOLD_MS = 60.0
let MAX_CLICK_HOLD_MS = 1000.0
let CLICK_MOVE_SETTLE_MS = 30_000
let DOUBLE_CLICK_GAP_MS = 90_000

func clickAt(_ point: CGPoint, holdMs: Double = DEFAULT_CLICK_HOLD_MS, clickCount: Int = 1) -> Bool {
    let source = mouseEventSource()
    let previous = CGEvent(source: nil)?.location ?? point
    let dx = Int64((point.x - previous.x).rounded())
    let dy = Int64((point.y - previous.y).rounded())
    let moved = CGEvent(
        mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point,
        mouseButton: .left)
    guard let moved = moved else { return false }
    moved.setIntegerValueField(.mouseEventDeltaX, value: dx)
    moved.setIntegerValueField(.mouseEventDeltaY, value: dy)
    moved.setIntegerValueField(.mouseEventClickState, value: 0)
    guard postEvent(moved) else { return false }
    usleep(useconds_t(CLICK_MOVE_SETTLE_MS))
    let clicks = min(max(clickCount, 1), 2)
    for index in 1...clicks {
        let state = Int64(index)
        guard let down = CGEvent(
            mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: point,
            mouseButton: .left)
        else { return false }
        down.setIntegerValueField(.mouseEventClickState, value: state)
        guard postEvent(down) else { return false }
        usleep(useconds_t(holdMs * 1000.0))
        guard let up = CGEvent(
            mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: point,
            mouseButton: .left)
        else { return false }
        up.setIntegerValueField(.mouseEventClickState, value: state)
        guard postEvent(up) else { return false }
        if index < clicks { usleep(useconds_t(DOUBLE_CLICK_GAP_MS)) }
    }
    usleep(5_000)
    return true
}

func clickOptions(_ request: [String: Any]) -> (holdMs: Double, clickCount: Int, error: String?) {
    var holdMs = DEFAULT_CLICK_HOLD_MS
    if let rawHold = request["holdMs"] {
        guard let parsed = number(rawHold), parsed.isFinite else {
            return (holdMs, 1, "invalid_hold_ms")
        }
        holdMs = min(MAX_CLICK_HOLD_MS, max(MIN_CLICK_HOLD_MS, parsed))
    }
    var clickCount = 1
    if let rawDouble = request["doubleClick"] {
        guard let doubleClick = rawDouble as? Bool else {
            return (holdMs, 1, "invalid_double_click")
        }
        if doubleClick { clickCount = 2 }
    }
    return (holdMs, clickCount, nil)
}

func clickAtRequest(_ point: CGPoint, request: [String: Any]) -> String? {
    let options = clickOptions(request)
    if let error = options.error { return error }
    return clickAt(point, holdMs: options.holdMs, clickCount: options.clickCount)
        ? nil : "event_post_failed"
}

func layoutKeyMapping() -> [String: (CGKeyCode, Bool)] {
    var map: [String: (CGKeyCode, Bool)] = [:]
    guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue() else {
        return map
    }
    guard let rawData = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else {
        return map
    }
    let layoutData = Unmanaged<CFData>.fromOpaque(rawData).takeUnretainedValue() as Data
    let ptr = (layoutData as NSData).bytes.bindMemory(to: UCKeyboardLayout.self, capacity: 1)
    for rawCode in 0..<128 {
        let code = CGKeyCode(rawCode)
        for useShift in [false, true] {
            var deadKeyState: UInt32 = 0
            var chars = [UniChar](repeating: 0, count: 4)
            var actualLen = 0
            let mods: UInt32 = useShift ? (UInt32(shiftKey) >> 8) : 0
            let err = UCKeyTranslate(
                ptr, UInt16(code), UInt16(kUCKeyActionDown), mods,
                UInt32(LMGetKbdType()), OptionBits(kUCKeyTranslateNoDeadKeysBit),
                &deadKeyState, 4, &actualLen, &chars)
            if err == noErr && actualLen == 1 {
                if let scalar = Unicode.Scalar(chars[0]) {
                    let str = String(Character(scalar))
                    if map[str] == nil || (map[str]?.1 == true && !useShift) {
                        map[str] = (code, useShift)
                    }
                }
            }
        }
    }
    return map
}

func postOneTypedKey(_ code: CGKeyCode, needsShift: Bool, units: [UniChar]) -> Bool {
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
        let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
    else { return false }
    let flags: CGEventFlags = needsShift ? CGEventFlags.maskShift : []
    down.flags = flags
    up.flags = flags
    down.setIntegerValueField(.keyboardEventAutorepeat, value: 0)
    up.setIntegerValueField(.keyboardEventAutorepeat, value: 0)
    units.withUnsafeBufferPointer { buf in
        down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
        up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
    }
    guard postEvent(down) else { return false }
    usleep(4_000)
    guard postEvent(up) else { return false }
    usleep(6_000)
    return true
}

func typeText(_ text: String) -> String? {
    if text.isEmpty { return nil }
    // Layout characters get their physical keycode and shift flag for raw
    // keycode consumers (SDL/games) while keeping the Unicode string for
    // Cocoa views. Runs of non-layout characters are batched into chunks of
    // up to 16 UTF-16 units per Unicode keyboard event instead of one event
    // per character. Keycode 0 (not 0xFFFF) keeps Cyrillic and accented
    // characters working in AppKit.
    let map = layoutKeyMapping()
    var pendingUnits: [UniChar] = []

    func flushPending() -> String? {
        guard !pendingUnits.isEmpty else { return nil }
        var start = 0
        while start < pendingUnits.count {
            let end = min(start + 16, pendingUnits.count)
            let chunk = Array(pendingUnits[start..<end])
            guard postOneTypedKey(0, needsShift: false, units: chunk)
            else { return "event_post_failed" }
            start = end
        }
        pendingUnits.removeAll(keepingCapacity: true)
        return nil
    }

    for character in text {
        let str = String(character)
        if let entry = map[str] {
            if let error = flushPending() { return error }
            guard postOneTypedKey(entry.0, needsShift: entry.1, units: Array(str.utf16))
            else { return "event_post_failed" }
        } else {
            pendingUnits.append(contentsOf: Array(str.utf16))
        }
    }
    if let error = flushPending() { return error }
    // CGEvent.post is asynchronous into the HID tap: leave a bounded drain
    // window before exit so a following afterKey chord does not land inside
    // an unconsumed burst.
    usleep(120_000)
    return nil
}

let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
    "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
    "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36,
    "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43,
    "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
    "delete": 51, "backspace": 51, "esc": 53, "escape": 53, "right": 124,
    "left": 123, "down": 125, "up": 126, "home": 115, "end": 119, "pageup": 116,
    "pagedown": 121, "forwarddelete": 117,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
]

func parseChord(_ chord: String) -> (CGKeyCode, CGEventFlags)? {
    let tokens = chord.lowercased().split(separator: "+").map {
        String($0).trimmingCharacters(in: .whitespaces)
    }.filter { !$0.isEmpty }
    if tokens.isEmpty { return nil }
    var flags: CGEventFlags = []
    var keyCode: CGKeyCode? = nil
    for token in tokens {
        switch token {
        case "cmd", "command", "meta":
            flags.insert(.maskCommand)
        case "shift":
            flags.insert(.maskShift)
        case "alt", "opt", "option":
            flags.insert(.maskAlternate)
        case "ctrl", "control":
            flags.insert(.maskControl)
        default:
            if keyCode != nil { return nil }
            guard let code = keyCodes[token] else { return nil }
            keyCode = code
        }
    }
    guard let code = keyCode else { return nil }
    return (code, flags)
}

func resolveAppURL(name: String?, path: String?) -> URL? {
    if let path = path, !path.isEmpty {
        let expanded = (path as NSString).expandingTildeInPath
        if FileManager.default.fileExists(atPath: expanded) {
            return URL(fileURLWithPath: expanded)
        }
        return nil
    }
    guard let rawName = name?.trimmingCharacters(in: .whitespaces), !rawName.isEmpty else {
        return nil
    }
    let fileName = rawName.hasSuffix(".app") ? rawName : rawName + ".app"
    var dirs = [
        "/Applications", "/System/Applications", "/Applications/Utilities",
        "/System/Applications/Utilities",
    ]
    dirs.append(NSHomeDirectory() + "/Applications")
    for dir in dirs {
        let candidate = dir + "/" + fileName
        if FileManager.default.fileExists(atPath: candidate) {
            return URL(fileURLWithPath: candidate)
        }
    }
    let lower = fileName.lowercased()
    for dir in dirs {
        guard let entries = try? FileManager.default.contentsOfDirectory(atPath: dir) else { continue }
        for entry in entries where entry.lowercased() == lower {
            return URL(fileURLWithPath: dir + "/" + entry)
        }
    }
    return nil
}

final class OpenBox: @unchecked Sendable {
    var error: String?
    var done = false
}

func openApplication(at url: URL) -> String? {
    let box = OpenBox()
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = true
    NSWorkspace.shared.openApplication(at: url, configuration: configuration) { _, error in
        box.error = error?.localizedDescription
        box.done = true
    }
    let deadline = Date(timeIntervalSinceNow: 30)
    while !box.done && Date() < deadline {
        RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.02))
    }
    if !box.done { return "open_app_timeout" }
    return box.error
}

func copyAttribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    return error == .success ? value : nil
}

func asElement(_ raw: CFTypeRef) -> AXUIElement {
    unsafeBitCast(raw, to: AXUIElement.self)
}

func stringAttribute(_ element: AXUIElement, _ name: String) -> String? {
    guard let value = copyAttribute(element, name) else { return nil }
    if let text = value as? String { return text }
    if let number = value as? NSNumber { return number.stringValue }
    return nil
}

// Computed so prevalidation above its declaration line never reads uninitialised storage.
var forbiddenAppNames: Set<String> {
    ["loginwindow", "securityagent", "screensaverengine"]
}

func isForbiddenApp(_ app: NSRunningApplication) -> Bool {
    let name = (app.localizedName ?? "").lowercased()
    let bundle = (app.bundleIdentifier ?? "").lowercased()
    if forbiddenAppNames.contains(name) { return true }
    if bundle == "com.apple.loginwindow" || bundle == "com.apple.securityagent" { return true }
    if bundle.contains("screensaver") && (bundle.contains("engine") || bundle.contains("screensaverengine"))
    { return true }
    return bundle.contains("screensaverengine")
}

func parseAxPath(_ raw: String) -> [Int]? {
    if raw.isEmpty || raw.count > 120 { return nil }
    let digits = CharacterSet(charactersIn: "0123456789")
    let parts = raw.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
    if parts.isEmpty || parts.count > 32 { return nil }
    var segments: [Int] = []
    for part in parts {
        if part.isEmpty { return nil }
        if part.rangeOfCharacter(from: digits.inverted) != nil { return nil }
        guard let value = Int(part), value >= 0, value <= 1_000_000 else { return nil }
        segments.append(value)
    }
    return segments
}

struct AxTarget {
    var pid: pid_t
    var segments: [Int]
    var axPath: String
    var allowCoordinateFallback: Bool
}

func resolveAxTargetApp(_ pid: pid_t) -> (NSRunningApplication?, String?) {
    guard let app = NSRunningApplication(processIdentifier: pid) else {
        return (nil, "ax_target_not_found")
    }
    if isForbiddenApp(app) { return (nil, "app_not_allowed") }
    if app.activationPolicy != .regular { return (nil, "app_not_allowed") }
    return (app, nil)
}

func resolveAxElement(pid: pid_t, segments: [Int]) -> (AXUIElement?, String?) {
    var current = AXUIElementCreateApplication(pid)
    for segment in segments {
        guard let childrenRaw = copyAttribute(current, kAXChildrenAttribute as String),
            let children = childrenRaw as? [AXUIElement]
        else { return (nil, "ax_stale_element") }
        if segment < 0 || segment >= children.count { return (nil, "ax_stale_element") }
        current = children[segment]
    }
    return (current, nil)
}

func findRunningApp(name: String?) -> NSRunningApplication? {
    guard let raw = name?.trimmingCharacters(in: .whitespaces), !raw.isEmpty else {
        return NSWorkspace.shared.frontmostApplication
    }
    let lower = raw.lowercased()
    let running = NSWorkspace.shared.runningApplications
    for app in running {
        let localized = (app.localizedName ?? "").lowercased()
        let bundle = (app.bundleIdentifier ?? "").lowercased()
        if localized == lower || bundle == lower { return app }
    }
    for app in running {
        let localized = (app.localizedName ?? "").lowercased()
        if !localized.isEmpty && localized.contains(lower) { return app }
    }
    return nil
}

func sessionIsLockedOrInactive() -> Bool {
    guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else {
        return false
    }
    if let locked = dict["CGSSessionScreenIsLocked"] as? Bool, locked { return true }
    if let onConsole = dict["kCGSSessionOnConsoleKey"] as? Bool, !onConsole {
        return true
    }
    return false
}

func targetPidFromRequest(_ request: [String: Any]) -> (pid_t?, String?) {
    let raw = request["pid"] ?? request["targetPid"]
    if raw == nil || raw is NSNull { return (nil, nil) }
    guard let value = number(raw), value.isFinite, value.rounded() == value,
        value > 1, value <= Double(Int32.max)
    else { return (nil, "invalid_target_pid") }
    return (pid_t(Int32(value)), nil)
}

// Verifies the session is unlocked and, when a target pid is given, that the
// target app is frontmost (optionally activating it first with a bounded wait)
// before any event is posted. Returns nil on success or a refusal error code.
func activationOptions(allWindows: Bool = false) -> NSApplication.ActivationOptions {
    var opts: NSApplication.ActivationOptions = [.activateIgnoringOtherApps]
    if allWindows { opts.insert(.activateAllWindows) }
    return opts
}

func activateViaAxFrontmost(_ app: NSRunningApplication) -> Bool {
    // macOS cooperative activation can ignore NSRunningApplication.activate from
    // a background helper process; AXFrontmost activates through Accessibility.
    let appElement = AXUIElementCreateApplication(app.processIdentifier)
    let err = AXUIElementSetAttributeValue(
        appElement, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    return err == .success
}

func waitUntilFrontmost(pid: pid_t, timeoutSec: Double) -> String? {
    let deadline = Date(timeIntervalSinceNow: timeoutSec)
    while true {
        if sessionIsLockedOrInactive() { return "screen_locked" }
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid {
            return nil
        }
        if Date() >= deadline { break }
        RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.025))
    }
    return NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        ? nil : "target_not_frontmost"
}

func ensureTargetFrontmost(targetPid: pid_t?, focusIfNeeded: Bool) -> String? {
    if sessionIsLockedOrInactive() { return "screen_locked" }
    guard let pid = targetPid else { return nil }
    guard let app = NSRunningApplication(processIdentifier: pid) else {
        return "target_not_found"
    }
    if app.activationPolicy == .prohibited || isForbiddenApp(app) {
        return "target_not_allowed"
    }
    if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid { return nil }
    guard focusIfNeeded else { return "target_not_frontmost" }
    _ = app.activate(options: activationOptions())
    if let firstErr = waitUntilFrontmost(pid: pid, timeoutSec: 0.4) {
        if firstErr == "screen_locked" { return firstErr }
        _ = app.activate(options: activationOptions(allWindows: true))
        if let secondErr = waitUntilFrontmost(pid: pid, timeoutSec: 0.4) {
            if secondErr == "screen_locked" { return secondErr }
            _ = activateViaAxFrontmost(app)
            if let thirdErr = waitUntilFrontmost(pid: pid, timeoutSec: 0.4) {
                return thirdErr == "screen_locked" ? thirdErr : "target_not_frontmost"
            }
        }
    }
    return nil
}

func modifierEntries(flags: CGEventFlags) -> [(code: CGKeyCode, flag: CGEventFlags)] {
    var list: [(CGKeyCode, CGEventFlags)] = []
    if flags.contains(.maskShift) { list.append((56, .maskShift)) }
    if flags.contains(.maskControl) { list.append((59, .maskControl)) }
    if flags.contains(.maskAlternate) { list.append((58, .maskAlternate)) }
    if flags.contains(.maskCommand) { list.append((55, .maskCommand)) }
    return list
}

// Holds modifiers and the main key down for holdMs and always releases every
// pressed key via defer, even when a CGEvent allocation or post fails mid-hold.
func postHeldChord(code: CGKeyCode, flags: CGEventFlags, holdMs: Double) -> Bool {
    let mods = modifierEntries(flags: flags)
    var pressedMods: [CGKeyCode] = []
    var mainDown = false
    defer {
        if mainDown,
            let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
        {
            up.flags = flags
            up.post(tap: .cghidEventTap)
        }
        for m in pressedMods.reversed() {
            if let up = CGEvent(keyboardEventSource: nil, virtualKey: m, keyDown: false) {
                up.flags = flags
                up.post(tap: .cghidEventTap)
            }
        }
    }
    for m in mods {
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: m.code, keyDown: true)
        else { return false }
        down.flags = flags
        if !postEvent(down) { return false }
        pressedMods.append(m.code)
        usleep(4_000)
    }
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true) else {
        return false
    }
    down.flags = flags
    if !postEvent(down) { return false }
    mainDown = true
    let ms = min(max(holdMs, 1.0), 5000.0)
    usleep(useconds_t(ms * 1000.0))
    if let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) {
        up.flags = flags
        _ = postEvent(up)
    }
    mainDown = false
    for m in pressedMods.reversed() {
        if let up = CGEvent(keyboardEventSource: nil, virtualKey: m, keyDown: false) {
            up.flags = flags
            _ = postEvent(up)
        }
    }
    pressedMods.removeAll()
    return true
}

func focusWindow(
    title: String?, appName: String?, allWindows: Bool, targetPid: pid_t? = nil
) -> Outcome {
    var outcome = Outcome()
    let running: NSRunningApplication?
    if let pid = targetPid {
        running = NSRunningApplication(processIdentifier: pid)
        if let app = running, isForbiddenApp(app) {
            outcome.error = "app_not_allowed"
            outcome.exitCode = 2
            return outcome
        }
    } else {
        running = findRunningApp(name: appName)
    }
    guard let running = running else {
        outcome.error = "app_not_found"
        outcome.exitCode = 2
        return outcome
    }
    let activated = running.activate(options: activationOptions(allWindows: allWindows))
    _ = activateViaAxFrontmost(running)
    let appElement = AXUIElementCreateApplication(running.processIdentifier)
    if let windowsRaw = copyAttribute(appElement, kAXWindowsAttribute as String) {
        if let windows = windowsRaw as? [AXUIElement], !windows.isEmpty {
            var target: AXUIElement? = nil
            if let title = title, !title.isEmpty {
                let lower = title.lowercased()
                target = windows.first {
                    (stringAttribute($0, kAXTitleAttribute as String) ?? "").lowercased()
                        .contains(lower)
                }
                if target == nil {
                    outcome.error = "window_not_found"
                    outcome.exitCode = 2
                    return outcome
                }
            } else if let focusedRaw = copyAttribute(
                appElement, kAXFocusedWindowAttribute as String)
            {
                target = asElement(focusedRaw)
            } else {
                target = windows.first
            }
            if let window = target {
                let raiseError = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
                if raiseError == .apiDisabled {
                    outcome.error = "accessibility_not_granted"
                    outcome.exitCode = 3
                    return outcome
                }
                // Some macOS windows (e.g. Calculator) return kAXErrorFailure (-25205) on
                // AXRaise while honoring AXFocusedWindow / AXMain focus attributes.
                let focusWinSet = AXUIElementSetAttributeValue(
                    appElement, kAXFocusedWindowAttribute as CFString, window)
                let mainSet = AXUIElementSetAttributeValue(
                    window, kAXMainAttribute as CFString, kCFBooleanTrue)
                _ = AXUIElementSetAttributeValue(
                    window, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                if focusWinSet == .apiDisabled || mainSet == .apiDisabled {
                    outcome.error = "accessibility_not_granted"
                    outcome.exitCode = 3
                    return outcome
                }
                let attrOk = focusWinSet == .success || mainSet == .success
                let method = raiseError == .success ? "ax_raise" : "ax_focus_attributes"
                if let focusErr = waitUntilFrontmost(
                    pid: running.processIdentifier, timeoutSec: 0.7)
                {
                    if focusErr == "target_not_frontmost" {
                        _ = activateViaAxFrontmost(running)
                    }
                    let retryErr = focusErr == "target_not_frontmost"
                        ? waitUntilFrontmost(
                            pid: running.processIdentifier, timeoutSec: 0.4)
                        : focusErr
                    if let finalErr = retryErr {
                        outcome.error = finalErr
                        outcome.exitCode = finalErr == "screen_locked" ? 6 : 1
                        return outcome
                    }
                }
                outcome.extra = [
                    "method": method,
                    "pid": Int(running.processIdentifier),
                    "raiseOk": raiseError == .success,
                    "frontmost": true,
                    "attrOk": attrOk,
                ]
                if !(running.isActive || attrOk) {
                    outcome.error = raiseError != .success ? "raise_failed" : "activate_failed"
                    outcome.exitCode = 1
                }
                return outcome
            }
        }
    }
    if let focusErr = waitUntilFrontmost(pid: running.processIdentifier, timeoutSec: 0.5) {
        outcome.error = focusErr == "screen_locked" ? "screen_locked" : "activate_failed"
        outcome.exitCode = focusErr == "screen_locked" ? 6 : 1
        return outcome
    }
    if !activated && outcome.error == nil {
        outcome.error = "activate_failed"
        outcome.exitCode = 1
    }
    return outcome
}

var outcome = Outcome()

let (targetPid, targetPidError) = targetPidFromRequest(request)
let focusIfNeeded = (request["focusIfNeeded"] as? Bool) ?? false
if let targetPidError = targetPidError {
    outcome.error = targetPidError
    outcome.exitCode = 2
}
let actingKinds: Set<String> = [
    "click_point", "click_element", "type_text", "key", "scroll", "open_app",
    "focus_window",
]
if outcome.error == nil && actingKinds.contains(kind) && sessionIsLockedOrInactive() {
    outcome.error = "screen_locked"
    outcome.exitCode = 6
}

if outcome.error == nil {
switch kind {
case "click_point":
    guard let x = number(request["x"]), let y = number(request["y"]),
        x.isFinite, y.isFinite
    else {
        outcome.error = "invalid_point"
        outcome.exitCode = 2
        break
    }
    if let scopeError = ensureTargetFrontmost(targetPid: targetPid, focusIfNeeded: focusIfNeeded) {
        outcome.error = scopeError
        outcome.exitCode = scopeError == "target_not_frontmost" ? 7 : 2
        break
    }
    // click_point is a coordinate action: prevalidated axTarget only supplies
    // the target pid and result provenance. A stale axPath must not block a
    // point click when ensureTargetFrontmost already scoped the click to pid.
    if let error = clickAtRequest(CGPoint(x: x, y: y), request: request) {
        outcome.error = error
        outcome.exitCode = error == "event_post_failed" ? 1 : 2
    } else if let target = prevalidatedAxTarget {
        outcome.extra = [
            "method": "element_center_point", "pid": Int(target.pid), "axPath": target.axPath,
        ]
    }
case "click_element":
    var point: CGPoint? = nil
    if let bboxAny = request["bbox"] {
        guard let bbox = bboxAny as? [Any], bbox.count == 4,
            let bx = number(bbox[0]), let by = number(bbox[1]),
            let bw = number(bbox[2]), let bh = number(bbox[3]),
            bx.isFinite, by.isFinite, bw.isFinite, bh.isFinite, bw >= 0, bh >= 0
        else {
            outcome.error = "invalid_bbox"
            outcome.exitCode = 2
            break
        }
        point = CGPoint(x: bx + bw / 2.0, y: by + bh / 2.0)
    } else if let x = number(request["x"]), let y = number(request["y"]),
        x.isFinite, y.isFinite
    {
        point = CGPoint(x: x, y: y)
    } else if prevalidatedAxTarget == nil {
        outcome.error = "bbox_missing"
        outcome.exitCode = 2
    }
    if outcome.error != nil { break }
    if let target = prevalidatedAxTarget {
        let resolved = resolveAxElement(pid: target.pid, segments: target.segments)
        if resolved.0 == nil {
            // AX tree re-rendered between perception and action (e.g. SwiftUI
            // Calculator keypad). When the caller allowed coordinate fallback
            // and supplied a fresh-frame bbox center, click that point instead
            // of failing ax_stale_element.
            if target.allowCoordinateFallback, let fallbackPoint = point {
                if let error = clickAtRequest(fallbackPoint, request: request) {
                    outcome.error = error
                    outcome.exitCode = error == "event_post_failed" ? 1 : 2
                } else {
                    outcome.extra = [
                        "method": "coordinate_fallback",
                        "reason": resolved.1 ?? "ax_stale_element",
                    ]
                }
                break
            }
            outcome.error = resolved.1 ?? "ax_stale_element"
            outcome.exitCode = 4
            break
        }
        guard let element = resolved.0 else {
            outcome.error = "ax_stale_element"
            outcome.exitCode = 4
            break
        }
        var claimsPress = false
        var actionNames: CFArray?
        let namesResult = AXUIElementCopyActionNames(element, &actionNames)
        if namesResult == .success, let names = actionNames as? [String] {
            claimsPress = names.contains(kAXPressAction as String)
        }
        var pressError: String? = nil
        if claimsPress {
            let perform = AXUIElementPerformAction(element, kAXPressAction as CFString)
            if perform != .success {
                pressError = perform == .apiDisabled ? "accessibility_not_granted" : "ax_press_failed"
            }
        } else {
            pressError = "ax_press_failed"
        }
        if pressError == nil {
            outcome.extra = [
                "method": "ax_press", "pid": Int(target.pid), "axPath": target.axPath,
            ]
            break
        }
        if target.allowCoordinateFallback, let fallbackPoint = point {
            if let error = clickAtRequest(fallbackPoint, request: request) {
                outcome.error = error
                outcome.exitCode = error == "event_post_failed" ? 1 : 2
                break
            }
            outcome.extra = [
                "method": "coordinate_fallback", "pid": Int(target.pid), "axPath": target.axPath,
            ]
            break
        }
        outcome.error = pressError
        outcome.exitCode = 4
        break
    }
    guard let targetPoint = point else { break }
    if let error = clickAtRequest(targetPoint, request: request) {
        outcome.error = error
        outcome.exitCode = error == "event_post_failed" ? 1 : 2
    }
case "type_text":
    guard let textToType = request["text"] as? String else {
        outcome.error = "invalid_text"
        outcome.exitCode = 2
        break
    }
    if let scopeError = ensureTargetFrontmost(targetPid: targetPid, focusIfNeeded: focusIfNeeded) {
        outcome.error = scopeError
        outcome.exitCode = scopeError == "target_not_frontmost" ? 7 : 2
        break
    }
    if let error = typeText(textToType) {
        outcome.error = error
        outcome.exitCode = 1
    }
case "key":
    guard let chord = request["chord"] as? String,
        let (code, flags) = parseChord(chord)
    else {
        outcome.error = "unknown_key_chord"
        outcome.exitCode = 2
        break
    }
    let holdMs: Double
    if let rawHold = request["holdMs"] {
        guard let parsedHold = number(rawHold), parsedHold.isFinite,
            parsedHold >= 0, parsedHold <= 3000
        else {
            outcome.error = "invalid_hold_ms"
            outcome.exitCode = 2
            break
        }
        holdMs = parsedHold
    } else {
        holdMs = 5
    }
    if let scopeError = ensureTargetFrontmost(targetPid: targetPid, focusIfNeeded: focusIfNeeded) {
        outcome.error = scopeError
        outcome.exitCode = scopeError == "target_not_frontmost" ? 7 : 2
        break
    }
    if !postHeldChord(code: code, flags: flags, holdMs: holdMs) {
        outcome.error = "event_post_failed"
        outcome.exitCode = 1
        break
    }
    if request["holdMs"] != nil {
        outcome.extra["holdMs"] = holdMs
    }
    if let pid = targetPid {
        outcome.extra["pid"] = Int(pid)
    }
case "scroll":
    let dx = number(request["dx"]) ?? 0
    let dy = number(request["dy"]) ?? 0
    if !dx.isFinite || !dy.isFinite {
        outcome.error = "invalid_scroll"
        outcome.exitCode = 2
        break
    }
    let event = CGEvent(
        scrollWheelEvent2Source: mouseEventSource(), units: .pixel, wheelCount: 2,
        wheel1: clampedInt32(dy), wheel2: clampedInt32(dx), wheel3: 0)
    if !postEvent(event) {
        outcome.error = "event_post_failed"
        outcome.exitCode = 1
    }
case "open_app":
    let name = request["name"] as? String
    let path = request["path"] as? String
    guard let url = resolveAppURL(name: name, path: path) else {
        outcome.error = "app_not_found"
        outcome.exitCode = 2
        break
    }
    if let error = openApplication(at: url) {
        outcome.error = "open_app_failed"
        outcome.exitCode = 1
        _ = error
    }
case "focus_window":
    outcome = focusWindow(
        title: request["title"] as? String,
        appName: (request["app"] as? String) ?? (request["name"] as? String),
        allWindows: (request["allWindows"] as? Bool) ?? false,
        targetPid: targetPid)
case "cursor_position":
    // CGEvent.location is in global display points, the same coordinates
    // click_point and AX bboxes use; NSEvent.mouseLocation is bottom-left flipped.
    guard let point = CGEvent(source: nil)?.location else {
        outcome.error = "cursor_unavailable"
        outcome.exitCode = 1
        break
    }
    outcome.extra = ["x": Double(point.x), "y": Double(point.y)]
case "read_screen":
    break
default:
    outcome.error = "unsupported_action"
    outcome.exitCode = 2
}
}

finish(
    kind: kind, startedNs: startedNs, error: outcome.error, exitCode: outcome.exitCode,
    extra: outcome.extra)
