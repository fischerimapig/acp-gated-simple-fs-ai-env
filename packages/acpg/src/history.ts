// `acpg history`: usage history built from the gateway's ACP audit logs.
// One row per prompt turn: who/when/which environment, the prompt, the tools used, tokens and cost.
// The audit logs are append-only and never pruned by acpg, unlike Claude Code's own transcripts.

import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { paths } from "./config.ts";

export interface Turn {
  ts: string;
  endedAt?: string;
  env: string;
  run: string;
  profile?: string;
  user?: string;
  sessionId?: string;
  prompt: string;
  response?: string;
  stopReason?: string;
  tools: string[];
  usage?: { inputTokens?: number; outputTokens?: number; cachedReadTokens?: number; cachedWriteTokens?: number; totalTokens?: number };
  model?: string;
  /** Cost of this turn in USD as reported by the agent (difference of the session's cumulative cost). */
  costUsd?: number;
}

export interface HistoryOptions {
  env?: string;
  since?: string;
  until?: string;
}

type Line = { ts: string; env: string; run: string; profile?: string; user?: string; dir?: string; event?: string; msg?: any };

export async function collectHistory(o: HistoryOptions = {}): Promise<Turn[]> {
  if (!existsSync(paths.audit)) return [];
  const envs = o.env ? [o.env] : await fs.readdir(paths.audit);
  const turns: Turn[] = [];
  for (const env of envs) {
    const dir = path.join(paths.audit, env);
    if (!existsSync(dir)) continue;
    for (const f of (await fs.readdir(dir)).filter((n) => n.endsWith(".acp.jsonl")).sort()) {
      turns.push(...parseRun(await fs.readFile(path.join(dir, f), "utf8")));
    }
  }
  return turns
    .filter((t) => (!o.since || t.ts >= o.since) && (!o.until || t.ts < o.until))
    .sort((a, b) => a.ts.localeCompare(b.ts));
}

export function parseRun(text: string): Turn[] {
  const turns: Turn[] = [];
  const open = new Map<string, Turn>(); // JSON-RPC id of session/prompt → turn
  const active = new Map<string, Turn>(); // sessionId → turn in progress
  const sessionCost = new Map<string, number>(); // sessionId → cumulative cost at last turn end
  const latestCost = new Map<string, number>();
  let user: string | undefined;

  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let l: Line;
    try {
      l = JSON.parse(raw);
    } catch {
      continue;
    }
    if (l.event === "start" && l.user) user = l.user;
    const m = l.msg;
    if (!m) continue;

    if (l.dir === "client->agent" && m.method === "session/prompt") {
      const turn: Turn = {
        ts: l.ts,
        env: l.env,
        run: l.run,
        profile: l.profile,
        user: l.user ?? user,
        sessionId: m.params?.sessionId,
        prompt: (m.params?.prompt ?? [])
          .map((b: any) => (b.type === "text" ? b.text : b.type === "resource_link" ? `[${b.uri}]` : `[${b.type}]`))
          .join("\n"),
        response: "",
        tools: [],
      };
      open.set(String(m.id), turn);
      if (turn.sessionId) active.set(turn.sessionId, turn);
      turns.push(turn);
      continue;
    }

    if (l.dir === "agent->client" && m.method === "session/update") {
      const sid = m.params?.sessionId;
      const u = m.params?.update ?? {};
      const turn = active.get(sid);
      if (u.sessionUpdate === "usage_update") {
        if (typeof u.cost?.amount === "number") latestCost.set(sid, u.cost.amount);
        if (turn && u._meta?.["_claude/model"]) turn.model = u._meta["_claude/model"];
      }
      if (!turn) continue;
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") turn.response += u.content.text;
      if (u.sessionUpdate === "tool_call") turn.tools.push(u.title ?? u.kind ?? "tool");
      continue;
    }

    if (l.dir === "agent->client" && m.method === undefined && open.has(String(m.id))) {
      const turn = open.get(String(m.id))!;
      open.delete(String(m.id));
      turn.endedAt = l.ts;
      turn.stopReason = m.result?.stopReason ?? (m.error ? `error: ${m.error.message}` : undefined);
      if (m.result?.usage) turn.usage = m.result.usage;
      const sid = turn.sessionId ?? "";
      if (latestCost.has(sid)) {
        const total = latestCost.get(sid)!;
        turn.costUsd = Math.max(0, total - (sessionCost.get(sid) ?? 0));
        sessionCost.set(sid, total);
      }
      active.delete(sid);
    }
  }
  return turns;
}

export function formatTable(turns: Turn[]): string {
  if (!turns.length) return "(no history)";
  const rows = turns.map((t) => [
    t.ts.replace("T", " ").slice(0, 19),
    t.env,
    t.user ?? "",
    t.stopReason ?? "(running)",
    String(t.usage?.totalTokens ?? ""),
    t.costUsd !== undefined ? t.costUsd.toFixed(4) : "",
    String(t.tools.length),
    oneLine(t.prompt, 60),
  ]);
  const head = ["time (UTC)", "env", "user", "stop", "tokens", "usd", "tools", "prompt"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (r: string[]) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]))).join("  ");
  const total = turns.reduce((s, t) => s + (t.costUsd ?? 0), 0);
  const tokens = turns.reduce((s, t) => s + (t.usage?.totalTokens ?? 0), 0);
  return [fmt(head), ...rows.map(fmt), "", `${turns.length} turns, ${tokens} tokens, ${total.toFixed(4)} USD (as reported by the agent)`].join("\n");
}

export function formatCsv(turns: Turn[]): string {
  const cols = ["ts", "endedAt", "env", "run", "profile", "user", "sessionId", "model", "stopReason", "inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "totalTokens", "costUsd", "tools", "prompt", "response"];
  const esc = (v: unknown) => {
    const s = v === undefined || v === null ? "" : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const lines = turns.map((t) =>
    [t.ts, t.endedAt, t.env, t.run, t.profile, t.user, t.sessionId, t.model, t.stopReason, t.usage?.inputTokens, t.usage?.outputTokens, t.usage?.cachedReadTokens, t.usage?.cachedWriteTokens, t.usage?.totalTokens, t.costUsd, t.tools.join(" | "), t.prompt, t.response]
      .map(esc)
      .join(","),
  );
  return [cols.join(","), ...lines].join("\n");
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
