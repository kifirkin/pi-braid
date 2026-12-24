// Deterministic synthetic "screens" for the OCR fixtures, drawn with AppKit
// text into RGBA bitmaps and written as PNG through ImageIO. No window server,
// no screen capture, no randomness: fixed sizes, colours, fonts and strings.
//
// Usage: render-screens <out-dir>
import AppKit
import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

struct ScreenSpec {
    let name: String
    let width: Int
    let height: Int
    let expected: [String]
    let draw: (Canvas) -> Void
}

final class Canvas {
    let width: Int
    let height: Int
    let context: CGContext

    init(width: Int, height: Int) {
        self.width = width
        self.height = height
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        self.context = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: space,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )!
        self.context.setShouldAntialias(true)
        self.context.interpolationQuality = .high
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
    }

    func rect(_ x: CGFloat, _ top: CGFloat, _ w: CGFloat, _ h: CGFloat, _ color: NSColor) {
        let bounds = CGRect(
            x: x,
            y: CGFloat(height) - top - h,
            width: w,
            height: h
        )
        context.setFillColor(color.cgColor)
        context.fill(bounds)
    }

    func roundedRect(
        _ x: CGFloat, _ top: CGFloat, _ w: CGFloat, _ h: CGFloat, radius: CGFloat, _ color: NSColor
    ) {
        let bounds = CGRect(
            x: x,
            y: CGFloat(height) - top - h,
            width: w,
            height: h
        )
        let path = CGPath(roundedRect: bounds, cornerWidth: radius, cornerHeight: radius, transform: nil)
        context.setFillColor(color.cgColor)
        context.addPath(path)
        context.fillPath()
    }

    func text(
        _ string: String,
        x: CGFloat,
        top: CGFloat,
        size: CGFloat,
        weight: NSFont.Weight = .regular,
        color: NSColor
    ) {
        let font = NSFont.systemFont(ofSize: size, weight: weight)
        let attributes: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: color,
        ]
        let attributed = NSAttributedString(string: string, attributes: attributes)
        let bounds = attributed.size()
        attributed.draw(at: CGPoint(x: x, y: CGFloat(height) - top - bounds.height))
    }

    func png() -> Data {
        guard let image = context.makeImage() else {
            fatalError("render-screens: could not snapshot bitmap context")
        }
        let data = NSMutableData()
        guard
            let destination = CGImageDestinationCreateWithData(
                data, UTType.png.identifier as CFString, 1, nil
            )
        else {
            fatalError("render-screens: could not create PNG destination")
        }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else {
            fatalError("render-screens: could not encode PNG")
        }
        return data as Data
    }
}

func rgb(_ r: Int, _ g: Int, _ b: Int) -> NSColor {
    NSColor(srgbRed: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: 1)
}

