import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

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

/** Metadata is immutable. Read a bounded first-line header once, not the growing transcript each tick. */
export function createSessionProgressReader(format: "omp" | "codex") {
  const roots = new Map<string, Map<string, { identity: string; cwd: string }>>();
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
      try {
        const st = statSync(file.path);
        const identity = `${st.dev}:${st.ino}:${st.birthtimeMs}`;
        let context = contexts.get(file.path);
        if (!context || context.identity !== identity) {
          const fd = openSync(file.path, "r");
          let header: string;
          try {
            const bytes = Buffer.allocUnsafe(64 * 1024);
            const count = readSync(fd, bytes, 0, bytes.length, 0);
            const newline = bytes.subarray(0, count).indexOf(10);
            if (newline < 0) continue; // Retry an incomplete header on the next tick.
            header = bytes.subarray(0, newline).toString("utf8");
          } finally {
            closeSync(fd);
          }
          const row = JSON.parse(header);
          const value = format === "codex" && row.type === "session_meta" ? row.payload :
            format === "omp" && row.type === "session" ? row : null;
          context = { identity, cwd: typeof value?.cwd === "string" ? value.cwd : "" };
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
