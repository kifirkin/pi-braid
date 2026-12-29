// Screen capture helper for the desktop controller: an image-file transform
// mode and a live ScreenCaptureKit capture of the main display gated by a
// preflight check so a missing grant never opens a permission prompt.
//
// Usage:
//   capture --status
//   capture --input <png|jpg> --out <png|jpg> [--max-edge 640] [--jpeg-quality 60]
//   capture --out <png|jpg> [--max-edge 640] [--jpeg-quality 60] [--pid N | --app NAME]
import Foundation
import AppKit
import CoreGraphics
import CryptoKit
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

struct CaptureOptions {
    var status = false
    var input: String? = nil
    var output: String? = nil
    var maxEdge = 640
    var jpegQuality = 60
    var pid: Int32? = nil
    var app: String? = nil
    var matchBounds: CGRect? = nil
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

func parseOptions(_ args: [String]) -> CaptureOptions {
    var options = CaptureOptions()
    var i = 0
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--status":
            options.status = true
        case "--input":
            guard i + 1 < args.count else { fail("usage", detail: "--input needs a path") }
            i += 1
            options.input = args[i]
        case "--out":
            guard i + 1 < args.count else { fail("usage", detail: "--out needs a path") }
            i += 1
            options.output = args[i]
        case "--max-edge":
            guard i + 1 < args.count, let value = Int(args[i + 1]) else {
                fail("usage", detail: "--max-edge needs an integer")
            }
            i += 1
            options.maxEdge = value
        case "--jpeg-quality":
            guard i + 1 < args.count, let value = Int(args[i + 1]) else {
                fail("usage", detail: "--jpeg-quality needs an integer")
            }
            i += 1
            options.jpegQuality = value
        case "--pid":
            guard i + 1 < args.count, let value = Int32(args[i + 1]), value > 1 else {
                fail("usage", detail: "--pid needs a pid > 1")
            }
            i += 1
            options.pid = value
        case "--app":
            guard i + 1 < args.count, !args[i + 1].isEmpty else {
                fail("usage", detail: "--app needs a non-empty name")
            }
            i += 1
            options.app = args[i]
        case "--match-bounds":
            guard i + 1 < args.count else {
                fail("usage", detail: "--match-bounds needs x,y,w,h")
            }
            let parts = args[i + 1].split(separator: ",").compactMap { Double($0) }
            guard parts.count == 4, parts[2] > 0, parts[3] > 0 else {
                fail("usage", detail: "--match-bounds must be x,y,w,h with w,h > 0")
            }
            i += 1
            options.matchBounds = CGRect(
                x: parts[0], y: parts[1], width: parts[2], height: parts[3])
        case "--help", "-h":
            print(
                "usage: capture --status | --input <path> --out <path> [--max-edge N] [--jpeg-quality N] | --out <path>"
            )
            exit(0)
        default:
            fail("usage", detail: "unknown argument \(arg)")
        }
        i += 1
    }
    if options.maxEdge < 320 {
        fail("usage", detail: "--max-edge must be >= 320")
    }
    if options.jpegQuality < 1 || options.jpegQuality > 100 {
        fail("usage", detail: "--jpeg-quality must be 1..100")
    }
    return options
}

// Longest edge <= maxEdge while the short side stays >= 320. When both cannot
// hold, the short-side floor wins so the result still passes the asset guard.
func scaledSize(width: Int, height: Int, maxEdge: Int) -> (Int, Int)? {
    let longest = max(width, height)
    let shortest = min(width, height)
    if shortest < 320 { return nil }
    if longest <= maxEdge { return (width, height) }
    var scale = Double(maxEdge) / Double(longest)
    if Double(shortest) * scale < 320 {
        scale = 320.0 / Double(shortest)
    }
    let w = max(1, Int((Double(width) * scale).rounded()))
    let h = max(1, Int((Double(height) * scale).rounded()))
    return (w, h)
}

