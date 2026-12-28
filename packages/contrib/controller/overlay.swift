// Native macOS presentation overlay for the desktop controller: borderless,
// click-through, non-activating panels that render a Skydive-style HUD from
// controller telemetry over stdin NDJSON: an action card, cursor trails,
// click ripples, drag paths and a keystroke keycap HUD. It never receives a
// token, opens no socket, never activates the app and never becomes key.
import Cocoa
import CoreGraphics
import Foundation

let overlayHeadless =
    ProcessInfo.processInfo.environment["BRAID_OVERLAY_NO_SHOW"] == "1"

func ovColor(_ hex: UInt32, alpha: CGFloat = 1.0) -> NSColor {
    NSColor(
        srgbRed: CGFloat((hex >> 16) & 0xff) / 255.0,
        green: CGFloat((hex >> 8) & 0xff) / 255.0,
        blue: CGFloat(hex & 0xff) / 255.0,
        alpha: alpha)
}

func ovBool(_ any: Any?, _ fallback: Bool) -> Bool {
    guard let n = any as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else {
        return fallback
    }
    return n.boolValue
}

func ovDouble(_ any: Any?) -> Double? {
    guard let n = any as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else {
        return nil
    }
    return n.doubleValue
}

func ovString(_ any: Any?) -> String? { any as? String }
func ovDict(_ any: Any?) -> [String: Any]? { any as? [String: Any] }
func ovArray(_ any: Any?) -> [Any]? { any as? [Any] }

func ovClamp(_ value: CGFloat, _ low: CGFloat, _ high: CGFloat) -> CGFloat {
    min(max(value, low), high)
}

func ovMeasureWidth(_ text: String, font: NSFont, kern: CGFloat = 0) -> CGFloat {
    if text.isEmpty { return 0 }
    let attrs: [NSAttributedString.Key: Any] = [.font: font, .kern: kern]
    return ceil((text as NSString).size(withAttributes: attrs).width)
}

func ovMeasureHeight(_ text: String, font: NSFont, width: CGFloat) -> CGFloat {
    if text.isEmpty { return 0 }
    let rect = (text as NSString).boundingRect(
        with: NSSize(width: max(1, width), height: .greatestFiniteMagnitude),
        options: [.usesLineFragmentOrigin, .usesFontLeading],
        attributes: [.font: font])
    return ceil(rect.height)
}

// MARK: - Geometry

struct ScreenInfo {
    let frame: CGRect
    let visibleFrame: CGRect
    let isPrimary: Bool
}

enum OverlayGeometry {
    static func primaryHeight(_ screens: [ScreenInfo]) -> CGFloat {
        if let primary = screens.first(where: { $0.isPrimary }) {
            return primary.frame.height
        }
        return screens.first?.frame.height ?? 0
    }

    static func cocoaPoint(
        fromTopLeft point: CGPoint, primaryHeight: CGFloat
    ) -> CGPoint {
        CGPoint(x: point.x, y: primaryHeight - point.y)
    }

    static func localFlippedPoint(
        fromTopLeft point: CGPoint, primaryHeight: CGFloat, screenFrame: CGRect
    ) -> CGPoint {
        let cocoa = cocoaPoint(fromTopLeft: point, primaryHeight: primaryHeight)
        return CGPoint(
            x: cocoa.x - screenFrame.minX,
            y: screenFrame.maxY - cocoa.y)
    }

    static func screenIndexContaining(
        topLeft point: CGPoint, primaryHeight: CGFloat, screenFrames: [CGRect]
    ) -> Int? {
        let cocoa = cocoaPoint(fromTopLeft: point, primaryHeight: primaryHeight)
        if let exact = screenFrames.firstIndex(where: { $0.contains(cocoa) }) {
            return exact
        }
        // Out-of-bounds points route to the nearest screen center so a
        // slightly-off AX bbox still lands on a visible display.
        var bestIndex: Int? = nil
        var bestDistance = CGFloat.greatestFiniteMagnitude
        for (index, frame) in screenFrames.enumerated() {
            let dx = max(frame.minX - cocoa.x, 0, cocoa.x - frame.maxX)
            let dy = max(frame.minY - cocoa.y, 0, cocoa.y - frame.maxY)
            let distance = dx * dx + dy * dy
            if distance < bestDistance {
                bestDistance = distance
                bestIndex = index
            }
        }
        return bestIndex
    }

    static func topLeftFrame(
        fromCocoa frame: CGRect, primaryHeight: CGFloat
    ) -> CGRect {
        CGRect(
            x: frame.minX,
            y: primaryHeight - frame.maxY,
            width: frame.width,
            height: frame.height)
    }
}

func runCoordinateSelfTest() -> Int32 {
    var failures = 0
    func check(_ name: String, _ got: CGPoint, _ want: CGPoint) {
        let ok = abs(got.x - want.x) < 0.001 && abs(got.y - want.y) < 0.001
        if ok {
            print("PASS \(name) got=(\(got.x), \(got.y))")
        } else {
            failures += 1
            print("FAIL \(name) got=(\(got.x), \(got.y)) want=(\(want.x), \(want.y))")
        }
    }
    let primary = ScreenInfo(
        frame: CGRect(x: 0, y: 0, width: 1728, height: 1117),
        visibleFrame: CGRect(x: 0, y: 0, width: 1728, height: 1092), isPrimary: true)
    let secondary = ScreenInfo(
        frame: CGRect(x: -1280, y: 0, width: 1280, height: 800),
        visibleFrame: CGRect(x: -1280, y: 0, width: 1280, height: 800),
        isPrimary: false)
    let screens = [primary, secondary]
    let primaryHeight = OverlayGeometry.primaryHeight(screens)
    if abs(primaryHeight - 1117) > 0.001 {
        failures += 1
        print("FAIL primaryHeight got=\(primaryHeight) want=1117")
    } else {
        print("PASS primaryHeight 1117")
    }
    check(
        "primary top-left origin",
        OverlayGeometry.localFlippedPoint(
            fromTopLeft: CGPoint(x: 100, y: 50), primaryHeight: primaryHeight,
            screenFrame: primary.frame),
        CGPoint(x: 100, y: 50))
    check(
        "primary bottom-right",
        OverlayGeometry.localFlippedPoint(
            fromTopLeft: CGPoint(x: 1728, y: 1117),
            primaryHeight: primaryHeight, screenFrame: primary.frame),
        CGPoint(x: 1728, y: 1117))
    check(
        "secondary left of primary",
        OverlayGeometry.localFlippedPoint(
            fromTopLeft: CGPoint(x: -1180, y: 417),
            primaryHeight: primaryHeight, screenFrame: secondary.frame),
        CGPoint(x: 100, y: 100))
    let frames = screens.map { $0.frame }
    let primaryIndex = OverlayGeometry.screenIndexContaining(
        topLeft: CGPoint(x: 100, y: 50), primaryHeight: primaryHeight,
        screenFrames: frames)
    if primaryIndex == 0 {
        print("PASS route primary")
    } else {
        failures += 1
        print("FAIL route primary got=\(String(describing: primaryIndex)) want=0")
    }
    let secondaryIndex = OverlayGeometry.screenIndexContaining(
        topLeft: CGPoint(x: -1180, y: 417), primaryHeight: primaryHeight,
        screenFrames: frames)
    if secondaryIndex == 1 {
        print("PASS route secondary")
    } else {
        failures += 1
        print("FAIL route secondary got=\(String(describing: secondaryIndex)) want=1")
    }
    let tl = OverlayGeometry.topLeftFrame(
        fromCocoa: secondary.frame, primaryHeight: primaryHeight)
    if tl == CGRect(x: -1280, y: 317, width: 1280, height: 800) {
        print("PASS topLeftFrame secondary")
    } else {
        failures += 1
        print("FAIL topLeftFrame secondary got=\(tl)")
    }
    if failures == 0 {
        print("SELF-TEST OK")
        return 0
    }
    print("SELF-TEST FAILED (\(failures))")
    return 1
}

