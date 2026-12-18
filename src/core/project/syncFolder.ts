import {
  chmodSync,
  copyFileSync,
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, posix } from "node:path";

export type FolderEntry =
  | { readonly kind: "file"; readonly bytes: string | Uint8Array }
  | { readonly kind: "copy"; readonly from: string; readonly mode?: number }
  | { readonly kind: "dir"; readonly mode?: number };

const CHECKS_MODES = process.platform !== "win32";

function umask(): number {
  return CHECKS_MODES ? process.umask() : 0;
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function fileMode(entry: Exclude<FolderEntry, { kind: "dir" }>, mask: number): number {
  if (entry.kind === "file") return 0o666 & ~mask;
  return entry.mode ?? statSync(entry.from).mode & 0o7777;
}

function sameFile(
  path: string,
  stats: Stats,
  entry: Exclude<FolderEntry, { kind: "dir" }>,
  mask: number,
): boolean {
  if (!stats.isFile()) return false;
  if (CHECKS_MODES && (stats.mode & 0o7777) !== fileMode(entry, mask)) return false;
  if (entry.kind === "copy") {
    if (statSync(entry.from).size !== stats.size) return false;
    return readFileSync(entry.from).equals(readFileSync(path));
  }
  const bytes =
    typeof entry.bytes === "string" ? Buffer.from(entry.bytes) : Buffer.from(entry.bytes);
  return bytes.length === stats.size && bytes.equals(readFileSync(path));
}

function writeEntry(path: string, entry: Exclude<FolderEntry, { kind: "dir" }>): void {
  rmSync(path, { recursive: true, force: true });
  if (entry.kind === "file") writeFileSync(path, entry.bytes);
  else {
    copyFileSync(entry.from, path);
    if (entry.mode !== undefined) chmodSync(path, entry.mode);
  }
}

function parentsOf(path: string): string[] {
  const parents: string[] = [];
  for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent)) {
    parents.push(parent);
  }
  return parents;
}

function existingPaths(folder: string, relative = ""): { path: string; entry: Dirent }[] {
  const found: { path: string; entry: Dirent }[] = [];
  for (const entry of readdirSync(join(folder, ...relative.split("/").filter(Boolean)), {
    withFileTypes: true,
  })) {
    const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
    found.push({ path, entry });
    if (entry.isDirectory()) found.push(...existingPaths(folder, path));
  }
  return found;
}

export function syncFolder(folder: string, entries: ReadonlyMap<string, FolderEntry>): boolean {
  const mask = umask();
  let changed = false;
  const top = lstatOrUndefined(folder);
  if (top !== undefined && !top.isDirectory()) {
    rmSync(folder, { recursive: true, force: true });
    changed = true;
  }
  if (lstatOrUndefined(folder) === undefined) {
    mkdirSync(folder, { recursive: true });
    changed = true;
  }
  const dirs = new Map<string, number | undefined>();
  for (const [path, entry] of entries) {
    for (const parent of parentsOf(path)) if (!dirs.has(parent)) dirs.set(parent, undefined);
    if (entry.kind === "dir") dirs.set(path, entry.mode);
  }
  const existing = existingPaths(folder).sort((a, b) => b.path.length - a.path.length);
  for (const { path, entry } of existing) {
    const wanted = entries.get(path);
    const wantsDir = dirs.has(path);
    const keep = entry.isDirectory()
      ? wantsDir
      : wanted !== undefined && wanted.kind !== "dir" && !wantsDir;
    if (keep) continue;
    rmSync(join(folder, ...path.split("/")), { recursive: true, force: true });
    changed = true;
  }
  const ordered = [...dirs].sort(([a], [b]) => a.split("/").length - b.split("/").length);
  for (const [path, mode] of ordered) {
    const target = join(folder, ...path.split("/"));
    const stats = lstatOrUndefined(target);
    if (stats === undefined) {
      mkdirSync(target);
      if (mode !== undefined) chmodSync(target, mode);
      changed = true;
      continue;
    }
    const wantedMode = mode ?? 0o777 & ~mask;
    if (CHECKS_MODES && (stats.mode & 0o7777) !== wantedMode) {
      chmodSync(target, wantedMode);
      changed = true;
    }
  }
  for (const [path, entry] of entries) {
    if (entry.kind === "dir") continue;
    const target = join(folder, ...path.split("/"));
    const stats = lstatOrUndefined(target);
    if (stats !== undefined && sameFile(target, stats, entry, mask)) continue;
    writeEntry(target, entry);
    changed = true;
  }
  return changed;
}

export function copiedTree(from: string, to: string): Map<string, FolderEntry> {
  const entries = new Map<string, FolderEntry>();
  const walk = (relative: string): void => {
    const source = join(from, ...relative.split("/").filter(Boolean));
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      const absolute = join(source, entry.name);
      const target = posix.join(to, path);
      if (entry.isDirectory()) {
        entries.set(target, { kind: "dir", mode: statSync(absolute).mode & 0o7777 });
        walk(path);
      } else {
        entries.set(target, { kind: "copy", from: absolute });
      }
    }
  };
  entries.set(to, { kind: "dir", mode: statSync(from).mode & 0o7777 });
  walk("");
  return entries;
}
