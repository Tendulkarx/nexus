#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>

#include "display_session.h"

#include <cstring>
#include <mutex>
#include <vector>

// ── NexusDisplayNSView ───────────────────────────────────────────────────
// A layer-backed NSView that draws whatever BGRA32 framebuffer the protocol
// backend last handed it, and forwards real Cocoa mouse/keyboard events to
// the backend. Making this view the window's first responder for its bounds
// is what gets us native input handling for free — no synthetic event relay
// from the Electron renderer.
@interface NexusDisplayNSView : NSView
// Holds a reference to the backend's input side. Cleared synchronously (on
// the main thread, where every Cocoa event handler below also runs) before
// the session drops the backend, so input can never reach a freed object;
// and because it's a shared_ptr, even a late event finds a live backend that
// simply drops input once stopped.
- (void)setInputSink:(std::shared_ptr<nexus::InputSink>)sink;
- (void)presentFrame:(NSData*)pixels width:(int)width height:(int)height;
@end

@implementation NexusDisplayNSView {
  CGImageRef _lastFrame;
  std::shared_ptr<nexus::InputSink> _input;
}

- (instancetype)initWithFrame:(NSRect)frameRect {
  self = [super initWithFrame:frameRect];
  if (self) {
    self.wantsLayer = YES;
    self.layer.backgroundColor = [NSColor blackColor].CGColor;
  }
  return self;
}

- (void)dealloc {
  if (_lastFrame) CGImageRelease(_lastFrame);
}

- (void)setInputSink:(std::shared_ptr<nexus::InputSink>)sink {
  _input = std::move(sink);
}

- (BOOL)acceptsFirstResponder {
  return YES;
}

- (void)presentFrame:(NSData*)pixels width:(int)width height:(int)height {
  // Main thread only. The data provider retains `pixels` for as long as
  // CoreAnimation needs it (it may read layer.contents after this returns).
  if (pixels.length < static_cast<NSUInteger>(width) * height * 4) return;
  CGDataProviderRef provider = CGDataProviderCreateWithCFData((__bridge CFDataRef)pixels);
  CGColorSpaceRef colorSpace = CGColorSpaceCreateDeviceRGB();
  CGImageRef image = CGImageCreate(width, height, 8, 32, static_cast<size_t>(width) * 4, colorSpace,
                                    kCGBitmapByteOrder32Little | kCGImageAlphaNoneSkipFirst, provider, nullptr, NO,
                                    kCGRenderingIntentDefault);
  CGDataProviderRelease(provider);
  CGColorSpaceRelease(colorSpace);

  if (_lastFrame) CGImageRelease(_lastFrame);
  _lastFrame = image;

  self.layer.contents = (__bridge id)image;
}

// ── Input forwarding ───────────────────────────────────────────────────
// Forwards basic mouse position/buttons + keyboard; a full mapping (modifier
// keys, keysym translation beyond ASCII, scroll wheel) is real follow-up
// work, flagged in the README.

- (void)mouseMoved:(NSEvent*)event {
  [self forwardMouse:event buttonMask:0];
}
- (void)mouseDragged:(NSEvent*)event {
  [self forwardMouse:event buttonMask:1];
}
- (void)mouseDown:(NSEvent*)event {
  [self.window makeFirstResponder:self];
  [self forwardMouse:event buttonMask:1];
}
- (void)mouseUp:(NSEvent*)event {
  [self forwardMouse:event buttonMask:0];
}

- (void)forwardMouse:(NSEvent*)event buttonMask:(int)buttonMask {
  std::shared_ptr<nexus::InputSink> input = _input;
  if (!input) return;
  NSPoint p = [self convertPoint:event.locationInWindow fromView:nil];
  // Cocoa's origin is bottom-left; RDP's is top-left.
  int x = static_cast<int>(p.x);
  int y = static_cast<int>(self.bounds.size.height - p.y);
  input->SendPointerEvent(x, y, buttonMask);
}

