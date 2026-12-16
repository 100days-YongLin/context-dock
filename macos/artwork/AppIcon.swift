// From the repository root: xcrun swift macos/artwork/AppIcon.swift
import AppKit

func color(_ hex: Int, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(srgbRed: CGFloat(hex >> 16) / 255, green: CGFloat(hex >> 8 & 255) / 255,
            blue: CGFloat(hex & 255) / 255, alpha: alpha)
}

func drawIcon() {
    let plate = NSBezierPath(roundedRect: NSRect(x: 100, y: 100, width: 824, height: 824),
                             xRadius: 188, yRadius: 188)
    func shadow(_ blur: CGFloat, _ offset: CGFloat, _ opacity: CGFloat) {
        let s = NSShadow()
        s.shadowColor = color(0x001238, opacity)
        s.shadowBlurRadius = blur
        s.shadowOffset = NSSize(width: 0, height: -offset)
        s.set()
    }
    NSGraphicsContext.saveGraphicsState()
    shadow(24, 14, 0.32)
    color(0x152b99).setFill()
    plate.fill()
    NSGraphicsContext.restoreGraphicsState()
    NSGradient(colors: [color(0x41c6fc),color(0x1976ed),color(0x3241c2),color(0x251c73)])!
        .draw(in: plate, angle: -65)
    NSGraphicsContext.saveGraphicsState()
    plate.addClip()
    NSGradient(starting: color(0xc697ff, 0.55), ending: color(0x7917fa, 0))!
        .draw(fromCenter: NSPoint(x: 850, y: 140), radius: 0,
              toCenter: NSPoint(x: 850, y: 140), radius: 564, options: [])
    color(0xffffff, 0.25).setStroke()
    plate.lineWidth = 9
    plate.stroke()
    NSGraphicsContext.restoreGraphicsState()

    // The two branches meet at a single circular input, like the canvas glyph.
    NSGraphicsContext.saveGraphicsState()
    shadow(18, 12, 0.26)
    for direction: CGFloat in [-1, 1] {
        let wire = NSBezierPath()
        wire.move(to: NSPoint(x: 326, y: 512))
        wire.curve(to: NSPoint(x: 699, y: 512 + direction * 184),
                   controlPoint1: NSPoint(x: 504, y: 512),
                   controlPoint2: NSPoint(x: 520, y: 512 + direction * 184))
        wire.lineCapStyle = .round
        wire.lineWidth = 74
        color(direction > 0 ? 0xc4fcff : 0xc5caff).setStroke()
        wire.stroke()
    }
    func node(_ x: CGFloat, _ y: CGFloat, _ radius: CGFloat, _ inner: Int) {
        func circle(_ r: CGFloat) -> NSBezierPath {
            NSBezierPath(ovalIn: NSRect(x: x-r, y: y-r, width: 2*r, height: 2*r))
        }
        NSGraphicsContext.saveGraphicsState()
        shadow(13, 8, 0.24)
        NSColor.white.setFill()
        circle(radius).fill()
        NSGraphicsContext.restoreGraphicsState()
        NSGradient(starting: color(0xffffff), ending: color(0xe1efff))!.draw(in: circle(radius), angle: -90)
        NSGradient(starting: color(inner), ending: color(0x2444ba))!.draw(in: circle(radius*0.46), angle: 90)
    }
    NSGraphicsContext.restoreGraphicsState()
    node(698, 696, 104, 0x34e4ff)
    node(698, 328, 104, 0x9d83ff)
    node(334, 512, 125, 0x42b6ff)
}

let fm = FileManager.default
let directory = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".iconset")
try fm.createDirectory(at: directory, withIntermediateDirectories: false)
defer { try? fm.removeItem(at: directory) }
for points in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let side = points * scale
        let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side,
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0)!
        bitmap.size = NSSize(width: 1024, height: 1024)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
        drawIcon()
        NSGraphicsContext.restoreGraphicsState()
        let suffix = scale == 2 ? "@2x" : ""
        let file = directory.appendingPathComponent("icon_\(points)x\(points)\(suffix).png")
        try bitmap.representation(using: .png, properties: [:])!.write(to: file)
    }
}
let tool = Process()
tool.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
tool.arguments = ["-c", "icns", directory.path, "-o", "macos/MindFlow/AppIcon.icns"]
try tool.run()
tool.waitUntilExit()
if tool.terminationStatus != 0 { throw CocoaError(.fileWriteUnknown) }
