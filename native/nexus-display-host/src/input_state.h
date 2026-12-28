// Which keys the remote side thinks are down, and trackpad scrolling turned
// into wheel steps. Pure: no Cocoa or FreeRDP, tested by
// test/native_logic_test.cpp.
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <set>
#include <vector>

namespace nexus {

// `keyCode` is a macOS virtual key code (kVK_*).
struct KeyChange {
  uint16_t keyCode;
  bool down;
  bool operator==(const KeyChange& other) const { return keyCode == other.keyCode && down == other.down; }
};

// Every key sent down is released exactly once, by its own key-up or by
// ReleaseAll() when the view loses the keyboard (macOS never delivers the
// key-up then, which would leave Ctrl or Shift stuck on the remote side).
class KeyState {
 public:
  // Brings Shift/Control/Option in line with NSEvent.modifierFlags. Called for
  // every event, so a modifier pressed or released elsewhere is picked up.
  std::vector<KeyChange> SetModifiers(uint64_t flags) {
    // Generic NSEventModifierFlag bit, then the left/right device bits
    // (NX_DEVICE*KEYMASK) and the key codes they stand for.
    static constexpr struct {
      uint64_t any, left, right;
      uint16_t leftKey, rightKey;
    } kModifiers[] = {
        {1u << 17, 0x0002, 0x0004, 0x38, 0x3C},  // Shift
        {1u << 18, 0x0001, 0x2000, 0x3B, 0x3E},  // Control
        {1u << 19, 0x0020, 0x0040, 0x3A, 0x3D},  // Option (Alt / AltGr)
    };
    std::vector<KeyChange> changes;
    for (const auto& m : kModifiers) {
      bool any = (flags & m.any) != 0;
      bool right = any && (flags & m.right) != 0;
      // Synthesised events may carry only the generic bit: count that as left.
      bool left = any && ((flags & m.left) != 0 || !right);
      Set(m.leftKey, left, changes);
      Set(m.rightKey, right, changes);
    }
    return changes;
  }

  // Also for auto-repeat, which is sent as another key-down.
  KeyChange KeyDown(uint16_t keyCode) {
    down_.insert(keyCode);
    return {keyCode, true};
  }

  // Empty if the key isn't down remotely (its press went elsewhere, or it was already released).
  std::vector<KeyChange> KeyUp(uint16_t keyCode) {
    if (!down_.erase(keyCode)) return {};
    return {{keyCode, false}};
  }

  std::vector<KeyChange> ReleaseAll() {
    std::vector<KeyChange> changes;
    for (uint16_t keyCode : down_) changes.push_back({keyCode, false});
    down_.clear();
    return changes;
  }

 private:
  void Set(uint16_t keyCode, bool down, std::vector<KeyChange>& changes) {
    if (down == (down_.count(keyCode) != 0)) return;
    if (down) down_.insert(keyCode);
    else down_.erase(keyCode);
    changes.push_back({keyCode, down});
  }

  std::set<uint16_t> down_;
};

// One wheel notch is 120 units. Trackpad deltas are points and are added up
// into thirds of a notch (one line at Windows' default of three per notch), so
// slow scrolling isn't lost and fast scrolling isn't a flood of events.
class WheelAccumulator {
 public:
  void Reset() { points_ = 0; }

  int Add(double delta, bool precise) {
    if (delta == 0) return 0;
    if (!precise) {
      // A mouse wheel: at least one notch per click, more as macOS accelerates it.
      points_ = 0;
      double notches = std::clamp(std::round(std::fabs(delta)), 1.0, 10.0);
      return static_cast<int>(delta > 0 ? notches : -notches) * kNotch;
    }
    if (delta * points_ < 0) points_ = 0;  // changed direction
    points_ += delta;
    int steps = static_cast<int>(points_ / kPointsPerStep);
    points_ -= steps * kPointsPerStep;
    return steps * kStep;
  }

 private:
  static constexpr int kNotch = 120;
  static constexpr int kStep = 40;
  static constexpr double kPointsPerStep = 14;
  double points_ = 0;
};

}  // namespace nexus
