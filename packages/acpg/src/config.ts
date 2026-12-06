import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root (this file lives in packages/acpg/src). */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** All controller-side state: environment records, anchors, audit logs, agent config dirs. */
export const ACPG_HOME = path.resolve(process.env.ACPG_HOME ?? path.join(os.homedir(), ".acpg"));

export const paths = {
  envs: path.join(ACPG_HOME, "envs"),
  anchors: path.join(ACPG_HOME, "anchors"),
  audit: path.join(ACPG_HOME, "audit"),
  envdBundle: path.join(REPO_ROOT, "packages/envd/dist/envd.mjs"),
  cli: path.join(REPO_ROOT, "packages/acpg/src/cli.ts"),
};

/**
 * An agent profile: how to start one ACP agent and what to force on every session.
 * Profiles are the single place where "AI settings" live; environments never see them.
 */
export interface Profile {
  description?: string;
  /** argv of the ACP agent (stdio). `${REPO_ROOT}` and `${ACPG_HOME}` are expanded. */
  command: string[];
  /** Extra environment for the agent process (credentials come from the controller's own env). */
  env?: Record<string, string>;
  /** argv appended to `command` for `acpg login`. */
  loginArgs?: string[];
  /** Deep-merged into `_meta` of session/new, session/load, session/resume, session/fork. */
  sessionMeta?: Record<string, unknown>;
  /** How to tell the model where its workspace is. "claude-meta" uses _meta.systemPrompt.append. */
  systemPrompt?: "claude-meta" | "acp" | "none";
  /** True when sessionMeta actually removes the agent's own local tools. Gateway refuses to start otherwise unless --allow-local-tools. */
  disablesLocalTools: boolean;
  /** Session modes the client may not switch to (e.g. bypassPermissions). */
  forbiddenModes?: string[];
  /** Name of the MCP server that carries the environment tools (tool names become mcp__<name>__*). */
  mcpServerName?: string;
}

export interface Config {
  defaultProfile: string;
  profiles: Record<string, Profile>;
  /** Client-supplied MCP servers allowed through the gateway (by name). Everything else is dropped. */
  allowClientMcpServers: string[];
}

/** `$ACPG_HOME/config.json` overrides `config/acpg.json` from the repository (a company fork edits the latter). */
export function loadConfig(): Config {
  const files = [path.join(REPO_ROOT, "config/acpg.json"), path.join(ACPG_HOME, "config.json")];
  let cfg: Config = { defaultProfile: "claude-code", profiles: {}, allowClientMcpServers: [] };
  for (const f of files) {
    if (!existsSync(f)) continue;
    const raw = JSON.parse(readFileSync(f, "utf8")) as Partial<Config>;
    cfg = {
      defaultProfile: raw.defaultProfile ?? cfg.defaultProfile,
      profiles: { ...cfg.profiles, ...raw.profiles },
      allowClientMcpServers: raw.allowClientMcpServers ?? cfg.allowClientMcpServers,
    };
  }
  return cfg;
}

export function getProfile(cfg: Config, name?: string): { name: string; profile: Profile } {
  const n = name ?? cfg.defaultProfile;
  const p = cfg.profiles[n];
  if (!p) throw new Error(`unknown profile "${n}" (known: ${Object.keys(cfg.profiles).join(", ") || "none"})`);
  return { name: n, profile: p };
}

export function expand(s: string): string {
  return s.replaceAll("${REPO_ROOT}", REPO_ROOT).replaceAll("${ACPG_HOME}", ACPG_HOME);
}
