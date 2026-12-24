// 확장 아이콘 생성기 — 색 시안 전부를 design/icons/<이름>-512.png로,
// 채택안(applied)을 src/icons/icon<크기>.png와 design/icons/ios-app-icon-1024.png로 그린다.
//
// 실행 (repo 루트에서): swift design/icons/make-icons.swift
// 색을 바꾸려면 applied를 다른 시안 이름으로 고치고 다시 실행.
import AppKit

let applied = "blue-purple"
let extensionSizes = [16, 32, 64, 128, 256, 512]

// 이름, 그라디언트 밝은쪽/어두운쪽, "가" 글자색
let palettes: [(String, Int, Int, Int)] = [
  ("purple", 0x7C6CFF, 0x4338CA, 0x4338CA),
  ("blue", 0x4DA3FF, 0x1553D6, 0x1553D6),
  ("teal", 0x2CCFC0, 0x0B7A85, 0x0B7A85),
  ("green", 0x4CCB7A, 0x14804A, 0x14804A),
  ("coral", 0xFF8F6B, 0xE0405E, 0xD0344F),
  ("navy", 0x41597F, 0x141F38, 0x1B2A4A),
  ("blue-purple", 0x38B6FF, 0x6A35E0, 0x5230C4),
]

// 좌표계는 100x100
func c(_ h: Int, _ a: CGFloat = 1) -> NSColor {
  NSColor(srgbRed: CGFloat(h>>16&255)/255, green: CGFloat(h>>8&255)/255, blue: CGFloat(h&255)/255, alpha: a) }
func rr(_ x: CGFloat,_ y: CGFloat,_ w: CGFloat,_ h: CGFloat,_ r: CGFloat) -> NSBezierPath {
  NSBezierPath(roundedRect: NSRect(x:x,y:y,width:w,height:h), xRadius:r, yRadius:r) }
// 글리프 외곽선을 실제 bounds 기준으로 중앙 정렬
func glyph(_ s: String,_ cx: CGFloat,_ cy: CGFloat,_ height: CGFloat,_ color: NSColor,_ weight: String = "Bold") {
  let f = CTFontCreateWithName("AppleSDGothicNeo-\(weight)" as CFString, 100, nil)
  let line = CTLineCreateWithAttributedString(NSAttributedString(string: s, attributes: [.font: f]))
  let p = CGMutablePath()
  for run in CTLineGetGlyphRuns(line) as! [CTRun] {
    let rf = (CTRunGetAttributes(run) as NSDictionary)[kCTFontAttributeName] as! CTFont
    for i in 0..<CTRunGetGlyphCount(run) {
      var g = CGGlyph(); var pos = CGPoint()
      CTRunGetGlyphs(run, CFRange(location:i,length:1), &g); CTRunGetPositions(run, CFRange(location:i,length:1), &pos)
      if let gp = CTFontCreatePathForGlyph(rf, g, nil) { p.addPath(gp, transform: CGAffineTransform(translationX: pos.x, y: pos.y)) }
    } }
  let b = p.boundingBoxOfPath, k = height / b.height
  var t = CGAffineTransform(translationX: cx, y: cy).scaledBy(x: k, y: k).translatedBy(x: -b.midX, y: -b.midY)
  let ctx = NSGraphicsContext.current!.cgContext
  ctx.addPath(p.copy(using: &t)!); ctx.setFillColor(color.cgColor); ctx.fillPath()
}
func base(_ a: Int = 0x7C6CFF,_ b: Int = 0x4338CA) { NSGradient(starting: c(a), ending: c(b))!.draw(in: rr(2,2,96,96,23), angle: -60) }
// 몸통은 통통하고 끝은 뾰족한 별
func fatStar(_ cx: CGFloat,_ cy: CGFloat,_ r: CGFloat,_ alpha: CGFloat,_ fat: CGFloat) {
  let ctx = NSGraphicsContext.current!.cgContext, q = r, k = q*fat
  ctx.saveGState(); rr(2,2,96,96,23).addClip(); ctx.setAlpha(alpha); ctx.beginTransparencyLayer(auxiliaryInfo: nil)
  let p = NSBezierPath(); p.move(to: NSPoint(x:cx,y:cy+q))
  for (x,y,sx,sy) in [(q,0,1,1),(0,-q,1,-1),(-q,0,-1,-1),(0,q,-1,1)] as [(CGFloat,CGFloat,CGFloat,CGFloat)] {
    let m = NSPoint(x:cx+sx*k,y:cy+sy*k); p.curve(to: NSPoint(x:cx+x,y:cy+y), controlPoint1: m, controlPoint2: m) }
  p.close()
  NSColor.white.setFill(); p.fill()
  ctx.endTransparencyLayer(); ctx.restoreGState()
}
func mix(_ a: Int,_ b: Int,_ t: Double) -> Int {
  var r = 0; for sh in [16,8,0] { r |= Int((Double(a>>sh&255)*(1-t)+Double(b>>sh&255)*t).rounded())<<sh }; return r }
