#import <Carbon/Carbon.h>
#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>

#include "display_session.h"

#include <cstring>
#include <mutex>
#include <vector>

#include "input_state.h"
#include "view_geometry.h"

// ── NexusDisplayNSView ───────────────────────────────────────────────────
// A layer-backed NSView that draws whatever BGRA32 framebuffer the protocol
// backend last handed it, and forwards real Cocoa mouse/keyboard events to
// the backend. Making this view the window's first responder for its bounds
// is what gets us native input handling for free — no synthetic event relay
// from the Electron renderer.
//
// The frame sits in its own sublayer, placed by FitFrame (view_geometry.h);
// pointer positions go back through the same rectangle. The rectangle always
// belongs to the frame on screen, so a click lands on what the user sees even
// while the server is still changing its desktop size.
@interface NexusDisplayNSView : NSView
// Holds a reference to the backend's input side. Cleared synchronously (on
// the main thread, where every Cocoa event handler below also runs) before
// the session drops the backend, so input can never reach a freed object;
// and because it's a shared_ptr, even a late event finds a live backend that
// simply drops input once stopped.
- (void)setInputSink:(std::shared_ptr<nexus::InputSink>)sink;
- (void)presentFrame:(NSData*)pixels width:(int)width height:(int)height;
// Releases every key and mouse button the remote side thinks is down.
- (void)releaseInput;
@end

@implementation NexusDisplayNSView {
  CALayer* _frameLayer;
  NSTrackingArea* _trackingArea;
  int _frameWidth;
  int _frameHeight;
  nexus::ContentRect _content;
  std::shared_ptr<nexus::InputSink> _input;
  nexus::KeyState _keys;
  nexus::WheelAccumulator _wheelX;
  nexus::WheelAccumulator _wheelY;
  int _buttons;
  nexus::FramePoint _lastPoint;
}

- (instancetype)initWithFrame:(NSRect)frameRect {
  self = [super initWithFrame:frameRect];
  if (self) {
    self.wantsLayer = YES;
    self.layer.backgroundColor = [NSColor blackColor].CGColor;
    self.layer.masksToBounds = YES;
    // Follows the window during a live resize, until the renderer reports the exact bounds.
    self.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    _frameLayer = [CALayer layer];
    _frameLayer.contentsGravity = kCAGravityResize;
    _frameLayer.opaque = YES;
    [self.layer addSublayer:_frameLayer];
  }
  return self;
}

- (void)dealloc {
  [[NSNotificationCenter defaultCenter] removeObserver:self];
}

- (void)setInputSink:(std::shared_ptr<nexus::InputSink>)sink {
  _input = std::move(sink);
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
  if (!image) return;

  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  _frameLayer.contents = (__bridge id)image;
  if (width != _frameWidth || height != _frameHeight) {
    _frameWidth = width;
    _frameHeight = height;
    [self placeFrame];
  }
  [CATransaction commit];
  CGImageRelease(image);
}

- (void)placeFrame {
  CGFloat backing = self.window ? self.window.backingScaleFactor : 1;
  NSSize size = self.bounds.size;
  _content = nexus::FitFrame(size.width, size.height, _frameWidth, _frameHeight, backing);
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  // _content is measured from the top; this view's layer from the bottom.
  _frameLayer.frame =
      CGRectMake(_content.x, size.height - _content.y - _content.height, _content.width, _content.height);
  _frameLayer.magnificationFilter =
      nexus::IsWholePixelScale(_content, backing) ? kCAFilterNearest : kCAFilterLinear;
  [CATransaction commit];
}

- (void)setFrameSize:(NSSize)size {
  [super setFrameSize:size];
  [self placeFrame];
}

- (void)viewDidChangeBackingProperties {
  [super viewDidChangeBackingProperties];
  [self placeFrame];
}

// ── Keyboard focus ─────────────────────────────────────────────────────

- (BOOL)acceptsFirstResponder {
  return YES;
}

- (BOOL)becomeFirstResponder {
  if (self.window.isKeyWindow) [self sendFocusIn];
  return YES;
}

- (BOOL)resignFirstResponder {
  [self releaseInput];
  return YES;
}

- (void)viewWillMoveToWindow:(NSWindow*)window {
  [super viewWillMoveToWindow:window];
  NSNotificationCenter* center = [NSNotificationCenter defaultCenter];
  [center removeObserver:self];
  if (!window) return;
  [center addObserver:self
             selector:@selector(windowDidBecomeKey:)
                 name:NSWindowDidBecomeKeyNotification
               object:window];
  [center addObserver:self
             selector:@selector(windowDidResignKey:)
                 name:NSWindowDidResignKeyNotification
               object:window];
}

- (void)viewDidMoveToWindow {
  [super viewDidMoveToWindow];
  [self placeFrame];  // the new window may be on a display with another backing scale
}

