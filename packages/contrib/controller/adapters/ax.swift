// Accessibility tree helper for the desktop controller: a preflight status
// check and a bounded dump of the focused application's AX tree. Coordinates
// are global top-left points; never prompts for a permission grant.
//
// Usage:
//   ax --status
//   ax [--max-depth 8] [--max-nodes 200] [--timeout-ms 2000] [--pid N | --app NAME]
import Foundation
import AppKit
import ApplicationServices

struct AxOptions {
    var status = false
    var maxDepth = 8
    var maxNodes = 200
    var timeoutMs = 2000
    var pid: Int? = nil
    var app: String? = nil
    var focusedOnly = false
}

func emit(_ object: [String: Any]) {
    let data =
        (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]))
        ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

func fail(_ code: String, detail: String? = nil, exitCode: Int32 = 2) -> Never {
    var object: [String: Any] = ["error": code]
    if let detail = detail { object["detail"] = detail }
    emit(object)
    exit(exitCode)
}

func parseOptions(_ args: [String]) -> AxOptions {
    var options = AxOptions()
    var i = 0
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--status":
            options.status = true
        case "--focused-only":
            options.focusedOnly = true
        case "--max-depth":
            guard i + 1 < args.count, let value = Int(args[i + 1]) else {
                fail("usage", detail: "--max-depth needs an integer")
            }
            i += 1
            options.maxDepth = value
        case "--max-nodes":
            guard i + 1 < args.count, let value = Int(args[i + 1]) else {
                fail("usage", detail: "--max-nodes needs an integer")
            }
            i += 1
            options.maxNodes = value
        case "--timeout-ms":
            guard i + 1 < args.count, let value = Int(args[i + 1]) else {
                fail("usage", detail: "--timeout-ms needs an integer")
            }
            i += 1
            options.timeoutMs = value
        case "--pid":
            guard i + 1 < args.count, let raw = Int(args[i + 1]), raw > 1 else {
                fail("invalid_arg", detail: "--pid needs an integer > 1")
            }
            i += 1
            options.pid = raw
        case "--app":
            guard i + 1 < args.count else {
                fail("invalid_arg", detail: "--app needs a non-empty name")
            }
            let name = args[i + 1].trimmingCharacters(in: .whitespaces)
            guard !name.isEmpty else {
                fail("invalid_arg", detail: "--app needs a non-empty name")
            }
            i += 1
            options.app = name
        case "--help", "-h":
            print(
                "usage: ax --status | ax [--max-depth N] [--max-nodes N] [--timeout-ms N] [--pid N | --app NAME]"
            )
            exit(0)
        default:
            fail("usage", detail: "unknown argument \(arg)")
        }
        i += 1
    }
    if options.maxDepth < 1 || options.maxDepth > 32 {
        fail("usage", detail: "--max-depth must be 1..32")
    }
    if options.maxNodes < 1 || options.maxNodes > 10000 {
        fail("usage", detail: "--max-nodes must be 1..10000")
    }
    if options.timeoutMs < 1 {
        fail("usage", detail: "--timeout-ms must be >= 1")
    }
    if options.pid != nil && options.app != nil {
        fail("usage", detail: "--pid and --app are mutually exclusive")
    }
    return options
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

func boolAttribute(_ element: AXUIElement, _ name: String, fallback: Bool) -> Bool {
    guard let value = copyAttribute(element, name) else { return fallback }
    if let flag = value as? Bool { return flag }
    if let number = value as? NSNumber { return number.boolValue }
    return fallback
}

func axValuePoint(_ raw: CFTypeRef) -> CGPoint? {
    guard CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
    let value = unsafeBitCast(raw, to: AXValue.self)
    guard AXValueGetType(value) == .cgPoint else { return nil }
    var point = CGPoint.zero
    guard AXValueGetValue(value, .cgPoint, &point) else { return nil }
    return point
}

func axValueSize(_ raw: CFTypeRef) -> CGSize? {
    guard CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
    let value = unsafeBitCast(raw, to: AXValue.self)
    guard AXValueGetType(value) == .cgSize else { return nil }
    var size = CGSize.zero
    guard AXValueGetValue(value, .cgSize, &size) else { return nil }
    return size
}

