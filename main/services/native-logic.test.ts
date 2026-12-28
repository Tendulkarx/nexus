/**
 * Builds and runs the RDP addon's pure C++ tests (view geometry, key and wheel
 * state, resize decisions, certificate prompts). They need only a C++17 compiler, not FreeRDP or
 * macOS; without a compiler they're skipped.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

const source = path.resolve(__dirname, "../../native/nexus-display-host/test/native_logic_test.cpp");
const hasCompiler = spawnSync("c++", ["--version"]).status === 0;

it.skipIf(!hasCompiler)("passes the native addon's logic tests", { timeout: 60_000 }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "nexus-native-"));
  try {
    const binary = path.join(dir, "native_logic_test");
    const build = spawnSync("c++", ["-std=c++17", "-Wall", "-Wextra", "-pthread", source, "-o", binary], {
      encoding: "utf8",
    });
    expect(build.status, build.stderr).toBe(0);
    const run = spawnSync(binary, { encoding: "utf8" });
    expect(run.status, run.stdout).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
