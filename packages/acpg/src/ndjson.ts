import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";

/** Call `onLine` for every newline-terminated line of a stream (ACP and MCP stdio are NDJSON). */
export function readLines(stream: Readable, onLine: (line: string) => void, onEnd?: () => void): void {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
  });
  stream.on("end", () => {
    if (buf.trim()) onLine(buf);
    onEnd?.();
  });
}

export type JsonRpc = {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown> & { _meta?: Record<string, unknown> };
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

/** Append-only JSONL audit log. One file per run; never rewritten. */
export class AuditLog {
  private out: WriteStream;
  readonly file: string;
  private readonly base: Record<string, unknown>;
  private readonly redact: string[];

  constructor(file: string, base: Record<string, unknown>, redact: string[] = []) {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.file = file;
    this.base = base;
    this.redact = redact.filter(Boolean);
    this.out = createWriteStream(file, { flags: "a", mode: 0o600 });
  }

  write(event: Record<string, unknown>): void {
    let line = JSON.stringify({ ts: new Date().toISOString(), ...this.base, ...event });
    for (const secret of this.redact) line = line.replaceAll(secret, "[REDACTED]");
    this.out.write(`${line}\n`);
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.out.end(resolve));
  }
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Deep merge where `b` wins; arrays are replaced, not concatenated (so `tools: []` stays empty). */
export function deepMerge(a: unknown, b: unknown): unknown {
  if (!isPlainObject(a) || !isPlainObject(b)) return b === undefined ? a : b;
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = deepMerge(a[k], v);
  return out;
}
