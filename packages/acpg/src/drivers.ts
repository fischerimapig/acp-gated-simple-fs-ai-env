// Environment drivers. A driver knows how to create / destroy an environment and how to reach envd
// inside it. The "tunnel" is whatever the driver already trusts: `docker exec -i`, `ssh`, or HTTPS.
// No AI code, model credentials or agent settings are ever placed in an environment.

import { execFile, spawnSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ACPG_HOME, paths } from "./config.ts";
import type { EnvRecord } from "./registry.ts";

const run = promisify(execFile);

/** How the agent reaches envd. stdio targets are spawned by the agent on the controller host. */
export type McpTarget = { kind: "stdio"; argv: string[] } | { kind: "http"; url: string; token: string };

export interface CreateOptions {
  root?: string;
  /** Host directory whose contents are copied into the workspace once, at creation. */
  seed?: string;
  [key: string]: string | undefined;
}

export interface Driver {
  readonly description: string;
  create(id: string, opts: CreateOptions): Promise<EnvRecord>;
  destroy(rec: EnvRecord, opts: { purge?: boolean }): Promise<void>;
  status(rec: EnvRecord): Promise<string>;
  target(rec: EnvRecord): Promise<McpTarget>;
}

function which(cmd: string): string {
  const r = spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
  const p = r.stdout.trim();
  if (r.status !== 0 || !p) throw new Error(`${cmd} not found on PATH`);
  return p;
}

function requireBundle(): string {
  if (!existsSync(paths.envdBundle)) throw new Error(`envd bundle missing: ${paths.envdBundle} (run: npm run build)`);
  return paths.envdBundle;
}

function shQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

const now = () => new Date().toISOString();

// ---------------------------------------------------------------------------------------------
// docker: one container per environment. Default network "none": the environment has no egress.
// envd is started per agent session with `docker exec -i`, so no port is published at all.
// ---------------------------------------------------------------------------------------------
const docker: Driver = {
  description: "Container per environment (docker/podman). Options: image, network (default none), memory, cpus, seed",
  async create(id, opts) {
    const bin = which(opts.engine ?? "docker");
    const image = opts.image ?? "acpg-envd:latest";
    const name = `acpg-${id}`;
    const root = opts.root ?? "/workspace";
    const args = ["run", "-d", "--init", "--name", name, "--label", `acpg.env=${id}`, "--network", opts.network ?? "none"];
    if (opts.memory) args.push("--memory", opts.memory);
    if (opts.cpus) args.push("--cpus", opts.cpus);
    args.push(image, "sleep", "infinity");
    await run(bin, args);
    if (opts.seed) {
      await run(bin, ["cp", `${path.resolve(opts.seed)}/.`, `${name}:${root}`]);
      // docker cp writes as root; hand the files to the image's user.
      await run(bin, ["exec", "-u", "0", name, "sh", "-c", `chown -R "$(stat -c %u:%g ${shQuote(root)})" ${shQuote(root)}`]).catch(() => {});
    }
    return { id, driver: "docker", createdAt: now(), root, data: { bin, container: name, image } };
  },
  async destroy(rec) {
    await run(String(rec.data.bin), ["rm", "-f", String(rec.data.container)]);
  },
  async status(rec) {
    try {
      const { stdout } = await run(String(rec.data.bin), ["inspect", "-f", "{{.State.Status}}", String(rec.data.container)]);
      return stdout.trim();
    } catch {
      return "missing";
    }
  },
  async target(rec) {
    return {
      kind: "stdio",
      argv: [String(rec.data.bin), "exec", "-i", "-e", `ENVD_ENV_ID=${rec.id}`, String(rec.data.container), "node", "/opt/envd/envd.mjs", "--stdio", "--root", rec.root],
    };
  },
};

