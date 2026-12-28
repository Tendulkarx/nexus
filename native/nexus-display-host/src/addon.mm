// Node-API entry point for main/services/native-display-host.ts. Only ever
// called from Nexus's Electron main process (never the renderer — see that
// file's header comment for the security rationale).
//
// Threading: every exported function runs on the JS thread, which in
// Electron's main process is also the Cocoa main thread, so DisplaySession's
// AppKit calls are made directly. Status and certificate callbacks come from
// the RDP worker thread and reach JS through Napi::ThreadSafeFunction, which
// queues them onto the JS thread with a proper callback scope. Frames never
// reach JS: display_session.mm hands them straight to the NSView on the main
// queue.
#import <Cocoa/Cocoa.h>

#include <napi.h>

#include <atomic>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <string>

#include "display_session.h"

namespace {

// The JS callbacks of one session, wrapped as thread-safe functions. Worker
// threads call Status()/CertificateVerify(); the JS thread calls Release()
// when the session is destroyed. After Release() nothing reaches JS: the
// worker-side calls are dropped under the mutex, and calls already queued
// check `released_` again when they run on the JS thread.
class JsBridge : public std::enable_shared_from_this<JsBridge> {
 public:
  JsBridge(Napi::Env env, Napi::Function onStatus, Napi::Function onCertificateVerify, Napi::Function onDesktop) {
    status_ = Napi::ThreadSafeFunction::New(env, onStatus, "nexus-rdp-status", 0, 1);
    certificate_ = Napi::ThreadSafeFunction::New(env, onCertificateVerify, "nexus-rdp-certificate", 0, 1);
    desktop_ = Napi::ThreadSafeFunction::New(env, onDesktop, "nexus-rdp-desktop", 0, 1);
    // Don't keep the event loop alive just because a session exists.
    status_.Unref(env);
    certificate_.Unref(env);
    desktop_.Unref(env);
  }

  void Status(bool connected, const std::string& message) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (closed_) return;
    auto self = shared_from_this();
    status_.NonBlockingCall([self, connected, message](Napi::Env env, Napi::Function fn) {
      if (self->released_) return;
      fn.Call({Napi::String::New(env, connected ? "connected" : "error"), Napi::String::New(env, message)});
    });
  }

  void CertificateVerify(const std::string& fingerprint, uint32_t promptId) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (closed_) return;
    auto self = shared_from_this();
    certificate_.NonBlockingCall([self, fingerprint, promptId](Napi::Env env, Napi::Function fn) {
      if (self->released_) return;
      fn.Call({Napi::String::New(env, fingerprint), Napi::Number::New(env, promptId)});
    });
  }

  void Desktop(int width, int height, nexus::DesktopOutcome outcome, const nexus::DesktopSize& requested) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (closed_) return;
    auto self = shared_from_this();
    desktop_.NonBlockingCall([self, width, height, outcome, requested](Napi::Env env, Napi::Function fn) {
      if (self->released_) return;
      Napi::Object report = Napi::Object::New(env);
      report.Set("width", width);
      report.Set("height", height);
      report.Set("outcome", OutcomeName(outcome));
      report.Set("requestedWidth", requested.width);
      report.Set("requestedHeight", requested.height);
      report.Set("requestedScalePercent", requested.scalePercent);
      fn.Call({report});
    });
  }

  // JS thread. Stops accepting calls from the worker. `dropQueued` also
  // drops calls already queued for the JS thread (a destroyed session must
  // not report anything); false lets a final queued status through.
  // `releaseFunctions` is false during environment teardown, when Node
  // finalizes thread-safe functions itself (possibly before our cleanup hook
  // runs), so they must not be touched.
  void Release(bool dropQueued, bool releaseFunctions) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (dropQueued) released_ = true;
    if (closed_) return;
    closed_ = true;
    if (releaseFunctions) {
      status_.Release();
      certificate_.Release();
      desktop_.Release();
    }
  }

 private:
  static const char* OutcomeName(nexus::DesktopOutcome outcome) {
    switch (outcome) {
      case nexus::DesktopOutcome::Applied:
        return "applied";
      case nexus::DesktopOutcome::Unsupported:
        return "unsupported";
      case nexus::DesktopOutcome::NotApplied:
        return "notApplied";
      case nexus::DesktopOutcome::TooLarge:
        return "tooLarge";
    }
    return "notApplied";
  }

  std::mutex mutex_;
  bool closed_ = false;                // guarded by mutex_
  std::atomic<bool> released_{false};  // read on the JS thread by queued calls
  Napi::ThreadSafeFunction status_;
  Napi::ThreadSafeFunction certificate_;
  Napi::ThreadSafeFunction desktop_;
};

