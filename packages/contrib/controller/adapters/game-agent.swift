// Persistent game agent for the desktop controller: one long-lived process
// speaking newline-delimited JSON on stdin/stdout. It keeps the latest target
// window frame cached in memory (optional background stream), encodes luma /
// JPEG / RGBA frames without spawning processes, and posts CGEvent keyboard and
// mouse input including held keys, drags and relative mouse deltas for DOSBox.
//
// Protocol: one JSON request per stdin line {id, op, ...} -> one JSON response
// line {id, ok, ...} on stdout. Nothing else is written to stdout; diagnostics
// go to stderr. Malformed JSON lines answer {ok:false, error:"invalid_json"}.
//
// Safety invariant: every key held by key_down is tracked in a set and released
// on stop_stream, panic_release, stdin EOF and after an input-silence watchdog
// (default 3000 ms) so a crashed or stalled planner never leaves a key stuck.
import Foundation
import AppKit
import CoreGraphics
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

func emit(_ object: [String: Any]) {
    let data =
        (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]))
        ?? Data("{\"ok\":false,\"error\":\"encode_failed\"}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

func elapsedMs(_ startedNs: UInt64) -> Double {
    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startedNs) / 1_000_000.0
    return (elapsed * 100).rounded() / 100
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

func intValue(_ value: Any?) -> Int? {
    guard let n = number(value), n.isFinite, n.rounded() == n else { return nil }
    return Int(n)
}

func boolValue(_ value: Any?) -> Bool? {
    if let value = value as? Bool { return value }
    if let value = value as? NSNumber {
        if CFGetTypeID(value) == CFBooleanGetTypeID() { return value.boolValue }
    }
    return nil
}

func round2(_ value: CGFloat) -> Double {
    Double((value * 100).rounded() / 100)
}

func round2(_ value: Double) -> Double {
    (value * 100).rounded() / 100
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
    "shift": 56, "ctrl": 59, "control": 59, "alt": 58, "opt": 58, "option": 58,
    "cmd": 55, "command": 55, "meta": 55,
]

let modifierKeyCodes: [String: (code: CGKeyCode, flag: CGEventFlags)] = [
    "cmd": (55, .maskCommand),
    "command": (55, .maskCommand),
    "meta": (55, .maskCommand),
    "shift": (56, .maskShift),
    "alt": (58, .maskAlternate),
    "opt": (58, .maskAlternate),
    "option": (58, .maskAlternate),
    "ctrl": (59, .maskControl),
    "control": (59, .maskControl),
]

struct TargetSpec {
    var windowId: UInt32? = nil
    var pid: Int32? = nil
    var appName: String? = nil
    var titleSubstr: String? = nil
}

struct TargetInfo {
    var windowId: UInt32
    var pid: Int32
    var appName: String
    var bundleId: String
    var title: String
    var bounds: CGRect
    var scale: CGFloat
    var window: SCWindow
}

final class AgentState: @unchecked Sendable {
    let lock = NSLock()
    let inputLock = NSLock()
    var targetSpec: TargetSpec? = nil
    var target: TargetInfo? = nil
    var contentFilter: SCContentFilter? = nil
    var latestImage: CGImage? = nil
    var latestRgba: [UInt8]? = nil
    var latestRgbaW: Int = 0
    var latestRgbaH: Int = 0
    var latestBounds: CGRect = .zero
    var latestAtMs: UInt64 = 0
    var frameSerial: UInt64 = 0
    var frameCacheKey: String = ""
    var frameCachePayload: [String: Any]? = nil
    var streamTimer: DispatchSourceTimer? = nil
    var streaming = false
    var intervalMs = 100
    var heldKeys: Set<CGKeyCode> = []
    var lastInputMs: UInt64 = 0
    var watchdogMs = 3000
    var watchdogTimer: DispatchSourceTimer? = nil
}

let state = AgentState()
let requestQueue = DispatchQueue(label: "game-agent.requests")
let captureQueue = DispatchQueue(label: "game-agent.capture")
let timerQueue = DispatchQueue(label: "game-agent.timer")

func nowMs() -> UInt64 {
    DispatchTime.now().uptimeNanoseconds / 1_000_000
}

func postEvent(_ event: CGEvent?) -> Bool {
    guard let event = event else { return false }
    event.post(tap: .cghidEventTap)
    return true
}

func releaseAllHeldKeys() -> Int {
    state.inputLock.lock()
    defer { state.inputLock.unlock() }
    let keys = state.heldKeys
    state.heldKeys.removeAll()
    for code in keys {
        if let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) {
            up.setIntegerValueField(.keyboardEventAutorepeat, value: 0)
            up.post(tap: .cghidEventTap)
        }
    }
    return keys.count
}

func noteInput() {
    state.inputLock.lock()
    state.lastInputMs = nowMs()
    state.inputLock.unlock()
}

var screenPermissionChecked = false
var screenPermissionGranted = false

func screenRecordingGranted() -> Bool {
    if !screenPermissionChecked {
        screenPermissionGranted = CGPreflightScreenCaptureAccess()
        screenPermissionChecked = true
    }
    return screenPermissionGranted
}

func hasPermissions() -> String? {
    if !screenRecordingGranted() { return "screen_recording_not_granted" }
    if !AXIsProcessTrusted() || !CGPreflightPostEventAccess() {
        return "accessibility_not_granted"
    }
    return nil
}

func hasInputPermissions() -> String? {
    if !AXIsProcessTrusted() || !CGPreflightPostEventAccess() {
        return "accessibility_not_granted"
    }
    return nil
}

func startWatchdogIfNeeded() {
    state.lock.lock()
    let existing = state.watchdogTimer
    state.lock.unlock()
    if existing != nil { return }
    let timer = DispatchSource.makeTimerSource(queue: timerQueue)
    timer.schedule(deadline: .now() + .milliseconds(200), repeating: .milliseconds(200))
    timer.setEventHandler {
        state.inputLock.lock()
        let held = !state.heldKeys.isEmpty
        let threshold = state.watchdogMs
        let last = state.lastInputMs
        if held && threshold > 0 && nowMs() > last + UInt64(threshold) {
            let keys = state.heldKeys
            state.heldKeys.removeAll()
            state.inputLock.unlock()
            for code in keys {
                if let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) {
                    up.setIntegerValueField(.keyboardEventAutorepeat, value: 0)
                    up.post(tap: .cghidEventTap)
                }
            }
        } else {
            state.inputLock.unlock()
        }
    }
    timer.resume()
    state.lock.lock()
    state.watchdogTimer = timer
    state.lock.unlock()
}