// ---------------------------------------------------------------------------------------------
// ssh: an existing VM. Only node (>= 20) is required there; envd is copied as a single file.
// ---------------------------------------------------------------------------------------------
const ssh: Driver = {
  description: "Existing VM over ssh (needs node >= 20 on the VM). Options: target (user@host, required), root, sshOpts, seed",
  async create(id, opts) {
    const target = opts.target;
    if (!target) throw new Error("ssh driver needs --target user@host");
    const bin = which("ssh");
    const sshOpts = (opts.sshOpts ?? "").split(" ").filter(Boolean);
    const root = opts.root ?? `acpg-workspaces/${id}`;
    const base = [...sshOpts, "-o", "BatchMode=yes", target];
    const { stdout } = await run(bin, [...base, "node --version"]);
    if (Number(stdout.trim().replace(/^v/, "").split(".")[0]) < 20) throw new Error(`node >= 20 required on ${target}, found ${stdout.trim()}`);
    await run(bin, [...base, `mkdir -p .acpg-envd ${shQuote(root)}`]);
    await pipeFile(bin, [...base, "cat > .acpg-envd/envd.mjs"], requireBundle());
    if (opts.seed) {
      const tar = spawnSync("tar", ["-C", path.resolve(opts.seed), "-cf", "-", "."], { maxBuffer: 1 << 30 });
      if (tar.status !== 0) throw new Error(`tar failed: ${tar.stderr}`);
      const r = spawnSync(bin, [...base, `tar -C ${shQuote(root)} -xf -`], { input: tar.stdout });
      if (r.status !== 0) throw new Error(`seeding failed: ${r.stderr}`);
    }
    return { id, driver: "ssh", createdAt: now(), root, data: { bin, target, sshOpts } };
  },
  async destroy(rec, opts) {
    if (!opts.purge) return;
    const d = rec.data as { bin: string; target: string; sshOpts: string[] };
    await run(d.bin, [...d.sshOpts, "-o", "BatchMode=yes", d.target, `rm -rf ${shQuote(rec.root)}`]);
  },
  async status(rec) {
    const d = rec.data as { bin: string; target: string; sshOpts: string[] };
    try {
      await run(d.bin, [...d.sshOpts, "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", d.target, "test -f .acpg-envd/envd.mjs"]);
      return "reachable";
    } catch {
      return "unreachable";
    }
  },
  async target(rec) {
    const d = rec.data as { bin: string; target: string; sshOpts: string[] };
    const remote = `ENVD_ENV_ID=${shQuote(rec.id)} exec node .acpg-envd/envd.mjs --stdio --root ${shQuote(rec.root)}`;
    return { kind: "stdio", argv: [d.bin, "-T", ...d.sshOpts, "-o", "BatchMode=yes", d.target, remote] };
  },
};

// ---------------------------------------------------------------------------------------------
// http: attach to an envd already running with --http somewhere (k8s pod, cloud VM, ...).
// ---------------------------------------------------------------------------------------------
const httpDriver: Driver = {
  description: "Attach to a running `envd --http`. Options: url (required, .../mcp), tokenFile (required), root",
  async create(id, opts) {
    if (!opts.url || !opts.tokenFile) throw new Error("http driver needs --url and --token-file");
    const token = (await fs.readFile(opts.tokenFile, "utf8")).trim();
    return { id, driver: "http", createdAt: now(), root: opts.root ?? "/workspace", data: { url: opts.url, token } };
  },
  async destroy() {},
  async status(rec) {
    try {
      const res = await fetch(new URL("/healthz", String(rec.data.url)));
      return res.ok ? "reachable" : `http ${res.status}`;
    } catch {
      return "unreachable";
    }
  },
  async target(rec) {
    return { kind: "http", url: String(rec.data.url), token: String(rec.data.token) };
  },
};

// ---------------------------------------------------------------------------------------------
// local: a directory on the controller host. NO ISOLATION — for development and tests only.
// ---------------------------------------------------------------------------------------------
const local: Driver = {
  description: "Directory on the controller host. NO isolation; development and tests only. Options: root, seed",
  async create(id, opts) {
    const root = path.resolve(opts.root ?? path.join(ACPG_HOME, "local-envs", id));
    await fs.mkdir(root, { recursive: true });
    if (opts.seed) await fs.cp(path.resolve(opts.seed), root, { recursive: true });
    return { id, driver: "local", createdAt: now(), root, data: {} };
  },
  async destroy(rec, opts) {
    if (opts.purge) await fs.rm(rec.root, { recursive: true, force: true });
  },
  async status(rec) {
    return existsSync(rec.root) ? "present" : "missing";
  },
  async target(rec) {
    return { kind: "stdio", argv: [process.execPath, requireBundle(), "--stdio", "--root", rec.root, "--env-id", rec.id] };
  },
};

export const drivers: Record<string, Driver> = { docker, ssh, http: httpDriver, local };

export function getDriver(name: string): Driver {
  const d = drivers[name];
  if (!d) throw new Error(`unknown driver "${name}" (known: ${Object.keys(drivers).join(", ")})`);
  return d;
}

async function pipeFile(bin: string, args: string[], file: string): Promise<void> {
  const input = await fs.readFile(file);
  const r = spawnSync(bin, args, { input });
  if (r.status !== 0) throw new Error(`${bin} ${args.join(" ")} failed: ${r.stderr}`);
}
