import XCTest
import ImageIO
import CoreGraphics
import UniformTypeIdentifiers
@testable import StudioCore

final class FramePipelineTests: XCTestCase {
    private var root: URL!
    private var frames: URL!
    private let id = UUID().uuidString.lowercased()

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("studio-frame-test-"+UUID().uuidString)
        frames = root.appendingPathComponent("访谈会话/\(id)/frames")
        try FileManager.default.createDirectory(at:frames,withIntermediateDirectories:true)
    }

    override func tearDownWithError() throws { try FileManager.default.removeItem(at:root) }

    private func png(_ width: Int, _ height: Int, red: CGFloat) throws -> Data {
        let ctx = try XCTUnwrap(CGContext(data:nil,width:width,height:height,bitsPerComponent:8,bytesPerRow:width*4,
                                           space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.noneSkipLast.rawValue))
        ctx.setFillColor(red:red,green:0.3,blue:0.3,alpha:1)
        ctx.fill(CGRect(x:0,y:0,width:width,height:height))
        let out = NSMutableData()
        let dest = try XCTUnwrap(CGImageDestinationCreateWithData(out,UTType.png.identifier as CFString,1,nil))
        CGImageDestinationAddImage(dest,try XCTUnwrap(ctx.makeImage()),nil)
        XCTAssertTrue(CGImageDestinationFinalize(dest))
        return out as Data
    }

    func testThumbnailAspectMemoryAndDiskCache() throws {
        let original = try png(900,450,red:1)
        try original.write(to:frames.appendingPathComponent("0.png"))
        let pipeline = FramePipeline(root:root)
        XCTAssertEqual(try pipeline.resource(id:id,index:0)?.data,original)
        let thumb = try XCTUnwrap(pipeline.resource(id:id,index:0,width:640))
        XCTAssertEqual(thumb.mime,"image/jpeg"); XCTAssertFalse(thumb.reconstructed)
        let src = try XCTUnwrap(CGImageSourceCreateWithData(thumb.data as CFData,nil))
        let img = try XCTUnwrap(CGImageSourceCreateImageAtIndex(src,0,nil))
        XCTAssertEqual(img.width,640); XCTAssertEqual(img.height,320)
        XCTAssertEqual(try pipeline.resource(id:id,index:0,width:640)?.data,thumb.data)
        let cache = root.appendingPathComponent(".native-thumbnails-v1")
        func hasPublishedThumbnail() -> Bool {
            (try? FileManager.default.contentsOfDirectory(atPath:cache.path).contains { $0.hasSuffix(".jpg") }) == true
        }
        let deadline = Date().addingTimeInterval(2)
        while !hasPublishedThumbnail() && Date() < deadline { Thread.sleep(forTimeInterval:0.01) }
        XCTAssertTrue(hasPublishedThumbnail())
        let anotherProcess = FramePipeline(root:root)
        XCTAssertEqual(try anotherProcess.resource(id:id,index:0,width:640)?.data,thumb.data)
    }

    func testReconstructedYieldsToOriginalAndDeletedSourceDropsOut() throws {
        let pipeline = FramePipeline(root:root)
        let reference = frames.appendingPathComponent("0.reconstructed.png"), original = frames.appendingPathComponent("0.png")
        try png(60,80,red:0).write(to:reference)
        XCTAssertEqual(try pipeline.resource(id:id,index:0)?.reconstructed,true)
        let live = try png(60,80,red:1)
        try live.write(to:original)
        let hit = try XCTUnwrap(pipeline.resource(id:id,index:0))
        XCTAssertEqual(hit.data,live); XCTAssertFalse(hit.reconstructed)
        try FileManager.default.removeItem(at:reference)
        try FileManager.default.removeItem(at:original)
        XCTAssertNil(try pipeline.resource(id:id,index:0))
    }

    func testDeletingASessionRemovesPersistedThumbnails() throws {
        try png(800,400,red:0.3).write(to:frames.appendingPathComponent("0.png"))
        let pipeline = FramePipeline(root:root)
        XCTAssertNotNil(try pipeline.resource(id:id,index:0,width:160))
        try FileManager.default.removeItem(at:frames.deletingLastPathComponent())
        pipeline.discard([id])
        let cache = root.appendingPathComponent(".native-thumbnails-v1")
        let left = (try? FileManager.default.contentsOfDirectory(atPath:cache.path)) ?? []
        XCTAssertFalse(left.contains { $0.hasPrefix(id) })
        XCTAssertNil(try pipeline.resource(id:id,index:0,width:160))
    }

    func testUnrecognizedIdentifiersBoundsAndLinksAreRejected() throws {
        let pipeline = FramePipeline(root:root)
        XCTAssertThrowsError(try pipeline.resource(id:"invalid",index:0))
        XCTAssertThrowsError(try pipeline.resource(id:id,index:30000))
        XCTAssertThrowsError(try pipeline.resource(id:id,index:1,width:0))
        let unrelated = root.appendingPathComponent("unrelated-file")
        try Data("outside".utf8).write(to:unrelated)
        try FileManager.default.createSymbolicLink(at:frames.appendingPathComponent("1.png"),withDestinationURL:unrelated)
        XCTAssertThrowsError(try pipeline.resource(id:id,index:1))
    }
}