func findWindow(_ spec: TargetSpec) -> (SCWindow?, SCShareableContent?, String?) {
    let semaphore = DispatchSemaphore(value: 0)
    var result: (SCWindow?, SCShareableContent?, String?) = (nil, nil, "target_window_not_found")
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(
                true, onScreenWindowsOnly: true)
            var chosen: SCWindow? = nil
            if let windowId = spec.windowId {
                chosen = content.windows.first(where: { $0.windowID == windowId })
            } else {
                var candidates = content.windows.filter { window in
                    guard window.isOnScreen, window.windowLayer == 0,
                        window.frame.width >= 64, window.frame.height >= 64
                    else { return false }
                    if let pid = spec.pid {
                        return window.owningApplication?.processID == pid
                    }
                    if let rawName = spec.appName?.lowercased(), !rawName.isEmpty {
                        let name = (window.owningApplication?.applicationName ?? "").lowercased()
                        let bundle = (window.owningApplication?.bundleIdentifier ?? "").lowercased()
                        return name == rawName || bundle == rawName
                            || name.contains(rawName) || bundle.contains(rawName)
                    }
                    return true
                }
                if let titleSubstr = spec.titleSubstr?.lowercased(), !titleSubstr.isEmpty {
                    let filtered = candidates.filter {
                        ($0.title ?? "").lowercased().contains(titleSubstr)
                    }
                    if !filtered.isEmpty { candidates = filtered }
                }
                chosen = candidates.max(by: {
                    ($0.frame.width * $0.frame.height) < ($1.frame.width * $1.frame.height)
                })
            }
            if let chosen = chosen {
                result = (chosen, content, nil)
            } else {
                result = (nil, content, "target_window_not_found")
            }
        } catch {
            result = (nil, nil, "capture_unavailable: \(error.localizedDescription)")
        }
        semaphore.signal()
    }
    semaphore.wait()
    return result
}

func makeInfo(_ window: SCWindow, _ content: SCShareableContent?) -> TargetInfo? {
    let filter = SCContentFilter(desktopIndependentWindow: window)
    let owns = window.owningApplication
    let info = TargetInfo(
        windowId: window.windowID,
        pid: owns?.processID ?? 0,
        appName: owns?.applicationName ?? "",
        bundleId: owns?.bundleIdentifier ?? "",
        title: window.title ?? "",
        bounds: window.frame,
        scale: filter.pointPixelScale > 0 ? CGFloat(filter.pointPixelScale) : 1,
        window: window)
    return info
}

struct CaptureResult {
    var image: CGImage? = nil
    var error: String? = nil
    var filter: SCContentFilter? = nil
    var info: TargetInfo? = nil
}

func captureCurrentTarget(refresh: Bool = false) -> CaptureResult {
    var info: TargetInfo?
    var filter: SCContentFilter?
    state.lock.lock()
    let spec = state.targetSpec
    let cachedInfo = state.target
    let cachedFilter = state.contentFilter
    state.lock.unlock()
    guard let spec = spec else { return CaptureResult(error: "no_target") }
    if !refresh, let cInfo = cachedInfo, let cFilter = cachedFilter {
        info = cInfo
        filter = cFilter
    } else {
        let found = findWindow(spec)
        guard let window = found.0, let built = makeInfo(window, found.1) else {
            return CaptureResult(error: found.2 ?? "target_window_not_found")
        }
        info = built
        filter = SCContentFilter(desktopIndependentWindow: window)
        state.lock.lock()
        state.target = built
        state.contentFilter = filter
        state.lock.unlock()
    }
    guard let targetInfo = info, let contentFilter = filter else {
        return CaptureResult(error: "target_window_not_found")
    }
    let configuration = SCStreamConfiguration()
    let scale = targetInfo.scale > 0 ? targetInfo.scale : 1
    // Capture at native window pixel size capped at 1280 longest edge: frame
    // requests default to <=960 JPEG / <=640 luma, so a 1280 pixel buffer is
    // crisp enough while keeping per-capture cost low on Retina windows.
    var width = max(1, Int((targetInfo.bounds.width * scale).rounded()))
    var height = max(1, Int((targetInfo.bounds.height * scale).rounded()))
    let longest = max(width, height)
    if longest > 1280 {
        let factor = 1280.0 / Double(longest)
        width = max(1, Int((Double(width) * factor).rounded()))
        height = max(1, Int((Double(height) * factor).rounded()))
    }
    configuration.width = width
    configuration.height = height
    configuration.showsCursor = false
    configuration.capturesAudio = false
    configuration.queueDepth = 1

    let semaphore = DispatchSemaphore(value: 0)
    var image: CGImage? = nil
    var failure: String? = nil
    Task {
        do {
            image = try await SCScreenshotManager.captureImage(
                contentFilter: contentFilter, configuration: configuration)
        } catch {
            failure = error.localizedDescription
        }
        semaphore.signal()
    }
    semaphore.wait()
    if let image = image {
        return CaptureResult(
            image: image, error: nil, filter: contentFilter, info: targetInfo)
    }
    if !refresh {
        // Cached window handle can go stale after a resize; refresh once.
        return captureCurrentTarget(refresh: true)
    }
    return CaptureResult(error: "capture_failed: \(failure ?? "unknown")")
}

func rgbaPixels(_ image: CGImage) -> [UInt8]? {
    let w = image.width
    let h = image.height
    if w <= 0 || h <= 0 { return nil }
    var pixels = [UInt8](repeating: 0, count: w * h * 4)
    let ok: Bool = pixels.withUnsafeMutableBytes { raw in
        guard
            let ctx = CGContext(
                data: raw.baseAddress,
                width: w,
                height: h,
                bitsPerComponent: 8,
                bytesPerRow: w * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return false }
        ctx.interpolationQuality = .none
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        return true
    }
    return ok ? pixels : nil
}

