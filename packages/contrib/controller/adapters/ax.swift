// Accessibility tree helper for the desktop controller: a preflight status
// check and a bounded dump of the focused application's AX tree. Coordinates
// are global top-left points; never prompts for a permission grant.
//
// Usage:
//   ax --status
//   ax [--max-depth 8] [--max-nodes 200] [--timeout-ms 2000]
import Foundation
import AppKit
import ApplicationServices

struct AxOptions {
    var status = false
    var maxDepth = 8
    var maxNodes = 200
    var timeoutMs = 2000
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
        case "--help", "-h":
            print("usage: ax --status | ax [--max-depth N] [--max-nodes N] [--timeout-ms N]")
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

    func visit(_ element: AXUIElement, depth: Int) {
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
            nodes.append([
                "role": role,
                "label": label,
                "value": value,
                "bbox": bbox,
                "focused": focused,
                "enabled": enabled,
            ])
        }
        if stopped || depth >= maxDepth { return }
        if let childrenRaw = copyAttribute(element, kAXChildrenAttribute as String),
            let children = childrenRaw as? [AXUIElement]
        {
            for child in children {
                if stopped { break }
                visit(child, depth: depth + 1)
            }
        }
    }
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

if !AXIsProcessTrusted() {
    fail("accessibility_not_granted", exitCode: 3)
}

guard let frontApp = NSWorkspace.shared.frontmostApplication else {
    fail("no_frontmost_app", exitCode: 1)
}
let appElement = AXUIElementCreateApplication(frontApp.processIdentifier)
let appName = frontApp.localizedName ?? ""
let windowTitle = windowTitleOf(appElement)

let collector = AxCollector(
    maxDepth: options.maxDepth, maxNodes: options.maxNodes,
    timeoutMs: options.timeoutMs)
collector.visit(appElement, depth: 0)

let screen = NSScreen.main ?? NSScreen.screens.first
let width = Int((screen?.frame.width ?? 0).rounded())
let height = Int((screen?.frame.height ?? 0).rounded())

emit([
    "app": appName,
    "windowTitle": windowTitle,
    "width": width,
    "height": height,
    "nodes": collector.nodes,
])
