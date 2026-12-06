// The ACP gateway: an ACP agent towards the client (stdio) that runs the real agent as a child
// process and pins every session to one environment.
//
//   ACP client (Zed, acpg run, an orchestrator, ...)
//        │  stdio ACP
//   ┌────▼──────────────── acpg gateway ─────────────────┐
//   │ initialize   : client fs/terminal capabilities off │
//   │ session/*    : cwd → empty anchor dir              │
//   │                client MCP servers → dropped        │
//   │                + "env" MCP server (envd)           │
//   │                + profile _meta (e.g. tools: [])    │
//   │ fs/*, terminal/* from agent → refused              │
//   │ every message → audit JSONL                        │
//   └────┬───────────────────────────────────────────────┘
//        │  stdio ACP
//   agent (claude-agent-acp / any ACP agent)  ──MCP──►  envd inside the environment

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { type Config, expand, paths, type Profile } from "./config.ts";
import { getDriver, type McpTarget } from "./drivers.ts";
import { AuditLog, deepMerge, isPlainObject, type JsonRpc, readLines } from "./ndjson.ts";
import { ensureAnchor, type EnvRecord } from "./registry.ts";

export interface GatewayOptions {
  env: EnvRecord;
  profileName: string;
  profile: Profile;
  config: Config;
  /** Run a profile whose agent keeps its own local tools (they would act on the controller host). */
  allowLocalTools?: boolean;
  /** Record MCP traffic between agent and envd (stdio targets only). Default true. */
  tapMcp?: boolean;
  input?: Readable;
  output?: Writable;
  log?: (msg: string) => void;
}

const SESSION_METHODS_WITH_CWD = new Set(["session/new", "session/load", "session/resume", "session/fork"]);
const BLOCKED_AGENT_PREFIXES = ["fs/", "terminal/"];

export function newRunId(): string {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
}

/** The MCP server entry (ACP McpServer shape) that the agent will use to reach envd. */
export function envMcpServer(target: McpTarget, name: string, tap: { log: string; env: string; run: string } | undefined): Record<string, unknown> {
  if (target.kind === "http") {
    return { type: "http", name, url: target.url, headers: [{ name: "Authorization", value: `Bearer ${target.token}` }] };
  }
  const argv = tap
    ? [process.execPath, paths.cli, "mcp-tap", "--log", tap.log, "--env", tap.env, "--run", tap.run, "--", ...target.argv]
    : target.argv;
  return { name, command: argv[0], args: argv.slice(1), env: [] };
}

export function environmentPrompt(env: EnvRecord, anchor: string, serverName: string): string {
  return [
    "# Execution environment",
    `This session is bound to the isolated environment "${env.id}" (driver: ${env.driver}). Its workspace root is ${env.root}.`,
    `Every file read, file change and command MUST go through the mcp__${serverName}__* tools; they execute inside that environment.`,
    `The working directory reported elsewhere (${anchor}) is an empty placeholder on the controller host. Do not refer to it.`,
  ].join("\n");
}