func resizeImage(_ image: CGImage, width: Int, height: Int) -> CGImage? {
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
    guard
        let context = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        )
    else { return nil }
    context.interpolationQuality = .high
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return context.makeImage()
}

func encodeImage(_ image: CGImage, to url: URL, jpegQuality: Int) -> String? {
    let ext = url.pathExtension.lowercased()
    let type: UTType
    var properties: [CFString: Any] = [:]
    switch ext {
    case "png":
        type = .png
    case "jpg", "jpeg":
        type = .jpeg
        properties[kCGImageDestinationLossyCompressionQuality] = Double(jpegQuality) / 100.0
    default:
        return "unsupported_output_format"
    }
    guard
        let destination = CGImageDestinationCreateWithURL(
            url as CFURL, type.identifier as CFString, 1, nil)
    else { return "output_unwritable" }
    CGImageDestinationAddImage(destination, image, properties as CFDictionary)
    guard CGImageDestinationFinalize(destination) else { return "encode_failed" }
    return nil
}

func sha256Hex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

// Downsampled 32x20 luminance grid sampled before JPEG encoding. JPEG byte
// hashes differ between captures of an unchanged screen; this grid stays
// stable under compression noise and tiny cursor blinks while changing when
// visible content changes.
func lumaGridBase64(_ image: CGImage) -> String? {
    let w = 32
    let h = 20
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
        ctx.interpolationQuality = .medium
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        return true
    }
    guard ok else { return nil }
    var luma = [UInt8]()
    luma.reserveCapacity(w * h)
    for i in 0..<(w * h) {
        let r = Int(pixels[i * 4])
        let g = Int(pixels[i * 4 + 1])
        let b = Int(pixels[i * 4 + 2])
        luma.append(UInt8((r * 299 + g * 587 + b * 114) / 1000))
    }
    return Data(luma).base64EncodedString()
}

func cursorPointArray() -> [Double]? {
    guard let point = CGEvent(source: nil)?.location else { return nil }
    let x = Double(point.x)
    let y = Double(point.y)
    return [(x * 10).rounded() / 10, (y * 10).rounded() / 10]
}

func elapsedMs(_ startedNs: UInt64) -> Double {
    let elapsed = Double(DispatchTime.now().uptimeNanoseconds - startedNs) / 1_000_000.0
    return (elapsed * 100).rounded() / 100
}

func writeResult(
    image: CGImage,
    outPath: String,
    jpegQuality: Int,
    mode: String,
    startedNs: UInt64,
    extra: [String: Any] = [:]
) -> Never {
    let url = URL(fileURLWithPath: outPath).standardizedFileURL
    if let error = encodeImage(image, to: url, jpegQuality: jpegQuality) {
        fail(error)
    }
    guard let data = try? Data(contentsOf: url) else { fail("output_unreadable") }
    var object: [String: Any] = [
        "width": image.width,
        "height": image.height,
        "bytes": data.count,
        "ms": elapsedMs(startedNs),
        "sha256": sha256Hex(data),
        "path": url.path,
        "mode": mode,
    ]
    if let luma = lumaGridBase64(image) { object["luma"] = luma }
    if let cursor = cursorPointArray() { object["cursor"] = cursor }
    for (key, value) in extra { object[key] = value }
    emit(object)
    exit(0)
}

final class CaptureBox: @unchecked Sendable {
    var image: CGImage?
    var error: String?
    var windowBounds: CGRect? = nil
    var screenBounds: CGRect? = nil
}

