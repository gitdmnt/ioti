# my-herness ロードマップ

Tauri v2 + React で作るデスクトップ LLM ハーネス。
Grok Bot 型の永続 Bot が、プロジェクトに発行された issue を自動で消化する。
進捗とコストは統計で、完了や要対応は通知で把握する。

## 決定事項

| 項目 | 決定 | 根拠 |
|---|---|---|
| アプリ基盤 | Tauri v2 + React (Vite、TypeScript、bun) | 指定 |
| wire 層 | 手書き (`crates/router/src/wire/`)。Bedrock だけ `genai` (SigV4) | 「model router の方針」を参照 |
| omp から移植するもの | モデルカタログ、各プロトコルの送受信、サブスク OAuth 5種、Gemini CLI 用アダプタ、プロバイダ間の履歴変換、quota 取得 | pi-ai を参考に、必要な部分だけを Rust で書く |
| OAuth 対象 | Claude Pro/Max、ChatGPT (Codex)、GitHub Copilot、Gemini CLI / Antigravity、xAI | 指定 |
| 永続コンテキストの単位 | Bot ロスター (Bot ごとに名前、記憶、永続スレッドを持つ) | 指定 |
| 忘却 | 物理削除。プレビューを承認してから実行し、取り消しはできない | 指定 |
| 永続化 | SQLite (`rusqlite` bundled、FTS5、WAL、`PRAGMA secure_delete=ON`) | 単一ファイルで全文検索ができ、削除ページがゼロ埋めされる |
| 統計 | 数値とIDだけを記録し、本文は保存しない | 忘却の対象を統計 DB に広げずに済む |

## model router の方針

当初案は omp の `pi-ai`、`pi-catalog`、`pi-wire` を Rust へ移植するものだった。
実測すると TypeScript で約19.3万行あり (providers だけで約7.1万行)、upstream の更新 (omp 18.22.0 時点) に追従し続けられる規模ではない。
当初は wire 層を `genai` 0.7.5 に任せたが、使い込むと次の問題が出たため、Bedrock 以外は手書きに切り替えた。

- 成功時のレスポンスヘッダを公開しないため、rate limit を取るのに `genai` を丸ごと vendor してパッチを当てる必要があった。
- ツール定義に `"strict": false` を必ず付け、外せなかった (strict 非対応の 3,493 model で拒否される恐れがある)。
- tool result に `name` を付けられず、該当 model だけ `extra_body` でメッセージ配列を丸ごと差し替えていた。
- OpenRouter の `reasoning_details` を往復させる場所がなかった。

| 候補 | 内容 | 判断 |
|---|---|---|
| 手書き (pi-ai を参考に移植) | Anthropic、OpenAI Chat / OpenRouter、OpenAI Responses (Azure、Codex)、Gemini / Vertex、Ollama。約3,000行 | 採用 |
| `genai` 0.7.5 | 約40 adapter。上記の問題がある | Bedrock (SigV4 と eventstream) だけに使う |
| `rig` (rig-core 0.47)、`aisdk`、`llm`、`llm-connector` | 統一 API。provider 固有の指定やヘッダを細かく扱えない | 不採用 |
| `async-openai`、`misanthropic` | 単一 provider 向け | 不採用 |
| `theway-llm-provider`、`opi-ai`、`aigateway`、`llmkit`、`gproxy-protocol` | 累計ダウンロードが数百から数千 | 不採用。保守を当てにできない |
| pi-ai を sidecar で同梱 | `bun build --compile` で単一バイナリ化し、動作を確認した | 不採用。本体 91MB に加え、必須のネイティブアドオンが 113MB ある |
| 全面移植 | TypeScript で約19.3万行 (providers だけで約7.1万行) | 不採用。upstream の更新に追従できない |

omp の同梱カタログ (85 provider、6,296 model) を wire API 別に数えると次のとおり。