func captureOnce(updateCache: Bool = true) {
    let result = captureCurrentTarget(refresh: false)
    guard let image = result.image, let info = result.info else { return }
    if updateCache {
        let raw = rgbaPixels(image)
        state.lock.lock()
        state.latestImage = image
        if let raw = raw {
            state.latestRgba = raw
            state.latestRgbaW = image.width
            state.latestRgbaH = image.height
        }
        state.latestBounds = info.bounds
        state.latestAtMs = nowMs()
        state.frameSerial &+= 1
        state.lock.unlock()
    }
}

struct EncodedFrame {
    var image: CGImage
    var bounds: CGRect
}

func renderScaled(_ source: CGImage, maxEdge: Int, format: String) -> (CGImage?, [UInt8]?, Int, Int)? {
    let sw = source.width
    let sh = source.height
    if sw <= 0 || sh <= 0 { return nil }
    let longest = max(sw, sh)
    var scale = 1.0
    if maxEdge > 0 && longest > maxEdge {
        scale = Double(maxEdge) / Double(longest)
    }
    let w = max(1, Int((Double(sw) * scale).rounded()))
    let h = max(1, Int((Double(sh) * scale).rounded()))
    var pixels = [UInt8](repeating: 0, count: w * h * 4)
    let ok: Bool = pixels.withUnsafeMutableBytes { raw in
        guard
            let ctx = CGContext(
                data: raw.baseAddress,
                width: w,
                height: h,
                bitsPerComponent: 8,
                bytesPerRow: w * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return false }
        ctx.interpolationQuality = scale < 1.0 ? .medium : .none
        ctx.draw(source, in: CGRect(x: 0, y: 0, width: w, height: h))
        return true
    }
    guard ok else { return nil }
    if format == "luma" {
        var luma = [UInt8](repeating: 0, count: w * h)
        for i in 0..<(w * h) {
            let r = Int(pixels[i * 4])
            let g = Int(pixels[i * 4 + 1])
            let b = Int(pixels[i * 4 + 2])
            luma[i] = UInt8((r * 299 + g * 587 + b * 114) / 1000)
        }
        return (nil, luma, w, h)
    }
    if format == "rgba" {
        return (nil, pixels, w, h)
    }
    guard
        let ctx = CGContext(
            data: nil,
            width: w,
            height: h,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
    else { return nil }
    ctx.interpolationQuality = .medium
    ctx.draw(source, in: CGRect(x: 0, y: 0, width: w, height: h))
    guard let out = ctx.makeImage() else { return nil }
    return (out, nil, w, h)
}

func encodeJpeg(_ image: CGImage, quality: Double) -> Data? {
    let data = NSMutableData()
    guard
        let destination = CGImageDestinationCreateWithData(
            data as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil)
    else { return nil }
    let props: [CFString: Any] = [
        kCGImageDestinationLossyCompressionQuality: quality
    ]
    CGImageDestinationAddImage(destination, image, props as CFDictionary)
    guard CGImageDestinationFinalize(destination) else { return nil }
    return data as Data
}

func cropSource(_ image: CGImage, bounds: CGRect, roi: [Double]?) -> (CGImage, CGRect)? {
    guard bounds.width > 0, bounds.height > 0 else { return nil }
    let pixelScaleX = CGFloat(image.width) / bounds.width
    let pixelScaleY = CGFloat(image.height) / bounds.height
    var screenRect = bounds
    if let roi = roi, roi.count == 4 {
        let requested = CGRect(
            x: roi[0], y: roi[1], width: max(1, roi[2]), height: max(1, roi[3]))
        let clipped = requested.intersection(bounds)
        if clipped.isNull || clipped.width < 1 || clipped.height < 1 {
            return nil
        }
        screenRect = clipped
    }
    let localX = (screenRect.origin.x - bounds.origin.x) * pixelScaleX
    let localY = (screenRect.origin.y - bounds.origin.y) * pixelScaleY
    let localW = screenRect.width * pixelScaleX
    let localH = screenRect.height * pixelScaleY
    let cropRect = CGRect(
        x: localX.rounded(), y: localY.rounded(),
        width: max(1, localW.rounded()), height: max(1, localH.rounded())
    ).intersection(CGRect(x: 0, y: 0, width: image.width, height: image.height))
    guard !cropRect.isNull, cropRect.width >= 1, cropRect.height >= 1 else {
        return nil
    }
    guard let cropped = image.cropping(to: cropRect) else { return nil }
    // Map the actual integer cropped pixel rect back to screen points so the
    // returned bounds match the image exactly.
    let actual = CGRect(
        x: bounds.origin.x + cropRect.origin.x / pixelScaleX,
        y: bounds.origin.y + cropRect.origin.y / pixelScaleY,
        width: cropRect.width / pixelScaleX,
        height: cropRect.height / pixelScaleY)
    return (cropped, actual)
}

func targetPayload(_ info: TargetInfo) -> [String: Any] {
    return [
        "windowId": Int(info.windowId),
        "pid": Int(info.pid),
        "appName": info.appName,
        "bundleId": info.bundleId,
        "title": info.title,
        "scale": round2(info.scale),
        "bounds": [
            "x": round2(info.bounds.origin.x),
            "y": round2(info.bounds.origin.y),
            "width": round2(info.bounds.size.width),
            "height": round2(info.bounds.size.height),
        ],
    ]
}

func opTarget(_ request: [String: Any]) -> [String: Any] {
    if let error = hasPermissions() { return ["ok": false, "error": error] }
    var spec = TargetSpec()
    if let raw = request["windowId"], !(raw is NSNull) {
        guard let value = intValue(raw), value > 0 else {
            return ["ok": false, "error": "invalid_window_id"]
        }
        spec.windowId = UInt32(value)
    }
    if let raw = request["pid"], !(raw is NSNull) {
        guard let value = intValue(raw), value > 1 else {
            return ["ok": false, "error": "invalid_pid"]
        }
        spec.pid = Int32(value)
    }
    if let raw = request["appName"], !(raw is NSNull) {
        guard let value = raw as? String, !value.trimmingCharacters(in: .whitespaces).isEmpty
        else { return ["ok": false, "error": "invalid_app_name"] }
        spec.appName = value.trimmingCharacters(in: .whitespaces)
    }
    if let raw = request["titleSubstr"], !(raw is NSNull) {
        guard let value = raw as? String else {
            return ["ok": false, "error": "invalid_title"]
        }
        spec.titleSubstr = value
    }
    if spec.windowId == nil && spec.pid == nil && spec.appName == nil {
        return ["ok": false, "error": "target_selector_required"]
    }
    let found = findWindow(spec)
    guard let window = found.0, let info = makeInfo(window, found.1) else {
        return ["ok": false, "error": found.2 ?? "target_window_not_found"]
    }
    let filter = SCContentFilter(desktopIndependentWindow: window)
    state.lock.lock()
    state.targetSpec = spec
    state.target = info
    state.contentFilter = filter
    state.latestImage = nil
    state.latestAtMs = 0
    state.frameCacheKey = ""
    state.frameCachePayload = nil
    state.lock.unlock()
    captureOnce()
    var payload = targetPayload(info)
    payload["ok"] = true
    return payload
}

func opStartStream(_ request: [String: Any]) -> [String: Any] {
    if let error = hasPermissions() { return ["ok": false, "error": error] }
    state.lock.lock()
    let hasTarget = state.targetSpec != nil
    state.lock.unlock()
    if !hasTarget { return ["ok": false, "error": "no_target"] }
    var interval = state.intervalMs
    if let raw = request["intervalMs"], !(raw is NSNull) {
        guard let value = intValue(raw) else {
            return ["ok": false, "error": "invalid_interval_ms"]
        }
        interval = min(5000, max(50, value))
    }
    if let raw = request["keyWatchdogMs"], !(raw is NSNull) {
        guard let value = intValue(raw), value >= 0 else {
            return ["ok": false, "error": "invalid_watchdog_ms"]
        }
        state.inputLock.lock()
        state.watchdogMs = value
        state.inputLock.unlock()
    }
    state.lock.lock()
    state.intervalMs = interval
    if let existing = state.streamTimer {
        state.streamTimer = nil
        existing.cancel()
    }
    let timer = DispatchSource.makeTimerSource(queue: timerQueue)
    timer.schedule(deadline: .now(), repeating: .milliseconds(interval), leeway: .milliseconds(5))
    timer.setEventHandler {
        captureQueue.async { captureOnce() }
    }
    timer.resume()
    state.streamTimer = timer
    state.streaming = true
    state.lock.unlock()
    startWatchdogIfNeeded()
    return ["ok": true, "streaming": true, "intervalMs": interval]
}

func opStopStream() -> [String: Any] {
    state.lock.lock()
    if let existing = state.streamTimer {
        state.streamTimer = nil
        existing.cancel()
    }
    state.streaming = false
    state.lock.unlock()
    let released = releaseAllHeldKeys()
    return ["ok": true, "streaming": false, "released": released]
}

struct RawFrameResult {
    var payload: [String: Any]? = nil
    var error: String? = nil
}

func produceRawFrame(
    raw: [UInt8], srcW: Int, srcH: Int, bounds: CGRect, roi: [Double]?,
    format: String, maxEdge: Int, quality: Double = 0.7
) -> RawFrameResult {
    guard bounds.width > 0, bounds.height > 0, srcW > 0, srcH > 0 else {
        return RawFrameResult(error: "invalid_bounds")
    }
    let pixelScaleX = CGFloat(srcW) / bounds.width
    let pixelScaleY = CGFloat(srcH) / bounds.height
    var screenRect = bounds
    if let roi = roi, roi.count == 4 {
        let requested = CGRect(
            x: roi[0], y: roi[1], width: max(1, roi[2]), height: max(1, roi[3]))
        let clipped = requested.intersection(bounds)
        if clipped.isNull || clipped.width < 1 || clipped.height < 1 {
            return RawFrameResult(error: "invalid_roi")
        }
        screenRect = clipped
    }
    let x0 = max(0, min(srcW - 1, Int(((screenRect.origin.x - bounds.origin.x) * pixelScaleX).rounded())))
    let y0 = max(0, min(srcH - 1, Int(((screenRect.origin.y - bounds.origin.y) * pixelScaleY).rounded())))
    let x1 = max(x0 + 1, min(srcW, Int(((screenRect.origin.x - bounds.origin.x + screenRect.width) * pixelScaleX).rounded())))
    let y1 = max(y0 + 1, min(srcH, Int(((screenRect.origin.y - bounds.origin.y + screenRect.height) * pixelScaleY).rounded())))
    let cw = x1 - x0
    let ch = y1 - y0
    let longest = max(cw, ch)
    var scale = 1.0
    if maxEdge > 0 && longest > maxEdge {
        scale = Double(maxEdge) / Double(longest)
    }
    let outW = max(1, Int((Double(cw) * scale).rounded()))
    let outH = max(1, Int((Double(ch) * scale).rounded()))
    var out = [UInt8](repeating: 0, count: outW * outH * 4)
    let useBilinear = false
    for dy in 0..<outH {
        let syf = (Double(dy) + 0.5) * Double(ch) / Double(outH) - 0.5
        for dx in 0..<outW {
            let sxf = (Double(dx) + 0.5) * Double(cw) / Double(outW) - 0.5
            let di = (dy * outW + dx) * 4
            if useBilinear && cw > 2 && ch > 2 {
                let fx = max(0, min(Double(cw - 1), sxf))
                let fy = max(0, min(Double(ch - 1), syf))
                let ix = Int(fx)
                let iy = Int(fy)
                let ix1 = min(cw - 1, ix + 1)
                let iy1 = min(ch - 1, iy + 1)
                let tx = fx - Double(ix)
                let ty = fy - Double(iy)
                let p00 = ((y0 + iy) * srcW + (x0 + ix)) * 4
                let p10 = ((y0 + iy) * srcW + (x0 + ix1)) * 4
                let p01 = ((y0 + iy1) * srcW + (x0 + ix)) * 4
                let p11 = ((y0 + iy1) * srcW + (x0 + ix1)) * 4
                let w00 = (1 - tx) * (1 - ty)
                let w10 = tx * (1 - ty)
                let w01 = (1 - tx) * ty
                let w11 = tx * ty
                for c in 0..<3 {
                    let value = Double(raw[p00 + c]) * w00 + Double(raw[p10 + c]) * w10
                        + Double(raw[p01 + c]) * w01 + Double(raw[p11 + c]) * w11
                    out[di + c] = UInt8(max(0, min(255, value.rounded())))
                }
                out[di + 3] = 255
            } else {
                let sx = min(cw - 1, max(0, Int(sxf.rounded())))
                let sy = min(ch - 1, max(0, Int(syf.rounded())))
                let si = ((y0 + sy) * srcW + (x0 + sx)) * 4
                out[di] = raw[si]
                out[di + 1] = raw[si + 1]
                out[di + 2] = raw[si + 2]
                out[di + 3] = 255
            }
        }
    }
    let regionBounds = CGRect(
        x: bounds.origin.x + CGFloat(x0) / pixelScaleX,
        y: bounds.origin.y + CGFloat(y0) / pixelScaleY,
        width: CGFloat(cw) / pixelScaleX,
        height: CGFloat(ch) / pixelScaleY)
    var payload: [String: Any] = [
        "ok": true,
        "format": format,
        "width": outW,
        "height": outH,
        "pixelWidth": outW,
        "pixelHeight": outH,
        "bounds": [
            "x": round2(regionBounds.origin.x),
            "y": round2(regionBounds.origin.y),
            "width": round2(regionBounds.size.width),
            "height": round2(regionBounds.size.height),
        ],
        "scaleX": round2(Double(outW) / Double(max(0.001, regionBounds.size.width))),
        "scaleY": round2(Double(outH) / Double(max(0.001, regionBounds.size.height))),
    ]
    if format == "luma" {
        var luma = [UInt8](repeating: 0, count: outW * outH)
        for i in 0..<(outW * outH) {
            let r = Int(out[i * 4])
            let g = Int(out[i * 4 + 1])
            let b = Int(out[i * 4 + 2])
            luma[i] = UInt8((r * 299 + g * 587 + b * 114) / 1000)
        }
        payload["lumaBase64"] = Data(luma).base64EncodedString()
        return RawFrameResult(payload: payload)
    }
    if format == "rgba" {
        payload["rgbaBase64"] = Data(out).base64EncodedString()
        return RawFrameResult(payload: payload)
    }
    let data = Data(out)
    guard
        let provider = CGDataProvider(data: data as CFData),
        let outImage = CGImage(
            width: outW, height: outH, bitsPerComponent: 8, bitsPerPixel: 32,
            bytesPerRow: outW * 4, space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent),
        let jpeg = encodeJpeg(outImage, quality: quality)
    else { return RawFrameResult(error: "encode_failed") }
    payload["jpegBase64"] = jpeg.base64EncodedString()
    payload["bytes"] = jpeg.count
    return RawFrameResult(payload: payload)
}

func opFrame(_ request: [String: Any]) -> [String: Any] {
    let format = (request["format"] as? String)?.lowercased() ?? "jpeg"
    if format != "jpeg" && format != "luma" && format != "rgba" {
        return ["ok": false, "error": "invalid_format"]
    }
    var maxEdge: Int
    if let raw = request["maxEdge"], !(raw is NSNull) {
        guard let value = intValue(raw), value >= 16, value <= 8192 else {
            return ["ok": false, "error": "invalid_max_edge"]
        }
        maxEdge = value
    } else {
        maxEdge = format == "jpeg" ? 960 : 640
    }
    var roi: [Double]? = nil
    if let raw = request["roi"], !(raw is NSNull) {
        guard let list = raw as? [Any], list.count == 4 else {
            return ["ok": false, "error": "invalid_roi"]
        }
        var values: [Double] = []
        for item in list {
            guard let n = number(item), n.isFinite else {
                return ["ok": false, "error": "invalid_roi"]
            }
            values.append(n)
        }
        roi = values
    }
    state.lock.lock()
    let streaming = state.streaming
    var image = state.latestImage
    var rawPixels = state.latestRgba
    let rawW = state.latestRgbaW
    let rawH = state.latestRgbaH
    var bounds = state.latestBounds
    var capturedAt = state.latestAtMs
    let info = state.target
    let hasSpec = state.targetSpec != nil
    state.lock.unlock()
    if info == nil || (!hasSpec) {
        return ["ok": false, "error": "no_target"]
    }
    if image == nil || (!streaming && capturedAt == 0) {
        let result = captureCurrentTarget(refresh: false)
        guard let fresh = result.image, let freshInfo = result.info else {
            return ["ok": false, "error": result.error ?? "capture_failed"]
        }
        let freshRaw = rgbaPixels(fresh)
        image = fresh
        bounds = freshInfo.bounds
        capturedAt = nowMs()
        if let raw = freshRaw {
            rawPixels = raw
        }
        state.lock.lock()
        state.latestImage = fresh
        if let raw = freshRaw {
            state.latestRgba = raw
            state.latestRgbaW = fresh.width
            state.latestRgbaH = fresh.height
        }
        state.latestBounds = freshInfo.bounds
        state.latestAtMs = capturedAt
        state.frameSerial &+= 1
        state.lock.unlock()
    } else if !streaming {
        // A single non-streaming frame should be fresh, not an old cached one.
        let result = captureCurrentTarget(refresh: false)
        if let fresh = result.image, let freshInfo = result.info {
            let freshRaw = rgbaPixels(fresh)
            image = fresh
            bounds = freshInfo.bounds
            capturedAt = nowMs()
            if let raw = freshRaw {
                rawPixels = raw
            }
            state.lock.lock()
            state.latestImage = fresh
            if let raw = freshRaw {
                state.latestRgba = raw
                state.latestRgbaW = fresh.width
                state.latestRgbaH = fresh.height
            }
            state.latestBounds = freshInfo.bounds
            state.latestAtMs = capturedAt
            state.frameSerial &+= 1
            state.lock.unlock()
        }
    }
    guard image != nil else {
        return ["ok": false, "error": "capture_failed"]
    }
    state.lock.lock()
    let serial = state.frameSerial
    let cacheKey = "\(serial)|\(format)|\(maxEdge)|\(roi?.map { String($0) }.joined(separator: ",") ?? "")"
    if state.frameCacheKey == cacheKey, var cached = state.frameCachePayload {
        state.lock.unlock()
        let capturedMs = nowMs() > capturedAt ? nowMs() - capturedAt : 0
        cached["ageMs"] = Int(capturedMs)
        cached["streaming"] = streaming
        if let targetInfo = info { cached["target"] = targetPayload(targetInfo) }
        return cached
    }
    state.lock.unlock()
    var payload: [String: Any]
    if let rawPixels = rawPixels, rawW > 0, rawH > 0 {
        let produced = produceRawFrame(
            raw: rawPixels, srcW: rawW, srcH: rawH, bounds: bounds, roi: roi,
            format: format, maxEdge: maxEdge)
        guard var result = produced.payload else {
            return ["ok": false, "error": produced.error ?? "encode_failed"]
        }
        payload = result
        result.removeAll()
    } else if let sourceImage = image,
        let cropped = cropSource(sourceImage, bounds: bounds, roi: roi),
        let rendered = renderScaled(cropped.0, maxEdge: maxEdge, format: format)
    {
        let regionBounds = cropped.1
        let pw = rendered.2
        let ph = rendered.3
        payload = [
            "ok": true,
            "format": format,
            "width": pw,
            "height": ph,
            "pixelWidth": pw,
            "pixelHeight": ph,
            "bounds": [
                "x": round2(regionBounds.origin.x),
                "y": round2(regionBounds.origin.y),
                "width": round2(regionBounds.size.width),
                "height": round2(regionBounds.size.height),
            ],
            "scaleX": round2(Double(pw) / Double(max(0.001, regionBounds.size.width))),
            "scaleY": round2(Double(ph) / Double(max(0.001, regionBounds.size.height))),
        ]
        switch format {
        case "luma":
            if let luma = rendered.1 {
                payload["lumaBase64"] = Data(luma).base64EncodedString()
            }
        case "rgba":
            if let rgba = rendered.1 {
                payload["rgbaBase64"] = Data(rgba).base64EncodedString()
            }
        default:
            guard let outImage = rendered.0,
                let data = encodeJpeg(outImage, quality: 0.7)
            else { return ["ok": false, "error": "encode_failed"] }
            payload["jpegBase64"] = data.base64EncodedString()
            payload["bytes"] = data.count
        }
    } else {
        return ["ok": false, "error": "encode_failed"]
    }
    let capturedMs = nowMs() > capturedAt ? nowMs() - capturedAt : 0
    payload["ageMs"] = Int(capturedMs)
    payload["streaming"] = streaming
    if let targetInfo = info { payload["target"] = targetPayload(targetInfo) }
    state.lock.lock()
    if state.frameSerial == serial {
        state.frameCacheKey = cacheKey
        state.frameCachePayload = payload
    }
    state.lock.unlock()
    return payload
}

func resolveKey(_ raw: Any?) -> (CGKeyCode?, String?) {
    guard let name = raw as? String else { return (nil, "invalid_key") }
    let lower = name.trimmingCharacters(in: .whitespaces).lowercased()
    guard let code = keyCodes[lower] else { return (nil, "unknown_key") }
    return (code, nil)
}

func postKeyEvent(code: CGKeyCode, down: Bool, flags: CGEventFlags = []) -> Bool {
    guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else {
        return false
    }
    event.flags = flags
    event.setIntegerValueField(.keyboardEventAutorepeat, value: 0)
    return postEvent(event)
}

func opKeyDown(_ request: [String: Any]) -> [String: Any] {
    if let error = hasInputPermissions() { return ["ok": false, "error": error] }
    let parsed = resolveKey(request["key"])
    guard let code = parsed.0 else { return ["ok": false, "error": parsed.1 ?? "invalid_key"] }
    noteInput()
    state.inputLock.lock()
    defer { state.inputLock.unlock() }
    if state.heldKeys.contains(code) {
        return ["ok": true, "held": true, "alreadyHeld": true]
    }
    guard postKeyEvent(code: code, down: true) else {
        return ["ok": false, "error": "event_post_failed"]
    }
    state.heldKeys.insert(code)
    return ["ok": true, "held": true, "heldCount": state.heldKeys.count]
}

func opKeyUp(_ request: [String: Any]) -> [String: Any] {
    if let error = hasInputPermissions() { return ["ok": false, "error": error] }
    let parsed = resolveKey(request["key"])
    guard let code = parsed.0 else { return ["ok": false, "error": parsed.1 ?? "invalid_key"] }
    noteInput()
    state.inputLock.lock()
    defer { state.inputLock.unlock() }
    if !postKeyEvent(code: code, down: false) {
        return ["ok": false, "error": "event_post_failed"]
    }
    state.heldKeys.remove(code)
    return ["ok": true, "held": false, "heldCount": state.heldKeys.count]
}

func opKeyTap(_ request: [String: Any]) -> [String: Any] {
    if let error = hasInputPermissions() { return ["ok": false, "error": error] }
    let parsed = resolveKey(request["key"])
    guard let code = parsed.0 else { return ["ok": false, "error": parsed.1 ?? "invalid_key"] }
    var flags: CGEventFlags = []
    var mods: [(CGKeyCode, CGEventFlags)] = []
    if let rawMods = request["modifiers"], !(rawMods is NSNull) {
        guard let list = rawMods as? [Any] else {
            return ["ok": false, "error": "invalid_modifiers"]
        }
        for item in list {
            guard let name = item as? String,
                let entry = modifierKeyCodes[name.trimmingCharacters(in: .whitespaces).lowercased()]
            else { return ["ok": false, "error": "invalid_modifiers"] }
            if !mods.contains(where: { $0.0 == entry.code }) {
                mods.append((entry.code, entry.flag))
                flags.insert(entry.flag)
            }
        }
    }
    let holdRaw = number(request["holdMs"])
    let holdMs = holdRaw == nil ? 12.0 : min(3000.0, max(0.0, holdRaw!))
    noteInput()
    state.inputLock.lock()
    defer { state.inputLock.unlock() }
    for mod in mods {
        if !postKeyEvent(code: mod.0, down: true, flags: flags) {
            return ["ok": false, "error": "event_post_failed"]
        }
        usleep(2_000)
    }
    if !postKeyEvent(code: code, down: true, flags: flags) {
        for mod in mods.reversed() { _ = postKeyEvent(code: mod.0, down: false, flags: flags) }
        return ["ok": false, "error": "event_post_failed"]
    }
    if holdMs > 0 { usleep(useconds_t(holdMs * 1000.0)) }
    _ = postKeyEvent(code: code, down: false, flags: flags)
    for mod in mods.reversed() {
        _ = postKeyEvent(code: mod.0, down: false, flags: flags)
        usleep(1_000)
    }
    return ["ok": true, "tapped": true, "ms": holdMs]
}

func mousePoint(_ request: [String: Any], xKey: String = "x", yKey: String = "y") -> CGPoint? {
    guard let x = number(request[xKey]), let y = number(request[yKey]),
        x.isFinite, y.isFinite
    else { return nil }
    return CGPoint(x: x, y: y)
}

func mouseEventSource() -> CGEventSource? {
    CGEventSource(stateID: .hidSystemState)
        ?? CGEventSource(stateID: .combinedSessionState)
}

func postMouse(_ type: CGEventType, at point: CGPoint, button: CGMouseButton = .left,
    deltaX: Int64? = nil, deltaY: Int64? = nil, clickState: Int64 = 1) -> Bool {
    let source = mouseEventSource()
    guard
        let event = CGEvent(
            mouseEventSource: source, mouseType: type, mouseCursorPosition: point,
            mouseButton: button)
    else { return false }
    var dx = deltaX
    var dy = deltaY
    if (type == .mouseMoved || type == .leftMouseDragged || type == .rightMouseDragged
        || type == .otherMouseDragged), dx == nil || dy == nil
    {
        // SDL/DOSBox-X derive NSEvent.deltaX/Y from these fields and use them
        // to place their internal software cursor, so every move carries them.
        let current = CGEvent(source: nil)?.location ?? point
        dx = Int64((point.x - current.x).rounded())
        dy = Int64((point.y - current.y).rounded())
    }
    if let dx = dx { event.setIntegerValueField(.mouseEventDeltaX, value: dx) }
    if let dy = dy { event.setIntegerValueField(.mouseEventDeltaY, value: dy) }
    event.setIntegerValueField(.mouseEventClickState, value: clickState)
    return postEvent(event)
}

func postMouseMove(_ point: CGPoint) -> Bool {
    let current = CGEvent(source: nil)?.location ?? point
    let dx = Int64((point.x - current.x).rounded())
    let dy = Int64((point.y - current.y).rounded())
    return postMouse(.mouseMoved, at: point, deltaX: dx, deltaY: dy)
}

func opMouseDown(_ request: [String: Any]) -> [String: Any] {
    if let error = hasInputPermissions() { return ["ok": false, "error": error] }
    guard let point = mousePoint(request) else {
        return ["ok": false, "error": "invalid_point"]
    }
    noteInput()
    state.inputLock.lock()
    defer { state.inputLock.unlock() }
    guard postMouseMove(point) else {
        return ["ok": false, "error": "event_post_failed"]
    }
    usleep(30_000)
    guard postMouse(.leftMouseDown, at: point, clickState: 1) else {
        return ["ok": false, "error": "event_post_failed"]
    }
    return ["ok": true, "x": round2(point.x), "y": round2(point.y)]
}

func opMouseUp(_ request: [String: Any]) -> [String: Any] {
    if let error = hasInputPermissions() { return ["ok": false, "error": error] }
    guard let point = mousePoint(request) else {
        return ["ok": false, "error": "invalid_point"]
    }
    noteInput()
    state.inputLock.lock()
    defer { state.inputLock.unlock() }
    let current = CGEvent(source: nil)?.location ?? point
    if abs(point.x - current.x) > 0.5 || abs(point.y - current.y) > 0.5 {
        guard postMouseMove(point) else {
            return ["ok": false, "error": "event_post_failed"]
        }
        usleep(10_000)
    }
    guard postMouse(.leftMouseUp, at: point, clickState: 1) else {
        return ["ok": false, "error": "event_post_failed"]
    }
    return ["ok": true, "x": round2(point.x), "y": round2(point.y)]
}

func opMoveTo(_ request: [String: Any]) -> [String: Any] {
    if let error = hasInputPermissions() { return ["ok": false, "error": error] }
    guard let point = mousePoint(request) else {
        return ["ok": false, "error": "invalid_point"]
    }
    noteInput()
    guard postMouseMove(point) else {
        return ["ok": false, "error": "event_post_failed"]
    }
    return ["ok": true, "x": round2(point.x), "y": round2(point.y)]
}

func opRelativeMove(_ request: [String: Any]) -> [String: Any] {
    if let error = hasInputPermissions() { return ["ok": false, "error": error] }
    guard let dx = number(request["dx"]), let dy = number(request["dy"]),
        dx.isFinite, dy.isFinite
    else { return ["ok": false, "error": "invalid_delta"] }
    noteInput()
    let current = CGEvent(source: nil)?.location ?? .zero
    let next = CGPoint(x: current.x + CGFloat(dx), y: current.y + CGFloat(dy))
    // Set both the cursor position delta and the mouse event delta fields.
    // macOS SDL/DOSBox-X relative mouse capture reads NSEvent.deltaX/Y which
    // CoreGraphics derives from the delta fields on the event; patching the
    // cursor position as well keeps non-captured apps tracking the pointer.
    guard
        postMouse(
            .mouseMoved, at: next, deltaX: Int64(dx.rounded()), deltaY: Int64(dy.rounded()))
    else { return ["ok": false, "error": "event_post_failed"] }
    return [
        "ok": true, "dx": round2(dx), "dy": round2(dy),
        "x": round2(next.x), "y": round2(next.y),
    ]
}

func opDrag(_ request: [String: Any]) -> [String: Any] {
    if let error = hasInputPermissions() { return ["ok": false, "error": error] }
    guard let x0 = number(request["x0"]), let y0 = number(request["y0"]),
        let x1 = number(request["x1"]), let y1 = number(request["y1"]),
        x0.isFinite, y0.isFinite, x1.isFinite, y1.isFinite
    else { return ["ok": false, "error": "invalid_drag"] }
    var steps = 12
    if let raw = request["steps"], !(raw is NSNull) {
        guard let value = intValue(raw), value >= 1, value <= 500 else {
            return ["ok": false, "error": "invalid_steps"]
        }
        steps = value
    }
    var durationMs = 200.0
    if let raw = request["durationMs"], !(raw is NSNull) {
        guard let value = number(raw), value.isFinite, value >= 0, value <= 30000 else {
            return ["ok": false, "error": "invalid_duration_ms"]
        }
        durationMs = value
    }
    noteInput()
    state.inputLock.lock()
    defer { state.inputLock.unlock() }
    let start = CGPoint(x: x0, y: y0)
    guard postMouseMove(start) else {
        return ["ok": false, "error": "event_post_failed"]
    }
    usleep(30_000)
    guard postMouse(.leftMouseDown, at: start, clickState: 1) else {
        return ["ok": false, "error": "event_post_failed"]
    }
    let started = nowMs()
    var previous = start
    for i in 1...max(1, steps) {
        let t = Double(i) / Double(max(1, steps))
        let point = CGPoint(
            x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t)
        let dx = Int64((point.x - previous.x).rounded())
        let dy = Int64((point.y - previous.y).rounded())
        previous = point
        _ = postMouse(.leftMouseDragged, at: point, deltaX: dx, deltaY: dy)
        let targetMs = durationMs * t
        let elapsed = Double(nowMs() - started)
        let waitMs = targetMs - elapsed
        if waitMs > 1 {
            usleep(useconds_t(waitMs * 1000.0))
        }
        state.lastInputMs = nowMs()
    }
    let end = CGPoint(x: x1, y: y1)
    usleep(10_000)
    guard postMouse(.leftMouseUp, at: end, clickState: 1) else {
        return ["ok": false, "error": "event_post_failed"]
    }
    return [
        "ok": true, "steps": steps, "durationMs": round2(durationMs),
        "x0": round2(x0), "y0": round2(y0), "x1": round2(x1), "y1": round2(y1),
    ]
}

func handleRequest(_ request: [String: Any]) -> [String: Any] {
    let op = (request["op"] as? String) ?? ""
    let started = DispatchTime.now().uptimeNanoseconds
    var response: [String: Any]
    switch op {
    case "target":
        response = opTarget(request)
    case "start_stream":
        response = opStartStream(request)
    case "stop_stream":
        response = opStopStream()
    case "frame":
        response = opFrame(request)
    case "key_down":
        response = opKeyDown(request)
    case "key_up":
        response = opKeyUp(request)
    case "key_tap":
        response = opKeyTap(request)
    case "mouse_down":
        response = opMouseDown(request)
    case "mouse_up":
        response = opMouseUp(request)
    case "move_to":
        response = opMoveTo(request)
    case "relative_move":
        response = opRelativeMove(request)
    case "drag":
        response = opDrag(request)
    case "panic_release":
        let released = releaseAllHeldKeys()
        response = ["ok": true, "released": released]
    case "watchdog":
        guard let raw = request["ms"], let value = intValue(raw), value >= 0 else {
            response = ["ok": false, "error": "invalid_watchdog_ms"]
            break
        }
        state.inputLock.lock()
        state.watchdogMs = value
        state.inputLock.unlock()
        response = ["ok": true, "keyWatchdogMs": value]
    case "ping":
        response = ["ok": true, "pong": true]
    case "status":
        state.lock.lock()
        let hasTarget = state.targetSpec != nil
        let streaming = state.streaming
        let info = state.target
        state.lock.unlock()
        state.inputLock.lock()
        let held = state.heldKeys.count
        state.inputLock.unlock()
        response = [
            "ok": true,
            "hasTarget": hasTarget,
            "streaming": streaming,
            "heldKeys": held,
            "screenRecording": CGPreflightScreenCaptureAccess(),
            "accessibilityTrusted": AXIsProcessTrusted(),
            "postEventAccess": CGPreflightPostEventAccess(),
        ]
        if let info = info {
            for (key, value) in targetPayload(info) { response[key] = value }
        }
    default:
        response = ["ok": false, "error": "unknown_op"]
    }
    response["ms"] = elapsedMs(started)
    if let rawId = request["id"], !(rawId is NSNull) {
        response["id"] = rawId
    }
    return response
}

// Preflight-free process setup. No capture call happens until the first op.
_ = NSApplication.shared
_ = CGMainDisplayID()
startWatchdogIfNeeded()

var lineBuffer = Data()
func processLine(_ rawLine: Data) {
    let trimmed = String(data: rawLine, encoding: .utf8)?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if trimmed.isEmpty { return }
    guard let data = trimmed.data(using: .utf8),
        let parsed = try? JSONSerialization.jsonObject(with: data),
        let request = parsed as? [String: Any]
    else {
        emit(["id": NSNull(), "ok": false, "error": "invalid_json"])
        return
    }
    requestQueue.sync {
        let response = handleRequest(request)
        emit(response)
    }
}

while true {
    let chunk = FileHandle.standardInput.availableData
    if chunk.isEmpty { break }
    lineBuffer.append(chunk)
    while let index = lineBuffer.firstIndex(of: 10) {
        let line = lineBuffer.subdata(in: lineBuffer.startIndex..<index)
        lineBuffer.removeSubrange(lineBuffer.startIndex...index)
        processLine(line)
    }
}
if !lineBuffer.isEmpty {
    processLine(lineBuffer)
}
// stdin EOF: always release held keys and stop the capture timer.
_ = releaseAllHeldKeys()
state.lock.lock()
if let timer = state.streamTimer {
    state.streamTimer = nil
    timer.cancel()
}
state.streaming = false
state.lock.unlock()
exit(0)