func captureMainDisplay() -> CaptureBox {
    let box = CaptureBox()
    let semaphore = DispatchSemaphore(value: 0)
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(
                false, onScreenWindowsOnly: true)
            let mainID = CGMainDisplayID()
            guard
                let display =
                    content.displays.first(where: { $0.displayID == mainID })
                    ?? content.displays.first
            else {
                // ScreenCaptureKit can return an empty display list while the
                // system capture CLI still succeeds in this session; fall back
                // before reporting no_display.
                let tmp = FileManager.default.temporaryDirectory
                    .appendingPathComponent("jev-capture-\(UUID().uuidString).png")
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
                proc.arguments = ["-x", "-t", "png", tmp.path]
                do {
                    try proc.run()
                    proc.waitUntilExit()
                } catch {
                    box.error = "no_display"
                    semaphore.signal()
                    return
                }
                if proc.terminationStatus == 0,
                    let source = CGImageSourceCreateWithURL(tmp as CFURL, nil),
                    let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
                {
                    try? FileManager.default.removeItem(at: tmp)
                    box.image = image
                    semaphore.signal()
                    return
                }
                try? FileManager.default.removeItem(at: tmp)
                box.error = "no_display"
                semaphore.signal()
                return
            }
            let filter = SCContentFilter(display: display, excludingWindows: [])
            let configuration = SCStreamConfiguration()
            configuration.width = display.width
            configuration.height = display.height
            configuration.showsCursor = false
            configuration.capturesAudio = false
            configuration.queueDepth = 1
            box.image = try await SCScreenshotManager.captureImage(
                contentFilter: filter, configuration: configuration)
            let screen = NSScreen.screens.first(where: { s in
                (s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == display.displayID
            }) ?? NSScreen.main
            if let screen = screen {
                let f = screen.frame
                let primaryH = NSScreen.screens.first?.frame.height ?? f.size.height
                box.screenBounds = CGRect(
                    x: f.origin.x,
                    y: primaryH - (f.origin.y + f.size.height),
                    width: f.size.width,
                    height: f.size.height)
            }
        } catch {
            box.error = error.localizedDescription
        }
        semaphore.signal()
    }
    semaphore.wait()
    return box
}

let options = parseOptions(Array(CommandLine.arguments.dropFirst()))

if options.status {
    emit(["screenRecording": CGPreflightScreenCaptureAccess()])
    exit(0)
}

guard let outPath = options.output, !outPath.isEmpty else {
    fail("usage", detail: "--out is required")
}

let startedNs = DispatchTime.now().uptimeNanoseconds

if let inputPath = options.input {
    let inputURL = URL(fileURLWithPath: inputPath)
    guard
        let source = CGImageSourceCreateWithURL(inputURL as CFURL, nil),
        let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else {
        fail("image_unreadable", detail: inputURL.standardizedFileURL.path)
    }
    guard
        let (targetWidth, targetHeight) = scaledSize(
            width: image.width, height: image.height, maxEdge: options.maxEdge)
    else {
        fail("short_side_below_minimum")
    }
    let outputImage =
        (targetWidth == image.width && targetHeight == image.height)
        ? image
        : resizeImage(image, width: targetWidth, height: targetHeight)
    guard let finalImage = outputImage else { fail("resize_failed") }
    writeResult(
        image: finalImage, outPath: outPath, jpegQuality: options.jpegQuality,
        mode: "file", startedNs: startedNs)
}

// Live mode: preflight only. A false preflight exits before any capture call
// so no permission dialog is raised from this binary.
if !CGPreflightScreenCaptureAccess() {
    fail("screen_recording_not_granted", exitCode: 3)
}

func rectIntersectionArea(_ a: CGRect, _ b: CGRect) -> CGFloat {
    let r = a.intersection(b)
    guard !r.isNull, r.width > 0, r.height > 0 else { return 0 }
    return r.width * r.height
}