// MARK: - Configuration and palette

struct OverlayConfig {
    var position = "top-center"
    var keyHudPosition = "bottom-center"
    var durationMs: Double = 1800
    var trailDurationMs: Double = 900
    var cursorTrails = true
    var clickRipples = true
    var keystrokeHud = true
    var showGoal = true
    var showModelTag = true
    var privacyMask = true
}

enum OverlayPalette {
    static let text = ovColor(0xffffff, alpha: 0.96)
    static let caption = ovColor(0xffffff, alpha: 0.58)
    static let hairline = ovColor(0xffffff, alpha: 0.14)
    static let accent = ovColor(0x56ccf2)
    static let accentDeep = ovColor(0x2f9bff)
    static let verified = ovColor(0x30d158)
    static let pending = ovColor(0xffb020)
    static let refused = ovColor(0xff453a)
    static let hotkey = ovColor(0xa78bfa)
    static let chipSurface = ovColor(0x11151c, alpha: 0.90)
    static let keycap = ovColor(0xffffff, alpha: 0.14)
    static let keycapPressed = ovColor(0x56ccf2, alpha: 0.34)
    static let keycapEdge = ovColor(0xffffff, alpha: 0.28)
}

// MARK: - Window primitives

final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

func configureOverlayPanel(
    _ panel: OverlayPanel, level: NSWindow.Level, shadow: Bool
) {
    panel.isFloatingPanel = true
    panel.level = level
    panel.collectionBehavior = [
        .canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle,
    ]
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = shadow
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.isMovable = false
    panel.ignoresMouseEvents = true
    panel.acceptsMouseMovedEvents = false
    panel.styleMask = [.borderless, .nonactivatingPanel]
    panel.setAccessibilityElement(false)
}

final class HudBackgroundView: NSView {
    let effect = NSVisualEffectView()
    var cornerRadiusValue: CGFloat = 14

    override var isFlipped: Bool { true }

    init() {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.masksToBounds = true
        layer?.borderWidth = 1
        layer?.borderColor = OverlayPalette.hairline.cgColor
        setAccessibilityElement(false)
        effect.material = .hudWindow
        effect.blendingMode = .behindWindow
        effect.state = .active
        effect.autoresizingMask = [.width, .height]
        effect.setAccessibilityElement(false)
        addSubview(effect)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func layout() {
        super.layout()
        effect.frame = bounds
        layer?.cornerRadius = cornerRadiusValue
    }

    func setCornerRadius(_ radius: CGFloat) {
        cornerRadiusValue = radius
        layer?.cornerRadius = radius
        needsLayout = true
    }
}

// MARK: - Effects layer (trails, ripples, chips, drags)

final class TrailEffect {
    let from: CGPoint
    let to: CGPoint
    let start: TimeInterval
    let travelDuration: TimeInterval
    let fadeDuration: TimeInterval
    let color: NSColor
    let curve: CGFloat

    init(
        from: CGPoint, to: CGPoint, start: TimeInterval,
        trailDuration: TimeInterval, fadeDuration: TimeInterval,
        color: NSColor, seed: CGFloat
    ) {
        self.from = from
        self.to = to
        self.start = start
        self.travelDuration = max(0.18, trailDuration)
        self.fadeDuration = fadeDuration
        self.color = color
        let dx = to.x - from.x
        let dy = to.y - from.y
        let length = max(1, hypot(dx, dy))
        let sign: CGFloat = seed.truncatingRemainder(dividingBy: 2) < 1 ? 1 : -1
        self.curve = min(42, length * 0.12) * sign
    }

    var endTime: TimeInterval { start + travelDuration + fadeDuration }
}

final class RippleEffect {
    let point: CGPoint
    let start: TimeInterval
    let duration: TimeInterval
    let color: NSColor
    let chip: String
    let chipDuration: TimeInterval

    init(
        point: CGPoint, start: TimeInterval, duration: TimeInterval,
        color: NSColor, chip: String, chipDuration: TimeInterval
    ) {
        self.point = point
        self.start = start
        self.duration = duration
        self.color = color
        self.chip = chip
        self.chipDuration = chipDuration
    }

    var endTime: TimeInterval { start + chipDuration }
}

final class DragEffect {
    let from: CGPoint
    let to: CGPoint
    let start: TimeInterval
    let duration: TimeInterval
    let color: NSColor

    init(
        from: CGPoint, to: CGPoint, start: TimeInterval, duration: TimeInterval,
        color: NSColor
    ) {
        self.from = from
        self.to = to
        self.start = start
        self.duration = duration
        self.color = color
    }

    var endTime: TimeInterval { start + duration + 0.45 }
}

final class EffectsView: NSView {
    var trails: [TrailEffect] = []
    var ripples: [RippleEffect] = []
    var drags: [DragEffect] = []
    var seed: CGFloat = 0

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { false }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    var hasActiveEffects: Bool {
        !trails.isEmpty || !ripples.isEmpty || !drags.isEmpty
    }

    func prune(now: TimeInterval) {
        trails.removeAll { now >= $0.endTime }
        ripples.removeAll { now >= $0.endTime }
        drags.removeAll { now >= $0.endTime }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        let now = Date().timeIntervalSince1970
        ctx.saveGState()
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)
        for drag in drags { drawDrag(ctx, drag, now) }
        for trail in trails { drawTrail(ctx, trail, now) }
        for ripple in ripples { drawRipple(ctx, ripple, now) }
        ctx.restoreGState()
    }