- (void)keyDown:(NSEvent*)event {
  std::shared_ptr<nexus::InputSink> input = _input;
  if (!input) return;
  NSString* chars = event.charactersIgnoringModifiers;
  if (chars.length > 0) input->SendKeyEvent(static_cast<uint32_t>([chars characterAtIndex:0]), true);
}
- (void)keyUp:(NSEvent*)event {
  std::shared_ptr<nexus::InputSink> input = _input;
  if (!input) return;
  NSString* chars = event.charactersIgnoringModifiers;
  if (chars.length > 0) input->SendKeyEvent(static_cast<uint32_t>([chars characterAtIndex:0]), false);
}

@end

namespace {

// The renderer reports bounds in web/CSS coordinates (origin top-left, y
// grows downward — same convention as getBoundingClientRect()). AppKit's
// NSView coordinates default to origin bottom-left, y grows upward. Convert
// using the content view's own height so the child view lands under the
// renderer's placeholder <div> regardless of window chrome/traffic-light
// inset.
NSRect ConvertWebBoundsToCocoa(NSView* contentView, const nexus::DisplayBounds& bounds) {
  CGFloat contentHeight = contentView.bounds.size.height;
  CGFloat cocoaY = contentHeight - bounds.y - bounds.height;
  return NSMakeRect(bounds.x, cocoaY, bounds.width, bounds.height);
}

// Latest-frame mailbox between the worker and the main thread: the worker
// overwrites the pending frame and schedules at most one main-queue block at
// a time, so a busy main thread drops intermediate frames instead of queueing
// a full-size copy of every one.
struct FrameMailbox {
  std::mutex mutex;
  std::vector<uint8_t> pixels;
  int width = 0;
  int height = 0;
  bool scheduled = false;
};

}  // namespace

// ── nexus::DisplaySession ─────────────────────────────────────────────────

namespace nexus {

DisplaySession::DisplaySession(std::string sessionId) : sessionId_(std::move(sessionId)) {}

DisplaySession::~DisplaySession() { Disconnect(); }

void DisplaySession::PlaceView(const DisplayBounds& bounds) {
  NSView* contentView = view_.superview;
  if (!contentView) return;
  view_.frame = ConvertWebBoundsToCocoa(contentView, bounds);
  // Re-assert topmost stacking — Electron can reinsert or re-layer its own
  // WebContentsView (e.g. on window resize), which would otherwise push our
  // view back behind the page. See Connect for why this is needed at all.
  [contentView addSubview:view_ positioned:NSWindowAbove relativeTo:nil];
}

bool DisplaySession::Connect(const std::string& protocol, const std::string& host, int port,
                             const std::string& username, const std::string& secret, void* hostView,
                             const DisplayBounds& bounds, std::function<void(bool, const std::string&)> onStatus,
                             std::function<void(const std::string&)> onCertificateVerify) {
  if (protocol != "rdp") {
    onStatus(false, "Unknown display protocol: " + protocol);
    return false;
  }
  if (view_ || rdpBackend_) {
    onStatus(false, "This Remote Desktop session is already running.");
    return false;
  }

  // Electron's BrowserWindow.getNativeWindowHandle() returns a Buffer whose
  // bytes are the native handle: on macOS this is an NSView* (the window's
  // content view), not an NSWindow* — see Electron's native_window_mac.mm.
  // JS just read it from a live window, so it's valid for this call; it is
  // not stored.
  NSView* contentView = (__bridge NSView*)hostView;
  if (!contentView) {
    onStatus(false, "No native window handle");
    return false;
  }

  view_ = [[NexusDisplayNSView alloc] initWithFrame:ConvertWebBoundsToCocoa(contentView, bounds)];
  // Electron's own WebContentsView (Chromium's compositor surface) is
  // already a subview of contentView by the time we get here, and on macOS
  // it's backed by an IOSurface/CALayer that composites above plain sibling
  // NSViews regardless of AppKit's normal "later-added subviews draw on
  // top" ordering — a plain addSubview: here was landing our view visually
  // *behind* the web page. Explicitly positioning above every existing
  // sibling (and giving the layer a high zPosition) makes it paint on top.
  [contentView addSubview:view_ positioned:NSWindowAbove relativeTo:nil];
  view_.layer.zPosition = 1000;
  view_.hidden = !visible_;

  __weak NexusDisplayNSView* weakView = view_;
  auto mailbox = std::make_shared<FrameMailbox>();
  auto onFrame = [weakView, mailbox](const uint8_t* bgra, int w, int h) {
    // Worker thread: stash the latest frame, schedule one main-queue present.
    if (w <= 0 || h <= 0) return;
    {
      std::lock_guard<std::mutex> lock(mailbox->mutex);
      mailbox->pixels.assign(bgra, bgra + (static_cast<size_t>(w) * h * 4));
      mailbox->width = w;
      mailbox->height = h;
      if (mailbox->scheduled) return;
      mailbox->scheduled = true;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
      auto* frame = new std::vector<uint8_t>();
      int fw, fh;
      {
        std::lock_guard<std::mutex> lock(mailbox->mutex);
        frame->swap(mailbox->pixels);
        fw = mailbox->width;
        fh = mailbox->height;
        mailbox->scheduled = false;
      }
      NexusDisplayNSView* view = weakView;  // nil once the session dropped the view
      if (!view || frame->empty()) {
        delete frame;
        return;
      }
      NSData* data = [[NSData alloc] initWithBytesNoCopy:frame->data()
                                                  length:frame->size()
                                             deallocator:^(void*, NSUInteger) {
                                               delete frame;
                                             }];
      [view presentFrame:data width:fw height:fh];
    });
  };

