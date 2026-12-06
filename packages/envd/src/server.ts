import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Workspace } from "./workspace.ts";

export type AuditFn = (event: Record<string, unknown>) => void;

const VERSION = "0.1.0";

export function instructions(ws: Workspace, envId: string): string {
  return [
    `You are operating on an isolated environment "${envId}". Its workspace root is ${ws.root}.`,
    "These tools are the ONLY way to read files, change files or run commands. You have no other filesystem or shell.",
    "Paths may be absolute (inside the workspace root) or relative to it. Use exec for builds, tests, git and package managers.",
  ].join("\n");
}

/** Build one MCP server exposing the workspace tools. Cheap: one per HTTP request or stdio session. */
export function createServer(ws: Workspace, envId: string, audit: AuditFn): McpServer {
  const server = new McpServer({ name: "envd", version: VERSION }, { instructions: instructions(ws, envId) });

  const tool = <A extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: A,
    readOnly: boolean,
    run: (args: z.infer<z.ZodObject<A>>) => Promise<string | { text: string; isError?: boolean }>,
  ) => {
    server.registerTool(
      name,
      { description, inputSchema: shape, annotations: { readOnlyHint: readOnly, openWorldHint: false } },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (async (args: any) => {
        const started = Date.now();
        try {
          const r = await run(args);
          const res = typeof r === "string" ? { text: r } : r;
          audit({ tool: name, args: summarize(args), ok: !res.isError, ms: Date.now() - started });
          return { content: [{ type: "text" as const, text: res.text }], isError: res.isError };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          audit({ tool: name, args: summarize(args), ok: false, error: msg, ms: Date.now() - started });
          return { content: [{ type: "text" as const, text: `error: ${msg}` }], isError: true };
        }
      }) as never,
    );
  };

  tool(
    "read_file",
    "Read a UTF-8 text file from the environment. Output lines are prefixed with their 1-based line number and a tab.",
    {
      path: z.string().describe("File path, absolute inside the workspace or relative to its root"),
      offset: z.number().int().min(1).optional().describe("First line to return (1-based)"),
      limit: z.number().int().min(1).max(10000).optional().describe("Maximum number of lines (default 2000)"),
    },
    true,
    (a) => ws.readFile(a.path, a.offset, a.limit),
  );

  tool(
    "write_file",
    "Create or overwrite a text file in the environment. Parent directories are created.",
    { path: z.string(), content: z.string() },
    false,
    (a) => ws.writeFile(a.path, a.content),
  );

  tool(
    "edit_file",
    "Replace an exact string in a file. Fails if old_string is missing, or occurs more than once without replace_all.",
    {
      path: z.string(),
      old_string: z.string(),
      new_string: z.string(),
      replace_all: z.boolean().optional(),
    },
    false,
    (a) => ws.editFile(a.path, a.old_string, a.new_string, a.replace_all),
  );

  tool(
    "list_dir",
    "List a directory in the environment. Directories end with '/', symlinks with '@'.",
    { path: z.string().optional().describe("Directory (default: workspace root)") },
    true,
    (a) => ws.listDir(a.path),
  );

  tool(
    "glob",
    "Find files by glob pattern (e.g. '**/*.ts'). Skips .git and node_modules.",
    { pattern: z.string(), path: z.string().optional().describe("Directory to search from (default: workspace root)") },
    true,
    (a) => ws.glob(a.pattern, a.path),
  );

  tool(
    "grep",
    "Search file contents with a JavaScript regular expression. Returns path:line:text.",
    {
      pattern: z.string(),
      path: z.string().optional().describe("File or directory (default: workspace root)"),
      glob: z.string().optional().describe("Only files whose name or relative path matches, e.g. '*.py'"),
      ignore_case: z.boolean().optional(),
      max_results: z.number().int().min(1).max(5000).optional(),
    },
    true,
    (a) => ws.grep(a.pattern, a.path, { glob: a.glob, ignoreCase: a.ignore_case, maxResults: a.max_results }),
  );

  tool(
    "exec",
    "Run a shell command (/bin/sh -c) inside the environment and return exit code, stdout and stderr. Non-interactive; stdin is closed.",
    {
      command: z.string(),
      cwd: z.string().optional().describe("Working directory (default: workspace root)"),
      timeout_ms: z.number().int().min(1).optional(),
    },
    false,
    async (a) => {
      const r = await ws.exec(a.command, a.cwd, a.timeout_ms);
      return { text: r.text, isError: r.exitCode !== 0 };
    },
  );

  return server;
}

function summarize(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    out[k] = typeof v === "string" && v.length > 300 ? `${v.slice(0, 300)}… (${v.length} chars)` : v;
  }
  return out;
}
