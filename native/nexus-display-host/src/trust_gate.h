// The certificate-trust handoff between the RDP worker, which FreeRDP needs a
// synchronous yes or no from, and the main thread, where the answer comes
// from. No FreeRDP in it; tested by test/native_logic_test.cpp.
//
// Every prompt has an id, unique in the process, and only an answer carrying
// that id settles it: one meant for an earlier prompt or connection is dropped.
#pragma once

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <mutex>

namespace nexus {

class TrustGate {
 public:
  // Worker. Opens a prompt and returns its id, or 0 once closed. Call it before
  // telling anyone about the prompt: an answer can arrive before Await() starts.
  uint32_t Open() {
    static std::atomic<uint32_t> lastId{0};
    std::lock_guard<std::mutex> lock(mutex_);
    if (closed_) return 0;
    openId_ = ++lastId;
    answered_ = false;
    trusted_ = false;
    return openId_;
  }

  // Worker. Blocks until prompt `id` is answered, or Close() rejects it.
  bool Await(uint32_t id) {
    std::unique_lock<std::mutex> lock(mutex_);
    if (id == 0 || id != openId_) return false;
    settled_.wait(lock, [this] { return answered_ || closed_; });
    openId_ = 0;
    return answered_ && trusted_ && !closed_;
  }

  // Any thread. The first answer to the open prompt counts; returns whether this was it.
  bool Resolve(uint32_t id, bool trusted) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (id == 0 || id != openId_ || answered_ || closed_) return false;
    trusted_ = trusted;
    answered_ = true;
    settled_.notify_all();
    return true;
  }

  // Any thread. Rejects the open prompt and every later one.
  void Close() {
    std::lock_guard<std::mutex> lock(mutex_);
    closed_ = true;
    settled_.notify_all();
  }

 private:
  std::mutex mutex_;
  std::condition_variable settled_;
  uint32_t openId_ = 0;
  bool answered_ = false;
  bool trusted_ = false;
  bool closed_ = false;
};

}  // namespace nexus
