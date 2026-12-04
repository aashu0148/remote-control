import AppKit
import CoreGraphics
import Foundation

func renderIcon(size: Int, outPath: String) {
    let s = CGFloat(size)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: size,
        height: size,
        bitsPerComponent: 8,
        bytesPerRow: size * 4,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { exit(1) }

    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.interpolationQuality = .high

    // Apple HIG macOS icon grid inset (~9.8% margin around squircle)
    let inset = s * 0.095
    let rect = CGRect(x: inset, y: inset, width: s - inset * 2, height: s - inset * 2)
    let cornerRadius = rect.width * 0.225
    let squircle = CGPath(roundedRect: rect, cornerWidth: cornerRadius, cornerHeight: cornerRadius, transform: nil)

    // Drop shadow behind squircle
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -s * 0.018), blur: s * 0.04, color: CGColor(red: 0, green: 0, blue: 0, alpha: 0.45))
    ctx.setFillColor(CGColor(red: 0.06, green: 0.09, blue: 0.15, alpha: 1))
    ctx.addPath(squircle)
    ctx.fillPath()
    ctx.restoreGState()

    // Clip to squircle for internal gradients & artwork
    ctx.saveGState()
    ctx.addPath(squircle)
    ctx.clip()

    // Rich midnight obsidian gradient
    let bgColors = [
        CGColor(red: 0.11, green: 0.16, blue: 0.26, alpha: 1.0),
        CGColor(red: 0.04, green: 0.06, blue: 0.11, alpha: 1.0),
    ] as CFArray
    if let grad = CGGradient(colorsSpace: colorSpace, colors: bgColors, locations: [0.0, 1.0]) {
        ctx.drawLinearGradient(grad, start: CGPoint(x: s * 0.5, y: rect.maxY), end: CGPoint(x: s * 0.5, y: rect.minY), options: [])
    }

    // Soft emerald radial glow at center
    let center = CGPoint(x: s * 0.5, y: s * 0.5)
    let glowColors = [
        CGColor(red: 0.06, green: 0.78, blue: 0.55, alpha: 0.36),
        CGColor(red: 0.06, green: 0.72, blue: 0.50, alpha: 0.10),
        CGColor(red: 0.06, green: 0.72, blue: 0.50, alpha: 0.0),
    ] as CFArray
    if let glow = CGGradient(colorsSpace: colorSpace, colors: glowColors, locations: [0.0, 0.5, 1.0]) {
        ctx.drawRadialGradient(glow, startCenter: center, startRadius: 0, endCenter: center, endRadius: rect.width * 0.48, options: [])
    }

    // Subtle concentric technical orbit ring
    ctx.setStrokeColor(CGColor(red: 0.20, green: 0.85, blue: 0.62, alpha: 0.22))
    ctx.setLineWidth(s * 0.008)
    let outerR = rect.width * 0.345
    ctx.strokeEllipse(in: CGRect(x: center.x - outerR, y: center.y - outerR, width: outerR * 2, height: outerR * 2))

    // Four precision cardinal ticks
    ctx.setStrokeColor(CGColor(red: 0.35, green: 0.92, blue: 0.72, alpha: 0.55))
    ctx.setLineWidth(s * 0.014)
    ctx.setLineCap(.round)
    let tickIn = rect.width * 0.31
    let tickOut = rect.width * 0.375
    for angle in [0.0, Double.pi / 2, Double.pi, 3 * Double.pi / 2] {
        let ca = CGFloat(cos(angle))
        let sa = CGFloat(sin(angle))
        ctx.move(to: CGPoint(x: center.x + ca * tickIn, y: center.y + sa * tickIn))
        ctx.addLine(to: CGPoint(x: center.x + ca * tickOut, y: center.y + sa * tickOut))
        ctx.strokePath()
    }

    // Primary emerald operator ring
    let ringR = rect.width * 0.225
    ctx.saveGState()
    ctx.setShadow(offset: .zero, blur: s * 0.035, color: CGColor(red: 0.06, green: 0.85, blue: 0.56, alpha: 0.75))
    ctx.setStrokeColor(CGColor(red: 0.12, green: 0.84, blue: 0.58, alpha: 1.0))
    ctx.setLineWidth(s * 0.048)
    ctx.strokeEllipse(in: CGRect(x: center.x - ringR, y: center.y - ringR, width: ringR * 2, height: ringR * 2))
    ctx.restoreGState()

    // Glowing inner core beacon (bright mint-emerald to pure white center)
    let coreR = rect.width * 0.092
    let coreColors = [
        CGColor(red: 0.85, green: 1.0, blue: 0.94, alpha: 1.0),
        CGColor(red: 0.20, green: 0.90, blue: 0.64, alpha: 1.0),
    ] as CFArray
    if let coreGrad = CGGradient(colorsSpace: colorSpace, colors: coreColors, locations: [0.0, 1.0]) {
        ctx.saveGState()
        ctx.addEllipse(in: CGRect(x: center.x - coreR, y: center.y - coreR, width: coreR * 2, height: coreR * 2))
        ctx.clip()
        ctx.drawRadialGradient(
            coreGrad,
            startCenter: CGPoint(x: center.x - coreR * 0.22, y: center.y + coreR * 0.22),
            startRadius: 0,
            endCenter: center,
            endRadius: coreR,
            options: []
        )
        ctx.restoreGState()
    }

    // Crisp top specular rim inside squircle
    ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: 0.16))
    ctx.setLineWidth(s * 0.012)
    ctx.addPath(squircle)
    ctx.strokePath()

    ctx.restoreGState()

    guard let cgImage = ctx.makeImage() else { exit(1) }
    let rep = NSBitmapImageRep(cgImage: cgImage)
    guard let pngData = rep.representation(using: .png, properties: [:]) else { exit(1) }
    try? pngData.write(to: URL(fileURLWithPath: outPath))
}

let args = CommandLine.arguments
if args.count < 3, let sz = Int(args.count >= 2 ? args[1] : "") {
    _ = sz
    exit(1)
}
guard args.count >= 3, let size = Int(args[1]) else {
    fputs("Usage: GenerateIcon <size> <out-png-path>\n", stderr)
    exit(1)
}
renderIcon(size: size, outPath: args[2])