struct SessionEntry {
  std::unique_ptr<nexus::DisplaySession> session;
  std::shared_ptr<JsBridge> bridge;
};

std::map<std::string, SessionEntry> g_sessions;

bool DestroyEntry(SessionEntry& entry, bool releaseFunctions) {
  // Release first so the backend's final status (if any) is dropped, then
  // stop the backend and remove the view. Disconnect never blocks.
  if (entry.bridge) entry.bridge->Release(/*dropQueued=*/true, releaseFunctions);
  return entry.session && entry.session->Disconnect();
}

bool ReadBounds(const Napi::Value& value, nexus::DisplayBounds& out) {
  if (!value.IsObject()) return false;
  Napi::Object obj = value.As<Napi::Object>();
  Napi::Value x = obj.Get("x"), y = obj.Get("y"), w = obj.Get("width"), h = obj.Get("height");
  if (!x.IsNumber() || !y.IsNumber() || !w.IsNumber() || !h.IsNumber()) return false;
  out.x = x.As<Napi::Number>().DoubleValue();
  out.y = y.As<Napi::Number>().DoubleValue();
  out.width = w.As<Napi::Number>().DoubleValue();
  out.height = h.As<Napi::Number>().DoubleValue();
  return true;
}

bool ReadDesktop(const Napi::Value& value, nexus::DesktopSize& out) {
  if (!value.IsObject()) return false;
  Napi::Object obj = value.As<Napi::Object>();
  Napi::Value w = obj.Get("width"), h = obj.Get("height"), s = obj.Get("scalePercent");
  if (!w.IsNumber() || !h.IsNumber() || !s.IsNumber()) return false;
  out.width = w.As<Napi::Number>().Int32Value();
  out.height = h.As<Napi::Number>().Int32Value();
  out.scalePercent = s.As<Napi::Number>().Int32Value();
  // MS-RDPEDISP's limits; the caller (shared/display-resolution.ts) stays within them.
  return out.width >= 200 && out.width <= 8192 && out.width % 2 == 0 && out.height >= 200 && out.height <= 8192 &&
         out.scalePercent >= 100 && out.scalePercent <= 500;
}

// The NSView* bytes of BrowserWindow.getNativeWindowHandle(), or nullptr.
void* ReadHandle(const Napi::Value& value) {
  if (!value.IsBuffer()) return nullptr;
  Napi::Buffer<uint8_t> buf = value.As<Napi::Buffer<uint8_t>>();
  void* handle = nullptr;
  if (buf.ByteLength() >= sizeof(void*)) memcpy(&handle, buf.Data(), sizeof(void*));
  return handle;
}

std::string ReadString(const Napi::Object& obj, const char* key) {
  Napi::Value v = obj.Get(key);
  return v.IsString() ? v.As<Napi::String>().Utf8Value() : std::string();
}

Napi::Value ThrowType(Napi::Env env, const char* message) {
  Napi::TypeError::New(env, message).ThrowAsJavaScriptException();
  return env.Undefined();
}