| wire API (omp) | model 数 | 実装 |
|---|---:|---|
| openai-completions | 3,853 | `wire/completions.rs` (catalog の Compat フラグを適用) |
| anthropic-messages | 718 | `wire/anthropic.rs` (Vertex 経由と Claude OAuth を含む) |
| openrouter | 622 | `wire/completions.rs` |
| openai-responses | 244 | `wire/responses.rs` |
| bedrock-converse-stream | 229 | `wire/bedrock.rs` (`genai`) |
| google-generative-ai / google-vertex | 78 | `wire/google.rs` |
| ollama-chat | 60 | `wire/ollama.rs` |
| azure-openai-responses | 44 | `wire/responses.rs` |
| openai-codex-responses | 9 | `wire/responses.rs` [要検証] |
| google-gemini-cli (Gemini CLI、Antigravity) | 29 | `gemini_cli.rs` |
| cursor-agent、devin-agent、gitlab-duo-agent、antigravity-acp | 132 | 対象外 (各社独自のエージェントプロトコル) |

omp から移植したもの：

- **モデルカタログ**：context window、max tokens、価格 (cache read/write を含む)、reasoning 対応、入力モダリティ、provider ごとの癖 (Compat)。`pi-catalog` をビルド時に JSON へダンプして同梱する。
- **API キー解決**：provider から環境変数名への対応表 (`env-api-key.ts`)。
- **サブスク OAuth**：ログインフロー、トークン更新、資格情報の保存。
- **Gemini CLI / Antigravity アダプタ**：`google-gemini-cli.ts` と `google-shared.ts` の該当部分。
- **プロバイダ間の履歴変換**：途中でモデルを切り替えたときに、他社の thinking signature を落とし、tool call ID の形式を揃える (`transform-messages.ts`)。
- **quota 取得**：サブスクの残量と利用枠のリセット時刻 (`usage/*`)。

## アーキテクチャ

```mermaid
flowchart LR
  UI[React UI] <-->|Tauri command / event| Core
  subgraph Core[src-tauri]
    Bots[Bot runtime]
    Issues[Issue scheduler]
    Memory[Memory]
    Forget[Forget agent]
    Stats[Stats]
    Notify[Notifier]
  end
  Core --> Router
  subgraph Router[crates/router]
    Catalog[Catalog]
    Auth[API key / OAuth]
    Convert[Message conversion]
  end
  Router --> Wire[wire 層 / Bedrock は genai] --> Providers[(LLM providers)]
  Router --> GeminiCli[Gemini CLI adapter] --> Providers
  Core --> Tools[Tool executor] --> Worktrees[(git worktrees)]
  Core --> DB[(SQLite)]
  Notify --> Channels[OS 通知 / Dock バッジ / Discord]
```

ディレクトリ構成：

- `crates/router`：カタログ、認証、モデル解決、メッセージ変換。Tauri に依存しないので単体でテストできる。
- `src-tauri`：Bot、記憶、issue、統計、通知、忘却。
- `src`：React UI。
- `scripts/dump-catalog.ts`：`pi-catalog` からカタログ JSON を生成する。

ウィンドウを閉じても issue の消化を続けるため、アプリはトレイに常駐させる。
core は Tauri から切り離せる構成にしておき、常駐デーモンやリモートサーバへの移設に備える。

## マイルストーン

依存順に並べる。
統計の生データは後から復元できないため、記録は M1 から始める。

### M0 基盤

- [x] `create-tauri-app` (react-ts、bun) で雛形を作り、Cargo workspace (`crates/router`、`src-tauri`) にする
- [x] SQLite のスキーマとマイグレーション (FTS5、WAL、`secure_delete=ON`)
- [x] データディレクトリの構成、`tracing` によるログ
- [x] トレイ常駐 (ウィンドウを閉じても終了しない)
- [x] CI：`cargo fmt`、`cargo clippy`、`cargo test`、`tsc` (`.github/workflows/ci.yml`)

### M1 model router

