# acp-gated-simple-fs-ai-env

AI エージェント（Claude Code など）を**管理用ホスト 1 か所**で動かし、ファイル操作とコマンド実行だけを**隔離された環境（コンテナ / VM）の中**で行わせるための雛形。

- 環境には AI のコード・認証情報・設定を一切置かない。置くのは小さな MCP デーモン `envd`（Node 単一ファイル）だけ。
- AI の設定・認証・会話履歴・監査ログはホストに集約される。
- エージェントとは ACP（Agent Client Protocol）で話すので、Zed などの ACP クライアントや自作のオーケストレータから使える。

調査結果と規約面の整理は [docs/feasibility.md](docs/feasibility.md) を参照。

## 考え方（Cloudflare Workers / Durable Objects との対応）

| Cloudflare | このリポジトリ |
|---|---|
| Worker：状態を持たず、設定は中央管理 | **エージェント**（`profiles`）：ホストで起動。認証・設定・ログは 1 か所 |
| Durable Object：ID で指定する、状態を持った単位 | **環境**（`acpg env`）：ID ごとのコンテナ / VM。作成・破棄が自由 |
| DO への狭い API | **envd** の 7 ツール（read/write/edit/list/glob/grep/exec）。AI が環境に触れる唯一の経路 |
| リクエストログ | **ゲートウェイ**が ACP と MCP の全通信を JSONL で記録 |

複数エージェントの協業は「同じ環境 ID に複数のエージェントをつなぐ」、単発実行は「環境ごと作って捨てる（`--ephemeral`）」。

## 構成

```
 ACP クライアント（Zed / acpg run / 自作オーケストレータ）
        │ ACP (stdio)
 ┌──────▼───────────── acpg gateway（ホスト）─────────────────┐
 │ initialize  : クライアントの fs/terminal 機能を無効化       │
 │ session/*   : cwd → 環境ごとの空ディレクトリ（anchor）     │
 │               クライアント由来の MCP サーバー・追加 dir を除去│
 │               + "env" MCP サーバー（envd への接続）を注入     │
 │               + プロファイルの _meta（tools: [] 等）を注入    │
 │               + 「作業場所は環境の中」というシステムプロンプト│
 │ fs/*・terminal/* 要求 → 拒否 / 禁止モードへの切替 → 拒否   │
 │ 全メッセージ → $ACPG_HOME/audit/<env>/<run>.acp.jsonl       │
 └──────┬─────────────────────────────────────────────────────┘
        │ ACP (stdio)
 claude-agent-acp → Claude Code（組み込みツール無効・ホスト設定無視）
        │ MCP (stdio)   ← acpg mcp-tap が全呼び出しを .mcp.jsonl に記録
        │ docker exec -i / ssh / HTTPS
 ┌──────▼────────── 環境（コンテナ / VM）──────────┐
 │ envd --stdio  （/workspace 配下のみ操作）       │
 └────────────────────────────────────────────────┘
```

## 必要なもの

- 管理用ホスト：Node.js 22.18 以上（TypeScript をそのまま実行）、Docker または Podman（docker ドライバを使う場合）
- 環境側：docker ドライバなら同梱イメージ。ssh ドライバなら Node.js 20 以上だけ。

## クイックスタート

```bash
npm install
```

```bash
npm run build
```

```bash
docker build -f images/envd/Dockerfile -t acpg-envd:latest .
```

認証（どれか 1 つ）。認証情報はホストの `$ACPG_HOME/agents/claude-code` にだけ保存される：

```bash
node packages/acpg/src/cli.ts login
```

または `ANTHROPIC_API_KEY`、`CLAUDE_CODE_USE_BEDROCK=1`、`CLAUDE_CODE_USE_VERTEX=1` などを環境変数で渡す。

環境を作って実行：

```bash
node packages/acpg/src/cli.ts env create --driver docker --id demo --seed ./my-project
```

```bash
node packages/acpg/src/cli.ts run --env demo "テストを実行して、失敗していれば直して"
```

