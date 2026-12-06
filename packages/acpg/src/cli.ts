import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { ACPG_HOME, expand, getProfile, loadConfig, paths } from "./config.ts";
import { drivers, getDriver } from "./drivers.ts";
import { runGateway } from "./gateway.ts";
import { collectHistory, formatCsv, formatTable } from "./history.ts";
import { listEnvs, loadEnv, newEnvId, removeEnv, saveEnv, validateEnvId } from "./registry.ts";
import { runPrompt } from "./run.ts";
import { mcpTap } from "./tap.ts";

const USAGE = `acpg — run AI agents on this controller host, act only inside isolated environments

Environments
  acpg env create [--driver docker|ssh|http|local] [--id ID] [--seed DIR] [driver options]
      docker: --image acpg-envd:latest --network none --memory 4g --cpus 2 --engine docker|podman
      ssh:    --target user@host [--root DIR] [--ssh-opts "-p 2222"]
      http:   --url https://host/mcp --token-file FILE
      local:  [--root DIR]            (no isolation; development only)
  acpg env list
  acpg env show ID
  acpg env destroy ID [--purge]

Agents
  acpg gateway --env ID [--profile NAME] [--no-tap] [--allow-local-tools]
      Speak ACP on stdio. Configure your ACP client (Zed, an orchestrator, ...) to launch this.
  acpg run (--env ID | --driver NAME --ephemeral) [--profile NAME] [--deny] [-v] PROMPT...
      One-shot headless run. --ephemeral creates the environment and destroys it afterwards.
  acpg login [--profile NAME]      Sign the profile's agent in (stored in the profile's config dir)
  acpg profiles                    List agent profiles

Usage history (from the gateway's audit logs)
  acpg history [--env ID] [--since 2026-12-01] [--until 2027-01-01] [--format table|csv|json]

Internals
  acpg mcp-tap --log FILE [--env ID] [--run ID] -- COMMAND...

State: ${ACPG_HOME}  (set ACPG_HOME to move it)`;

async function main(cmd: string | undefined, argv: string[]): Promise<number> {
  switch (cmd) {
    case "env":
      return envCmd(argv);
    case "gateway": {
      const { values } = parseArgs({ args: argv, options: { env: { type: "string" }, profile: { type: "string" }, "no-tap": { type: "boolean" }, "allow-local-tools": { type: "boolean" } } });
      if (!values.env) throw new Error("gateway needs --env ID");
      const config = loadConfig();
      const { name, profile } = getProfile(config, values.profile);
      return runGateway({ env: await loadEnv(values.env), profileName: name, profile, config, tapMcp: !values["no-tap"], allowLocalTools: values["allow-local-tools"] });
    }
    case "run":
      return runCmd(argv);
    case "login": {
      const { values } = parseArgs({ args: argv, options: { profile: { type: "string" } } });
      const { name, profile } = getProfile(loadConfig(), values.profile);
      if (!profile.loginArgs) throw new Error(`profile ${name} has no loginArgs; provide credentials through its env instead`);
      const argvFull = [...profile.command, ...profile.loginArgs].map(expand);
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const [k, v] of Object.entries(profile.env ?? {})) env[k] = expand(v);
      const child = spawn(argvFull[0], argvFull.slice(1), { stdio: "inherit", env });
      return await new Promise((resolve) => child.on("close", (c) => resolve(c ?? 1)));
    }
    case "history": {
      const { values } = parseArgs({ args: argv, options: { env: { type: "string" }, since: { type: "string" }, until: { type: "string" }, format: { type: "string" } } });
      const turns = await collectHistory({ env: values.env, since: values.since, until: values.until });
      const format = values.format ?? "table";
      if (format === "json") console.log(JSON.stringify(turns, null, 2));
      else if (format === "csv") console.log(formatCsv(turns));
      else if (format === "table") console.log(formatTable(turns));
      else throw new Error(`unknown --format ${format} (table | csv | json)`);
      return 0;
    }
    case "profiles": {
      const cfg = loadConfig();
      for (const [n, p] of Object.entries(cfg.profiles)) {
        console.log(`${n === cfg.defaultProfile ? "*" : " "} ${n.padEnd(16)} ${p.disablesLocalTools ? "" : "[keeps local tools] "}${p.description ?? ""}`);
      }
      return 0;
    }
    case "mcp-tap": {
      const sep = argv.indexOf("--");
      if (sep < 0) throw new Error("mcp-tap: missing -- before the command");
      const { values } = parseArgs({ args: argv.slice(0, sep), options: { log: { type: "string" }, env: { type: "string" }, run: { type: "string" } } });
      if (!values.log) throw new Error("mcp-tap needs --log FILE");
      return mcpTap(values.log, argv.slice(sep + 1), { env: values.env, run: values.run });
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      return 0;
    default:
      throw new Error(`unknown command "${cmd}"\n\n${USAGE}`);
  }
}