- [x] `scripts/dump-catalog.ts`：`getBundledProviders` と `getBundledModels` の結果を JSON に出力し、`crates/router` に同梱する
- [x] モデルのメタデータ型 (context window、max tokens、価格、reasoning、入力モダリティ、base_url、header)
- [x] omp の wire API から各プロトコル実装 (`wire/*.rs`) への対応表 (上の表)
- [x] API キー：環境変数 (`env-api-key.ts` の移植) と macOS Keychain への保存
- [x] OAuth：Claude Pro/Max (PKCE)
- [x] OAuth：ChatGPT Codex (PKCE、localhost callback) と Codex endpoint への送信
- [x] OAuth：GitHub Copilot (device flow、`api.githubcopilot.com`。現行 omp に合わせ Copilot token への交換はせず GitHub token を直接送る)
- [x] OAuth：Gemini CLI / Antigravity (Google OAuth) と cloudcode-pa 用の自前アダプタ
- [x] OAuth：xAI
- [x] トークンの自動更新と、失効時の再ログイン導線
- [x] 自前メッセージ型から各プロトコルのリクエストへの直接変換、プロバイダ間の履歴変換
- [x] カスタムモデル (OpenAI 互換 endpoint。llama.cpp、LM Studio、vLLM)
- [x] リトライと 429 のバックオフ、rate limit header の取得 (成功時のヘッダは M7 で対応)
- [x] サブスク quota の取得 (Claude、Codex、Copilot、Gemini、xAI)
- [x] リクエストごとの統計記録 (M5 のスキーマで記録だけ先に始める)
- [x] UI：provider の資格情報管理、モデルピッカー (provider、価格、context、能力で絞り込み)
- [ ] 受け入れ条件：対応する wire API ごとに、tool call を含む1往復を録画済みの応答で再生するテスト (済み) と、キーがある provider での実呼び出し (未実施)

### M2 永続 Bot (Grok Bot 型)

- [x] Bot：名前、アバター、肩書き、役割プロンプト、既定モデル、使えるツール
- [x] Bot ごとの永続スレッド (追記のみのイベントログ)
- [x] 固定プレフィックス：ツール定義、システムプロンプト、profile 記憶を圧縮エポックごとにレンダリングして凍結し、エポック内ではバイト単位で同一に保つ
- [x] プレフィックスのセクションごとのハッシュをリクエストごとに記録する (キャッシュミスの原因特定に使う)
- [x] 階層記憶：profile (常にプロンプトに入れる。上限 100 件、4,000 文字)、log (日付付きの出来事。関連する直近 30 件)、notes (短期。減衰する)、archive (FTS5 で検索ツールから引く)
- [x] ターン後の記憶更新パス (提示された事実しか削除できない)
- [x] 圧縮：閾値を超えたら provider のキャッシュが温かいうちに同じプレフィックスで要約し、直近のやりとりは原文のまま残してエポックを進める
- [x] Bot ごとのメッセージキュー：ユーザーの発言は実行中のターンに割り込み、それ以外はまとめて1ターンにする
- [x] ターンの journal：アプリが落ちても途中のステップから再開する
- [x] Anthropic のキャッシュの事前ウォームアップ (チャットを開いたときと入力中)
- [x] Routine：cron 形式の定期実行
- [x] UI：Bot ロスター (アバターで状態を表示する。待機、作業中、入力待ち、ブロック、完了)、チャット、記憶ビューア

### M3 プロジェクトと issue の自動消化

- [x] Project：ローカルの git リポジトリ、既定ブランチ、テストと lint のコマンド、担当 Bot、予算、同時実行数
- [x] Issue：タイトル、本文、受け入れ条件、優先度、ラベル、依存 issue
- [x] Issue の状態遷移：`open` → `queued` → `running` → `needs_input` / `review` → `done` / `failed` / `cancelled`
- [x] Scheduler：優先度、依存関係の DAG、プロジェクト単位と全体の同時実行上限、予算の上限
- [x] Worker：issue ごとに git worktree とブランチ (`herness/issue-<n>`) を作り、計画、実装、検証 (プロジェクトのテストコマンド)、別エージェントによるレビュー、commit の順に進める
- [x] 担当 Bot は worker から短い報告だけを受け取り、学んだことをプロジェクトの記憶に書き込む
- [x] `needs_input`：エージェントが質問したら通知し、UI での回答を受けて再開する
- [x] 失敗時の方針：別モデルでの再試行、最大試行回数、人へのエスカレーション
- [x] 成果物：diff ビュー、`gh` による PR 作成、マージ操作 (実際の GitHub に対しては未実施)
- [x] GitHub Issues との同期 (指定ラベルの issue を取り込み、コメントを双方向に反映する。実際の GitHub に対しては未実施)
- [x] `roadmap.md` のチェックボックスを issue として取り込む (このロードマップ自体を消化させる)
- [x] UI：プロジェクト一覧、issue ボード (状態別)、issue 詳細 (実行ログ、diff、コスト)