// 32px 이하는 카드와 글자를 키우고 작은 별을 뺀다 (16px 가독성)
func draw(_ px: Int,_ hi: Int,_ lo: Int,_ ink: Int) {
  base(hi,lo); motif(px, hi, lo, ink)
}
func motif(_ px: Int,_ hi: Int,_ lo: Int,_ ink: Int) {
  fatStar(76,78,19,0.45,0.25); if px > 32 { fatStar(20,24,12,0.34,0.25) }
  let card = c(mix(mix(hi,lo,0.25),0xFFFFFF,0.3)), halo = c(mix(hi,lo,0.72))
  if px <= 32 {
    rr(10,48,42,42,11).fillWith(card); glyph("A",29,71,26,.white,"Heavy")
    halo.setFill(); rr(30,6,64,64,17).fill()
    rr(34,10,56,56,13).fillWith(.white); glyph("가",62,38,43,c(ink),"Heavy")
  } else {
    rr(13,44,43,43,11).fillWith(card); glyph("A",33,67,22,.white,"Bold")
    halo.setFill(); rr(35,9,56,56,15).fill()
    rr(39,13,48,48,12).fillWith(.white); glyph("가",63,37,34,c(ink),"Heavy")
  } }
extension NSBezierPath { func fillWith(_ col: NSColor) { col.setFill(); fill() } }
func render(_ px: Int,_ hi: Int,_ lo: Int,_ ink: Int) -> NSBitmapImageRep {
  let r = NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:px,pixelsHigh:px,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
  NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep:r)
  NSGraphicsContext.current!.cgContext.scaleBy(x: CGFloat(px)/100, y: CGFloat(px)/100); draw(px, hi, lo, ink)
  NSGraphicsContext.restoreGraphicsState(); return r }
// iOS 앱 아이콘: 시스템이 모서리를 깎으므로 배경을 끝까지 채우고 알파 채널을 없앤다
func renderIOS(_ px: Int,_ hi: Int,_ lo: Int,_ ink: Int) -> NSBitmapImageRep {
  let ctx = CGContext(data: nil, width: px, height: px, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
  NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
  ctx.scaleBy(x: CGFloat(px)/100, y: CGFloat(px)/100)
  NSGradient(starting: c(hi), ending: c(lo))!.draw(in: NSRect(x:0,y:0,width:100,height:100), angle: -60)
  ctx.translateBy(x: 50, y: 50); ctx.scaleBy(x: 0.94, y: 0.94); ctx.translateBy(x: -50, y: -50) // 깎이는 모서리와 여유
  motif(px, hi, lo, ink)
  NSGraphicsContext.restoreGraphicsState(); return NSBitmapImageRep(cgImage: ctx.makeImage()!) }
func save(_ r: NSBitmapImageRep,_ path: String) {
  try! r.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: path)) }

for (name, hi, lo, ink) in palettes {
  save(render(512, hi, lo, ink), "design/icons/\(name)-512.png")
  if name == applied { save(renderIOS(1024, hi, lo, ink), "design/icons/ios-app-icon-1024.png") }
  if name == applied { for px in extensionSizes { save(render(px, hi, lo, ink), "src/icons/icon\(px).png") } }
}
