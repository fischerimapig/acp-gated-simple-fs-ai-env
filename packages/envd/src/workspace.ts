// File and command operations confined to one workspace root.
//
// The security boundary is the environment itself (VM / container): `exec`
// can do anything the envd user can do there. Root confinement for the file
// tools is defence in depth and keeps the model's view of the world simple.

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";

export interface WorkspaceOptions {
  root: string;
  execTimeoutMs: number;
  maxOutputBytes: number;
  /** Environment variables removed from commands started by `exec`. */
  scrubEnv: string[];
}

const SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_LINE_CHARS = 2000;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;

export class Workspace {
  readonly opts: WorkspaceOptions;
  private rootReal: string | undefined;

  constructor(opts: WorkspaceOptions) {
    this.opts = opts;
  }

  async init(): Promise<void> {
    await fs.mkdir(this.opts.root, { recursive: true });
    this.rootReal = await fs.realpath(this.opts.root);
  }

  get root(): string {
    if (!this.rootReal) throw new Error("workspace not initialised");
    return this.rootReal;
  }

  /** Resolve a user-supplied path and refuse anything outside the root, symlinks included. */
  async resolve(p: string | undefined): Promise<string> {
    const abs = path.resolve(this.root, p ?? ".");
    if (!isInside(this.root, abs)) throw new Error(`path is outside the workspace (${this.root}): ${p}`);
    // realpath the deepest existing ancestor so a symlink cannot point outside.
    const missing: string[] = [];
    let cur = abs;
    for (;;) {
      try {
        const real = await fs.realpath(cur);
        const full = path.join(real, ...missing);
        if (!isInside(this.root, full)) throw new Error(`path escapes the workspace via a symlink: ${p}`);
        return full;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        const parent = path.dirname(cur);
        if (parent === cur) throw e;
        missing.unshift(path.basename(cur));
        cur = parent;
      }
    }
  }

  rel(abs: string): string {
    return path.relative(this.root, abs) || ".";
  }

