// RDP backend — wraps FreeRDP's client C API (a from-source build, see
// scripts/build-freerdp.sh and the README's "RDP dependency licensing"
// section for why; targets FreeRDP 3.x's settings-accessor API — see the
// README if the vendored version differs and struct-field-style 2.x calls
// are needed instead).
//
// Threading model:
// - Start() launches one detached worker thread that owns the `freerdp*`
//   instance for its whole life: it connects, pumps events, sends input and
//   resize requests, and frees the instance. The only other call made with
//   that instance is freerdp_abort_connect_context from Stop() (FreeRDP's
//   cross-thread cancel), made under instanceMutex_ so the worker can't free
//   the instance underneath it.
// - The worker holds a shared_ptr to this backend, so the object outlives the
//   DisplaySession/view that created it until the worker has torn down.
//   Nothing ever join()s: Stop() asks the worker to stop (flag + trust gate +
//   FreeRDP abort event) and returns at once, so the Electron main thread
//   never blocks on a connect to an unreachable host.
// - Input (InputSink's methods and SendCtrlAltDel) may be called from
//   any thread: it is queued under inputMutex_ and the worker, woken through
//   a WinPR event, sends it. Input is dropped unless the session is connected
//   and not stopping.
// - Frame/status/certificate callbacks run on the worker thread and never
//   after Stop() has been called.
#pragma once

#include <atomic>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <string>

#include "display_types.h"
#include "input_sink.h"
#include "resize_controller.h"
#include "trust_gate.h"

struct rdp_freerdp;

namespace nexus {

struct RdpConnectOptions {
  std::string host;
  int port = 3389;
  std::string username;
  std::string password;
  std::string domain;  // optional — "DOMAIN\\user" split out, or blank
  DesktopSize desktop;  // requested in the connection settings, which every server honours
};

class RdpBackend : public InputSink, public std::enable_shared_from_this<RdpBackend> {
 public:
  RdpBackend();
  ~RdpBackend() override;

  RdpBackend(const RdpBackend&) = delete;
  RdpBackend& operator=(const RdpBackend&) = delete;

  // The backend must be owned by a std::shared_ptr (the worker keeps a
  // reference until it exits). Call at most once.
  void Start(const RdpConnectOptions& options, FrameCallback onFrame, DisplayStatusCallback onStatus,
             CertificateVerifyCallback onCertificateVerify, DesktopCallback onDesktop);

  // Called from FreeRDP's certificate hooks (the worker). Reports the
  // certificate through `ask` and blocks until ResolveCertificateTrust()
  // answers that prompt or Stop() rejects it, since FreeRDP needs a synchronous
  // accept/reject. No timeout otherwise, like an SSH host-key prompt.
  bool VerifyCertificate(const std::string& fingerprint, const CertificateVerifyCallback& ask);

  // Called from the main/JS thread with the answer to prompt `promptId`.
  // Returns false, changing nothing, if that prompt isn't the one waiting.
  bool ResolveCertificateTrust(uint32_t promptId, bool trusted);

  // Live desktop resize via the "disp" (MS-RDPEDISP) channel. Safe from any
  // thread: records the latest size; the worker applies it, debounced, and
  // reports what happened through DesktopCallback (see resize_controller.h).
  void RequestResize(const DesktopSize& desktop);

  // The "disp" channel came up (a DispClientContext*) or went away (nullptr),
  // and its capabilities arrived. Called on FreeRDP's channel thread.
  void SetDispChannel(void* disp);
  void SetDispReady(uint64_t maxArea);

  void SendPointerEvent(int x, int y, int buttonMask) override;
  void SendWheelEvent(int x, int y, int delta, bool horizontal) override;
  void SendKeyEvent(uint16_t keyCode, bool down) override;
  void SendFocusIn(bool capsLock) override;
  // Sends Ctrl+Alt+Del (the Secure Attention Sequence) as scancodes.
  void SendCtrlAltDel();

  // Asks the worker to stop: rejects a pending certificate prompt, aborts an
  // in-progress freerdp_connect(), ends the event loop. Never waits for the
  // worker. Idempotent and safe from any thread; no callbacks fire after it.
  void Stop();

  bool StopRequested() const { return stopRequested_.load(); }

 private:
  struct InputEvent {
    enum class Kind { Pointer, Wheel, Key, Focus };
    Kind kind = Kind::Pointer;
    int x = 0, y = 0, buttonMask = 0;
    int delta = 0;
    bool horizontal = false;
    bool capsLock = false;
    uint32_t scancode = 0;  // RDP scancode (MAKE_RDP_SCANCODE: low byte + KBDEXT flag)
    bool down = false;
  };

  void RunLoop(RdpConnectOptions options, FrameCallback onFrame, DisplayStatusCallback onStatus,
               CertificateVerifyCallback onCertificateVerify, DesktopCallback onDesktop);

  // Worker thread only. `freerdpInstance` is an opaque `freerdp*`.
  void PollResize(void* freerdpInstance, ResizeController& controller, const DesktopCallback& onDesktop);
  bool SendMonitorLayout(const DesktopSize& desktop);
  void DrainInput(void* freerdpInstance);
  void EnqueueInput(const InputEvent& event);
  void SetInputAccepted(bool accepted);

  // Guards instance_ between the worker (sets/clears it) and Stop() (aborts
  // through it). The worker clears it under this lock before freeing.
  std::mutex instanceMutex_;
  rdp_freerdp* instance_ = nullptr;  // opaque `freerdp*` — keeps <freerdp/freerdp.h> out of this header
  std::atomic<bool> stopRequested_{false};
  std::atomic<bool> started_{false};

  // Latest size asked for, written from RequestResize (any thread) and handed
  // to the worker's ResizeController by PollResize.
  std::mutex desktopMutex_;
  DesktopSize requestedDesktop_;

  // The "disp" channel, set from FreeRDP's channel thread and used by the
  // worker. Held under the lock while sending so it can't be freed meanwhile.
  std::mutex dispMutex_;
  void* disp_ = nullptr;     // opaque DispClientContext*
  bool dispReady_ = false;   // its capabilities arrived; the protocol allows no request before that
  uint64_t dispMaxArea_ = 0;
  uint64_t dispChannel_ = 0;  // counts channels, so the worker notices one replacing another between polls

  // Input queue: producers on any thread, drained by the worker. inputEvent_
  // is a WinPR event HANDLE (void* keeps winpr out of this header) that wakes
  // the worker's wait; created in the constructor, closed in the destructor.
  std::mutex inputMutex_;
  std::deque<InputEvent> inputQueue_;
  bool inputAccepted_ = false;  // only while connected; guarded by inputMutex_
  bool focused_ = false;        // the view got the keyboard, perhaps before input was accepted; same lock
  bool capsLock_ = false;       // its Caps Lock state then; same lock
  void* inputEvent_ = nullptr;
  int lastButtonMask_ = 0;  // worker only: last pointer button state sent, to emit releases

  TrustGate trustGate_;
};

}  // namespace nexus