// Returns the session for info[0], or nullptr (having thrown if info[0] isn't a string).
SessionEntry* FindSession(const Napi::CallbackInfo& info, const char* fn) {
  if (info.Length() < 1 || !info[0].IsString()) {
    ThrowType(info.Env(), (std::string(fn) + "(sessionId, ...) expects a string sessionId").c_str());
    return nullptr;
  }
  auto it = g_sessions.find(info[0].As<Napi::String>().Utf8Value());
  return it == g_sessions.end() ? nullptr : &it->second;
}

Napi::Value CreateSession(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsObject()) return ThrowType(env, "createSession(options) expects an object");
  Napi::Object opts = info[0].As<Napi::Object>();

  std::string sessionId = ReadString(opts, "sessionId");
  std::string protocol = ReadString(opts, "protocol");
  std::string host = ReadString(opts, "host");
  std::string username = ReadString(opts, "username");
  std::string secret = ReadString(opts, "secret");
  Napi::Value portVal = opts.Get("port");
  Napi::Value onStatusVal = opts.Get("onStatus");
  Napi::Value onCertVal = opts.Get("onCertificateVerify");
  Napi::Value onDesktopVal = opts.Get("onDesktop");
  nexus::DisplayBounds bounds;
  nexus::DesktopSize desktop;
  void* hostView = ReadHandle(opts.Get("nativeWindowHandle"));
  if (sessionId.empty() || host.empty() || !portVal.IsNumber() || !onStatusVal.IsFunction() ||
      !onCertVal.IsFunction() || !onDesktopVal.IsFunction() || !ReadBounds(opts.Get("bounds"), bounds) ||
      !ReadDesktop(opts.Get("desktop"), desktop)) {
    return ThrowType(env, "createSession: missing or invalid options");
  }
  if (!hostView) return ThrowType(env, "createSession: nativeWindowHandle must be a window handle Buffer");
  if (g_sessions.count(sessionId)) {
    Napi::Error::New(env, "A display session with this sessionId is already active").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  auto bridge = std::make_shared<JsBridge>(env, onStatusVal.As<Napi::Function>(), onCertVal.As<Napi::Function>(),
                                           onDesktopVal.As<Napi::Function>());
  SessionEntry& entry = g_sessions[sessionId];
  entry.session = std::make_unique<nexus::DisplaySession>(sessionId);
  entry.bridge = bridge;

  // The lambdas hold the bridge, not the session: they run on the RDP worker
  // and may outlive the session entry.
  bool started = entry.session->Connect(
      protocol, host, portVal.As<Napi::Number>().Int32Value(), username, secret, hostView, bounds, desktop,
      [bridge](bool connected, const std::string& message) { bridge->Status(connected, message); },
      [bridge](const std::string& fingerprint, uint32_t promptId) { bridge->CertificateVerify(fingerprint, promptId); },
      [bridge](int width, int height, nexus::DesktopOutcome outcome, const nexus::DesktopSize& requested) {
        bridge->Desktop(width, height, outcome, requested);
      });

  if (!started) {
    // Connect already reported why through onStatus; let that queued call
    // through, then the thread-safe functions finalize once it has run.
    auto it = g_sessions.find(sessionId);
    it->second.session->Disconnect();
    it->second.bridge->Release(/*dropQueued=*/false, /*releaseFunctions=*/true);
    g_sessions.erase(it);
  }
  return Napi::Boolean::New(env, started);
}

Napi::Value AttachSession(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  SessionEntry* entry = FindSession(info, "attachSession");
  if (env.IsExceptionPending()) return env.Undefined();
  nexus::DisplayBounds bounds;
  nexus::DesktopSize desktop;
  void* hostView = info.Length() > 1 ? ReadHandle(info[1]) : nullptr;
  if (!hostView || info.Length() < 4 || !ReadBounds(info[2], bounds) || !ReadDesktop(info[3], desktop)) {
    return ThrowType(env, "attachSession(sessionId, nativeWindowHandle, bounds, desktop): invalid arguments");
  }
  bool ok = entry && entry->session->Attach(hostView, bounds, desktop);
  return Napi::Boolean::New(env, ok);
}