func frameOf(_ element: AXUIElement) -> CGRect? {
    guard let positionRaw = copyAttribute(element, kAXPositionAttribute as String),
        let sizeRaw = copyAttribute(element, kAXSizeAttribute as String),
        let point = axValuePoint(positionRaw),
        let size = axValueSize(sizeRaw)
    else { return nil }
    return CGRect(origin: point, size: size)
}

func round2(_ value: CGFloat) -> Double {
    Double((value * 100).rounded() / 100)
}

// AXRole strings are normalized to the perception vocabulary: the lowercase
// semantic roles the fixtures use (button, checkbox, switch, text, textbox,
// window, ...). Unknown roles drop the AX prefix and lowercase the remains.
let roleMap: [String: String] = [
    "AXButton": "button",
    "AXCheckBox": "checkbox",
    "AXSwitch": "switch",
    "AXStaticText": "text",
    "AXTextField": "textbox",
    "AXTextArea": "textbox",
    "AXSearchField": "textbox",
    "AXComboBox": "textbox",
    "AXPopUpButton": "popupbutton",
    "AXMenuItem": "menuitem",
    "AXMenuBarItem": "menubaritem",
    "AXMenu": "menu",
    "AXWindow": "window",
    "AXGroup": "group",
    "AXScrollArea": "scrollarea",
    "AXList": "list",
    "AXRow": "row",
    "AXCell": "cell",
    "AXLink": "link",
    "AXImage": "image",
    "AXSlider": "slider",
    "AXTabGroup": "tabgroup",
    "AXRadioButton": "radiobutton",
    "AXToolbar": "toolbar",
    "AXOutline": "outline",
    "AXDisclosureTriangle": "disclosuretriangle",
    "AXIncrementor": "incrementor",
]

func normalizeRole(_ raw: String) -> String {
    if let mapped = roleMap[raw] { return mapped }
    if raw.hasPrefix("AX") {
        let stripped = String(raw.dropFirst(2)).lowercased()
        return stripped.isEmpty ? "unknown" : stripped
    }
    return raw.isEmpty ? "unknown" : raw.lowercased()
}

func pressable(_ element: AXUIElement) -> Bool {
    var names: CFArray?
    let error = AXUIElementCopyActionNames(element, &names)
    guard error == .success, let list = names as? [String] else { return false }
    return list.contains(kAXPressAction as String)
}

final class AxCollector {
    let maxDepth: Int
    let maxNodes: Int
    let deadlineNs: UInt64
    var nodes: [[String: Any]] = []

    init(maxDepth: Int, maxNodes: Int, timeoutMs: Int) {
        self.maxDepth = maxDepth
        self.maxNodes = maxNodes
        self.deadlineNs =
            DispatchTime.now().uptimeNanoseconds + UInt64(max(0, timeoutMs)) * 1_000_000
    }

    var stopped: Bool {
        nodes.count >= maxNodes || DispatchTime.now().uptimeNanoseconds >= deadlineNs
    }

    // `axPath` is the raw unfiltered child-index path from the application
    // root so input.swift resolves the exact same element later. The root
    // itself carries no path; its children start at index 0.
    func visit(
        _ element: AXUIElement, depth: Int, axPath: String?,
        depthLimit: Int? = nil
    ) {
        if stopped { return }
        let role = normalizeRole(stringAttribute(element, kAXRoleAttribute as String) ?? "")
        var label = stringAttribute(element, kAXTitleAttribute as String) ?? ""
        if label.isEmpty {
            label = stringAttribute(element, kAXDescriptionAttribute as String) ?? ""
        }
        let value = stringAttribute(element, kAXValueAttribute as String) ?? ""
        if label.isEmpty && role == "text" { label = value }
        let focused = boolAttribute(element, kAXFocusedAttribute as String, fallback: false)
        let enabled = boolAttribute(element, kAXEnabledAttribute as String, fallback: true)
        if let frame = frameOf(element), frame.size.width > 0, frame.size.height > 0 {
            let bbox: [Double] = [
                round2(frame.origin.x),
                round2(frame.origin.y),
                round2(frame.size.width),
                round2(frame.size.height),
            ]
            var record: [String: Any] = [
                "role": role,
                "label": label,
                "value": value,
                "bbox": bbox,
                "focused": focused,
                "enabled": enabled,
                "pressable": pressable(element),
            ]
            if let path = axPath { record["axPath"] = path }
            nodes.append(record)
        }
        let limit = depthLimit ?? maxDepth
        if stopped || depth >= limit { return }
        if let childrenRaw = copyAttribute(element, kAXChildrenAttribute as String),
            let children = childrenRaw as? [AXUIElement]
        {
            for (index, child) in children.enumerated() {
                if stopped { break }
                let childPath: String
                if let path = axPath {
                    childPath = "\(path).\(index)"
                } else {
                    childPath = String(index)
                }
                if childPath.split(separator: ".").count > 32 { continue }
                visit(
                    child, depth: depth + 1, axPath: childPath,
                    depthLimit: depthLimit)
            }
        }
    }
}