- (void)windowDidBecomeKey:(NSNotification*)notification {
  if (self.window.firstResponder == self) [self sendFocusIn];
}

- (void)windowDidResignKey:(NSNotification*)notification {
  [self releaseInput];
}

- (void)sendFocusIn {
  if (_input) _input->SendFocusIn(([NSEvent modifierFlags] & NSEventModifierFlagCapsLock) != 0);
}

- (void)sendKeys:(const std::vector<nexus::KeyChange>&)changes {
  if (!_input) return;
  for (const auto& change : changes) _input->SendKeyEvent(change.keyCode, change.down);
}

- (void)releaseInput {
  [self sendKeys:_keys.ReleaseAll()];
  if (_buttons != 0) {
    _buttons = 0;
    if (_input) _input->SendPointerEvent(_lastPoint.x, _lastPoint.y, 0);
  }
  _wheelX.Reset();
  _wheelY.Reset();
}

// ── Pointer ────────────────────────────────────────────────────────────

- (void)updateTrackingAreas {
  [super updateTrackingAreas];
  if (_trackingArea) return;  // NSTrackingInVisibleRect keeps it the size of the view
  _trackingArea = [[NSTrackingArea alloc]
      initWithRect:NSZeroRect
           options:NSTrackingMouseMoved | NSTrackingActiveInKeyWindow | NSTrackingInVisibleRect
             owner:self
          userInfo:nil];
  [self addTrackingArea:_trackingArea];
}

- (void)resetCursorRects {
  [self addCursorRect:self.bounds cursor:[NSCursor arrowCursor]];
}

- (nexus::FramePoint)framePointFor:(NSEvent*)event {
  NSPoint p = [self convertPoint:event.locationInWindow fromView:nil];
  // Cocoa's origin is bottom-left; the frame's is top-left.
  return nexus::MapToFrame(_content, _frameWidth, _frameHeight, p.x, self.bounds.size.height - p.y);
}

- (void)pointerMoved:(NSEvent*)event {
  nexus::FramePoint point = [self framePointFor:event];
  // Outside the picture only a drag that began inside it goes on, along the edge.
  if (!_input || (!point.inside && _buttons == 0)) return;
  _lastPoint = point;
  _input->SendPointerEvent(point.x, point.y, _buttons);
}

- (void)button:(int)mask down:(BOOL)down event:(NSEvent*)event {
  if (down) {
    if (self.window.firstResponder != self) [self.window makeFirstResponder:self];
    [self syncModifiers:event];
  }
  nexus::FramePoint point = [self framePointFor:event];
  if (!_input || (down ? !point.inside : !(_buttons & mask))) return;
  _buttons = down ? (_buttons | mask) : (_buttons & ~mask);
  _lastPoint = point;
  _input->SendPointerEvent(point.x, point.y, _buttons);
}

- (void)mouseMoved:(NSEvent*)event { [self pointerMoved:event]; }
- (void)mouseDragged:(NSEvent*)event { [self pointerMoved:event]; }
- (void)rightMouseDragged:(NSEvent*)event { [self pointerMoved:event]; }
- (void)otherMouseDragged:(NSEvent*)event { [self pointerMoved:event]; }
- (void)mouseDown:(NSEvent*)event { [self button:1 down:YES event:event]; }
- (void)mouseUp:(NSEvent*)event { [self button:1 down:NO event:event]; }
- (void)rightMouseDown:(NSEvent*)event { [self button:2 down:YES event:event]; }
- (void)rightMouseUp:(NSEvent*)event { [self button:2 down:NO event:event]; }
- (void)otherMouseDown:(NSEvent*)event {
  if (event.buttonNumber == 2) [self button:4 down:YES event:event];
}
- (void)otherMouseUp:(NSEvent*)event {
  if (event.buttonNumber == 2) [self button:4 down:NO event:event];
}

- (void)scrollWheel:(NSEvent*)event {
  if (event.phase == NSEventPhaseBegan) {
    _wheelX.Reset();
    _wheelY.Reset();
  }
  nexus::FramePoint point = [self framePointFor:event];
  if (!_input || !point.inside) return;
  BOOL precise = event.hasPreciseScrollingDeltas;
  int vertical = _wheelY.Add(event.scrollingDeltaY, precise);
  int horizontal = _wheelX.Add(-event.scrollingDeltaX, precise);  // RDP counts to the right, macOS to the left
  if (vertical) _input->SendWheelEvent(point.x, point.y, vertical, false);
  if (horizontal) _input->SendWheelEvent(point.x, point.y, horizontal, true);
}

// ── Keyboard ───────────────────────────────────────────────────────────
// Physical key codes are sent, not characters. ⌘ stays with macOS and Nexus
// (menus, ⌘Tab): keys pressed with it aren't forwarded, and pressing it lets
// go of everything held, since macOS sends no key-up while ⌘ is down.

