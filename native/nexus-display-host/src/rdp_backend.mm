// RDP backend implementation. Uses FreeRDP's client integration pattern (the
// same one FreeRDP's own sample clients and third-party embedders like
// Remmina use — a custom rdpContext subclass, PreConnect/PostConnect/
// Authenticate hooks, gdi_init() + update->BeginPaint/EndPaint reading the
// GDI framebuffer, and a freerdp_get_event_handles/freerdp_check_event_handles
// pump loop). Build- and connect-verified against the vendored FreeRDP 3.31.1
// build (see scripts/build-freerdp.sh) — connects, negotiates TLS/NLA,
// exchanges the license, and delivers frames end-to-end against both a real
// xrdp server and a real Windows host. Live resize (RequestResize below) is
// verified working against the Windows host specifically — xrdp registers
// the "disp" channel's listener but has never been observed to actually open
// it in testing, so a resize is reported as unsupported there (the channel
// connecting at all is purely up to the server).
#include "rdp_backend.h"

#include <freerdp/client.h>
#include <freerdp/client/channels.h>
#include <freerdp/client/disp.h>
#include <freerdp/event.h>
#include <freerdp/freerdp.h>
#include <freerdp/error.h>
#include <freerdp/gdi/gdi.h>
#include <freerdp/input.h>
#include <freerdp/scancode.h>
#include <freerdp/settings.h>
#include <winpr/handle.h>
#include <winpr/input.h>
#include <winpr/synch.h>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <system_error>
#include <thread>
#include <utility>

