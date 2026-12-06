import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(repo, "packages/acpg/src/cli.ts");
const home = mkdtempSync(path.join(os.tmpdir(), "acpg-home-"));
const env = { ...process.env, ACPG_HOME: home };

writeFileSync(
  path.join(home, "config.json"),
  JSON.stringify({
    defaultProfile: "mock",
    profiles: {
      mock: {
        command: [process.execPath, path.join(repo, "test/fixtures/mock-agent.mjs")],
        env: { MOCK_PROFILE_ENV: "${ACPG_HOME}/x" },
        sessionMeta: { claudeCode: { options: { tools: [], settingSources: [] } } },
        systemPrompt: "acp",
        disablesLocalTools: true,
        forbiddenModes: ["bypassPermissions"],
      },
      leaky: { command: [process.execPath, "-e", ""], disablesLocalTools: false },
    },
  }),
);

const acpg = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
const envId = acpg("env", "create", "--driver", "local", "--id", "t-env").trim();

test("acpg run pins the session to the environment", () => {
  const r = spawnSync(process.execPath, [cli, "run", "--env", envId, "hello"], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const seen = JSON.parse(r.stdout.trim());
  const anchor = path.join(home, "anchors", envId);

  // client capabilities are switched off, and the agent's attempt to use them is refused by the gateway
  assert.deepEqual(seen.clientCapabilities.fs, { readTextFile: false, writeTextFile: false });
  assert.equal(seen.clientCapabilities.terminal, false);
  assert.match(seen.fsAttempt.error.message, /disabled/);

  // cwd → anchor, profile _meta merged, environment prompt appended, only the env MCP server
  assert.equal(seen.sessionNew.cwd, anchor);
  assert.deepEqual(seen.sessionNew._meta.claudeCode.options.tools, []);
  assert.match(seen.sessionNew.systemPrompt.content[0].text, new RegExp(`environment "${envId}"`));
  assert.deepEqual(seen.sessionNew.mcpServers.map((s: { name: string }) => s.name), ["env"]);
  assert.deepEqual(seen.env, { ACPG_ENV_ID: envId, MOCK_PROFILE_ENV: `${home}/x` });

  // the tools really execute in the environment
  assert.deepEqual(seen.tools, ["edit_file", "exec", "glob", "grep", "list_dir", "read_file", "write_file"]);
  assert.match(seen.exec, /from-env/);
  const rec = JSON.parse(readFileSync(path.join(home, "envs", `${envId}.json`), "utf8"));
  assert.equal(readFileSync(path.join(rec.root, "made.txt"), "utf8"), "from-env\n");
  assert.equal(existsSync(path.join(anchor, "made.txt")), false);

  // permission requests are answered by acpg run
  assert.deepEqual(seen.permission, { outcome: { outcome: "selected", optionId: "yes" } });

  // both audit layers were written
  const files = readdirSync(path.join(home, "audit", envId));
  const acp = files.find((f) => f.endsWith(".acp.jsonl"))!;
  const mcp = files.find((f) => f.endsWith(".mcp.jsonl"))!;
  const acpLog = readFileSync(path.join(home, "audit", envId, acp), "utf8");
  const mcpLog = readFileSync(path.join(home, "audit", envId, mcp), "utf8");
  assert.match(acpLog, /"method":"session\/prompt"/);
  assert.match(acpLog, /"blocked":"acpg: client filesystem/);
  assert.match(mcpLog, /echo from-env/);
});

test("gateway drops client MCP servers and extra dirs, and blocks forbidden modes", async () => {
  const gw = spawn(process.execPath, [cli, "gateway", "--env", envId], { env, stdio: ["pipe", "pipe", "ignore"] });
  const replies = new Map<number, any>();
  let buf = "";
  gw.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (m.id !== undefined) replies.set(m.id, m);
    }
  });
  const send = (m: object) => gw.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  const wait = async (id: number) => {
    for (let n = 0; n < 200 && !replies.has(id); n++) await new Promise((r) => setTimeout(r, 25));
    return replies.get(id);
  };
  send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true } } });
  await wait(1);
  send({
    id: 2,
    method: "session/new",
    params: { cwd: "/home/someone/project", additionalDirectories: ["/home/someone/other"], mcpServers: [{ name: "host-fs", command: "/usr/bin/host-mcp", args: [], env: [] }] },
  });
  assert.equal((await wait(2)).result.sessionId, "s1");
  send({ id: 3, method: "session/set_mode", params: { sessionId: "s1", modeId: "bypassPermissions" } });
  assert.match((await wait(3)).error.message, /forbidden/);
  send({ id: 4, method: "session/set_mode", params: { sessionId: "s1", modeId: "default" } });
  assert.deepEqual((await wait(4)).result, {});
  gw.stdin.end();
  await new Promise((r) => gw.on("close", r));

  const dir = path.join(home, "audit", envId);
  const log = readdirSync(dir)
    .filter((f) => f.endsWith(".acp.jsonl"))
    .map((f) => readFileSync(path.join(dir, f), "utf8"))
    .join("");
  assert.match(log, /"mcpServersDropped":\["host-fs"\]/);
  assert.match(log, /"additionalDirectories":\{"dropped":\["\/home\/someone\/other"\]\}/);
});

test("profiles that keep local tools are refused unless explicitly allowed", () => {
  const r = spawnSync(process.execPath, [cli, "gateway", "--env", envId, "--profile", "leaky"], { env, encoding: "utf8", input: "" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /does not disable the agent's own local tools/);
});

test("acpg history reports each prompt turn with tools, tokens and cost", () => {
  const turns = JSON.parse(acpg("history", "--env", envId, "--format", "json"));
  const t = turns.find((x: { prompt: string }) => x.prompt === "hello");
  assert.ok(t, JSON.stringify(turns));
  assert.equal(t.stopReason, "end_turn");
  assert.deepEqual(t.tools, ["env: exec"]);
  assert.equal(t.usage.totalTokens, 12);
  assert.equal(t.costUsd, 0.25);
  assert.equal(t.model, "mock-model");
  assert.equal(t.user, os.userInfo().username);
  assert.match(t.response, /clientCapabilities/);
  assert.match(acpg("history", "--format", "csv").split("\n")[0], /^ts,endedAt,env,run/);
  assert.match(acpg("history", "--env", envId), /1 turns, 12 tokens, 0.2500 USD/);
});

test("env list / destroy", () => {
  assert.match(acpg("env", "list"), new RegExp(`${envId}\\s+local\\s+present`));
  assert.match(acpg("env", "destroy", envId, "--purge"), /destroyed/);
  assert.match(acpg("env", "list"), /no environments/);
});