  rdpBackend_ = std::make_shared<RdpBackend>();
  [view_ setInputSink:rdpBackend_];
  RdpConnectOptions options;
  options.host = host;
  options.port = port;
  options.username = username;
  options.password = secret;
  // Status/certificate callbacks are passed straight through: they're called
  // on the worker, and addon.mm's ThreadSafeFunction wrappers are what make
  // that safe.
  rdpBackend_->Start(options, onFrame, std::move(onStatus), std::move(onCertificateVerify));
  return true;
}

bool DisplaySession::Attach(void* hostView, const DisplayBounds& bounds) {
  NSView* contentView = (__bridge NSView*)hostView;
  if (!view_ || !contentView) return false;
  if (view_.superview != contentView) {
    [view_ removeFromSuperview];
    [contentView addSubview:view_ positioned:NSWindowAbove relativeTo:nil];
  }
  PlaceView(bounds);
  if (rdpBackend_) rdpBackend_->RequestResize(static_cast<int>(bounds.width), static_cast<int>(bounds.height));
  return true;
}

void DisplaySession::Detach() {
  if (!view_) return;
  NSWindow* window = view_.window;
  if (window && window.firstResponder == view_) [window makeFirstResponder:nil];
  [view_ removeFromSuperview];
}

void DisplaySession::ResolveCertificateTrust(bool trusted) {
  if (rdpBackend_) rdpBackend_->ResolveCertificateTrust(trusted);
}

void DisplaySession::Resize(const DisplayBounds& bounds) {
  if (!view_) return;
  PlaceView(bounds);
  if (rdpBackend_) rdpBackend_->RequestResize(static_cast<int>(bounds.width), static_cast<int>(bounds.height));
}

void DisplaySession::SetVisible(bool visible) {
  visible_ = visible;
  if (!view_) return;
  if (!visible) {
    // Give keyboard focus back to the window so the DOM overlay that caused
    // this (palette, dialog) can take it; main then focuses the web contents.
    NSWindow* window = view_.window;
    if (window && window.firstResponder == view_) [window makeFirstResponder:nil];
  }
  view_.hidden = !visible;
  if (visible && view_.superview) {
    [view_.superview addSubview:view_ positioned:NSWindowAbove relativeTo:nil];
  }
}

void DisplaySession::SendCtrlAltDel() {
  if (rdpBackend_) rdpBackend_->SendCtrlAltDel();
}

void DisplaySession::Disconnect() {
  // Order matters: cut the view's input link first (synchronously, on the
  // main thread where input events are delivered), then stop the backend
  // without waiting for its worker, then drop the view.
  if (view_) [view_ setInputSink:nullptr];
  if (rdpBackend_) {
    rdpBackend_->Stop();
    rdpBackend_.reset();  // the worker holds its own reference until it exits
  }
  if (view_) {
    NSWindow* window = view_.window;
    if (window && window.firstResponder == view_) [window makeFirstResponder:nil];
    [view_ removeFromSuperview];
    view_ = nil;
  }
}

}  // namespace nexus
