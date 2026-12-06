import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { paths } from "./config.ts";

/**
 * One environment = one isolated place where an AI may act (like a Durable Object: addressed by id,
 * owns its state, reachable only through a narrow interface — here, envd's MCP tools).
 */
export interface EnvRecord {
  id: string;
  driver: string;
  createdAt: string;
  /** Workspace root inside the environment. */
  root: string;
  /** Driver-specific data (container name, ssh target, url, ...). */
  data: Record<string, unknown>;
  labels?: Record<string, string>;
}

export function newEnvId(prefix = "env"): string {
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

export function validateEnvId(id: string): string {
  if (!/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(id)) throw new Error(`invalid environment id: ${id}`);
  return id;
}

const file = (id: string) => path.join(paths.envs, `${validateEnvId(id)}.json`);

export async function saveEnv(rec: EnvRecord): Promise<void> {
  await fs.mkdir(paths.envs, { recursive: true, mode: 0o700 });
  await fs.writeFile(file(rec.id), JSON.stringify(rec, null, 2), { mode: 0o600 });
}

export async function loadEnv(id: string): Promise<EnvRecord> {
  try {
    return JSON.parse(await fs.readFile(file(id), "utf8")) as EnvRecord;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`no such environment: ${id} (see: acpg env list)`);
    throw e;
  }
}

export async function listEnvs(): Promise<EnvRecord[]> {
  let names: string[] = [];
  try {
    names = await fs.readdir(paths.envs);
  } catch {
    return [];
  }
  const recs = await Promise.all(names.filter((n) => n.endsWith(".json")).map((n) => loadEnv(n.slice(0, -5))));
  return recs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function removeEnv(id: string): Promise<void> {
  await fs.rm(file(id), { force: true });
  await fs.rm(path.join(paths.anchors, validateEnvId(id)), { recursive: true, force: true });
}

/**
 * The anchor is an empty controller-side directory used as the agent's `cwd`.
 * Claude Code requires cwd to exist on the machine it runs on; the anchor satisfies that without
 * exposing any real project files, and makes Claude Code's own transcripts
 * ($CLAUDE_CONFIG_DIR/projects/<anchor-path>/...) group per environment.
 */
export async function ensureAnchor(id: string): Promise<string> {
  const dir = path.join(paths.anchors, validateEnvId(id));
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(dir, "README.txt"),
    `Placeholder working directory for environment ${id}.\nThe agent's real workspace is inside the environment and is reachable only through the env MCP tools.\n`,
  );
  return dir;
}
