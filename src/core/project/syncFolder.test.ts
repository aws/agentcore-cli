import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copiedTree, type FolderEntry, syncFolder } from "./syncFolder";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function temp(): string {
  const directory = mkdtempSync(join(tmpdir(), "sync-folder-"));
  directories.push(directory);
  return directory;
}

const OLD = new Date("2001-01-01T00:00:00Z");

function age(folder: string, relative: string): void {
  utimesSync(join(folder, ...relative.split("/")), OLD, OLD);
}

function wasRewritten(folder: string, relative: string): boolean {
  return statSync(join(folder, ...relative.split("/"))).mtimeMs !== OLD.getTime();
}

function tree(folder: string, relative = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(join(folder, relative), { withFileTypes: true })) {
    const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
    const stats = statSync(join(folder, path));
    const mode = process.platform === "win32" ? "" : (stats.mode & 0o7777).toString(8);
    if (entry.isDirectory()) {
      out[`${path}/`] = mode;
      Object.assign(out, tree(folder, path));
    } else {
      out[path] = `${mode}:${readFileSync(join(folder, path)).toString("base64")}`;
    }
  }
  return out;
}

function source(): string {
  const root = temp();
  writeFileSync(join(root, "tool"), "#!/bin/sh\n");
  mkdirSync(join(root, "packs", "base"), { recursive: true });
  writeFileSync(join(root, "packs", "base", "pack.toml"), "[pack]\n");
  return root;
}

function entriesFor(root: string, profile = "name = 1\n"): Map<string, FolderEntry> {
  return new Map<string, FolderEntry>([
    ["profile.toml", { kind: "file", bytes: profile }],
    ["tool", { kind: "copy", from: join(root, "tool"), mode: 0o755 }],
    ...copiedTree(join(root, "packs"), "resources"),
  ]);
}

describe("syncFolder", () => {
  test("writes every entry into a folder that does not exist", () => {
    const root = source();
    const folder = join(temp(), "dist");

    expect(syncFolder(folder, entriesFor(root))).toBe(true);

    expect(readFileSync(join(folder, "profile.toml"), "utf8")).toBe("name = 1\n");
    expect(readFileSync(join(folder, "resources", "base", "pack.toml"), "utf8")).toBe("[pack]\n");
    if (process.platform !== "win32") {
      expect(statSync(join(folder, "tool")).mode & 0o777).toBe(0o755);
    }
  });

  test("writes no file when the folder already holds every entry", () => {
    const root = source();
    const folder = join(temp(), "dist");
    syncFolder(folder, entriesFor(root));
    for (const file of ["profile.toml", "tool", "resources/base/pack.toml"]) age(folder, file);

    expect(syncFolder(folder, entriesFor(root))).toBe(false);

    for (const file of ["profile.toml", "tool", "resources/base/pack.toml"]) {
      expect(wasRewritten(folder, file)).toBe(false);
    }
  });

  test("rewrites only the entry that changed", () => {
    const root = source();
    const folder = join(temp(), "dist");
    syncFolder(folder, entriesFor(root));
    for (const file of ["profile.toml", "tool"]) age(folder, file);

    expect(syncFolder(folder, entriesFor(root, "name = 2\n"))).toBe(true);

    expect(readFileSync(join(folder, "profile.toml"), "utf8")).toBe("name = 2\n");
    expect(wasRewritten(folder, "profile.toml")).toBe(true);
    expect(wasRewritten(folder, "tool")).toBe(false);
  });

  test("rewrites a copy whose source changed", () => {
    const root = source();
    const folder = join(temp(), "dist");
    syncFolder(folder, entriesFor(root));
    writeFileSync(join(root, "packs", "base", "pack.toml"), "[kcap]\n");

    expect(syncFolder(folder, entriesFor(root))).toBe(true);

    expect(readFileSync(join(folder, "resources", "base", "pack.toml"), "utf8")).toBe("[kcap]\n");
  });

  test("removes the files and folders that no entry names", () => {
    const root = source();
    const folder = join(temp(), "dist");
    syncFolder(folder, entriesFor(root));
    mkdirSync(join(folder, "ffi"), { recursive: true });
    writeFileSync(join(folder, "ffi", "stale.so"), "old");
    writeFileSync(join(folder, "resources", "stale.toml"), "old");

    expect(syncFolder(folder, entriesFor(root))).toBe(true);

    expect(existsSync(join(folder, "ffi"))).toBe(false);
    expect(existsSync(join(folder, "resources", "stale.toml"))).toBe(false);
  });

  test("replaces a folder that stands where a file goes, and a file where a folder goes", () => {
    const root = source();
    const folder = join(temp(), "dist");
    mkdirSync(join(folder, "profile.toml"), { recursive: true });
    writeFileSync(join(folder, "resources"), "not a folder");

    syncFolder(folder, entriesFor(root));

    expect(readFileSync(join(folder, "profile.toml"), "utf8")).toBe("name = 1\n");
    expect(readFileSync(join(folder, "resources", "base", "pack.toml"), "utf8")).toBe("[pack]\n");
  });

  test.skipIf(process.platform === "win32")("restores a mode that someone changed", () => {
    const root = source();
    const folder = join(temp(), "dist");
    syncFolder(folder, entriesFor(root));
    chmodSync(join(folder, "tool"), 0o644);

    expect(syncFolder(folder, entriesFor(root))).toBe(true);

    expect(statSync(join(folder, "tool")).mode & 0o777).toBe(0o755);
  });

  test("leaves the same tree as a sync into an empty folder", () => {
    const root = source();
    const kept = join(temp(), "dist");
    syncFolder(kept, entriesFor(root, "name = 1\n"));
    writeFileSync(join(kept, "stale"), "old");
    chmodSync(join(kept, "tool"), 0o700);
    syncFolder(kept, entriesFor(root, "name = 2\n"));
    const fresh = join(temp(), "dist");

    syncFolder(fresh, entriesFor(root, "name = 2\n"));

    expect(tree(kept)).toEqual(tree(fresh));
  });
});