使い捨て（作成 → 実行 → 破棄。監査ログは残る）：

```bash
node packages/acpg/src/cli.ts run --driver docker --ephemeral "Python で素数を列挙するスクリプトを書いて実行して"
```

`npm link -w packages/acpg` すると `acpg` コマンドとして使える。

## コマンド

| コマンド | 内容 |
|---|---|
| `acpg env create --driver docker\|ssh\|http\|local [--id ID] [--seed DIR]` | 環境を作成。docker は既定で `--network none`（外部通信なし）。`--network bridge` で許可 |
| `acpg env list` / `show ID` / `destroy ID [--purge]` | 一覧・詳細・破棄 |
| `acpg gateway --env ID [--profile NAME]` | stdio で ACP を話す。ACP クライアントの起動コマンドに指定する |
| `acpg run --env ID "PROMPT"` | ヘッドレス実行。権限確認は自動許可（`--deny` で自動拒否）。`-v` で詳細 |
| `acpg login [--profile NAME]` | プロファイルのエージェントにサインイン |
| `acpg profiles` | プロファイル一覧 |
| `acpg history [--env ID] [--since] [--until] [--format table\|csv\|json]` | 使用履歴（プロンプト単位） |

### ドライバ

| ドライバ | 環境 | envd への経路 | 備考 |
|---|---|---|---|
| `docker` | 環境ごとにコンテナ | `docker exec -i` | ポート公開なし。`--engine podman` 可。`--memory` `--cpus` |
| `ssh` | 既存の VM | `ssh` | envd を 1 ファイルだけ転送。`--target user@host` |
| `http` | どこかで `envd --http` が動いている | HTTPS + Bearer トークン | k8s やクラウド VM 向け |
| `local` | ホストのディレクトリ | 子プロセス | **隔離なし。開発・テスト専用** |

### Zed から使う（例）

Zed の `settings.json`（書式は Zed のバージョンにより異なる場合あり）：

```json
{
  "agent_servers": {
    "Claude @ demo": {
      "type": "custom",
      "command": "node",
      "args": ["/path/to/acp-gated-simple-fs-ai-env/packages/acpg/src/cli.ts", "gateway", "--env", "demo"]
    }
  }
}
```

Zed が開いているフォルダはエージェントに渡らない（cwd は anchor に置き換わる）。AI が触れるのは環境 `demo` の `/workspace` だけ。

### 複数エージェントの協業

同じ環境 ID を指定すれば、同じ `/workspace` を共有する（envd はセッションごとに起動するステートレスなプロセスで、状態はファイルシステムだけ）。

```bash
node packages/acpg/src/cli.ts run --env demo "API を実装して" &
node packages/acpg/src/cli.ts run --env demo "API のテストを書いて" &
wait
```

## 設定（会社向けフォーク時に編集する場所）

- `config/acpg.json`：エージェントのプロファイル。`$ACPG_HOME/config.json` で個人上書き可。
  - `command`：ACP エージェントの起動コマンド
  - `env`：エージェントに渡す環境変数（`CLAUDE_CONFIG_DIR`、OpenTelemetry、Bedrock など）
  - `sessionMeta`：全セッションに強制する `_meta`（Claude Code では `tools: []` と `settingSources: []`）
  - `disablesLocalTools`：エージェント自身のツールを無効化できているか。`false` のプロファイルは `--allow-local-tools` なしでは起動を拒否する
  - `forbiddenModes`：切り替えを禁止する権限モード
  - `allowClientMcpServers`：ACP クライアントが渡す MCP サーバーのうち通してよいもの（既定は全部除去）
- `config/claude-code/managed-settings.example.json`：管理用ホストの `/etc/claude-code/managed-settings.json` に置くひな形（組み込みツール禁止、フック無効、bypass 禁止、OpenTelemetry 送信先の固定）。**ホスト上のすべての Claude Code 利用に効く**ので、専用の管理用ホストで使うこと。
- `images/envd/Dockerfile`：環境に入れるツール（`--build-arg PACKAGES=...`）

## 使用履歴を見る