namespace {

// FreeRDP's client pattern: embed the real rdpContext as the first member
// of a larger struct (instance->ContextSize = sizeof(NexusRdpContext)) so
// context callbacks — which only receive an rdpContext* — can reach our
// C++ callbacks via a reinterpret_cast back to this type.
struct NexusRdpContext {
  rdpContext parent;
  nexus::FrameCallback* onFrame;
  nexus::DisplayStatusCallback* onStatus;
  nexus::CertificateVerifyCallback* onCertificateVerify;
  // Not owned — lets NexusVerifyCertificateEx block the connect handshake via
  // RdpBackend::VerifyCertificate (see rdp_backend.h).
  nexus::RdpBackend* backend;
};

NexusRdpContext* Ctx(rdpContext* context) { return reinterpret_cast<NexusRdpContext*>(context); }

// FreeRDP raises ChannelConnected/Disconnected on instance->context->pubSub
// for every virtual channel as it comes up, passing the owning rdpContext*
// as `context` (matching how client/common/client.c's own handler for other
// channels works) — this is how a non-xfreerdp/SDL client (us) gets handed
// the DispClientContext* for the "disp" channel once it's negotiated, since
// nothing surfaces it any more directly than that. A server without the
// channel never triggers it, and resizes are then reported as unsupported.
// Runs on the drdynvc channel's own thread, not the worker.
UINT NexusDisplayControlCaps(DispClientContext* disp, UINT32 maxMonitors, UINT32 factorA, UINT32 factorB) {
  // MS-RDPEDISP 2.2.2.1: the largest total area is the product of all three.
  uint64_t perMonitor = static_cast<uint64_t>(factorA) * factorB;
  uint64_t maxArea = (perMonitor != 0 && maxMonitors > UINT64_MAX / perMonitor) ? UINT64_MAX : perMonitor * maxMonitors;
  static_cast<nexus::RdpBackend*>(disp->custom)->SetDispReady(maxArea);
  return CHANNEL_RC_OK;
}

void NexusChannelConnected(void* context, const ChannelConnectedEventArgs* e) {
  if (strcmp(e->name, DISP_DVC_CHANNEL_NAME) != 0) return;
  auto* disp = reinterpret_cast<DispClientContext*>(e->pInterface);
  auto* backend = Ctx(reinterpret_cast<rdpContext*>(context))->backend;
  if (!disp) return;
  disp->custom = backend;
  backend->SetDispChannel(disp);
  disp->DisplayControlCaps = NexusDisplayControlCaps;
}

void NexusChannelDisconnected(void* context, const ChannelDisconnectedEventArgs* e) {
  if (strcmp(e->name, DISP_DVC_CHANNEL_NAME) != 0) return;
  Ctx(reinterpret_cast<rdpContext*>(context))->backend->SetDispChannel(nullptr);
}

BOOL NexusPreConnect(freerdp* instance) {
  // Stop() may have landed between RunLoop's last check and freerdp_connect
  // resetting FreeRDP's abort state; bail out here rather than dial.
  if (Ctx(instance->context)->backend->StopRequested()) return FALSE;
  rdpSettings* settings = instance->context->settings;
  // Software GDI rendering (no H.264/RemoteFX hardware decode path) — the
  // simplest correct starting point; codec negotiation for better
  // performance over slow links is real follow-up work (see the plan).
  freerdp_settings_set_bool(settings, FreeRDP_SoftwareGdi, TRUE);
  freerdp_settings_set_uint32(settings, FreeRDP_ColorDepth, 32);
  freerdp_settings_set_bool(settings, FreeRDP_SupportDisplayControl, TRUE);
  // FreeRDP_DeviceRedirection (and friends) default to TRUE, which makes
  // freerdp_client_load_channels (below) try to load "rdpdr" — a channel
  // this build deliberately doesn't have (see scripts/build-freerdp.sh's
  // channel list). Since we don't build loadable channel-plugin .dylibs at
  // all (every enabled channel is linked statically into libfreerdp-client),
  // its dlopen fallback can't find one either, and the whole pre-connect
  // phase fails outright — not just a missing-feature no-op. Explicitly
  // disable every optional feature this build doesn't carry.
  freerdp_settings_set_bool(settings, FreeRDP_DeviceRedirection, FALSE);
  freerdp_settings_set_bool(settings, FreeRDP_RedirectDrives, FALSE);
  freerdp_settings_set_bool(settings, FreeRDP_RedirectHomeDrive, FALSE);
  freerdp_settings_set_bool(settings, FreeRDP_RedirectSerialPorts, FALSE);
  freerdp_settings_set_bool(settings, FreeRDP_RedirectSmartCards, FALSE);
  freerdp_settings_set_bool(settings, FreeRDP_RedirectPrinters, FALSE);
  freerdp_settings_set_bool(settings, FreeRDP_AudioPlayback, FALSE);
  freerdp_settings_set_bool(settings, FreeRDP_AudioCapture, FALSE);
  freerdp_settings_set_bool(settings, FreeRDP_SupportGraphicsPipeline, FALSE);
  freerdp_settings_set_bool(settings, FreeRDP_MultiTouchInput, FALSE);
  freerdp_settings_set_bool(settings, FreeRDP_RemoteApplicationMode, FALSE);
  freerdp_settings_set_bool(settings, FreeRDP_RedirectClipboard, FALSE);
  // These RDP8+ connection-resilience features force DeviceRedirection back
  // to TRUE inside freerdp_client_load_addins (rdpsnd/tsmf/these all
  // "require rdpdr to be registered") if left at their default — undoing
  // the FreeRDP_DeviceRedirection=FALSE above and reintroducing the same
  // missing-rdpdr failure.
  freerdp_settings_set_bool(settings, FreeRDP_NetworkAutoDetect, FALSE);
  freerdp_settings_set_bool(settings, FreeRDP_SupportHeartbeatPdu, FALSE);
  freerdp_settings_set_bool(settings, FreeRDP_SupportMultitransport, FALSE);
  // Certificate verification is real (see NexusVerifyCertificateEx /
  // RdpBackend::VerifyCertificate below) — a trust-on-first-use flow
  // mirroring main/services/known-hosts-store.ts's SSH host-key handling.
  // IgnoreCertificate must stay FALSE (already FreeRDP's default; set
  // explicitly so this doesn't silently regress) so instance->VerifyCertificateEx
  // actually gets invoked instead of skipped.
  freerdp_settings_set_bool(settings, FreeRDP_IgnoreCertificate, FALSE);
  return TRUE;
}

BOOL NexusBeginPaint(rdpContext* /*context*/) { return TRUE; }

BOOL NexusEndPaint(rdpContext* context) {
  auto* ctx = Ctx(context);
  if (!context->gdi || !context->gdi->primary_buffer || !ctx->onFrame || !*ctx->onFrame) return TRUE;
  (*ctx->onFrame)(reinterpret_cast<const uint8_t*>(context->gdi->primary_buffer), context->gdi->width,
                  context->gdi->height);
  return TRUE;
}

BOOL NexusDesktopResize(rdpContext* context) {
  // The server (or our own SetDesktopSize request) changed the desktop
  // size — re-init GDI at the new dimensions so subsequent EndPaint calls
  // hand back correctly-sized frames.
  return gdi_resize(context->gdi, freerdp_settings_get_uint32(context->settings, FreeRDP_DesktopWidth),
                     freerdp_settings_get_uint32(context->settings, FreeRDP_DesktopHeight));
}

BOOL NexusPostConnect(freerdp* instance) {
  if (!gdi_init(instance, PIXEL_FORMAT_BGRA32)) return FALSE;
  rdpUpdate* update = instance->context->update;
  update->BeginPaint = NexusBeginPaint;
  update->EndPaint = NexusEndPaint;
  update->DesktopResize = NexusDesktopResize;
  auto* ctx = Ctx(instance->context);
  if (ctx->onStatus && *ctx->onStatus) (*ctx->onStatus)(true, "");
  return TRUE;
}

void NexusPostDisconnect(freerdp* instance) {
  // No status here: FreeRDP also calls this from inside a failed
  // freerdp_connect(), before RdpBackend::RunLoop can report the specific
  // reason, so RunLoop reports every outcome itself.
  if (instance->context->gdi) gdi_free(instance);
}

// FreeRDP 3.x's certificate-verification hook (freerdp/freerdp.h's
// pVerifyCertificateEx) — called synchronously during freerdp_connect(),
// once per connection attempt (not just the first), for every certificate
// the server presents. `fingerprint` is FreeRDP's own hash of it; `flags`
// (VERIFY_CERT_FLAG_CHANGED/MISMATCH/etc, reflecting FreeRDP's own unused-here
// certificate cache) is deliberately ignored so there's exactly one place —
// the JS known-hosts-store — that decides new vs. matching vs. changed,
// mirroring SSH's verifyHostKey in ssh-session.ts. Return 1 to accept, 0 to
// reject/abort the connection.
DWORD NexusVerifyCertificateEx(freerdp* instance, const char* /*host*/, UINT16 /*port*/,
                                const char* /*common_name*/, const char* /*subject*/,
                                const char* /*issuer*/, const char* fingerprint, DWORD /*flags*/) {
  auto* ctx = Ctx(instance->context);
  return ctx->backend->VerifyCertificate(fingerprint ? fingerprint : "", *ctx->onCertificateVerify) ? 1 : 0;
}

// FreeRDP calls this instead of NexusVerifyCertificateEx when ITS OWN
// certificate cache (a separate mechanism from, and not used as the source
// of truth by, our known-hosts-store-backed TOFU check below) already thinks
// the certificate changed. Routes through the exact same
// prompt-and-block path — old_fingerprint/old_subject/old_issuer are ignored
// since known-hosts-store.ts already knows the previously trusted fingerprint
// and does its own comparison. Leaving this unset (instance->VerifyChangedCertificateEx
// stays null) would mean a genuinely changed certificate — the one case this
// whole feature exists for — never reaches our callback at all.
DWORD NexusVerifyChangedCertificateEx(freerdp* instance, const char* /*host*/, UINT16 /*port*/,
                                       const char* /*common_name*/, const char* /*subject*/,
                                       const char* /*issuer*/, const char* new_fingerprint,
                                       const char* /*old_subject*/, const char* /*old_issuer*/,
                                       const char* /*old_fingerprint*/, DWORD /*flags*/) {
  auto* ctx = Ctx(instance->context);
  return ctx->backend->VerifyCertificate(new_fingerprint ? new_fingerprint : "", *ctx->onCertificateVerify) ? 1 : 0;
}

// Credentials are pre-populated via settings in RunLoop() before connect —
// this just echoes them back if FreeRDP calls Authenticate anyway (e.g. the
// server requests re-auth mid-negotiation).
BOOL NexusAuthenticate(freerdp* instance, char** username, char** password, char** domain) {
  rdpSettings* settings = instance->context->settings;
  const char* u = freerdp_settings_get_string(settings, FreeRDP_Username);
  const char* p = freerdp_settings_get_string(settings, FreeRDP_Password);
  const char* d = freerdp_settings_get_string(settings, FreeRDP_Domain);
  *username = u ? strdup(u) : nullptr;
  *password = p ? strdup(p) : nullptr;
  *domain = d ? strdup(d) : nullptr;
  return TRUE;
}

// Plain-words explanation of why a connection failed or dropped, shown as-is
// in the Remote Desktop pane. Falls back to FreeRDP's own description.
std::string DescribeError(UINT32 code, const char* prefix) {
  switch (code) {
    case FREERDP_ERROR_DNS_NAME_NOT_FOUND:
      return "The server name couldn't be found. Check the host name.";
    case FREERDP_ERROR_CONNECT_FAILED:
    case FREERDP_ERROR_CONNECT_TRANSPORT_FAILED:
      return "Couldn't reach the server. Check the host and port, and that the server accepts Remote Desktop connections.";
    case FREERDP_ERROR_TLS_CONNECT_FAILED:
      return "The secure (TLS) connection to the server failed.";
    case FREERDP_ERROR_AUTHENTICATION_FAILED:
    case FREERDP_ERROR_CONNECT_LOGON_FAILURE:
    case FREERDP_ERROR_CONNECT_WRONG_PASSWORD:
      return "The server rejected the user name or password.";
    case FREERDP_ERROR_CONNECT_ACCOUNT_DISABLED:
    case FREERDP_ERROR_CONNECT_ACCOUNT_RESTRICTION:
    case FREERDP_ERROR_CONNECT_ACCOUNT_LOCKED_OUT:
    case FREERDP_ERROR_CONNECT_ACCOUNT_EXPIRED:
      return "This account can't sign in right now (it's disabled, locked, expired or restricted).";
    case FREERDP_ERROR_CONNECT_PASSWORD_EXPIRED:
    case FREERDP_ERROR_CONNECT_PASSWORD_MUST_CHANGE:
    case FREERDP_ERROR_CONNECT_PASSWORD_CERTAINLY_EXPIRED:
      return "The password has expired and must be changed before you can sign in.";
    case FREERDP_ERROR_INSUFFICIENT_PRIVILEGES:
      return "This account isn't allowed to use Remote Desktop on that server.";
    case FREERDP_ERROR_SERVER_DENIED_CONNECTION:
      return "The server refused the connection.";
    case FREERDP_ERROR_CONNECT_CANCELLED:
      return "The connection was cancelled (the certificate wasn't trusted, or the connection was closed).";
    default:
      break;
  }
  const char* detail = freerdp_get_last_error_string(code);
  return std::string(prefix) + (detail && *detail ? detail : "unknown error");
}

}  // namespace