let forbiddenAppNames: Set<String> = [
    "loginwindow", "securityagent", "screensaverengine",
]

func isForbiddenApp(_ app: NSRunningApplication) -> Bool {
    let name = (app.localizedName ?? "").lowercased()
    let bundle = (app.bundleIdentifier ?? "").lowercased()
    if forbiddenAppNames.contains(name) { return true }
    if bundle == "com.apple.loginwindow" || bundle == "com.apple.securityagent" { return true }
    if bundle.contains("screensaver") && (bundle.contains("engine") || bundle.contains("screensaverengine"))
    { return true }
    return bundle.contains("screensaverengine")
}

func preferredApp(_ candidates: [NSRunningApplication]) -> NSRunningApplication? {
    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let regular = candidates.filter { $0.activationPolicy == .regular }
    let pool = regular.isEmpty ? candidates : regular
    if let frontPid = frontPid, let active = pool.first(where: { $0.processIdentifier == frontPid })
    {
        return active
    }
    return pool.first
}

func resolveTargetApp(pid: Int?, appName: String?) -> NSRunningApplication {
    if let pid = pid {
        guard let app = NSRunningApplication(processIdentifier: pid_t(pid)) else {
            fail("app_not_found", detail: "no running application with pid \(pid)", exitCode: 1)
        }
        if isForbiddenApp(app) {
            fail("app_not_allowed", detail: "target application is not allowed", exitCode: 2)
        }
        return app
    }
    let raw = (appName ?? "").trimmingCharacters(in: .whitespaces).lowercased()
    if forbiddenAppNames.contains(raw) || raw.contains("screensaverengine")
        || raw == "com.apple.loginwindow" || raw == "com.apple.securityagent"
    {
        fail("app_not_allowed", detail: "target application is not allowed", exitCode: 2)
    }
    let running = NSWorkspace.shared.runningApplications
    let exact = running.filter {
        let name = ($0.localizedName ?? "").lowercased()
        let bundle = ($0.bundleIdentifier ?? "").lowercased()
        return name == raw || bundle == raw
    }
    let matches =
        !exact.isEmpty
        ? exact
        : running.filter {
            let name = ($0.localizedName ?? "").lowercased()
            let bundle = ($0.bundleIdentifier ?? "").lowercased()
            return (!name.isEmpty && name.contains(raw)) || (!bundle.isEmpty && bundle.contains(raw))
        }
    guard let app = preferredApp(matches) else {
        fail("app_not_found", detail: "no running application matches \(raw)", exitCode: 1)
    }
    if isForbiddenApp(app) {
        fail("app_not_allowed", detail: "target application is not allowed", exitCode: 2)
    }
    return app
}

func targetWindowElement(_ appElement: AXUIElement) -> AXUIElement? {
    if let focusedRaw = copyAttribute(appElement, kAXFocusedWindowAttribute as String) {
        return asElement(focusedRaw)
    }
    if let windowsRaw = copyAttribute(appElement, kAXWindowsAttribute as String),
        let windows = windowsRaw as? [AXUIElement], let first = windows.first
    {
        return first
    }
    return nil
}

