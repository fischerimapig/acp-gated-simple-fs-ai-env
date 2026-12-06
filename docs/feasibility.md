# 実現可能性調査（2026-12-06 時点）

> 目的：社内で使う AI エージェントの「動作環境」を VM / コンテナに切り出し、AI 本体（Claude Code 等）は管理用ホスト 1 か所に置いたまま、ACP で接続して使えるか。

## 結論

**実現可能。ただし「ACP のクライアント機能（`fs/*`・`terminal/*`）で環境へ中継する」方式では成立しない。**
成立するのは「**エージェント本体のツールを全部無効化し、環境の中で動く MCP サーバー（envd）だけを渡す**」方式で、本リポジトリはこれを実装している。実機（claude-agent-acp 0.115.0 + Claude Code）で、モデルが持つツールが `mcp__env__*` の 7 つだけになり、ファイル作成・コマンド実行が環境側でのみ行われることを確認済み。

| 案 | 内容 | 判定 |
|---|---|---|
| 当初案 | ホストのエージェント → ACP クライアントの `fs/*`・`terminal/*` → VM | ✕ アダプタが使っていない／ACP v2 で廃止 |
| **A（採用）** | ホストのエージェント（組み込みツール無効）→ MCP（stdio over `docker exec`/`ssh`、または HTTPS）→ VM 内 envd | ◎ |
| B | VM 内でエージェントを動かし ACP を WebSocket でホストへ | △ VM ごとに Claude Code・認証情報・会話履歴が散る |

## 1. ACP 仕様

- 安定版は **ACP v1**（schema 1.22.0, 2026-11-23）。**v2 は 2026-11-20 から Preview**。
- 標準トランスポートは **stdio のみ**（クライアントがエージェントを子プロセスとして起動）。HTTP/WebSocket は Draft RFD（SDK には experimental 実装あり）。
- v1 のクライアント機能 `fs/read_text_file`・`fs/write_text_file`・`terminal/*` は「テキストファイルの読み書き」と「コマンド実行」だけで、一覧・検索・削除・バイナリは無い。
- **v2 ではこれらが削除される**（RFD "v2 Client Filesystem and Terminal Execution Surface"）。理由は「普及せず、多くのエージェントが独自サンドボックスへ移行しているため」。代替として仕様側が示しているのは「**クライアントが専用の MCP サーバーをエージェントに渡すこと**」。
- `session/new` の `mcpServers` でクライアントが MCP サーバーを渡せる（stdio は全エージェント必須、http は `mcpCapabilities.http`）。stdio の MCP サーバーは**エージェント側のマシンで起動される**。

参照：agentclientprotocol.com の protocol/transports, protocol/file-system, protocol/terminals, protocol/session-setup, rfds/v2/client-filesystem-terminal-capabilities, announcements/acp-v2-preview

## 2. Claude Code の ACP アダプタ（claude-agent-acp）

- `github.com/agentclientprotocol/claude-agent-acp`（旧 zed-industries/claude-code-acp）。v0.115.0（2026-12-04）。Claude Agent SDK 経由で Claude Code 本体を起動する。
- **v0.18.0（2026-02-18）以降、ツールを ACP クライアントへ回さない**。Read/Write/Edit/Bash/Glob/Grep/WebFetch/サブエージェント等はすべてアダプタが動くホスト上で実行される（issue #339 でクローズ、復活予定なし）。
- 一方で `session/new` の `_meta.claudeCode.options` が SDK の `query()` オプションにそのまま展開されるため、
  - `tools: []` … 組み込みツールを全て無効化（SDK 公式の "Disable all built-in tools"）
  - `settingSources: []` … ホストの `~/.claude/settings.json`・プロジェクト設定・CLAUDE.md・フック・`.mcp.json` を読まない（managed settings は引き続き適用）
  を強制できる。本リポジトリのゲートウェイはこれを全セッションに注入する。
- `cwd` は**アダプタのホスト上に実在する必要がある**（v1/v2 とも検証あり、issue #749）。→ 環境ごとの空ディレクトリ（anchor）を渡す。
- 開始時の権限モードは Auto（利用可能な場合）。`bypassPermissions` はゲートウェイで禁止できる。

## 3. 会話履歴・使用履歴

| 記録 | 場所 | 性質 |
|---|---|---|
| Claude Code の会話 JSONL | `$CLAUDE_CONFIG_DIR/projects/<anchor パス>/<session>.jsonl`（本構成では**環境 ID ごとに分かれる**） | クライアント側。既定 30 日で削除（`cleanupPeriodDays`） |
| acpg の ACP 監査ログ | `$ACPG_HOME/audit/<env>/<run>.acp.jsonl` | ゲートウェイを通った全メッセージ＋書き換え内容 |
| acpg の MCP 監査ログ | `$ACPG_HOME/audit/<env>/<run>.mcp.jsonl` | 環境に対する全ツール呼び出しの引数と結果 |
| Claude Code OpenTelemetry | 社内コレクタ | `OTEL_LOG_USER_PROMPTS` 等で本文も送れる。managed settings で固定可。API キー/Bedrock/Vertex でも有効 |
| **`acpg history`** | 上記 ACP 監査ログから集計 | プロンプト単位：日時・環境・OS ユーザー・モデル・トークン・費用・ツール・本文。CSV/JSON 出力 |
| Team / Enterprise の analytics 画面 | claude.ai | 利用状況の集計。ACP / Agent SDK 経由の利用の扱いは未確認 |
| **Enterprise Compliance API** | Anthropic サーバー側 | 改ざん不能な正式記録。Claude Enterprise アカウントでサインインした Claude Code が対象（Console API キー・Bedrock・Vertex 経由は対象外）。**Agent SDK / ACP 経由のセッションが対象かは公式に未記載** |
| Bedrock / Vertex の呼び出しログ | CloudWatch・S3 / BigQuery | 既定オフ。アカウント・リージョン単位で有効化 |

