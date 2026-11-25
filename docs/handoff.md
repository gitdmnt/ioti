# 引き継ぎ

my-harness の開発を引き継ぐエージェント向けの文書である。
設計の決定事項とマイルストーンの進み具合は `docs/roadmap.md` にあり、この文書はそれを読む前提で、作業の進め方と現状だけを書く。

## プロダクトの概要

macOS 向けの Tauri v2 デスクトップアプリで、LLM の Bot を常駐させる。

- **Bot**：名前、アバター、役割、モデルを持ち、永続スレッドを一本持つ。メインエージェントは人間との窓口とタスク管理だけを行い、実作業はサブエージェントのタスクに任せる (M9)。
- **記憶**：記憶は永続し、可視性 (pinned は全文、indexed は索引の1行、search は検索だけ) を記憶ごとに持つ。プロンプトに入れる量は token の予算で抑え、無効化はトリガーと期限で降格させる (M10)。システムプロンプトの先頭部分は圧縮の区切り (epoch) ごとに固定し、キャッシュを効かせる。
- **issue の自動処理**：プロジェクトに issue を積むと、git worktree の中で worker が処理し、レビューを経てマージする。
- **忘却**：別のエージェントが、指定された内容をスレッド、記憶、issue、タスクから物理削除する。プレビューを人間が承認してから実行する。
- **model router**：omp のカタログ (5,871 model) とサブスクの OAuth を使う。送受信は手書きで、Bedrock だけ `genai` を使う。
- **統計と通知**：統計は数値と ID だけを保存する。通知先は OS の通知、Dock バッジ、Discord の三つだけ。

## リポジトリの構成

| 場所 | 中身 |
|---|---|
| `crates/router` | カタログ (`catalog.json`、`scripts/dump-catalog.ts` で生成)、認証 (`auth/`、Keychain)、wire 層 (`wire/`)、Gemini CLI 用アダプタ、quota 取得、テスト用の `scripted.rs` |
| `crates/core` (package `harness-core`、lib `core_lib`) | Tauri に依存しない本体。`bots.rs`、`tasks.rs`、`reports.rs` (ユーザーへのレポート)、`agent.rs` (エージェントループ)、`prefix.rs`、`memory.rs`、`compaction.rs`、`tools/`、`web/` (omp から移植した `web_search` / `web_fetch`。検索チェーンは設定 `web_search_chain`、既定は omp と同じ)、`issues.rs`、`worker.rs`、`scheduler.rs`、`forget.rs`、`stats.rs`、`notify.rs` |
| `crates/core/schema` | 所有者ごとの SQL (`00_core`、`10_bots`、`20_issues`、`30_stats`、`40_forget`)。SQLite、WAL、FTS5、`secure_delete=ON` |
| `src-tauri` (package `my-harness`) | トレイ、通知、Dock バッジ、ディープリンク (`harness://bot|issue|task/<id>`、`harness://stats`)、`commands/` の Tauri コマンド |
| `src` | React。`App.tsx` (ルーティングと右側のタスク一覧)、`api.ts` (型とコマンド)、`components.tsx`、`views/` |
| `docs/roadmap.md` | 決定事項、マイルストーン、未決事項 |

各 Rust ファイルの先頭に `OWNER:` の記載があるものは、並列作業のときの担当の目印である。単独で作業するなら気にしなくてよい。

## 開発の進め方

### 起動と反映

開発サーバーのポートは 1421 (HMR 1422) で固定している。1420 は別のプロジェクトが使っている。

```sh
bun run dev:manual      # ファイル監視なしで tauri dev を起動する
bun run reload          # 画面 (webview) を現在のソースで再読み込みする
bun run reload rust     # tauri dev を再起動する (cargo が差分をビルドし直す)
```

