import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = mkdtempSync(path.join(os.tmpdir(), "envd-ws-"));
const outside = mkdtempSync(path.join(os.tmpdir(), "envd-outside-"));
writeFileSync(path.join(outside, "secret.txt"), "top secret\n");
symlinkSync(outside, path.join(root, "escape"));

const client = new Client({ name: "test", version: "0" });

before(async () => {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(repo, "packages/envd/dist/envd.mjs"), "--stdio", "--root", root, "--env-id", "t1"],
      stderr: "ignore",
    }),
  );
});
after(() => client.close());

async function call(name: string, args: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  return { text: r.content.map((c) => c.text).join(""), isError: !!r.isError };
}

test("lists the workspace tools and instructions", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["edit_file", "exec", "glob", "grep", "list_dir", "read_file", "write_file"]);
  assert.match(client.getInstructions() ?? "", /ONLY way/);
});

test("write, read, edit", async () => {
  assert.equal((await call("write_file", { path: "src/a.txt", content: "one\ntwo\ntwo\n" })).isError, false);
  assert.match((await call("read_file", { path: "src/a.txt" })).text, /1\tone\n2\ttwo\n3\ttwo/);
  assert.match((await call("edit_file", { path: "src/a.txt", old_string: "two", new_string: "2" })).text, /occurs 2 times/);
  assert.equal((await call("edit_file", { path: "src/a.txt", old_string: "two", new_string: "2", replace_all: true })).isError, false);
  assert.match((await call("read_file", { path: path.join(root, "src/a.txt"), offset: 2, limit: 1 })).text, /^2\t2\n\[3 lines total/);
});

test("glob, grep, list_dir", async () => {
  await call("write_file", { path: "src/b.ts", content: "export const needle = 1;\n" });
  assert.match((await call("glob", { pattern: "**/*.ts" })).text, /src\/b\.ts/);
  assert.equal((await call("grep", { pattern: "needle", glob: "*.ts" })).text, "src/b.ts:1:export const needle = 1;");
  assert.match((await call("list_dir", { path: "src" })).text, /a\.txt\nb\.ts/);
});

test("exec runs in the workspace and reports exit codes", async () => {
  const ok = await call("exec", { command: "pwd && echo hi >&2" });
  assert.match(ok.text, /exit_code: 0/);
  assert.ok(ok.text.includes(root));
  assert.match(ok.text, /--- stderr ---\nhi/);
  const bad = await call("exec", { command: "exit 3" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /exit_code: 3/);
  const slow = await call("exec", { command: "sleep 5", timeout_ms: 200 });
  assert.match(slow.text, /killed after 200 ms/);
});

test("refuses paths outside the workspace, including through symlinks", async () => {
  assert.match((await call("read_file", { path: "../../etc/passwd" })).text, /outside the workspace/);
  assert.match((await call("read_file", { path: "/etc/passwd" })).text, /outside the workspace/);
  assert.match((await call("read_file", { path: "escape/secret.txt" })).text, /escapes the workspace/);
  assert.match((await call("write_file", { path: "escape/new.txt", content: "x" })).text, /escapes the workspace/);
});
