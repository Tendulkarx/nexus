// Decides when to ask the server for a new desktop size, and what became of
// the request. Pure (time is passed in), used only on the RDP worker thread,
// tested by test/native_logic_test.cpp.
//
// - Requests are debounced until the size settles, and one is in flight at a
//   time: every change makes the server rebuild the whole desktop.
// - A request made before the Display Control channel is ready waits for it, for
//   a while; the report then says the server can't resize. If the channel comes
//   up after all (Windows may open it only after sign-in), the size is sent then.
// - The size asked for last is the one that gets a report, and settles in bounded
//   time. A server that has no channel, or doesn't apply the size, is reported as
//   such instead of being ignored. A later report means that changed.
#pragma once

#include <chrono>
#include <cstdint>
#include <optional>

#include "display_types.h"

namespace nexus {

class ResizeController {
 public:
  using Clock = std::chrono::steady_clock;

  static constexpr std::chrono::milliseconds kSettle{250};
  static constexpr std::chrono::milliseconds kChannelWait{5000};
  static constexpr std::chrono::milliseconds kApplyWait{5000};

  struct Report {
    int width, height;  // the desktop the server is showing
    DesktopOutcome outcome;
    DesktopSize requested;
  };
  struct Step {
    std::optional<DesktopSize> send;
    std::optional<Report> report;
  };

  // `requested` was asked for in the connection settings; the server is showing width x height.
  ResizeController(const DesktopSize& requested, int width, int height, Clock::time_point now)
      : target_(requested), appliedScale_(requested.scalePercent), width_(width), height_(height),
        waitingSince_(now), changedAt_(now) {}

  void Request(const DesktopSize& size, Clock::time_point now) {
    if (size == target_) return;
    target_ = size;
    changedAt_ = now;
    settled_ = false;
  }

  // The size the server is showing now, whether or not we asked for it.
  void SetActual(int width, int height) {
    if (width == width_ && height == height_) return;
    width_ = width;
    height_ = height;
    if (settled_) changedWhileSettled_ = true;
  }

  // `channel` identifies the channel that is ready, 0 if none is: a different
  // number is a new channel, even if the gap between them was never seen.
  // `maxArea` is the largest monitor area the server allows, in pixels; 0 if unknown.
  void SetChannel(uint64_t channel, uint64_t maxArea, Clock::time_point now) {
    maxArea_ = maxArea;
    if (channel == channel_) return;
    if (channel_ != 0) {
      waitingSince_ = now;
      // Whatever was sent on the old channel may never be acted on.
      if (inFlight_) Abandon();
    }
    channel_ = channel;
    if (channel_ != 0 && !Satisfied()) settled_ = false;
  }

  Step Poll(Clock::time_point now) {
    if (inFlight_) {
      if (Shows(*inFlight_)) {
        appliedScale_ = inFlight_->scalePercent;
        inFlight_.reset();
        abandoned_.reset();
      } else if (now - sentAt_ >= kApplyWait) {
        bool current = *inFlight_ == target_;
        Abandon();
        if (current) return Settle(DesktopOutcome::NotApplied);
      } else {
        return {};
      }
    }
    if (settled_) {
      if (!changedWhileSettled_) return {};
      // The server got round to a size that is no longer wanted: ask again for the one that is.
      bool late = channel_ != 0 && abandoned_ && !(*abandoned_ == target_) && Shows(*abandoned_) && !Shows(target_);
      if (!late) return Settle(Shows(target_) ? DesktopOutcome::Applied : DesktopOutcome::NotApplied);
      abandoned_.reset();
      settled_ = false;
    }
    if (Satisfied()) return Settle(DesktopOutcome::Applied);
    if (now - changedAt_ < kSettle) return {};
    if (channel_ == 0) {
      if (now - waitingSince_ < kChannelWait) return {};
      return Settle(DesktopOutcome::Unsupported);
    }
    if (maxArea_ > 0 && static_cast<uint64_t>(target_.width) * static_cast<uint64_t>(target_.height) > maxArea_) {
      return Settle(DesktopOutcome::TooLarge);
    }
    inFlight_ = target_;
    sentAt_ = now;
    Step step;
    step.send = target_;
    return step;
  }

 private:
  bool Shows(const DesktopSize& size) const { return size.width == width_ && size.height == height_; }

  bool Satisfied() const { return Shows(target_) && appliedScale_ == target_.scalePercent; }

  void Abandon() {
    abandoned_ = inFlight_;
    inFlight_.reset();
  }

  Step Settle(DesktopOutcome outcome) {
    settled_ = true;
    changedWhileSettled_ = false;
    Step step;
    step.report = Report{width_, height_, outcome, target_};
    return step;
  }

  DesktopSize target_;
  int appliedScale_;
  int width_, height_;
  Clock::time_point waitingSince_;  // for a channel: since connecting, or since the last one went away
  Clock::time_point changedAt_, sentAt_{};
  std::optional<DesktopSize> inFlight_;
  std::optional<DesktopSize> abandoned_;  // sent, but no longer waited for; the server may still apply it
  bool settled_ = false;
  bool changedWhileSettled_ = false;
  uint64_t channel_ = 0;
  uint64_t maxArea_ = 0;
};

}  // namespace nexus
