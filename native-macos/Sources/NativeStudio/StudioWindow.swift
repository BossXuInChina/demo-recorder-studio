import AppKit
import WebKit

@MainActor
final class StudioWindow: NSWindow {
    var handleEscape: (() -> Bool)?
    var offscreen = false
    var qaKeyFocus = false
    // The QA window is offscreen but still needs WebKit's real paint and resize ticks.
    override var occlusionState: NSWindow.OcclusionState { offscreen ? .visible : super.occlusionState }
    override var canBecomeKey: Bool { !offscreen && super.canBecomeKey }
    override var canBecomeMain: Bool { !offscreen && super.canBecomeMain }
    override var isKeyWindow: Bool { (offscreen && qaKeyFocus) || super.isKeyWindow }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        offscreen ? frameRect : super.constrainFrameRect(frameRect,to:screen)
    }
    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown, event.keyCode == 53, handleEscape?() == true { return }
        super.sendEvent(event)
    }
}

final class FlippedStudioContent: NSView {
    override var isFlipped: Bool { true }
}

final class TitleDragArea: NSView {
    override var acceptsFirstResponder: Bool { false }
    override func mouseDown(with event: NSEvent) {
        if event.clickCount == 2 { window?.performZoom(nil) }
        else { window?.performDrag(with:event) }
    }
}

final class HostWebView: WKWebView {
    var receiveDrop: (([URL]) -> Void)?
    @discardableResult
    func receiveFiles(from pasteboard: NSPasteboard) -> Bool {
        let urls = pasteboard.readObjects(forClasses:[NSURL.self],
            options:[.urlReadingFileURLsOnly:true]) as? [URL] ?? []
        guard !urls.isEmpty, let receiveDrop else { return false }
        receiveDrop(urls)
        return true
    }
    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        receiveFiles(from:sender.draggingPasteboard) || super.performDragOperation(sender)
    }
}