### M4 忘却エージェント

- [x] UI：消したい対象を自然言語で指定する (例：「X に関する記憶をすべて」)
- [x] 忘却エージェント：Bot とは別のコンテキストで動き、読み取り専用の検索ツールで記憶の全階層、永続スレッド、圧縮要約、issue の実行ログを調べ、削除計画を作る
- [x] 削除計画の中身：記憶の行の削除、イベントの削除または書き換え、要約の書き換え
- [x] プレビュー：削除と書き換えを diff で表示し、承認を受けてから実行する
- [x] 適用は1トランザクションで行い、次の不変条件を守る
  - [x] tool call と tool result の対応を壊さない (片方を消したらもう片方も消す)
  - [x] 書き換えた assistant メッセージの thinking ブロックは削除する (署名が内容と一致しなくなり、署名なしでも元の内容が残るため)
  - [x] FTS5 のインデックスを更新する
  - [x] エポックを進め、凍結プレフィックスを再生成する
  - [x] WAL を checkpoint し、`VACUUM` で空きページを詰める
- [x] 検証パス：別のエージェントが同じ対象を再検索し、残存がゼロであることを報告する
- [x] 監査ログには件数と日時だけを残し、消した内容は残さない
- [x] 範囲外と明記するもの：git の履歴と作業ツリーのファイル (記憶ではなく成果物として扱う)、provider 側に残るデータ (Anthropic のプロンプトキャッシュは最長 1h で失効する。OpenAI Responses は常に `store: false` で送る)
- [x] アプリが途中で落ちた忘却ジョブの起動時の回復

### M5 統計 (omp-stats を超える)

omp-stats が持つもの (基準線)：リクエストごとの token (input、output、cache read/write)、コスト内訳、キャッシュ率と節約額、TTFT、所要時間、tokens/s、エラー率、premium request、model、provider、プロジェクト、エージェント種別ごとの集計、tool call の回数、エラー、引数と結果のサイズ、コスト按分、セッション単位の集計、ユーザーの苛立ち判定、出力整形の節約量、トレース。

追加するもの：

- [x] Issue の成果：成功率、完了までの時間、issue あたりのコスト、試行回数、人の介入回数 (`needs_input`)、レビュー差し戻し、マージされた issue あたりのコスト
- [x] 自分のタスクでのモデル比較：同じ種類の issue における成功率、コスト、所要時間のリーダーボード
- [x] キャッシュ診断：プレフィックスのセクションハッシュから、どのセクションの変化がキャッシュを壊したかを特定する。ミスで失った金額、Bot とエポックごとのヒット率、圧縮がキャッシュの温かいうちに走ったか
- [x] コンテキスト構成：リクエストごとの token をセクション別 (システム、ツール定義、記憶、履歴、tool result) に分解し、context window の使用率を時系列で表示する。圧縮前後の token
- [x] ツール：レイテンシ (p50、p95)、エラーの分類、出力サイズと切り詰めの発生
- [x] Provider の健全性：429 と 5xx の率、リトライ回数、provider ごとのレイテンシ
- [x] サブスク quota：残量、リセットまでの時間、消費ペースからの枯渇予測
- [x] 予算：プロジェクト、日、月ごとの上限と、超過時の通知
- [x] 記憶：階層ごとの件数、検索のヒット、忘却の実行回数
- [x] エクスポート：CSV、OpenTelemetry (OTLP/HTTP JSON)
- [x] 保存形式：リクエスト単位の行。100 万行で全期間の集計が約 0.2 秒 (キャッシュ診断のみ約 1.3 秒) のため、時間バケットの集計表は作っていない。本文は保存しない
- [x] UI：ダッシュボード、期間とフィルタの切り替え、リクエスト詳細のドロワー

