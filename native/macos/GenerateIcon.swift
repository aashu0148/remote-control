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
        CGColor(red: 0.06, green: 0.78, blue: 0.55, alpha: 0.34),
        CGColor(red: 0.06, green: 0.72, blue: 0.50, alpha: 0.10),
        CGColor(red: 0.06, green: 0.72, blue: 0.50, alpha: 0.0),
    ] as CFArray
    if let glow = CGGradient(colorsSpace: colorSpace, colors: glowColors, locations: [0.0, 0.55, 1.0]) {
        ctx.drawRadialGradient(glow, startCenter: center, startRadius: 0, endCenter: center, endRadius: rect.width * 0.50, options: [])
    }

    // Helper to map the 18x18 menu bar curvy ribbon coordinate space into the squircle
    let pad = rect.width * 0.17
    let innerOriginX = rect.minX + pad
    let innerOriginY = rect.minY + pad
    let innerSize = rect.width - pad * 2
    func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
        CGPoint(x: innerOriginX + (x / 18.0) * innerSize, y: innerOriginY + (y / 18.0) * innerSize)
    }

    // Secondary harmonizing curve (soft mint)
    ctx.saveGState()
    ctx.setShadow(offset: .zero, blur: s * 0.03, color: CGColor(red: 0.10, green: 0.86, blue: 0.58, alpha: 0.45))
    ctx.setStrokeColor(CGColor(red: 0.25, green: 0.88, blue: 0.66, alpha: 0.52))
    ctx.setLineWidth(innerSize * 0.078)
    ctx.setLineCap(.round)
    ctx.setLineJoin(.round)
    ctx.move(to: pt(4.2, 6.0))
    ctx.addCurve(to: pt(13.8, 12.0), control1: pt(7.4, 3.8), control2: pt(10.6, 14.2))
    ctx.strokePath()
    ctx.restoreGState()

    // Primary smooth S-ribbon curve (vibrant emerald-mint with luminous glow)
    ctx.saveGState()
    ctx.setShadow(offset: .zero, blur: s * 0.045, color: CGColor(red: 0.12, green: 0.90, blue: 0.62, alpha: 0.80))
    ctx.setStrokeColor(CGColor(red: 0.20, green: 0.88, blue: 0.63, alpha: 1.0))
    ctx.setLineWidth(innerSize * 0.128)
    ctx.setLineCap(.round)
    ctx.setLineJoin(.round)
    ctx.move(to: pt(2.6, 12.4))
    ctx.addCurve(to: pt(15.4, 5.6), control1: pt(7.4, 16.4), control2: pt(10.6, 1.6))
    ctx.strokePath()
    ctx.restoreGState()

    // Crisp bright highlight core along the primary curve
    ctx.saveGState()
    ctx.setStrokeColor(CGColor(red: 0.78, green: 1.0, blue: 0.92, alpha: 0.88))
    ctx.setLineWidth(innerSize * 0.038)
    ctx.setLineCap(.round)
    ctx.setLineJoin(.round)
    ctx.move(to: pt(2.6, 12.4))
    ctx.addCurve(to: pt(15.4, 5.6), control1: pt(7.4, 16.4), control2: pt(10.6, 1.6))
    ctx.strokePath()
    ctx.restoreGState()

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
