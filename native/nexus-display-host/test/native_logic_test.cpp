// Tests for the addon's pure logic (no Cocoa, FreeRDP or Node). Built and run
// by main/services/native-logic.test.ts as part of `npm run test`.
#include <cstdio>
#include <thread>

#include "../src/input_state.h"
#include "../src/resize_controller.h"
#include "../src/trust_gate.h"
#include "../src/view_geometry.h"

using namespace nexus;
using std::chrono::milliseconds;

static int failures = 0;
#define CHECK(condition)                                                  \
  do {                                                                    \
    if (!(condition)) {                                                   \
      failures++;                                                         \
      std::printf("%s:%d: %s\n", __FILE__, __LINE__, #condition);         \
    }                                                                     \
  } while (0)

static void TestGeometry() {
  // The frame is the view's size, less the odd pixel the server can't have: drawn 1:1, not stretched.
  ContentRect rect = FitFrame(801.5, 600, 800, 600, 1);
  CHECK(rect.scale == 1 && rect.width == 800 && rect.x == 0 && rect.y == 0);

  // Same on Retina, for a frame in points and for one in device pixels.
  CHECK(FitFrame(801, 600, 800, 600, 2).scale == 1);
  rect = FitFrame(800.5, 600, 1600, 1200, 2);
  CHECK(rect.scale == 0.5 && rect.width == 800);
  CHECK(IsWholePixelScale(rect, 2));
  CHECK(IsWholePixelScale(FitFrame(800, 600, 800, 600, 2), 2));

  // Other sizes keep their shape, with bars, and are interpolated.
  rect = FitFrame(1000, 1000, 1920, 1080, 2);
  CHECK(std::fabs(rect.width - 1000) < 1e-6 && std::fabs(rect.height - 562.5) < 1e-6);
  CHECK(rect.x == 0 && std::fabs(rect.y - 218.5) <= 0.5);
  CHECK(!IsWholePixelScale(rect, 2));
  rect = FitFrame(2000, 720, 1280, 720, 1);
  CHECK(rect.scale == 1 && rect.x == 360);

  CHECK(FitFrame(0, 600, 800, 600, 1).scale == 0);
  CHECK(FitFrame(800, 600, 0, 0, 1).scale == 0);
}

static void TestPointerMapping() {
  // Every remote pixel's centre maps back to that pixel, at any scale.
  const double views[][3] = {{800, 600, 1}, {801.5, 600.5, 2}, {333, 777, 2}, {2560, 1300, 1}};
  const int frames[][2] = {{800, 600}, {1280, 720}, {1602, 1200}, {3840, 2160}};
  for (const auto& v : views) {
    for (const auto& f : frames) {
      ContentRect rect = FitFrame(v[0], v[1], f[0], f[1], v[2]);
      for (int px : {0, 1, f[0] / 3, f[0] / 2, f[0] - 1}) {
        for (int py : {0, 1, f[1] / 3, f[1] / 2, f[1] - 1}) {
          FramePoint p =
              MapToFrame(rect, f[0], f[1], rect.x + (px + 0.5) * rect.scale, rect.y + (py + 0.5) * rect.scale);
          CHECK(p.inside && p.x == px && p.y == py);
        }
      }
    }
  }
  // In the bars: clamped to the edge and marked as outside.
  ContentRect rect = FitFrame(2000, 720, 1280, 720, 1);
  FramePoint p = MapToFrame(rect, 1280, 720, 10, 100);
  CHECK(!p.inside && p.x == 0 && p.y == 100);
  p = MapToFrame(rect, 1280, 720, 1990, 900);
  CHECK(!p.inside && p.x == 1279 && p.y == 719);
  CHECK(!MapToFrame(ContentRect{}, 0, 0, 5, 5).inside);
}

static void TestKeys() {
  using Changes = std::vector<KeyChange>;
  const uint64_t shift = 1u << 17, control = 1u << 18, option = 1u << 19;
  KeyState keys;
  CHECK((keys.SetModifiers(shift | 0x2) == Changes{{0x38, true}}));
  CHECK(keys.SetModifiers(shift | 0x2).empty());
  CHECK((keys.SetModifiers(shift | 0x2 | 0x4) == Changes{{0x3C, true}}));
  CHECK((keys.SetModifiers(shift | 0x4) == Changes{{0x38, false}}));
  CHECK((keys.SetModifiers(0) == Changes{{0x3C, false}}));
  CHECK((keys.SetModifiers(control) == Changes{{0x3B, true}}));  // no left/right bit: left
  CHECK((keys.SetModifiers(option | 0x40) == Changes{{0x3B, false}, {0x3D, true}}));

  CHECK((keys.KeyDown(0x00) == KeyChange{0x00, true}));
  CHECK((keys.ReleaseAll() == Changes{{0x00, false}, {0x3D, false}}));
  CHECK(keys.ReleaseAll().empty());
  CHECK(keys.KeyUp(0x00).empty());  // already released, so not sent twice
  keys.KeyDown(0x01);
  CHECK((keys.KeyUp(0x01) == Changes{{0x01, false}}));
}

static void TestWheel() {
  WheelAccumulator wheel;
  CHECK(wheel.Add(0.1, false) == 120);
  CHECK(wheel.Add(-3, false) == -360);
  CHECK(wheel.Add(8, true) == 0);
  CHECK(wheel.Add(8, true) == 40);    // 16 points: one step, 2 kept
  CHECK(wheel.Add(-13, true) == 0);   // turning round drops them
  CHECK(wheel.Add(-1, true) == -40);
  CHECK(wheel.Add(0, true) == 0);
}

static void TestResize() {
  using Clock = ResizeController::Clock;
  const Clock::time_point t0{};
  const DesktopSize a{800, 600, 100}, b{1000, 700, 100}, c{1200, 800, 100};
  auto reports = [](const ResizeController::Step& s, DesktopOutcome outcome) {
    return s.report && s.report->outcome == outcome;
  };
  auto quiet = [](const ResizeController::Step& s) { return !s.send && !s.report; };

  {  // The size asked for at connect: confirmed once, nothing sent.
    ResizeController r(a, 800, 600, t0);
    CHECK(reports(r.Poll(t0), DesktopOutcome::Applied));
    CHECK(quiet(r.Poll(t0 + milliseconds(9000))));
  }
  {  // A drag sends only where it stops, and waits for the channel instead of losing the request.
    ResizeController r(a, 800, 600, t0);
    r.Poll(t0);
    r.Request(b, t0 + milliseconds(100));
    r.Request(c, t0 + milliseconds(300));
    CHECK(quiet(r.Poll(t0 + milliseconds(400))));
    CHECK(quiet(r.Poll(t0 + milliseconds(900))));
    r.SetChannel(1, 0, t0 + milliseconds(1000));
    auto step = r.Poll(t0 + milliseconds(1000));
    CHECK(step.send && *step.send == c && !step.report);
    CHECK(quiet(r.Poll(t0 + milliseconds(1100))));
    // A new size waits for the one in flight.
    r.Request(b, t0 + milliseconds(1200));
    CHECK(quiet(r.Poll(t0 + milliseconds(1900))));
    r.SetActual(1200, 800);
    step = r.Poll(t0 + milliseconds(2000));
    CHECK(step.send && *step.send == b);
    r.SetActual(1000, 700);
    step = r.Poll(t0 + milliseconds(2100));
    CHECK(reports(step, DesktopOutcome::Applied) && step.report->requested == b && step.report->width == 1000);
  }
  {  // No channel: said once, and at once for later sizes.
    ResizeController r(a, 800, 600, t0);
    r.Poll(t0);
    r.Request(b, t0 + milliseconds(100));
    CHECK(quiet(r.Poll(t0 + milliseconds(4900))));
    auto step = r.Poll(t0 + milliseconds(5000));
    CHECK(reports(step, DesktopOutcome::Unsupported) && step.report->width == 800);
    CHECK(quiet(r.Poll(t0 + milliseconds(5100))));
    r.Request(c, t0 + milliseconds(6000));
    CHECK(reports(r.Poll(t0 + milliseconds(6250)), DesktopOutcome::Unsupported));
    r.Request(a, t0 + milliseconds(7000));  // back to what it's showing
    CHECK(reports(r.Poll(t0 + milliseconds(7000)), DesktopOutcome::Applied));
  }
  {  // The server ignores the request, then changes size by itself.
    ResizeController r(a, 800, 600, t0);
    r.Poll(t0);
    r.SetChannel(1, 0, t0);
    r.Request(b, t0);
    CHECK(r.Poll(t0 + milliseconds(300)).send);
    CHECK(reports(r.Poll(t0 + milliseconds(5300)), DesktopOutcome::NotApplied));
    CHECK(quiet(r.Poll(t0 + milliseconds(6000))));
    r.SetActual(1000, 700);
    CHECK(reports(r.Poll(t0 + milliseconds(6100)), DesktopOutcome::Applied));
    r.SetActual(640, 480);
    auto step = r.Poll(t0 + milliseconds(6200));
    CHECK(reports(step, DesktopOutcome::NotApplied) && step.report->width == 640);
  }
  {  // More than the server allows: never sent.
    ResizeController r(a, 800, 600, t0);
    r.Poll(t0);
    r.SetChannel(1, 1000 * 700 - 1, t0);
    r.Request(b, t0);
    CHECK(reports(r.Poll(t0 + milliseconds(300)), DesktopOutcome::TooLarge));
  }
  {  // The channel comes up only after it was given up on: the latest size is sent then.
    ResizeController r(a, 800, 600, t0);
    r.Poll(t0);
    r.Request(b, t0 + milliseconds(100));
    CHECK(reports(r.Poll(t0 + milliseconds(5000)), DesktopOutcome::Unsupported));
    r.Request(c, t0 + milliseconds(6000));
    CHECK(reports(r.Poll(t0 + milliseconds(6250)), DesktopOutcome::Unsupported));
    r.SetChannel(1, 0, t0 + milliseconds(20000));
    auto step = r.Poll(t0 + milliseconds(20000));
    CHECK(step.send && *step.send == c && !step.report);
    r.SetActual(1200, 800);
    CHECK(reports(r.Poll(t0 + milliseconds(20100)), DesktopOutcome::Applied));
    // Nothing is sent for a new channel once the size is right.
    r.SetChannel(2, 0, t0 + milliseconds(21000));
    CHECK(quiet(r.Poll(t0 + milliseconds(21000))));
  }
  {  // The channel is replaced, between two polls, while a request is in flight: sent again on the new one.
    ResizeController r(a, 800, 600, t0);
    r.Poll(t0);
    r.SetChannel(1, 0, t0);
    r.Request(b, t0);
    CHECK(r.Poll(t0 + milliseconds(300)).send);
    r.SetChannel(2, 0, t0 + milliseconds(400));
    auto step = r.Poll(t0 + milliseconds(400));
    CHECK(step.send && *step.send == b);
  }
  {  // The channel goes away with a request in flight, long after connecting: a fresh wait, then an answer.
    ResizeController r(a, 800, 600, t0);
    r.Poll(t0);
    r.SetChannel(1, 0, t0);
    r.Request(b, t0 + milliseconds(60000));
    CHECK(r.Poll(t0 + milliseconds(60300)).send);
    r.SetChannel(0, 0, t0 + milliseconds(60400));
    CHECK(quiet(r.Poll(t0 + milliseconds(60400))));
    CHECK(quiet(r.Poll(t0 + milliseconds(65300))));
    CHECK(reports(r.Poll(t0 + milliseconds(65400)), DesktopOutcome::Unsupported));
  }
  {  // A size no longer wanted is applied after it was given up on: the wanted one is asked for again.
    ResizeController r(a, 800, 600, t0);
    r.Poll(t0);
    r.SetChannel(1, 0, t0);
    r.Request(b, t0);
    CHECK(r.Poll(t0 + milliseconds(300)).send);
    r.Request(a, t0 + milliseconds(400));
    CHECK(reports(r.Poll(t0 + milliseconds(5300)), DesktopOutcome::Applied));
    r.SetActual(1000, 700);
    auto step = r.Poll(t0 + milliseconds(6000));
    CHECK(step.send && *step.send == a && !step.report);
    r.SetActual(800, 600);
    CHECK(reports(r.Poll(t0 + milliseconds(6100)), DesktopOutcome::Applied));
    // After that the server's own changes are only reported, not fought.
    r.SetActual(1000, 700);
    step = r.Poll(t0 + milliseconds(7000));
    CHECK(reports(step, DesktopOutcome::NotApplied) && !step.send);
  }
  {  // Only the UI scale changed.
    ResizeController r(a, 800, 600, t0);
    r.Poll(t0);
    r.SetChannel(1, 0, t0);
    r.Request({800, 600, 200}, t0);
    CHECK(r.Poll(t0 + milliseconds(300)).send);
    CHECK(reports(r.Poll(t0 + milliseconds(400)), DesktopOutcome::Applied));
    CHECK(quiet(r.Poll(t0 + milliseconds(9000))));
  }
}

static void TestTrustGate() {
  {  // Answered before the worker starts waiting: not lost. The first answer counts.
    TrustGate gate;
    uint32_t id = gate.Open();
    CHECK(id != 0 && gate.Resolve(id, true));
    CHECK(!gate.Resolve(id, false));
    CHECK(gate.Await(id));
    CHECK(!gate.Resolve(id, true));  // over
  }
  {  // An answer to an earlier prompt, or another connection's, settles nothing.
    TrustGate before, gate;
    uint32_t other = before.Open();
    uint32_t first = gate.Open();
    CHECK(gate.Resolve(first, false) && !gate.Await(first));
    uint32_t second = gate.Open();
    CHECK(other != first && first != second && other != second);
    CHECK(!gate.Resolve(other, true) && !gate.Resolve(first, true) && !gate.Resolve(0, true));
    CHECK(gate.Resolve(second, false) && !gate.Await(second));
  }
  {  // Wakes a waiting worker, with an answer or by closing.
    TrustGate gate;
    bool trusted = false;
    uint32_t id = gate.Open();
    std::thread worker([&] { trusted = gate.Await(id); });
    CHECK(gate.Resolve(id, true));
    worker.join();
    CHECK(trusted);

    id = gate.Open();
    std::thread stopped([&] { trusted = gate.Await(id); });
    gate.Close();
    stopped.join();
    CHECK(!trusted);
    CHECK(!gate.Resolve(id, true) && gate.Open() == 0 && !gate.Await(0));
  }
}

int main() {
  TestGeometry();
  TestPointerMapping();
  TestKeys();
  TestWheel();
  TestResize();
  TestTrustGate();
  if (failures) std::printf("%d check(s) failed\n", failures);
  return failures ? 1 : 0;
}