    private func quadraticPoint(
        _ from: CGPoint, _ control: CGPoint, _ to: CGPoint, _ t: CGFloat
    ) -> CGPoint {
        let mt = 1 - t
        return CGPoint(
            x: mt * mt * from.x + 2 * mt * t * control.x + t * t * to.x,
            y: mt * mt * from.y + 2 * mt * t * control.y + t * t * to.y)
    }

    private func drawTrail(_ ctx: CGContext, _ trail: TrailEffect, _ now: TimeInterval) {
        let elapsed = now - trail.start
        if elapsed < 0 { return }
        let dx = trail.to.x - trail.from.x
        let dy = trail.to.y - trail.from.y
        let length = max(1, hypot(dx, dy))
        let normal = CGPoint(x: -dy / length, y: dx / length)
        let control = CGPoint(
            x: (trail.from.x + trail.to.x) / 2 + normal.x * trail.curve,
            y: (trail.from.y + trail.to.y) / 2 + normal.y * trail.curve)
        let travel = ovClamp(CGFloat(elapsed / trail.travelDuration), 0, 1)
        let eased = 1 - pow(1 - travel, 3)
        let fadeProgress = ovClamp(
            CGFloat((elapsed - trail.travelDuration) / trail.fadeDuration), 0, 1)
        let alpha = (1 - fadeProgress) * 0.92
        if alpha <= 0.01 { return }
        let points = 34
        var head: CGPoint? = nil
        let path = CGMutablePath()
        for step in 0...points {
            let t = CGFloat(step) / CGFloat(points) * eased
            let point = quadraticPoint(trail.from, control, trail.to, t)
            if step == 0 {
                path.move(to: point)
            } else {
                path.addLine(to: point)
            }
            if step == Int(round(CGFloat(points) * eased)) {
                head = point
            }
        }
        head = quadraticPoint(trail.from, control, trail.to, eased)
        ctx.setStrokeColor(trail.color.withAlphaComponent(alpha * 0.28).cgColor)
        ctx.setLineWidth(10)
        ctx.addPath(path)
        ctx.strokePath()
        ctx.setStrokeColor(trail.color.withAlphaComponent(alpha).cgColor)
        ctx.setLineWidth(2.6)
        ctx.addPath(path)
        ctx.strokePath()
        if let head = head, fadeProgress < 0.6 {
            let headAlpha = alpha * (1 - ovClamp(fadeProgress / 0.6, 0, 1))
            let radius: CGFloat = 5
            ctx.setFillColor(trail.color.withAlphaComponent(headAlpha).cgColor)
            ctx.fillEllipse(
                in: CGRect(
                    x: head.x - radius, y: head.y - radius, width: radius * 2,
                    height: radius * 2))
            ctx.setFillColor(ovColor(0xffffff, alpha: headAlpha * 0.9).cgColor)
            ctx.fillEllipse(
                in: CGRect(
                    x: head.x - 2, y: head.y - 2, width: 4, height: 4))
        }
    }

    private func drawRipple(_ ctx: CGContext, _ ripple: RippleEffect, _ now: TimeInterval) {
        let elapsed = now - ripple.start
        if elapsed < 0 { return }
        let rippleDuration: TimeInterval = 0.62
        let progress = ovClamp(CGFloat(elapsed / rippleDuration), 0, 1)
        let eased = 1 - pow(1 - progress, 3)
        let ringAlpha = (1 - progress) * 0.95
        let radius = 8 + eased * 40
        if ringAlpha > 0.01 {
            ctx.setStrokeColor(ripple.color.withAlphaComponent(ringAlpha).cgColor)
            ctx.setLineWidth(2.5)
            ctx.strokeEllipse(
                in: CGRect(
                    x: ripple.point.x - radius, y: ripple.point.y - radius,
                    width: radius * 2, height: radius * 2))
        }
        let innerAlpha = (1 - ovClamp(CGFloat(elapsed / 0.9), 0, 1)) * 0.95
        if innerAlpha > 0.01 {
            let dotRadius: CGFloat = 4.2
            ctx.setFillColor(ripple.color.withAlphaComponent(innerAlpha).cgColor)
            ctx.fillEllipse(
                in: CGRect(
                    x: ripple.point.x - dotRadius, y: ripple.point.y - dotRadius,
                    width: dotRadius * 2, height: dotRadius * 2))
            ctx.setFillColor(
                ovColor(0xffffff, alpha: innerAlpha * 0.92).cgColor)
            ctx.fillEllipse(
                in: CGRect(
                    x: ripple.point.x - 1.8, y: ripple.point.y - 1.8,
                    width: 3.6, height: 3.6))
        }
        if !ripple.chip.isEmpty {
            let chipAlpha = ovChipAlpha(elapsed: elapsed, duration: ripple.chipDuration)
            if chipAlpha > 0.01 {
                drawChip(
                    ctx, text: ripple.chip,
                    center: CGPoint(x: ripple.point.x, y: ripple.point.y - 30),
                    alpha: chipAlpha, textColor: OverlayPalette.text)
            }
        }
    }

    private func drawDrag(_ ctx: CGContext, _ drag: DragEffect, _ now: TimeInterval) {
        let elapsed = now - drag.start
        if elapsed < 0 { return }
        let progress = ovClamp(CGFloat(elapsed / drag.duration), 0, 1)
        let fade = 1 - ovClamp(
            CGFloat((elapsed - drag.duration) / 0.45), 0, 1)
        let current = CGPoint(
            x: drag.from.x + (drag.to.x - drag.from.x) * progress,
            y: drag.from.y + (drag.to.y - drag.from.y) * progress)
        let path = CGMutablePath()
        path.move(to: drag.from)
        path.addLine(to: current)
        ctx.setStrokeColor(drag.color.withAlphaComponent(0.30 * fade).cgColor)
        ctx.setLineWidth(9)
        ctx.addPath(path)
        ctx.strokePath()
        ctx.setStrokeColor(drag.color.withAlphaComponent(0.95 * fade).cgColor)
        ctx.setLineWidth(2.8)
        ctx.addPath(path)
        ctx.strokePath()
        ctx.setFillColor(drag.color.withAlphaComponent(0.95 * fade).cgColor)
        ctx.fillEllipse(
            in: CGRect(x: drag.from.x - 5, y: drag.from.y - 5, width: 10, height: 10))
        let ringRadius: CGFloat = progress >= 1 ? 16 + (1 - fade) * 12 : 14
        ctx.setStrokeColor(drag.color.withAlphaComponent(0.95 * fade).cgColor)
        ctx.setLineWidth(2.2)
        ctx.strokeEllipse(
            in: CGRect(
                x: drag.to.x - ringRadius, y: drag.to.y - ringRadius,
                width: ringRadius * 2, height: ringRadius * 2))
        ctx.setFillColor(
            ovColor(0xffffff, alpha: 0.9 * fade).cgColor)
        ctx.fillEllipse(
            in: CGRect(
                x: drag.to.x - 3, y: drag.to.y - 3, width: 6, height: 6))
    }

