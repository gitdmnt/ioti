# IOTI ロードマップ

Tauri v2 + React で作るデスクトップ LLM ハーネス。
Grok Bot 型の永続 Bot が、プロジェクトに発行された issue を自動で消化する。
進捗とコストは統計で、完了や要対応は通知で把握する。

## 決定事項

| 項目 | 決定 | 根拠 |
|---|---|---|
| アプリ基盤 | Tauri v2 + React (Vite、TypeScript、bun) | 指定 |
| wire 層 | 手書き (`crates/router/src/wire/`)。Bedrock だけ `genai` (SigV4) | 「model router の方針」を参照 |
| omp から移植するもの | モデルカタログ、各プロトコルの送受信、サブスク OAuth 5種、cloudcode-pa 用アダプタ (`google-gemini-cli` API)、プロバイダ間の履歴変換、quota 取得 | pi-ai を参考に、必要な部分だけを Rust で書く |
| OAuth 対象 | Claude Pro/Max、ChatGPT (Codex)、GitHub Copilot、Antigravity、xAI (Gemini CLI は omp 19.1.0 に合わせて外した) | 指定 |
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
| google-gemini-cli (Antigravity) | 20 | `gemini_cli.rs` |
| cursor-agent、devin-agent、gitlab-duo-agent、antigravity-acp | 132 | 対象外 (各社独自のエージェントプロトコル) |

omp から移植したもの：