const createOptions = {
  driver: { type: "string" },
  id: { type: "string" },
  seed: { type: "string" },
  root: { type: "string" },
  image: { type: "string" },
  network: { type: "string" },
  memory: { type: "string" },
  cpus: { type: "string" },
  engine: { type: "string" },
  target: { type: "string" },
  "ssh-opts": { type: "string" },
  url: { type: "string" },
  "token-file": { type: "string" },
} as const;

async function createEnv(values: Record<string, string | boolean | undefined>, idPrefix?: string) {
  const driverName = String(values.driver ?? "docker");
  const id = values.id ? validateEnvId(String(values.id)) : newEnvId(idPrefix);
  const str = (k: string) => (typeof values[k] === "string" ? (values[k] as string) : undefined);
  const rec = await getDriver(driverName).create(id, {
    root: str("root"),
    seed: str("seed"),
    image: str("image"),
    network: str("network"),
    memory: str("memory"),
    cpus: str("cpus"),
    engine: str("engine"),
    target: str("target"),
    sshOpts: str("ssh-opts"),
    url: str("url"),
    tokenFile: str("token-file"),
  });
  await saveEnv(rec);
  return rec;
}

async function envCmd(argv: string[]): Promise<number> {
  const [sub, ...args] = argv;
  switch (sub) {
    case "create": {
      const { values } = parseArgs({ args, options: createOptions });
      const rec = await createEnv(values);
      console.log(rec.id);
      return 0;
    }
    case "list": {
      const envs = await listEnvs();
      if (!envs.length) console.log("(no environments)");
      for (const e of envs) console.log(`${e.id.padEnd(20)} ${e.driver.padEnd(7)} ${(await getDriver(e.driver).status(e)).padEnd(12)} ${e.root}`);
      return 0;
    }
    case "show": {
      const rec = await loadEnv(args[0] ?? "");
      const { token: _token, ...data } = rec.data as Record<string, unknown>;
      console.log(JSON.stringify({ ...rec, data, status: await getDriver(rec.driver).status(rec), audit: `${paths.audit}/${rec.id}` }, null, 2));
      return 0;
    }
    case "destroy": {
      const { values, positionals } = parseArgs({ args, options: { purge: { type: "boolean" } }, allowPositionals: true });
      for (const id of positionals) {
        const rec = await loadEnv(id);
        await getDriver(rec.driver).destroy(rec, { purge: values.purge });
        await removeEnv(id);
        console.log(`destroyed ${id}`);
      }
      return 0;
    }
    default:
      throw new Error(`env: unknown subcommand "${sub ?? ""}" (create | list | show | destroy); drivers: ${Object.keys(drivers).join(", ")}`);
  }
}

async function runCmd(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      ...createOptions,
      env: { type: "string" },
      ephemeral: { type: "boolean" },
      profile: { type: "string" },
      deny: { type: "boolean" },
      verbose: { type: "boolean", short: "v" },
      "allow-local-tools": { type: "boolean" },
      "no-tap": { type: "boolean" },
    },
  });
  const prompt = positionals.join(" ").trim();
  if (!prompt) throw new Error("run: missing PROMPT");
  if (!values.env && !values.ephemeral) throw new Error("run: give --env ID, or --driver NAME --ephemeral");

  const rec = values.env ? await loadEnv(values.env) : await createEnv(values, "eph");
  if (!values.env) process.stderr.write(`[acpg] created ephemeral environment ${rec.id}\n`);
  try {
    return await runPrompt({
      envId: rec.id,
      profile: values.profile,
      prompt,
      approve: !values.deny,
      verbose: values.verbose,
      allowLocalTools: values["allow-local-tools"],
      gatewayArgs: values["no-tap"] ? ["--no-tap"] : [],
    });
  } finally {
    if (values.ephemeral && !values.env) {
      await getDriver(rec.driver).destroy(rec, { purge: true });
      await removeEnv(rec.id);
      process.stderr.write(`[acpg] destroyed ephemeral environment ${rec.id} (audit logs kept in ${paths.audit}/${rec.id})\n`);
    }
  }
}

// Entry point last, so every top-level declaration above is initialised.
const [cmd, ...rest] = process.argv.slice(2);

try {
  process.exitCode = await main(cmd, rest);
} catch (e) {
  process.stderr.write(`acpg: ${(e as Error).message}\n`);
  process.exitCode = 1;
}