### M6 通知

- [x] 通知するイベント：issue の完了、失敗、`needs_input`、レビュー待ち、予算超過、quota の残量低下、Routine の結果、指定時間を超えた長時間タスクの終了
- [x] 通知の中身：タイトル、結果の要約 (1〜3行)、コスト、所要時間、変更ファイル数、アプリ内の該当画面へのディープリンク (`herness://issue/<n>`)
- [x] チャネル：OS の通知 (`tauri-plugin-notification`、音付き)、Dock バッジ (対応待ちの件数)、Discord webhook (Mac から離れているときにスマートフォンで受け取るため)
- [x] 配信ポリシー：イベントごとのチャネル振り分け、重複の抑制
- [x] エスカレーション：`needs_input` に一定時間応答がなければ Discord にも送る
- [x] アプリを操作中は OS 通知を抑え、アプリ内表示に切り替える
- [x] 配信ログ、Discord 送信失敗時の再送、テスト送信

### M7 UI の改善と rate limit の可視化

- [x] Bot のアバターを絵文字から画像に変える (任意の画像を選び、正方形に切り抜いて縮小して保存する)
- [x] モデル選択 UI のはみ出しを直す (長い provider 名やモデル名、狭いウィンドウ幅でも崩れない)
- [x] ライトモード (OS の設定に追従し、手動でも切り替えられる)
- [x] rate limit の使用率：provider の rate limit header (requests、tokens の残量と上限、リセット時刻) を成功時のレスポンスからも取得し、provider とモデルごとに何%使っているかを表示する。サブスクの quota と並べて見られるようにする

### M8 画像生成

Bot のアバターを画像生成モデルで作れるようにする。
生成した画像を他の用途 (Bot のツール、issue の成果物) にも使えるよう、router に画像生成の口を一つ作る。

- [ ] カタログ：画像生成モデル (omp の `openai-images`、`openrouter-images`、xAI、Gemini の画像出力など) を `scripts/dump-catalog.ts` の出力に含め、チャット用モデルと区別できる種別を持たせる
- [ ] router：`generate_image(model, prompt, options)` を追加し、サイズ、枚数、参照画像 (編集) を受け取って画像のバイト列と usage を返す。chat と同じく `wire/` に provider ごとに手書きする
- [ ] 認証：既存の `AuthStore` (API キーと OAuth) で画像生成モデルにも認証できるようにする
- [ ] 統計：画像生成のリクエストを記録し、画像あたりのコストを集計する (本文やプロンプトは保存しない方針を維持する)
- [ ] 設定：アバター生成に使う既定の画像モデル
- [ ] UI：Bot の名前、肩書き、役割プロンプトからアバター用のプロンプトを組み立てて候補を複数生成し、選んで切り抜いて保存する。プロンプトは手で編集できる
- [ ] Bot のツール：Bot や issue worker が画像を生成し、ファイルとして保存できるツール (使う場面が決まってから)
- [ ] 忘却：生成した画像とそのプロンプトを忘却の検索対象に含めるかを決める

### M9 サブエージェントのタスク

Bot のメインエージェントは、人間との窓口とタスクの管理に専念する。
コードの変更、ファイル操作、シェル、調査のように手順が複数あるものは、タスクとしてサブエージェントに任せる。