保存のたびに自動で反映させず、エージェントが区切りのよいところで `reload` を呼ぶ運用にしている。
`bun tauri dev` で起動すれば、従来どおり保存ごとに自動で反映される。
`reload rust` はビルドの完了を待たずに返るので、ビルド結果は dev のログで確認する。
アプリ内のエージェントが `reload rust` を実行すると、自分が動いているアプリごと再起動するので、その呼び出しは結果を返せずに終わる。
再起動後は、その呼び出しに「中断された」というエラーの結果が付き、再実行はされない (同じ呼び出しを再実行すると再起動が無限に続くため)。
`reload rust` は作業の最後に一度だけ実行し、その後の確認は再起動後のターンで行う。
1421 が使用中なら、ユーザーが自分で dev を動かしている可能性が高い。止めずに、`bun scripts/dev.ts --config '{"build":{"devUrl":"http://localhost:1431","beforeDevCommand":"bunx vite --port 1431 --strictPort"}}'` のように別ポートで試す。

### 完了前に通す検査

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
bun run build
```

CI (`.github/workflows/ci.yml`) も同じ内容を実行する。
直近の結果は、core 140 件 (1 件 ignore)、router 76 件、src-tauri 2 件がすべて通っている。

### 秘密情報の保存先

release ビルドでは Keychain の項目を一つ (service `com.naot.myharness`、account `credentials`) 使う。
debug ビルドでは Keychain の許可ダイアログを避けるため、0600 の JSON ファイルに保存する。
環境変数 `HARNESS_KEYCHAIN=1` または `0` で切り替えられる。

### 旧名 herness からの移行

以前の名前 herness は harness の誤字で、改名の際に永続する状態を移す処理を入れた。
いずれも一つ後のリリースで消してよい (`ponytail:` を付けてある)。

- データディレクトリ：起動時に `com.naot.myherness` を `com.naot.myharness` へ rename し、旧パスに新パスへの symlink を残す (`crates/core/src/migrate.rs`、呼び出しは `src-tauri/src/lib.rs` の `open_state`)。両方に中身があれば新しい方を使い、警告を出す。
- DB：`herness.db` (と -wal、-shm) を `harness.db` へ rename する (`Core::open`)。
- DB 内の絶対パス：`issues.worktree` と `projects.path` のうち旧ディレクトリ配下のものを書き換え、`git worktree repair` を実行する。会話や記憶、プロンプトのスナップショットの本文は書き換えず、symlink で解決させる。
- Keychain：新しい service に項目がなければ旧 service から読み、新しい方へ書けた後で旧項目を消す (`secrets.rs` の `Renamed`)。
- 環境変数：`HARNESS_*` がなければ `HERNESS_*` を読む (`router::env_var`、`vite.config.ts`)。
- ブランチ：新しい試行は `harness/issue-<n>` を作る。再開は `issues.branch` に記録された名前 (旧 `herness/` を含む) をそのまま使う。
- ディープリンク：`herness://` も登録したまま受け付ける。

### UI の確認

実際の Tauri を動かせないときは、`invoke` とイベントをモックしたブラウザでスクリーンショットを撮って確認してきた。
ハーネスはリポジトリの外 (`/tmp/mh-shots/`) にあり、消えている可能性がある。
ライトとダークの両方で確認する。

## 守っている規約

- コードは最小限で素直に書く。意図して手を抜いた箇所には `ponytail:` コメントで理由を残す。
- 角丸の要素に左だけのボーダー装飾を付けない。強調は全周の細い枠か薄い背景色で行う。
- アイコンは Flaticon UIcons 3.3.1 の regular-rounded (`fi-rr-*`) を `<Icon name>` で使う。
- 設定キーを UI から触るときは、`src-tauri/src/commands/settings.rs` の `KEYS` に登録する。
- 統計の DB には本文を保存しない。忘却の対象を統計に広げないためである。
- 本文を保存する列やテーブルを増やしたら、`forget.rs` の検索と削除の対象に加える。
- 日本語の文書では、並列に中黒を使わず、ダッシュも使わない。
- コミットは小さく分け、作業ツリーにある自分以外の変更を巻き込まない。

## 現状