    private func ovChipAlpha(elapsed: TimeInterval, duration: TimeInterval) -> CGFloat {
        let fadeIn: TimeInterval = 0.12
        let fadeOut: TimeInterval = 0.28
        if elapsed < 0 { return 0 }
        if elapsed < fadeIn { return CGFloat(elapsed / fadeIn) }
        if elapsed > duration - fadeOut {
            let out = (elapsed - (duration - fadeOut)) / fadeOut
            return ovClamp(CGFloat(1 - out), 0, 1)
        }
        return 1
    }

    private func drawChip(
        _ ctx: CGContext, text: String, center: CGPoint, alpha: CGFloat,
        textColor: NSColor
    ) {
        let font = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
        let label = String(text.prefix(24))
        let textWidth = ovMeasureWidth(label, font: font)
        let chipWidth = textWidth + 20
        let chipHeight: CGFloat = 24
        let rect = CGRect(
            x: center.x - chipWidth / 2, y: center.y - chipHeight / 2,
            width: chipWidth, height: chipHeight)
        let path = CGPath(
            roundedRect: rect, cornerWidth: 9, cornerHeight: 9, transform: nil)
        ctx.setFillColor(OverlayPalette.chipSurface.withAlphaComponent(alpha).cgColor)
        ctx.addPath(path)
        ctx.fillPath()
        ctx.setStrokeColor(OverlayPalette.hairline.withAlphaComponent(alpha).cgColor)
        ctx.setLineWidth(1)
        ctx.addPath(path)
        ctx.strokePath()
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: textColor.withAlphaComponent(alpha),
        ]
        let size = (label as NSString).size(withAttributes: attrs)
        (label as NSString).draw(
            at: CGPoint(
                x: center.x - size.width / 2, y: center.y - size.height / 2),
            withAttributes: attrs)
    }
}

// MARK: - Action card

final class ActionCardContent: NSVisualEffectView {
    let captionField = NSTextField(labelWithString: "")
    let badgeField = NSTextField(labelWithString: "")
    let badgeView = NSView()
    let sentenceField = NSTextField(wrappingLabelWithString: "")
    let statusDot = NSView()
    var errorField: NSTextField? = nil

    override var isFlipped: Bool { true }

    init() {
        super.init(frame: .zero)
        material = .hudWindow
        blendingMode = .behindWindow
        state = .active
        wantsLayer = true
        if let layer = layer {
            layer.cornerRadius = 16
            layer.masksToBounds = true
            layer.borderWidth = 1
            layer.borderColor = OverlayPalette.hairline.cgColor
        }
        setAccessibilityElement(false)

        captionField.font = NSFont.monospacedSystemFont(ofSize: 10.5, weight: .semibold)
        captionField.textColor = OverlayPalette.caption
        captionField.isEditable = false
        captionField.isSelectable = false
        captionField.drawsBackground = false
        captionField.lineBreakMode = .byTruncatingTail
        captionField.setAccessibilityElement(false)

        badgeField.font = NSFont.monospacedSystemFont(ofSize: 10, weight: .semibold)
        badgeField.textColor = OverlayPalette.accent
        badgeField.isEditable = false
        badgeField.isSelectable = false
        badgeField.drawsBackground = false
        badgeField.alignment = .center
        badgeField.setAccessibilityElement(false)
        badgeView.wantsLayer = true
        badgeView.layer?.cornerRadius = 7
        badgeView.layer?.backgroundColor = ovColor(0x56ccf2, alpha: 0.16).cgColor
        badgeView.layer?.borderWidth = 1
        badgeView.layer?.borderColor = ovColor(0x56ccf2, alpha: 0.30).cgColor
        badgeView.addSubview(badgeField)
        badgeView.setAccessibilityElement(false)

        statusDot.wantsLayer = true
        statusDot.layer?.cornerRadius = 4
        statusDot.layer?.masksToBounds = true
        statusDot.setAccessibilityElement(false)

        sentenceField.font = NSFont.systemFont(ofSize: 15, weight: .medium)
        sentenceField.textColor = OverlayPalette.text
        sentenceField.isEditable = false
        sentenceField.isSelectable = false
        sentenceField.drawsBackground = false
        sentenceField.lineBreakMode = .byWordWrapping
        sentenceField.maximumNumberOfLines = 2
        sentenceField.setAccessibilityElement(false)

        addSubview(captionField)
        addSubview(badgeView)
        addSubview(statusDot)
        addSubview(sentenceField)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func apply(
        caption: String, badge: String, sentence: String, status: String,
        maxWidth: CGFloat, showGoal: Bool, showModelTag: Bool
    ) -> CGSize {
        let padH: CGFloat = 16
        let padV: CGFloat = 12
        let innerMax = max(160, min(maxWidth, 560) - padH * 2)
        let captionText = caption.isEmpty ? "" : caption.uppercased()
        let badgeText = badge
        captionField.stringValue = captionText
        badgeField.stringValue = badgeText
        badgeField.sizeToFit()
        let badgeWidth = badgeText.isEmpty ? 0 : ovMeasureWidth(badgeText, font: badgeField.font!) + 16
        let badgeHeight: CGFloat = 20
        let captionWidth = ovMeasureWidth(
            captionText, font: captionField.font!, kern: 0.8)
        let hasRow1 = !captionText.isEmpty || !badgeText.isEmpty
        let row1Width = captionWidth + (badgeText.isEmpty ? 0 : badgeWidth + 8)
        let sentenceText = sentence
        sentenceField.stringValue = sentenceText
        let dotSpace: CGFloat = 18
        let sentenceWidth = max(80, innerMax - dotSpace)
        let sentenceHeight = max(
            19, ovMeasureHeight(sentenceText, font: sentenceField.font!, width: sentenceWidth))
        let contentWidth = max(
            hasRow1 ? row1Width : 0, dotSpace + min(sentenceWidth, ovMeasureWidth(sentenceText, font: sentenceField.font!)))
        let cardWidth = min(maxWidth, max(220, contentWidth + padH * 2))
        let row1Height: CGFloat = hasRow1 ? badgeHeight : 0
        let gap: CGFloat = hasRow1 ? 7 : 0
        let cardHeight = padV * 2 + row1Height + gap + sentenceHeight

        captionField.frame = NSRect(
            x: padH, y: padV, width: max(0, min(captionWidth, cardWidth - padH * 2 - badgeWidth - 12)),
            height: 16)
        badgeView.isHidden = badgeText.isEmpty
        badgeField.frame = NSRect(
            x: 0, y: 0, width: badgeWidth, height: badgeHeight)
        badgeView.frame = NSRect(
            x: cardWidth - padH - badgeWidth, y: padV - 2, width: badgeWidth,
            height: badgeHeight)
        badgeField.frame = NSRect(x: 0, y: 3, width: badgeWidth, height: 14)
        let dotColor: NSColor
        switch status {
        case "verified": dotColor = OverlayPalette.verified
        case "refused", "failed": dotColor = OverlayPalette.refused
        case "active": dotColor = OverlayPalette.accent
        default: dotColor = OverlayPalette.pending
        }
        statusDot.layer?.backgroundColor = dotColor.cgColor
        statusDot.frame = NSRect(
            x: padH, y: padV + row1Height + gap + 6, width: 8, height: 8)
        sentenceField.frame = NSRect(
            x: padH + dotSpace, y: padV + row1Height + gap,
            width: cardWidth - padH * 2 - dotSpace, height: sentenceHeight)
        frame = NSRect(x: 0, y: 0, width: cardWidth, height: cardHeight)
        needsDisplay = true
        return CGSize(width: cardWidth, height: cardHeight)
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        // Subtle inner top highlight hairline for the frosted glass edge.
        ctx.setStrokeColor(ovColor(0xffffff, alpha: 0.08).cgColor)
        ctx.setLineWidth(1)
        ctx.move(to: CGPoint(x: 14, y: 1))
        ctx.addLine(to: CGPoint(x: bounds.width - 14, y: 1))
        ctx.strokePath()
    }
}

// MARK: - Keystroke HUD

final class KeyHudContent: NSView {
    var keycaps: [String] = []
    var textPreview: String = ""
    var pressedAt: TimeInterval = 0
    var isTextMode: Bool { !textPreview.isEmpty }
    var paddingH: CGFloat = 10
    var paddingV: CGFloat = 8

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { false }