let specs: [ScreenSpec] = [
    ScreenSpec(
        name: "desktop-640x400.png",
        width: 640,
        height: 400,
        expected: ["Finder", "Settings", "Настройки"],
        draw: { c in
            c.rect(0, 0, 640, 400, rgb(32, 40, 58))
            c.rect(0, 0, 640, 26, rgb(20, 24, 34))
            c.text("Finder", x: 18, top: 3, size: 17, weight: .semibold, color: rgb(236, 240, 248))
            c.text("9:41", x: 580, top: 3, size: 17, weight: .regular, color: rgb(236, 240, 248))
            // Three app icons with labels underneath.
            c.roundedRect(70, 110, 92, 92, radius: 16, rgb(62, 126, 214))
            c.text("Finder", x: 86, top: 214, size: 22, weight: .medium, color: rgb(240, 244, 250))
            c.roundedRect(274, 110, 92, 92, radius: 16, rgb(96, 102, 116))
            c.text("Settings", x: 280, top: 214, size: 22, weight: .medium, color: rgb(240, 244, 250))
            c.roundedRect(478, 110, 92, 92, radius: 16, rgb(214, 168, 70))
            c.text("Настройки", x: 476, top: 214, size: 22, weight: .medium, color: rgb(240, 244, 250))
        }
    ),
    ScreenSpec(
        name: "settings-640x400.png",
        width: 640,
        height: 400,
        expected: ["Settings", "Dark Mode", "Отключить", "Turn On"],
        draw: { c in
            c.rect(0, 0, 640, 400, rgb(236, 239, 244))
            c.rect(0, 0, 640, 36, rgb(210, 216, 226))
            c.text("Settings", x: 20, top: 6, size: 20, weight: .semibold, color: rgb(28, 32, 40))
            c.rect(24, 62, 592, 1, rgb(190, 196, 208))
            c.text("Appearance", x: 42, top: 84, size: 26, weight: .bold, color: rgb(24, 28, 36))
            c.text("Dark Mode", x: 42, top: 142, size: 24, weight: .medium, color: rgb(24, 28, 36))
            // Toggle switch, off: grey track with white knob on the left.
            c.roundedRect(520, 136, 76, 40, radius: 20, rgb(150, 158, 172))
            c.roundedRect(524, 140, 32, 32, radius: 16, rgb(248, 250, 254))
            c.text("Отключить", x: 42, top: 190, size: 22, weight: .regular, color: rgb(40, 46, 58))
            c.roundedRect(42, 262, 168, 52, radius: 10, rgb(44, 118, 214))
            c.text("Turn On", x: 82, top: 274, size: 24, weight: .semibold, color: rgb(248, 250, 254))
        }
    ),
    ScreenSpec(
        name: "confirm-640x400.png",
        width: 640,
        height: 400,
        expected: ["Delete", "Удалить", "Отмена", "cannot be undone"],
        draw: { c in
            c.rect(0, 0, 640, 400, rgb(54, 58, 68))
            c.rect(110, 72, 420, 256, rgb(34, 38, 48))
            c.rect(110, 72, 420, 52, rgb(168, 44, 44))
            c.text("Delete file?", x: 136, top: 84, size: 26, weight: .bold, color: rgb(250, 246, 246))
            c.text("This action cannot be undone.", x: 136, top: 152, size: 22, weight: .regular, color: rgb(236, 240, 248))
            c.text("Файл будет удалён навсегда.", x: 136, top: 190, size: 22, weight: .regular, color: rgb(236, 240, 248))
            c.roundedRect(136, 262, 156, 50, radius: 10, rgb(200, 48, 48))
            c.text("Удалить", x: 172, top: 274, size: 24, weight: .bold, color: rgb(250, 246, 246))
            c.roundedRect(318, 262, 156, 50, radius: 10, rgb(98, 106, 122))
            c.text("Отмена", x: 362, top: 274, size: 24, weight: .medium, color: rgb(250, 246, 246))
        }
    ),
    ScreenSpec(
        name: "dense-1280x800.png",
        width: 1280,
        height: 800,
        expected: [
            "System Settings",
            "Appearance",
            "Dark Mode",
            "Language & Region",
            "Notifications",
            "Privacy & Security",
            "Настройки системы",
            "Основной язык",
            "Обновление ПО",
            "Конфиденциальность",
            "Wi-Fi",
            "Bluetooth",
            "Sound",
            "Display",
            "Keyboard",
            "Storage",
            "Память",
            "Экран",
            "Клавиатура",
            "Уведомления",
        ],
        draw: { c in
            c.rect(0, 0, 1280, 800, rgb(240, 242, 247))
            c.rect(0, 0, 1280, 44, rgb(212, 218, 228))
            c.text("System Settings", x: 28, top: 8, size: 24, weight: .bold, color: rgb(24, 28, 36))
            c.text("Настройки системы", x: 250, top: 10, size: 22, weight: .medium, color: rgb(40, 46, 58))
            c.rect(0, 44, 320, 756, rgb(226, 230, 238))
            let sidebar = [
                "Wi-Fi",
                "Bluetooth",
                "Appearance",
                "Notifications",
                "Sound",
                "Display",
                "Keyboard",
                "Language & Region",
                "Privacy & Security",
                "Обновление ПО",
            ]
            for (i, label) in sidebar.enumerated() {
                let top = CGFloat(72 + i * 48)
                if label == "Appearance" {
                    c.roundedRect(16, top - 6, 288, 40, radius: 8, rgb(44, 118, 214))
                    c.text(label, x: 40, top: top, size: 22, weight: .semibold, color: rgb(248, 250, 254))
                } else {
                    c.text(label, x: 40, top: top, size: 22, weight: .regular, color: rgb(34, 40, 52))
                }
            }
            c.text("Appearance", x: 360, top: 78, size: 30, weight: .bold, color: rgb(20, 24, 32))
            let rows = [
                ("Dark Mode", "Тёмное оформление"),
                ("Accent colour", "Цвет акцента"),
                ("Display", "Экран"),
                ("Sidebar icons", "Значки боковой панели"),
                ("Keyboard", "Клавиатура"),
                ("Storage", "Память"),
                ("Основной язык", "Russian (Русский)"),
                ("Уведомления", "Notifications"),
                ("Конфиденциальность", "Privacy & Security"),
                ("Sound", "Звук"),
                ("Bluetooth", "Bluetooth"),
                ("Wi-Fi", "Wi-Fi"),
                ("Обновление ПО", "Software Update"),
                ("Конфигурация", "Configuration"),
                ("Помощь", "Help"),
            ]
            for (i, row) in rows.enumerated() {
                let top = CGFloat(142 + i * 42)
                c.rect(360, top - 6, 880, 1, rgb(206, 212, 224))
                c.text(row.0, x: 376, top: top, size: 22, weight: .medium, color: rgb(26, 30, 40))
                c.text(row.1, x: 760, top: top + 1, size: 20, weight: .regular, color: rgb(86, 94, 110))
            }
        }
    ),
]

func main() {
    let args = Array(CommandLine.arguments.dropFirst())
    let outDir: URL
    if let arg = args.first {
        outDir = URL(fileURLWithPath: arg, isDirectory: true)
    } else {
        outDir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true)
            .appendingPathComponent("fixtures", isDirectory: true)
    }
    try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

    var manifest: [String: Any] = [:]
    for spec in specs {
        let canvas = Canvas(width: spec.width, height: spec.height)
        spec.draw(canvas)
        let data = canvas.png()
        let url = outDir.appendingPathComponent(spec.name)
        do {
            try data.write(to: url)
        } catch {
            FileHandle.standardError.write(Data("render-screens: write failed: \(error)\n".utf8))
            exit(1)
        }
        let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        manifest[spec.name] = [
            "width": spec.width,
            "height": spec.height,
            "bytes": data.count,
            "sha256": digest,
            "expected": spec.expected,
        ]
    }
    let manifestData = try! JSONSerialization.data(withJSONObject: manifest, options: [.prettyPrinted, .sortedKeys])
    try! manifestData.write(to: outDir.appendingPathComponent("manifest.json"))
    print("render-screens: wrote \(specs.count) screens to \(outDir.path)")
}

main()
