// envd: the only process an AI-controlled environment needs.
//
//   envd --stdio [--root /workspace]            MCP over stdin/stdout (spawned via `docker exec -i` / `ssh`)
//   envd --http  [--listen 127.0.0.1:7070]      MCP Streamable HTTP, bearer token required
//
// Environment variables:
//   ENVD_ROOT              workspace root (default /workspace)
//   ENVD_ENV_ID            environment id shown to the model
//   ENVD_TOKEN | ENVD_TOKEN_FILE   bearer token for --http
//   ENVD_LISTEN            host:port for --http
//   ENVD_EXEC_TIMEOUT_MS   default exec timeout (default 120000)
//   ENVD_MAX_OUTPUT_BYTES  cap for stdout / stderr each (default 100000)
//   ENVD_AUDIT_FILE        append one JSON line per tool call (default: stderr)

import { appendFileSync, readFileSync } from "node:fs";
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, type AuditFn } from "./server.ts";
import { Workspace } from "./workspace.ts";

const { values } = parseArgs({
  options: {
    stdio: { type: "boolean" },
    http: { type: "boolean" },
    root: { type: "string" },
    listen: { type: "string" },
    "env-id": { type: "string" },
  },
});

const root = values.root ?? process.env.ENVD_ROOT ?? "/workspace";
const envId = values["env-id"] ?? process.env.ENVD_ENV_ID ?? "default";
const auditFile = process.env.ENVD_AUDIT_FILE;

const audit: AuditFn = (event) => {
  const line = JSON.stringify({ ts: new Date().toISOString(), env: envId, pid: process.pid, ...event });
  if (auditFile) appendFileSync(auditFile, `${line}\n`);
  else process.stderr.write(`${line}\n`);
};

const ws = new Workspace({
  root,
  execTimeoutMs: Number(process.env.ENVD_EXEC_TIMEOUT_MS ?? 120_000),
  maxOutputBytes: Number(process.env.ENVD_MAX_OUTPUT_BYTES ?? 100_000),
  scrubEnv: ["ENVD_TOKEN", "ENVD_TOKEN_FILE"],
});
await ws.init();

if (values.http) {
  await serveHttp();
} else {
  // stdio is the default: it needs no port, no token and no network inside the environment.
  const server = createServer(ws, envId, audit);
  await server.connect(new StdioServerTransport());
  audit({ event: "started", mode: "stdio", root: ws.root });
}

async function serveHttp(): Promise<void> {
  const token = (process.env.ENVD_TOKEN ?? (process.env.ENVD_TOKEN_FILE ? readFileSync(process.env.ENVD_TOKEN_FILE, "utf8") : "")).trim();
  if (!token) {
    console.error("envd --http requires ENVD_TOKEN or ENVD_TOKEN_FILE");
    process.exit(2);
  }
  const expected = Buffer.from(`Bearer ${token}`);
  const listen = values.listen ?? process.env.ENVD_LISTEN ?? "127.0.0.1:7070";
  const idx = listen.lastIndexOf(":");
  const host = listen.slice(0, idx);
  const port = Number(listen.slice(idx + 1));

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://envd");
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, env: envId }));
      return;
    }
    if (url.pathname !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    const got = Buffer.from(req.headers.authorization ?? "");
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
      res.writeHead(401, { "www-authenticate": "Bearer" }).end();
      return;
    }
    // Stateless: a fresh server and transport per request. All state lives in the filesystem.
    const server = createServer(ws, envId, audit);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500).end(String(e));
    }
  });
  await new Promise<void>((resolve) => httpServer.listen(port, host, resolve));
  audit({ event: "started", mode: "http", listen, root: ws.root });
}
