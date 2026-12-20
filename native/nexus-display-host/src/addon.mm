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
  JsBridge(Napi::Env env, Napi::Function onStatus, Napi::Function onCertificateVerify) {
    status_ = Napi::ThreadSafeFunction::New(env, onStatus, "nexus-rdp-status", 0, 1);
    certificate_ = Napi::ThreadSafeFunction::New(env, onCertificateVerify, "nexus-rdp-certificate", 0, 1);
    // Don't keep the event loop alive just because a session exists.
    status_.Unref(env);
    certificate_.Unref(env);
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

  void CertificateVerify(const std::string& fingerprint) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (closed_) return;
    auto self = shared_from_this();
    certificate_.NonBlockingCall([self, fingerprint](Napi::Env env, Napi::Function fn) {
      if (self->released_) return;
      fn.Call({Napi::String::New(env, fingerprint)});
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
    }
  }

 private:
  std::mutex mutex_;
  bool closed_ = false;                // guarded by mutex_
  std::atomic<bool> released_{false};  // read on the JS thread by queued calls
  Napi::ThreadSafeFunction status_;
  Napi::ThreadSafeFunction certificate_;
};

struct SessionEntry {
  std::unique_ptr<nexus::DisplaySession> session;
  std::shared_ptr<JsBridge> bridge;
};

std::map<std::string, SessionEntry> g_sessions;

void DestroyEntry(SessionEntry& entry, bool releaseFunctions) {
  // Release first so the backend's final status (if any) is dropped, then
  // stop the backend and remove the view. Disconnect never blocks.
  if (entry.bridge) entry.bridge->Release(/*dropQueued=*/true, releaseFunctions);
  if (entry.session) entry.session->Disconnect();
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
  nexus::DisplayBounds bounds;
  void* hostView = ReadHandle(opts.Get("nativeWindowHandle"));
  if (sessionId.empty() || host.empty() || !portVal.IsNumber() || !onStatusVal.IsFunction() ||
      !onCertVal.IsFunction() || !ReadBounds(opts.Get("bounds"), bounds)) {
    return ThrowType(env, "createSession: missing or invalid options");
  }
  if (!hostView) return ThrowType(env, "createSession: nativeWindowHandle must be a window handle Buffer");
  if (g_sessions.count(sessionId)) {
    Napi::Error::New(env, "A display session with this sessionId is already active").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  auto bridge = std::make_shared<JsBridge>(env, onStatusVal.As<Napi::Function>(), onCertVal.As<Napi::Function>());
  SessionEntry& entry = g_sessions[sessionId];
  entry.session = std::make_unique<nexus::DisplaySession>(sessionId);
  entry.bridge = bridge;

  // The lambdas hold the bridge, not the session: they run on the RDP worker
  // and may outlive the session entry.
  bool started = entry.session->Connect(
      protocol, host, portVal.As<Napi::Number>().Int32Value(), username, secret, hostView, bounds,
      [bridge](bool connected, const std::string& message) { bridge->Status(connected, message); },
      [bridge](const std::string& fingerprint) { bridge->CertificateVerify(fingerprint); });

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
  void* hostView = info.Length() > 1 ? ReadHandle(info[1]) : nullptr;
  if (!hostView || info.Length() < 3 || !ReadBounds(info[2], bounds)) {
    return ThrowType(env, "attachSession(sessionId, nativeWindowHandle, bounds): invalid arguments");
  }
  bool ok = entry && entry->session->Attach(hostView, bounds);
  return Napi::Boolean::New(env, ok);
}

Napi::Value DetachSession(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  SessionEntry* entry = FindSession(info, "detachSession");
  if (entry) entry->session->Detach();
  return env.Undefined();
}

Napi::Value ResizeSession(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  SessionEntry* entry = FindSession(info, "resizeSession");
  if (env.IsExceptionPending()) return env.Undefined();
  nexus::DisplayBounds bounds;
  if (info.Length() < 2 || !ReadBounds(info[1], bounds)) {
    return ThrowType(env, "resizeSession(sessionId, bounds): invalid bounds");
  }
  if (entry) entry->session->Resize(bounds);
  return env.Undefined();
}

Napi::Value SetSessionVisible(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  SessionEntry* entry = FindSession(info, "setSessionVisible");
  if (env.IsExceptionPending()) return env.Undefined();
  if (info.Length() < 2 || !info[1].IsBoolean()) {
    return ThrowType(env, "setSessionVisible(sessionId, visible): visible must be a boolean");
  }
  if (entry) entry->session->SetVisible(info[1].As<Napi::Boolean>().Value());
  return env.Undefined();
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
  if (it != g_sessions.end()) {
    DestroyEntry(it->second, true);
    g_sessions.erase(it);
  }
  return env.Undefined();
}

Napi::Value ResolveCertificateTrust(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  SessionEntry* entry = FindSession(info, "resolveCertificateTrust");
  if (env.IsExceptionPending()) return env.Undefined();
  if (info.Length() < 2 || !info[1].IsBoolean()) {
    return ThrowType(env, "resolveCertificateTrust(sessionId, trusted): trusted must be a boolean");
  }
  if (entry) entry->session->ResolveCertificateTrust(info[1].As<Napi::Boolean>().Value());
  return env.Undefined();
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
