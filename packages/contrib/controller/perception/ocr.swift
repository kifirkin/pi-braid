// Vision OCR over one image file: prints one JSON object with the image size,
// recognition time and the top candidate per line. Bounding boxes are
// normalized 0..1 in top-left origin (Vision reports bottom-left).
//
// Usage: ocr <image.png|jpg> [--languages ru-RU,en-US] [--fast]
//        ocr --batch [--languages ru-RU,en-US] [--fast]
//
// Batch mode reuses one process for the whole run: it reads one image path per
// stdin line (blank lines skipped; `-` is a literal path, not stdin), and writes
// one JSON line per path in order, { ok: true, width, height, ms, lines } or
// { ok: false, error } so a bad path does not end the batch. Exits 0 after all
// lines.
import AppKit
import Foundation
import Vision

let defaultLanguages = ["ru-RU", "en-US"]

struct Options {
    var imagePath = ""
    var languages = defaultLanguages
    var fast = false
    var batch = false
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
        case "--batch":
            options.batch = true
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
            print("       ocr --batch [--languages ru-RU,en-US] [--fast]")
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
    if options.batch {
        if !options.imagePath.isEmpty {
            usageError("--batch reads paths from stdin and does not take an image path")
        }
    } else if options.imagePath.isEmpty {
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

enum RecognizeResult {
    case success([String: Any])
    case failure(String)
}

func makeRequest(_ options: Options) -> VNRecognizeTextRequest {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = options.fast ? .fast : .accurate
    request.usesLanguageCorrection = true
    if let supported = try? request.supportedRecognitionLanguages() {
        let wanted = options.languages.filter { supported.contains($0) }
        if !wanted.isEmpty {
            request.recognitionLanguages = wanted
        }
    }
    return request
}

/// Decode one image and run recognition. Returns the single-mode payload fields
/// or a message the caller turns into a usage error (single) or an error line
/// (batch).
func recognizeImage(at path: String, options: Options) -> RecognizeResult {
    guard isReadableFile(path) else {
        return .failure("cannot read file at \(path)")
    }
    let imageURL = URL(fileURLWithPath: path)
    guard let imageSource = CGImageSourceCreateWithURL(imageURL as CFURL, nil),
        let cgImage = CGImageSourceCreateImageAtIndex(imageSource, 0, nil)
    else {
        return .failure("not a decodable image at \(path)")
    }

    let request = makeRequest(options)
    let started = CFAbsoluteTimeGetCurrent()
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
    } catch {
        return .failure("recognition failed: \(error.localizedDescription)")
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

    return .success([
        "width": cgImage.width,
        "height": cgImage.height,
        "ms": (elapsedMs * 1000).rounded() / 1000,
        "lines": lines,
    ])
}

func writeJsonLine(_ payload: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: payload, options: [])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

let options = parseOptions(Array(CommandLine.arguments.dropFirst()))

if options.batch {
    while let rawLine = readLine(strippingNewline: true) {
        let path = rawLine.trimmingCharacters(in: .whitespaces)
        if path.isEmpty { continue }
        switch recognizeImage(at: path, options: options) {
        case .success(let payload):
            var line = payload
            line["ok"] = true
            writeJsonLine(line)
        case .failure(let error):
            writeJsonLine(["ok": false, "error": error])
        }
    }
    exit(0)
}

switch recognizeImage(at: options.imagePath, options: options) {
case .success(let payload):
    writeJsonLine(payload)
case .failure(let error):
    usageError(error)
}