namespace nexus {

namespace {
// Upper bound on queued input so a stalled worker can't grow memory without
// limit; extra events are dropped (the user just retypes).
constexpr size_t kMaxQueuedInput = 1024;
constexpr int kWheelNotch = 120;

// MS-RDPEDISP allows only these three, and ignores both scale factors if either is invalid.
UINT32 DeviceScaleFactor(int scalePercent) { return scalePercent >= 180 ? 180 : scalePercent >= 140 ? 140 : 100; }

// macOS virtual key code to RDP scancode; 0 for a key with no PC equivalent.
// Scancodes name the physical key, so the remote keyboard layout decides the character.
uint32_t ScancodeForMacKey(uint16_t keyCode) {
  if (keyCode == 0x3E) return RDP_SCANCODE_RCONTROL;  // WinPR's table has right Control as a Windows key
  if (keyCode == 0x3F) return 0;                      // and Fn
  DWORD vk = GetVirtualKeyCodeFromKeycode(keyCode, WINPR_KEYCODE_TYPE_APPLE);
  if ((vk & 0xFF) == VK_NONE) return 0;
  DWORD scancode = GetVirtualScanCodeFromVirtualKeyCode(vk, WINPR_KBD_TYPE_IBM_ENHANCED);
  return MAKE_RDP_SCANCODE(scancode & 0xFF, (scancode & KBDEXT) != 0);
}
}  // namespace

RdpBackend::RdpBackend() {
  // Manual-reset event (WinPR doesn't implement auto-reset ones): wakes the
  // worker's WaitForMultipleObjects when input is queued or Stop() is called;
  // the worker resets it before draining the queue.
  inputEvent_ = CreateEventA(nullptr, TRUE, FALSE, nullptr);
}

RdpBackend::~RdpBackend() {
  // Only reached once the worker (which holds a shared_ptr) has exited, or
  // if Start() was never called — so nothing can be waiting on the handle.
  stopRequested_.store(true);
  if (inputEvent_) CloseHandle(static_cast<HANDLE>(inputEvent_));
}

void RdpBackend::Start(const RdpConnectOptions& options, FrameCallback onFrame, DisplayStatusCallback onStatus,
                        CertificateVerifyCallback onCertificateVerify, DesktopCallback onDesktop) {
  if (started_.exchange(true)) return;
  if (!inputEvent_) {
    if (onStatus) onStatus(false, "Couldn't start the Remote Desktop connection (event setup failed).");
    return;
  }
  RequestResize(options.desktop);
  // The worker keeps the backend alive until it has finished tearing down,
  // however long after Stop() that is — see the threading notes in the header.
  std::shared_ptr<RdpBackend> self = shared_from_this();
  try {
    std::thread([self, options, onFrame = std::move(onFrame), onStatus = std::move(onStatus),
                 onCertificateVerify = std::move(onCertificateVerify), onDesktop = std::move(onDesktop)]() mutable {
      self->RunLoop(std::move(options), std::move(onFrame), std::move(onStatus), std::move(onCertificateVerify),
                    std::move(onDesktop));
    }).detach();
  } catch (const std::system_error&) {
    // std::thread's constructor only throws when the OS refuses a thread;
    // onStatus was moved into the lambda that never ran, so nothing to call.
    stopRequested_.store(true);
  }
}

void RdpBackend::RunLoop(RdpConnectOptions options, FrameCallback onFrame, DisplayStatusCallback onStatus,
                          CertificateVerifyCallback onCertificateVerify, DesktopCallback onDesktop) {
  // Callbacks are gated on stopRequested_ so nothing reaches the view or JS
  // after Stop(). Only the first failure is reported: FreeRDP's
  // PostDisconnect would otherwise replace a specific "connection lost"
  // reason with a generic one.
  bool failureReported = false;
  DisplayStatusCallback status = [this, &failureReported, onStatus = std::move(onStatus)](
                                     bool connected, const std::string& message) {
    if (stopRequested_.load() || !onStatus) return;
    if (!connected) {
      if (failureReported) return;
      failureReported = true;
    }
    onStatus(connected, message);
  };
  FrameCallback frame = [this, onFrame = std::move(onFrame)](const uint8_t* bgra, int w, int h) {
    if (!stopRequested_.load() && onFrame) onFrame(bgra, w, h);
  };
  CertificateVerifyCallback certVerify = [this, onCertificateVerify = std::move(onCertificateVerify)](
                                             const std::string& fingerprint, uint32_t promptId) {
    if (!stopRequested_.load() && onCertificateVerify) onCertificateVerify(fingerprint, promptId);
  };
  DesktopCallback desktop = [this, onDesktop = std::move(onDesktop)](int w, int h, DesktopOutcome outcome,
                                                                     const DesktopSize& requested) {
    if (!stopRequested_.load() && onDesktop) onDesktop(w, h, outcome, requested);
  };

  if (stopRequested_.load()) return;

  // Wires up the lookup table generated from every statically-linked channel
  // (see scripts/build-freerdp.sh — "disp"/"drdynvc" here) so
  // freerdp_client_load_channels can actually find them. Normally done for
  // you by client-common's own freerdp_client_context_new(), but we build
  // the freerdp* instance by hand below instead of going through that, so it
  // never happens unless we call it ourselves. Idempotent and process-global.
  freerdp_register_addin_provider(freerdp_channels_load_static_addin_entry, 0);

  freerdp* instance = freerdp_new();
  if (!instance) {
    status(false, "Couldn't start the Remote Desktop client.");
    return;
  }
  instance->ContextSize = sizeof(NexusRdpContext);
  instance->PreConnect = NexusPreConnect;
  instance->PostConnect = NexusPostConnect;
  instance->PostDisconnect = NexusPostDisconnect;
  instance->Authenticate = NexusAuthenticate;
  instance->VerifyCertificateEx = NexusVerifyCertificateEx;
  instance->VerifyChangedCertificateEx = NexusVerifyChangedCertificateEx;
  // Drives loading the "disp" dynamic virtual channel (see NexusPreConnect's
  // FreeRDP_SupportDisplayControl=TRUE) — without this, FreeRDP never wires
  // up drdynvc/disp at all, and no server could ever be resized. This is the same generic, non-X11/SDL-specific client-common
  // hook freerdp_client_load_channels/freerdp_client_load_addins is built
  // for (see native/nexus-display-host/README.md).
  instance->LoadChannels = freerdp_client_load_channels;

  if (!freerdp_context_new(instance)) {
    status(false, "Couldn't start the Remote Desktop client (context setup failed).");
    freerdp_free(instance);
    return;
  }

  auto* ctx = reinterpret_cast<NexusRdpContext*>(instance->context);
  ctx->onFrame = &frame;
  ctx->onStatus = &status;
  ctx->onCertificateVerify = &certVerify;
  ctx->backend = this;
  PubSub_SubscribeChannelConnected(instance->context->pubSub, NexusChannelConnected);
  PubSub_SubscribeChannelDisconnected(instance->context->pubSub, NexusChannelDisconnected);

  rdpSettings* settings = instance->context->settings;
  freerdp_settings_set_string(settings, FreeRDP_ServerHostname, options.host.c_str());
  freerdp_settings_set_uint32(settings, FreeRDP_ServerPort, static_cast<UINT32>(options.port));
  freerdp_settings_set_string(settings, FreeRDP_Username, options.username.c_str());
  freerdp_settings_set_string(settings, FreeRDP_Password, options.password.c_str());
  if (!options.domain.empty()) freerdp_settings_set_string(settings, FreeRDP_Domain, options.domain.c_str());
  // The desktop starts at the right size instead of FreeRDP's 1024x768 default.
  if (options.desktop.width > 0 && options.desktop.height > 0) {
    freerdp_settings_set_uint32(settings, FreeRDP_DesktopWidth, static_cast<UINT32>(options.desktop.width));
    freerdp_settings_set_uint32(settings, FreeRDP_DesktopHeight, static_cast<UINT32>(options.desktop.height));
    freerdp_settings_set_uint32(settings, FreeRDP_DesktopScaleFactor, static_cast<UINT32>(options.desktop.scalePercent));
    freerdp_settings_set_uint32(settings, FreeRDP_DeviceScaleFactor, DeviceScaleFactor(options.desktop.scalePercent));
  }

  // Publish the instance so Stop() can abort it. Checking stopRequested_
  // under the same lock Stop() sets it under means either Stop() sees the
  // instance (and aborts it) or we see the stop request here.
  bool stopEarly;
  {
    std::lock_guard<std::mutex> lock(instanceMutex_);
    instance_ = reinterpret_cast<rdp_freerdp*>(instance);
    stopEarly = stopRequested_.load();
  }
  auto release = [this, instance]() {
    {
      std::lock_guard<std::mutex> lock(instanceMutex_);
      instance_ = nullptr;
    }
    freerdp_context_free(instance);
    freerdp_free(instance);
  };
  if (stopEarly) {
    release();
    return;
  }

  // Blocks (on this worker only) through DNS, TCP, TLS/NLA and any
  // certificate prompt. Stop() cuts it short via freerdp_abort_connect_context.
  if (!freerdp_connect(instance)) {
    UINT32 errorCode = freerdp_get_last_error(instance->context);
    status(false, DescribeError(errorCode, "Couldn't connect: "));
    release();
    return;
  }

  // onStatus(true, "") already fired from NexusPostConnect.
  SetInputAccepted(true);
  rdpGdi* gdi = instance->context->gdi;
  ResizeController resize(options.desktop, gdi ? gdi->width : 0, gdi ? gdi->height : 0,
                          ResizeController::Clock::now());

  HANDLE handles[MAXIMUM_WAIT_OBJECTS];
  while (!stopRequested_.load()) {
    // Leave one slot for our own input/stop event.
    DWORD count = freerdp_get_event_handles(instance->context, handles, MAXIMUM_WAIT_OBJECTS - 1);
    if (count == 0) {
      status(false, "The Remote Desktop connection failed (no event handles).");
      break;
    }
    handles[count++] = static_cast<HANDLE>(inputEvent_);
    DWORD waitStatus = WaitForMultipleObjects(count, handles, FALSE, 100);
    if (waitStatus == WAIT_FAILED) {
      status(false, "The Remote Desktop connection failed (event wait failed).");
      break;
    }
    if (stopRequested_.load()) break;
    // Reset before draining so input queued during the drain re-signals.
    ResetEvent(static_cast<HANDLE>(inputEvent_));
    DrainInput(instance);
    // The 100ms wait timeout above (not just real socket activity) is what
    // gives this a steady cadence to debounce and time out against.
    PollResize(instance, resize, desktop);
    if (!freerdp_check_event_handles(instance->context)) {
      UINT32 errorCode = freerdp_get_last_error(instance->context);
      if (errorCode != FREERDP_ERROR_SUCCESS) {
        status(false, DescribeError(errorCode, "The connection was lost: "));
      } else {
        status(false, "The remote computer ended the session.");
      }
      break;
    }
  }

  SetInputAccepted(false);
  freerdp_disconnect(instance);
  release();
}

void RdpBackend::RequestResize(const DesktopSize& desktop) {
  if (desktop.width <= 0 || desktop.height <= 0) return;
  std::lock_guard<std::mutex> lock(desktopMutex_);
  requestedDesktop_ = desktop;
}

void RdpBackend::SetDispChannel(void* disp) {
  std::lock_guard<std::mutex> lock(dispMutex_);
  disp_ = disp;
  if (disp) dispChannel_++;
  dispReady_ = false;
  dispMaxArea_ = 0;
}

void RdpBackend::SetDispReady(uint64_t maxArea) {
  std::lock_guard<std::mutex> lock(dispMutex_);
  dispReady_ = disp_ != nullptr;
  dispMaxArea_ = maxArea;
}

void RdpBackend::PollResize(void* freerdpInstance, ResizeController& controller, const DesktopCallback& onDesktop) {
  auto now = ResizeController::Clock::now();
  {
    std::lock_guard<std::mutex> lock(desktopMutex_);
    controller.Request(requestedDesktop_, now);
  }
  {
    std::lock_guard<std::mutex> lock(dispMutex_);
    controller.SetChannel(dispReady_ ? dispChannel_ : 0, dispMaxArea_, now);
  }
  // What is actually being drawn, rather than what the settings say.
  rdpGdi* gdi = reinterpret_cast<freerdp*>(freerdpInstance)->context->gdi;
  if (gdi) controller.SetActual(gdi->width, gdi->height);

  ResizeController::Step step = controller.Poll(now);
  // A failed send is left in flight: it's reported as not applied when it times out.
  if (step.send) SendMonitorLayout(*step.send);
  if (step.report) {
    onDesktop(step.report->width, step.report->height, step.report->outcome, step.report->requested);
  }
}

// Deliberately doesn't write the size to FreeRDP_DesktopWidth/Height: FreeRDP
// compares those with the size the server comes back with to decide whether to
// call DesktopResize, so writing them first would leave the framebuffer at
// the old size whenever the server grants exactly what was asked.
bool RdpBackend::SendMonitorLayout(const DesktopSize& desktop) {
  // Single-monitor layout — matches FreeRDP's own X11/SDL/Wayland clients'
  // single-monitor resize path (see client/X11/xf_disp.c's xf_disp_sendResize).
  // PhysicalWidth/Height (in mm) are cosmetic/advisory to the server, derived
  // the same way: assuming ~75 DPI (per 100% of scale).
  double dpi = 75.0 * desktop.scalePercent / 100.0;
  DISPLAY_CONTROL_MONITOR_LAYOUT layout{};
  layout.Flags = DISPLAY_CONTROL_MONITOR_PRIMARY;
  layout.Left = 0;
  layout.Top = 0;
  layout.Width = static_cast<UINT32>(desktop.width);
  layout.Height = static_cast<UINT32>(desktop.height);
  layout.Orientation = 0;  // ORIENTATION_LANDSCAPE
  layout.DesktopScaleFactor = static_cast<UINT32>(desktop.scalePercent);
  layout.DeviceScaleFactor = DeviceScaleFactor(desktop.scalePercent);
  layout.PhysicalWidth = static_cast<UINT32>(std::lround(desktop.width / dpi * 25.4));
  layout.PhysicalHeight = static_cast<UINT32>(std::lround(desktop.height / dpi * 25.4));

  std::lock_guard<std::mutex> lock(dispMutex_);
  auto* disp = static_cast<DispClientContext*>(disp_);
  if (!disp || !dispReady_ || !disp->SendMonitorLayout) return false;
  return disp->SendMonitorLayout(disp, 1, &layout) == CHANNEL_RC_OK;
}

void RdpBackend::SetInputAccepted(bool accepted) {
  std::lock_guard<std::mutex> lock(inputMutex_);
  inputAccepted_ = accepted;
  if (!accepted) {
    inputQueue_.clear();
  } else if (focused_) {
    InputEvent e;
    e.kind = InputEvent::Kind::Focus;
    e.capsLock = capsLock_;
    inputQueue_.push_back(e);
  }
}

void RdpBackend::EnqueueInput(const InputEvent& event) {
  if (stopRequested_.load()) return;
  {
    std::lock_guard<std::mutex> lock(inputMutex_);
    if (!inputAccepted_) return;
    // Only the latest position matters in a run of moves, so a slow link
    // doesn't leave the remote pointer trailing behind.
    if (event.kind == InputEvent::Kind::Pointer && !inputQueue_.empty() &&
        inputQueue_.back().kind == InputEvent::Kind::Pointer && inputQueue_.back().buttonMask == event.buttonMask &&
        inputQueue_.size() > 1 && inputQueue_[inputQueue_.size() - 2].kind == InputEvent::Kind::Pointer &&
        inputQueue_[inputQueue_.size() - 2].buttonMask == event.buttonMask) {
      inputQueue_.back() = event;
    } else {
      if (inputQueue_.size() >= kMaxQueuedInput) return;
      inputQueue_.push_back(event);
    }
  }
  SetEvent(static_cast<HANDLE>(inputEvent_));
}

void RdpBackend::DrainInput(void* freerdpInstance) {
  std::deque<InputEvent> batch;
  {
    std::lock_guard<std::mutex> lock(inputMutex_);
    batch.swap(inputQueue_);
  }
  if (batch.empty()) return;
  auto* instance = reinterpret_cast<freerdp*>(freerdpInstance);
  rdpInput* input = instance->context->input;
  // An event queued just before the desktop shrank may lie outside it now.
  rdpGdi* gdi = instance->context->gdi;
  int maxX = std::clamp(gdi ? gdi->width - 1 : UINT16_MAX, 0, static_cast<int>(UINT16_MAX));
  int maxY = std::clamp(gdi ? gdi->height - 1 : UINT16_MAX, 0, static_cast<int>(UINT16_MAX));
  constexpr struct {
    int mask;
    UINT16 flag;
  } kButtons[] = {{1, PTR_FLAGS_BUTTON1}, {2, PTR_FLAGS_BUTTON2}, {4, PTR_FLAGS_BUTTON3}};

  for (const InputEvent& e : batch) {
    if (stopRequested_.load()) return;
    UINT16 x = static_cast<UINT16>(std::clamp(e.x, 0, maxX));
    UINT16 y = static_cast<UINT16>(std::clamp(e.y, 0, maxY));
    switch (e.kind) {
      case InputEvent::Kind::Pointer: {
        int changed = e.buttonMask ^ lastButtonMask_;
        lastButtonMask_ = e.buttonMask;
        if (!changed) freerdp_input_send_mouse_event(input, PTR_FLAGS_MOVE, x, y);
        for (const auto& button : kButtons) {
          if (!(changed & button.mask)) continue;
          UINT16 down = (e.buttonMask & button.mask) ? PTR_FLAGS_DOWN : 0;
          freerdp_input_send_mouse_event(input, static_cast<UINT16>(down | button.flag), x, y);
        }
        break;
      }
      case InputEvent::Kind::Wheel: {
        UINT16 axis = e.horizontal ? PTR_FLAGS_HWHEEL : PTR_FLAGS_WHEEL;
        for (int left = e.delta; left != 0;) {
          int step = std::clamp(left, -kWheelNotch, kWheelNotch);
          left -= step;
          // The rotation is a 9-bit two's complement number; its sign bit is PTR_FLAGS_WHEEL_NEGATIVE.
          freerdp_input_send_mouse_event(input, static_cast<UINT16>(axis | (step & 0x1FF)), x, y);
        }
        break;
      }
      case InputEvent::Kind::Key:
        freerdp_input_send_keyboard_event_ex(input, e.down ? TRUE : FALSE, FALSE, e.scancode);
        break;
      case InputEvent::Kind::Focus:
        // Mac keypads have no Num Lock: they always type digits.
        freerdp_input_send_focus_in_event(
            input, static_cast<UINT16>(KBD_SYNC_NUM_LOCK | (e.capsLock ? KBD_SYNC_CAPS_LOCK : 0)));
        break;
    }
  }
}

void RdpBackend::SendPointerEvent(int x, int y, int buttonMask) {
  InputEvent e;
  e.kind = InputEvent::Kind::Pointer;
  e.x = x;
  e.y = y;
  e.buttonMask = buttonMask;
  EnqueueInput(e);
}

void RdpBackend::SendWheelEvent(int x, int y, int delta, bool horizontal) {
  if (delta == 0) return;
  InputEvent e;
  e.kind = InputEvent::Kind::Wheel;
  e.x = x;
  e.y = y;
  e.delta = delta;
  e.horizontal = horizontal;
  EnqueueInput(e);
}

void RdpBackend::SendKeyEvent(uint16_t keyCode, bool down) {
  InputEvent e;
  e.kind = InputEvent::Kind::Key;
  e.scancode = ScancodeForMacKey(keyCode);
  e.down = down;
  if (e.scancode != 0) EnqueueInput(e);
}

void RdpBackend::SendFocusIn(bool capsLock) {
  {
    std::lock_guard<std::mutex> lock(inputMutex_);
    focused_ = true;
    capsLock_ = capsLock;
  }
  InputEvent e;
  e.kind = InputEvent::Kind::Focus;
  e.capsLock = capsLock;
  EnqueueInput(e);
}

void RdpBackend::SendCtrlAltDel() {
  const uint32_t sequence[][2] = {
      {RDP_SCANCODE_LCONTROL, 1}, {RDP_SCANCODE_LMENU, 1}, {RDP_SCANCODE_DELETE, 1},
      {RDP_SCANCODE_DELETE, 0},   {RDP_SCANCODE_LMENU, 0}, {RDP_SCANCODE_LCONTROL, 0},
  };
  for (const auto& step : sequence) {
    InputEvent e;
    e.kind = InputEvent::Kind::Key;
    e.scancode = step[0];
    e.down = step[1] != 0;
    EnqueueInput(e);
  }
}

bool RdpBackend::VerifyCertificate(const std::string& fingerprint, const CertificateVerifyCallback& ask) {
  uint32_t promptId = trustGate_.Open();
  if (promptId == 0) return false;  // stopped
  ask(fingerprint, promptId);
  return trustGate_.Await(promptId);
}

bool RdpBackend::ResolveCertificateTrust(uint32_t promptId, bool trusted) {
  return trustGate_.Resolve(promptId, trusted);
}

void RdpBackend::Stop() {
  if (stopRequested_.exchange(true)) return;

  // Reject a certificate prompt that is waiting, and any that would follow.
  trustGate_.Close();

  // Cancel an in-progress freerdp_connect() (DNS/TCP/TLS waits honour the
  // abort event) or make the event loop's next check fail. Under
  // instanceMutex_ so the worker can't free the instance meanwhile.
  {
    std::lock_guard<std::mutex> lock(instanceMutex_);
    auto* instance = reinterpret_cast<freerdp*>(instance_);
    if (instance && instance->context) freerdp_abort_connect_context(instance->context);
  }

  // Wake the event loop so it notices stopRequested_ now rather than at the
  // next 100ms tick, and drop queued input.
  SetInputAccepted(false);
  if (inputEvent_) SetEvent(static_cast<HANDLE>(inputEvent_));
  // No join: the worker finishes on its own and releases its shared_ptr.
}

}  // namespace nexus