  async readFile(p: string, offset = 1, limit = 2000): Promise<string> {
    const file = await this.resolve(p);
    const buf = await fs.readFile(file);
    if (buf.subarray(0, 8192).includes(0)) throw new Error(`binary file, not shown: ${p}`);
    const lines = buf.toString("utf8").split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const start = Math.max(1, offset);
    const slice = lines.slice(start - 1, start - 1 + limit);
    const width = String(start + slice.length - 1).length;
    const body = slice
      .map((line, i) => {
        const text = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}… [line truncated]` : line;
        return `${String(start + i).padStart(width, " ")}\t${text}`;
      })
      .join("\n");
    const more = start - 1 + slice.length < lines.length;
    return more ? `${body}\n[${lines.length} lines total; continue with offset=${start + slice.length}]` : body;
  }

  async writeFile(p: string, content: string): Promise<string> {
    const file = await this.resolve(p);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, "utf8");
    return `wrote ${Buffer.byteLength(content)} bytes to ${this.rel(file)}`;
  }

  async editFile(p: string, oldString: string, newString: string, replaceAll = false): Promise<string> {
    if (oldString === newString) throw new Error("old_string and new_string are identical");
    const file = await this.resolve(p);
    const text = await fs.readFile(file, "utf8");
    if (oldString === "") throw new Error("old_string must not be empty; use write_file to create a file");
    const count = text.split(oldString).length - 1;
    if (count === 0) throw new Error(`old_string not found in ${this.rel(file)}`);
    if (count > 1 && !replaceAll) {
      throw new Error(`old_string occurs ${count} times in ${this.rel(file)}; add context to make it unique or set replace_all`);
    }
    const next = replaceAll ? text.split(oldString).join(newString) : text.replace(oldString, () => newString);
    await fs.writeFile(file, next, "utf8");
    return `replaced ${replaceAll ? count : 1} occurrence(s) in ${this.rel(file)}`;
  }

  async listDir(p: string | undefined): Promise<string> {
    const dir = await this.resolve(p);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const lines = entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.isSymbolicLink() ? `${e.name}@` : e.name));
    return lines.length ? lines.join("\n") : "(empty directory)";
  }

  async glob(pattern: string, p: string | undefined, max = 1000): Promise<string> {
    const base = await this.resolve(p);
    const out: string[] = [];
    for await (const entry of fs.glob(pattern, { cwd: base, exclude: (name: string) => SKIP_DIRS.has(path.basename(name)) })) {
      out.push(path.relative(this.root, path.join(base, entry)));
      if (out.length >= max) break;
    }
    out.sort();
    if (!out.length) return "(no matches)";
    return out.length >= max ? `${out.join("\n")}\n[stopped after ${max} results]` : out.join("\n");
  }

  async grep(pattern: string, p: string | undefined, opts: { glob?: string; ignoreCase?: boolean; maxResults?: number }): Promise<string> {
    const base = await this.resolve(p);
    const re = new RegExp(pattern, opts.ignoreCase ? "i" : "");
    const max = opts.maxResults ?? 200;
    const matcher = opts.glob ? globToRegExp(opts.glob) : undefined;
    const out: string[] = [];
    const visit = async (abs: string): Promise<boolean> => {
      const st = await fs.lstat(abs);
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(path.basename(abs)) && abs !== base) return true;
        const names = (await fs.readdir(abs)).sort();
        for (const name of names) if (!(await visit(path.join(abs, name)))) return false;
        return true;
      }
      if (!st.isFile() || st.size > MAX_GREP_FILE_BYTES) return true;
      const rel = path.relative(this.root, abs);
      if (matcher && !matcher.test(path.basename(abs)) && !matcher.test(rel)) return true;
      const buf = await fs.readFile(abs);
      if (buf.subarray(0, 8192).includes(0)) return true;
      const lines = buf.toString("utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          out.push(`${rel}:${i + 1}:${lines[i].slice(0, 500)}`);
          if (out.length >= max) return false;
        }
      }
      return true;
    };
    const finished = await visit(base);
    if (!out.length) return "(no matches)";
    return finished ? out.join("\n") : `${out.join("\n")}\n[stopped after ${max} matches]`;
  }

  async exec(command: string, cwd: string | undefined, timeoutMs?: number): Promise<{ text: string; exitCode: number | null }> {
    const dir = await this.resolve(cwd);
    const env = { ...process.env };
    for (const name of this.opts.scrubEnv) delete env[name];
    const timeout = Math.min(timeoutMs ?? this.opts.execTimeoutMs, this.opts.execTimeoutMs * 10);
    return await new Promise((resolve) => {
      const child = spawn("/bin/sh", ["-c", command], { cwd: dir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const stdout = new Capped(this.opts.maxOutputBytes);
      const stderr = new Capped(this.opts.maxOutputBytes);
      child.stdout.on("data", (d: Buffer) => stdout.push(d));
      child.stderr.on("data", (d: Buffer) => stderr.push(d));
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }, timeout);
      const finish = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
        clearTimeout(timer);
        const parts = [`exit_code: ${code ?? "null"}${signal ? ` (signal ${signal})` : ""}${timedOut ? ` (killed after ${timeout} ms timeout)` : ""}`];
        if (error) parts.push(`error: ${error.message}`);
        parts.push(`--- stdout ---\n${stdout.text()}`);
        parts.push(`--- stderr ---\n${stderr.text()}`);
        resolve({ text: parts.join("\n"), exitCode: code });
      };
      child.on("error", (e) => finish(null, null, e));
      child.on("close", (code, signal) => finish(code, signal));
    });
  }
}

class Capped {
  private chunks: Buffer[] = [];
  private size = 0;
  private dropped = 0;
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  push(d: Buffer): void {
    const room = this.max - this.size;
    if (room > 0) {
      const part = d.subarray(0, room);
      this.chunks.push(part);
      this.size += part.length;
    }
    this.dropped += Math.max(0, d.length - Math.max(0, room));
  }
  text(): string {
    const s = Buffer.concat(this.chunks).toString("utf8");
    return this.dropped ? `${s}\n[output truncated: ${this.dropped} more bytes]` : s;
  }
}

export function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Minimal glob → RegExp for grep's file filter: `*`, `**`, `?`, `{a,b}`. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      re += "(?:";
      depth++;
    } else if (c === "}" && depth > 0) {
      re += ")";
      depth--;
    } else if (c === "," && depth > 0) re += "|";
    else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
