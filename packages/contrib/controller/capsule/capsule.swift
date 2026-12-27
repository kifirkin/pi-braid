// Native macOS floating capsule for the desktop controller: one small
// non-activating panel at top-center that renders a state view model sent by
// the Node bridge over stdin NDJSON and emits intent commands over stdout.
// It holds no token, opens no socket, never activates the app and never
// becomes key, so keyboard focus stays with whatever app the owner uses.
import Cocoa
import CoreGraphics
import Foundation
let headlessProbe = ProcessInfo.processInfo.environment["BRAID_CAPSULE_NO_SHOW"] == "1"
func colorHex(_ hex: UInt32, alpha: CGFloat = 1.0) -> NSColor {
    NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255.0, green: CGFloat((hex >> 8) & 0xff) / 255.0, blue: CGFloat(hex & 0xff) / 255.0, alpha: alpha)
}
func boolValue(_ any: Any?) -> Bool? {
    guard let n = any as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
    return n.boolValue
}
func doubleValue(_ any: Any?) -> Double? {
    guard let n = any as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
    return n.doubleValue
}
func stringValue(_ any: Any?) -> String? { any as? String }
func dictionaryValue(_ any: Any?) -> [String: Any]? { any as? [String: Any] }
func arrayValue(_ any: Any?) -> [Any]? { any as? [Any] }
struct CapsuleTheme {
    let surface, text, caption, badgeBg, badgeText, activeBg, focus, doneBg, success, hover, edge, warn, error: NSColor
    static let light = CapsuleTheme(
        surface: colorHex(0xffffff), text: colorHex(0x171717), caption: colorHex(0x63656c),
        badgeBg: colorHex(0xf0f0f1), badgeText: colorHex(0x47474c), activeBg: colorHex(0xeff5ff),
        focus: colorHex(0x155be0), doneBg: colorHex(0xe3f5ed), success: colorHex(0x207652),
        hover: colorHex(0xf6f6f7), edge: colorHex(0x182333, alpha: 0.086),
        warn: colorHex(0xb45309), error: colorHex(0xb42330))
    static let dark = CapsuleTheme(
        surface: colorHex(0x1b1b1b), text: colorHex(0xf4f4f4), caption: colorHex(0xc2c3ca),
        badgeBg: colorHex(0x38383c), badgeText: colorHex(0xe4e4e9), activeBg: colorHex(0x18304d),
        focus: colorHex(0x87beff), doneBg: colorHex(0x133935), success: colorHex(0x74e2b2),
        hover: colorHex(0x282828), edge: colorHex(0xffffff, alpha: 0.15),
        warn: colorHex(0xf0b459), error: colorHex(0xef9da3))
    static func resolve(_ name: String) -> CapsuleTheme {
        if name == "light" { return .light }
        if name == "dark" { return .dark }
        let match = NSApp.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua])
        return match == .darkAqua ? .dark : .light
    }
}
struct BubbleModel {
    let text, tone, key: String
    let ttlMs: Double
}
struct ViewModel {
    var state = "ready", label = "Ready", sublabel = "", detail = "", fullDetail = ""
    var activeButtons: [String] = ["toggle_voice"]
    var confirmId: String? = nil, expiresAtMs: Double? = nil, bubble: BubbleModel? = nil
    var voiceRunning = false, badgeTone = "neutral", folded = false, busy = false
    static func parse(_ dict: [String: Any]) -> ViewModel {
        var vm = ViewModel()
        if let v = stringValue(dict["state"]) { vm.state = v }
        if let v = stringValue(dict["label"]) { vm.label = v }
        if let v = stringValue(dict["sublabel"]) { vm.sublabel = v }
        if let v = stringValue(dict["detail"]) { vm.detail = v }
        if let v = stringValue(dict["fullDetail"]) { vm.fullDetail = v }
        if let arr = arrayValue(dict["activeButtons"]) { vm.activeButtons = arr.compactMap { stringValue($0) } }
        vm.confirmId = stringValue(dict["confirmId"])
        vm.expiresAtMs = doubleValue(dict["expiresAtMs"])
        vm.voiceRunning = boolValue(dict["voiceRunning"]) ?? false
        if let v = stringValue(dict["badgeTone"]) { vm.badgeTone = v }
        vm.folded = boolValue(dict["folded"]) ?? false
        vm.busy = boolValue(dict["busy"]) ?? false
        if let b = dictionaryValue(dict["bubble"]), let text = stringValue(b["text"]) {
            vm.bubble = BubbleModel(text: text, tone: stringValue(b["tone"]) ?? "ok",
                key: stringValue(b["key"]) ?? text, ttlMs: doubleValue(b["ttlMs"]) ?? 6000)
        }
        return vm
    }
}
let barFont = NSFont.systemFont(ofSize: 14.5, weight: NSFont.Weight(rawValue: 0.15))
let badgeFont = NSFont.systemFont(ofSize: 11, weight: .semibold)
let detailFont = NSFont.systemFont(ofSize: 13, weight: .regular)
let kickerFont = NSFont.systemFont(ofSize: 13, weight: .semibold)
let buttonFont = NSFont.systemFont(ofSize: 13, weight: .semibold)
let bubbleFont = NSFont.systemFont(ofSize: 14.5, weight: NSFont.Weight(rawValue: 0.15))
func measureWidth(_ text: String, font: NSFont) -> CGFloat {
    text.isEmpty ? 0 : ceil((text as NSString).size(withAttributes: [.font: font]).width)
}
func measureHeight(_ text: String, font: NSFont, width: CGFloat) -> CGFloat {
    if text.isEmpty { return 0 }
    let rect = (text as NSString).boundingRect(with: NSSize(width: max(1, width), height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: [.font: font])
    return ceil(rect.height)
}
final class PetalMarkView: NSView {
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        let side = min(bounds.width, bounds.height)
        if side <= 0 { return }
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        let radius = side * 0.5
        let space = CGColorSpaceCreateDeviceRGB()
        let colors = [colorHex(0x6cd8ff).cgColor, colorHex(0x1595ff, alpha: 0.95).cgColor, colorHex(0x0b63f6).cgColor] as CFArray
        let locations: [CGFloat] = [0, 0.55, 1]
        let gradient = CGGradient(colorsSpace: space, colors: colors, locations: locations)
        let petalRect = CGRect(x: -radius * 0.25, y: radius * 0.02, width: radius * 0.5, height: radius * 0.72)
        let path = CGPath(ellipseIn: petalRect, transform: nil)
        for index in 0..<5 {
            let angle = CGFloat(index) * (2 * .pi / 5) - .pi / 2
            ctx.saveGState()
            ctx.translateBy(x: center.x, y: center.y)
            ctx.rotate(by: angle)
            ctx.addPath(path)
            ctx.clip()
            if let gradient = gradient {
                ctx.drawLinearGradient(gradient, start: CGPoint(x: 0, y: 0), end: CGPoint(x: 0, y: radius * 0.8), options: [])
            }
            ctx.restoreGState()
            ctx.saveGState()
            ctx.translateBy(x: center.x, y: center.y)
            ctx.rotate(by: angle)
            ctx.addPath(path)
            ctx.setStrokeColor(NSColor.white.withAlphaComponent(0.75).cgColor)
            ctx.setLineWidth(max(1.0, side * 0.045))
            ctx.strokePath()
            ctx.restoreGState()
        }
        ctx.saveGState()
        ctx.translateBy(x: center.x, y: center.y)
        ctx.rotate(by: 0.21)
        let arrow = CGMutablePath()
        arrow.move(to: CGPoint(x: -0.22 * radius, y: -0.44 * radius))
        arrow.addLine(to: CGPoint(x: 0.3 * radius, y: 0.1 * radius))
        arrow.addLine(to: CGPoint(x: 0.04 * radius, y: 0.12 * radius))
        arrow.addLine(to: CGPoint(x: 0.16 * radius, y: 0.42 * radius))
        arrow.addLine(to: CGPoint(x: 0.0, y: 0.48 * radius))
        arrow.addLine(to: CGPoint(x: -0.12 * radius, y: 0.16 * radius))
        arrow.addLine(to: CGPoint(x: -0.34 * radius, y: 0.3 * radius))
        arrow.closeSubpath()
        ctx.addPath(arrow)
        ctx.setFillColor(colorHex(0x152238).cgColor)
        ctx.fillPath()
        ctx.restoreGState()
    }
}
struct ButtonSpec: Equatable {
    let cmd, title, glyph, style: String
    let width, height: CGFloat
    let tooltip: String
}
final class ActionButton: NSButton {
    let spec: ButtonSpec
    var theme: CapsuleTheme
    var hovered = false
    var onClick: ((String) -> Void)?
    override var acceptsFirstResponder: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    init(spec: ButtonSpec, theme: CapsuleTheme, onClick: @escaping (String) -> Void) {
        self.spec = spec
        self.theme = theme
        self.onClick = onClick
        super.init(frame: NSRect(x: 0, y: 0, width: spec.width, height: spec.height))
        isBordered = false; refusesFirstResponder = true; setButtonType(.momentaryPushIn)
        target = self; action = #selector(clicked); toolTip = spec.tooltip; wantsLayer = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }
    @objc private func clicked() { onClick?(spec.cmd) }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self, userInfo: nil))
    }
    override func mouseEntered(with event: NSEvent) { hovered = true; needsDisplay = true }
    override func mouseExited(with event: NSEvent) { hovered = false; needsDisplay = true }
    override func draw(_ dirtyRect: NSRect) {
        let rect = bounds
        let radius = spec.height >= 36 ? 10.0 : min(10.0, rect.height / 2.0)
        let path = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
        let pressed = cell?.isHighlighted ?? false
        var fill = NSColor.clear
        var stroke: NSColor? = nil
        var contentColor = theme.badgeText
        switch spec.style {
        case "primary":
            fill = pressed ? colorHex(0x1148b8) : (hovered ? colorHex(0x1a66f0) : colorHex(0x155be0))
            contentColor = .white
        case "outline":
            fill = pressed ? theme.badgeBg : (hovered ? theme.hover : theme.surface)
            stroke = theme.edge
            contentColor = theme.text
        case "ghost":
            fill = hovered || pressed ? theme.badgeBg : NSColor.clear
        default:
            fill = hovered || pressed ? theme.hover : theme.badgeBg
            stroke = theme.edge
        }
        if spec.style == "ghost" && spec.glyph == "wave" { contentColor = theme.focus }
        if !isEnabled {
            contentColor = contentColor.withAlphaComponent(0.45)
            fill = fill.withAlphaComponent(0.5)
        }
        fill.setFill()
        path.fill()
        if let stroke = stroke {
            stroke.setStroke()
            path.lineWidth = 1.0 / max(1.0, window?.backingScaleFactor ?? 2.0)
            path.stroke()
        }
        drawContent(in: rect, color: contentColor)
    }
    private func drawContent(in rect: NSRect, color: NSColor) {
        if spec.glyph == "wave" {
            let heights: [CGFloat] = [7, 13, 9, 15]
            let barW: CGFloat = 3, gap: CGFloat = 2.5
            var x = rect.midX - (CGFloat(heights.count) * barW + CGFloat(heights.count - 1) * gap) / 2
            color.setFill()
            for h in heights {
                NSBezierPath(roundedRect: NSRect(x: x, y: rect.midY - h / 2, width: barW, height: h), xRadius: 1.5, yRadius: 1.5).fill()
                x += barW + gap
            }
            return
        }
        if spec.glyph == "stop" {
            color.setFill()
            NSBezierPath(roundedRect: NSRect(x: rect.midX - 5, y: rect.midY - 5, width: 10, height: 10), xRadius: 2.4, yRadius: 2.4).fill()
            return
        }
        if spec.glyph == "chevron-down" || spec.glyph == "chevron-up" {
            let path = NSBezierPath()
            let dir: CGFloat = spec.glyph == "chevron-down" ? 1 : -1
            path.move(to: NSPoint(x: rect.midX - 4, y: rect.midY - 2 * dir))
            path.line(to: NSPoint(x: rect.midX, y: rect.midY + 2 * dir))
            path.line(to: NSPoint(x: rect.midX + 4, y: rect.midY - 2 * dir))
            path.lineWidth = 1.8; path.lineCapStyle = .round; path.lineJoinStyle = .round
            color.setStroke(); path.stroke()
            return
        }
        let attrs: [NSAttributedString.Key: Any] = [.font: buttonFont, .foregroundColor: color]
        let text = spec.title as NSString
        let size = text.size(withAttributes: attrs)
        text.draw(at: NSPoint(x: rect.midX - size.width / 2, y: rect.midY - size.height / 2), withAttributes: attrs)
    }
}
final class BubbleView: NSView {
    let field = NSTextField(wrappingLabelWithString: "")
    override var isFlipped: Bool { true }
    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true; field.font = bubbleFont; field.textColor = .white
        field.alignment = .center; field.isEditable = false; field.isSelectable = false
        field.drawsBackground = false; field.lineBreakMode = .byWordWrapping
        field.maximumNumberOfLines = 3; addSubview(field)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }
    // A pure display bubble must never intercept a click meant for the app
    // underneath, so it opts out of hit testing entirely.
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override func draw(_ dirtyRect: NSRect) {
        let rad = min(20.0, bounds.height / 2.0)
        NSColor.black.setFill()
        NSBezierPath(roundedRect: bounds, xRadius: rad, yRadius: rad).fill()
    }
}
final class CapsuleContentView: NSView {
    var theme: CapsuleTheme
    var onCommand: (String) -> Void
    let petal = PetalMarkView()
    let dotView = NSView()
    let labelField = NSTextField(labelWithString: "")
    let badgeView = NSView()
    let badgeField = NSTextField(labelWithString: "")
    let kickerField = NSTextField(labelWithString: "")
    let detailField = NSTextField(wrappingLabelWithString: "")
    let bubbleView = BubbleView(frame: .zero)
    var buttons: [ActionButton] = []
    var specs: [ButtonSpec] = []
    var capsuleRect = NSRect.zero
    var capsuleRadius: CGFloat = 18
    var takeoverRing = false
    var scale: CGFloat = 2
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    init(theme: CapsuleTheme, onCommand: @escaping (String) -> Void) {
        self.theme = theme
        self.onCommand = onCommand
        super.init(frame: NSRect(x: 0, y: 0, width: 200, height: 36))
        wantsLayer = true
        for field in [labelField, badgeField, kickerField, detailField] {
            field.isEditable = false; field.isSelectable = false; field.drawsBackground = false
            addSubview(field)
        }
        labelField.font = barFont; labelField.lineBreakMode = .byTruncatingTail
        kickerField.font = kickerFont; detailField.font = detailFont
        detailField.lineBreakMode = .byWordWrapping; detailField.maximumNumberOfLines = 2
        badgeField.font = badgeFont; badgeView.wantsLayer = true
        badgeView.layer?.cornerRadius = 8; badgeView.layer?.masksToBounds = true
        badgeView.addSubview(badgeField)
        dotView.wantsLayer = true; dotView.layer?.cornerRadius = 4; dotView.layer?.masksToBounds = true
        petal.wantsLayer = true
        for view in [petal, dotView, badgeView] as [NSView] { view.isHidden = true; addSubview(view) }
        bubbleView.isHidden = true; addSubview(bubbleView)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }
    override func draw(_ dirtyRect: NSRect) {
        let path = NSBezierPath(roundedRect: capsuleRect, xRadius: capsuleRadius, yRadius: capsuleRadius)
        theme.surface.setFill()
        path.fill()
        path.lineWidth = takeoverRing ? 2.0 : (1.0 / max(1.0, scale))
        (takeoverRing ? theme.focus : theme.edge).setStroke()
        path.stroke()
    }
    func makeSpecs(for vm: ViewModel) -> [ButtonSpec] {
        var list: [ButtonSpec] = []
        if vm.state == "confirm" {
            if vm.activeButtons.contains("allow") {
                list.append(ButtonSpec(cmd: "allow", title: "Allow", glyph: "", style: "primary", width: max(68, measureWidth("Allow", font: buttonFont) + 28), height: 36, tooltip: "Allow this action"))
            }
            if vm.activeButtons.contains("deny") {
                list.append(ButtonSpec(cmd: "deny", title: "Deny", glyph: "", style: "outline", width: max(62, measureWidth("Deny", font: buttonFont) + 28), height: 36, tooltip: "Deny this action"))
            }
            return list
        }
        for cmd in vm.activeButtons {
            switch cmd {
            case "toggle_voice":
                list.append(ButtonSpec(cmd: cmd, title: "Start voice", glyph: "", style: "outline", width: max(56, measureWidth("Start voice", font: buttonFont) + 24), height: 28, tooltip: "Start voice"))
            case "disconnect_voice":
                list.append(ButtonSpec(cmd: cmd, title: "", glyph: "wave", style: "ghost", width: 28, height: 28, tooltip: "Disconnect voice"))
            case "stop_action":
                list.append(ButtonSpec(cmd: cmd, title: "", glyph: "stop", style: "ghost", width: 28, height: 28, tooltip: "Stop current action (keeps voice connected)"))
            case "resume":
                list.append(ButtonSpec(cmd: cmd, title: "Resume", glyph: "", style: "primary", width: max(64, measureWidth("Resume", font: buttonFont) + 24), height: 28, tooltip: "Resume the paused run"))
            case "fold":
                list.append(ButtonSpec(cmd: cmd, title: "", glyph: "chevron-down", style: "ghost", width: 26, height: 28, tooltip: "Fold"))
            case "unfold":
                list.append(ButtonSpec(cmd: cmd, title: "", glyph: "chevron-up", style: "ghost", width: 26, height: 28, tooltip: "Unfold"))
            default:
                break
            }
        }
        return list
    }
    func syncButtons(specs newSpecs: [ButtonSpec], enabled: Bool) {
        if newSpecs != specs {
            for button in buttons { button.removeFromSuperview() }
            buttons = []
            specs = newSpecs
            for spec in newSpecs {
                let button = ActionButton(spec: spec, theme: theme) { [weak self] cmd in self?.onCommand(cmd) }
                addSubview(button)
                buttons.append(button)
            }
        }
        for button in buttons {
            button.theme = theme
            button.isEnabled = enabled
            button.isHidden = false
        }
    }
    func render(vm: ViewModel, bubble: BubbleModel?, maxWidth: CGFloat, scale: CGFloat) -> CGSize {
        self.scale = scale
        let confirm = vm.state == "confirm"
        let disabled = vm.busy || (confirm && (!vm.activeButtons.contains("allow") || !vm.activeButtons.contains("deny")))
        let newSpecs = makeSpecs(for: vm)
        syncButtons(specs: newSpecs, enabled: !disabled)
        labelField.stringValue = vm.label; labelField.font = barFont; labelField.textColor = theme.text
        labelField.toolTip = vm.fullDetail.isEmpty ? nil : vm.fullDetail; labelField.isHidden = confirm
        kickerField.stringValue = vm.label.isEmpty ? "Confirm action" : vm.label
        kickerField.font = kickerFont; kickerField.textColor = theme.text; kickerField.isHidden = !confirm
        detailField.stringValue = vm.detail; detailField.font = detailFont; detailField.textColor = theme.text
        detailField.toolTip = vm.fullDetail.isEmpty ? vm.detail : vm.fullDetail; detailField.isHidden = !confirm
        badgeField.stringValue = vm.sublabel; badgeField.font = badgeFont; badgeField.textColor = theme.badgeText
        badgeView.layer?.backgroundColor = theme.badgeBg.cgColor; petal.isHidden = confirm
        let showDot = !confirm && !vm.badgeTone.isEmpty && vm.badgeTone != "neutral"
        dotView.isHidden = !showDot
        switch vm.badgeTone {
        case "mint": dotView.layer?.backgroundColor = theme.success.cgColor
        case "blue": dotView.layer?.backgroundColor = theme.focus.cgColor
        case "warn": dotView.layer?.backgroundColor = theme.warn.cgColor
        case "error": dotView.layer?.backgroundColor = theme.error.cgColor
        default: dotView.layer?.backgroundColor = theme.badgeBg.cgColor
        }
        let hasBadge = !vm.sublabel.isEmpty && !confirm; badgeView.isHidden = !hasBadge
        var capsuleW: CGFloat = 0
        var capsuleH: CGFloat = 0
        var bubbleSize = NSSize.zero
        if confirm {
            capsuleW = min(maxWidth, 420)
            let inner = capsuleW - 24
            let detailH = min(40, max(16, measureHeight(vm.detail, font: detailFont, width: inner)))
            let kickerY: CGFloat = 12, detailY = kickerY + 24, buttonY = detailY + detailH + 10
            capsuleH = buttonY + 48
            kickerField.frame = NSRect(x: 12, y: kickerY, width: inner - 90, height: 18)
            let subW = vm.sublabel.isEmpty ? 0 : measureWidth(vm.sublabel, font: badgeFont) + 8
            badgeView.isHidden = vm.sublabel.isEmpty
            badgeView.frame = NSRect(x: capsuleW - 12 - subW, y: kickerY, width: subW, height: 18)
            badgeField.alignment = .right; badgeField.frame = NSRect(x: 0, y: 2, width: subW, height: 14)
            detailField.frame = NSRect(x: 12, y: detailY, width: inner, height: detailH)
            var bx: CGFloat = 12
            for (index, spec) in specs.enumerated() {
                if index < buttons.count { buttons[index].frame = NSRect(x: bx, y: buttonY, width: spec.width, height: spec.height) }
                bx += spec.width + 8
            }
            capsuleRadius = 16; takeoverRing = false
        } else {
            capsuleH = 36
            let dotW: CGFloat = showDot ? 14 : 0
            // +12pt covers NSTextFieldCell's internal horizontal text inset;
            // without it .byTruncatingTail clips the last 2-3 characters of full labels.
            let labelW = measureWidth(vm.label, font: barFont) + 12
            let badgeW: CGFloat = hasBadge ? measureWidth(vm.sublabel, font: badgeFont) + 14 : 0
            let badgeGap: CGFloat = hasBadge ? 6 : 0
            let buttonTotal = specs.reduce(0) { $0 + $1.width } + (specs.isEmpty ? 0 : CGFloat(specs.count - 1) * 6)
            let buttonGap: CGFloat = specs.isEmpty ? 0 : 8
            let natural = 10 + 24 + 7 + dotW + labelW + badgeGap + badgeW + buttonGap + buttonTotal + 10
            capsuleW = min(maxWidth, max(148, ceil(natural)))
            let labelAvail = max(10, capsuleW - 10 - 24 - 7 - dotW - badgeGap - badgeW - buttonGap - buttonTotal - 10)
            let labelW2 = min(max(10, labelW), labelAvail)
            petal.frame = NSRect(x: 10, y: 6, width: 24, height: 24); petal.needsDisplay = true
            var cursorX: CGFloat = 41
            if showDot { dotView.frame = NSRect(x: cursorX, y: 14, width: 8, height: 8); cursorX += dotW }
            labelField.frame = NSRect(x: cursorX, y: 9, width: labelW2, height: 18); cursorX += labelW2
            if hasBadge {
                cursorX += badgeGap
                badgeView.frame = NSRect(x: cursorX, y: 9, width: badgeW, height: 18)
                badgeField.alignment = .center; badgeField.frame = NSRect(x: 4, y: 2, width: badgeW - 8, height: 14)
            }
            var bx = capsuleW - 10 - buttonTotal
            for (index, spec) in specs.enumerated() {
                if index < buttons.count { buttons[index].frame = NSRect(x: bx, y: (capsuleH - spec.height) / 2, width: spec.width, height: spec.height) }
                bx += spec.width + 6
            }
            capsuleRadius = capsuleH / 2; takeoverRing = vm.state == "takeover"
        }
        capsuleRect = NSRect(x: 0, y: 0, width: capsuleW, height: capsuleH)
        if let bubble = bubble {
            bubbleView.isHidden = false
            let lineW = measureWidth(bubble.text, font: bubbleFont)
            let bw = min(maxWidth, max(160, lineW + 32))
            let textH = min(54, max(18, measureHeight(bubble.text, font: bubbleFont, width: bw - 32)))
            bubbleSize = NSSize(width: bw, height: max(34, textH + 14))
            bubbleView.field.stringValue = bubble.text
        } else {
            bubbleView.isHidden = true
        }
        let containerW = max(capsuleW, bubbleSize.width)
        let offsetX = (containerW - capsuleW) / 2
        if offsetX != 0 {
            for view in [petal, dotView, labelField, badgeView, kickerField, detailField] as [NSView] { view.frame.origin.x += offsetX }
            for button in buttons { button.frame.origin.x += offsetX }
        }
        capsuleRect.origin.x += offsetX
        let totalH = capsuleH + (bubbleSize.height > 0 ? 6 + bubbleSize.height : 0)
        if bubbleSize.height > 0 {
            bubbleView.frame = NSRect(x: (containerW - bubbleSize.width) / 2, y: capsuleH + 6, width: bubbleSize.width, height: bubbleSize.height)
            bubbleView.field.frame = NSRect(x: 16, y: 7, width: bubbleSize.width - 32, height: bubbleSize.height - 14)
            bubbleView.needsDisplay = true
        }
        self.frame = NSRect(x: 0, y: 0, width: containerW, height: totalH)
        needsDisplay = true
        return CGSize(width: containerW, height: totalH)
    }
}
final class CapsulePanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}
final class CapsuleController {
    let panel: CapsulePanel
    let content: CapsuleContentView
    let maxWidth: CGFloat
    let initialPpid: pid_t
    var theme: CapsuleTheme
    var vm = ViewModel()
    var confirmClicked = false
    var seq: UInt64 = 0
    var stdoutLock = NSLock()
    var ttlTimer: Timer? = nil
    var stateBubbleKeyShown: String? = nil
    var stateBubbleExpiredKey: String? = nil
    var bubbleHideTimer: Timer? = nil
    var toastBubble: BubbleModel? = nil
    var toastTimer: Timer? = nil
    var toastSeq = 0
    var ppidTimer: Timer? = nil
    var signalSources: [DispatchSourceSignal] = []
    init(maxWidth: CGFloat, themeName: String) {
        self.maxWidth = max(240, maxWidth)
        self.initialPpid = getppid()
        self.theme = CapsuleTheme.resolve(themeName)
        self.content = CapsuleContentView(theme: theme) { _ in }
        self.panel = CapsulePanel(
            contentRect: NSRect(x: 0, y: 0, width: 200, height: 36),
            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        self.content.onCommand = { [weak self] cmd in self?.emitCommand(cmd) }
        panel.isFloatingPanel = true; panel.level = NSWindow.Level.floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.isOpaque = false; panel.backgroundColor = .clear; panel.hasShadow = true
        panel.hidesOnDeactivate = false; panel.isReleasedWhenClosed = false
        panel.acceptsMouseMovedEvents = false; panel.isMovable = false; panel.contentView = content
        relayout()
        if !headlessProbe { panel.orderFrontRegardless() }
    }
    func writeLine(_ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        var payload = data
        payload.append(0x0a)
        stdoutLock.lock()
        FileHandle.standardOutput.write(payload)
        stdoutLock.unlock()
    }
    func emitReady() {
        let policy = NSApp.activationPolicy() == .accessory ? "accessory" : "other"
        writeLine(["type": "ready", "protocol": 1, "policy": policy, "noShow": headlessProbe])
    }
    func startTimersAndSignals() {
        ppidTimer = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) { [weak self] _ in
            guard let self = self else { return }
            let parent = getppid()
            if self.initialPpid != 1 && parent == 1 { self.shutdownAndExit() }
            if kill(self.initialPpid, 0) != 0 && errno == ESRCH { self.shutdownAndExit() }
        }
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler { [weak self] in self?.shutdownAndExit() }
            source.resume()
            signalSources.append(source)
        }
        startStdinReader()
    }
    func shutdownAndExit() {
        ttlTimer?.invalidate(); ttlTimer = nil
        bubbleHideTimer?.invalidate(); bubbleHideTimer = nil
        toastTimer?.invalidate(); toastTimer = nil
        ppidTimer?.invalidate(); ppidTimer = nil
        exit(0)
    }
    func activeScreen() -> NSScreen? {
        let mouse = NSEvent.mouseLocation
        if let hit = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) { return hit }
        return NSScreen.main ?? NSScreen.screens.first
    }
    func currentBubble() -> BubbleModel? {
        if let toast = toastBubble { return toast }
        guard let b = vm.bubble else { return nil }
        return b.key == stateBubbleExpiredKey ? nil : b
    }
    func relayout() {
        let scale = panel.backingScaleFactor > 0 ? panel.backingScaleFactor : 2.0
        let size = content.render(vm: vm, bubble: currentBubble(), maxWidth: maxWidth, scale: scale)
        let w = max(1, size.width), h = max(1, size.height)
        var origin = NSPoint(x: -10000, y: -10000)
        if !headlessProbe, let screen = activeScreen() {
            let vf = screen.visibleFrame
            let x = min(max(vf.minX + 8, vf.midX - w / 2), max(vf.minX + 8, vf.maxX - w - 8))
            origin = NSPoint(x: x, y: vf.maxY - h - 10)
        }
        let frame = NSRect(origin: origin, size: NSSize(width: w, height: h))
        if headlessProbe {
            panel.setFrame(frame, display: true)
        } else if panel.frame.size != frame.size {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.14; panel.animator().setFrame(frame, display: true)
            }
        } else {
            panel.setFrameOrigin(origin)
        }
    }
    func updateTtlTimer() {
        if vm.state == "confirm", let exp = vm.expiresAtMs, exp > 0 {
            if ttlTimer == nil {
                ttlTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
                    self?.updateConfirmTtl()
                }
            }
            updateConfirmTtl()
        } else {
            ttlTimer?.invalidate()
            ttlTimer = nil
        }
    }
    func updateConfirmTtl() {
        guard vm.state == "confirm", let exp = vm.expiresAtMs else { return }
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let seconds = max(0, Int(ceil((exp - nowMs) / 1000.0)))
        let text = "Expires \(seconds)s"
        if vm.sublabel != text {
            vm.sublabel = text
            relayout()
        }
    }
    func applyState(_ dict: [String: Any]) {
        let parsed = ViewModel.parse(dict)
        vm = parsed
        if parsed.state != "confirm" {
            confirmClicked = false
        } else if !parsed.busy && parsed.activeButtons.contains("allow") && parsed.activeButtons.contains("deny") {
            confirmClicked = false
        }
        if let b = parsed.bubble {
            if stateBubbleKeyShown != b.key {
                stateBubbleKeyShown = b.key; stateBubbleExpiredKey = nil; bubbleHideTimer?.invalidate()
                bubbleHideTimer = Timer.scheduledTimer(withTimeInterval: max(0.5, b.ttlMs / 1000.0), repeats: false) { [weak self] _ in
                    guard let self = self else { return }
                    self.stateBubbleExpiredKey = self.stateBubbleKeyShown
                    self.bubbleHideTimer = nil; self.relayout()
                }
            }
        } else if stateBubbleKeyShown != nil {
            stateBubbleKeyShown = nil; stateBubbleExpiredKey = nil
            bubbleHideTimer?.invalidate(); bubbleHideTimer = nil
        }
        updateTtlTimer(); relayout()
    }
    func applyToast(_ dict: [String: Any]) {
        guard let raw = stringValue(dict["text"]), !raw.isEmpty else { return }
        toastSeq += 1
        let bubble = BubbleModel(text: String(raw.prefix(140)), tone: stringValue(dict["tone"]) ?? "warn", key: "toast-\(toastSeq)", ttlMs: 6000)
        toastBubble = bubble; toastTimer?.invalidate()
        toastTimer = Timer.scheduledTimer(withTimeInterval: 6.0, repeats: false) { [weak self] _ in
            guard let self = self else { return }
            self.toastBubble = nil; self.toastTimer = nil; self.relayout()
        }
        relayout()
    }
    func emitCommand(_ cmd: String) {
        if cmd == "allow" || cmd == "deny" {
            if confirmClicked || vm.busy || vm.state != "confirm" || !vm.activeButtons.contains(cmd) { return }
            confirmClicked = true
        } else if !vm.activeButtons.contains(cmd) { return }
        seq += 1
        let confirmValue: Any = vm.confirmId ?? NSNull()
        writeLine(["type": "command", "cmd": cmd, "id": NSNumber(value: seq), "confirmId": confirmValue])
        if cmd == "allow" || cmd == "deny" { relayout() }
    }
    func handle(_ message: [String: Any]) {
        guard let type = stringValue(message["type"]) else { return }
        switch type {
        case "state": if let state = dictionaryValue(message["state"]) { applyState(state) }
        case "toast": applyToast(message)
        case "stop": shutdownAndExit()
        case "test_click": if headlessProbe, let button = stringValue(message["button"]) { emitCommand(button) }
        default: break
        }
    }
    func startStdinReader() {
        let thread = Thread { [weak self] in
            var pending = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while true {
                let count = read(STDIN_FILENO, &buffer, buffer.count)
                if count <= 0 {
                    if count < 0 && errno == EINTR { continue }
                    DispatchQueue.main.async { self?.shutdownAndExit() }
                    return
                }
                pending.append(contentsOf: buffer[0..<count])
                while let newline = pending.firstIndex(of: 0x0a) {
                    let lineData = pending.prefix(upTo: newline)
                    pending.removeSubrange(pending.startIndex...newline)
                    if lineData.isEmpty { continue }
                    guard let object = try? JSONSerialization.jsonObject(with: Data(lineData)) as? [String: Any] else { continue }
                    DispatchQueue.main.async { self?.handle(object) }
                }
            }
        }
        thread.start()
    }
}
func parseArg(_ name: String, default fallback: String) -> String {
    let args = CommandLine.arguments
    if let index = args.firstIndex(of: name), index + 1 < args.count { return args[index + 1] }
    return fallback
}
signal(SIGPIPE, SIG_IGN)
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let maxWidthArg = Double(parseArg("--max-width", default: "460")) ?? 460
let themeArg = parseArg("--theme", default: "system")
_ = parseArg("--position", default: "top-center")
let controller = CapsuleController(maxWidth: CGFloat(maxWidthArg), themeName: themeArg)
controller.emitReady()
controller.startTimersAndSignals()
app.run()
