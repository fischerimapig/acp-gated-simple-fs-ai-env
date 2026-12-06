// `acpg mcp-tap --log FILE -- argv...`
// Transparent stdio relay that records every MCP message between the agent and envd on the
// controller host. This is the tool-level audit trail: exact arguments and exact results.

import { spawn } from "node:child_process";
import { AuditLog, readLines } from "./ndjson.ts";

export async function mcpTap(logFile: string, argv: string[], base: Record<string, unknown>): Promise<number> {
  if (!argv.length) throw new Error("mcp-tap: missing command after --");
  const log = new AuditLog(logFile, { ...base, layer: "mcp" });
  log.write({ event: "start", argv });
  const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "inherit"] });

  readLines(process.stdin, (line) => {
    log.write({ dir: "agent->env", msg: safeParse(line) });
    child.stdin.write(`${line}\n`);
  }, () => child.stdin.end());

  readLines(child.stdout, (line) => {
    log.write({ dir: "env->agent", msg: safeParse(line) });
    process.stdout.write(`${line}\n`);
  });

  const code = await new Promise<number>((resolve) => {
    child.on("error", (e) => {
      log.write({ event: "spawn-error", error: e.message });
      resolve(127);
    });
    child.on("close", (c) => resolve(c ?? 1));
  });
  log.write({ event: "exit", code });
  await log.close();
  return code;
}

function safeParse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return { unparsed: line };
  }
}
