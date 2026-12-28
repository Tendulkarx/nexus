// How a remote frame is placed in the view, and how a pointer position in the
// view maps back onto the frame. One calculation serves both, so what is drawn
// and what is clicked can't drift apart. Pure: no Cocoa or FreeRDP, tested by
// test/native_logic_test.cpp.
//
// View coordinates are points with the origin at the top left.
#pragma once

#include <algorithm>
#include <cmath>

namespace nexus {

struct ContentRect {
  double x = 0, y = 0, width = 0, height = 0;
  double scale = 0;  // points per remote pixel; 0 when there is nothing to show
};

struct FramePoint {
  int x = 0, y = 0;
  bool inside = false;  // false: in the bars around the picture (x/y are clamped to its edge)
};

// Centres the frame in the view at its own aspect ratio, as large as fits.
// `backingScale` is device pixels per point (2 on Retina). A frame within two
// pixels of filling the view at one remote pixel per device pixel, or per
// point, is drawn at exactly that size: the server only takes whole, even
// widths, and stretching over that last pixel would blur all the text.
inline ContentRect FitFrame(double viewWidth, double viewHeight, int frameWidth, int frameHeight,
                            double backingScale) {
  ContentRect rect;
  if (viewWidth <= 0 || viewHeight <= 0 || frameWidth <= 0 || frameHeight <= 0) return rect;
  if (backingScale <= 0) backingScale = 1;

  rect.scale = std::min(viewWidth / frameWidth, viewHeight / frameHeight);
  for (double exact : {1.0 / backingScale, 1.0}) {
    double slackX = (viewWidth - frameWidth * exact) / exact;
    double slackY = (viewHeight - frameHeight * exact) / exact;
    if (slackX >= 0 && slackX < 2 && slackY >= 0 && slackY < 2) {
      rect.scale = exact;
      break;
    }
  }
  rect.width = frameWidth * rect.scale;
  rect.height = frameHeight * rect.scale;
  // Whole device pixels, so an unscaled frame stays sharp. The nudge is for
  // rounding errors, which could otherwise put a filled side one pixel outside.
  auto centre = [backingScale](double slack) { return std::floor(slack / 2 * backingScale + 1e-6) / backingScale; };
  rect.x = centre(viewWidth - rect.width);
  rect.y = centre(viewHeight - rect.height);
  return rect;
}

inline FramePoint MapToFrame(const ContentRect& rect, int frameWidth, int frameHeight, double x, double y) {
  FramePoint point;
  if (rect.scale <= 0 || frameWidth <= 0 || frameHeight <= 0) return point;
  double fx = std::floor((x - rect.x) / rect.scale);
  double fy = std::floor((y - rect.y) / rect.scale);
  point.inside = fx >= 0 && fy >= 0 && fx < frameWidth && fy < frameHeight;
  point.x = static_cast<int>(std::clamp(fx, 0.0, frameWidth - 1.0));
  point.y = static_cast<int>(std::clamp(fy, 0.0, frameHeight - 1.0));
  return point;
}

// True when each remote pixel covers a whole number of device pixels, where
// nearest-neighbour is sharp and interpolation would only soften it.
inline bool IsWholePixelScale(const ContentRect& rect, double backingScale) {
  double devicePixels = rect.scale * backingScale;
  return devicePixels >= 1 && std::fabs(devicePixels - std::round(devicePixels)) < 1e-6;
}

}  // namespace nexus
