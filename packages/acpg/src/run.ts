// `acpg run`: a minimal headless ACP client. It starts `acpg gateway` as its agent, sends one
// prompt, streams the answer to stdout and tool activity to stderr. Several `acpg run` processes
// may target the same environment at once (agents collaborating on one workspace).

import { spawn } from "node:child_process";
import { paths } from "./config.ts";
import { type JsonRpc, readLines } from "./ndjson.ts";

export interface RunOptions {
  envId: string;
  profile?: string;
  prompt: string;
  /** Answer permission requests with allow (default) or reject. The environment is the sandbox. */
  approve: boolean;
  verbose?: boolean;
  allowLocalTools?: boolean;
  /** Extra args for `acpg gateway`. */
  gatewayArgs?: string[];
}

export async function runPrompt(o: RunOptions): Promise<number> {
  const args = [paths.cli, "gateway", "--env", o.envId, ...(o.profile ? ["--profile", o.profile] : []), ...(o.allowLocalTools ? ["--allow-local-tools"] : []), ...(o.gatewayArgs ?? [])];
  const gw = spawn(process.execPath, args, { stdio: ["pipe", "pipe", o.verbose ? "inherit" : "pipe"] });
  const gwIn = gw.stdin!;
  const gwOut = gw.stdout!;
  let gwStderr = "";
  gw.stderr?.on("data", (d) => (gwStderr += d));

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error & { code?: number; data?: unknown }) => void }>();
  const send = (m: JsonRpc) => gwIn.write(`${JSON.stringify(m)}\n`);
  const request = (method: string, params: Record<string, unknown>) =>
    new Promise<any>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ jsonrpc: "2.0", id, method, params });
    });

  const err = (s: string) => process.stderr.write(s);
  const toolTitles = new Map<string, string>();

  readLines(gwOut, (line) => {
    const msg = JSON.parse(line) as JsonRpc;
    if (msg.method === undefined && typeof msg.id === "number") {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p?.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code, data: msg.error.data }));
      else p?.resolve(msg.result);
      return;
    }
    if (msg.method === "session/update") {
      const u = (msg.params as any)?.update ?? {};
      switch (u.sessionUpdate) {
        case "agent_message_chunk":
          if (u.content?.type === "text") process.stdout.write(u.content.text);
          break;
        case "agent_thought_chunk":
          if (o.verbose && u.content?.type === "text") err(u.content.text);
          break;
        case "tool_call":
          toolTitles.set(u.toolCallId, u.title ?? u.kind ?? "tool");
          err(`\n[tool] ${u.title ?? u.kind}${o.verbose && u.rawInput ? ` ${JSON.stringify(u.rawInput)}` : ""}\n`);
          break;
        case "tool_call_update":
          if (u.status === "completed" || u.status === "failed") err(`[tool ${u.status}] ${toolTitles.get(u.toolCallId) ?? u.toolCallId}\n`);
          break;
      }
      return;
    }
    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      const options = ((msg.params as any)?.options ?? []) as Array<{ optionId: string; kind: string }>;
      const wanted = o.approve ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
      const choice = options.find((x) => wanted.includes(x.kind));
      send({ jsonrpc: "2.0", id: msg.id, result: { outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" } } });
      return;
    }
    if (msg.method !== undefined && msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `acpg run does not support ${msg.method}` } });
    }
  });

  const exited = new Promise<number>((resolve) => gw.on("close", (c) => resolve(c ?? 1)));

  try {
    const init = await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "acpg-run", version: "0.1.0" },
    });
    let session: { sessionId: string };
    try {
      session = await request("session/new", { cwd: process.cwd(), mcpServers: [] });
    } catch (e) {
      const code = (e as { code?: number }).code;
      if (code === -32000) {
        const methods = (init?.authMethods ?? []).map((m: { id: string; name?: string }) => m.name ?? m.id).join(", ");
        err(`\nauthentication required (${methods}). Run: acpg login${o.profile ? ` --profile ${o.profile}` : ""}  — or set ANTHROPIC_API_KEY / Bedrock / Vertex credentials.\n`);
      }
      throw e;
    }
    const res = await request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: o.prompt }] });
    process.stdout.write("\n");
    err(`[stop] ${res?.stopReason ?? "unknown"} session=${session.sessionId}\n`);
    gwIn.end();
    await exited;
    return res?.stopReason === "end_turn" ? 0 : 1;
  } catch (e) {
    err(`\nerror: ${(e as Error).message}\n`);
    if (gwStderr && !o.verbose) err(gwStderr);
    gwIn.end();
    gw.kill("SIGTERM");
    await exited;
    return 1;
  }
}
