import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let tmp = "";

vi.mock("electron", () => ({
  shell: { trashItem: vi.fn(async () => undefined) },
}));

import { applyFolderCompare, diffFolderFile } from "./folder-compare.js";
import { stampLocal } from "../transfer-checks.js";
import { contentVersion, MISSING_VERSION } from "../remote-version.js";

const version = (text: string) => contentVersion(Buffer.from(text));

let left = "";
let right = "";

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-folder-compare-"));
  left = path.join(tmp, "left");
  right = path.join(tmp, "right");
  await fs.mkdir(left);
  await fs.mkdir(right);
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("folder compare apply", () => {
  it("copies left to right only when the previewed source and destination are unchanged", async () => {
    await fs.writeFile(path.join(left, "a.txt"), "left");
    await fs.writeFile(path.join(right, "a.txt"), "right");
    const source = await stampLocal(path.join(left, "a.txt"));
    const destination = await stampLocal(path.join(right, "a.txt"));
    expect(source).not.toBeNull();
    expect(destination).not.toBeNull();

    const result = await applyFolderCompare({
      leftRoot: left,
      rightRoot: right,
      relPath: "a.txt",
      direction: "left-to-right",
      expectedSource: source,
      expectedDestination: destination,
      expectedSourceVersion: version("left"),
      expectedDestinationVersion: version("right"),
    });
    expect(result.status).toBe("copied");
    expect(await fs.readFile(path.join(right, "a.txt"), "utf8")).toBe("left");
  });

  it("does not copy a source that changed after preview", async () => {
    await fs.writeFile(path.join(left, "a.txt"), "old");
    const source = await stampLocal(path.join(left, "a.txt"));
    await fs.writeFile(path.join(left, "a.txt"), "edited");

    const result = await applyFolderCompare({
      leftRoot: left,
      rightRoot: right,
      relPath: "a.txt",
      direction: "left-to-right",
      expectedSource: source,
      expectedDestination: null,
      expectedSourceVersion: version("old"),
      expectedDestinationVersion: MISSING_VERSION,
    });
    expect(result).toMatchObject({ status: "conflict", reason: "source-changed" });
  });

  it("requires explicit confirmation before replacing or creating over a destination", async () => {
    await fs.writeFile(path.join(left, "a.txt"), "left");
    await fs.writeFile(path.join(right, "a.txt"), "existing");
    const source = await stampLocal(path.join(left, "a.txt"));
    const destination = await stampLocal(path.join(right, "a.txt"));

    const preview = await applyFolderCompare({
      leftRoot: left,
      rightRoot: right,
      relPath: "a.txt",
      direction: "left-to-right",
      expectedSource: source,
      expectedDestination: destination,
      expectedSourceVersion: version("left"),
      expectedDestinationVersion: version("existing"),
    });
    expect(preview.status).toBe("copied");

    await fs.writeFile(path.join(right, "a.txt"), "someone else's edit");
    const changed = await applyFolderCompare({
      leftRoot: left,
      rightRoot: right,
      relPath: "a.txt",
      direction: "left-to-right",
      expectedSource: source,
      expectedDestination: destination,
      expectedSourceVersion: version("left"),
      expectedDestinationVersion: version("existing"),
    });
    expect(changed).toMatchObject({ status: "conflict", reason: "destination-changed" });
  });

  it("shows text previews and marks missing sides safely", async () => {
    await fs.writeFile(path.join(left, "a.txt"), "left text");
    const preview = await diffFolderFile({ leftRoot: left, rightRoot: right, relPath: "a.txt" });
    expect(preview.left.text).toBe("left text");
    expect(preview.left.isBinary).toBe(false);
    expect(preview.right.stamp).toBeNull();
  });

  it("detects changed contents even if size and modification time are preserved", async () => {
    const sourcePath = path.join(left, "a.txt");
    const destinationPath = path.join(right, "a.txt");
    await fs.writeFile(sourcePath, "left");
    await fs.writeFile(destinationPath, "old!");
    const preview = await diffFolderFile({ leftRoot: left, rightRoot: right, relPath: "a.txt" });
    const stat = await fs.stat(destinationPath);
    await fs.writeFile(destinationPath, "new!");
    await fs.utimes(destinationPath, stat.atime, stat.mtime);
    const result = await applyFolderCompare({
      leftRoot: left,
      rightRoot: right,
      relPath: "a.txt",
      direction: "left-to-right",
      expectedSource: preview.left.stamp ?? null,
      expectedDestination: await stampLocal(destinationPath),
      expectedSourceVersion: preview.left.version!,
      expectedDestinationVersion: preview.right.version!,
    });
    expect(result).toMatchObject({ status: "conflict", reason: "destination-changed" });
    expect(await fs.readFile(destinationPath, "utf8")).toBe("new!");
  });

  it("checks a confirmed destination again before copying", async () => {
    await fs.writeFile(path.join(left, "a.txt"), "left");
    const destination = path.join(right, "a.txt");
    await fs.writeFile(destination, "first");
    const preview = await diffFolderFile({ leftRoot: left, rightRoot: right, relPath: "a.txt" });
    await fs.writeFile(destination, "second");
    const acceptedStamp = await stampLocal(destination);
    await fs.writeFile(destination, "third");
    const result = await applyFolderCompare({
      leftRoot: left,
      rightRoot: right,
      relPath: "a.txt",
      direction: "left-to-right",
      expectedSource: preview.left.stamp ?? null,
      expectedDestination: acceptedStamp,
      expectedSourceVersion: preview.left.version!,
      expectedDestinationVersion: version("second"),
    });
    expect(result).toMatchObject({ status: "conflict", reason: "destination-changed" });
    expect(await fs.readFile(destination, "utf8")).toBe("third");
  });
});