ゲートウェイの監査ログ（追記のみ・acpg は削除しない）から、プロンプト 1 回ごとの履歴を出す。

```bash
node packages/acpg/src/cli.ts history
```

```
time (UTC)           env    user   stop      tokens  usd     tools  prompt
2026-12-06 14:37:14  demo   alice  end_turn  15442   0.0528  2      テストを実行して、失敗していれば直して
```

```bash
node packages/acpg/src/cli.ts history --since 2026-12-01 --until 2027-01-01 --format csv > usage-2026-12.csv
```

`--env ID` で絞り込み、`--format json` で応答本文・使ったツール名まで含めて出力。列は 日時・環境・実行した OS ユーザー・終了理由・モデル・トークン（入力/出力/キャッシュ）・費用（エージェント報告値）・ツール・プロンプト・応答。

### 記録されるもの

| ファイル | 内容 |
|---|---|
| `$ACPG_HOME/audit/<env>/<run>.acp.jsonl` | クライアント ⇄ エージェントの全 ACP メッセージ、ゲートウェイによる書き換え・拒否。`acpg history` の元データ |
| `$ACPG_HOME/audit/<env>/<run>.mcp.jsonl` | エージェント ⇄ envd の全 MCP メッセージ（ツールの引数と結果そのもの） |
| `$ACPG_HOME/agents/claude-code/projects/<anchor>/*.jsonl` | Claude Code 自身の会話履歴（環境 ID ごとに分かれる。既定 30 日で自動削除） |
| 環境内 `ENVD_AUDIT_FILE`（任意） | envd 側から見たツール呼び出し |

監査ログはホストのファイルなので、提出が必要なら `$ACPG_HOME/audit` を定期的に社内ストレージへ転送する運用にする。中央で集めたい場合は OpenTelemetry（`managed-settings.example.json`）も併用できる。

### Claude Team プランで使う場合

- `acpg login` は claude.ai アカウント（Team の席）でサインインする（`--claudeai`）。認証情報はホストの `$ACPG_HOME/agents/claude-code` だけに保存される。
- 個人アカウントでのサインインを防ぐなら、管理用ホストの managed settings に `"forceLoginOrgUUID": "<Team の組織 UUID>"` を追加する（Claude Code のドキュメント上、Agent SDK 経由のログインにも適用される）。
- Team の管理画面（claude.ai の Claude Code analytics）にも利用状況が出るが、ACP / Agent SDK 経由の利用がどこまで集計されるかは未確認。社内提出用の一次記録は `acpg history` を使う。

## セキュリティ上の前提と限界

- **境界は環境（コンテナ / VM）そのもの**。`exec` は環境内で何でもできる。envd のパス制限（`/workspace` 外・シンボリックリンク経由の拒否）は補助的なもの。
- **AI が見られる情報 = 環境に入れた情報**。入れてはいけない情報は環境に入れない、が運用ルールになる。環境から外への通信は docker ドライバでは既定で遮断。
- 管理用ホストは信頼できる前提（エージェント本体・認証情報・ログがある）。環境側からホストへ到達する経路は envd の stdio だけ。
- Claude Code の組み込みツール無効化は claude-agent-acp の `_meta.claudeCode.options` 拡張に依存する。アダプタのバージョンは固定しているので、更新時は実機で `acpg run` を確認すること。
- ssh ドライバは実 VM での動作未確認。

## 開発

```bash
npm test
```

```bash
npm run typecheck
```

テストはモックの ACP エージェントで、ゲートウェイの書き換え・拒否・監査ログと、envd のツール・パス制限を確認する（認証情報は不要）。

## ディレクトリ

```
packages/envd/    環境内デーモン（MCP サーバー）。esbuild で dist/envd.mjs 1 ファイルにする
packages/acpg/    ホスト側 CLI（環境管理・ゲートウェイ・ヘッドレス実行・MCP 記録）
config/           プロファイル、Claude Code の managed settings ひな形
images/envd/      環境用コンテナイメージ
docs/             調査結果
test/             テスト（node:test）
```