func windowTitleOf(_ appElement: AXUIElement) -> String {
    if let focusedRaw = copyAttribute(appElement, kAXFocusedWindowAttribute as String) {
        let window = asElement(focusedRaw)
        let title = stringAttribute(window, kAXTitleAttribute as String) ?? ""
        if !title.isEmpty { return title }
    }
    if let windowsRaw = copyAttribute(appElement, kAXWindowsAttribute as String),
        let windows = windowsRaw as? [AXUIElement]
    {
        for window in windows {
            let title = stringAttribute(window, kAXTitleAttribute as String) ?? ""
            if !title.isEmpty { return title }
        }
    }
    return ""
}

let options = parseOptions(Array(CommandLine.arguments.dropFirst()))

if options.status {
    emit(["accessibilityTrusted": AXIsProcessTrusted()])
    exit(0)
}

let explicitTarget = options.pid != nil || options.app != nil
let targetApp: NSRunningApplication
if explicitTarget {
    // Resolve the named target before the permission preflight so an unknown
    // or lock-screen target fails as such instead of leaking a grant error.
    targetApp = resolveTargetApp(pid: options.pid, appName: options.app)
    if !AXIsProcessTrusted() {
        fail("accessibility_not_granted", exitCode: 3)
    }
} else {
    if !AXIsProcessTrusted() {
        fail("accessibility_not_granted", exitCode: 3)
    }
    guard let frontApp = NSWorkspace.shared.frontmostApplication else {
        fail("no_frontmost_app", exitCode: 1)
    }
    targetApp = frontApp
}
let appElement = AXUIElementCreateApplication(targetApp.processIdentifier)
let appName = targetApp.localizedName ?? ""
let windowTitle = windowTitleOf(appElement)
var windowBounds: [Double]? = nil
if let window = targetWindowElement(appElement), let frame = frameOf(window) {
    windowBounds = [
        round2(frame.origin.x),
        round2(frame.origin.y),
        round2(frame.size.width),
        round2(frame.size.height),
    ]
}

let collector = AxCollector(
    maxDepth: options.maxDepth, maxNodes: options.maxNodes,
    timeoutMs: options.timeoutMs)
if options.focusedOnly {
    // Walk only top-level menu bar entries (not hidden dropdown menus) and
    // the focused window, keeping axPath indices relative to the app root so
    // input.swift still resolves elements by their original child path.
    let appChildren = (copyAttribute(appElement, kAXChildrenAttribute as String) as? [AXUIElement]) ?? []
    func indexOfChild(_ target: AXUIElement) -> Int? {
        for (i, c) in appChildren.enumerated() where CFEqual(c, target) {
            return i
        }
        return nil
    }
    if let menuRaw = copyAttribute(appElement, kAXMenuBarAttribute as String) {
        let menuBar = unsafeBitCast(menuRaw, to: AXUIElement.self)
        let menuChildren = (copyAttribute(menuBar, kAXChildrenAttribute as String) as? [AXUIElement]) ?? []
        let barIndex = indexOfChild(menuBar)
        for (mi, item) in menuChildren.enumerated() {
            if collector.stopped { break }
            let itemPath = barIndex != nil ? "\(barIndex!).\(mi)" : nil
            collector.visit(item, depth: 1, axPath: itemPath, depthLimit: 1)
        }
    }
    if let focusedWin = targetWindowElement(appElement),
        let winIndex = indexOfChild(focusedWin)
    {
        collector.visit(focusedWin, depth: 1, axPath: String(winIndex))
    } else {
        collector.visit(appElement, depth: 0, axPath: nil)
    }
} else {
    collector.visit(appElement, depth: 0, axPath: nil)
}

let screen = NSScreen.main ?? NSScreen.screens.first
let width = Int((screen?.frame.width ?? 0).rounded())
let height = Int((screen?.frame.height ?? 0).rounded())

var output: [String: Any] = [
    "app": appName,
    "pid": Int(targetApp.processIdentifier),
    "windowTitle": windowTitle,
    "width": width,
    "height": height,
    "nodes": collector.nodes,
]
if let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier {
    output["frontmostPid"] = Int(frontPid)
}
if let bounds = windowBounds { output["windowBounds"] = bounds }
emit(output)
