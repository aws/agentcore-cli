import { realpathSync, watch } from "node:fs";
import { basename, dirname } from "node:path";

export type FileWatcher = (path: string, onChange: () => void, signal: AbortSignal) => void;

/**
 * Watch one file, debouncing the editor's burst of change events into a single
 * callback. Watching stops when the signal aborts; a missing file or an
 * unsupported platform fails quietly, because watching is a convenience and
 * never load-bearing.
 */
export const watchFile: FileWatcher = (path, onChange, signal, debounceMs = 150) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Many editors save by renaming a new file over the old one. A watch on the file itself stays
    // with the replaced file and misses every later save, so watch its folder instead.
    const target = realpathSync(path);
    const name = basename(target);
    const watcher = watch(dirname(target), (_event, changed) => {
      if (changed !== null && changed !== name) return;
      clearTimeout(timer);
      timer = setTimeout(onChange, debounceMs);
    });
    watcher.on("error", () => watcher.close());
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        watcher.close();
      },
      { once: true },
    );
  } catch {
    // Watching is best-effort.
  }
};