    override init(frame: NSRect) {
        super.init(frame: frame)
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    let keyHeight: CGFloat = 42
    let keyGap: CGFloat = 6

    func keycapWidth(_ label: String) -> CGFloat {
        let font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        let wide = ovMeasureWidth(label, font: font)
        return max(42, wide + 22)
    }

    func applyKeys(_ keys: [String], now: TimeInterval) -> CGSize {
        keycaps = keys
        textPreview = ""
        pressedAt = now
        paddingH = 8
        paddingV = 6
        let width = paddingH * 2
            + keys.reduce(CGFloat(0)) { $0 + keycapWidth($1) }
            + CGFloat(max(0, keys.count - 1)) * keyGap
        let height = keyHeight + paddingV * 2
        frame = NSRect(x: 0, y: 0, width: width, height: height)
        needsDisplay = true
        return CGSize(width: width, height: height)
    }

    func applyText(_ text: String, now: TimeInterval) -> CGSize {
        keycaps = []
        textPreview = text
        pressedAt = now
        paddingH = 14
        paddingV = 10
        let labelFont = NSFont.monospacedSystemFont(ofSize: 9.5, weight: .semibold)
        let textFont = NSFont.systemFont(ofSize: 14.5, weight: .medium)
        let tagWidth = ovMeasureWidth("TYPE", font: labelFont, kern: 0.8)
        let textWidth = ovMeasureWidth(text, font: textFont)
        let width = paddingH * 2 + tagWidth + 10 + textWidth
        let height: CGFloat = 40
        frame = NSRect(x: 0, y: 0, width: width, height: height)
        needsDisplay = true
        return CGSize(width: width, height: height)
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        let now = Date().timeIntervalSince1970
        if isTextMode {
            let labelFont = NSFont.monospacedSystemFont(ofSize: 9.5, weight: .semibold)
            let textFont = NSFont.systemFont(ofSize: 14.5, weight: .medium)
            let tag = "TYPE"
            let tagAttrs: [NSAttributedString.Key: Any] = [
                .font: labelFont, .foregroundColor: OverlayPalette.caption,
                .kern: 0.8,
            ]
            let tagSize = (tag as NSString).size(withAttributes: tagAttrs)
            (tag as NSString).draw(
                at: CGPoint(
                    x: paddingH, y: (bounds.height - tagSize.height) / 2),
                withAttributes: tagAttrs)
            let textAttrs: [NSAttributedString.Key: Any] = [
                .font: textFont, .foregroundColor: OverlayPalette.text,
            ]
            let textSize = (textPreview as NSString).size(withAttributes: textAttrs)
            (textPreview as NSString).draw(
                at: CGPoint(
                    x: paddingH + tagSize.width + 10,
                    y: (bounds.height - textSize.height) / 2),
                withAttributes: textAttrs)
            return
        }
        var x = paddingH
        let elapsed = now - pressedAt
        let glow = ovClamp(CGFloat(1 - elapsed / 0.30), 0, 1)
        for label in keycaps {
            let w = keycapWidth(label)
            let rect = CGRect(
                x: x, y: paddingV, width: w, height: keyHeight)
            let path = CGPath(
                roundedRect: rect, cornerWidth: 10, cornerHeight: 10,
                transform: nil)
            let base = OverlayPalette.keycap
            let fill = glow > 0.01
                ? NSColor(
                    srgbRed: 0.18 + 0.16 * glow, green: 0.24 + 0.20 * glow,
                    blue: 0.30 + 0.22 * glow, alpha: 0.22 + 0.22 * glow)
                : base
            ctx.setFillColor(fill.cgColor)
            ctx.addPath(path)
            ctx.fillPath()
            ctx.setStrokeColor(
                (glow > 0.05
                    ? OverlayPalette.accent.withAlphaComponent(0.55 + 0.4 * glow)
                    : OverlayPalette.keycapEdge).cgColor)
            ctx.setLineWidth(glow > 0.05 ? 1.6 : 1)
            ctx.addPath(path)
            ctx.strokePath()
            let font = NSFont.systemFont(ofSize: 15, weight: .semibold)
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font, .foregroundColor: OverlayPalette.text,
            ]
            let size = (label as NSString).size(withAttributes: attrs)
            (label as NSString).draw(
                at: CGPoint(
                    x: rect.midX - size.width / 2,
                    y: rect.midY - size.height / 2),
                withAttributes: attrs)
            x += w + keyGap
        }
    }
}

// MARK: - Controller

struct OverlayScreen {
    let screen: NSScreen
    let effectsPanel: OverlayPanel
    let effectsView: EffectsView
}

final class OverlayController {
    let config: OverlayConfig
    let screens: [OverlayScreen]
    let primaryHeight: CGFloat
    let actionPanel: OverlayPanel
    let actionContent: ActionCardContent
    let keyHudPanel: OverlayPanel
    let keyHudBackground: HudBackgroundView
    let keyHudContent: KeyHudContent

