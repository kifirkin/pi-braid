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
    kind: String, startedNs: UInt64, error: String? = nil, exitCode: Int32 = 0
) -> Never {
    var object: [String: Any] = [
        "ok": error == nil, "kind": kind, "ms": elapsedMs(startedNs),
    ]
    if let error = error { object["error"] = error }
    emit(object)
    exit(exitCode)
}

struct Outcome {
    var error: String? = nil
    var exitCode: Int32 = 0
}

struct InputOptions {
    var status = false
    var json: String? = nil
}

func parseOptions(_ args: [String]) -> InputOptions {
    var options = InputOptions()
    var i = 0
    while i < args.count {
        let arg = args[i]
        if arg == "--status" {
            options.status = true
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

if options.status {
    emit([
        "accessibilityTrusted": AXIsProcessTrusted(),
        "postEventAccess": CGPreflightPostEventAccess(),
    ])
    exit(0)
}

// Gate before reading stdin: no event of any kind leaves without both grants.
if !AXIsProcessTrusted() || !CGPreflightPostEventAccess() {
    emit(["error": "accessibility_not_granted"])
    exit(3)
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

func clickAt(_ point: CGPoint) -> Bool {
    let moved = CGEvent(
        mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point,
        mouseButton: .left)
    guard postEvent(moved) else { return false }
    usleep(10_000)
    let down = CGEvent(
        mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point,
        mouseButton: .left)
    let up = CGEvent(
        mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point,
        mouseButton: .left)
    guard postEvent(down) else { return false }
    usleep(10_000)
    guard postEvent(up) else { return false }
    usleep(5_000)
    return true
}

func typeText(_ text: String) -> String? {
    if text.isEmpty { return nil }
    // Chunk by character while staying under CGEvent's 20 UTF-16 unit limit,
    // so a surrogate pair is never split across two events.
    var chunks: [[UniChar]] = []
    var current: [UniChar] = []
    for character in text {
        let units = Array(String(character).utf16)
        if current.count + units.count > 20 && !current.isEmpty {
            chunks.append(current)
            current = []
        }
        current.append(contentsOf: units)
        if current.count >= 20 {
            chunks.append(current)
            current = []
        }
    }
    if !current.isEmpty { chunks.append(current) }
    for chunk in chunks {
        guard
            let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
        else { return "event_post_failed" }
        chunk.withUnsafeBufferPointer { buffer in
            down.keyboardSetUnicodeString(
                stringLength: buffer.count, unicodeString: buffer.baseAddress)
        }
        down.post(tap: .cghidEventTap)
        guard let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
        else { return "event_post_failed" }
        up.post(tap: .cghidEventTap)
        usleep(8_000)
    }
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

func focusWindow(title: String?, appName: String?) -> Outcome {
    var outcome = Outcome()
    guard let running = findRunningApp(name: appName) else {
        outcome.error = "app_not_found"
        outcome.exitCode = 2
        return outcome
    }
    let activated = running.activate(options: [.activateAllWindows])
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
                if raiseError != .success {
                    outcome.error = "raise_failed"
                    outcome.exitCode = 1
                    return outcome
                }
                _ = AXUIElementSetAttributeValue(
                    appElement, kAXFocusedWindowAttribute as CFString, window)
                _ = AXUIElementSetAttributeValue(
                    window, kAXMainAttribute as CFString, kCFBooleanTrue)
            }
        }
    }
    if !activated && outcome.error == nil {
        outcome.error = "activate_failed"
        outcome.exitCode = 1
    }
    return outcome
}

var outcome = Outcome()

switch kind {
case "click_point":
    guard let x = number(request["x"]), let y = number(request["y"]),
        x.isFinite, y.isFinite
    else {
        outcome.error = "invalid_point"
        outcome.exitCode = 2
        break
    }
    if !clickAt(CGPoint(x: x, y: y)) {
        outcome.error = "event_post_failed"
        outcome.exitCode = 1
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
    } else {
        outcome.error = "bbox_missing"
        outcome.exitCode = 2
    }
    if outcome.error != nil { break }
    guard let target = point else { break }
    if !clickAt(target) {
        outcome.error = "event_post_failed"
        outcome.exitCode = 1
    }
case "type_text":
    guard let textToType = request["text"] as? String else {
        outcome.error = "invalid_text"
        outcome.exitCode = 2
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
    guard
        let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
        let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
    else {
        outcome.error = "event_post_failed"
        outcome.exitCode = 1
        break
    }
    down.flags = flags
    up.flags = flags
    down.post(tap: .cghidEventTap)
    usleep(5_000)
    up.post(tap: .cghidEventTap)
case "scroll":
    let dx = number(request["dx"]) ?? 0
    let dy = number(request["dy"]) ?? 0
    if !dx.isFinite || !dy.isFinite {
        outcome.error = "invalid_scroll"
        outcome.exitCode = 2
        break
    }
    let event = CGEvent(
        scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2,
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
        appName: (request["app"] as? String) ?? (request["name"] as? String))
case "read_screen":
    break
default:
    outcome.error = "unsupported_action"
    outcome.exitCode = 2
}

finish(kind: kind, startedNs: startedNs, error: outcome.error, exitCode: outcome.exitCode)