- (void)syncModifiers:(NSEvent*)event {
  if (event.modifierFlags & NSEventModifierFlagCommand) [self sendKeys:_keys.ReleaseAll()];
  else [self sendKeys:_keys.SetModifiers(event.modifierFlags)];
}

- (uint16_t)keyCodeFor:(NSEvent*)event {
  // ISO keyboards report the key left of 1 and the one beside left Shift the
  // other way round from their positions on a PC keyboard.
  uint16_t code = event.keyCode;
  if ((code == kVK_ISO_Section || code == kVK_ANSI_Grave) && KBGetLayoutType(LMGetKbdType()) == kKeyboardISO) {
    return code == kVK_ISO_Section ? kVK_ANSI_Grave : kVK_ISO_Section;
  }
  return code;
}

- (void)keyDown:(NSEvent*)event {
  [self syncModifiers:event];
  if (event.modifierFlags & NSEventModifierFlagCommand) return;
  [self sendKeys:{_keys.KeyDown([self keyCodeFor:event])}];
}

- (void)keyUp:(NSEvent*)event {
  [self sendKeys:_keys.KeyUp([self keyCodeFor:event])];
}

- (void)flagsChanged:(NSEvent*)event {
  if (event.keyCode == kVK_CapsLock) {
    // One event per toggle, on or off: a full key press on the remote side.
    [self sendKeys:{{kVK_CapsLock, true}, {kVK_CapsLock, false}}];
    return;
  }
  [self syncModifiers:event];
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
                             const DisplayBounds& bounds, const DesktopSize& desktop,
                             std::function<void(bool, const std::string&)> onStatus,
                             CertificateVerifyCallback onCertificateVerify,
                             DesktopCallback onDesktop) {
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
  options.desktop = desktop;
  // Status/certificate/desktop callbacks are passed straight through: they're called
  // on the worker, and addon.mm's ThreadSafeFunction wrappers are what make
  // that safe.
  rdpBackend_->Start(options, onFrame, std::move(onStatus), std::move(onCertificateVerify),
                     std::move(onDesktop));
  return true;
}

bool DisplaySession::Attach(void* hostView, const DisplayBounds& bounds, const DesktopSize& desktop) {
  NSView* contentView = (__bridge NSView*)hostView;
  if (!view_ || !contentView) return false;
  if (view_.superview != contentView) {
    [view_ removeFromSuperview];
    [contentView addSubview:view_ positioned:NSWindowAbove relativeTo:nil];
  }
  PlaceView(bounds);
  if (rdpBackend_) rdpBackend_->RequestResize(desktop);
  return true;
}

bool DisplaySession::ReleaseFocus() {
  [view_ releaseInput];
  NSWindow* window = view_.window;
  if (!window || window.firstResponder != view_) return false;
  [window makeFirstResponder:nil];
  return true;
}

bool DisplaySession::Detach() {
  if (!view_) return false;
  bool hadFocus = ReleaseFocus();
  [view_ removeFromSuperview];
  return hadFocus;
}

bool DisplaySession::ResolveCertificateTrust(uint32_t promptId, bool trusted) {
  return rdpBackend_ && rdpBackend_->ResolveCertificateTrust(promptId, trusted);
}

void DisplaySession::Resize(const DisplayBounds& bounds, const DesktopSize& desktop) {
  if (!view_) return;
  PlaceView(bounds);
  if (rdpBackend_) rdpBackend_->RequestResize(desktop);
}

bool DisplaySession::SetVisible(bool visible, bool focus) {
  visible_ = visible;
  if (!view_) return false;
  // Give keyboard focus back to the window so the DOM overlay that caused
  // this (palette, dialog) can take it; main then focuses the web contents.
  bool hadFocus = !visible && ReleaseFocus();
  view_.hidden = !visible;
  if (visible && view_.superview) {
    [view_.superview addSubview:view_ positioned:NSWindowAbove relativeTo:nil];
  }
  if (visible && focus && view_.window.firstResponder != view_) [view_.window makeFirstResponder:view_];
  return hadFocus;
}

void DisplaySession::SendCtrlAltDel() {
  if (rdpBackend_) rdpBackend_->SendCtrlAltDel();
}

bool DisplaySession::Disconnect() {
  bool hadFocus = view_ && ReleaseFocus();
  // Order matters: cut the view's input link first (synchronously, on the
  // main thread where input events are delivered), then stop the backend
  // without waiting for its worker, then drop the view.
  if (view_) [view_ setInputSink:nullptr];
  if (rdpBackend_) {
    rdpBackend_->Stop();
    rdpBackend_.reset();  // the worker holds its own reference until it exits
  }
  if (view_) {
    [view_ removeFromSuperview];
    view_ = nil;
  }
  return hadFocus;
}

}  // namespace nexus
