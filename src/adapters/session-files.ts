import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";

type SessionFile = { path: string; mtime: number };

/** Shared by delivery verification and progress detection; never reads transcript bodies. */
export function collectJsonlFiles(root: string, sinceMs: number): SessionFile[] {
  const results: SessionFile[] = [];
  const walk = (target: string): void => {
    try {
      const st = statSync(target);
      if (st.isFile()) {
        if (target.endsWith(".jsonl") && st.mtimeMs >= sinceMs) results.push({ path: target, mtime: st.mtimeMs });
      } else if (st.isDirectory()) {
        for (const entry of readdirSync(target)) walk(join(target, entry));
      }
    } catch {
      // Session files can disappear while the harness rotates them.
    }
  };
  walk(root);
  return results.sort((a, b) => b.mtime - a.mtime);
}

/** Read only complete prefix rows; the caller reuses the bounded buffer across files. */
export function readJsonlPrefix(path: string, buffer: Buffer): string {
  const fd = openSync(path, "r");
  try {
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    const end = count === buffer.length ? buffer.lastIndexOf(10, count - 1) + 1 : count;
    return buffer.toString("utf8", 0, end);
  } finally {
    closeSync(fd);
  }
}

/** Cache immutable session metadata; incomplete prefixes are retried only when the file changes. */
export function createSessionProgressReader(format: "omp" | "codex") {
  const limit = 64 * 1024;
  type Context = { identity: string; cwd: string | null; size: number; mtime: number };
  const roots = new Map<string, Map<string, Context>>();
  let bytes: Buffer | undefined;
  return (root: string, cwd: string): number | null => {
    let contexts = roots.get(root);
    if (!contexts) {
      contexts = new Map();
      roots.set(root, contexts);
    }
    const files = collectJsonlFiles(root, 0);
    const present = new Set(files.map((file) => file.path));
    for (const path of contexts.keys()) if (!present.has(path)) contexts.delete(path);
    for (const file of files) {
      // Harness change journals are not transcripts, even if they contain session-shaped data.
      if (basename(file.path) === "changes.jsonl") continue;
      try {
        const st = statSync(file.path);
        const identity = `${st.dev}:${st.ino}:${st.birthtimeMs}`;
        let context = contexts.get(file.path);
        if (!context || context.identity !== identity || (context.cwd === null &&
          (st.size < context.size || (context.size < limit &&
            (st.size !== context.size || st.mtimeMs !== context.mtime))))) {
          const fd = openSync(file.path, "r");
          let count: number;
          bytes ??= Buffer.allocUnsafe(limit);
          try {
            count = readSync(fd, bytes, 0, bytes.length, 0);
          } finally {
            closeSync(fd);
          }
          let sessionCwd: string | null = null;
          let start = 0;
          while (start < count) {
            const end = bytes.indexOf(10, start);
            if (end < 0 || end >= count) break; // Never parse a partially written final row.
            try {
              const row = JSON.parse(bytes.subarray(start, end).toString("utf8"));
              const value = format === "codex" && row?.type === "session_meta" ? row.payload :
                format === "omp" && row?.type === "session" ? row : null;
              if (typeof value?.cwd === "string") {
                sessionCwd = value.cwd;
                break;
              }
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error;
              // An unrelated malformed prefix row must not hide later session metadata.
            }
            start = end + 1;
          }
          // null is pending, not a successful match. Do not reread unchanged files or full negative prefixes.
          context = { identity, cwd: sessionCwd, size: st.size, mtime: st.mtimeMs };
          contexts.set(file.path, context);
        }
        // Deliberately match cwd, not session ID: child sessions count too.
        if (context.cwd === cwd) return file.mtime;
      } catch {
        // Unreadable or partial session metadata cannot establish progress.
      }
    }
    return null;
  };
}