    var goal = ""
    var currentCardId = ""
    var currentCardStatus = "executed"
    var currentCardFields: (caption: String, badge: String, sentence: String) = ("", "", "")
    var cardHideTimer: Timer? = nil
    var hudHideTimer: Timer? = nil
    var animTimer: Timer? = nil
    var lastCursorTopLeft: CGPoint? = nil
    var lastCardFrame: CGRect? = nil
    var cardVisible = false
    var hudVisible = false
    var seedCounter: CGFloat = 0
    var stdoutLock = NSLock()

    init(config: OverlayConfig) {
        self.config = config
        let cocoaScreens = NSScreen.screens
        let primary = cocoaScreens.first
        self.primaryHeight = primary?.frame.height ?? 0
        var built: [OverlayScreen] = []
        let effectsLevel = NSWindow.Level(
            rawValue: NSWindow.Level.statusBar.rawValue)
        for screen in cocoaScreens {
            let panel = OverlayPanel(
                contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered, defer: false)
            configureOverlayPanel(panel, level: effectsLevel, shadow: false)
            let view = EffectsView(frame: NSRect(origin: .zero, size: screen.frame.size))
            view.autoresizingMask = [.width, .height]
            panel.contentView = view
            panel.setFrame(screen.frame, display: true)
            panel.orderOut(nil)
            built.append(OverlayScreen(screen: screen, effectsPanel: panel, effectsView: view))
        }
        self.screens = built

        let cardLevel = NSWindow.Level(
            rawValue: NSWindow.Level.statusBar.rawValue + 2)
        self.actionPanel = OverlayPanel(
            contentRect: NSRect(x: 0, y: 0, width: 320, height: 72),
            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
            defer: false)
        configureOverlayPanel(actionPanel, level: cardLevel, shadow: true)
        self.actionContent = ActionCardContent()
        actionPanel.contentView = actionContent
        actionPanel.alphaValue = 0
        actionPanel.orderOut(nil)

        let hudLevel = NSWindow.Level(
            rawValue: NSWindow.Level.statusBar.rawValue + 4)
        self.keyHudPanel = OverlayPanel(
            contentRect: NSRect(x: 0, y: 0, width: 120, height: 54),
            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
            defer: false)
        configureOverlayPanel(keyHudPanel, level: hudLevel, shadow: true)
        self.keyHudBackground = HudBackgroundView()
        keyHudBackground.autoresizingMask = [.width, .height]
        self.keyHudContent = KeyHudContent(frame: .zero)
        keyHudBackground.addSubview(keyHudContent, positioned: .above, relativeTo: keyHudBackground.effect)
        keyHudPanel.contentView = keyHudBackground
        keyHudPanel.alphaValue = 0
        keyHudPanel.orderOut(nil)
    }

    // MARK: geometry helpers

    private var screenInfos: [ScreenInfo] {
        screens.enumerated().map { index, item in
            ScreenInfo(
                frame: item.screen.frame, visibleFrame: item.screen.visibleFrame,
                isPrimary: index == 0)
        }
    }

    private func activeScreen() -> NSScreen? {
        let mouse = NSEvent.mouseLocation
        if let hit = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) {
            return hit
        }
        return NSScreen.screens.first
    }

    private func cursorTopLeft() -> CGPoint? {
        let mouse = NSEvent.mouseLocation
        return CGPoint(x: mouse.x, y: primaryHeight - mouse.y)
    }

    private func screenRoute(forTopLeft point: CGPoint) -> (Int, CGPoint)? {
        guard !screens.isEmpty else { return nil }
        let frames = screens.map { $0.effectsPanel.frame }
        guard let index = OverlayGeometry.screenIndexContaining(
            topLeft: point, primaryHeight: primaryHeight, screenFrames: frames)
        else { return nil }
        let local = OverlayGeometry.localFlippedPoint(
            fromTopLeft: point, primaryHeight: primaryHeight,
            screenFrame: frames[index])
        return (index, local)
    }

    private func anchorOrigin(
        size: CGSize, position: String, screen: NSScreen, margin: CGFloat,
        topMargin: CGFloat
    ) -> CGPoint {
        let vf = screen.visibleFrame
        let w = size.width
        let h = size.height
        var x = vf.midX - w / 2
        var y = vf.maxY - h - topMargin
        switch position {
        case "top-right":
            x = vf.maxX - w - margin
            y = vf.maxY - h - topMargin
        case "top-left":
            x = vf.minX + margin
            y = vf.maxY - h - topMargin
        case "bottom-center":
            x = vf.midX - w / 2
            y = vf.minY + margin
        case "bottom-right":
            x = vf.maxX - w - margin
            y = vf.minY + margin
        case "bottom-left":
            x = vf.minX + margin
            y = vf.minY + margin
        default:
            x = vf.midX - w / 2
            y = vf.maxY - h - topMargin
        }
        x = min(max(vf.minX + 8, x), max(vf.minX + 8, vf.maxX - w - 8))
        y = min(max(vf.minY + 8, y), max(vf.minY + 8, vf.maxY - h - 8))
        return CGPoint(x: x, y: y)
    }

    // MARK: animation timer

