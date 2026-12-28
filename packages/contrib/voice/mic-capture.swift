import AVFoundation
import CoreAudio
import Darwin
import Foundation

// Native CoreAudio microphone capture for the Fish voice client.
// ffmpeg's avfoundation input can block uninterruptibly in CMIO plugin registry
// discovery (CMIOUnitRegistryBuildOnce -> FigRegistry -> opendir) while holding
// an idle session open. AVAudioEngine reads the CoreAudio HAL directly and emits
// raw 24 kHz mono s16le PCM on stdout without AVFoundation device discovery.

func parseArgs() -> (device: String?, durationMs: Int, stallMs: Int, aec: Bool) {
    var device: String? = nil
    var durationMs = 0
    var stallMs = 0
    var aec = false
    var i = 1
    let argv = CommandLine.arguments
    while i < argv.count {
        let a = argv[i]
        if a == "--device" && i + 1 < argv.count {
            let v = argv[i + 1]
            if !v.isEmpty && v != ":0" && v != "default" { device = v }
            i += 2
        } else if a == "--duration-ms" && i + 1 < argv.count {
            durationMs = Int(argv[i + 1]) ?? 0
            i += 2
        } else if a == "--stall-ms" && i + 1 < argv.count {
            stallMs = Int(argv[i + 1]) ?? 0
            i += 2
        } else if a == "--aec" {
            aec = true
            i += 1
        } else {
            i += 1
        }
    }
    return (device, durationMs, stallMs, aec)
}

func coreAudioString(_ obj: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    var addr = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var value: Unmanaged<CFString>? = nil
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let err = AudioObjectGetPropertyData(obj, &addr, 0, nil, &size, &value)
    guard err == noErr, let cf = value?.takeRetainedValue() else { return nil }
    return cf as String
}

func hasInputChannels(_ dev: AudioDeviceID) -> Bool {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreamConfiguration,
        mScope: kAudioObjectPropertyScopeInput,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(dev, &addr, 0, nil, &size) == noErr, size > 0 else { return false }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    guard AudioObjectGetPropertyData(dev, &addr, 0, nil, &size, raw) == noErr else { return false }
    let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
    var channels = 0
    for b in list { channels += Int(b.mNumberChannels) }
    return channels > 0
}

func findInputDevice(matching needle: String) -> AudioDeviceID? {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    let sys = AudioObjectID(kAudioObjectSystemObject)
    guard AudioObjectGetPropertyDataSize(sys, &addr, 0, nil, &size) == noErr else { return nil }
    let count = Int(size) / MemoryLayout<AudioDeviceID>.size
    var ids = [AudioDeviceID](repeating: 0, count: count)
    guard AudioObjectGetPropertyData(sys, &addr, 0, nil, &size, &ids) == noErr else { return nil }
    let lower = needle.lowercased()
    for id in ids where hasInputChannels(id) {
        let uid = coreAudioString(id, kAudioDevicePropertyDeviceUID) ?? ""
        let name = coreAudioString(id, kAudioObjectPropertyName) ?? ""
        if uid.lowercased() == lower || name.lowercased() == lower {
            return id
        }
    }
    for id in ids where hasInputChannels(id) {
        let name = coreAudioString(id, kAudioObjectPropertyName) ?? ""
        if name.lowercased().contains(lower) { return id }
    }
    return nil
}

func writeAll(_ data: Data) -> Bool {
    data.withUnsafeBytes { raw -> Bool in
        guard let base = raw.baseAddress, raw.count > 0 else { return true }
        var written = 0
        while written < raw.count {
            let n = Darwin.write(STDOUT_FILENO, base.advanced(by: written), raw.count - written)
            if n < 0 {
                if errno == EINTR { continue }
                return false
            }
            if n == 0 { return true }
            written += n
        }
        return true
    }
}

let opts = parseArgs()
signal(SIGPIPE, SIG_IGN)

let engine = AVAudioEngine()
let input = engine.inputNode

var aecEnabled = false
if opts.aec {
    do {
        try input.setVoiceProcessingEnabled(true)
        aecEnabled = input.isVoiceProcessingEnabled
    } catch {
        FileHandle.standardError.write("mic-capture: setVoiceProcessing failed: \(error.localizedDescription)\n".data(using: .utf8)!)
    }
}

if let needle = opts.device {
    if let dev = findInputDevice(matching: needle) {
        if let unit = input.audioUnit {
            var devID = dev
            let err = AudioUnitSetProperty(
                unit,
                AudioUnitPropertyID(kAudioOutputUnitProperty_CurrentDevice),
                AudioUnitScope(kAudioUnitScope_Global),
                0,
                &devID,
                UInt32(MemoryLayout<AudioDeviceID>.size)
            )
            if err != noErr {
                FileHandle.standardError.write("mic-capture: set device failed status=\(err), using default input\n".data(using: .utf8)!)
            }
        }
    } else {
        FileHandle.standardError.write("mic-capture: input device '\(needle)' not found, using default input\n".data(using: .utf8)!)
    }
}

let hwFormat = input.inputFormat(forBus: 0)
guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0,
      let outFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24000, channels: 1, interleaved: true),
      let converter = AVAudioConverter(from: hwFormat, to: outFormat) else {
    FileHandle.standardError.write("mic-capture: unsupported input format \(hwFormat)\n".data(using: .utf8)!)
    exit(2)
}

let lock = NSLock()
var lastBufferAt = Date()

input.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { buffer, _ in
    guard buffer.frameLength > 0 else { return }
    lock.lock()
    lastBufferAt = Date()
    lock.unlock()

    let ratio = outFormat.sampleRate / hwFormat.sampleRate
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 1024
    guard let outBuffer = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else { return }

    var provided = false
    var convErr: NSError? = nil
    _ = converter.convert(to: outBuffer, error: &convErr) { _, outStatus in
        if provided {
            outStatus.pointee = .noDataNow
            return nil
        }
        provided = true
        outStatus.pointee = .haveData
        return buffer
    }
    let frames = Int(outBuffer.frameLength)
    if frames > 0, let ptr = outBuffer.int16ChannelData {
        if !writeAll(Data(bytes: ptr[0], count: frames * 2)) {
            exit(0)
        }
    }
}

do {
    try engine.start()
} catch {
    FileHandle.standardError.write("mic-capture: engine start failed: \(error.localizedDescription)\n".data(using: .utf8)!)
    exit(2)
}

FileHandle.standardError.write("mic-capture: started hw=\(hwFormat.sampleRate)Hz out=24000Hz aec=\(aecEnabled ? "on" : "off")\n".data(using: .utf8)!)

DispatchQueue.global(qos: .userInitiated).async {
    if opts.durationMs > 0 {
        usleep(UInt32(min(opts.durationMs, 3_600_000)) * 1000)
        FileHandle.standardError.write("mic-capture: duration reached\n".data(using: .utf8)!)
        exit(0)
    }
}

if opts.stallMs > 0 {
    Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in
        lock.lock()
        let elapsedMs = Date().timeIntervalSince(lastBufferAt) * 1000
        lock.unlock()
        if elapsedMs > Double(opts.stallMs) {
            FileHandle.standardError.write("mic-capture: no audio buffers for \(Int(elapsedMs))ms\n".data(using: .utf8)!)
            exit(3)
        }
    }
    RunLoop.main.run()
} else {
    dispatchMain()
}