- [x] タスクの保存：`tasks` テーブル (所有 Bot、専用スレッド、プロジェクト、タイトル、状態、進捗メモ、進捗率)。最初の指示はスレッドの最初のメッセージ、結果は最後の応答から取る
- [x] メインエージェントのツール：`task_create`、`task_list`、`task_get`、`task_message`、`task_cancel` と記憶ツール。Bot の設定で選んだコーディング用ツールもメインのスレッドに渡す。「タスクのみ」(`tools_tasks_only`) にすると、ファイル操作とシェルを持たせない
- [x] サブエージェントのツール：コーディング用ツール (Bot の設定で絞り込める)、`memory_search`、`task_progress`
- [x] 実行：タスクごとにキューを持ち、同時実行数は設定 `max_concurrent_tasks` (既定 4、再起動後に反映) で抑える。再起動時は中断したターンを再開する
- [x] 完了の報告：タスクのターンが終わると、結果をメインエージェントに system input として渡す。人間が直接指示したターンはその旨を添える
- [x] UI：画面右側の列に、全 Bot の実行中のタスクと直近 10 分に終わったタスクを常に表示する (状態、実行中のツール、進捗メモ、進捗率、経過時間)。畳むと件数だけのピルになる
- [x] UI：タスクを開くと、最初の指示とサブエージェントの作業スレッドを表示し、人間が直接指示を送れる (`herness://task/<id>` でも開ける)
- [x] 忘却：`tasks.title`、`tasks.note` とタスクのスレッドを検索と削除の対象に含める
- [ ] 実際のプロバイダとアプリ上での動作確認 (ここまではモックの LLM とモックの IPC で確認した)

## 別途検討する設計

ここに挙げる項目は、方式を決めてから該当マイルストーンのタスクに落とす。

### ツール

- [ ] ツールの種類 (read、edit、write、bash、grep、glob、web、ブラウザ、LSP、記憶)
- [ ] ツールの出し方：プロンプトには名前だけを置き、定義は必要になったときに読み込む (tool search)
- [ ] ターン間でツールを増減させない。使えないツールは明確なエラーを返す
- [ ] 説明とスキーマは 4,000 文字以内。エラーには次に取るべき行動を書く
- [ ] 大きな出力 (例：12KB 超) はファイルに書き出してパスだけを返し、読んだかどうかを追跡する
- [ ] 実行の隔離と権限 (worktree、コマンドの許可リスト、ネットワーク)
- [ ] ユーザーへの出力を `send_to_user` ツールに限定するか、ストリーミングしたテキストをそのまま表示するか

### キャッシュ

- [ ] Anthropic の `cache_control` ブレークポイント (最大4つ) の置き場所と、TTL (5m と 1h) の使い分け
- [ ] OpenAI の `prompt_cache_key`、Gemini の context caching
- [ ] シリアライズの決定性 (ツールをソートし、JSON のキー順を固定する)
- [ ] 事前ウォームアップを打つ条件

### コンテキスト管理

- [ ] 圧縮の閾値と要約プロンプト、原文で残す範囲
- [ ] 復元可能な圧縮 (URL やファイルパスを残し、本文は落とす)
- [ ] 長いタスクでの todo の書き直しによる目標の再提示、失敗の痕跡を消さない方針、同じ形の繰り返しによる固着を避ける工夫
- [ ] 記憶への書き込み方針 (何を profile に昇格させるか)
- [ ] サブエージェントの報告の形式

## 未決事項

- 実行場所：当面はトレイ常駐のデスクトップアプリで動かす。Mac を閉じても動かし続けたくなったら、core を常駐デーモンかリモートサーバに移す。
- Codex endpoint に `wire/responses.rs` のリクエスト (`instructions`、`store: false`、encrypted reasoning) が受け付けられるか [要検証]。
- Claude Pro/Max の Bearer 認証と Claude Code の identity 調整 (`wire/anthropic.rs`) が実際のサブスクで受け付けられるか [要検証]。

## 参考

- [Designing Grok Bot for a world of persistent agents (xAI)](https://x.ai/news/designing-grok-bot)
- [How Grok Bot Works: Inside an Always-On AI Agent](https://apurvkhare.com/articles/ai/how-grok-bot-works/)
- [Grok Bot Leak: Why an Agent's System Prompt Must Be Frozen](https://yage.ai/share/grok-bot-context-engineering-en-20260827.html)
- [Context Engineering for AI Agents: Lessons from Building Manus](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)
- [jeremychone/rust-genai](https://github.com/jeremychone/rust-genai)
- [0xPlaygrounds/rig](https://github.com/0xplaygrounds/rig)
- [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi) (`pi-ai`、`pi-catalog`、`omp-stats`)