    private func ensureAnimTimer() {
        if animTimer != nil { return }
        let timer = Timer(
            timeInterval: 1.0 / 60.0, target: self,
            selector: #selector(animTick), userInfo: nil, repeats: true)
        RunLoop.main.add(timer, forMode: .common)
        animTimer = timer
    }

    @objc private func animTick() {
        let now = Date().timeIntervalSince1970
        var anyActive = false
        for item in screens {
            if item.effectsView.hasActiveEffects {
                item.effectsView.prune(now: now)
                item.effectsView.needsDisplay = true
                if item.effectsView.hasActiveEffects {
                    anyActive = true
                } else {
                    item.effectsView.needsDisplay = true
                    item.effectsPanel.orderOut(nil)
                }
            }
        }
        if !anyActive {
            animTimer?.invalidate()
            animTimer = nil
        }
    }

    // MARK: action card

    func applyActive(_ message: [String: Any]) {
        goal = ovString(message["goal"]) ?? ""
        let caption = goal
        let badge = ovString(message["badge"]) ?? ""
        let sentence = "Controller active"
        currentCardId = ""
        currentCardStatus = "active"
        showCard(caption: caption, badge: badge, sentence: sentence, status: "active", id: "")
    }

    func applyAction(_ message: [String: Any]) {
        let id = ovString(message["id"]) ?? ""
        let caption = ovString(message["caption"]) ?? ""
        let badge = ovString(message["badge"]) ?? ""
        let sentence = ovString(message["sentence"]) ?? ""
        let status = ovString(message["status"]) ?? "executed"
        currentCardId = id
        currentCardStatus = status
        showCard(caption: caption, badge: badge, sentence: sentence, status: status, id: id)
        let now = Date().timeIntervalSince1970
        let durationMs = ovDouble(message["durationMs"]) ?? config.durationMs
        let trailMs = ovDouble(message["trailDurationMs"]) ?? config.trailDurationMs

        if let pointDict = ovDict(message["point"]),
            let px = ovDouble(pointDict["x"]), let py = ovDouble(pointDict["y"]) {
            let target = CGPoint(x: px, y: py)
            let fromTopLeft = lastCursorTopLeft ?? cursorTopLeft() ?? target
            lastCursorTopLeft = target
            let color: NSColor
            switch status {
            case "refused", "failed": color = OverlayPalette.refused
            default: color = OverlayPalette.accent
            }
            if let route = screenRoute(forTopLeft: target) {
                let item = screens[route.0]
                seedCounter += 1
                if ovBool(message["trail"], config.cursorTrails) {
                    if let fromRoute = screenRoute(forTopLeft: fromTopLeft) {
                        let localFrom = fromRoute.0 == route.0
                            ? fromRoute.1 : route.1
                        item.effectsView.trails.append(
                            TrailEffect(
                                from: localFrom, to: route.1, start: now,
                                trailDuration: trailMs / 1000.0,
                                fadeDuration: 0.55, color: color, seed: seedCounter))
                    }
                }
                if ovBool(message["ripple"], config.clickRipples) {
                    let chip = ovString(message["chip"]) ?? ""
                    item.effectsView.ripples.append(
                        RippleEffect(
                            point: route.1, start: now,
                            duration: max(0.4, durationMs / 1000.0), color: color,
                            chip: chip, chipDuration: max(0.9, durationMs / 1000.0)))
                }
                if item.effectsView.hasActiveEffects && !overlayHeadless {
                    item.effectsPanel.orderFrontRegardless()
                }
                ensureAnimTimer()
            }
        }
        if let drag = ovDict(message["drag"]),
            let fromDict = ovDict(drag["from"]), let toDict = ovDict(drag["to"]),
            let fx = ovDouble(fromDict["x"]), let fy = ovDouble(fromDict["y"]),
            let tx = ovDouble(toDict["x"]), let ty = ovDouble(toDict["y"]) {
            if let route = screenRoute(forTopLeft: CGPoint(x: tx, y: ty)),
                let fromRoute = screenRoute(forTopLeft: CGPoint(x: fx, y: fy)),
                fromRoute.0 == route.0 {
                let item = screens[route.0]
                item.effectsView.drags.append(
                    DragEffect(
                        from: fromRoute.1, to: route.1, start: now, duration: 0.55,
                        color: OverlayPalette.accent))
                if !overlayHeadless {
                    item.effectsPanel.orderFrontRegardless()
                }
                ensureAnimTimer()
            }
        }
        if ovBool(message["keyHud"], config.keystrokeHud) {
            let keys = (ovArray(message["keycaps"]) ?? []).compactMap { ovString($0) }
                .filter { !$0.isEmpty }
            let text = ovString(message["text"]) ?? ""
            if !keys.isEmpty {
                showKeyHudKeys(keys, durationMs: durationMs, now: now)
            } else if !text.isEmpty {
                showKeyHudText(text, durationMs: durationMs, now: now)
            }
        }
    }

    func applyVerify(_ message: [String: Any]) {
        let id = ovString(message["id"]) ?? ""
        let verified = ovBool(message["verified"], false)
        if !id.isEmpty && id != currentCardId { return }
        if currentCardFields.sentence.isEmpty { return }
        let status = verified ? "verified" : "pending"
        currentCardStatus = status
        guard let screen = activeScreen() else { return }
        let size = actionContent.apply(
            caption: currentCardFields.caption, badge: currentCardFields.badge,
            sentence: currentCardFields.sentence, status: status,
            maxWidth: 560, showGoal: config.showGoal,
            showModelTag: config.showModelTag)
        let origin = anchorOrigin(
            size: size, position: config.position, screen: screen, margin: 16,
            topMargin: 14)
        actionPanel.setFrame(
            NSRect(origin: origin, size: size), display: true)
        // Brief pulse to draw the eye to the status change.
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.16
            actionPanel.animator().alphaValue = 0.86
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.17) { [weak self] in
            guard let self = self else { return }
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.18
                self.actionPanel.animator().alphaValue = 1
            }
        }
    }

    private func showCard(
        caption: String, badge: String, sentence: String, status: String, id: String
    ) {
        guard let screen = activeScreen() else { return }
        currentCardFields = (caption, badge, sentence)
        currentCardStatus = status
        let size = actionContent.apply(
            caption: caption, badge: badge, sentence: sentence, status: status,
            maxWidth: 560, showGoal: config.showGoal,
            showModelTag: config.showModelTag)
        let finalOrigin = anchorOrigin(
            size: size, position: config.position, screen: screen, margin: 16,
            topMargin: 14)
        let topAnchored = config.position.hasPrefix("top")
        let wasVisible = cardVisible
        cardHideTimer?.invalidate()
        cardHideTimer = nil
        if overlayHeadless {
            actionPanel.setFrame(NSRect(origin: finalOrigin, size: size), display: true)
        } else if wasVisible {
            actionPanel.setFrame(NSRect(origin: finalOrigin, size: size), display: true)
            actionPanel.orderFrontRegardless()
        } else {
            let startOrigin = CGPoint(
                x: finalOrigin.x,
                y: finalOrigin.y + (topAnchored ? 10 : -10))
            actionPanel.setFrame(NSRect(origin: startOrigin, size: size), display: true)
            actionPanel.alphaValue = 0
            actionPanel.orderFrontRegardless()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.24
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                actionPanel.animator().alphaValue = 1
                actionPanel.animator().setFrameOrigin(finalOrigin)
            }
        }
        cardVisible = true
        lastCardFrame = NSRect(origin: finalOrigin, size: size)
        let duration = max(0.4, config.durationMs / 1000.0)
        cardHideTimer = Timer.scheduledTimer(
            withTimeInterval: duration, repeats: false
        ) { [weak self] _ in
            self?.fadeOutCard()
        }
    }

    private func fadeOutCard() {
        cardHideTimer?.invalidate()
        cardHideTimer = nil
        guard cardVisible else { return }
        cardVisible = false
        if overlayHeadless {
            actionPanel.orderOut(nil)
            return
        }
        NSAnimationContext.runAnimationGroup(
            { ctx in
                ctx.duration = 0.26
                ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
                actionPanel.animator().alphaValue = 0
            },
            completionHandler: { [weak self] in
                guard let self = self, !self.cardVisible else { return }
                self.actionPanel.orderOut(nil)
            })
    }

    // MARK: keystroke HUD

    private func positionKeyHud(size: CGSize, screen: NSScreen) {
        let margin: CGFloat = 26
        let origin = anchorOrigin(
            size: size, position: config.keyHudPosition, screen: screen,
            margin: margin, topMargin: 20)
        keyHudPanel.setFrame(NSRect(origin: origin, size: size), display: true)
        keyHudBackground.frame = NSRect(origin: .zero, size: size)
        keyHudContent.frame = NSRect(origin: .zero, size: size)
        keyHudBackground.setCornerRadius(min(16, size.height / 2))
        keyHudBackground.needsLayout = true
    }

    private func presentKeyHud(durationMs: Double, now: TimeInterval) {
        guard let screen = activeScreen() else { return }
        let size = keyHudContent.frame.size
        positionKeyHud(size: size, screen: screen)
        hudHideTimer?.invalidate()
        hudHideTimer = nil
        if overlayHeadless {
            hudVisible = true
        } else if !hudVisible {
            keyHudPanel.alphaValue = 0
            keyHudPanel.orderFrontRegardless()
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                keyHudPanel.animator().alphaValue = 1
            }
            hudVisible = true
        } else {
            keyHudPanel.orderFrontRegardless()
        }
        let hold = max(0.6, durationMs / 1000.0)
        hudHideTimer = Timer.scheduledTimer(
            withTimeInterval: hold, repeats: false
        ) { [weak self] _ in
            self?.fadeOutKeyHud()
        }
    }

    private func showKeyHudKeys(_ keys: [String], durationMs: Double, now: TimeInterval) {
        _ = keyHudContent.applyKeys(keys, now: now)
        presentKeyHud(durationMs: durationMs, now: now)
    }

    private func showKeyHudText(_ text: String, durationMs: Double, now: TimeInterval) {
        _ = keyHudContent.applyText(text, now: now)
        presentKeyHud(durationMs: durationMs, now: now)
    }

    private func fadeOutKeyHud() {
        hudHideTimer?.invalidate()
        hudHideTimer = nil
        guard hudVisible else { return }
        hudVisible = false
        if overlayHeadless {
            keyHudPanel.orderOut(nil)
            return
        }
        NSAnimationContext.runAnimationGroup(
            { ctx in
                ctx.duration = 0.24
                ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
                keyHudPanel.animator().alphaValue = 0
            },
            completionHandler: { [weak self] in
                guard let self = self, !self.hudVisible else { return }
                self.keyHudPanel.orderOut(nil)
            })
    }

    func applyIdle() {
        fadeOutCard()
        fadeOutKeyHud()
        lastCursorTopLeft = nil
    }

    func handle(_ message: [String: Any]) {
        guard let type = ovString(message["type"]) else { return }
        switch type {
        case "active": applyActive(message)
        case "action": applyAction(message)
        case "verify": applyVerify(message)
        case "idle": applyIdle()
        case "quit": exit(0)
        default: break
        }
    }
}