- **モデルカタログ**：context window、max tokens、価格 (cache read/write を含む)、reasoning 対応、入力モダリティ、provider ごとの癖 (Compat)。`pi-catalog` をビルド時に JSON へダンプして同梱する。
- **API キー解決**：provider から環境変数名への対応表 (`env-api-key.ts`)。
- **サブスク OAuth**：ログインフロー、トークン更新、資格情報の保存。
- **cloudcode-pa アダプタ (Antigravity)**：`google-gemini-cli.ts` と `google-shared.ts` の該当部分。API の ID `google-gemini-cli` は omp と同じく残る。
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
- [x] OAuth：Antigravity (Google OAuth) と cloudcode-pa 用の自前アダプタ。Gemini CLI のログインと quota は omp 19.1.0 がプロバイダを外したのに合わせて消した (task #76)。`credentials.json` に残る `google-gemini-cli` の資格情報は読み込み時に無視し、次の保存で消える
- [x] OAuth：xAI
- [x] トークンの自動更新と、失効時の再ログイン導線
- [x] 自前メッセージ型から各プロトコルのリクエストへの直接変換、プロバイダ間の履歴変換
- [x] カスタムモデル (OpenAI 互換 endpoint。llama.cpp、LM Studio、vLLM)
- [x] リトライと 429 のバックオフ、rate limit header の取得 (成功時のヘッダは M7 で対応)
- [x] サブスク quota の取得 (Claude、Codex、Copilot、xAI)
- [x] リクエストごとの統計記録 (M5 のスキーマで記録だけ先に始める)
- [x] UI：provider の資格情報管理、モデルピッカー (provider、価格、context、能力で絞り込み)
- [ ] 受け入れ条件：対応する wire API ごとに、tool call を含む1往復を録画済みの応答で再生するテスト (済み) と、キーがある provider での実呼び出し (未実施)

### M2 永続 Bot (Grok Bot 型)

- [x] Bot：名前、アバター、肩書き、役割プロンプト、既定モデル、使えるツール
- [x] Bot ごとの永続スレッド (追記のみのイベントログ)
- [x] 固定プレフィックス：ツール定義、システムプロンプト、profile 記憶を圧縮エポックごとにレンダリングして凍結し、エポック内ではバイト単位で同一に保つ
- [x] プレフィックスのセクションごとのハッシュをリクエストごとに記録する (キャッシュミスの原因特定に使う)
- [x] 階層記憶：profile (常にプロンプトに入れる。上限 100 件、4,000 文字)、log (日付付きの出来事。関連する直近 30 件)、notes (短期。減衰する)、archive (FTS5 で検索ツールから引く)。M10 で可視性と予算に置き換えた
- [x] ターン後の記憶更新パス (提示された事実しか削除できない)
- [x] 圧縮：閾値を超えたら provider のキャッシュが温かいうちに同じプレフィックスで要約し、直近のやりとりは原文のまま残してエポックを進める
- [x] Bot ごとのメッセージキュー：ユーザーの発言は実行中のターンに割り込み、それ以外はまとめて1ターンにする
- [x] ターンの journal：アプリが落ちても途中のステップから再開する
- [x] Anthropic のキャッシュの事前ウォームアップ (チャットを開いたときと入力中)
- [x] Routine：cron 形式の定期実行
- [x] UI：Bot ロスター (アバターで状態を表示する。待機、作業中、入力待ち、ブロック、完了)、チャット、記憶ビューア

### M3 プロジェクトと issue の自動消化

廃止した。issue、worker、scheduler、GitHub Issues 同期のコードは消してあり、`docs/design-projects.md` (M16) の project とタスクごとの worktree に置き換える。以下は当時の記録である。

- [x] Project：ローカルの git リポジトリ、既定ブランチ、テストと lint のコマンド、担当 Bot、予算、同時実行数
- [x] Issue：タイトル、本文、受け入れ条件、優先度、ラベル、依存 issue
- [x] Issue の状態遷移：`open` → `queued` → `running` → `needs_input` / `review` → `done` / `failed` / `cancelled`
- [x] Scheduler：優先度、依存関係の DAG、プロジェクト単位と全体の同時実行上限、予算の上限
- [x] Worker：issue ごとに git worktree とブランチ (`harness/issue-<n>`) を作り、計画、実装、検証 (プロジェクトのテストコマンド)、別エージェントによるレビュー、commit の順に進める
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
- [x] 記憶：階層ごとの件数 (M10 以降は可視性ごと)、検索のヒット、忘却の実行回数
- [x] エクスポート：CSV、OpenTelemetry (OTLP/HTTP JSON)
- [x] 保存形式：リクエスト単位の行。100 万行で全期間の集計が約 0.2 秒 (キャッシュ診断のみ約 1.3 秒) のため、時間バケットの集計表は作っていない。本文は保存しない
- [x] UI：ダッシュボード、期間とフィルタの切り替え、リクエスト詳細のドロワー
- [x] アクティビティのカレンダー：Bot ごとのレーンに、タスク、メインスレッドのセッション、issue worker の稼働区間を日と週の単位で並べる。時刻はローカル時刻で、同じ区間を一覧表でも見られる (`calendar.rs`、コマンド `stats_calendar`)。区間は既存の行からその場で組み立て、タイトルは本体のテーブルから ID で引くので、統計の行は数値と ID のままである。タスクの開始時刻は新しい列 `tasks.started_at` に記録し、列がなかった頃のタスクは最初のリクエストの時刻で代用する

### M6 通知

- [x] 通知するイベント：issue の完了、失敗、`needs_input`、レビュー待ち、予算超過、quota の残量低下、Routine の結果、指定時間を超えた長時間タスクの終了
- [x] 通知の中身：タイトル、結果の要約 (1〜3行)、コスト、所要時間、変更ファイル数、アプリ内の該当画面へのディープリンク (`harness://issue/<n>`)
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

- カタログの画像モデルは `kind: "image"` を持つ。チャット用のピッカーには出さず、Bot の `image` ロールのピッカーには画像モデルだけを出す (`catalog_search` と `catalog_providers` の `kind`)。タスクに画像モデルを渡すとエラーにする。
- 画像モデルは Bot の `image` ロールで選ぶ。他のロールと違い、未設定のときに `default` や Bot のモデルへは落とさず、ツールは「ロールを設定してほしい」というエラーを返す。
- 対応する経路は次のとおり (`wire/images.rs`)。

| api | provider の例 | 送り方 |
|---|---|---|
| `openai-images` | `openai` (API キー)、xAI、DeepInfra | Images API `/images/generations`。gpt-image は `response_format` を送らない |
| `openrouter-images` | `openrouter` | `/images` (Images API と同じ形、サイズは `aspect_ratio`) |
| `google-generative-ai` | `google` | `generateContent` に `responseModalities: [IMAGE]`、サイズは最も近い `aspectRatio` |
| `openai-codex-responses` | `openai-codex` (ChatGPT のサブスク) | Responses の `image_generation` ツールを、同じ provider の最も安いチャットモデル (`compat.hosted_image`) に運ばせる。画像モデルとサイズはバックエンドが決めるので、形をプロンプトに書き足す |

- omp のカタログは OpenAI の gpt-image を Responses のツールとして持つが、API キーでは Images API を直接呼ぶため `openai-images` に書き換えて出力する。omp にない `gpt-image-2.5-flare`、`gpt-image-2.5-sunburst`、`gpt-image-2.6-flare`、`gpt-image-2.6-sunburst` は `dump-catalog.ts` で足し、提供が終わった `gpt-image-1` は外した。
- ツール `image_generate` (prompt、size、quality、n、dir) は、画像をスレッドの `tool-outputs/<thread_id>/` に保存して絶対パスを返す。`dir` を渡すと作業ディレクトリにも写す。画像本体は会話に入れない (毎ターンのプレフィックスが膨らむため)。トランスクリプトは結果のパスから画像を読み (`tool_output_image`、`tool-outputs` の下だけ)、ツールのブロックの下に表示する。
- 統計：1回の呼び出しを `requests` に `thread_kind = image` の1行として記録する (provider、model、token、コスト、エラー)。プロンプトは保存しない。
- 忘却：プロンプトはツール呼び出しの引数として会話に残るので、既存の忘却の検索対象に入る。画像はパスを含むメッセージを忘却すると `tool-outputs` のファイルとして一緒に消える。新しい本文の列はない。

#### タスク

- [x] カタログ：画像生成モデルを `scripts/dump-catalog.ts` の出力に含め、`kind` でチャット用モデルと区別する
- [x] router：`Llm::generate_image(model, ImageRequest)` (プロンプト、サイズ、品質、枚数) が画像のバイト列、usage、実際に動いたモデルを返す
- [x] 認証：既存の `AuthStore` (API キーと OAuth) をそのまま使う。Codex のサブスクで1枚生成できることを確かめた
- [x] 統計：画像生成のリクエストを記録する
- [ ] 統計：画像あたりのコスト。画像数をまだ記録していない
- [x] 設定：画像モデルは Bot の `image` ロールで選ぶ (新しい設定キーはない)
- [x] Bot のツール：`image_generate` を Bot の選べるツールに加えた (何も選ばない「すべて」にも入る)。issue worker にはまだ渡していない
- [x] 忘却：上のとおり、既存の仕組みで扱える
- [ ] 参照画像 (編集) を受け取る。Images API の `/images/edits`、Gemini の `inlineData`、Responses の `input_image`
- [ ] UI：Bot の名前、肩書き、役割プロンプトからアバター用のプロンプトを組み立てて候補を複数生成し、選んで切り抜いて保存する。プロンプトは手で編集できる
- [ ] Gemini CLI (Antigravity) の画像モデル。Cloud Code Assist のアダプタが要るので外した
- [ ] 429 や 5xx の再試行 (いまは一度失敗したらそのままエラーを返す)
- [ ] 実際の OpenAI API キー、Gemini、OpenRouter での確認 (テストはモックの HTTP サーバーだけ)

### M9 サブエージェントのタスク

Bot のメインエージェントは、人間との窓口とタスクの管理に専念する。
コードの変更、ファイル操作、シェル、調査のように手順が複数あるものは、タスクとしてサブエージェントに任せる。

- [x] タスクの保存：`tasks` テーブル (所有 Bot、専用スレッド、プロジェクト、タイトル、状態、進捗メモ、進捗率)。最初の指示はスレッドの最初のメッセージ、結果は最後の応答から取る
- [x] メインエージェントのツール：`task_create`、`task_list`、`task_get`、`task_message`、`task_cancel` と記憶ツール。Bot の設定で選んだコーディング用ツールもメインのスレッドに渡す。「タスクのみ」(`tools_tasks_only`) にすると、ファイル操作とシェルを持たせない
- [x] サブエージェントのツール：コーディング用ツール (Bot の設定で絞り込める)、`memory_search`、`task_progress`
- [x] 実行：タスクごとにキューを持ち、同時実行数は設定 `max_concurrent_tasks` (既定 4、1 以上で上限なし) で抑える。設定を保存するとその場で効く。減らしたときは動いているタスクを止めず、その数が新しい上限を下回るまで次を始めない。再起動時は中断したターンを再開する
- [x] 完了の報告：タスクのターンが終わると、構造化した報告 (M12 の報告ステップ) をメインエージェントに system input として渡す。人間が直接指示したターンはその旨を添える。判断事項のある報告は渡さず、報告カード (M12) にする
- [x] UI：画面右側の列に、全 Bot の実行中のタスクと直近 10 分に終わったタスクを常に表示する (状態、実行中のツール、進捗メモ、進捗率、経過時間)。畳むと件数だけのピルになる
- [x] UI：タスクを開くと、最初の指示とサブエージェントの作業スレッドを表示し、人間が直接指示を送れる (`harness://task/<id>` でも開ける)
- [x] 忘却：`tasks.title`、`tasks.note` とタスクのスレッドを検索と削除の対象に含める
- [x] 範囲の照合はオプトイン：設定 `scope_check` (既定は切) が入のときだけ、範囲の外の追加、変更、削除で取り込みを止めて報告カードを出す。切のときは取り込み、ボットへの取り込みの行に範囲の外のファイルの一覧を添える
- [ ] 実際のプロバイダとアプリ上での動作確認 (ここまではモックの LLM とモックの IPC で確認した)

### M10 記憶 v2 (可視性、トリガー、予算)

M2 の4層 (profile、log、note、archive) は、層ごとに寿命と表示が固定されていた。
profile は上限に達すると書き込みが失敗し、note は7日で物理削除され、log は FTS の上位 30 件がプロンプトに入る。
プロンプトに入る量を件数と文字数で別々に抑えていたため、全体の大きさを見積もれず、led project の記憶も全件が入っていた。
M10 では寿命と表示を切り離す。
記憶は既定で永続し、プロンプトへの出し方 (可視性) だけを記憶ごとに持つ。
無効になる条件は、機械が判定できるもの (トリガー) と、LLM が後で判定する自由文 (`invalidate_note`) に分ける。

#### 可視性

| visibility | プレフィックスに入るもの | 本文の取り出し方 |
|---|---|---|
| `pinned` | 本文の全文 | 不要 |
| `indexed` | 1行の `title` と id (索引) | `memory_search`、または id で `memory_get`。索引にない分は発言ごとの想起で題が添えられる |
| `search` | 何も入らない | `memory_search`。発言ごとの想起で題が添えられる |

- 記憶は既定で永続する。種類ごとの寿命 (fact、event、working の区別) は設けない。ユーザーが不採用とした。
- 失効するのは `expires_at` を明示したときだけで、失効すると `search` に降格する。削除はしない。
- 物理削除するのは、ユーザー、Bot (`memory_remove`)、更新パスの remove、忘却だけである。統合は削除しない。
- 既存の行は次のとおり移す。ID はそのまま保つので、スレッドや要約に書かれた `#id` は有効なままである。

| 旧 layer | 新 visibility | 補足 |
|---|---|---|
| profile | pinned | |
| log | indexed | `title` は本文の1行目を 80 文字で切ったもの |
| note | pinned | 既存の `expires_at` を保つ。期限が来ると `search` へ降格する |
| archive | search | |

- `layer` 列は残さず `visibility` に置き換えた。FTS に `title` と `invalidate_note` を加えるため、どのみち `memories` と `memories_fts` を作り直す必要があり、列を残す利点がなかった。旧テーブルを `memories_v1` に rename し、新しいスキーマで作った表へ行を写してから消す。起動時に1トランザクションで行うので、途中で落ちても旧スキーマのまま残る。
- 統計の `memory_ops.layer` 列は名前を残し、M10 以降は visibility を入れる。

#### 列

| 列 | 内容 |
|---|---|
| `visibility` | pinned、indexed、search |
| `title` | 索引の1行。空なら本文の1行目から作る。本文を書き換えると、自動で作った title も追従する |
| `source` | 書いた主体。`user`、`self`、`update`、`worker`、`task`、`consolidation` に参照を付ける (例：`worker:issue:3`)。移行した行は `migration` |
| `last_used_at`、`hit_count` | `memory_search` と `memory_get` が返した記憶で更新する。表示の優先度に使う |
| `invalidate_note` | 無効になる条件の自由文。P3 で LLM が判定する |
| `stale` | 要確認。`review` のトリガーが発火すると立ち、編集すると下りる |

`title` と `invalidate_note` は本文を持つ列なので、FTS と忘却の検索、計画、適用の対象に入れる。
`source` は種別と ID だけを持ち、本文は入れない。

#### 全文検索

`memories_fts` と `events_fts` は FTS5 の trigram トークナイザで索引を作る。
既定の unicode61 は空白で語を区切るので、空白のない日本語の文がひとかたまりの語になり、「埋め込み」のような語が当たらなかった (実データで「埋め込み」は部分一致で5件あるのに FTS では0件だった)。
trigram は3文字ずつの部分文字列で索引を作るので、3文字以上の語は文の中の位置にかかわらず部分一致で当たり、bm25 で並ぶ。

クエリの組み立ては `memory::FullText` にまとめ、記憶の検索 (`memory_search`、プロンプトの Relevant memory)、忘却の `search_memories` と `search_events`、スキルの振り返りの `task_search` が使う。

- クエリは英数字以外で語に区切り、どれかの語を含む行が当たる (今までどおり)。
- 空白のない語は、そのままの語に加えて、漢字の連なり、カタカナの連なり、英数字の連なりも語にする (2文字以上)。ひらがなの連なりは助詞や活用の語尾として落とす。ただし漢字に挟まれた助詞でないひらがな1文字は送り仮名としてつなぐ (「埋め込み」から「埋め込」)。Relevant memory はユーザーの発言全体で探すので、日本語の文からも内容語が拾える。
- 3文字に満たない語 (「記憶」「SK」) は trigram の索引に載らないので、本文そのものと照らす。英数字だけの語は単語として (前後が英数字でない位置だけ。「SK」は task に当たらない)、それ以外は部分一致で探す。このため `events_fts` は本文を持つ普通の FTS5 表にした (以前は本文を持たない contentless の表だった)。
- 並びは、3文字以上の語で当たった行を bm25 の順に先に置き、短い語だけで当たった行をその後に、含む短い語の数が多い順に置く。

既存の DB は起動時に移行する (`db.rs` の `trigram_prepare` と `trigram_fill`)。trigram でない索引を消してスキーマに作り直させ、`memories_fts` は `rebuild` で、`events_fts` は各イベントから本文を取り出して入れ直す。実データのコピーでは移行に約20秒かかり、DB は 198MB から 376MB になった (`events_fts` の索引が 137MB、本文が 61MB)。

#### 構造化トリガー

LLM を使わずに機械が判定する無効化の条件である。
`memory_triggers(memory_id, target_kind, target_id, event, action)` に保存する。`memory_id` は `memories` を参照し、記憶を消すとトリガーも消える。

| target_kind | event | 発火する場所 |
|---|---|---|
| task | done、failed、ended (done、failed、cancelled のどれか) | `tasks::set_status` |
| issue | closed (done、failed、cancelled、削除)、merged、done | `issues::after_change`、`issues::delete` |
| memory | changed (本文の変更)、removed (削除) | `memory::update`、`memory::delete`、忘却の適用 |

- action `expire` は visibility を `search` にし、`review` は `stale` を立てる。発火したトリガーの行は消す (一度だけ発火する)。
- 依存関係 (depends_on) はこれで表す。別の記憶に依存するなら `memory:<id>` の changed と removed を張る。
- 可視性の変更や stale は `memory changed` を発火させない。連鎖を避けるためである。
- 時刻による失効は `expires_at` で表し、トリガーには入れない。
- `memory_add` と `memory_update` では `triggers: [{target: "task:7", event: "done", action: "expire"}]` の形で渡す。対象が存在しないもの、種別に合わない event は拒否する。

#### 予算

プロンプトに入れる記憶の量を、推定 token (UTF-8 のバイト数 / 4。`compaction::estimate` と同じ) で抑える。
日本語では1文字がほぼ 0.75 token になる。

| 設定キー | 既定 | 中身 |
|---|---:|---|
| `memory_budget_total` | 6,000 | 全体の上限。各区分はこの残りを超えない |
| `memory_budget_pinned` | 3,000 | pinned の本文 |
| `memory_budget_index` | 1,000 | 索引の行 |
| `memory_budget_ranked` | 1,500 | 最新のユーザー発言に関連する indexed の本文 (FTS の上位、足りなければ新しい順) |
| `memory_budget_project` | 500 | project 1 つの記憶 (`project_list` で返す分。メインのプレフィックスには入れない) |

- 書き込みのたびに pinned の使用量を計算する。予算の 80% を超えたら、Bot ごとに永続するフラグ `bots.memory_consolidate_pending` を立てる。project の記憶は担当 Bot に立て、project の予算と比べる。100% を超えても書き込みは失敗させない。
- 描画するとき、予算からあふれた pinned は索引の行として出す。あふれる順は優先度の低い順で、優先度は `hit_count`、`last_used_at`、`updated_at` の順に比べる。
- 索引にも入りきらない分は、件数と `memory_search` を使う案内の1行にまとめる。
- worker のプロンプトに入れるプロジェクトの記憶も、同じ規則で pinned と索引の予算に収める。

#### 統合 (P2)

実装は `consolidate.rs` (`run`、`due`、`model`) と、`bots.rs` の直列化 (`maintain`、`Input::Consolidate`) にある。

- 圧縮でエポックが変わったら、その直後に走らせる。次のターンは統合が終わるのを待ってから新しいエポックのプレフィックスを描くので、統合の結果がすぐに入る。
- Bot の会話が1時間以上止まっていて、pending が立っているか pinned が予算の 80% を超えているときも走らせる。5分ごとに確認し、Bot のキューに積む。そのときキャッシュは冷えているので、凍結したプレフィックスを捨て、次のターンで同じエポックのまま描き直す。
- 同じ条件で何度も走らないように抑える。pending のときは、失敗の後も含めて1時間に1回までしか走らせない。pending でなく予算を超えているだけのときは、前回の統合の後に会話が動いた場合だけ走らせる。前回の時刻は統合が残す記憶の `created_at` と、プロセス内で最後に試みた時刻から取る。
- 「今すぐ統合」は `bots::consolidate` (Tauri コマンド `memory_consolidate`) で、Bot のキューに積んで結果を待つ。実行中のターンと、その後の記憶の処理が終わってから走る。プレフィックスはアイドル時と同じく描き直す。
- モデルと effort は Bot のロール `smol` で決まる (未設定のフィールドは `default`、つまり Bot のモデル)。設定 `memory_model` を入れると、モデルだけを上書きし、effort は `smol` のものを使う。解決は `consolidate::model` の1か所にまとめた。
- 入力は Bot と担当する project ごとの pinned と indexed (indexed は新しい 150 件まで)、Bot の search のうち stale のものと失効したもの、pinned と indexed の title と FTS で関連する search のもの (合わせて 30 件まで) である。区分ごとに pinned の使用量と予算を添える。`invalidate_note` があれば添え、条件が満たされたと読めるものは expire か rewrite させる。本文は 2,000 文字で切り、切った記憶は merge と rewrite の対象にできない。
- 操作は merge、rewrite、set_title、demote、promote、expire で、提示した id だけを対象にできる。demote と promote は向きが逆なら拒否し、visibility を省くと1段だけ動かす。expire は search への降格である。merge は同じ区分の記憶だけをまとめられる。
- 物理削除はしない。merge でまとめられた側は search に降格し、title を `merged into #<id>: <元の title>` に変える。本文はそのまま残る。
- 実行した内容は1行の search の記憶 (`source = consolidation`) に id と件数だけで残す。この記憶は次の統合の入力に入れない。統計の `memory_ops` には op `consolidate` で適用した件数を入れる。
- 実行が終わったら、成功したときだけ pending のフラグを下ろす。統合の書き込みでフラグが立ち直っても、最後に下ろす。
- 更新パス (と `invalidate_note` の判定)、圧縮、統合は、Bot ごとの非同期の mutex (`Handle::maint`) で直列にする。圧縮しないターンでは、更新パスは従来どおり裏で走り、次のターンを待たせない。圧縮するターンでは、三つが終わるまで次のターンを待たせる。

#### P3

`invalidate_note` の判定は `invalidate.rs` (`check`) にあり、更新パスの直後に同じ直列化 (`maintain`) の中で走る。

- 対象は、Bot と担当する project の記憶のうち、`invalidate_note` があり、stale でなく、search でないものである。`invalidate_checked_at` (列を追加した) が古い順に 20 件までを1回の呼び出しでまとめて判定する。
- 呼び出しは Bot ごとに設定 `memory_invalidate_interval` (分、既定 60、0 で止める) に1回までとする。前回の時刻は対象の記憶の `invalidate_checked_at` の最大値から取る。呼び出しの前に時刻を書くので、プロバイダが失敗してもターンごとに再試行しない。
- 入力は、各記憶の本文と条件、前回の判定以降に終わったタスクと担当 project の issue (初回は7日分)、直近のターンである。条件が明らかに成り立ったものだけを返させる。
- 判定は `stale` (要確認の印を立てる) と `demote` (search へ降格する) の二つで、提示した id だけに適用する。削除はしない。統計の `memory_ops` には op `invalidate_stale` と `invalidate_demote` で残す。
- 統合の入力には `invalidate_note` をまだ載せていない。判定は更新パスの後だけで行う。
- 記憶ビューの上部に予算のカードを置いた。区分 (全体、pinned、関連する本文、索引、project) ごとに、描画した量、予算、全件を出した場合の量を推定 token で示す (`memory::usage`。描画と同じ処理で数える。関連する本文は空の問い合わせ、つまり新しい順で数える)。project のビューでは worker のプロンプトと担当 Bot の project 予算に対して数える。Bot のビューには「今すぐ統合」のボタンを置いた (`memory_consolidate`)。
- 各記憶には、source、`hit_count` と `last_used_at`、期限、`invalidate_note`、トリガーを表示する。stale のものは枠の色と印で示し、「Reviewed」で印を下ろせる (中身を変えない更新)。
- 編集では、`invalidate_note`、期限 (日時、消去もできる)、トリガー (追加と削除。Tauri コマンド `memory_triggers`、`memory_trigger_add`、`memory_trigger_delete`) を変えられる。

#### 想起 (発言ごとの自動検索)

Bot が `memory_search` を自分で呼ぶことはほとんどなかった (11-25 以降、書き込み 776 回に対して検索 59 回)。プレフィックスに出ない search の記憶は、検索されない限り使われない。
そこでアプリが、ユーザーの発言のたびにその発言で記憶を検索し、当たった記憶の題を発言の後ろに添える。実装は `recall.rs` で、呼び出しは `bots.rs` の `run_turn` にある。

- 添えるのは題だけで、本文は Bot が要るときに `memory_get` で読む。1行は `- #id YYYY-MM-DD 題` (日付は記憶を作った日) で、要確認の記憶には ` [needs review]` が付く。本文を添えると、本文は平均 540 文字あるので、5件で発言ごとに約 2,700 文字が会話に積み上がる。
- 注記の中身は、見出し1行 `Memory titles; memory_get reads one:` と題の行である。アプリが自動で添えたことは `<harness-note kind="recall">` のタグが示すので、見出しには行が何でどう読むかだけを書く。見出しとタグは合わせて 82 文字である (以前の英文の見出しでは約 140 文字)。
- 添えた行は、`<harness-note kind="recall">` の注記 (origin `note`) としてスレッドに保存し、次のターンからはそのまま再生する。作り直すと、その発言より後ろのプロンプトキャッシュが毎ターン崩れるからである。凍結プレフィックスには何も足さない。注記なので、プレフィックスの関連度の問い合わせ (最新のユーザー発言) には使われない。以前の見出しで保存した注記もそのまま再生し、添え済みの判定と画面の表示に使う。
- 検索は `memory::search_scored` (`memory::search` の結果に関連度を付けたもの。並びは同じ) を、Bot 自身と Bot が率いる project のスコープ (`memory_search` と同じ) で呼ぶ。検索の当たりと外れは `memory_ops` に `search_hit` と `search_miss` で残り、添えた件数は op `recall` で残す。添えた記憶の `hit_count` と `last_used_at` は更新しない。題を見せただけで、Bot が使ったとは限らないからである。
- 関連度は FTS5 の bm25 の符号を反転した値である。3文字未満の語 (trigram にならず、本文との照合で当たる語) は、当たった記憶にその語の idf を足す。idf は FTS5 と同じ式 ln((N - n + 0.5) / (n + 0.5)) で、N は記憶の総数、n はその語を含む記憶の数である。平均的な長さの記憶にその語が1回出たときの bm25 と同じ値になる。候補はスコープをまたいで関連度の高い順に並べ、`recall::MIN_SCORE` (8) 未満は添えない。
- 基準値 8 は、実データの複製で Bot 1 と Bot 3 の直近 40 発言の候補を目で見て決めた。8 以上はほとんどが発言の話題そのものの記憶だった (「文字サイズを4ptから32ptまで自由に変えたい」に #263「外観設定に文字サイズ調整とフォントのプルダウンを足すタスク」が 21.7、「bot から bot に通信するツールがほしい」に #220「ボット同士の通信ツール」が 9.1、「chrome for testing がキーチェーンに許可を求めてくる」に #291「撮影用ブラウザはキーチェーンに触らせない」が 32.8、「footer がここなわけなくない」に #329「フッターのクレジットはページ最下部へ」が 28.3)。6 から 8 は、長い発言とよくある語 (タスク、フォーム、判断待ち) を1つ2つ共有するだけの記憶が大半だった (「判断待ちのボタンが反応しない」に #293「取り込みを PR 方式に切り替える手順」が 7.7、#131「キュー #30 のフォーム #7 回答待ち」が 7.2)。6 未満はほぼ関係がない。ただし落ちる側にも話題の記憶はある (「なんかモデル切り替えると落ちるわ」に #308「モデル切り替えでアプリが落ちる件」が 4.9、「タスクの確認は8787でやっていいよ」に #315「emoji-gen #139 の確認は 8787 でやってよい」が 5.0)。短い発言は当たる語が少なく、話題の記憶でも点が伸びない。逆に長い発言では、よくある語の一致が積み重なって 8 を超える記憶が残る (「ファイルを Markdown で書いたら自動でレンダリング…」に #3「タスク #1 完了 (モデル選択の絞り込み)」が 18.8)。
- 語の少ない発言は検索しない。発言の内容語 (`memory::content_words`：漢字、カタカナ、英数字の 2 文字以上の連なり。助詞と語尾のひらがな、1文字の漢字を除く) の文字数の合計が `recall::MIN_CONTENT_CHARS` (4) 未満なら、検索せずに注記なしとする。「作業して」(作業)、「OK」、「続けて」(なし)、「両方に渡せよ」(両方) が当たる。直近 80 発言では 11 発言が当たり、検索させた場合の候補の最高点はほとんどが 4 未満 (「作業して」1.4、「両方に渡せよ」3.0、「こういうのってompにもあるのかな」3.2) で、基準値の 8 に遠い。例外の「やめさせて　必要ないでしょ」は、直前の発言で添えた #291 が「やめさせて」の一致で 15.8 になったが、添え済みなので付かない。2、3文字の語1つでは基準値に届くことがまれで、2文字の語が2つ (「小説」と「構想」) あれば話題を名指せるので、4 にした。
- 上限は、1回に5件、題は 80 文字で切り、行の合計は 400 文字まで (`recall::LIMIT`、`TITLE_CHARS`、`MAX_CHARS`)。新しい記憶が見つからなければ注記を付けない。
- 実データ (DB の複製で、Bot 1 と Bot 3 の直近 40 発言。複製時点の記憶で、同じ会話の添え済みを除いて順に流した) での大きさは次のとおり。絞り込む前は、Bot 1 の注記1件が 180 から 500 文字 (見出しとタグで約 140 文字) で、推定 token (バイト数 / 4) は注記1件あたり平均 135 だった。

  | | 注記の付いた発言 (40 発言中) | 添えた行 | 1発言あたりの平均文字数 |
  |---|---|---|---|
  | Bot 1、絞り込む前 | 38 | 168 | 381 |
  | Bot 1、絞り込んだ後 | 15 | 46 | 96 |
  | Bot 3、絞り込む前 | 14 | 49 | 115 |
  | Bot 3、絞り込んだ後 | 11 | 26 | 61 |

  絞り込む前の値は前回の測定である。同じ手順を今回の複製で流し直すと Bot 1 は 38 発言で 380 文字、Bot 3 は 15 発言で 122 文字だった (Bot 3 は直近の発言が入れ替わった分だけ違う)。
- 対象はユーザーの発言 (アプリでの送信とキュー、Discord、回答フォームの「質問を送る」) だけである。ルーティン、タスクの報告、Bot 間の手紙などの system input には付けない。報告や手紙は長く、語の OR で検索するとほとんどの記憶に当たってしまう。ルーティンは毎回同じ文面なので、毎回同じ記憶を引く。
- 問い合わせは、そのターンでユーザーが書いた文である。スキルを呼んだ発言では、読み込んだスキルの本文と `/skill:<name>` を除く。
- チャットでは、注記は「関連する記憶 N 件」の折りたたみとして、発言の下に出る。

#### タスク

- [x] P1 スキーマ：`memories` の作り直し (`visibility`、`title`、`source`、`last_used_at`、`hit_count`、`invalidate_note`、`stale`)、FTS に `title` と `invalidate_note` を追加、`memory_triggers`、`bots.memory_consolidate_pending`。既存 DB は起動時に移行する (`db.rs` の `memories_v2_prepare` と `memories_v2_copy`)
- [x] P1 CRUD：`memory::add` (`NewMemory`)、`memory::update` (`Patch`)、`touch`、`relevant`、`demote_expired` (旧 `purge_expired`。削除せず降格する)
- [x] P1 ツール：`memory_add`、`memory_update`、`memory_remove` の3つに分けた (旧 `memory_write` は廃止。`memory_get`、`memory_search` と動詞を揃えるため)。追加と更新に visibility、title、expires_in、expires_at、triggers、invalidate_note を追加し、source は自動で付ける。`memory_get` を追加した (メインとサブエージェントの両方)。`memory_search` は返した記憶の `hit_count` と `last_used_at` を更新する
- [x] P1 トリガーの発火 (task、issue、memory、忘却の適用)
- [x] P1 予算に従う描画 (`memory::render_bot`)。profile の上限による失敗をなくし、`prefix.rs` と `memory.rs` で重複していた `LOG_LIMIT` を `memory::RELEVANT_LIMIT` にまとめた
- [x] P1 更新パス：pinned、関連する indexed、stale のものを見せ、add (visibility、title、expires_in)、replace、set (visibility、title)、remove を返させる
- [x] P1 忘却：`title` と `invalidate_note` を検索、プレビュー、書き換えの対象にした。書き換えでは両方を置き換える (省略時は title を新しい本文から作り、note は空にする)
- [x] P1 UI：記憶ビューを可視性のタブに変え、title の表示と編集、可視性の変更をできるようにした
- [x] P2 統合 (`memory_model`、pending の消化、更新パスと圧縮との直列化、`bots::consolidate` と Tauri コマンド `memory_consolidate`)
- [x] P3 `invalidate_note` の判定 (`invalidate.rs`、設定 `memory_invalidate_interval`)、使用状況の UI、記憶ビューの拡充 (予算のメーター、トリガー、期限、stale の解除)、「今すぐ統合」
- [x] 想起：ユーザーの発言ごとに記憶を検索し、題を注記として発言の後ろに添える (`recall.rs`)。注記はスレッドに保存して作り直さない。チャットでは折りたたみで出す
- [x] 想起の絞り込み：関連度 (`memory::search_scored`) が 8 未満の記憶を添えず、内容語が 4 文字未満の発言は検索しない。見出しを1行に縮めた
- [ ] 実際の Bot での確認。既存スレッドの凍結プレフィックスは、次のエポックで記憶の区分の書式が変わるため一度だけキャッシュミスになる

### M11 モデルのロール

メインエージェントがタスクを作るときに、モデル名ではなくロール名 (`default`、`slow`、`smol` など) を指定できるようにする。
ロールがモデルと reasoning effort を決める。
実装は `roles.rs` にある。

- ロールは Bot ごとに持つ。`bots.model_roles` 列に、ロール名から `{model, effort}` への JSON の表を入れる (既存 DB は `ADDED_COLUMNS` で追加する)。表は小さく、編集画面で丸ごと保存し、Bot を消せば一緒に消えるので、別テーブルにせず列にした。組み込みのロールは `default`、`slow` (強く深く考える)、`smol` (安く速い)、`image` (M8 の `image_generate` が使い、ほかのロールと違って未設定でも他のモデルに落とさない) で、ユーザーが任意のロールを足せる。
- `default` ロールのモデルは Bot のモデル (`bots.model`) そのものである。表の `default` にはモデルを保存せず (保存時に `bots.model` へ移す)、effort だけを持つ。二か所に同じ値を設定させないためと、既存の列やトレイのモデル表示をそのまま使えるためである。
- フィールドごとに解決する。ロールのフィールドが未設定なら `default` の値を使うので、モデルは最後に Bot のモデルになる。effort は最後まで未設定なら reasoning を要求しない。表にない独自のロール名はエラーにし、使えるロールの一覧を返す。
- Bot 自身のターンは `default` ロールで動く。モデルは Bot のモデル、effort は `default` の effort である。キャッシュを温める1トークンの呼び出しだけは reasoning を付けない (Anthropic の thinking の予算は max_tokens より小さくないといけないため。`ponytail:` を付けた)。
- `task_create` は任意の引数 `role` を取り、作成した Bot の表で解決する。`model` を明示したらロールのモデルより優先し、effort はロールのものを使う。どちらもなければ `default` として扱う。タスクには解決した結果を保存する (`tasks.role`、`tasks.effort`、`tasks.model`)。ロールの設定を後で変えても、作成済みのタスクは変わらない。
- `task_create` の説明文に、呼び出した Bot のロールの一覧 (名前、モデル、effort) を入れる。ツールの定義はキャッシュされるプレフィックスに入るが、変わるのは Bot を編集したときだけなので許容した。
- プロジェクトの worker とレビュアーは、リードの Bot の `default` ロールを使う。モデルは従来どおり `worker_model`、なければリードの Bot のモデルで、effort はリードの Bot の `default` の effort を付ける。リードの Bot がいないプロジェクトでは effort を付けない。忘却の呼び出しは `forget_model` か Bot のモデルのままで、ロールは使わない。
- 以前のグローバルの設定 `model_roles` は、起動時の移行で各 Bot の表 (まだ表がない Bot) に写し、設定は消す。設定の「model roles」タブも消した。グローバルの `default` のモデルは写さない (各 Bot のモデルが `default` になる)。Bot のモデルと違うときは、それを引き継いでいたロール (`slow`、`smol`、`image` と、モデル未設定の独自ロール) にそのモデルを書き込み、解決結果が変わらないようにした。ただし、ロールを指定しないタスクは Bot のモデルで動くようになる。
- effort は router の `StreamOptions.reasoning` で送る。段階は omp に合わせて `minimal`、`low`、`medium`、`high`、`xhigh`、`max` の6つで、この順に強い。保存する値は小文字の名前なので、以前の `low`、`medium`、`high` (`bots.model_roles` と `tasks.effort`) はそのまま読める。effort が未設定のときは、今までどおり何も送らない。ただし推論を切れないモデル (`compat.thinking.requires_effort` があり、`suppress_when_off` がない) には、`off` と同じく既定の段階 (多くは最低段階) を送る (omp の `normalizeMandatoryReasoningOptions`、task #51)。omp に合わせ、Synthetic の行だけはこの扱いをしない。これとは別に、omp の `off` (thinking を明示的に切る) を `minimal` より弱い段階として持つ。未設定は「何も送らない」、`off` は「切る指示を送る」で、二つは混ぜない。omp の `inherit` と `auto` (毎ターン judge モデルが段階を選ぶ) は入れていない。
- 段階の情報はカタログに入れた (`crates/router/src/thinking.rs`)。`scripts/dump-catalog.ts` が pi-catalog の `thinking` を、各行の `compat.thinking` (方式 `mode`、対応する段階 `efforts`、`default_level`、`effort_map`、`effort_budgets`、`effort_routing`、`supports_display`) に書き出す。Chat Completions と Responses のホストが持つ値の読み替え (`compat.reasoningEffortMap`) は `compat.reasoning_effort_map` に入れる。reasoning に対応するが effort の指定を受け付けないモデル (xAI の Grok 4 など) は、段階を空にして何も送らない。カタログに情報のないカスタムモデルは、`low`、`medium`、`high` の3段階とし、API ごとの従来の方式で送る。
- 丸めは omp の `clampThinkingLevelForModel` と同じである。対応する段階ならそのまま使う。対応しない段階は、`effort_map` が対応する段階へ読み替えていて、その段階が読み替えなしで送られるならそれを使う。それ以外は、すぐ下の対応する段階へ下げる。下に段階がなければ、いちばん低い段階を使う。丸めは router の wire 層で、リクエストを組み立てるたびに行う (`thinking::Plan`)。
- 段階ごとに別のモデル ID へ振り分けるモデル (Antigravity の `gemini-3-pro-high` など) は、effort を付けたときだけ `effort_routing` の ID を送る。`off` のときは `effort_routing` の `off` の ID を送る。
- `off` は omp の `off` (pi-ai に `disableReasoning: true` を渡す) と同じ本文を送る。丸めでは `off` をそのまま通す。ただし推論を切れないモデル (pi-catalog の `requiresEffort`、カタログの `compat.thinking.requires_effort`) では、omp の `normalizeMandatoryReasoningOptions` と同じく既定の段階 (モデルの既定の ID に振り分けられる段階、なければいちばん低い段階) で送る。切る指示を明示しないと上流が既定の thinking を使うモデル (`suppress_when_off`、Gemma 4 や Antigravity の Gemini 3) は、推論を切れないモデルでも `off` を送れる。`Catalog::efforts` は、推論を切れないモデルと effort の段階を持たないモデルでは `off` を返さないので、UI の選択肢にも出ない。
- `off` のためにカタログへ足した値は次のとおりである。`compat.thinking` の `requires_effort`、`suppress_when_off`、`effort_routing` の `off`。Chat Completions と Responses の `compat.reasoning_disable_mode` (pi-catalog の `reasoningDisableMode`。`supportsReasoningParams` が偽のホストと `omit` は書かない)。Anthropic と Bedrock の `compat.disabled_thinking`、`compat.between_tools`、`compat.between_tools_effort`。
- provider ごとの送り方は次のとおりである。表の値は丸めた後の段階に対するもので、テスト (`wire/thinking_tests.rs`) は omp 18.22 が同じ行に送る本文 (pi-ai の `onPayload` で取得) と照合した。

| wire | effort の送り方 |
|---|---|
| Anthropic (`anthropic-adaptive`) | `thinking: {type: adaptive}` と `output_config.effort` (`effort_map` で読み替え、`minimal` は `low`、`adaptive` に読み替えるモデルは effort を付けない)。`supports_display` のモデル (Opus 4.7 以降) は `display: summarized` を付ける。max_tokens には下の予算を上乗せする。Vertex の Claude は rawPredict が effort の beta を本文でしか受け取れないので、どの段階でも `output_config.effort` を付けない (omp #5614)。Kimi Code の K3 もこの形で送る (下の注) |
| Anthropic (`budget`、`anthropic-budget-effort`) | `thinking: {type: enabled, budget_tokens, display: summarized}`。予算は minimal から max の順に 1,024、4,096、8,192、16,384、32,768、32,768 で、max_tokens に上乗せする。max_tokens はモデルの上限まで上げて、予算の後に 4,000 トークン残す。残らなければ予算を削り、1,024 を下回れば thinking を切る (下の `off` と同じ本文)。`anthropic-budget-effort` (Opus 4.5) は `output_config.effort` も付ける |
| OpenAI Responses、Azure、Codex | `reasoning.effort` (ホストの読み替え、次にモデルの `effort_map`、なければ段階の名前)。GPT 5.6 Pro (`compat.reasoning_mode`) は元のモデルの ID に `reasoning.mode: pro` を付けて送る。`mode` は effort が未設定のときと `off` のときも付ける |
| Chat Completions | 同じ値を `reasoning_effort` で送る。OpenRouter と `openrouter` 方言は `reasoning.effort`、zai 方言は `thinking: {type: enabled}` と `reasoning_effort`、kimi 方言は `thinking: {type: enabled, effort}`、qwen 方言は `enable_thinking`、qwen-chat-template 方言は `chat_template_kwargs.enable_thinking`。Qwen 3.8 のテンプレート (`compat.qwen_template_effort`) は段階も `reasoning_effort` で送る (qwen 方言は最上位と `chat_template_kwargs` の両方、qwen-chat-template 方言は `chat_template_kwargs` だけ)。thinking を入れるときに方言や本文が変わるホスト (`compat.when_thinking`。Alibaba の Qwen 3.8、DeepSeek、Modular) は、その方言で送り、追加の欄を最後に本文へ足す |
| Gemini、Vertex | `thinkingLevel` のモデルは `MINIMAL`、`LOW`、`MEDIUM`、`HIGH`、`xhigh` (`max` は `HIGH`)。予算のモデルはカタログの `effort_budgets`、なければ -1 (動的)。maxOutputTokens に thinking の分を上乗せする |
| Gemini CLI、Antigravity | Gemini と同じ。予算のモデルはカタログの予算、なければ 1,024、4,096、8,192、16,384、24,575、32,768 |
| Bedrock | `genai` の `ReasoningEffort`。予算のモデルは `Budget` (1,024、2,048、8,192、16,384、16,384、32,768)、adaptive と effort のモデルは段階の名前 |
| Ollama | `think` を `low`、`medium`、`high`、`max` で送る (`minimal` は `low`、`xhigh` は `high`)。未設定なら従来どおり `think: false` |

- `off` のときの送り方は次のとおりである。テスト (`wire/thinking_tests.rs` の `*_off`) は omp 18.22 に `disableReasoning: true` を渡したときの本文と照合した。カタログの全行 (Bedrock と Gemini CLI を除く約3,600行) でも照合し、違いは表の下に挙げた行だけだった。

| wire | `off` の送り方 |
|---|---|
| Anthropic | `compat.disabled_thinking` があればそれに従う (`disabled`、`adaptive`、`omit`、`between-tools`。同梱の行では Haiku 5.5 の `disabled` だけ)。`disabled` を受け付けないモデル (Sonnet 5.5、`compat.between_tools`) は `thinking: {type: between_tools}`。adaptive しかないモデル (Opus 4.6 以降、Sonnet 4.6 以降、Fable と Mythos 5) は adaptive thinking を切れないので、`thinking` を付けずに `output_config.effort: low` を送る (Vertex は effort の欄を送れないので何も送らない)。それ以外は `thinking: {type: disabled}`。max_tokens に予算を上乗せしない。temperature は `thinking` がないか `disabled` のときだけ送る |
| Chat Completions、OpenRouter | `compat.reasoning_disable_mode` による。`lowest-effort` はいちばん低い段階を `reasoning_effort` で送る (`no_reasoning_effort` のホストは何も送らない)。`none-effort` は `reasoning_effort: none`、`zai-thinking-disabled` は `thinking: {type: disabled}`、`qwen-enable-thinking-false` は `enable_thinking: false`、`qwen-template-false` は `chat_template_kwargs.enable_thinking: false`、`chat-template-thinking-false` は `chat_template_kwargs.thinking: false`、`openrouter-enabled-false` と `cline-enabled-false` は `reasoning: {enabled: false}`、`venice-disable-thinking` は `venice_parameters.disable_thinking: true`。値がなければ何も送らない |
| OpenAI Responses、Azure、Codex | `openrouter-enabled-false` は `reasoning: {enabled: false}`。`lowest-effort` と `none-effort` は `reasoning: {effort}` (いちばん低い段階か `none`) で、`summary` は付けない (Codex は omp と同じく `summary: auto` を付ける)。それ以外は `reasoning` を送らない。`include` はそのまま |
| Gemini、Vertex | 予算のモデルは `thinkingConfig: {includeThoughts: false, thinkingBudget: 0}`。`thinkingLevel` のモデルは `suppress_when_off` のときだけ `{includeThoughts: false, thinkingLevel: MINIMAL}`、それ以外は `thinkingConfig` を送らない (同梱の行では、該当するモデルはすべて推論を切れないので、いちばん低い段階で送る)。maxOutputTokens に上乗せしない |
| Gemini CLI、Antigravity | `effort_routing` の `off` の ID を送る。`suppress_when_off` のモデルだけ、予算のモデルは `thinkingBudget: 0`、`thinkingLevel` のモデルは `MINIMAL` を `includeThoughts: false` で送る。それ以外は `thinkingConfig` を送らない |
| Bedrock | 何も送らない (omp と同じ)。Haiku 5.5 だけは omp が `additionalModelRequestFields` で `thinking: {type: disabled}` と `output_config.effort: low` を送るが、`genai` がその欄を書けないので送れない (`ponytail:`) |
| Ollama | `think: false` |

- `off` で omp と本文が違う行：GitLab Duo (omp は専用の経路を持つ)、Bedrock の Haiku 5.5 (上の表)。
- temperature：pi-catalog がサンプリングの指定を受け付けないとするモデル (`supportsSamplingParams: false`。Opus 4.7 以降、Fable と Mythos 5、GPT-5 系など) には、どの wire でも送らない (`compat.no_sampling`)。omp の `withSupportedSamplingParams` と同じである。Anthropic では、これに加えて `thinking` がないか `disabled` のときだけ送る。
- Kimi Code：omp は Kimi Code のモデルを Anthropic 互換の窓口 (`https://api.kimi.com/coding/v1/messages`) へ送る (`kimiApiFormat` が `anthropic`)。`scripts/dump-catalog.ts` は omp の変換と同じく、これらの行を `anthropic-messages` の行として書き出す。kimi 方言の K3 は `anthropic-adaptive` になる。鍵は omp と同じく `Authorization: Bearer` で送る。
- 段階を送るときの照合 (task #43)：カタログの全行について、effort なし、`off`、対応する各段階で、omp 18.22 の本文と router の本文を比べた (temperature 0.5 を指定。OpenRouter、Gemini CLI、omp が本文を作れない行は除く。Bedrock は temperature だけ)。effort を指定した 17,258 件のうち、違いは 1,704 件から 403 件に減った。残りは今回の対象外で、Fable 5.1 と 5.2、Opus 5.5 の `thinking.block_binding`、cline-pass と Fireworks の送るモデル ID、GitHub Copilot の Gemini と Grok (omp は `reasoning_effort` を送らない)、Moonshot の `thinking.keep`、xAI の `reasoning.summary`、一部ホストの `include` である。
- effort なしの照合 (task #51)：推論を切れないモデル 713 行 (Synthetic の3行を除くと 710 行) の effort なしと `off` の 1,026 件で、違いは 503 件から 28 件に減った。effort なしを含む全体では 1,846 件から 1,371 件、effort を指定した行は 403 件のままである。残りは上と同じ対象外の違い (cline-pass と Fireworks のモデル ID、GitHub Copilot の Gemini、abliteration の `include`) である。
- 残り6種の照合 (task #52)：effort を指定した行の違いは 403 件から 0 件、effort なしを含む全体では 1,371 件から 891 件に減った。残りはすべて effort なしの行で、omp が未指定を「切る」として送る行 (Claude の `disabled`、Qwen の `enable_thinking: false` など) と、router が付ける `reasoning.summary` や Ollama の `think: false` である。直したものは次の6つで、どれもカタログの値 (`scripts/dump-catalog.ts`) で判定する。
  - 送るモデル ID (`compat.wire_model_id_mode`)：ClinePass は `cline-pass/` を付け、Fireworks と Fire Pass は `accounts/fireworks/models/` または `accounts/fireworks/routers/` を付けて数字の間の `.` を `p` にする (omp の `applyWireModelIdTransform`)。Chat Completions と Responses だけ。
  - xAI の Responses は `reasoning.summary` を送らない (`compat.no_reasoning_summary`)。段階のないモデルは `reasoning` ごと送らない。
  - 暗号化した推論を返さないホスト (Abliteration、Sakana、OpenCode Zen の Muse Spark) には `include` を付けない (`compat.no_encrypted_reasoning`)。
  - Claude 5 の prefix binding (`compat.prefix_binding`。Opus、Sonnet、Haiku 5.5 と Fable 5.1、5.2。Vertex は Fable だけ)：adaptive と予算の `thinking` に `block_binding: {prefix_mismatch_behavior: drop_block}` を付け、`anthropic-beta` に `thinking-binding-controls-2026-08-01` を足す (Vertex は本文の `anthropic_beta`)。`off` でも adaptive の thinking が動くので、`thinking` のない `off` は `{type: adaptive}` に binding だけを付けて送る。`between_tools` と `disabled` には付けない。omp の、prefix の不一致の 400 を binding なしで再試行する処理と `input_transformations` の記録は入れていない (`ponytail:`)。Bedrock は `genai` が `additionalModelRequestFields` を書くので送れない (`ponytail:`)。
  - GitHub Copilot の Chat Completions のモデルには、推論の欄をどの段階でも `off` でも送らない (`compat.no_reasoning_params`)。
  - Moonshot の Kimi K2.6 は `thinking` に `keep: "all"` を付ける (`compat.thinking_keep`)。Z.AI 方式の `thinking` は、切り方が `zai-thinking-disabled` のホストにだけ送る (omp と同じ)。Moonshot の K2.7 Code は `reasoning_effort` だけになる。

- UI：Bot の編集画面のロールの表で、effort の選択肢をそのロールのモデルが対応する段階だけにする (`catalog_get` が返す `efforts`)。`off` は推論を切れるモデルでだけ先頭に出す。保存済みの値がモデルの対応しない段階なら、その値も「丸めて送る」と添えて残す (`off` なら「いちばん低い段階で送る」と添える)。
- 裏で走る LLM 呼び出しのうち、更新パス、`invalidate_note` の判定、統合は、その Bot の `smol` のモデルと effort を使う。どれも独自のプロンプトで、Bot のキャッシュを共有しないためである。統合では `memory_model` を設定するとモデルだけを上書きする。effort を付けるときは、答えの上限に Anthropic の予算 (上の表) を足した max_tokens にする (`roles::background_opts`)。Anthropic と Gemini は router も予算を上乗せするので二重になるが、上限が大きくなるだけで害はない。OpenAI 系は reasoning のトークンが上限に含まれるので、ここで足す分が要る。圧縮は温まったプレフィックスのキャッシュを再利用するので、ターンのモデルのままにした。
- 忘却：`tasks.role` と `bots.model_roles` のロール名はユーザーが付けた設定の名前、effort は列挙値で、会話の本文を含まないので忘却の対象にしない。
- `judge` ロール (task #170) は判定に使う。未設定なら `smol`、次に `default`、最後に Bot のモデルを引き継ぐ。ここには普通のチャットモデルも、判定専用モデル (TypeSafe の Jev。カタログの `kind: "judge"`) も入れられる (task #174)。判定専用モデルは文章を作らず、状態と型つきの問い (Choice、Score、Noul) を1回のリクエストで受け、問いごとに型つきの答えと確率を返す。
- 判定の入口は `crates/core/src/judge.rs` の `ask` 1つにまとめた。呼ぶ側は状態 (文字列か JSON) と名前つきの問いを渡し、`router::judge::Answer` を受け取る。判定専用モデルなら `Llm::judge` でそのまま送り (`crates/router/src/wire/systemone.rs`、`POST /v1/systemone`、32問ごとに分けて送る)、答えに確率 (Choice と Score は選択肢ごと、Noul は「はい」の確率) と confidence が付く。チャットモデルなら問いを system に、状態を XML のタグで囲んで user に入れ (omp の text bridge `pi-ai/src/judgment/text.ts` の形)、JSON 1つで答えさせて読む。確率と confidence は `None` で、無いことが型で分かる。omp は1つの答えに確率1を立てるが、ここでは無いものを作らない。読めない返事 (壊れた JSON、選択肢にない答え、範囲外の段階) は聞き直さずにエラーにし、どう扱うかは呼ぶ側が決める (行動点検は「点検しない」)。Box (画像の位置) と画像の状態はまだ扱わない。
- 行動点検 (`bots.rs` の `action_check`) は、この入口に `reconsider` という Noul の問い1つで乗る。問いの文、渡す会話の範囲、30秒の打ち切り、考え直させるのは一手だけ、失敗したら点検しないことは #170 のまま。判定専用モデルは確率が 0.7 以上のときだけ考え直させる (「迷ったら指摘しない」。TypeSafe が Noul に勧める閾値)。
- 判定専用モデルは `judge` の行のピッカーにだけ出る (`catalog_search` と `catalog_providers` の `kind: "judge"` はチャットモデルと判定専用モデル、未指定はチャットモデルだけ)。effort を受けないので、その行の effort の欄は出さない (`roleTakesEffort`)。チャットに判定専用モデルを渡すと、router は送らずに分かるエラーを返す。キーは既存の API キーと同じく設定のプロバイダで `typesafe` に入れる (環境変数なら `TYPESAFE_API_KEY`)。Jev の行は omp の pi-catalog にあるが `dump-catalog.ts` が `kind` 付きの行を捨てるので、`wire/systemone.rs` の `models()` に `jev-latest`、`jev-1.14.0`、`jev-1.13.0` を持たせた。

#### タスク

- [x] `roles.rs` (解決、`task_create` の説明文)
- [x] `tasks.role` と `tasks.effort` の列 (既存 DB は `ADDED_COLUMNS` で追加する)、effort をエージェントループの `StreamOptions` に渡す
- [x] `task_create` の `role` 引数と、結果の文への role、model、effort の表示
- [x] UI：タスクの画面と右側の一覧に role、model、effort を出す
- [x] 更新パス、`invalidate_note` の判定、統合の既定を `smol` にした
- [x] ロールを Bot ごとにする (`bots.model_roles`、起動時にグローバルの設定から移行)。UI は Bot の編集画面のロールの表 (既存のモデルピッカーと effort の選択、独自ロールの追加と削除。`default` の行のモデルが Bot のモデル)
- [x] Bot 自身のターンと、リードの Bot がいるプロジェクトの worker に `default` の effort を付ける
- [x] 裏で走る呼び出し (更新パス、`invalidate_note` の判定、統合) に `smol` の effort を渡す
- [x] M8 で `image` ロールを画像生成 (`image_generate`) のモデルに使う。アバター生成の UI はまだない
- [x] effort の段階を omp に合わせて6つに広げ、モデルごとの段階と丸めをカタログから行う (`thinking.rs`)。UI はモデルが対応する段階だけを出す
- [x] omp の `off` (thinking を明示的に切る) を足す。推論を切れないモデルでは既定の段階で送り、選択肢にも出さない
- [ ] 実際のプロバイダでの確認 (特に Anthropic の adaptive thinking、`xhigh` と `max`、`display`、Codex の reasoning effort、Antigravity の段階ごとのモデル ID、`off` の各 provider の本文)
- [ ] omp の `auto` (毎ターン judge モデルが段階を選ぶ)
- [x] `judge` ロールに判定専用モデル (Jev) とチャットモデルのどちらでも入れられるようにする。判定の入口 `judge.rs`、Jev の送信 `wire/systemone.rs`、行動点検の乗せ替え、ピッカーの絞り込み (task #174)
- [ ] 実際の Jev への送信 (TypeSafe のキーがなく試していない)

### M12 報告 (報告カード) と回答フォーム

ユーザーに答えてもらうこと、対応してもらうこと (選択、確認、マージ、見本への意見など) は、二つの道具のどちらかで出す。
既定は報告である。報告は、ユーザー向けの説明と判断事項の組で、ユーザーの判断待ちに入る。説明は報告カードとして Bot の会話に出て、判断事項は回答フォームとして右のカラムのフォームパネルで答えを待つ。
例外は Bot の `ask_user` である。問いだけの即席のフォームをすぐにフォームパネルに開く。今すぐ答えが要るとき (答えがないと先に進めないときなど) だけに使う。タスクは `ask_user` を持たず、報告だけを使う。
最初の版では Bot とタスクが `report_to_user` で話題ごとのレポートを書き、ユーザーが reports タブで答えた。窓口が二つに分かれたので、窓口をメインエージェントの会話だけにした。
二つ目の版では判断待ちの件をキューに溜め、メインエージェントが 1 件ずつ取り出し、チャットで説明してから `ask_user` のフォームで尋ね、回答を `task_message` でタスクに伝えていた。1 件ごとに Bot のターンが 2 回要り、言い換えで内容がずれ、費用もかかった。今の版 (タスク #112) では、書いた本人が説明とフォームを書き、ハーネスがそのまま出して、回答もハーネスが届ける。
実装は `reports.rs` (報告)、`forms.rs` (回答フォーム)、`tools/reports.rs` (ツール)、`thread.rs` (ハーネスノート)、`tasks.rs` の報告ステップにある。

流れは次のとおりである。

1. タスクのターンが終わると、報告ステップが構造化した報告 (`task_report`) を書かせる。作業中に判断が要れば、タスクは `report` を呼ぶ。Bot は自分の用件を `report` で出し、急ぎの問いだけを `ask_user` で出す。
2. 判断事項のないタスクの報告は、これまでどおりメインエージェントへ system input として届き、ターンが始まる。
3. 判断事項のある報告は、表 `task_reports` の 1 件になり、同時にその回答フォーム (`user_forms`) と報告カードができる。カードは Bot のメインスレッドにハーネスノートとして入る。Bot のターンは始まらない。ユーザーは会話のカード、フォームパネル、通知で気づく。
4. カードには、誰からの報告かと説明と「回答フォームを開く」ボタンが出る。ボタンを押すと右のカラムがフォームパネルに切り替わり、そのフォームまでスクロールする。フォームパネルの報告のフォームには「会話で説明を読む」があり、会話のカードまで戻れる。
5. ユーザーがフォームで答えると、タスクの報告なら回答がそのままタスクにメッセージとして届き (終わったタスクは再開する)、件は解決済みになる。Bot のスレッドには、回答をタスクに渡したことを書いたハーネスノートが入るだけで、ターンは始まらない。Bot 自身の報告と `ask_user` のフォームなら、回答が system input として Bot に届き、ターンが始まる。
6. ユーザーがフォームについて聞きたいときは、設問のチェックボックスで選んで「質問を送る」を押す。これはユーザー自身のメッセージとして Bot に届き、Bot がチャットで補う。フォームは開いたままである。

- ハーネスノート：Bot のスレッドに入る user ロールの項目で、本文は `<harness-note kind="report" entry="N" form="M">` で始まる (`thread::append_note`、origin `note`)。種類は report (カード)、answer (回答を渡した)、dismissed (ユーザーが破棄した) である。Bot にとっては文脈で、返事は要らない。`load_live` はノートをツールの呼び出しと結果の間から外し、次のメッセージの前に置く。スレッドの末尾がノートだけなら `bots::needs_model` はモデルを呼ばない。本文の先頭で見分けるので、圧縮で origin が消えてもノートのままである。カードのノートには、説明と、Discord と同じ番号と記号の設問が入る
- 1 件ごとの主題：タスクの開いている件は一つまでにする。`task_report` は判断事項を置き換え (未回答の判断事項も書き直すため)、途中の `report` は判断事項を足す (同じ id は置き換える)。Bot の `report` は `id` で開いている報告を指すと、そこに足す。指せるのは自分の報告と、自分のタスクの報告である。足すときも表示中のカードは書き換えず、古い件を「superseded by #N」で解決済みにして、まとめた新しいカードを出す
- Bot がタスクの報告に足したとき：件はタスクのもののままで、足した判断事項には `by_bot` の印が付く。回答はすべてタスクに届き、タスクへのメッセージには Bot が足した設問の id が書かれる。さらに、Bot が足した設問があれば、回答の全体が system input として Bot にも届き、Bot が足した id を名指しして、それに応じて動くよう伝える (タスクにはもう届いているので渡し直さない)。タスクの次の `task_report` は自分の判断事項を置き換えるが、Bot が足した判断事項は、同じ id で書き直さない限り残す
- 保存：`task_reports` (Bot、タスク (Bot 自身の報告は NULL)、種類 report|ask、状態 queued|resolved|dismissed、`body`、`raw`、`note`、`card_event`)。`body` は JSON で、`explanation` (ユーザー向けの説明)、`outcome`、`commits`、`files`、`checks`、`risks`、`decisions` (id、問い、選択肢、推奨、理由、複数選択、`by_bot`) を持つ。`note` は回答の要約か閉じた理由である。状態 taken と列 `taken_at` は前の版の名残で、使わない。`user_forms` は `entry_id` があれば報告のフォーム、なければ `ask_user` の即席のフォームである。`body`、`raw`、`note` と、フォームの `title`、`questions`、`answers` は忘却の対象である
- 書き方の決まり：タスクのプロンプトに USER.md を入れ、説明、問い、選択肢、理由はユーザーの言語で USER.md の書き方に従って書かせる。USER.md が英語以外の言語を指すとき (いまは日本語) は、プロンプトや作業が英語でも、説明と判断事項を英語で書くことを禁じる。タスクのプロンプト、報告ステップ、`task_report` と `report` の説明、Bot のプロンプト、Bot の `report` と `ask_user` の説明のすべてに、MUST と NEVER で書いている。答えが要ることは必ず判断事項にし、説明や最終メッセージで尋ねたり意見を求めたりしない。判断事項がなければユーザーには何も尋ねない。USER.md と普通の判断で決まることは尋ねずに決め、理由を書く。チャットの文章で尋ねるのは、ユーザーが始めた自由な議論のときだけである
- 報告ステップ：作業のターンが正常に終わると、同じスレッドに「報告を出せ」という system input を足して、もう一度ループを回す。omp の yield の催促と同じ形である。`task_report` が呼ばれなければ 1 回だけ催促し、それでも呼ばれなければ最終メッセージをそのままメインエージェントに渡す。`tool_choice` での強制はしていない
- Bot のツール：`report` は `new` (報告を出す、`id` で開いている報告に足す)、`list` (開いている報告と、未回答のすべてのフォームの、Discord と同じ記号の設問)、`show`、`history`、`answer` (Discord での返事を報告の回答として記録する)、`resolve` (ユーザーがチャットで決めた件を閉じる)、`dismiss` を扱う。`ask_user` は `show` (即席のフォームを開く)、`list`、`answer` (Discord での返事を即席のフォームの回答として記録する)、`withdraw` (要らなくなった即席のフォームを閉じる) を扱う。`queue` とタスクの `ask` はなくした
- 回答フォーム：問いごとに選択肢、推奨、理由、複数選択の可否を持ち、どの問いにも自由記述の欄が付く。すべての問いに答えたときだけ送れる。入力欄の Enter (IME の変換確定を含む) では送らず、送信ボタンか Cmd+Enter で送る。先に閉じたほうが勝ち、閉じたフォームへの回答は拒む。「破棄」は、報告のフォームなら件を回答なしで閉じ、即席のフォームならそのフォームを閉じる。どちらも誰にも知らせない
- 通知：新しい件と新しい即席のフォームは `needs_input` の経路 (OS、Discord) で知らせる。Dock バッジには開いているフォームの数を加える (開いている報告はどれも一つずつフォームを持つ)
- UI：カードは会話の中の、ノートが入った位置に出る。開いているカードは説明と「回答フォームを開く」、閉じたカードは見出しの行だけに畳み、回答済み、新しい報告に置き換え、破棄済みのどれかを示す。右のサイドバー (`TaskTray`) は「タスク」「判断待ち」「回答フォーム」の 3 つのパネルで、回答フォームには開いているフォームが古い順に積まれる。新しいフォームが開くと、このパネルに切り替わる。ユーザー自身がこのパネルで最後の開いているフォームを送信するか閉じる (破棄、後で) と「判断待ち」に戻り、ほかに開いているフォームがあれば回答フォームのままである。Discord での回答などパネルの外で閉じたときは切り替えない。「判断待ち」の行を押すと、会話はその報告のカードを出し、トレイは (判断事項があれば) 回答フォームに切り替わってそのフォームまでスクロールする。判断事項のない報告ではカードを出すだけである
- Discord：カードは説明と番号つきの設問の文章として送り、即席のフォームは見出しと番号つきの設問として送る。ユーザーが言葉で返事をすると、Bot が `report` の `answer` か `ask_user` の `answer` で記録し、タスクの報告ならハーネスがそのままタスクに渡す
- 報告の画像：報告の Markdown が手元の画像 (`![説明](/絶対パス.png)`、`<…>` で囲んだパス、`file://` の URL。拡張子は png、jpg、jpeg、webp、gif) を指すとき、報告を出したその場で、画像を出し手のスレッドの `tool-outputs/<thread_id>/report-<時刻>-<n>.<拡張子>` に写し、リンクを写した先の `file://` の URL (パーセントエンコード) に書き換えてから保存する (`report_images.rs`)。対象は `task_report`、作業中のタスクの `report`、Bot の `report` で、書き換えるのは説明、`outcome`、`checks`、`risks`、判断事項の問い、選択肢、推奨、理由の中のリンクだけである。トランスクリプトは `tool-outputs` と `bots` の下の画像しか読まず、タスクは撮った画像を消したり撮り直しで上書きしたりするので、元の場所を指したままだとあとで表示できない。無い画像、読めない画像、中身が画像でない画像を指す報告は受け付けず、どのパスかを書いたツールのエラーで撮り直すか本文から外すよう伝える (画像の拡張子でないリンクとコードの中は見ない)。すでにデータの場所の下にある画像は写さない。64 MiB を超える画像はそのままにする。`file://` の URL にするのは、Markdown の描画がスペースを含む裸のパス (`Application Support`) を `%20` に変え、UI が `file://` の形しか戻さないためである。写しはスレッドの `tool-outputs` と一緒に消え、忘却で報告を消すと、報告が指す `tool-outputs` のファイルも一緒に消える。Discord のカードは文章だけで送るので、画像は添付しない
- 移行：起動時に `reports`、`report_sections`、`report_items` を `task_reports` に移して消す (最初の版から)。taken の件は queued に戻し、カードのない開いている件にはカードを作る。`ask_user` が残した未回答のフォームは、即席のフォームとしてそのまま残す

#### タスク

- [x] `reports.rs`、`task_report` と報告ステップ、途中の `report`
- [x] プロンプトとツールの説明、忘却の対象、移行、Tauri コマンド
- [x] 報告カード (ハーネスノート、会話のカード、回答のタスクへの直送)
- [x] Bot の `report` (`queue` の置き換え)、タスクのプロンプトへの USER.md
- [x] フォームを右のカラムのフォームパネルに戻す。Bot の `ask_user` (急ぎの即席のフォーム) を戻す。Bot がタスクの報告に足せるようにする。説明と判断事項の言語の決まり
- [x] 報告が指す手元の画像を、報告を出す時点でデータの場所の `tool-outputs` に写してリンクを書き換える。無い画像を指す報告は断る (`report_images.rs`)
- [ ] 実際のプロバイダでの確認 (タスクが説明と判断事項をユーザーの言語で書くか、Bot がチャットで尋ねずに `report` を使い、`ask_user` を急ぎのときだけに使うか)

### M13 SOUL.md と USER.md

OpenClaw 系の慣習に合わせ、Bot の人格とユーザー像を記憶とは別のファイルに置く (omp に同じものはない)。
実装は `persona.rs` にある。

- SOUL.md：Bot ごとに `bots/<id>/SOUL.md` に置く。人格、口調、振る舞いの方針を書き、システムプロンプトの役割の直後に区分 `soul` としてそのまま入れる。Bot の作業ディレクトリにあるので、Bot 自身もファイルツールで書き換えられる
- USER.md：アプリデータ直下に置き、全 Bot で共通にする。ユーザーの名前、好み、作業スタイルを書き、区分 `user` として SOUL.md の次に入れる。サブエージェントのプロンプトにも入れる (報告カードはユーザー向けに書くため。タスク #112 で以前の判断を改めた)。ファイルツールの作業ディレクトリの外にあるが、このファイルだけは書き込みを許す (`tools/mod.rs` の `resolve_in`)
- 凍結：どちらもエポックのプレフィックスを描くときに読むので、記憶と同じく、反映は次のエポックからになる。統計の区分の順 (`SECTION_ORDER`) に `soul` と `user` を加え、キャッシュが壊れた区分として名前が出るようにした
- 役割の分担：記憶は出来事と作業の知識、USER.md はユーザー像とする。システムプロンプト、更新パス、統合パス、`memory_add` の説明でそう指示する
- 更新パス：毎ターンの更新パス (smol) に USER.md と文字数を見せ、ユーザー像に関する新しい事実は `user_add` (末尾への追記) か `user_rewrite` (全体の書き換え) で USER.md に書かせる。記憶には書かせない
- 上限：設定 `user_md_max_chars` (既定 3,000 文字)。更新パスや統合の書き込みで上限を超えるときは、smol で一度だけ整理させてから書く。整理しても超えるか失敗したら、その書き込みを捨てる。ユーザーが UI で書いた分は上限を問わずそのまま保存し、次の統合で整理する
- 統合パス：USER.md を先頭に見せ、USER.md と重なる記憶の expire か rewrite、記憶にあるユーザー像の USER.md への取り込み (`user_rewrite`) をさせる。書き換えなかったときも、上限を超えていれば整理する。報告に `user_md` を加え、ログの記憶に1行残す
- 同時書き込み：USER.md の読み書きはプロセス内の非同期 mutex で直列にする (Bot ごとの更新パスは並行して走る)。書き込みは一時ファイルからの rename で行う
- 保存：本文はファイルだけに置き、DB と統計には入れない。統計の `memory_ops` には op `user_md` で件数だけを残す
- UI：SOUL.md は Bot の edit タブ、USER.md は Settings の user タブで編集する (`soul_get`、`soul_set`、`user_md_get`、`user_md_set`)。上限も user タブで変える
- 移行：起動時の移行処理は作らない。各 Bot の pinned の記憶からユーザー像に当たるものを読み取り専用で調べ、USER.md の初版を手で書いた。元の記憶の削除や降格は各 Bot に任せる

#### タスク

- [x] `persona.rs` (読み書き、描画、`apply_user_ops`、`tidy_if_over`)、プレフィックスへの挿入
- [x] 更新パスの `user_add` と `user_rewrite`、統合パスの `user_rewrite` と整理
- [x] Tauri コマンドと UI (edit タブ、Settings の user タブ)
- [x] USER.md の初版
- [x] 忘却の対象にするか：対象外のままにする (ユーザーの判断)。消したい内容は手で編集する。凍結したプレフィックスには次のエポックまで本文が残る
- [ ] 実際の Bot での確認 (更新パスが記憶と USER.md を書き分けるか)

### M14 ファイル編集ツール (omp の hashline 方式)

Bot のファイル編集を、omp 18.22.0 の hashline 方式に置き換えた。
移植元は omp の Rust クレート `crates/edit` (hashline モード) と、TypeScript の `tools/read.ts`、`tools/write.ts`、`edit/` で、実装は `tools/hashline/` と `tools/fs.rs` にある。

- 読む：`read` はファイルを `[PATH#TAG]` の見出しと `行番号:本文` の行で返す。TAG は、各行の末尾の空白を除いた本文の xxh32 の下位 16 ビットを 4 桁の 16 進で表したもので、omp と同じ値になる。行の範囲は omp と同じくパスの末尾に書く (`a.rs:50-80`、`:50+20`、`:-30`、`:5-9,40-44`、`:raw`)。単独の範囲は前 1 行と後ろ 3 行を添える。`offset` と `limit` はスキーマから外したが、渡されれば範囲として扱う
- ページ：1 ページは行の本文で約 10KB、2,000 行までにした。ツール出力の退避 (12KB 超) にかからない大きさなので、モデルが受け取った行と、見せたと記録する行が必ず一致する。続きは末尾の通知がセレクタで示す。512 文字を超える行は `…` で切り、見せた行に数えない
- 書き換える：`edit` の引数は `input` 一つで、パッチ言語で書く。ファイルごとに `[PATH#TAG]` を置き、`PUT N.=M:` (範囲の置換)、`PUT <N:` と `PUT >N:` (前後への挿入、`<1` は先頭、`>$` は末尾)、`CUT N.=M` (削除と退避)、`PUT … @name` (退避した行の貼り付け)、`REM` (ファイルの削除)、`MV DEST` (改名) を並べる。本文の行は `+` で始める。行番号はすべて編集前のもので、同じ呼び出しの中のハンクは互いにずれない。複数のファイルを一度に書け、どれか一つでも通らなければ何も書かない
- 古いタグ：タグが現在のファイルと合わないときは拒否し、現在のタグと、狙った行の現在の内容 (前後 2 行つき) を返す。タグがこの会話の古いスナップショットのもので、狙った行が変わっておらず、すべて同じ行数だけずれているときは、現在の行へ付け替えて適用し、警告で知らせる。先頭と末尾への挿入だけのパッチは、タグが古くても適用する
- 未読の行：スナップショットごとに、モデルに全文を見せた行を覚える。見せていない行を狙う編集は拒否し、その行の実際の内容を返す (40 行まで)。返した行は見せたものとして記録するので、同じパッチをそのまま送り直せば通る。編集の後は、ずれなかった既読の行と、返信に載せた変更箇所の周辺が既読になる。ずれた行でも、置換の本文が対象行を言い直していれば通す
- 返信：`edit` は新しい `[PATH#TAG]` と、変更箇所を新しい行番号で返す (前後 2 行、離れた箇所は `…` で区切る)。次の編集はこの見出しと行番号でそのまま書ける。`write` も新しい見出しを返す
- 状態：スナップショット (ファイルごとに 4 版、256 ファイル、64MB まで)、既読の行、名前付きの退避、同じ空振りの回数を、スレッドの id ごとにメモリに持つ (`hashline::for_thread`)。メインスレッドとタスクは別のスレッドなので混ざらない。再起動で消えるが、そのときはタグが未知として拒否され、返信の現在のタグで続けられる
- 検索：`grep` は、ヒットしたファイルごとに `[PATH#TAG]` の見出しを置き、ヒット行を `*行番号:本文`、前後の文脈の行を ` 行番号:本文` で返す (omp の `tools/grep.ts` と同じ形)。離れた行の間には `...` を置く。タグはファイル全体から `read` と同じ方法で計算し、見せた行をそのスナップショットの既読として記録するので、`read` を挟まずに検索結果の見出しと行番号で `edit` できる。文脈の行数は omp の既定と同じく前後 0 行である (`Grep` の欄で変えられる)。ヒットは omp と同じく 1 ファイルあたり、ディレクトリを検索したときは 10 件まで、1 ファイルだけを検索したときは 50 件までにする。ヒットの多いファイルが一つあっても後ろのファイルが見えるようにするためで、上限で切ったファイルは末尾の通知で名前を示す。全体では 200 件までである。omp の 1 回 20 ファイルの上限と `skip` でのページ送りは移植していない (報告 #11 の決定)。出力は行の本文で約 10KB までにして、ツール出力の退避にかからないようにし、切った位置を末尾の通知で示す。記録するのは返した行だけである。UTF-8 でないファイル、64MB を超えるファイル、作業ディレクトリの外のファイル (退避した出力) は、タグなしの `[PATH]` と `*行番号|本文` で返し、既読にも記録しない
- 文字と改行：BOM と CRLF は読むときに外し、書くときに戻す。末尾の改行の有無は変えない。UTF-8 でないファイルは、`read` が置換文字で見せるがタグを付けず、`edit` は拒否する (`REM` だけは通す)。4MB を超えるファイルはスナップショットを取らず、タグと 64 ビットの指紋だけを持つ (下の「タグの偶然の一致」)
- タグの偶然の一致：タグは 4 桁なので、別の内容が同じタグになることがある。モデルに見せるタグは 4 桁のまま、状態の側でタグを出すたびに、その内容の 64 ビットの指紋 (タグと同じく行末の空白を除いた本文の SipHash) を、ファイルごとに新しい順で 16 件まで持つ。タグが今のファイルと合っても、そのタグを最後に出した内容の指紋と今の指紋が違えば、古いタグとして扱う (付け替えで回復できなければ拒否し、今の行を返す。返したあとは同じタグで送り直せば通る)。この状態がそのタグを出していないとき (再起動の後や別のスレッドのタグ) は、これまでどおりタグの一致だけを見る
- 4MB を超えるファイル：本文の控えは取らず、タグと指紋の組だけを持つ。1 版あたり数十バイトで済み、本文を持たないのでメモリを食わない。偶然の一致は同じように拒否できる (付け替えによる回復は本文が要るのでしない)
- 書く直前の確かめ直し：すべてのファイルを確かめた後、書く前に、関わるファイル (`MV` の行き先を含む) のロックをまとめて取り、各ファイルをもう一度読んで、確かめた時点のバイト列と比べる。違えば古いタグと同じ形のエラーで拒否し、どのファイルも書かない。消えていればファイルがないというエラー、`MV` の行き先が現れていればその旨のエラーにする
- ロック：同じプロセスの中で、パスごとのロックを取る (`hashline::lock_files`)。必要なパスを一度に全部取るので、取る順による行き詰まりは起きない。メインスレッドとタスクが同じファイルを同時に書くとき、確かめ直しと書き込みの間に相手が入らない。`write` も同じロックの中で書く。ほかのプロセスとの間は守らない (確かめ直しで狭めるだけ)
- 巻き戻し：複数のファイルを書く途中で書き込み、`REM`、`MV` のどれかが失敗したら、すでに変えたファイルを確かめた時点のバイト列に戻す (`REM` したファイルは作り直し、`MV` は行き先を消して元のパスに戻す)。失敗した書き込みそのものも、途中まで書かれたかもしれないので戻す。状態 (タグや既読の行) はすべて書けた後で更新する。巻き戻しも失敗したときは、ファイルごとに残った状態 (今回の内容のまま、消えたまま、`MV` の行き先に残した、など) をエラーに並べる。元のパスに戻せなかった `MV` の行き先は、内容の唯一の写しなので消さない。`MV` のために作ったディレクトリは巻き戻しても残す
- 説明文とエラー文：`edit` の説明と、拒否や警告の文面は omp のものをそのまま使った。パッチの書き損じのうち omp が直して適用するもの (`+` のない本文、`PUT` のない範囲、貼り付けた `N:本文` の行、apply_patch の囲み) は同じように直し、警告を返す
- 旧 edit：文字列置換の `edit` (`old_string`、`new_string`) は廃止した。omp は編集モードを設定で一つだけ選び、hashline と置換を同時には出さない。二つを並べると、モデルが慣れた置換を選び続け、タグと既読の行による保護が働かなくなる

omp から移植しなかったもの：

- 構文ブロックの指定 (`PUT N*:`、`CUT N*`)。tree-sitter の文法一式が要る。書かれたら、行の範囲で書くよう促すエラーを返す
- 構文解析に頼る補正 (本文のインデントの補正、範囲の外の行を本文が繰り返したときの補正、挿入位置の補正、編集で構文が壊れたことの警告)。本文は書かれたとおりに適用する
- ずれた行への付け替えの追加の検査二つ (囲むスコープの比較、本文が元の行番号の内容に似ていないかの比較)
- `read` の宣言だけの要約表示、LSP の診断、ノートブック、内部 URL、編集の途中経過の表示
- xxh32 は依存を足さずに実装した (参照ベクタと omp のタグでテストしている)

#### タスク

- [x] `tools/hashline/` (パッチの解析、適用、古いタグの回復、未読の行の保護、状態、差分の表示)
- [x] `read`、`write`、`edit` の置き換えと、説明文、エラー文
- [x] テスト (解析、適用、状態、ファイルを使った一連の流れ、ツール経由の流れ)
- [x] `grep` の出力にタグを付け、検索で見せた行を既読にする (報告 #6 の決定)
- [x] 書き込みの安全性の小修正 (報告 #10 の案 3)：書く直前の確かめ直しとファイルごとのロック、タグの偶然の一致の検出 (4MB を超えるファイルも)、複数のファイルの書き込みの巻き戻し
- [ ] 実際のモデルでの確認 (パッチ言語を正しく書けるか、拒否から自力で回復できるか)
- [ ] 構文ブロックの指定を足すか

### M15 サブスクの利用枠 (5 時間と週間)

Claude (Pro、Max) と Codex (ChatGPT) のサブスクには、5 時間ごとの枠と週間の枠がある。
これまでは usage エンドポイントを 10 分ごとに叩くだけだったので、使っている最中の値が遅れ、枠に達しても通知が出なかった。
omp 18.22.0 と同じく、モデルの応答ヘッダーから枠の値を毎回取り、usage エンドポイントの値と同じ行にまとめる。

- 取得：Claude は `anthropic-ratelimit-unified-{5h,7d,7d_oi,7d_opus,7d_sonnet}-{utilization,reset,status}` と、全体の `anthropic-ratelimit-unified-{status,reset,representative-claim}`。Codex は `x-codex-{primary,secondary}-{used-percent,window-minutes,reset-at,reset-after-seconds}` (移植元は omp の `parseClaudeRateLimitHeaders` と `parseCodexRateLimitHeaders`)。窓の名前は usage エンドポイントと同じ (`5h`、`weekly`、`weekly-fable` など) にして、どちらの経路も同じ行を更新する。実装は `router::quota::from_headers`
- 保存：ヘッダーの値は `RequestMetrics.quota` で core に渡り、`stats::record_quota_headers` が `quota_snapshots` に入れる。前の値から変わったとき (使用率が 0.5 ポイント以上、制限の状態、リセット時刻) か、前の記録から 5 分たったときだけ書く。保存するのは数値だけで、本文は入れない。`quota_snapshots.limited` は、その窓が制限に達して要求を断っている状態を表す
- 制限に達したとき：Claude は 429 とともに `anthropic-ratelimit-unified-status: rejected` と、どの窓かを示す `representative-claim` が届く。Codex は 429 の本文が `{"error":{"type":"usage_limit_reached","resets_at":<秒>}}` になる (codex-rs の `api_bridge.rs`)。どちらも再試行せず、`HTTP 429: usage limit reached (<provider> <窓>, resets <UTC 時刻>)` で始まるエラーにする
- 通知：`quota_exhausted` (表示名は Usage limit reached) を足した。通知のループが 30 秒ごとに見て、枠ごと、リセットの周期ごとに一度だけ、OS と Discord に送る。重複を防ぐキーはリセット時刻を時間単位に丸める (usage エンドポイントとヘッダーで数秒ずれるため)。`quota_low` も同じキーにした
- 表示：サイドバーの下に、サブスクごとの 5 時間と週間のバー、使用率、リセットまでの残り時間を常に出す。押すと Stats の limits & budgets タブを開く。Stats の行は、制限に達した窓に limit reached、リセット済みの窓に reset を表示する
- 設定：`quota_poll_min` (usage エンドポイントを叩く間隔、既定 10 分、0 は起動時だけ)
- 制限待ち：枠に達して断られたターンは、エラーで終わらせずにリセットまで待ち、同じリクエストを送り直す。5 時間の枠も週間の枠も待ち、別のモデルには切り替えない。エージェントのループ (`agent::run`) の中で待つので、ボットのターン、タスク、Issue の worker、ルーチンのどれにも効く。断られたリクエストは統計には残すが、スレッドには入れない
  - 待ちの状態はスレッドごとに `limit_waits` の行に置く。ジャーナルも残るので、待っている間にアプリを再起動しても、ターンが再開して残りの時間を待つ
  - 送り直す時刻はリセット時刻の 30 秒後 (最短でも 1 分後)。応答にリセット時刻がなければ `quota_snapshots` の値を使い、それもなければ 10 分ごとに送り直す。リセットの後も断られたときも 10 分後にする
  - 通知は待ちに入ったときに一度だけ。`quota_exhausted` と同じ重複防止のキーを使うので、同じ枠で複数のターンが待っても、通知のループが先に気づいても、一度になる。再起動して待ちを続けるときや、送り直してまた断られたときは知らせない
  - 表示：タスクの行と画面に「制限待ち (15:30 に再開予定)」を出す。ボットの状態は `limited` (制限待ち) になる。タスクの中止やボットの停止で待ちは終わり、自動では再開しない
  - 同時実行の枠：待っているタスクは枠を返す (5 時間の枠も週間の枠も同じ)。送り直す時刻が来たら枠を取り直してから送る。枠が埋まっていれば、取れるまで「順番待ち」 (`queued`) になる。再起動して待ちを続けるタスクは、枠を取らずに待ち始める。中止しても枠は漏れない (`slots.rs`)
- 先回りの切り替えはしない。使用率が高くなっても通知だけで、別のモデルには回さない。制限に達した枠は Dock のバッジに数えない

#### タスク

- [x] ヘッダーの解析 (Claude、Codex) と、制限に達した 429 の扱い
- [x] 保存、`QuotaChanged` イベント、`quota_exhausted` の通知
- [x] サイドバーの常時表示と Stats の表示
- [x] テスト (ヘッダーの解析、429 の本文、記録の間引き、通知の重複防止)
- [x] 制限に達したときのタスクの扱い：リセットまで待って自動で再開する (`limits.rs`)
- [ ] 複数のアカウント。OAuth は provider ごとに一つなので、今は provider を単位にしている

### M17 スキル

スキル (`SKILL.md` を一つ持つディレクトリ。ある種類の作業のやり方を書いた文書) を、全部のボットとサブエージェントが読めるようにし、困難だったタスクから自動で作り、直し、まとめ、使われないものをしまう。設計と決定 (K1 から K11、N1 から N8)、実装の記録は `docs/design-skills.md` (11.1) にあり、ここには要点だけを書く。

- 形式：Agent Skills と互換にする。frontmatter は `name` と `description` だけで、出どころ、回数、状態、ロックは DB (`skills` の表と、その履歴の `skill_events`、`skill_versions`) に置く
- 置き場と優先順：共通 (`<データ>/skills/`)、ボット専用 (`bots/<id>/skills/`)、外部 (`~/.claude/skills` と `~/.agents/skills`。フォルダごとに入り切り)、プロジェクトのリポジトリ (`.claude/skills` など。そのタスクの worktree のものを読む)、自動 (`skills-managed/`)。同じ名前なら、ボット専用が共通に勝つ。リポジトリのスキルは、見直しが最初に直すときにその project 用の複製を `skills-managed/project-<id>/` に作って直す。リポジトリのファイルには書かない。複製は元より優先して読まれ、見えるのはその project のタスクだけである (N8)
- 読み込み：プロンプトの節 `skills` に名前と説明の一覧を、予算つきで載せる (ボットとサブエージェントの両方)。本文は `skill` ツールで読む。`task_create` の `skills` で、始める前に読ませるスキルを名前で指定できる。スラッシュコマンド `/skill:名前` もある。エポックの途中で増減したスキルは、`<system-input>` の `[skills]` で 1 回だけ伝える
- 自動作成：タスクが done で終わり報告が出た直後、取り込みの前に、数字だけの判定 (`skills::judge`。LLM を呼ばない) が見直しに進むかを決める。報告の `learned` (3 個まで) と `skill_feedback` (`name`、`verdict`、`note`) がその材料になる。しきい値は設定 `skill_review_thresholds`
- 見直し (`skills_review.rs`)：既定は分身方式で、タスクの最後のリクエストから 4 分以内なら、タスクの文脈をそのまま写して同じキャッシュに当てる。冷えているか、利用枠が少ないときは、smol のモデルによる要約方式にする。利用枠の残りが 30 % 未満なら分身をやめ、15 % 未満なら見直しをしない。同時に 1 件、1 回のリクエストは 8 回まで。スイッチは設定 `skill_review_mode` (`off`、`summary`、`auto`)。リクエストは統計に種類 `skill` で残る
- 直接の編集：見直しとボットは、ロックされていない共通、ボット、外部、自動のスキルを `skill_manage` で直せる。書く前に前の版を保存し、外で変わっていれば `external_changed` を履歴に残す。`rename` で名前を変えられ、古い名前は `skill_aliases` から引ける。ほかのスキルの参照も書き換える
- 整理 (`skills_curate.rs`)：7 日ごとに、暇なボットの枠で走る。「使える機会があった日」を数え、20 日で「もうすぐしまう」、40 日で `skills-stash/` (自動のスキルは `skills-managed/.archive/`) へしまう。消さない。外部とリポジトリのスキルは、表示だけでしまわない。ロック、固定、無効のものもしまわない。似たスキルは候補があるときだけ、1 回のリクエストでまとめる (`skills_curate/merge.rs`)。まとめ元は古い名前で読める。しまったもの、まとめたもの、整理の回ごとは、履歴から戻せる。完全に消すのは、ユーザーが画面で、しまったものに対して行うときだけ。忘却のエージェントは、自動のスキルとしまったものを探して消せる (`forget/skills.rs`)
- 画面：設定の「スキル」のタブに「一覧」「履歴」「設定」の三つ。履歴は全部の変更を差分つきで出し、そこから戻す。ボットの報告にも通知にも出さない (K11)

#### タスク

- [x] 発見と一覧、`skill` ツール、`skill_manage`、設定の「一覧」
- [x] 前の版の保存と戻し、履歴、差分、ロック、固定
- [x] 報告の `learned` と `skill_feedback`、困難さの判定
- [x] 見直し (分身方式、要約方式、費用の門)
- [x] ユーザーのスキルの直接の編集、`rename`、古い名前、リポジトリのスキルの複製
- [x] しまう、まとめる、戻す、完全に消す
- [x] 忘却との連携、途中の変化の知らせ、スラッシュコマンド
- [ ] 見直しの全体のスイッチ (`skill_review_mode`) と利用枠の下限の画面。今は設定のキーを直接書き換えるしかない
- [ ] `skill_manage` の `archive` と `restore`。見直しはしまったスキルを戻せず、答えに書くだけである
- [ ] 自動のスキルが、あとからできたユーザーのスキルと同じ内容になったとき、自動の側をしまう処理
- [ ] 「しまわないために今すぐ読ませる」。読んだ回数に数えない読み込みの経路がない
- [ ] 実際のモデルでの確認 (見直しが良いスキルを書くか、悪いスキルが作られないか)
- [ ] 弱点：外部のスキルは IOTI での読まれた回数だけで数えるので、Claude Code でしか使わないものはいつまでも「もうすぐしまう」と出る (しまわない)。外部のスキルを直したり名前を変えたりすると Claude Code の側が困りうる。自動のスキルには、ウェブ由来の悪意のある文が残るおそれがあり、知らせは履歴だけである。リスクの全体は設計書の 12 章

## 別途検討する設計

ここに挙げる項目は、方式を決めてから該当マイルストーンのタスクに落とす。

### ツール

- [ ] ツールの種類 (read、edit、write、bash、grep、glob、web、ブラウザ、LSP、記憶)
- [ ] ツールの出し方：プロンプトには名前だけを置き、定義は必要になったときに読み込む (tool search)
- [ ] ターン間でツールを増減させない。使えないツールは明確なエラーを返す
- [ ] 説明とスキーマは 4,000 文字以内。エラーには次に取るべき行動を書く
- [ ] 大きな出力 (例：12KB 超) はファイルに書き出してパスだけを返し、読んだかどうかを追跡する
- [x] ファイルの編集方式：omp の hashline 方式にした (M14)
- [ ] 実行の隔離と権限 (worktree、コマンドの許可リスト、ネットワーク)
- [ ] ユーザーへの出力を `send_to_user` ツールに限定するか、ストリーミングしたテキストをそのまま表示するか
- [ ] Code Mode (将来の検討)：モデルが個々のツール呼び出しを順に出す代わりに、複数のツールを呼ぶコードを書かせて実行し、中間結果をコードの中で処理して最終結果だけをコンテキストに返す構想。往復とコンテキストの消費を減らせる見込みがある。方式は決めない。実行環境の隔離と権限 (上の項目と共通)、コードが呼べるツールの範囲、失敗時の扱い、費用 (トークンと実行時間の増減) を検討してから判断する

### キャッシュ

- [ ] Anthropic の `cache_control` ブレークポイント (最大4つ) の置き場所と、TTL (5m と 1h) の使い分け
- [ ] OpenAI の `prompt_cache_key`、Gemini の context caching
- [ ] シリアライズの決定性 (ツールをソートし、JSON のキー順を固定する)
- [ ] 事前ウォームアップを打つ条件

### コンテキスト管理

- [ ] 圧縮の閾値と要約プロンプト、原文で残す範囲
- [ ] 復元可能な圧縮 (URL やファイルパスを残し、本文は落とす)
- [ ] 長いタスクでの todo の書き直しによる目標の再提示、失敗の痕跡を消さない方針、同じ形の繰り返しによる固着を避ける工夫
- [x] 記憶への書き込み方針 (何を profile に昇格させるか)：M10 で、層の代わりに可視性 (pinned、indexed、search) を記憶ごとに持たせ、予算と統合で pinned の量を保つと決めた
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
