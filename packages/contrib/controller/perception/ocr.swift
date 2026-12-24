// Vision OCR over one image file: prints one JSON object with the image size,
// recognition time and the top candidate per line. Bounding boxes are
// normalized 0..1 in top-left origin (Vision reports bottom-left).
//
// Usage: ocr <image.png|jpg> [--languages ru-RU,en-US] [--fast]
import AppKit
import Foundation
import Vision

let defaultLanguages = ["ru-RU", "en-US"]

struct Options {
    var imagePath = ""
    var languages = defaultLanguages
    var fast = false
}

func usageError(_ message: String) -> Never {
    FileHandle.standardError.write(Data("ocr: \(message)\n".utf8))
    exit(2)
}

func parseOptions(_ args: [String]) -> Options {
    var options = Options()
    var i = 0
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--fast":
            options.fast = true
        case "--languages":
            guard i + 1 < args.count else {
                usageError("--languages needs a comma-separated list")
            }
            i += 1
            let list = args[i]
                .split(separator: ",")
                .map { String($0).trimmingCharacters(in: .whitespaces) }
                .filter { !$0.isEmpty }
            if list.isEmpty { usageError("--languages list is empty") }
            options.languages = list
        case "--help", "-h":
            print("usage: ocr <image> [--languages ru-RU,en-US] [--fast]")
            exit(0)
        default:
            if arg.hasPrefix("--") {
                usageError("unknown option \(arg)")
            }
            if !options.imagePath.isEmpty {
                usageError("more than one image path given")
            }
            options.imagePath = arg
        }
        i += 1
    }
    if options.imagePath.isEmpty {
        usageError("usage: ocr <image> [--languages ru-RU,en-US] [--fast]")
    }
    return options
}

func isReadableFile(_ path: String) -> Bool {
    var isDirectory: ObjCBool = false
    let exists = FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory)
    return exists && !isDirectory.boolValue && FileManager.default.isReadableFile(atPath: path)
}

func round6(_ value: CGFloat) -> Double {
    Double((value * 1_000_000).rounded() / 1_000_000)
}

func clamp01(_ value: CGFloat) -> CGFloat {
    return min(1, max(0, value))
}

let options = parseOptions(Array(CommandLine.arguments.dropFirst()))
let imageURL = URL(fileURLWithPath: options.imagePath)

guard isReadableFile(options.imagePath) else {
    usageError("cannot read file at \(options.imagePath)")
}
guard let imageSource = CGImageSourceCreateWithURL(imageURL as CFURL, nil),
    let cgImage = CGImageSourceCreateImageAtIndex(imageSource, 0, nil)
else {
    usageError("not a decodable image at \(options.imagePath)")
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = options.fast ? .fast : .accurate
request.usesLanguageCorrection = true
if let supported = try? request.supportedRecognitionLanguages() {
    let wanted = options.languages.filter { supported.contains($0) }
    if !wanted.isEmpty {
        request.recognitionLanguages = wanted
    }
}

let started = CFAbsoluteTimeGetCurrent()
let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
do {
    try handler.perform([request])
} catch {
    usageError("recognition failed: \(error.localizedDescription)")
}
let elapsedMs = (CFAbsoluteTimeGetCurrent() - started) * 1000

var lines: [[String: Any]] = []
for observation in request.results ?? [] {
    guard let candidate = observation.topCandidates(1).first else { continue }
    let box = observation.boundingBox
    let x = clamp01(box.origin.x)
    let width = clamp01(box.size.width)
    let height = clamp01(box.size.height)
    // Vision's origin is bottom-left; the JSON contract is top-left.
    let y = clamp01(1 - box.origin.y - box.size.height)
    lines.append([
        "text": candidate.string,
        "confidence": round6(CGFloat(candidate.confidence)),
        "bbox": [
            "x": round6(x),
            "y": round6(y),
            "w": round6(width),
            "h": round6(height),
        ],
    ])
}

let payload: [String: Any] = [
    "width": cgImage.width,
    "height": cgImage.height,
    "ms": (elapsedMs * 1000).rounded() / 1000,
    "lines": lines,
]
let data = try! JSONSerialization.data(withJSONObject: payload, options: [])
FileHandle.standardOutput.write(data)
FileHandle.standardOutput.write(Data("\n".utf8))