export async function runGateway(opts: GatewayOptions): Promise<number> {
  const { env, profile, config } = opts;
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const log = opts.log ?? ((m: string) => process.stderr.write(`[acpg] ${m}\n`));

  if (!profile.disablesLocalTools && !opts.allowLocalTools) {
    throw new Error(
      `profile "${opts.profileName}" does not disable the agent's own local tools, which would run on the controller host. ` +
        "Fix the profile or pass --allow-local-tools if you accept that.",
    );
  }

  const runId = newRunId();
  const auditDir = path.join(paths.audit, env.id);
  const serverName = profile.mcpServerName ?? "env";
  const anchor = await ensureAnchor(env.id);
  const target = await getDriver(env.driver).target(env);
  const tap = opts.tapMcp !== false && target.kind === "stdio" ? { log: path.join(auditDir, `${runId}.mcp.jsonl`), env: env.id, run: runId } : undefined;
  const envServer = envMcpServer(target, serverName, tap);
  const sessionMeta = expandDeep(profile.sessionMeta ?? {}) as Record<string, unknown>;
  const envPrompt = environmentPrompt(env, anchor, serverName);
  const forbiddenModes = new Set(profile.forbiddenModes ?? []);
  const allowedClientMcp = new Set(config.allowClientMcpServers);

  const audit = new AuditLog(path.join(auditDir, `${runId}.acp.jsonl`), { env: env.id, run: runId, profile: opts.profileName, layer: "acp" }, [
    target.kind === "http" ? target.token : "",
  ]);
  audit.write({ event: "start", user: os.userInfo().username, host: os.hostname(), driver: env.driver, root: env.root, anchor, agent: profile.command, mcpTap: tap?.log ?? null });

  const argv = profile.command.map(expand);
  const agentEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(profile.env ?? {})) agentEnv[k] = expand(v);
  agentEnv.ACPG_ENV_ID = env.id;
  agentEnv.ACPG_RUN_ID = runId;

  const agent = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "inherit"], env: agentEnv, cwd: anchor });
  log(`env=${env.id} run=${runId} agent=${argv.join(" ")}`);
  log(`audit: ${audit.file}${tap ? ` , ${tap.log}` : ""}`);

  const toClient = (msg: JsonRpc) => output.write(`${JSON.stringify(msg)}\n`);
  const toAgent = (msg: JsonRpc) => agent.stdin.write(`${JSON.stringify(msg)}\n`);

  // ---- client → agent ---------------------------------------------------------------------
  readLines(input, (line) => {
    let msg: JsonRpc;
    try {
      msg = JSON.parse(line);
    } catch {
      audit.write({ dir: "client->agent", unparsed: line });
      agent.stdin.write(`${line}\n`);
      return;
    }
    const method = msg.method;
    const params = msg.params;

    if (method === "initialize" && isPlainObject(params)) {
      // Without these the agent could ask the *client* (e.g. an editor on the user's machine) to touch host files.
      params.clientCapabilities = { ...(params.clientCapabilities as object), fs: { readTextFile: false, writeTextFile: false }, terminal: false };
      audit.write({ event: "rewrite", method, change: "client fs/terminal capabilities disabled" });
    }

    if (method && SESSION_METHODS_WITH_CWD.has(method) && isPlainObject(params)) {
      const changes: Record<string, unknown> = { cwd: { from: params.cwd, to: anchor } };
      params.cwd = anchor;
      if (Array.isArray(params.additionalDirectories) && params.additionalDirectories.length) {
        changes.additionalDirectories = { dropped: params.additionalDirectories };
        params.additionalDirectories = [];
      }
      const incoming = Array.isArray(params.mcpServers) ? (params.mcpServers as Array<{ name?: string }>) : [];
      const kept = incoming.filter((s) => s.name && s.name !== serverName && allowedClientMcp.has(s.name));
      const dropped = incoming.filter((s) => !kept.includes(s)).map((s) => s.name);
      if (dropped.length) changes.mcpServersDropped = dropped;
      params.mcpServers = [...kept, envServer];
      params._meta = deepMerge(params._meta ?? {}, sessionMeta) as Record<string, unknown>;
      applySystemPrompt(params, profile.systemPrompt ?? "none", envPrompt);
      audit.write({ event: "rewrite", method, change: changes });
    }

    const requestedMode = method === "session/set_mode" ? params?.modeId : method === "session/set_config_option" && params?.configId === "mode" ? params?.value : undefined;
    if (typeof requestedMode === "string" && forbiddenModes.has(requestedMode)) {
      const error = { code: -32602, message: `acpg: mode "${requestedMode}" is forbidden by profile ${opts.profileName}` };
      audit.write({ dir: "client->agent", msg, blocked: error.message });
      if (msg.id !== undefined) toClient({ jsonrpc: "2.0", id: msg.id, error });
      return;
    }

    audit.write({ dir: "client->agent", msg });
    toAgent(msg);
  }, () => agent.stdin.end());

  // ---- agent → client ---------------------------------------------------------------------
  readLines(agent.stdout, (line) => {
    let msg: JsonRpc;
    try {
      msg = JSON.parse(line);
    } catch {
      audit.write({ dir: "agent->client", unparsed: line });
      output.write(`${line}\n`);
      return;
    }
    if (msg.method && BLOCKED_AGENT_PREFIXES.some((p) => msg.method!.startsWith(p))) {
      const error = { code: -32601, message: "acpg: client filesystem/terminal access is disabled; use the environment's MCP tools" };
      audit.write({ dir: "agent->client", msg, blocked: error.message });
      if (msg.id !== undefined) toAgent({ jsonrpc: "2.0", id: msg.id, error });
      return;
    }
    audit.write({ dir: "agent->client", msg });
    toClient(msg);
  });

  const stop = () => agent.kill("SIGTERM");
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);

  const code = await new Promise<number>((resolve) => {
    agent.on("error", (e) => {
      log(`failed to start agent: ${e.message}`);
      audit.write({ event: "agent-spawn-error", error: e.message });
      resolve(127);
    });
    agent.on("close", (c, signal) => resolve(c ?? (signal ? 128 : 1)));
  });
  process.off("SIGTERM", stop);
  process.off("SIGINT", stop);
  audit.write({ event: "exit", code });
  await audit.close();
  return code;
}

function applySystemPrompt(params: Record<string, unknown>, mode: NonNullable<Profile["systemPrompt"]>, text: string): void {
  if (mode === "none") return;
  if (mode === "acp") {
    // ACP `systemPrompt` (append mode). Requires the agent to advertise sessionCapabilities.systemPrompt.
    const sp = isPlainObject(params.systemPrompt) ? params.systemPrompt : undefined;
    const content = Array.isArray(sp?.content) ? sp.content : [];
    params.systemPrompt = { mode: sp?.mode ?? "append", content: [...content, { type: "text", text }] };
    return;
  }
  // "claude-meta": claude-agent-acp's _meta.systemPrompt extension.
  const meta = (params._meta ??= {}) as Record<string, unknown>;
  const current = meta.systemPrompt;
  if (typeof current === "string") meta.systemPrompt = `${current}\n\n${text}`;
  else {
    const obj = isPlainObject(current) ? current : {};
    meta.systemPrompt = { ...obj, append: [obj.append, text].filter(Boolean).join("\n\n") };
  }
}

function expandDeep(v: unknown): unknown {
  if (typeof v === "string") return expand(v);
  if (Array.isArray(v)) return v.map(expandDeep);
  if (isPlainObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expandDeep(x)]));
  return v;
}
