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
    for (key, value) in extra { object[key] = value }
    emit(object)
    exit(0)
}

final class CaptureBox: @unchecked Sendable {
    var image: CGImage?
    var error: String?
    var windowBounds: CGRect? = nil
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

func captureTargetWindow(pid: Int32?, app: String?) -> CaptureBox {
    // Initialize AppKit and the CoreGraphics session on the main thread before
    // any window-filter work on concurrency threads (avoids CGS_REQUIRE_INIT).
    _ = NSApplication.shared
    _ = CGMainDisplayID()
    let box = CaptureBox()
    let semaphore = DispatchSemaphore(value: 0)
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(
                false, onScreenWindowsOnly: true)
            let lowerApp = app?.lowercased()
            let candidates = content.windows.filter { window in
                guard window.isOnScreen, window.frame.width >= 100,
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
            guard
                let target = candidates.max(by: {
                    ($0.frame.width * $0.frame.height) < ($1.frame.width * $1.frame.height)
                })
            else {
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
    ? captureTargetWindow(pid: options.pid, app: options.app)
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
}
writeResult(
    image: finalLive, outPath: outPath, jpegQuality: options.jpegQuality,
    mode: "live", startedNs: startedNs, extra: liveExtra)
