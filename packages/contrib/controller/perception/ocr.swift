// Vision OCR over one image file: prints one JSON object with the image size,
// recognition time and the top candidate per line. Bounding boxes are
// normalized 0..1 in top-left origin (Vision reports bottom-left).
//
// Usage: ocr <image.png|jpg> [--languages ru-RU,en-US] [--fast]
//        ocr --batch [--languages ru-RU,en-US] [--fast]
//
// Batch mode reuses one process for the whole run: it reads one request per
// stdin line (blank lines skipped; `-` is a literal path, not stdin), and writes
// one JSON line per request in order, { ok: true, width, height, ms, lines } or
// { ok: false, error } so a bad path does not end the batch. Exits 0 after all
// lines. A plain line is an image path served with the process options. A JSON
// line is a framed request { id?, path, fast?, languages? }; the response echoes
// id and honors the per-request options, so one resident process can serve
// calls with distinct options and a caller can correlate answers out of order.
// A malformed JSON request answers { ok: false, error } instead of exiting.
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

struct FramedRequest {
    var id: Any?
    var path: String
    var options: Options
    var error: String?
}

func parseLanguageListValue(_ raw: Any) -> [String]? {
    if let list = raw as? [String] {
        let cleaned = list
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        return cleaned.isEmpty ? nil : cleaned
    }
    if let text = raw as? String {
        let cleaned = text
            .split(separator: ",")
            .map { String($0).trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        return cleaned.isEmpty ? nil : cleaned
    }
    return nil
}

func parseFramedRequest(_ rawLine: String, base: Options) -> FramedRequest {
    let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
    if !trimmed.hasPrefix("{") {
        return FramedRequest(id: nil, path: trimmed, options: base, error: nil)
    }
    guard let data = trimmed.data(using: .utf8),
        let obj = try? JSONSerialization.jsonObject(with: data, options: []),
        let dict = obj as? [String: Any]
    else {
        return FramedRequest(id: nil, path: "", options: base, error: "invalid request JSON")
    }
    let rawId = dict["id"]
    let id: Any? = (rawId is NSNull) ? nil : rawId
    var requestOptions = base
    if let fast = dict["fast"] as? Bool {
        requestOptions.fast = fast
    } else if dict["fast"] != nil && !(dict["fast"] is NSNull) {
        return FramedRequest(id: id, path: "", options: base, error: "fast must be a boolean")
    }
    if let rawLanguages = dict["languages"], !(rawLanguages is NSNull) {
        guard let list = parseLanguageListValue(rawLanguages) else {
            return FramedRequest(id: id, path: "", options: base, error: "languages must be a non-empty list of strings")
        }
        requestOptions.languages = list
    }
    guard let path = dict["path"] as? String else {
        return FramedRequest(id: id, path: "", options: base, error: "request needs a string path")
    }
    let cleanedPath = path.trimmingCharacters(in: .whitespaces)
    if cleanedPath.isEmpty {
        return FramedRequest(id: id, path: "", options: base, error: "request path is empty")
    }
    return FramedRequest(id: id, path: cleanedPath, options: requestOptions, error: nil)
}

func responseWithId(_ payload: [String: Any], id: Any?) -> [String: Any] {
    guard let id = id else { return payload }
    var out = payload
    out["id"] = id
    return out
}

let options = parseOptions(Array(CommandLine.arguments.dropFirst()))

if options.batch {
    while let rawLine = readLine(strippingNewline: true) {
        let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty { continue }
        let request = parseFramedRequest(trimmed, base: options)
        if let error = request.error {
            writeJsonLine(responseWithId(["ok": false, "error": error], id: request.id))
            continue
        }
        switch recognizeImage(at: request.path, options: request.options) {
        case .success(let payload):
            var line = payload
            line["ok"] = true
            writeJsonLine(responseWithId(line, id: request.id))
        case .failure(let error):
            writeJsonLine(responseWithId(["ok": false, "error": error], id: request.id))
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