// MARK: - Entry point

func parseArg(_ name: String, default fallback: String) -> String {
    let args = CommandLine.arguments
    if let index = args.firstIndex(of: name), index + 1 < args.count {
        return args[index + 1]
    }
    return fallback
}

func parseBoolArg(_ name: String, default fallback: Bool) -> Bool {
    let raw = parseArg(name, default: fallback ? "1" : "0")
    return raw == "1" || raw.lowercased() == "true"
}

if CommandLine.arguments.contains("--self-test-coords") {
    exit(runCoordinateSelfTest())
}

final class OverlayApp {
    let controller: OverlayController
    let initialPpid: pid_t = getppid()
    var ppidTimer: Timer? = nil
    var signalSources: [DispatchSourceSignal] = []

    init(controller: OverlayController) {
        self.controller = controller
    }

    func writeLine(_ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object)
        else { return }
        var payload = data
        payload.append(0x0a)
        controller.stdoutLock.lock()
        FileHandle.standardOutput.write(payload)
        controller.stdoutLock.unlock()
    }

    func emitReady() {
        let screens = NSScreen.screens
        let primaryHeight = screens.first?.frame.height ?? 0
        let infos = screens.enumerated().map { index, screen in
            ScreenInfo(
                frame: screen.frame, visibleFrame: screen.visibleFrame,
                isPrimary: index == 0)
        }
        let topLeftScreens = infos.map { info -> [String: Any] in
            let frame = OverlayGeometry.topLeftFrame(
                fromCocoa: info.frame, primaryHeight: primaryHeight)
            return [
                "x": frame.origin.x, "y": frame.origin.y,
                "w": frame.width, "h": frame.height,
            ]
        }
        writeLine([
            "type": "ready", "protocol": 1, "headless": overlayHeadless,
            "screens": topLeftScreens, "primaryHeight": primaryHeight,
        ])
    }

    func shutdownAndExit() {
        ppidTimer?.invalidate()
        ppidTimer = nil
        exit(0)
    }

    func startTimersAndSignals() {
        ppidTimer = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) {
            [weak self] _ in
            guard let self = self else { return }
            let parent = getppid()
            if self.initialPpid != 1 && parent == 1 {
                self.shutdownAndExit()
            }
            if kill(self.initialPpid, 0) != 0 && errno == ESRCH {
                self.shutdownAndExit()
            }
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
                    guard
                        let object = try? JSONSerialization.jsonObject(
                            with: Data(lineData)) as? [String: Any]
                    else { continue }
                    DispatchQueue.main.async { self?.controller.handle(object) }
                }
            }
        }
        thread.start()
    }
}

signal(SIGPIPE, SIG_IGN)
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
var config = OverlayConfig()
config.position = parseArg("--position", default: "top-center")
config.keyHudPosition = parseArg("--key-hud-position", default: "bottom-center")
config.durationMs = Double(parseArg("--duration-ms", default: "1800")) ?? 1800
config.trailDurationMs = Double(parseArg("--trail-duration-ms", default: "900")) ?? 900
config.cursorTrails = parseBoolArg("--cursor-trails", default: true)
config.clickRipples = parseBoolArg("--click-ripples", default: true)
config.keystrokeHud = parseBoolArg("--keystroke-hud", default: true)
config.showGoal = parseBoolArg("--show-goal", default: true)
config.showModelTag = parseBoolArg("--show-model-tag", default: true)
config.privacyMask = parseBoolArg("--privacy-mask", default: true)
let controller = OverlayController(config: config)
let overlayApp = OverlayApp(controller: controller)
overlayApp.emitReady()
overlayApp.startTimersAndSignals()
app.run()
