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
//   Nothing ever join()s: Stop() asks the worker to stop (flag + cv notify +
//   FreeRDP abort event) and returns at once, so the Electron main thread
//   never blocks on a connect to an unreachable host.
// - Input (SendPointerEvent/SendKeyEvent/SendCtrlAltDel) may be called from
//   any thread: it is queued under inputMutex_ and the worker, woken through
//   a WinPR event, sends it. Input is dropped unless the session is connected
//   and not stopping.
// - Frame/status/certificate callbacks run on the worker thread and never
//   after Stop() has been called.
#pragma once

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <string>

#include "display_types.h"
#include "input_sink.h"

struct rdp_freerdp;

namespace nexus {

struct RdpConnectOptions {
  std::string host;
  int port = 3389;
  std::string username;
  std::string password;
  std::string domain;  // optional — "DOMAIN\\user" split out, or blank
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
             CertificateVerifyCallback onCertificateVerify);

  // Called from NexusVerifyCertificateEx (the worker), after it has invoked
  // the CertificateVerifyCallback passed to Start(). Blocks the worker until
  // ResolveCertificateTrust() supplies the decision or Stop() is called
  // (which rejects), since FreeRDP needs a synchronous accept/reject from
  // VerifyCertificateEx. No timeout otherwise, like an SSH host-key prompt.
  bool AwaitCertificateTrust();

  // Called from the main/JS thread once the user has answered the prompt
  // raised by AwaitCertificateTrust. A no-op if nothing is pending.
  void ResolveCertificateTrust(bool trusted);

  // Live desktop resize via the "disp" (MS-RDPEDISP) channel. Safe from any
  // thread: records the latest size; the worker applies it, debounced.
  void RequestResize(int width, int height);

  void SendPointerEvent(int x, int y, int buttonMask) override;
  void SendKeyEvent(uint32_t scancode, bool down) override;
  // Sends Ctrl+Alt+Del (the Secure Attention Sequence) as scancodes.
  void SendCtrlAltDel();

  // Asks the worker to stop: rejects a pending certificate prompt, aborts an
  // in-progress freerdp_connect(), ends the event loop. Never waits for the
  // worker. Idempotent and safe from any thread; no callbacks fire after it.
  void Stop();

  bool StopRequested() const { return stopRequested_.load(); }

 private:
  struct InputEvent {
    enum class Kind { Pointer, Key };
    Kind kind = Kind::Pointer;
    int x = 0, y = 0, buttonMask = 0;
    uint32_t scancode = 0;  // RDP scancode (MAKE_RDP_SCANCODE: low byte + KBDEXT flag)
    bool down = false;
  };

  void RunLoop(RdpConnectOptions options, FrameCallback onFrame, DisplayStatusCallback onStatus,
               CertificateVerifyCallback onCertificateVerify);

  // Worker thread only. `freerdpInstance` is an opaque `freerdp*`.
  void MaybeApplyPendingResize(void* freerdpInstance);
  void DrainInput(void* freerdpInstance);
  void EnqueueInput(const InputEvent& event);
  void SetInputAccepted(bool accepted);

  // Guards instance_ between the worker (sets/clears it) and Stop() (aborts
  // through it). The worker clears it under this lock before freeing.
  std::mutex instanceMutex_;
  rdp_freerdp* instance_ = nullptr;  // opaque `freerdp*` — keeps <freerdp/freerdp.h> out of this header
  std::atomic<bool> stopRequested_{false};
  std::atomic<bool> started_{false};

  // Pending-resize state, written from RequestResize (any thread) and read
  // only by the worker — see MaybeApplyPendingResize.
  std::atomic<bool> resizePending_{false};
  std::atomic<int> pendingWidth_{0};
  std::atomic<int> pendingHeight_{0};
  std::chrono::steady_clock::time_point lastResizeSentAt_;

  // Input queue: producers on any thread, drained by the worker. inputEvent_
  // is a WinPR event HANDLE (void* keeps winpr out of this header) that wakes
  // the worker's wait; created in the constructor, closed in the destructor.
  std::mutex inputMutex_;
  std::deque<InputEvent> inputQueue_;
  bool inputAccepted_ = false;  // only while connected; guarded by inputMutex_
  void* inputEvent_ = nullptr;
  int lastButtonMask_ = 0;  // worker only: last pointer button state sent, to emit releases

  // Certificate-trust handoff between the worker (blocked inside
  // AwaitCertificateTrust) and the main/JS thread (ResolveCertificateTrust).
  std::mutex certMutex_;
  std::condition_variable certCv_;
  bool certDecisionPending_ = false;
  bool certDecisionReady_ = false;
  bool certTrusted_ = false;
};

}  // namespace nexus