func captureTargetWindow(
    pid: Int32?, app: String?, matchBounds: CGRect?
) -> CaptureBox {
    // Initialize AppKit and the CoreGraphics session on the main thread before
    // any window-filter work on concurrency threads (avoids CGS_REQUIRE_INIT).
    _ = NSApplication.shared
    _ = CGMainDisplayID()
    let box = CaptureBox()
    let semaphore = DispatchSemaphore(value: 0)
    Task {
        do {
            // Exclude desktop windows (Desktop belongs to Finder and would
            // otherwise win largest-window selection over Finder windows).
            let content = try await SCShareableContent.excludingDesktopWindows(
                true, onScreenWindowsOnly: true)
            let lowerApp = app?.lowercased()
            let candidates = content.windows.filter { window in
                guard window.isOnScreen, window.windowLayer == 0,
                    window.frame.width >= 100,
                    window.frame.height >= 100
                else { return false }
                if let pid = pid {
                    return window.owningApplication?.processID == pid
                }
                if let lowerApp = lowerApp {
                    let name = (window.owningApplication?.applicationName ?? "").lowercased()
                    let bundle = (window.owningApplication?.bundleIdentifier ?? "").lowercased()
                    return name == lowerApp || bundle == lowerApp
                }
                return false
            }
            let chosen: SCWindow?
            if let match = matchBounds {
                let ranked = candidates.map { w in
                    (w, rectIntersectionArea(w.frame, match))
                }.sorted { $0.1 > $1.1 }
                if let best = ranked.first, best.1 > 0 {
                    chosen = best.0
                } else {
                    chosen = candidates.max(by: {
                        ($0.frame.width * $0.frame.height) < ($1.frame.width * $1.frame.height)
                    })
                }
            } else {
                chosen = candidates.max(by: {
                    ($0.frame.width * $0.frame.height) < ($1.frame.width * $1.frame.height)
                })
            }
            guard let target = chosen else {
                box.error = "target_window_not_found"
                semaphore.signal()
                return
            }
            let filter = SCContentFilter(desktopIndependentWindow: target)
            let configuration = SCStreamConfiguration()
            let scale = filter.pointPixelScale
            configuration.width = Int((target.frame.width * CGFloat(scale)).rounded())
            configuration.height = Int((target.frame.height * CGFloat(scale)).rounded())
            configuration.showsCursor = false
            configuration.capturesAudio = false
            configuration.queueDepth = 1
            box.image = try await SCScreenshotManager.captureImage(
                contentFilter: filter, configuration: configuration)
            box.windowBounds = target.frame
        } catch {
            box.error = error.localizedDescription
        }
        semaphore.signal()
    }
    semaphore.wait()
    return box
}

let windowScoped = options.pid != nil || options.app != nil
let box = windowScoped
    ? captureTargetWindow(
        pid: options.pid, app: options.app, matchBounds: options.matchBounds)
    : captureMainDisplay()
guard let captured = box.image else {
    fail(
        windowScoped ? "window_capture_failed" : "capture_failed",
        detail: box.error ?? "unknown", exitCode: 1)
}
guard
    let (liveWidth, liveHeight) = scaledSize(
        width: captured.width, height: captured.height, maxEdge: options.maxEdge)
else {
    fail("short_side_below_minimum", exitCode: 1)
}
let liveImage =
    (liveWidth == captured.width && liveHeight == captured.height)
    ? captured
    : resizeImage(captured, width: liveWidth, height: liveHeight)
guard let finalLive = liveImage else {
    fail("resize_failed", exitCode: 1)
}
var liveExtra: [String: Any] = [:]
if windowScoped, let wb = box.windowBounds {
    liveExtra["windowBounds"] = [
        Double(wb.origin.x), Double(wb.origin.y),
        Double(wb.size.width), Double(wb.size.height),
    ]
    liveExtra["captureScope"] = "window"
} else if !windowScoped, let sb = box.screenBounds {
    liveExtra["screenBounds"] = [
        Double(sb.origin.x), Double(sb.origin.y),
        Double(sb.size.width), Double(sb.size.height),
    ]
}
writeResult(
    image: finalLive, outPath: outPath, jpegQuality: options.jpegQuality,
    mode: "live", startedNs: startedNs, extra: liveExtra)
