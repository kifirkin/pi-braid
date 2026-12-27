// Stop-on-double-Escape monitor for the desktop controller: a small AppKit
// helper that prints one ready line, then prints an esc_stop line when Escape
// is pressed twice within one second with no repeat, command, control or
// option flag. Read-only on input: it synthesizes no events and never prompts.
import Foundation
import AppKit
import ApplicationServices

func emitLine(_ object: [String: Any]) {
    let data =
        (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]))
        ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

emitLine([
    "ok": true,
    "watching": true,
    "accessibilityTrusted": AXIsProcessTrusted(),
])

var lastEscAt: TimeInterval? = nil
var globalMonitor: Any? = nil
var localMonitor: Any? = nil

func handleKeyDown(_ event: NSEvent) {
    guard event.keyCode == 53, !event.isARepeat else { return }
    let chords = event.modifierFlags.intersection([.command, .control, .option])
    if !chords.isEmpty { return }
    let now = event.timestamp
    if let previous = lastEscAt, now > previous, now - previous <= 1.0 {
        emitLine(["event": "esc_stop"])
        if let monitor = globalMonitor { NSEvent.removeMonitor(monitor) }
        if let monitor = localMonitor { NSEvent.removeMonitor(monitor) }
        exit(0)
    }
    lastEscAt = now
}

// Global monitors observe key events without consuming them, so a single Esc
// still reaches the focused app; a CGEvent tap would intercept keys system-wide.
globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { event in
    handleKeyDown(event)
}
localMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
    handleKeyDown(event)
    return event
}

app.run()
