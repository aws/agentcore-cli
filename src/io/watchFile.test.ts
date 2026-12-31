import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitFor } from "../testing";
import { watchFile } from "./watchFile";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function tempFile(): string {
  dir = mkdtempSync(join(tmpdir(), "watch-"));
  const path = join(dir, "agentcore.json");
  writeFileSync(path, "{}");
  return path;
}

test("debounces a burst of edits into a single callback and stops on abort", async () => {
  const path = tempFile();
  const controller = new AbortController();
  let calls = 0;
  watchFile(path, () => calls++, controller.signal);
  // Bun registers the macOS kqueue watch off-thread, so edits written before it is live are dropped.
  await Bun.sleep(100);

  writeFileSync(path, '{"a":1}');
  writeFileSync(path, '{"a":2}');
  await waitFor(() => calls > 0);
  expect(calls).toBe(1);

  controller.abort();
  writeFileSync(path, '{"a":3}');
  await Bun.sleep(250);
  expect(calls).toBe(1);
});

test("keeps reporting edits after the file is replaced by a rename", async () => {
  const path = tempFile();
  const controller = new AbortController();
  let calls = 0;
  watchFile(path, () => calls++, controller.signal);
  await Bun.sleep(100);

  try {
    for (const save of [1, 2, 3]) {
      const before = calls;
      writeFileSync(`${path}.tmp`, `{"a":${save}}`);
      renameSync(`${path}.tmp`, path);
      await waitFor(() => calls > before);
    }
  } finally {
    controller.abort();
  }
});

test("ignores changes to other files in the same folder", async () => {
  const path = tempFile();
  const controller = new AbortController();
  let calls = 0;
  watchFile(path, () => calls++, controller.signal);
  await Bun.sleep(100);

  writeFileSync(join(dir!, ".env.local"), "A=1");
  await Bun.sleep(250);
  controller.abort();
  expect(calls).toBe(0);
});

test.skipIf(process.platform === "win32")(
  "reports edits to the file a symlink points to",
  async () => {
    const path = tempFile();
    const link = join(dir!, "link.json");
    symlinkSync(path, link);
    const controller = new AbortController();
    let calls = 0;
    watchFile(link, () => calls++, controller.signal);
    await Bun.sleep(100);

    writeFileSync(path, '{"a":1}');
    try {
      await waitFor(() => calls > 0);
    } finally {
      controller.abort();
    }
  },
);

test("a missing file fails quietly rather than throwing", () => {
  expect(() =>
    watchFile(
      join(tmpdir(), "does-not-exist-agentcore.json"),
      () => {},
      new AbortController().signal,
    ),
  ).not.toThrow();
});
