// Tiny interface so NexusDisplayNSView (display_session.mm) can forward
// Cocoa mouse/keyboard events to the active RdpBackend without depending on
// its concrete type.
#pragma once

#include <cstdint>

namespace nexus {

class InputSink {
 public:
  virtual ~InputSink() = default;
  // Position in remote desktop pixels. `buttonMask`: 1 left, 2 right, 4 middle.
  virtual void SendPointerEvent(int x, int y, int buttonMask) = 0;
  // `delta` is in wheel units (120 per notch), positive away from the user or to the right.
  virtual void SendWheelEvent(int x, int y, int delta, bool horizontal) = 0;
  // `keyCode` is a macOS virtual key code (NSEvent.keyCode).
  virtual void SendKeyEvent(uint16_t keyCode, bool down) = 0;
  // The view got the keyboard: brings the remote lock keys in line with this Mac's.
  virtual void SendFocusIn(bool capsLock) = 0;
};

}  // namespace nexus
