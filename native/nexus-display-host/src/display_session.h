// Owns one embedded remote-desktop session: a native NSView (attached as a
// child of a BrowserWindow's content view) plus an RdpBackend driving pixels
// into it.
//
// Threading: every DisplaySession method runs on the main thread (Electron's
// main process runs JS on the Cocoa main thread, and addon.mm only calls in
// from JS). The backend runs its own worker (see rdp_backend.h). Frames hop
// from the worker to the main thread with dispatch_async, coalesced so a slow
// main thread only ever has one pending frame; status and certificate
// callbacks are called on the worker and are expected to be thread-safe
// (addon.mm routes them through Napi::ThreadSafeFunction).
//
// The view never keeps a raw pointer to the window's content view: it uses its
// own `superview` at the moment it needs one, so a closed window can't leave a
// dangling pointer behind.
#pragma once

#include <functional>
#include <memory>
#include <string>

#include "rdp_backend.h"

#ifdef __OBJC__
@class NexusDisplayNSView;
#endif

namespace nexus {

struct DisplayBounds {
  double x = 0, y = 0, width = 0, height = 0;
};

class DisplaySession {
 public:
  explicit DisplaySession(std::string sessionId);
  ~DisplaySession();

  DisplaySession(const DisplaySession&) = delete;
  DisplaySession& operator=(const DisplaySession&) = delete;

  // Creates the child view, attaches it to `hostView` (the NSView* from
  // BrowserWindow.getNativeWindowHandle()) at `bounds`, and starts the
  // protocol backend with a remote desktop of size `desktop`. The view scales
  // whatever size the server really shows to fit `bounds`.
  // `onStatus`/`onCertificateVerify`/`onDesktop` are called on the backend's worker thread. Returns false (after calling onStatus) on
  // invalid input.
  bool Connect(const std::string& protocol, const std::string& host, int port, const std::string& username,
               const std::string& secret, void* hostView, const DisplayBounds& bounds, const DesktopSize& desktop,
               std::function<void(bool connected, const std::string& message)> onStatus,
               CertificateVerifyCallback onCertificateVerify, DesktopCallback onDesktop);

  // Moves the live view into another window's content view (pop-out/return)
  // without touching the RDP connection. Returns false if there is no view.
  bool Attach(void* hostView, const DisplayBounds& bounds, const DesktopSize& desktop);

  // Removes the view from its window but keeps the connection running.
  // Returns whether the view had the keyboard, so the caller can hand it to the page.
  bool Detach();

  void Resize(const DisplayBounds& bounds, const DesktopSize& desktop);

  // Hides/shows the view (DOM overlays, hidden tabs). The connection and the
  // remote desktop size are unaffected. `focus` gives a shown view the
  // keyboard. Returns whether a hidden view had it, like Detach.
  bool SetVisible(bool visible, bool focus);

  void SendCtrlAltDel();

  // Answers a pending certificate-trust prompt — see RdpBackend::ResolveCertificateTrust.
  bool ResolveCertificateTrust(uint32_t promptId, bool trusted);

  // Stops the backend (without waiting for its worker), cuts the view's input
  // link synchronously, and removes/releases the view. Idempotent. Returns
  // whether the view had the keyboard, like Detach.
  bool Disconnect();

 private:
  void PlaceView(const DisplayBounds& bounds);
  // Releases held keys and gives up the keyboard; true if the view had it.
  bool ReleaseFocus();

  std::string sessionId_;
  bool visible_ = true;
#ifdef __OBJC__
  NexusDisplayNSView* view_ = nil;
#else
  void* view_ = nullptr;
#endif
  std::shared_ptr<RdpBackend> rdpBackend_;
};

}  // namespace nexus
