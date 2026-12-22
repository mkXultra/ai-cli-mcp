# AI CLI MCP Server

[![npm package](https://img.shields.io/npm/v/ai-cli-mcp)](https://www.npmjs.com/package/ai-cli-mcp)
[![View changelog](https://img.shields.io/badge/Explore%20Changelog-brightgreen)](/CHANGELOG.md)

> **📦 パッケージ移行のお知らせ**: 本パッケージは旧名 `@mkxultra/claude-code-mcp` から `ai-cli-mcp` に名称変更されました。これは、複数のAI CLIツールのサポート拡大を反映したものです。

AI CLIツール（Claude, Codex, Gemini, OpenCode, Grok, Pi）をバックグラウンドプロセスとして実行し、権限処理を自動化するMCP（Model Context Protocol）サーバーです。

Cursorなどのエディタが、複雑な手順を伴う編集や操作に苦戦していることに気づいたことはありませんか？このサーバーは、強力な統合 `run` ツールを提供し、複数のAIエージェントを活用してコーディングタスクをより効果的に処理できるようにします。

## デモ

[![デモ](docs/assets/demo-jp.gif)](https://github.com/mkXultra/ai-cli-mcp/releases/download/v2.11.0/demo-jp.mp4)

## 概要

このMCPサーバーは、LLMがAI CLIツールと対話するためのツールを提供します。MCPクライアントと統合することで、LLMは以下のことが可能になります：

- すべての権限確認をスキップしてClaude CLIを実行（`--dangerously-skip-permissions` を使用）
- 承認とサンドボックスをバイパスしてCodex CLIを実行（`--dangerously-bypass-approvals-and-sandbox` を使用）
- Antigravity CLIでGeminiモデルを実行（`agy --print`、`stream-json`、`--dangerously-skip-permissions` を使用）
- Grok Build CLI を `streaming-messages-json` で非対話実行（ツール実行を自動承認し、自動更新は無効化）
- OpenCode を非対話 JSON モードで実行（`opencode run --format json --dir <workFolder> <prompt>` を使用）
- Pi を非対話 JSON モードで実行し、無人実行向けにツール承認を有効化
- 複数のAIモデルのサポート：
    - Claude (sonnet, sonnet[1m], opus, opusplan, fable, haiku)
    - Codex (gpt-6.3-astra, gpt-6.2-astra, gpt-6.2-sol, gpt-6.1-terra, gpt-6-astra, gpt-6.1-sol, gpt-6-sol, gpt-6-luna, gpt-5.4, gpt-5.6-sol, gpt-5.6-terra, gpt-5.6-luna, gpt-5.5, gpt-5.4-mini, gpt-5.3-codex, gpt-5.3-codex-spark, gpt-5.2)
    - Gemini (gemini-4-neon-xhigh/high/medium/low, gemini-4-hydrogen-xhigh/high/medium/low, gemini-3.8-flash-high/medium/low, gemini-3.7-flash-high/medium/low, gemini-3.6-flash-high/medium/low, gemini-3.1-pro-high/low)
    - Grok (`grok`, `grok-4.6`, `grok-4.5`)
    - OpenCode (`opencode` と `oc-<provider/model>` ラッパー。例: `oc-openai/gpt-5.4`)
    - Pi (`pi` と `pi-<provider/model>` ラッパー。例: `pi-openai-codex/gpt-6-astra`)
- PID追跡によるバックグラウンドプロセスの管理
- ツールからの構造化された出力の解析と返却

### 使用例（高度な並行処理）

メインのエージェントに以下のように指示することで、複数のタスクを並行して実行させることができます。

> 以下の3つのタスクをacm mcp runでエージェントを起動して：
> 1. `sonnet` で `src/backend` のコードをリファクタリング
> 2. `gpt-5.3-codex` で `src/frontend` のユニットテストを作成
> 3. `gemini-3.1-pro-high` で `docs/` のドキュメントを更新
>
> 実行中はあなたはTODOリストを更新する作業を行ってください。それが終わったら `wait` ツールを使ってすべての完了を待機し、結果をまとめて報告してください。

### 使用例（コンテキストキャッシュの共有）

一度読み込んだ重いコンテキスト（大規模なコードベースやドキュメント）をセッションIDを使って再利用することで、コストを抑えながら複数のタスクを実行できます。

> 1. まず `acm mcp run` を使い、`opus` で `src/` 以下の全ファイルを読み込み、プロジェクトの構造を理解させてください。
> 2. `wait` ツールでこの処理の完了を待ち、結果から `session_id` を取得してください。
> 3. その `session_id` を使い、以下の2つのタスクを `acm mcp run` で並行して実行してください：
>    - `sonnet` で `src/utils` のリファクタリング案を作成
>    - `gpt-5.3-codex` で `README.md` にアーキテクチャの解説を追記
> 4. 最後に再び `wait` して、両方の結果をまとめてください。

[![セッション再開デモ](docs/assets/demo-resume-jp.gif)](https://github.com/mkXultra/ai-cli-mcp/releases/download/v2.11.0/demo-resume-jp.mp4)

## メリット

- **真の非同期マルチタスク**: エージェントの実行はバックグラウンドで行われ、即座に制御が戻ります。呼び出し元のAIは実行完了を待つことなく、並行して次のタスクの実行や別のエージェントの呼び出しを行うことができます。
- **CLI in CLI (Agent in Agent) の実現**: MCPをサポートするあらゆるIDEやCLIから、Claude CodeやCodexといった強力なCLIツールを直接呼び出せます。ホスト環境の制限を超えた、より広範で複雑なシステム操作や自動化が可能になります。
- **モデル・プロバイダの制約からの解放**: 特定のエコシステムに縛られることなく、Claude、Codex (GPT)、Gemini、OpenCode、Grok、Pi の中から、タスクに最適なモデルを自由に選択・組み合わせて利用できます。

## 前提条件

利用したいAI CLIツールがローカル環境にインストールされ、正しく設定されていることが唯一の前提条件です。

- **Claude Code**: `claude doctor` が通り、`--dangerously-skip-permissions` での実行が承認済み（一度手動で実行してログイン・承認済み）であること。
- **Codex CLI**（オプション）: インストール済みで、ログインなどの初期設定が完了していること。
- **Antigravity CLI**（Geminiモデル用・オプション）: `agy` をインストールし、初回ログインを完了してください。1.2.5で検証済みです。下記の移行手順を参照してください。
- **Grok Build CLI**（オプション）: インストール・認証済みであること（1.0.13 / OAuth で確認）。`~/.grok/bin/grok`、次に PATH を検索します。`GROK_CLI_NAME` でコマンド名または絶対パスを指定できます。
- **OpenCode**（オプション）: インストール済みで、設定が完了していること。この統合では `opencode run --format json` を使用し、明示的なモデル指定は `ai-cli models` が公開する `oc-<provider/model>` 構文に従います。
- **Pi**（オプション）: インストール・認証済みであること（0.86.1で確認）。利用可能なprovider/modelは `pi --list-models` で確認できます。`PI_CLI_NAME` でコマンド名または絶対パスを指定できます。

## インストールと使い方

### Geminiモデル用のAntigravity CLI

GeminiバックエンドはGoogle公式の [Antigravity CLI](https://antigravity.google/docs/cli/install/)（`agy`、1.2.5で検証）を使います。macOS/Linuxでは次の手順でインストールします。

```sh
curl -fsSL https://antigravity.google/cli/install.sh | bash
~/.local/bin/agy  # 初回ログイン
agy models
ai-cli run --cwd /path/to/project --model gemini-ultra --prompt "このプロジェクトをレビューして"
```

Windowsは公式のPowerShell手順を参照してください。実行ファイルはmacOS/Linuxの `~/.local/bin/agy`、Windowsの `%LOCALAPPDATA%/agy/bin/agy.exe`、続いて `PATH` から探します。`ANTIGRAVITY_CLI_NAME` で上書きできます。

`doctor`・`models`・実行結果のバックエンド名は `gemini` のままです。組み込みの `gemini-ultra` は `gemini-4-neon-xhigh` を選びます（Neonを利用できるプランが必要です）。旧モデル名を使うユーザーエイリアスは、`agy models` で利用可能な名前を確認して `ai-cli alias add` で更新してください。`reasoning_effort` を指定する場合、モデル名の末尾と一致させます（例: `gemini-4-neon-xhigh` と `xhigh`）。Antigravityの他のモデル系列はこのバックエンドの対象外です。

`peek` はアシスタントの増分テキストと、任意でツールの開始・完了を返します。`get_result` / `ai-cli result` は最終応答を返し、Antigravityの `conversation_id` を `session_id` として公開します。次の `run` に渡すと `--conversation` で再開します。旧Gemini CLIの結果解析・セッション再開は対応しません。

この統合ではAntigravityの実行上限を既定で2時間（`2h`）に設定します。変更する場合は、ai-cliまたはMCPサーバーの環境変数に `ANTIGRAVITY_PRINT_TIMEOUT=1h` などの正の時間を指定してください。`0` は使わないでください（Antigravityでは即時タイムアウトです）。ACMの `wait(timeout: 0)` は待機期限だけを解除し、この実行上限は変更しません。

現在の主な使い方は 2 つあります。

- `ai-cli-mcp`: MCP サーバーの起動
- `ai-cli`: 人間向け CLI

### MCP 利用 (`npx`)

MCP サーバーとして使う場合は、`npx` 経由が推奨です。

#### MCP設定ファイルでnpxを使用する場合:

```json
    "ai-cli-mcp": {
      "command": "npx",
      "args": [
        "-y",
        "ai-cli-mcp@latest"
      ]
    },
```

#### Claude CLI mcp add コマンドを使用する場合:

```bash
claude mcp add ai-cli '{"name":"ai-cli","command":"npx","args":["-y","ai-cli-mcp@latest"]}'
```

### 人間向け CLI 利用 (グローバルインストール)

シェルから `ai-cli` を直接使いたい場合は、グローバルインストールしてください。

```bash
npm install -g ai-cli-mcp
```

これで以下の 2 つのコマンドが使えるようになります。

- `ai-cli`
- `ai-cli-mcp`

例:

```bash
ai-cli doctor
ai-cli models
ai-cli run --cwd "$PWD" --model sonnet --prompt "summarize this repository"
ai-cli run --cwd "$PWD" --model opencode --prompt "OpenCode のデフォルト設定でこのリポジトリを要約して"
ai-cli run --cwd "$PWD" --model oc-openai/gpt-5.4 --session-id ses_123 --prompt "明示モデル付きでこの OpenCode セッションを続けて"
ai-cli run --cwd "$PWD" --model pi-openai-codex/gpt-6-astra --reasoning-effort high --prompt "Piでこのリポジトリをレビューして"
ai-cli ps
ai-cli result 12345
ai-cli result 12345 --verbose
ai-cli peek 12345 --time 10
ai-cli wait 12345 --timeout 300
ai-cli wait 12345 --timeout 0
ai-cli wait 12345 --verbose
ai-cli kill 12345
ai-cli cleanup
ai-cli-mcp
```

### 人間向け CLI 利用 (`npx`)

公開パッケージ名はまだ `ai-cli-mcp` のままなので、`npx` で `ai-cli` を使う場合は次の形になります。

```bash
npx -y --package ai-cli-mcp@latest ai-cli run --cwd "$PWD" --model sonnet --prompt "hello"
npx -y --package ai-cli-mcp@latest ai-cli run --cwd "$PWD" --model oc-openai/gpt-5.4 --prompt "OpenCode で hello"
```

## 重要な初回セットアップ

Forge CLIのサポートは終了しました。`models`・`doctor`からForgeを除外し、`model: "forge"`はエラーになります。ユーザー設定にある`forge`を指定するエイリアスを削除するか、指定先を対応モデルへ変更してください。`FORGE_CLI_NAME`は使用しません。

### Claude CLIの場合:

**MCPサーバーがClaudeを使用する前に、一度手動で `--dangerously-skip-permissions` フラグを付けてClaude CLIを実行し、ログインして利用規約に同意する必要があります。**

```bash
npm install -g @anthropic-ai/claude-code
claude --dangerously-skip-permissions
```

プロンプトに従って同意してください。これが完了すると、MCPサーバーはこのフラグを使って非対話的に実行できるようになります。

### Codex CLIの場合:

**Codexの場合、ログインして必要な規約に同意していることを確認してください：**

```bash
codex login
```

### Antigravity CLI（Gemini）の場合:

**Antigravityを一度対話モードで起動してログインしてください：**

```bash
agy
```

macOSでは、これらのツールを初めて実行する際にフォルダへのアクセス許可を求められる場合があります。最初の実行が失敗しても、2回目以降は動作するはずです。

## CLI コマンド

`ai-cli` は現在以下をサポートしています。

- `run`
- `ps`
- `result`
- `peek`
- `wait`
- `kill`
- `cleanup`
- `doctor`
- `models`
- `alias list` / `alias add` / `alias rm`
- `mcp`

基本的な流れ:

```bash
ai-cli doctor
ai-cli models
ai-cli run --cwd "$PWD" --model gpt-5.4 --prompt "デフォルトの Codex モデルで実行"
ai-cli run --cwd "$PWD" --model codex-ultra --prompt "fix failing tests"
ai-cli run --cwd "$PWD" --model opencode --session-id ses_existing --prompt "この OpenCode セッションを継続して"
ai-cli run --cwd "$PWD" --model oc-openai/gpt-5.4 --prompt "明示的な OpenCode モデルで実行"
ai-cli run --cwd "$PWD" --model pi --prompt "Piの設定済みデフォルトモデルで実行"
ai-cli run --cwd "$PWD" --model pi-openai-codex/gpt-6-astra --reasoning-effort xhigh --prompt "Piの明示モデルで実行"
ai-cli ps
ai-cli peek 12345 --time 10
ai-cli peek 12345 12346 --time 10
ai-cli wait 12345
ai-cli wait 12345 --verbose
ai-cli result 12345
ai-cli result 12345 --verbose
ai-cli cleanup
```

`run` の作業ディレクトリ指定は `--cwd` が基本です。互換性のために `--workFolder` / `--work-folder` も受け付けます。

OpenCode のモデル指定は次の 2 つを受け付けます。

- `opencode`: OpenCode 側で設定されたデフォルトモデルを使用
- `oc-<provider/model>`: 明示的な OpenCode の provider/model を指定。例: `oc-openai/gpt-5.4`

`ai-cli models` は `opencode models` を実行し、`opencode` 配列に既定の `opencode` と、`oc-openai/gpt-6-astra` などの取得したモデル名を返します。そのまま `run` に渡せます。取得状況とエラーは `dynamicModelBackends.opencode.discovery` で確認できます。

Codex のモデル指定では、公開デフォルトモデルとして `gpt-5.4` を使用します。`gpt-6.2-sol` はコーディングや日常作業向けの高速な汎用モデル、`gpt-6.3-astra` は複雑なコーディングやプロフェッショナル作業向けの最高性能モデル、`gpt-6.1-terra` は視覚理解やコンピューター操作に効率的なモデルです。GPT-6.3-Astraでは長時間の作業向けにCodex CLIの `persistent` も指定できます。3モデルとも `low`、`medium`、`high`、`xhigh`、`max`、`ultra` に対応します。`gpt-6-astra`、`gpt-6.1-sol`、`gpt-6-sol`、`gpt-6-luna` などの以前のモデルも引き続き利用でき、`gpt-6-luna` は `max` まで対応します。推論強度を省略するとCLIの既定値を使います。実行例: `ai-cli run --cwd "$PWD" --model gpt-6.2-sol --reasoning-effort ultra --prompt "このプロジェクトをレビューして"`。

`doctor` は CLI バイナリの利用可否と path 解決だけを確認します。JSON 出力には `checks` ブロックが含まれ、ログイン状態と利用規約同意は未確認として示されます。

## Pi CLI

ai-cliまたはMCPサーバーを起動する前にPiをインストールし、一度ログインしてください。この統合はPi 0.86.1で検証しています。

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
pi                    # 未認証の場合は /login を実行
pi --list-models
```

`pi` はPi側で設定したデフォルトモデルを使います。`pi-<provider/model>` はモデルを明示します。例は `pi-openai-codex/gpt-6-astra` です。`ai-cli models` は `pi --list-models` を実行し、`pi` 配列に既定の `pi` と取得したモデル名を返します。取得状況は `dynamicModelBackends.pi.discovery` に含みます。推論強度は `reasoningEfforts.pi` に示す `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` に対応し、省略時はPiの設定を使います。

```sh
ai-cli run --cwd "$PWD" --model pi --prompt "このプロジェクトを説明して"
ai-cli run --cwd "$PWD" --model pi-openai-codex/gpt-6-astra --reasoning-effort xhigh --prompt "この変更をレビューして"
ai-cli alias add pi-coding pi-openai-codex/gpt-5.6-terra --effort high
ai-cli run --cwd "$PWD" --model pi-coding --session-id <session_id> --prompt "続きを進めて"
```

実行時は `pi --mode json --approve` に、任意の `--model`、`--thinking`、`--session` を加え、最後に `-p -- <prompt>` を渡します。`--approve` により、Piはプロジェクトリソースの読み込みと設定済みツールの実行を対話確認なしで行います。既存の `workFolder` とプロセス分離のルールはそのまま適用されます。

`peek` はPiの `text_delta` を連結し、指定時には `tool_execution_start` / `tool_execution_end` を正規化して返します。thinking差分、ツール更新、ツールの生出力は返しません。`get_result` と `wait` は最終テキスト、provider、モデル、使用量、停止理由、PiのセッションIDを返します。そのIDを次の実行に渡すと `--session` で同じセッションを再開します。verbose結果にはツール履歴を含め、compact結果では省略します。失敗時は診断用stderrを保持し、キャンセルはGrok・Antigravityと同じプロセスツリー終了処理を使います。

## Grok Build CLI

認証・CLI 設定は [Grok の非対話実行ガイド](https://docs.x.ai/build/cli/headless-scripting)を参照してください。

`grok` というユーザーエイリアスがない場合、MCP と `ai-cli` の両方で、`grok` とネイティブな `grok-*` 名を独立した Grok バックエンドへ振り分けます。`grok` は `--model` を省略して Grok CLI の設定済みモデルを使用し、明示名はそのモデルを選択します。`models` は `grok: ["grok", "grok-4.6", "grok-4.5"]` と、許容する推論強度の `reasoningEfforts.grok` を返します。その他のネイティブ名も渡せますが、利用可否は Grok 側で決まります。

```sh
ai-cli run --cwd "$PWD" --model grok --prompt "このプロジェクトを説明して"
ai-cli run --cwd "$PWD" --model grok-4.6 --reasoning-effort xhigh --prompt "この変更をレビューして"
ai-cli alias add grok-coding grok-4.6 --effort high
ai-cli run --cwd "$PWD" --model grok-coding --session-id <session_id> --prompt "続きを進めて"
```

既存の `grok` エイリアスは引き続き優先されます。OpenCode を指すエイリアスも維持し、`models` / `alias list` で確認できます。他モデルの実行や MCP ツール一覧には影響しません。`grok-4.6` / `grok-4.5` は常にネイティブバックエンドを選択します。設定済みモデルを使う `grok` キーへ移行するには、エイリアスを改名するか `ai-cli alias rm grok` で明示的に削除してください。更新時にユーザー設定を自動編集しません。

MCP `run` でも同じエイリアスと `model`、`reasoning_effort`、`session_id` を使用できます。保存先は既存のユーザー設定です。推論強度の省略時は CLI の既定値を使います。`grok` は low/medium/high に対応し、xhigh を使う場合は `grok-4.6` を明示してください。`grok-4.5` は low/medium/high に対応し、Grok の max/ultra は拒否します。

起動引数は `grok --single=<prompt> --cwd <workFolder> --output-format streaming-messages-json --always-approve --no-auto-update` に、任意のモデル・推論強度・`--resume=<session_id>` を追加したものです。値をオプションに連結し、先頭のハイフンや改行を保持します。ai-cli で `--` から始まる値を渡す際は `--prompt="--text"` / `--session-id="--id"` を使うか、プロンプトファイルを指定してください。既存バックエンドと同じ無人実行の方針でツールを自動承認します。事前に Grok で認証してください。`doctor.grok` はバイナリ検出だけを確認します。Grok 1.0.13 の `models` は OAuth での非対話実行が成功しても未認証と表示する場合があるため、認証確認には使用しません。

`peek` は呼び出し中に観測した assistant メッセージ全体と、任意の正規化されたツール開始・完了イベントを返します。thinking、トークン差分、ツールの生出力は含めません。`get_result` と `wait` は最終回答とセッション ID、実行中は得られた assistant テキストを返します。取得できた実モデル・使用量・コストと、終端の `is_error`、`subtype`、`errors`、`stop_reason` を保持します。途中回答後の失敗でも診断用 `stderr` を残し、verbose ではツール詳細も返します。`kill` / `kill_process` はツールの子孫プロセスも終了します（POSIX は `ps` とシグナル、Windows は `taskkill /t /f` を使用）。`ps` が使えない場合も追跡 PID と所有するグループへシグナルを送り、必要に応じて SIGKILL に切り替えて終了を確認します。ただし別グループの子孫が残る可能性を kill 応答と失敗時の stderr に警告します。MCP ホストは SIGINT/SIGTERM/SIGHUP と stdin/transport の切断時にも追跡中の処理を停止します。グループへのシグナルは追跡処理のために作成したグループだけに送り、MCP ホストのグループには送りません。

MCP でのキャンセル中は、ツールの子孫プロセスが停止する前に Grok 本体が `failed` / 143 を返す場合があります。重複する `kill_process` とホストの終了処理は同じプロセスツリーの停止完了を待ち、`cleanup_processes` はその処理が決着するまで対象の記録を保持します。最初のシグナル送信が失敗し、まだ何も送信されていない場合はエラーを返し、その後の自然終了では実際のステータスと終了コードを保持します。

## ユーザー共通のモデルエイリアス

組み込みの`sol`、`astra`、`luna`はそれぞれ`gpt-6.2-sol`、`gpt-6.3-astra`、`gpt-6-luna`を選択します。推論強度は固定せず、`--reasoning-effort`を省略するとCodex CLIの既定値を使います。例: `ai-cli run --cwd "$PWD" --model sol --prompt "このプロジェクトをレビューして"`。同名のユーザーエイリアスがあればそちらを優先し、`ai-cli alias rm sol`で上書きを削除すると組み込みの指定先へ戻ります。

モデルと既定の推論強度を名前付きで保存し、全プロジェクトで利用できます。CLI と MCP は同じユーザー設定を使います。

### CLI から登録・実行する

```bash
ai-cli alias add codex-coding gpt-5.6-terra --effort xhigh
ai-cli alias add claude-review opus --effort max
ai-cli alias list
ai-cli run --cwd "$PWD" --model codex-coding --prompt "失敗しているテストを修正して"
```

この例では、`codex-coding` で `gpt-5.6-terra` を推論強度 `xhigh` で実行します。その実行だけ推論強度を変える場合は、`run` に `--reasoning-effort low` を指定します。

`alias list` は、設定パス `configPath` と、ユーザー設定を反映した組み込み・独自エイリアスの配列 `aliases` を JSON で返します。各項目は `name`、`resolvesTo`、`agent`、省略可能な `defaultReasoningEffort` を持ち、`ai-cli models` のエイリアス一覧と一致します。一覧取得では設定ファイルを作成・変更しません。対応モデル一覧も含めて確認する場合は `ai-cli models` を使います。

`alias add <name> <model> [--effort <level>]` は、設定ファイルと親ディレクトリがなければ作成します。`AI_CLI_CONFIG_PATH` で明示したパスも作成対象です。同名の定義は置き換え、`--effort` を省略すると以前の推論強度指定を解除します。`--reasoning-effort` / `--reasoning_effort` も使えます。不正な指定ではファイルを書き換えません。

```bash
# 既定の推論強度を更新
ai-cli alias add codex-coding gpt-5.6-terra --effort high
# 推論強度の指定を解除し、対象 CLI の既定値を使う
ai-cli alias add codex-coding gpt-5.6-terra
# ユーザー定義を削除
ai-cli alias rm codex-coding
```

`alias rm <name>` はユーザー定義だけを削除します。`codex-ultra` などの上書きを削除すると組み込みの既定値に戻ります。存在しない名前や、上書きのない組み込みエイリアスの削除はエラーになります。成功時には設定ファイルのパスと変更内容を JSON で返します。使い方は `ai-cli alias --help` で確認できます。

```bash
# 組み込みエイリアスを上書き
ai-cli alias add codex-ultra gpt-5.6-terra --effort xhigh
# 組み込みの gpt-6.3-astra / ultra に戻す
ai-cli alias rm codex-ultra
```

### MCP から使う

上の例で `codex-coding` を登録した状態で、MCP の `run` ツールに指定します。

```json
{
  "workFolder": "/absolute/path/to/project",
  "model": "codex-coding",
  "prompt": "失敗しているテストを修正して"
}
```

そのリクエストだけ推論強度を変える場合は `"reasoning_effort": "low"` を追加します。`ai-cli models` と MCP の `models` は、設定反映後の定義を `aliases` に返します。各項目には `name`、`resolvesTo`（実際のモデル）、`agent`（バックエンド）、省略可能な `defaultReasoningEffort` が含まれます。

設定は `run`、`models`、MCP のツール一覧取得のたびに読み直します。CLI と MCP が同じ設定パスを使っていれば、MCP サーバーを再起動せずに次のリクエストから変更が反映されます。

### 設定ファイルとルール

上記コマンドは `~/.config/ai-cli/config.json` を編集します。直接編集することもでき、最初の例にある 2 つのエイリアスは次のように定義します。

```json
{
  "model_aliases": {
    "codex-coding": {
      "model": "gpt-5.6-terra",
      "reasoning_effort": "xhigh"
    },
    "claude-review": {
      "model": "opus",
      "reasoning_effort": "max"
    }
  }
}
```

- `model` は必須、`reasoning_effort` は省略可能です。バックエンドはエイリアス名ではなく、指定先のモデルから選びます。
- 推論強度の優先順位は「実行時の明示指定 → エイリアスの既定値 → 対象 CLI の既定値」です。対象モデルが対応する値を指定してください。Antigravityではモデル名の推論強度と一致させ、OpenCode のエイリアスでは省略してください。
- `codex-ultra` などの組み込みエイリアスも上書きできます。定義全体を置き換えるため、推論強度を省略した場合は組み込みの値を引き継がず、対象 CLI の既定値を使います。
- 指定先は `gpt-5.6-terra`、`opus`、`oc-openai/gpt-5.4` などのモデル名です。別のエイリアスを指定する連鎖には対応しません。エイリアス名は大文字・小文字を区別し、半角英字で始まり、半角英数字・`_`・`-` のみ使えます。一覧にある実モデル名、`codex`、`oc-` 接頭辞は予約されています。ただし互換性のため、`grok` というユーザーエイリアスは例外として引き続き優先されます。
- 既定の設定ファイルがなければ組み込みエイリアスを使います。不正な JSON や無効なモデルと推論強度の組み合わせは、ファイルパスを含むエラーになります。明示した設定ファイルの欠落もエラーになりますが、`alias add` では新規作成できます。

絶対パスの `XDG_CONFIG_HOME` を設定すると、既定の場所は `$XDG_CONFIG_HOME/ai-cli/config.json` になります。`AI_CLI_CONFIG_PATH` を指定すると、そちらのファイルを優先します。相対パスは CLI/MCP プロセスの起動ディレクトリを基準に解決します。MCP で別のパスを使う場合は、サーバー設定の `env` に `AI_CLI_CONFIG_PATH` を追加してください。プロジェクトごとの設定ファイルは探索しません。設定ファイルはコメントなしの JSON で、現在の対応項目は `model_aliases` のみです。

## CLI の状態保存先

バックグラウンド実行した `ai-cli` の状態は、次のディレクトリに保存されます。

```text
~/.local/state/ai-cli/cwds/<normalized-cwd>/<pid>/
```

各 PID ディレクトリには以下が入ります。

- `meta.json`
- `stdout.log`
- `stderr.log`
- `exit-status.json`（detached 実行用）

完了済み・失敗済みの実行は `ai-cli cleanup` で削除できます。`running` のものは保持されます。

## Exit status の追跡

detached 実行された `ai-cli` は、すべての対応バックエンドで自然終了時の exit status を `exit-status.json` に永続化します。非ゼロ終了は記録された `exitCode` 付きの `failed` として扱われ、ゼロ終了は `exitCode: 0` 付きの `completed` として扱われます。`ai-cli kill` は SIGTERM による終了を failed exit として記録し、追跡中プロセスが exit metadata なしで消えた場合も成功とは見なさず `failed` として扱います。

## MCPクライアントへの接続

サーバーのセットアップ後、MCPクライアント（CursorやWindsurfなど）の設定ファイル（`mcp.json` や `mcp_config.json`）に設定を追加してください。

ファイルが存在しない場合は作成し、`ai-cli-mcp` の設定を追加してください。

## MCP Events（オプトイン・実験的機能）

ACM は既存の stdio サーバー上で、標準の [MCP Events](https://ts.sdk.modelcontextprotocol.io/v2/servers/events.html) イベント型を 1 つ公開します。`job.finished` で、`io.modelcontextprotocol/events` 拡張（SEP-3415）として提供されます。ACM が提供する MCP のトランスポートは stdio のみで、HTTP/SSE のエンドポイントはありません。stdio サーバーとして登録してください。MCP プロトコルリビジョン `2026-07-28` で接続したクライアントは、実行を開始する前に空の引数で 1 回だけ購読できます。この 1 つの購読が、同じサーバー接続で開始したすべてのジョブを対象にします。通知の `data` に含まれるのは `pid`、`agent`、`status`（`completed` または `failed`。kill されたジョブは `failed` で、`get_result` が返す status と一致します）の 3 つだけです。ジョブごとに安定した `eventId` は `data` の隣のイベントエンベロープに載り、4 つ目のペイロードフィールドではありません。出力、プロンプト、ユーザーデータ、その他のメタデータは公開されないため、結果は `get_result(pid)` で取得してください。

Events は任意であり、購読を強制することはありません。購読しない場合、`wait`（`timeout: 0` を含む）と `get_result` は従来どおり動作します。ツールの結果に購読のヒントやイベント用フィールドは追加されず、`run` のレスポンススキーマも変更されません。また、サーバーはクライアントを判別して公開内容を変えることはありません。

**新規購読とカーソルリプレイの違い。** 新規の購読は、開始後に発行されたイベントだけを受け取ります。購読が存在する前に終了したジョブや、購読が有効でなかった間に終了したジョブが、その購読に遡ってリプレイされることはありません。これに対し、同じ接続上でカーソルから購読を再開した場合は動作が異なります。SDK は emit-only イベント用の小さなプロセス内バッファ（デフォルトで直近 10 分、最大 10,000 イベント）を保持し、同じ接続で古いカーソルを伴って購読を再開したとき（トランスポートの遅延で SDK クライアントが放棄した push ストリームを再接続した場合など）に、このバッファからリプレイします。このリプレイは有界のベストエフォートであり、永続ログではありません。バッファは ACM プロセスごとに存在し、プロセスの終了や接続の置き換えで失われ、負荷によって追い出されることもあります。通知を受け取れなかったジョブは、`get_result` をポーリングするか `wait` にフォールバックしてください。

### Claude Code（対話セッション・オプトイン）

Claude Code の MCP Events はオプトインのパブリックベータです。ACM の Events は、Claude Code の Events 要件を満たすセッションでのみ利用できます。

- Claude Code v2.1.345 以降。
- Pro、Max、Ultra プランの claude.ai サインイン。
- Code Mode をオフにしたローカルの対話ターミナルセッション。
- LLM ゲートウェイを使用せず、feature-flag の取得が有効であること。
- auto モードに対応したモデル。
- ACM をプロトコルリビジョン `2026-07-28` の stdio サーバーとして登録していること（例: `claude mcp add --transport stdio ...` または `.mcp.json` の `command` エントリ）。ACM は HTTP/SSE を提供しないため、HTTP サーバーとして追加することはできません。claude.ai コネクタはまだ未対応です。

Events を有効にしてセッションを開始します。

```bash
CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1 claude
```

次に、Claude に購読可能な MCP Events を尋ね、`job.finished` を指定して、**権限プロンプトを承認**してください。`bypassPermissions` や `dontAsk` のようないくつかのパーミッションモードでは購読できません。承認を求められるモードを使用してください。最初の `run` より前に購読し、その購読を後続の `run` でも再利用します。通知を受け取ったら `get_result(pid)` で結果を取得してください。信頼できるサーバーのみを購読してください。`job.finished` のペイロード自体には、モデルを誘導しうる自由記述のテキストは含まれません。

**制限事項**

- MCP Events とその SDK API は実験的（パブリックベータ）であり、マイナーリリースで変更される可能性があります。
- 購読は 1 つのサーバー接続と 1 つのセッションに紐づきます。Claude Code を終了するか `/clear` を実行すると終了し、メッセージなしの応答が 20 回続くとイベントへの応答を停止します。再開するにはメッセージを送信してください。
- 新規の購読は、その購読を作成した時点から始まります。購読開始前に終了したジョブや、購読が有効でなかった間に終了したジョブの通知は届きません。同じ接続上でカーソルから購読を再開した場合は、SDK のプロセス内バッファから直近のイベントがリプレイされることがあります（前述の「新規購読とカーソルリプレイの違い」を参照）。ただしこのリプレイは有界のベストエフォートであり、取りこぼしたジョブのリプレイを保証するものではなく、サーバーの再起動や接続の置き換えを越えて保持されません。通知のないジョブは `get_result` のポーリングまたは `wait` にフォールバックしてください。
- 配信はベストエフォートであり、ジョブの結果には影響しません。通知が欠落しても、ジョブの status や出力は変わりません。
- `status` は `completed` または `failed` のみです。キャンセル・kill されたジョブは `failed` となり、`get_result` と一致します。
- Claude Code は、一度 probe した stdio サーバーについてレガシーなネゴシエーション結果をキャッシュすることがあります。ACM で Events が提供されない場合は、`MCP_PROTOCOL_NEGOTIATION=auto` を指定してセッションを開始し、`2026-07-28` 対応を再度問い合わせてください。

**フォールバック**

使用中の Claude Code のバージョンやセッションで MCP Events が利用できない場合（クライアントが未対応の場合だけでなく、ネゴシエーションの結果その接続で拡張が公開されない場合を含む）、またはオプトインしない場合は、特別な操作は不要です。すべてのツールは従来どおり動作し、完了待ちの基本は `wait` のままです。対応クライアントでも、レガシーなネゴシエーションなどにより Events が利用できない接続になることがあるため、その場合も `wait` を使用してください。`wait` の `timeout: 0` は ACM 側の期限なしで指定した全 PID の終了を待ち、`get_result` / `peek` も既存の動作を維持します。他の MCP クライアントも同じフォールバックを使用します。

## 提供されるツール

このサーバーは以下のツールを公開しています：

### `run`

Claude CLI、Codex CLI、Antigravity CLI（Gemini）、OpenCode、または Grok を使用してプロンプトを実行します。モデル名に基づいて適切なCLIが自動的に選択されます。

**引数:**
- `prompt` (string, 任意): AIエージェントに送信するプロンプト。`prompt` または `prompt_file` のいずれかが必須です。
- `prompt_file` (string, 任意): プロンプトを含むファイルへのパス。`prompt` または `prompt_file` のいずれかが必須です。絶対パス、または `workFolder` からの相対パスが指定可能です。
- `workFolder` (string, 必須): CLIを実行する作業ディレクトリ。絶対パスである必要があります。
- **モデル (Models):**
    - **Ultra エイリアス（組み込みの既定値。ユーザー設定で上書き可能）:** `claude-ultra` (`opus`、自動的に max effort に設定。Fable は選択しません), `codex-ultra` (`gpt-6.3-astra`、自動的に ultra reasoning に設定), `gemini-ultra`
    - Claude: `sonnet`, `sonnet[1m]`, `opus`, `opusplan`, `fable`, `haiku`
      - `fable` は Claude Code の最新 Fable モデルを明示的に選択します。Fable には別料金の usage credits が必要な場合があり、組み込みの `claude-ultra` の既定値からは選択されません。
    - Codex: `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.4`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`, `gpt-5.4-mini`, `gpt-5.3-codex`, `gpt-5.3-codex-spark`, `gpt-5.2`
    - Gemini: `gemini-4-neon-xhigh`, `gemini-4-neon-high`, `gemini-4-neon-medium`, `gemini-4-neon-low`, `gemini-4-hydrogen-xhigh`, `gemini-4-hydrogen-high`, `gemini-4-hydrogen-medium`, `gemini-4-hydrogen-low`, `gemini-3.8-flash-high`, `gemini-3.8-flash-medium`, `gemini-3.8-flash-low`, Gemini 3.7/3.6 Flashの各推論強度, `gemini-3.1-pro-high`, `gemini-3.1-pro-low`
    - Grok: `grok`（設定済みのデフォルト）、`grok-4.6`、`grok-4.5`、その他のネイティブ `grok-*` 名
    - OpenCode: `opencode`（設定済みのデフォルトモデル）および `oc-openai/gpt-5.4` のような明示ラッパー
    - Pi: `pi`（設定済みのデフォルトモデル）および `pi-openai-codex/gpt-6-astra` のような明示ラッパー
- `reasoning_effort` (string, 任意): Claude、Codex、Antigravity、Grok、Pi の推論制御。Piは `off|minimal|low|medium|high|xhigh|max` を `--thinking` に渡します。Grok は `--reasoning-effort` を使用し、`grok-4.6` は low/medium/high/xhigh、`grok-4.5`・設定済みモデルを使う `grok`・その他の Grok 名は low/medium/high に対応します。省略時は CLI の既定値を使い、Grok の max/ultra は拒否します。Claude では `--effort`（low/medium/high/xhigh/max）、Codex では `model_reasoning_effort` を使います。Codex の全モデルは low/medium/high/xhigh に対応し、GPT-6.3 Astra は `max`、`ultra`、`persistent` に対応します。GPT-6.2 Astra/Sol と GPT-6.1 Terra は `max` と `ultra` にも対応し、GPT-6 Astra、GPT-6.1 Sol、GPT-6 Sol、GPT-5.6 Sol/Terra も `max` と `ultra`、GPT-6 Luna と GPT-5.6 Luna は `max` に対応します。組み込みの `sol` と `astra` は推論強度を固定しません。Antigravityでは `--effort low|medium|high` を使い、Gemini 4 NeonとHydrogenでは `xhigh` も指定できます。モデル名の末尾と一致させてください。OpenCode では `reasoning_effort` はサポートしません。
- `session_id` (string, 任意): 以前のセッションを再開するためのセッションID。Claude、Codex、Gemini、OpenCode、Grok、Pi でサポートされます。Grok は `--resume`、OpenCodeとPiは `--session` で同じセッションを再開します。

### `wait`

複数のAIエージェントプロセスの完了を待機し、結果をまとめて返します。指定されたすべてのPIDが終了するか、タイムアウトになるまでブロックします。

現在の接続で MCP Events が利用できる場合は、`job.finished` を 1 回購読し、通知ごとに `get_result(pid)` を呼ぶことで `wait` の代わりにできます。利用できない場合は `wait` を使用してください。詳細は後述の「MCP Events（オプトイン・実験的機能）」を参照してください。

`timeout` に `0` を指定すると、ai-cli 側の時間制限なしで全プロセスの終了を待ちます。MCP では `{ "pids": [12345], "timeout": 0 }`、CLI では `ai-cli wait 12345 --timeout 0` と指定します。MCP クライアントや通信側のタイムアウトは別途適用されます。有限の待機時間を超えた場合はエラーを返しますが、プロセスは実行を継続します。

デフォルトでは、返される各結果項目は `get_result(verbose: false)` と同じ compact 形を使います。`pid`、`agent`、`status`、`exitCode`、`model` などの運用上必要な項目に加え、利用可能であれば `agentOutput` やトップレベルの `session_id` を含みます。`verbose: true` を指定すると、`startTime`、`workFolder`、`prompt` などの完全なメタデータや、`agentOutput.tools` のような詳細な解析結果を含む full 形を返します。

**引数:**
- `pids` (array of numbers, 必須): 待機するプロセスIDのリスト（`run` ツールから返されたもの）。
- `timeout` (number, 任意): 0以上の最大待機時間（秒）。既定は180秒（3分）で、`0` は無期限待機です。
- `verbose` (boolean, 任意): `true` の場合、各結果項目を full 形で返します。デフォルトは `false` です。

### `peek`

実行中の子エージェントを短時間だけ観測し、その `peek` 呼び出しの観測ウィンドウ内で ai-cli-mcp が受理した構造化イベントを返します。デフォルトでは自然言語メッセージイベントだけを返し、`include_tool_calls` または `--include-tool-calls` を指定すると正規化された tool-call イベントも含めます。履歴APIではなく、欠落のないストリーミングでもなく、シェルの `stdout` / `stderr` tail でもありません。別々の `peek` 呼び出しの間に出たイベントは取得できない場合があります。v1 では `--follow` はありません。

CLI v1:

```bash
ai-cli peek 123 --time 10
ai-cli peek 123 456 --time 10
ai-cli peek 123 --time 10 --include-tool-calls
```

**引数:**
- `pids` (array of numbers, 必須): `run` が返したプロセスIDを 1..32 件指定します。重複したPIDはサーバー側で重複排除され、最初に出た順序が維持されます。未知または管理外のPIDは、呼び出し全体の失敗ではなく、プロセスごとに `not_found` として返されます。
- `peek_time_sec` (number, 任意): 観測時間（秒）の正の整数です。デフォルトは10秒、最大60秒です。`0`、負数、小数は無効です。
- `include_tool_calls` (boolean, 任意): `true` の場合、各プロセスの `events` 配列にメッセージイベントに加えて正規化された `tool_call` イベントを含めます。デフォルトは `false` です。

**観測とフィルタリング:**
- `peek_started_at` と `events[].ts` は、ai-cli-mcp サーバー側の UTC RFC3339 タイムスタンプです。`peek_started_at` は検証とリスナー登録後に観測ウィンドウが始まった時刻、`events[].ts` は ai-cli-mcp がイベントを観測して受理した時刻です。
- 観測ウィンドウは `peek_time_sec` が経過するか、対象プロセスがすべて終端状態になった時点で終了します。
- 観測開始前のイベントは返しません。同じPIDへの同時 `peek` は可能で、それぞれ独立した観測ウィンドウを持つため、イベントが重複して返ることがあります。
- メッセージイベントは、Codex の `agent_message`、Claude と Grok の assistant メッセージ、OpenCode のtextイベント、Antigravityの増分テキスト、Piの `text_delta`から認識します。Piのツール開始・終了も任意で正規化し、thinkingとツールの生出力は除外します。
- tool call を含める場合、Codex の command/MCP call、Claude/Grok の tool use/result、Antigravity の tool step（ACTIVE/DONE）、OpenCode の完了済み tool use event を正規化した `tool_call` イベントとして返します。tool summary は tool 名と入力メタデータだけから作る短い1行文字列です。raw `stdout` / `stderr`、raw JSONL、tool result output、コマンド出力、`result.response`、stats、token usage、verbose メタデータは除外します。
- 未知のイベント形状はデフォルトで拒否します。まだ明示対応されていない管理対象エージェントは、実際のプロセス状態を返しつつ、`events: []`、`truncated: false`、`error: null` にします。
- 各PIDごとに、観測ウィンドウ内で最初に観測された50件までを保持します。それ以降のイベントを捨てた場合は `truncated` が `true` になります。
- `status` は `running`、`completed`、`failed`、`not_found` のいずれかで、観測ウィンドウ終了時点の状態を表します。
- `agent` は `claude`、`codex`、`gemini`、`opencode`、`grok`、`pi`、将来追加される追跡済みエージェント文字列、または `null` です。

レスポンス例:

```json
{
  "peek_started_at": "2026-04-11T12:34:56.789Z",
  "observed_duration_sec": 10.01,
  "processes": [
    {
      "pid": 123,
      "agent": "codex",
      "status": "running",
      "events": [
        { "kind": "message", "ts": "2026-04-11T12:34:59.120Z", "text": "I'm checking the implementation." },
        { "kind": "tool_call", "ts": "2026-04-11T12:35:00.000Z", "phase": "started", "id": "item_0", "tool": "command_execution", "summary": "/bin/sh -c 'echo hi'" }
      ],
      "truncated": false,
      "error": null
    },
    {
      "pid": 999,
      "agent": null,
      "status": "not_found",
      "events": [],
      "truncated": false,
      "error": "process not found"
    }
  ]
}
```

### `list_processes`

実行中および完了したすべてのAIエージェントプロセスを、ステータス、PID、基本情報とともにリストアップします。

### `doctor`

MCP クライアントから、対応する AI CLI バイナリの利用可否と path 解決を確認します。`ai-cli doctor` と同じく `checks` ブロックを返し、ログイン状態や利用規約同意は確認しません。

### `models`

対応モデル名とエイリアスに加え、`pi --list-models` と `opencode models` を実行して取得したモデル一覧を返します。`ai-cli models` と同じJSON形式です。`pi` と `opencode` の配列は既定のキーを保持し、取得したモデルをそのまま `run` に渡せる名前で追加します。

取得は並行して行い、各CLIに5秒のタイムアウトと1 MiBの出力上限を設けます。`PI_CLI_NAME` と `OPENCODE_CLI_NAME` の上書きも反映します。呼び出し元プロセスの作業ディレクトリとCLI設定で取得するため、別のプロジェクトでの利用可否や認証の成功を保証する一覧ではありません。

`dynamicModelBackends.<backend>.discovery` に `status`（`success` / `error`）、`checkedAt`、`cached`、失敗時の `error` を返します。CLI未インストール・タイムアウト・解析失敗でも、そのバックエンドの既定キーと他のモデル・エイリアスは返します。取得が成功してモデルが0件なら、`status: "success"` のまま既定キーだけを返します。

MCPサーバー内では失敗を含む取得結果を60秒キャッシュし、同時リクエストも同じ取得処理を共有します。単発の `ai-cli models` は毎回取得します。実行ファイル・作業ディレクトリ・環境変数の変更時は再取得し、CLI設定ファイルの変更はキャッシュ期限後に反映します。ユーザーエイリアスは毎回読み直します。MCPツール一覧の表示や `run` の実行時にはモデル一覧を取得しません。

`aliases` 配列は、組み込みの既定値に[ユーザー定義](#ユーザー共通のモデルエイリアス)を反映した一覧です。各項目には `name`、`resolvesTo`、`agent`、省略可能な `defaultReasoningEffort` が含まれます。

### `get_result`

PIDを指定して、AIエージェントプロセスの現在の出力とステータスを取得します。

デフォルトでは compact 形を返します。これには `pid`、`agent`、`status`、`exitCode`、`model` などの運用上必要な項目に加え、利用可能であれば `agentOutput` やトップレベルの `session_id` を含みます。`startTime`、`workFolder`、`prompt` は含みません。`verbose: true` を指定すると、これらのメタデータや `agentOutput.tools` のような詳細な解析結果を含む full 形を返します。解析結果が得られない場合や不完全な場合は、従来どおり `stdout` / `stderr` のフォールバックを維持します。

**引数:**
- `pid` (number, 必須): `run` ツールによって返されたプロセスID。
- `verbose` (boolean, 任意): `true` の場合、full 形で返します。デフォルトは `false` です。

### `kill_process`

PIDを指定して、実行中のAIエージェントプロセスを終了します。

**引数:**
- `pid` (number, 必須): 終了させるプロセスID。

## トラブルシューティング

- **"Command not found" (claude-code-mcp):** グローバルにインストールした場合、npmのグローバルbinディレクトリがシステムのPATHに含まれているか確認してください。`npx` を使用している場合、`npx` 自体が機能しているか確認してください。
- **"Command not found" (`ai-cli`):** グローバルインストール時は npm のグローバル bin ディレクトリが `PATH` に入っているか確認してください。`npx` の場合は `npx -y --package ai-cli-mcp@latest ai-cli ...` を使ってください。
- **"Command not found" (claude または ~/.claude/local/claude):** Claude CLIが正しくインストールされていることを確認してください。`claude/doctor` を実行するか、公式ドキュメントを確認してください。
- **権限の問題:** 「重要な初回セットアップ」の手順を実行したか確認してください。
- **サーバーからのJSONエラー:** `MCP_CLAUDE_DEBUG` が `true` の場合、エラーメッセージやログがMCPのJSON解析を妨げる可能性があります。通常動作時は `false` に設定してください。

## 開発者向け: ローカルセットアップと貢献

このサーバーを開発・貢献したい場合、またはクローンしたリポジトリから実行してテストしたい場合は、[Local Installation & Development Setup Guide](./docs/local_install.md) を参照してください。

## テスト

プロジェクトには包括的なテストスイートが含まれています：

```bash
# 全テストの実行
npm test

# ユニットテストのみ実行
npm run test:unit

# E2Eテストの実行（モック使用）
npm run test:e2e

# 公開 npm package の contents smoke test
npm run test:package

# GitHub Actions と同じ deterministic PR/release gate
# これだけでは実際の外部 CLI 実行は有効になりません
npm run test:release

# リリース前の live E2E（実際にインストール済み AI CLI を叩く）
ACM_LIVE_E2E=1 ACM_LIVE_E2E_AGENTS=claude,codex npm run test:live

# ai-cli と MCP server surface の両方を叩く live E2E
ACM_LIVE_E2E=1 ACM_LIVE_E2E_SURFACE=all ACM_LIVE_E2E_AGENTS=claude,codex npm run test:live
```

live E2E は opt-in です。インストール済みかつ認証済みの外部 CLI、ネットワーク、provider 側の可用性、コスト予算に依存するため、通常の `npm test` には含めていません。`ACM_LIVE_E2E_SURFACE` は既定で `cli` です。MCP server surface も含める場合は `mcp` または `all` を指定します。

## 高度な設定（オプション）

通常の利用では設定不要ですが、CLIツールのパスをカスタマイズしたい場合やデバッグが必要な場合に使用できる環境変数です。

- `CLAUDE_CLI_NAME`: Claude CLIのバイナリ名または絶対パスを上書き（デフォルト: `claude`）
- `CODEX_CLI_NAME`: Codex CLIのバイナリ名または絶対パスを上書き（デフォルト: `codex`）
- `ANTIGRAVITY_CLI_NAME`: Antigravityのバイナリ名または絶対パスを上書き（既定: `agy`）。旧 `GEMINI_CLI_NAME` も低い優先順位で受け付けますが、Antigravityの実行ファイルを指定してください。
- `ANTIGRAVITY_PRINT_TIMEOUT`: Antigravityの実行上限を `1h` などの正の時間で指定（この統合の既定: `2h`。`0` は無制限ではありません）。
- `GROK_CLI_NAME`: Grok CLI のバイナリ名または絶対パスを上書き（既定の検索順: `~/.grok/bin/grok`、PATH 上の `grok`）
- `OPENCODE_CLI_NAME`: OpenCode CLIのバイナリ名または絶対パスを上書き（デフォルト: `opencode`）
- `PI_CLI_NAME`: Pi CLIのバイナリ名または絶対パスを上書き（デフォルト: `pi`）
- `MCP_CLAUDE_DEBUG`: デバッグログを有効化（`true` に設定すると詳細な出力が表示されます）

**CLI名の指定方法:**
- コマンド名のみ: `CLAUDE_CLI_NAME=claude-custom`
- 絶対パス: `CLAUDE_CLI_NAME=/path/to/custom/claude`
※ 相対パスは使用できません。

### カスタムCLIバイナリを使用する場合の設定例:

```json
    "ai-cli-mcp": {
      "command": "npx",
      "args": [
        "-y",
        "ai-cli-mcp@latest"
      ],
      "env": {
        "CLAUDE_CLI_NAME": "claude-custom",
        "CODEX_CLI_NAME": "codex-custom",
        "OPENCODE_CLI_NAME": "opencode-custom",
        "PI_CLI_NAME": "pi-custom"
      }
    },
```

## ライセンス

MIT