Napi::Value DetachSession(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  SessionEntry* entry = FindSession(info, "detachSession");
  if (env.IsExceptionPending()) return env.Undefined();
  return Napi::Boolean::New(env, entry && entry->session->Detach());
}

Napi::Value ResizeSession(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  SessionEntry* entry = FindSession(info, "resizeSession");
  if (env.IsExceptionPending()) return env.Undefined();
  nexus::DisplayBounds bounds;
  nexus::DesktopSize desktop;
  if (info.Length() < 3 || !ReadBounds(info[1], bounds) || !ReadDesktop(info[2], desktop)) {
    return ThrowType(env, "resizeSession(sessionId, bounds, desktop): invalid arguments");
  }
  if (entry) entry->session->Resize(bounds, desktop);
  return env.Undefined();
}

Napi::Value SetSessionVisible(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  SessionEntry* entry = FindSession(info, "setSessionVisible");
  if (env.IsExceptionPending()) return env.Undefined();
  if (info.Length() < 3 || !info[1].IsBoolean() || !info[2].IsBoolean()) {
    return ThrowType(env, "setSessionVisible(sessionId, visible, focus): visible and focus must be booleans");
  }
  bool hadFocus = entry && entry->session->SetVisible(info[1].As<Napi::Boolean>().Value(),
                                                      info[2].As<Napi::Boolean>().Value());
  return Napi::Boolean::New(env, hadFocus);
}

Napi::Value SendCtrlAltDel(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  SessionEntry* entry = FindSession(info, "sendCtrlAltDel");
  if (entry) entry->session->SendCtrlAltDel();
  return env.Undefined();
}

Napi::Value DestroySession(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsString()) return ThrowType(env, "destroySession(sessionId) expects a string");
  auto it = g_sessions.find(info[0].As<Napi::String>().Utf8Value());
  bool hadFocus = false;
  if (it != g_sessions.end()) {
    hadFocus = DestroyEntry(it->second, true);
    g_sessions.erase(it);
  }
  return Napi::Boolean::New(env, hadFocus);
}

Napi::Value ResolveCertificateTrust(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  SessionEntry* entry = FindSession(info, "resolveCertificateTrust");
  if (env.IsExceptionPending()) return env.Undefined();
  if (info.Length() < 3 || !info[1].IsNumber() || !info[2].IsBoolean()) {
    return ThrowType(env, "resolveCertificateTrust(sessionId, promptId, trusted): invalid arguments");
  }
  bool settled = entry && entry->session->ResolveCertificateTrust(info[1].As<Napi::Number>().Uint32Value(),
                                                                  info[2].As<Napi::Boolean>().Value());
  return Napi::Boolean::New(env, settled);
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("createSession", Napi::Function::New(env, CreateSession));
  exports.Set("attachSession", Napi::Function::New(env, AttachSession));
  exports.Set("detachSession", Napi::Function::New(env, DetachSession));
  exports.Set("resizeSession", Napi::Function::New(env, ResizeSession));
  exports.Set("setSessionVisible", Napi::Function::New(env, SetSessionVisible));
  exports.Set("sendCtrlAltDel", Napi::Function::New(env, SendCtrlAltDel));
  exports.Set("destroySession", Napi::Function::New(env, DestroySession));
  exports.Set("resolveCertificateTrust", Napi::Function::New(env, ResolveCertificateTrust));

  // On environment teardown (app quit), stop every backend and drop every
  // view. Stop() never blocks, so quitting with a session mid-connect can't
  // hang. Thread-safe functions are left to Node, which finalizes them itself.
  env.AddCleanupHook([]() {
    for (auto& [id, entry] : g_sessions) DestroyEntry(entry, false);
    g_sessions.clear();
  });
  return exports;
}

}  // namespace

NODE_API_MODULE(nexus_display_host, Init)