B 案（VM 内でエージェントを動かす）だと会話 JSONL と認証情報が各 VM の `~/.claude` に作られ、VM を捨てると消える上、AI が同じ VM でコマンドを実行できるため認証情報を読まれ得る。A 案ではどちらもホストに留まる。

## 4. 規約（サブスクリプション利用）

**ここは法務・Anthropic 営業への確認を推奨。** 公式文書から読み取れる事実：

- Claude Code の Legal and compliance ページ（code.claude.com/docs/en/legal-and-compliance）
  - Free/Pro/Max/Ultra は **Consumer Terms**、Team/Enterprise/API は **Commercial Terms**。
  - 「OAuth 認証は … Claude Code および他の Anthropic ネイティブアプリの通常利用を支えるためのもの」
  - 「Agent SDK を使うものを含め、製品・サービスを作る開発者は Console の API キーかクラウドプロバイダ経由の認証を使うべき。第三者開発者が自分のアプリで Claude.ai ログインを提供したり、Free/Pro/Max/Ultra の認証情報でリクエストを中継することは認めない」
  - 「エンドユーザーが**改変していない Claude Code バイナリ**に自分のサブスクでサインインすることは妨げない」
  - この文言は 2026-02-19 頃に追加・明確化されたと報道されている。
- Agent SDK overview：「事前承認なしに、第三者開発者が claude.ai ログインやレート制限を自社製品（Agent SDK で作ったエージェントを含む）で提供することは認めない」
- Help Center（support.claude.com 15036540, 17154008）：2026-06-15 時点で「Agent SDK・`claude -p`・サードパーティアプリの利用は引き続きサブスクの上限から消費」、2026-10-07 に Max/Ultra/Team へ月次 API クレジット付与（API キー利用時のみ）。
- Consumer Terms：アカウント共有禁止、API キー以外での自動アクセスは明示的に許可された場合のみ、学習へのデータ利用はオプトアウト制。

**判断（本件は Claude Team プラン）**

- Team は Commercial Terms の対象で、Commercial Terms 下の Claude Code に送ったコード・プロンプトは学習に使われない（code.claude.com/docs/en/data-usage）。
- 利用者本人が Team の席で `acpg login`（claude.ai ログイン）する形を基本とする。ACP アダプタ経由の扱いがグレーな点は下記のとおりなので、気になる場合は Anthropic に確認するか、Team に紐付けた Console の API キーを使う（Max/Ultra/Team には 2026-10-07 から月次 API クレジットが付く：Team は Standard 席 $20・Premium 席 $100）。
- Team では Compliance API・Admin API（Claude Code Analytics API）は使えない。使用履歴は本リポジトリの監査ログ（`acpg history`）を一次記録とし、必要に応じて OpenTelemetry と Team の analytics 画面を補助に使う。

**一般的な整理**

- 本構成は「改変していない Claude Code を、利用者本人が `acpg login` でサインインして使う」形だが、間に第三者製アダプタ（claude-agent-acp ＝ Agent SDK 利用）が入る。Anthropic はこれを Agent SDK 利用として課金上は扱っており、明確に禁止もしていないが、**ACP / claude-agent-acp を名指しで許可した文書は見つからなかった**（グレー）。
- **会社として使用履歴の提出義務があるなら、個人向け Pro/Max は不適**（Consumer Terms、管理・監査機能なし、1 人に紐付く）。
- 推奨：**Claude Team/Enterprise（Commercial Terms）**、または **Console API キー / Bedrock / Vertex**（＋OpenTelemetry と本リポジトリの監査ログ）。正式な提出物に Enterprise Compliance API を使うなら、ACP 経由のセッションが取り込まれるかを Anthropic に確認すること。
- Pi 等のサードパーティ製ハーネスを使う場合は API キー（または Bedrock/Vertex）で。Pi の「Claude Pro/Max」OAuth は Claude Code を名乗る実装で、「サーバーに対して身元を偽るサードパーティツール」の禁止条項に抵触するおそれがある。

## 5. 未検証・今後の課題

- ssh ドライバは実 VM での動作未確認（docker / local / http は確認済み）。
- `_meta.claudeCode.options` はアダプタ独自拡張。アダプタ更新時は `acpg run` で実機確認すること（`package.json` でバージョン固定済み）。
- ACP v2 / HTTP トランスポートが安定したら、ゲートウェイ自体をネットワーク越しに公開する構成も可能。
- Enterprise Compliance API が Agent SDK セッションを `claude_code` として記録するかは未確認。