M0 から M7 と M9 は実装済みである。
M10 (記憶 v2) は P1 (可視性、トリガー、予算)、P2 (統合、`consolidate.rs`)、P3 (`invalidate_note` の判定、`invalidate.rs`、記憶ビューの拡充) を実装した。
M11 (モデルのロール、`roles.rs`) は実装済みで、タスクは `role` でモデルと reasoning effort を選ぶ。
ロールは Bot ごとに持ち (`bots.model_roles`、Bot の編集画面で設定する)、`default` ロールのモデルは Bot のモデルそのものである。Bot 自身のターンは `default`、裏で走る記憶の呼び出しは `smol` のモデルと effort を使う。
統計の calendar タブ (`calendar.rs`) は、tasks、requests、issue_transitions から稼働区間をその場で組み立てる。メインスレッドは、間隔が 5 分未満のリクエストを一つのセッションにまとめる。
M12 (ユーザーへのレポート、`reports.rs`) は実装済みである。Bot とタスクは `report_to_user` で話題ごとのレポートを作るか追記し、ユーザーは Bot の reports タブで判断項目に答える。回答は尋ねたスレッドへ返り、終わったタスクは再開する。
M8 (画像生成) は、カタログの画像モデル、router の `generate_image`、Bot のツール `image_generate` を実装した。アバター生成の UI と参照画像 (編集) はまだない。

### 実環境で確認していないこと

テストはモックの LLM とモックの HTTP サーバーで行っており、次の項目は実際の環境で一度も動かしていない。

- 実際のプロバイダへの呼び出しと各 OAuth ログイン。特に Codex の Responses、Claude のサブスク認証、Anthropic の adaptive thinking (`anthropic-beta` ヘッダが要るかもしれない) が怪しい。
- Bedrock の経路 (テストがない)。
- サブエージェントのタスクの一連の流れ (作成、実行、メインエージェントへの報告、人間からの直接指示)。
- `gh` を使う PR、push、マージ、同期と、Discord への配信。
- `harness://` のディープリンク (パッケージしたビルドでしか動かない)。
- Keychain が拒否されたときの警告表示、実際の WebKit でのアバターのドラッグ&ドロップ、IME の変換確定の Enter を無視する処理 (`src/util.ts` の `installImeEnterGuard`)。

### 既知の課題

- プロジェクトを指定したタスクは、worktree を作らずリポジトリで直接作業する。同じプロジェクトのタスクを同時に動かすと、編集がぶつかりうる。
- `max_concurrent_tasks` は起動時に一度だけ読むので、変更は再起動後に反映される。
- チャット欄の rate limit 表示で、quota の provider id とカタログの provider 名が食い違う場合がある (例：`openai-codex` と `openai`)。
- OpenRouter の `reasoning_details` と Responses の暗号化された reasoning は、`Content::Thinking.signature` に JSON で入れている (pi-ai と同じ方式)。専用のフィールドにするかは保留している。
- カレンダーでは、後からの指示で再開したタスクを、ターンの間の待ち時間も含めて一つの区間で表示する。実行中のリクエストは終わるまで記録されないので、メインスレッドの区間は最後に終わったリクエストまでになる。
- `gemini_cli.rs` はストリームの解析を `wire/google.rs` と共有しておらず、約100行が重複している。
- ルートの `README.md` は Tauri のテンプレートのままで、書き直すか消すかをユーザーに確認していない。

## 参考にするソース

omp の実装を移植の参考にしてきた。
`~/.bun/install/global/node_modules/@oh-my-pi/` の `pi-ai/src` (各プロトコルと OAuth)、`pi-catalog/src` (カタログ)、`omp-stats/src` (統計) を見る。

## ユーザーとのやり取り

- 返答は日本語で簡潔に書く。
- 独立した作業は並列に分けて進めると喜ばれる。
- 通知先を三つ (OS、Dock バッジ、Discord) 以外に増やさない。
- ツール、キャッシュ、コンテキスト管理の設計は、ロードマップの「別途検討する設計」に残してある。仮の実装はあるが、方式は確定していない。
