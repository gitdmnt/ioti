# 設計: Frontend client、Command server、Worker の 3 層への分離 (Mac 単体)

task #957 の成果物である。
コードは変えていない。
13 章 (複数拠点に広げるときの LLM 通信の出口) は task #965 で足し、task #975 で出口を CS の機能にする形に改めた。
14 章 (クロスプラットフォーム対応と拡張のための境界) は task #975 で足した。
解説用の図と表は `docs/design-worker-separation.html` にまとめた (ブラウザで単体で開ける)。

読んだコードの版は次のとおりである。

- my-harness: `main` の c1cb9d2。
- ioti-core: my-harness が固定している 4762d8b。手元の `ioti-core` は 1 コミット先の ee790b7 である。差は `tools` の SOUL.md の書き込み許可だけで、この設計には関係しない。

事実には印を付けた。
「確認済み」はコードを読んで確かめたこと、「推論」はコードから導いたが動かしてはいないこと、「未検証」は確かめていないことである。
本番の harness.db、ログ、プロセスは読んでいない (USER.md の決まりにより、読むには先に許可が要る)。

## 言葉の使い方

- **Frontend client**：画面である。Tauri の webview と、OS 通知、Dock バッジ、トレイ、ディープリンクのような OS に結びつく部分を持つ。
- **Command server**：普段の DB の持ち主である。タスクのキュー、状態、認証情報の保管と配布、Discord と画面との中継を持つ。文中では CS と略す。
- **Worker**：一つのタスクの 1 ターンを実行する別プロセスである。LLM 通信、エージェントループ、ツールの実行 (bash など)、ターンの後の git の統合と圧縮を持つ。
- **割り当て**：CS が Worker に渡す 1 ターン分の実行の単位である。DB では `task_leases` の 1 行になる (5.6)。
- **送信待ちキュー**：Worker が DB に書くべき内容を先に手元のファイルへ書き、CS が受け取ったと返すまで残しておく仕組みである。
- **DB の持ち主**：スキーマを当て、harness.db に書くプロセスである (shim が `command_waits` に書く 1 行は除く。6.1)。CS とスタンドアローン復旧モードのどちらか一つだけがなれる (6.2)。
- **スタンドアローン復旧モード**：同じ実行ファイルを 1 プロセスで起動し、harness.db を直接開いてタスクもプロセスの中で動かす形である。いまのアプリの形そのものである (7 章)。
- **オンラインの問い合わせ**：Worker が実行中に CS へ尋ねて答えを待つ呼び出しである (memory_search など)。CS が落ちているときは失敗する。

## 決まっている方針

ユーザーと合意済みの方針である。
本文はこれに従い、問い直さない。

1. LLM 通信とエージェントループは Worker が持つ。CS は DB (SQLite)、タスクキュー、状態の管理、認証情報の配布、Discord や画面との中継に徹し、LLM 通信やツールの実行の単一障害点にならない。Mac 単体のステップ 1 から 3 では、LLM 通信を中継するものは CS も含めて置かない。複数拠点に広げたときだけ、利用者が自宅から出すと選んだ提供元の通信は CS の出口の機能 (HTTP CONNECT のプロキシ) を通す。これは方針 1 の例外として扱い、理由と影響を 13 章に書いた。
2. 最初の目標は、`task_create` で作ったタスクを単位に Worker (別プロセス、将来は別マシン) へ逃がすことである。Worker は開始時に必要な文脈と認証情報を受け取る。CS が落ちても実行中のターンは最後まで走り、送れない結果は手元に残して、繋ぎ直したときに送る。
3. DB は分散 DB (Cloudflare D1 など) にしない。単一の SQLite (harness.db、WAL モード) を正本にする。CS が壊れても、同じコードベースのスタンドアローン復旧モードで harness.db を直接開いて起動し、Selfupgrade などで復旧の作業をすぐ始められるようにする。
4. 段階的に移す。ステップ 1 で Store と実行ループの境界を整理し、ステップ 2 で Task Worker を別プロセスにし、ステップ 3 で Frontend と CS を HTTP と WebSocket で分ける。
5. チャット (ボットの会話のターン) は Worker に乗せない。最初は CS のプロセスに残す (記憶 #2030 による)。これは方針 1 の例外として扱い、11 章に影響を書いた。
6. クロスプラットフォーム対応を崩さない。Mac 単体のステップ 1 から 3 を先に組むが、CS、Worker、Frontend client は Linux (自宅の Debian など) と Windows でも動かせる形を保つ。OS で違うものと、拡張 (他の OS への対応、複数拠点化) で差し替えるものは、14 章で区分した境界の内側に閉じ込める。境界の外のコードは、どの OS で動くかも、拠点がいくつあるかも知らない形にする。

## 1. 要約

いまの IOTI は `ioti` の 1 プロセスに、画面、DB、チャット、タスクのターン、LLM 通信、ツールの実行がすべて入っている (2 章、確認済み)。
そのため、アプリが落ちるか `bun run reload rust` で再起動すると、実行中のすべてのタスクが止まり、実行中だったツールの呼び出しは "Interrupted" の結果になる。

この設計では、タスクの 1 ターンを Worker という別プロセスで動かす。
Worker は harness.db を開かない。
DB に書く内容は、まず手元の SQLite ファイル (送信待ちキュー) に書き、WebSocket で CS に送り、CS が DB に入れて受け取りを返したものから消す。
CS が落ちている間も Worker は LLM と話し、ツールを動かし続ける。
ターンが終わっても CS に繋がらなければ、Worker は送信待ちキューのファイルを残して終了する。
そのファイルは、動いている DB の持ち主が数秒おきの見回りで読み込む (落ちていれば、次に起動した DB の持ち主が起動時に読み込む)。
同じ Mac の同じディスクにあるので、繋ぎ直すのを待たずに取り込める。

認証情報は割り当ての中で、そのターンが使いうる提供元の分だけを渡す。
OAuth の更新は CS だけが行う。
CS が落ちている間に期限が来たら、Worker はステップの境目で止まり、送信待ちキューを閉じて終了する。
次の DB の持ち主が、いまある再開の仕組み (`journal`) でそのタスクを続ける。

CS が壊れたときは、同じ実行ファイルを `--standalone` を付けて起動する。
これは CS の待ち受けと Worker の起動を使わず、いまと同じ 1 プロセスの形で harness.db を開く。
CS とスタンドアローン復旧モードが同時に DB の持ち主にならないよう、`db-owner.lock` をファイルロックで取り合う。

移行は 3 段階にする。
ステップ 1 は 1 プロセスのまま、タスクのターンの実行部分が DB に直接触れない形に直す (Store の境界)。
ステップ 2 で、その実行部分を `ioti worker` として別プロセスにする。
ステップ 3 で、CS を画面のない `ioti server` にし、画面は HTTP と WebSocket で CS と話す。

どの段階でも、OS で違う部分は `ioti-platform` などの決まった境界の内側に置き、Linux と Windows でも動かせる形を保つ (方針 6)。
境界の一覧と、文中の macOS に固有の書き方の読み替えは 14 章にまとめた。
複数拠点に広げるときの LLM 通信の出口は、別のプロセスを置かず、CS の機能として持たせる (13 章)。

## 2. 現状 (すべて確認済み)

### 2.1 プロセスと起動

- 実行ファイルは `ioti` 一つである。`src-tauri/src/main.rs` は `shim::run_if_shim()` (同時実行数を制限するコマンドの shim として呼ばれたときは、そのコマンドを動かして終わる) の後に `app_lib::run()` を呼ぶ。同じ実行ファイルを別の役割で起動する前例がすでにある。
- `src-tauri/src/lib.rs` の `open_state` が、`AuthStore` (`auth.json` と Keychain)、`Catalog` (`custom-models.json`)、`Router` (`Llm` の実装) を作り、`Core::open` で harness.db を開く。`data_dir` は Tauri の識別子から決まる (`data_home`、古い識別子のデータの移し替え `relocate` もここで行う)。
- `start_core` が bots、tasks、routines、OTLP の送出、target_size、Discord (`ioti_discord::start`)、notify を起動する。すべて Tauri の tokio ランタイムの上で動く。
- 画面との通信は Tauri の invoke である。`commands/mod.rs` の `generate_handler!` に 148 個のコマンドがあり、画面側の呼び出しは `src/api.ts` に集まっている (`invoke` を呼ぶ行が 142 行ある)。
- イベントは `shell::forward_events` が `CoreEvent` を `core-event` として webview に送る。遅れて取りこぼしたときは `core-resync` を送る。OS 通知と Dock バッジもここで出す。

### 2.2 DB

- `ioti_core::Db` は `Arc<Mutex<Connection>>` の 1 接続である。`ponytail:` のコメントで、読み出しが書き込みとぶつかるなら読み出し用の接続を分けると書かれている。
- `Db::open_with` は `journal_mode=WAL`、`foreign_keys`、`secure_delete` を設定する。rusqlite 0.37 は接続を開くときに busy_timeout を 5 秒にする (`rusqlite-0.37.0/src/inner_connection.rs`)。
- スキーマは core (`00_core.sql`、`10_threads.sql`、`30_stats.sql`、`50_skills.sql`)、ioti-discord (`15_speakers.sql`)、アプリ (`src-tauri/schema/10_bots.sql` から `55_task_skills.sql`) の順に、一つのトランザクションで当てる。
- アプリの外から harness.db に書く処理がすでに一つある。shim の `record_wait` が `command_waits` に直接書く (busy_timeout 2 秒、失敗は捨てる)。

### 2.3 エージェントループ

- `ioti_core::agent::run(core, thread_id, ctx, &LoopParams)` が共通のループである。チャット (`turns.rs`)、タスク、チームのメンバー、スキルの見直し、forget が使う。圧縮は 1 回だけのリクエストを送る `agent::complete` を使う。
- `LoopParams` は `llm`、`model`、`tools` (スレッドの間は固定で、途中で足し引きしない)、`opts`、`max_steps`、`tool_cx`、`attribution`、`slot` を持つ。
- ループの中で DB に書くものは次のとおりである。
  - `journal` の行 (ステップごとに書き、`run` が返るときに消す)。
  - `thread::append_message` による `events` と `events_fts` の行。
  - `stats::record_request` と `stats::record_tool` による `requests` と `tool_calls` の行。
  - 利用上限の待ち (`limits.rs`、`limit_waits` の行)。
- イベントとして `CoreEvent::Stream` (文字の差分、開始、終了)、`ToolStarted` などを出す。
- 再開の仕組みがある。起動時に `journal` の行が残っているスレッドは再開し、結果のないツール呼び出しには "Interrupted" のエラー結果を入れて、再実行はしない。

### 2.4 LLM 通信と認証

- `Router` が `Llm` を実装し、`AuthStore` から認証情報を引く。
- API キーは環境変数と保存分から読む。
- OAuth (anthropic、openai-codex、github-copilot、antigravity-cli、xai-oauth) は期限の 60 秒前から更新する。同じ提供元の更新は同時に一つしか走らせず、結果は `auth.json` と Keychain に書き戻す。
- この排他はプロセスの中の `refresh_locks` だけで、プロセスをまたぐ排他はない。
- MCP サーバーの認証情報も `AuthStore` に入っている。`mcp:<名前>:token` (固定のトークン)、`mcp:<名前>:env` (stdio のサーバーに渡す環境変数)、サインインした分 (リクエストのたびに `signed_in_token` で取り出し、必要なら更新する) である。

### 2.5 ツールの実行

- core の基本の道具は read、write、edit、bash、grep、glob、web_search、web_fetch、image_generate などである (`core/src/tools/mod.rs` の `register_base`)。
- タスクの道具は `tasks.rs` の `task_tools` と `prepare` が組み立てる。基本の道具 (ボットの `tools` 設定で絞る)、`memory_search`、`memory_get`、`task_progress`、`report` (途中の報告)、`task_report`、開発用サーバーの道具、`skill`、`team_message`、MCP の道具である。
- worktree で動くタスクの bash は `WorktreeBash` に差し替わり、本体のチェックアウトを名指すコマンドを拒む。
- bash は core の `ConfiguredBash` が動かす。呼び出しのたびに設定 `sandbox` を読み、あれば podman の中で動かす。コマンドは `AsyncTree::spawn` で、コマンドごとに自分のプロセスグループで起動する。
- bash の環境は `build_env` が作る。PATH の先頭に shim を置き、shim が使う環境変数を足す。
- 大きな出力は `data_dir/tool-outputs/<thread_id>` に書き出す。

### 2.6 タスクの管理 (`src-tauri/src/tasks.rs`)

- タスクごとに 1 スレッドと 1 キュー (`Handle`、tokio の mpsc) を持つ。キューは `RUNTIMES` という static に、Core のアドレスごとに置かれる。
- 同時実行の枠は `Slots` で、設定 `max_concurrent_tasks` (既定 4) の数だけある。
- `run_turn` の流れは次のとおりである。
  1. 入力をスレッドに追記し、`queued` にして枠を取る。利用上限の待ちが残っているターン (再起動の後) は、枠を取らずに始め、待ち終わってから取る。
  2. `worktree::ensure` で worktree を作り、`speculate::rewind` で必要なら分岐点へ戻す。`started_in` が `post_create` のフックを呼ぶ。
  3. `prepare` でプレフィックスを固定し、履歴を読み、道具と `LoopParams` を組む。`with_mcp` で MCP の道具を足す。
  4. `agent::run` を回す。
  5. `report_step` で `task_report` を最大 2 回まで催促する。
  6. `skills::judge` と `skills_review::after_turn` (スキルの見直し、LLM を使う)。
  7. `integrate_turn` で rebase と早送りをする。衝突したら最大 2 回までタスクに差し戻す。
  8. 状態を `done` か `failed` にし、`skills::record_turn` を書く。
  9. `report` で報告カードを作り、必要ならボットの手番を起こす。
  10. `worktree::settle` で片付け、`compaction::maybe_compact` で圧縮する。
- `pre_merge` と `post_create` のフックは、いまは呼び出す場所だけがある空の関数である (`worktree.rs`)。
- 割り込みは `send_as` が実行中のターンのトークンを取り消し、次の入力をキューに送る形で行う。
- 起動時の `tasks::start` は、`journal` の行があるか履歴がモデルの番で止まっているタスクを再開し、そうでない実行中のタスクを `failed` にする。
- worktree のロック (`REPO_LOCKS`、`MERGE_LOCKS`、`FETCH_LOCKS`) はプロセスの中の static である。
- `task_report` が出した報告は `Handle::filed` のメモリにだけ置かれる (再起動すると報告の催促からやり直す)。
- スキルの見直しは、枠を待つ間にプロンプトキャッシュが冷えると後回しになり、ターンの後に `tokio::spawn` で動く (`skills_review.rs`)。

### 2.7 子プロセスの扱い

- `ioti_platform::process::Tree::spawn` は子を自分のプロセスグループの先頭で起動する。親が KILL やクラッシュで死んでも子は残るが、親が `Tree` を落とすと子のツリーを殺す。殺さずに手放す手段はない。
- `Tree::spawn_tied` は、親がどんな形で終わっても子のツリーを終わらせる。

### 2.8 いまの単一障害点

| 起きること | 止まるもの | 戻ったときの動き |
|---|---|---|
| アプリのプロセスが落ちる | 画面、Discord、チャット、すべてのタスクのターン、LLM 通信、DB への書き込み | `journal` から再開する。実行中だったツール呼び出しは "Interrupted" になる |
| `bun run reload rust` で再起動する | 同上 | 同上 |
| 画面 (webview) だけが固まる | 操作できなくなる。裏の処理は動き続ける | 画面を開き直す |

## 3. 3 層の役割分担

| 機能 | 層 | いまのコード |
|---|---|---|
| 画面の表示と操作 | Frontend client | `src/`、`src-tauri/src/shell.rs` |
| OS 通知、Dock バッジ、トレイ、ディープリンク、窓 | Frontend client | `shell.rs`、`os.rs` |
| harness.db の読み書き (DB の持ち主) | CS | `ioti_core::Db` |
| タスクの作成、キュー、同時実行の枠、状態、取り消し、割り込み | CS | `tasks.rs` の制御の部分 |
| ターンの準備 (worktree の作成と巻き戻し、プレフィックスの固定、履歴の読み込み) | CS | `tasks.rs` の `run_turn` の前半と `prepare` |
| 報告カード、フォーム、未読、通知の発火 | CS | `reports.rs`、`forms.rs`、`unread.rs`、`notify.rs` |
| 認証情報の保管、ログイン、OAuth の更新、配布 | CS | `AuthStore`、`login.rs` |
| Discord との中継 | CS | `ioti-discord` |
| チャットのターン、ルーチン、記憶の整理、forget | CS (当面、方針 5) | `turns.rs`、`bots.rs`、`routines.rs`、`forget.rs` |
| 開発用サーバーの管理 | CS | `dev_servers.rs` |
| 送信待ちキューの取り込み | CS とスタンドアローン復旧モード | 新規 |
| タスクのターン (`post_create` のフック、LLM 通信、エージェントループ、ツール、チームのメンバー、報告の催促、スキルの見直し、git の統合、圧縮) | Worker | `tasks.rs` の `run_turn` の後半、`agent.rs`、`worktree.rs` の統合、`skills_review.rs` |

ターンの準備を CS に置く理由は、プレフィックスの固定 (`prefix::frozen`) が `prefix_snapshots` に書き、worktree の作成が `tasks` の行に書くからである。
どちらも DB の書き込みと短い git の操作で、重いツールの実行ではない。
準備を CS で済ませておけば、Worker は受け取った割り当てだけでターンを始められる。
`post_create` のフックだけは、中身が入れば重い処理になりうるので、Worker がターンの始めに動かす。

## 4. 案の比較と選んだもの

### 4.1 Worker と DB の関係

| 案 | 中身 | 良い点 | 悪い点 |
|---|---|---|---|
| A: 直接開く | Worker も harness.db を WAL で開いて書く | 変更が最も少ない。CS が落ちても書ける | 書き手が複数になる。古い版の Worker が新しいスキーマに書く。別マシンへ移せない。Store の境界ができない |
| **B: Store の境界と送信待ちキュー (採用)** | Worker は DB を開かない。書き込みは送信待ちキューから CS へ送る。読み出しは割り当てに入れるか、オンラインの問い合わせにする | DB の持ち主は一つのまま。版の違いは送る形式の中に閉じる。別マシンへそのまま広げられる | Store の切り出しが要る (ステップ 1)。CS が落ちている間は読み出し系の道具が使えない |
| C: 影の DB | Worker が手元に空の DB を持ってそこへ書き、CS が後から行ごと取り込む | ループの変更が少ない | 取り込みの側がすべての表の意味と id の付け替えを知る必要がある。どこで何が書かれたかがコードから見えない |

B を選ぶ。
A は方針 2 の「Worker は開始時に必要な文脈を受け取る」と、将来の別マシンへの移行に合わない。
さらに、reload の後も古いコードの Worker が動き続けるので、A では新しいスキーマに古いコードが書くことになる。
B なら、古い Worker が送るのは送信待ちキューの決まった形式だけで、スキーマに触れるのは常に新しい CS である。
C は取り込みの側の負担が A の問題を形を変えて抱え込むので採らない。

### 4.2 CS と Worker の通信方式

| 案 | 良い点 | 悪い点 |
|---|---|---|
| 標準入出力のパイプ (JSON-RPC) | 認証が要らない。作りが簡単 | CS が落ちるとパイプが切れ、繋ぎ直せない。方針 2 を満たさない |
| Unix ドメインソケット | ファイルの権限で守れる。ポートを使わない | Mac の中に閉じる。別マシンには別の方式が要る。ステップ 3 の画面との通信と別の仕組みになる |
| **HTTP と WebSocket (127.0.0.1、トークン、採用)** | ステップ 3 の画面との通信と同じ仕組みで済む。別マシンへは待ち受け先を変えるだけで広げられる。hyper と tower は reqwest 経由ですでに依存にある | ポートとトークンを管理する必要がある |
| gRPC | 型が付く | 依存が増える (tonic、prost)。webview から直接使いにくい |

HTTP と WebSocket を選ぶ。
TCP のアドレスとトークンだけで繋がり、Unix ドメインソケットや名前付きパイプのような OS に固有の通信を使わないので、Linux と Windows にもそのまま持っていける (方針 6、14 章)。
サーバーの部品には axum を足す (hyper 1 と tower の上に載るので、新しく入るのは axum 本体と WebSocket の部分だけである。推論)。
待ち受けは `127.0.0.1` のランダムなポートにし、ポートは `data_dir/server.json` (権限 0600) に書く。
CS は起動のたびにポートが変わるので、Worker は繋ぎ直すたびに `server.json` を読み直す。

### 4.3 認証情報の渡し方

| 案 | 良い点 | 悪い点 |
|---|---|---|
| a: リクエストのたびに CS に認証情報を尋ねる | Worker が秘密を長く持たない | 毎回 CS が要り、CS が単一障害点に戻る |
| **b: 開始時に要る分だけ渡し、更新は CS だけが行う (採用)** | 割り当てに、そのターンが使いうる提供元の認証情報と、使う MCP サーバーの認証情報だけを入れる。更新用のリフレッシュトークンは Worker に渡さない | CS が落ちている間にアクセストークンの期限が来ると、そのターンは止まる (下で扱う) |
| c: Worker が `auth.json` と Keychain を自分で開く | Mac の中では簡単 | 別マシンへ移せない。更新の排他はプロセスの中だけである (`refresh_locks`)。二つのプロセスが同時に更新すると、片方のリフレッシュトークンが無効になる |

b を選ぶ。
OAuth のリフレッシュトークンは更新のたびに新しいものに替わることがあり (anthropic の `to_cred` は応答に新しいリフレッシュトークンがあればそれを使う。確認済み)、更新する主体が二つあると片方の持つトークンが古くなる。
更新を CS だけに限れば、この競合は起きない。

「そのターンが使いうる提供元」は一つとは限らない。
チームのメンバーは役割ごとに別のモデルを使える。スキルの見直しは `smol` の役割のモデルで動き、`image_generate` は画像の役割のモデルで動く (確認済み)。
そのため割り当ての認証情報は提供元ごとの表にし、タスクのモデル、ボットの役割の表にあるモデル、web_search の提供元の分を入れる (5.3)。

CS が落ちている間に期限が来る場合の扱いは 5.7 に書いた。
要点は、Worker がステップの境目で止まり、送信待ちキューを閉じて終了し、次の DB の持ち主が `journal` から再開することである。
いまの再開の仕組みをそのまま使えるので、新しい待ちの状態を作らずに済む。

複数拠点に広げると、この案では更新が CS の IP アドレスから出て、利用が Worker の IP アドレスから出る。
その扱いは 13 章に書いた。

### 4.4 送れない結果の置き場

| 案 | 良い点 | 悪い点 |
|---|---|---|
| メモリだけ | 簡単 | Worker が落ちると消える |
| JSON Lines のファイル | 追記だけで済む | 途中で落ちたときの壊れた行の扱いと、送り済みの印の管理を自前で書く |
| **SQLite のファイル (採用)** | 書き込みがトランザクションで守られる。rusqlite はすでに依存にある。CS が同じ Mac でそのファイルを直接開いて取り込める | ファイルが一つ増える |

SQLite のファイルを選ぶ。
置き場は `data_dir/workers/<割り当ての id>/outbox.db` である。

### 4.5 Worker の粒度

| 案 | 良い点 | 悪い点 |
|---|---|---|
| **1 ターンごとに 1 プロセス (採用)** | いまの `run_turn` の単位と同じ。割り込みと取り消しはプロセスの終了で済む。落ちたときに失うのはそのターンだけ | ターンごとに起動の費用がかかる |
| タスクごとに常駐 | 起動はタスクで 1 回 | 待っているプロセスの管理と、入力のキューが CS と Worker の 2 箇所に分かれる |
| 常駐のプール | 起動の費用がない | 一つのツールがプロセスを落とすと同じプロセスのほかのタスクも巻き込む |

1 ターンごとに 1 プロセスを選ぶ。
起動の費用は、webview も DB のマイグレーションもない Rust のプロセスなので、1 秒より十分短い見込みである (推論、ステップ 2 で測る)。
プロンプトキャッシュは送るリクエストの中身で決まるので、プロセスが替わっても効く (推論)。
チームのメンバーとスキルの見直しはターンの中で動くので、同じ Worker の中で動く。
後回しになったスキルの見直しも、Worker が終わる前に済ませる (5.4)。

### 4.6 スタンドアローン復旧モードへの切り替え方

| 案 | 良い点 | 悪い点 |
|---|---|---|
| **起動時の引数 `--standalone` (採用)。ステップ 3 では画面からも同じ起動ができる** | DB の設定も動く CS も要らずに切り替えられる。意図して選ぶので、二つ目の書き手を誤って起動しない | 人が切り替える必要がある |
| DB の設定で切り替える | 画面から変えられる | 変えるのに DB と動く CS が要る。設定が残ったままになると、次の起動も復旧モードになる |
| CS が応答しなければ自動で切り替える | 手間がない | CS が遅いだけのときに二つ目の書き手を立ち上げかける。ロックで防げても、何が起きたかが分かりにくい |

`--standalone` を選ぶ。
ステップ 3 では、画面が CS に繋がらない状態が続いたときに「スタンドアローン復旧モードで起動」のボタンを出す。
押すと同じ引数で起動する (7.3)。

## 5. 詳細

### 5.1 実行ファイルと起動の形

実行ファイルは `ioti` 一つのままにする。
`main.rs` で役割を振り分ける。

| 起動のしかた | 役割 | 入る段階 |
|---|---|---|
| `ioti` | ステップ 2 までは Frontend client と CS を一つのプロセスで動かす。ステップ 3 からは Frontend client だけ | いま |
| `ioti worker` | Worker。標準入力から 1 行を読み、CS から割り当てを受け取って 1 ターンを動かす | ステップ 2 |
| `ioti --standalone` | スタンドアローン復旧モード。DB の持ち主と Frontend client と、タスクのターンの実行を一つのプロセスで動かす。CS の待ち受けは開かない | ステップ 2 |
| `ioti server` | 画面を持たない CS。OS の常駐サービスの仕組み (macOS は launchd の LaunchAgent、Linux は systemd の user unit) から起動する。CS 本体はその仕組みに依存しない (14.2) | ステップ 3 |

`main.rs` の振り分けは、いまの `shim::run_if_shim()` と同じ形にする。

```rust
fn main() {
    app_lib::shim::run_if_shim();
    app_lib::worker::run_if_worker(); // `ioti worker`: 1 ターンを動かして終わる
    app_lib::run()                    // `--standalone` と `server` は run の中で読む
}
```

CS は Worker を起動したら、標準入力に次の 1 行を書いて閉じる。

```json
{"lease_id": 812, "token": "使い捨てのトークン", "data_dir": "/Users/naot/Library/Application Support/net.udama.ioti"}
```

トークンを引数や環境変数でなく標準入力で渡すのは、`ps` で他のプロセスから見えないようにするためである。
`data_dir` を渡すのは、別の識別子の試験用のインスタンス (9.2) の Worker が本物の `data_dir` に書かないようにするためである。

### 5.2 Store の境界

ステップ 1 で、DB への書き込みと読み出しを二つの trait の裏に移す。

一つ目は ioti-core の `agent` に置く、ループと圧縮が書くものである。

```rust
/// エージェントループと圧縮が DB に書くもの。既定は harness.db に書く `DbStore`。
pub trait LoopStore: Send + Sync {
    fn append_message(&self, thread_id: i64, msg: &Message) -> anyhow::Result<()>;
    fn write_journal(&self, thread_id: i64, step: usize, state: &Value) -> anyhow::Result<()>;
    fn clear_journal(&self, thread_id: i64) -> anyhow::Result<()>;
    /// 返す参照は、同じターンの `record_tool` がどのリクエストのものかを指すのに使う。
    fn record_request(&self, rec: &RequestRecord) -> anyhow::Result<RequestRef>;
    fn record_tool(&self, rec: &ToolRecord) -> anyhow::Result<()>;
    fn record_memory_op(&self, op: &MemoryOp) -> anyhow::Result<()>;
    fn limit_wait(&self, thread_id: i64) -> anyhow::Result<Option<LimitWait>>;
    fn enter_limit_wait(&self, thread_id: i64, window: Window, error: &str) -> anyhow::Result<(LimitWait, bool)>;
    fn clear_limit_wait(&self, thread_id: i64) -> anyhow::Result<()>;
    fn commit_compaction(&self, thread_id: i64, c: &Compacted) -> anyhow::Result<()>;
    fn emit(&self, event: CoreEvent);
}
```

型の名前 (`RequestRef`、`MemoryOp`、`Window`、`Compacted` など) は案である。
`LoopParams` に `store: Arc<dyn LoopStore>` を足し、`compaction::maybe_compact` も `store` を受け取る形にする。
チャット、forget などの呼び出し元は `DbStore` を渡すので、動きは変わらない。
いま `thread::append_message` は行の id を返すが、ループの中ではその id を使っていないので、`()` を返す形にできる (推論、ステップ 1 で確かめる)。

二つ目はアプリの `tasks` に置く、ターンの実行部分が CS に頼むものである。

```rust
/// タスクのターンの実行部分が CS に頼むもの。1 プロセスでは DB に直接書く `DirectTaskStore`、
/// Worker では送信待ちキューと問い合わせに変える `RemoteTaskStore`。
pub trait TaskStore: LoopStore {
    // 書くだけのもの (送信待ちキューに入る。CS が落ちていても成功する)
    fn progress(&self, note: &str, percent: Option<i64>) -> anyhow::Result<()>;
    fn file_report(&self, body: reports::Body) -> anyhow::Result<()>;
    fn skill_read(&self, skill: &str) -> anyhow::Result<()>;
    fn integration(&self, r: &worktree::IntegrationRecord) -> anyhow::Result<()>;
    fn turn_result(&self, r: &TurnResult) -> anyhow::Result<()>;
    fn turn_end(&self) -> anyhow::Result<()>;
    // 残さない表示用のもの (CS が落ちていれば捨てる)
    fn activity(&self, status: &str, activity: Option<String>);
    // 答えが要るもの (オンラインの問い合わせ。CS が落ちていれば Err)
    fn ask(&self, q: Query) -> anyhow::Result<Value>;
    fn slot_release(&self) -> anyhow::Result<()>;
    fn slot_take(&self, cancel: &CancellationToken) -> anyhow::Result<bool>;
    fn fresh_credential(&self, key: &CredentialKey) -> anyhow::Result<Credential>;
}
```

`Query` の種類は次のとおりである。

| 種類 | 書き込みを伴うか |
|---|---|
| memory_search、memory_get | 伴わない |
| 開発用サーバーの操作 | 伴う (サーバーの起動と停止) |
| `report` (途中の報告。報告カードの番号と分岐点の id を返す) | 伴う |
| チームのメンバーの状態 (一覧、履歴、プレフィックス) | 伴わない |
| チームのメンバーの作成 (スレッドと `task_team` の行) | 伴う |
| スキルの判定 (`skills::judge` の数字の部分) | 伴わない |
| 回答待ちの判断があるか (`reports::open_for_task`) | 伴わない |
| スキルの見直しの枠 (一度に一つ) と、見直しのスレッドの作成 | 伴う |

問い合わせには「この番号までの書き込みを入れてから答える」という番号 (`after_seq`) を付ける。
CS は自分が入れた番号がそこに届くまで待ってから答えるので、Worker は自分の書いたものを読める。
たとえば `skills::judge` は DB の `tool_calls` からそのタスクの数字を出すので、ターンの書き込みがすべて入った後に答える必要がある (確認済み: `skills/judge.rs` の `judge` は DB を読む)。

書き込みを伴う問い合わせは、答えが届く前に切れて送り直すと 2 回動くおそれがある。
そこで CS は (割り当ての id、問い合わせの id) と答えを `lease_calls` に残し、同じ id で届いたら残した答えを返す。
いまの `skills::judge` は判定と一緒に `task_report` の `skill_feedback` を `skill_feedback` の表に書くが (確認済み)、これは `turn_result` の項目で入れる形に分け、判定の問い合わせは読むだけにする。
こうすれば、CS が落ちていて判定ができないときも、`skill_feedback` は失われない。

`tasks.rs` は次の二つに分ける。

- `tasks/control.rs`：キュー、枠、状態、取り消し、割り込み、起動時の再開、ターンの準備 (`plan_turn`)、ターンの後の処理 (`report`、`worktree::settle`)。CS で動く。
- `tasks/exec.rs`：`execute(plan: TurnPlan, store: Arc<dyn TaskStore>, cancel)`。`post_create` のフックから `agent::run`、報告の催促、スキルの見直し、統合、圧縮までを持つ。1 プロセスでも Worker でも同じコードが動く。

`exec.rs` が DB に直接触れないことは、テストで確かめる。
一つは、`exec.rs` のソースに `core.db` と `.db.with` が出てきたら落ちるテストである (core の `owners` のテストが `lib.rs` を読んでいるのと同じ形)。
もう一つは、`execute` を `PRAGMA query_only = ON` にしたメモリの DB を持つ Core で動かすテストである。
Store を通らない書き込みが残っていれば、そこでエラーになる。

### 5.3 ターンの準備と割り当ての中身

CS は枠を取った後、いまの `run_turn` の前半を行う。
利用上限の待ちが残っているターンは、いまと同じく枠を取らずに準備する。
準備は、入力の追記、`worktree::ensure`、`speculate::rewind`、`prepare` (プレフィックスの固定、履歴の読み込み、`turns::tell_skills`) である。
その結果を `TurnPlan` として JSON にし、割り当てとして `task_leases` に記録し、割り当てのディレクトリと `lock` のファイルを作ってから Worker を起動する。

```json
{
  "lease_id": 812,
  "kind": "turn",
  "task_id": 957, "thread_id": 12345, "bot_id": 1, "project_id": 1,
  "cwd": "/Users/naot/Library/Caches/net.udama.ioti/wt/1/957",
  "main_checkout": "/Users/naot/programs/my-harness",
  "model": { "...": "カタログの 1 行" },
  "effort": "high",
  "stream": { "session_id": "thread-12345", "message_cache": "short" },
  "context": {
    "system": [ "固定したプレフィックスのブロック" ],
    "messages": [ "いまのエポックの履歴" ],
    "tools": [ "MCP を除く道具の定義 (ToolDef)" ]
  },
  "needs_model": true,
  "tools": {
    "allowed": ["bash", "read", "..."],
    "mcp": [ "MCP サーバーの設定" ],
    "skills": { "view": { "bot": 1, "project": 1 }, "list": [ { "name": "ioti-design-doc", "path": ".../SKILL.md" } ] },
    "roles": { "...": "ボットの役割の表 (メンバー、見直し、image_generate が使う)" }
  },
  "settings": { "sandbox": null, "command_limits": [], "build_jobs": null },
  "integration": { "integrate": "ff", "default_branch": "main", "scope": { "...": "" }, "scope_check": false },
  "limit_wait": null,
  "credentials": {
    "anthropic": { "kind": "oauth", "access": "…", "expires": 1766000000000 },
    "openai": { "kind": "api_key", "key": "…" },
    "mcp:github": { "kind": "signed_in", "access": "…", "expires": 1766000000000 },
    "mcp:notes": { "kind": "env", "env": { "…": "…" } }
  }
}
```

道具の定義 (`context.tools`) は CS が作ったものをそのまま使う。
道具の定義はプロンプトキャッシュの鍵になるので (`agent::tool_defs` は名前で並べる。確認済み)、Worker が作り直したものに替えない。
Worker は `allowed` から同じコードで道具の実体を作り、その定義から出した `prefix::tools_hash` が `context.tools` のものと一致するかを確かめる。
一致しなければ、ターンを始めずに失敗にする (CS と Worker のコードの食い違いなので、テストで見つけるべきものである)。
MCP の道具は Worker がサーバーに繋いで足す (`with_mcp` と同じ順)。
MCP のサーバー (stdio のものはプロセスを起動する) に繋ぐのはツールの実行に当たるので、Worker で行う。

アクセストークンの期限が近いときは、CS が割り当てを作る前に更新しておく。
どこまで近ければ更新するかは実装で決める (案は 30 分)。
`task_leases` の `plan` には、認証情報を除いたものを残す。

### 5.4 Worker の中

Worker は次の順に動く。

1. 標準入力から 1 行を読む。
2. `data_dir/workers/<lease_id>/lock` にファイルロック (std の `File::lock`、Unix では `flock`) を取る。CS の見回りが一瞬ロックを試していることがあるので、取れるまで待つ形にする。このロックはプロセスが終わるまで持ち続け、CS が「Worker が生きているか」を知る手がかりにする (pid の再利用に影響されない)。ロックを取ってから割り当てを受け取るので、受け取った後の Worker は必ずロックを持っている。
3. `POST /worker/v1/claim` で割り当てを受け取る。
4. `outbox.db` を作る。
5. 割り当ての認証情報だけを入れた `AuthStore` と、それを使う `Router` を作る。OAuth と MCP のサインインのトークンの更新は自分でせず、`TaskStore::fresh_credential` で CS に頼む。
6. `Core` を作る。DB はメモリの空のもので、割り当ての `settings` だけを入れた後に `PRAGMA query_only = ON` にする。道具が `core.db.setting` で設定を読む部分は、これでそのまま動く。設定以外の表を読み書きする道具は、下の表のとおり `TaskStore` を通す形にステップ 1 で直す。
7. `GET /worker/v1/connect` で WebSocket を張る。
8. `tasks::exec::execute` を `RemoteTaskStore` で動かす。
9. 後回しになったスキルの見直しがあれば、それを済ませる。
10. `turn_end` を送信待ちキューに入れ、すべての受け取りが返ったら `workers/<lease_id>/` を消して終わる。CS に繋がらなければ、ファイルを残したまま終わる (5.8)。

Worker の中で起動するツールのプロセス (bash のコマンド、stdio の MCP サーバー) は Worker に結びつけ、Worker がどんな形で終わっても一緒に終わるようにする。
Worker が KILL されても、子のコマンドが worktree の中で動き続けないようにするためである。
いまの部品ではこれができない。
bash は tokio の `AsyncTree::spawn` で起動しているが (core の `tools/shell.rs`)、結びつける形 (`spawn_tied`) は std の `Tree` にしかない。
stdio の MCP サーバーは tokio の `Command` に `kill_on_drop` を付けて起動しているので (core の `mcp.rs`)、KILL で `Drop` が走らなければ残る。
そこで ioti-platform に `AsyncTree::spawn_tied` を足し、core の `tools/shell.rs` と `mcp.rs` は Worker の中ではそれで起動する。

道具ごとの動き方は次のとおりである。

| 道具 | 動く場所と DB に触れる部分の扱い | CS が落ちているとき |
|---|---|---|
| read、write、edit、grep、glob、bash | Worker。設定 `sandbox` はメモリの DB から読む | 使える |
| web_search、web_fetch | Worker。認証情報は割り当てから | 使える |
| image_generate | Worker。ボットと役割は割り当てから読む。いまは `bots::of_thread` と `bots::get` で DB から読み、生成の後に `stats::record_request` で DB に直接書いているので (確認済み)、`LoopStore::record_request` を通す形に直す | 使える |
| MCP の道具 | Worker。設定と認証情報は割り当てから。サインインのトークンの更新は `fresh_credential` | 固定のトークンなら使える。サインインのトークンは期限まで使える |
| skill | Worker。見える範囲 (`skills::View`) と一覧は割り当てから読み、ファイルを読む。読んだ記録は送信待ちキューへ | 使える |
| task_progress、task_report | Worker から送信待ちキューへ | 使える (CS に届くのは繋ぎ直した後) |
| report (途中の報告) | 問い合わせ。報告カードの番号と、分岐点の git の ref の名前に使う id (`task_forks`) を CS から受け取る。分岐点の保存 (`speculate.rs` の git の操作) は Worker が行う | エラーを返す。文面で「CS に繋がらないので使えない。task_report は使える」と伝える |
| team_message | Worker。メンバーの状態と作成は問い合わせ。メンバーのターンは Worker の中で動く | エラーを返す |
| memory_search、memory_get | 問い合わせ | エラーを返す。文面で「CS に繋がらないので使えない」と伝える |
| 開発用サーバーの道具 | 問い合わせ (サーバーのプロセスは CS が管理する) | エラーを返す |

スキルの判定は問い合わせなので、CS が落ちているときは判定なしになり、見直しは行わない。
見直しの枠 (一度に一つ) も、いまは `core.state` の中にあって Worker ごとに別々になってしまうので、問い合わせにする。
いまの `skills_review` は何があってもターンを失敗させない作りなので、この扱いと合う (確認済み)。

### 5.5 CS と Worker のやり取り

HTTP のエンドポイントは二つである。

| エンドポイント | 中身 |
|---|---|
| `POST /worker/v1/claim` | 使い捨てのトークンと引き換えに `TurnPlan` と、割り当て専用のトークンを返す。割り当てが `starting` のときだけ成功し、同じトランザクションで `running` にする。2 回目と、`lost` になった割り当てへの要求は拒む |
| `GET /worker/v1/connect` | WebSocket。割り当て専用のトークンで認証する |

CS は割り当て専用のトークンのハッシュを `task_leases` に残す。
CS が起動し直しても、Worker は同じトークンで繋ぎ直せる。

WebSocket で流す通知の種類は次のとおりである。

| 向き | 種類 | 中身 |
|---|---|---|
| Worker から CS | `hello` | `lease_id`、pid、手元の最後の番号 |
| Worker から CS | `item` | 送信待ちキューの項目 (`seq`、`kind`、`body`)。CS は DB に入れて `ack` を返す |
| Worker から CS | `live` | 残さない表示用のイベント (`CoreEvent::Stream`、`ToolStarted`、`activity`) |
| Worker から CS | `call` | オンラインの問い合わせ (`id`、`op`、`args`、`after_seq`) |
| Worker から CS | `cancel_ack` | `cancel` を受け取ったこと。統合の途中なら `integrating: true` を付ける |
| CS から Worker | `welcome` | CS が入れ終えた最後の番号。Worker はその次から送り直す |
| CS から Worker | `ack` | 入れ終えた番号 |
| CS から Worker | `reply` | 問い合わせの答え (`id`、`result` か `error`) |
| CS から Worker | `cancel` | 割り込みか取り消し (`reason`: `interrupt` か `cancel`) |

CS は `live` で受けたイベントを同じ形のまま、CS のイベントの配信 (`core.events`) に流し直す。
こうすると、いまの `shell::forward_events` (画面への中継) と `watch_status` (ストリームからタスクの状態を作る処理) が変更なしで動く。

タスクの状態 (`thinking`、`working` と、その間の道具の名前) を書くのは CS だけである。
CS はいまと同じく `watch_status` でストリームから状態を作り、`activity` (スキルの見直し中、枠を待っているなど、ストリームに出ないもの) もそのまま状態に映す。
状態は残さない表示用の扱いなので、CS が落ちている間の変化は捨てる。
ターンの最後の状態 (`done`、`failed`) は `turn_result` の項目で決まる。
利用上限の待ちの `LimitWait` のイベントは、CS が `limit_enter` と `limit_clear` の項目を入れたときに出す。
文字の差分は残さないので、繋ぎ直した後の画面は DB から読み直す (いまの `core-resync` と同じ扱い)。

### 5.6 送信待ちキューと取り込み

Worker の手元の `outbox.db` の形は次のとおりである。

```sql
CREATE TABLE items (
  seq INTEGER PRIMARY KEY,      -- 1 から増える
  kind TEXT NOT NULL,           -- 下の表の種類
  body TEXT NOT NULL,           -- JSON
  v INTEGER NOT NULL,           -- 形式の版
  created_at INTEGER NOT NULL
);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- meta: lease_id、acked (CS が返した最後の番号)、closed (もう書かない印)
```

項目の種類は次のとおりである。

| kind | CS が DB に入れるもの |
|---|---|
| `message` | `thread::append_message` (`events` と `events_fts`) |
| `journal`、`journal_clear` | `journal` の行 |
| `request`、`tool` | `requests` と `tool_calls`。`tool` は同じ送信待ちキューの `request` の番号で親を指す |
| `memory_op` | 圧縮が書く `memory_ops` の行 |
| `limit_enter`、`limit_clear` | `limit_waits` の行。入れたときに `LimitWait` のイベントを出す |
| `progress` | `tasks` の `note`、`percent` |
| `report` | `task_report` の報告。`turn_result` を入れるまで割り当てに結びつけて残す |
| `skill_read`、`skill_review` | `skill_reads`、見直しの記録 |
| `integration` | `tasks` の `merge_state`、`merged_sha` など |
| `turn_result` | ターンの結果 (`done`、`failed`)、統合の結果、`skill_feedback`、`record_turn` の中身。CS はここで状態を書き、`report` (報告カード) と `worktree::settle` を行う |
| `compaction` | `thread::commit_compaction` |
| `turn_end` | 割り当ての終わり。CS は割り当てを `ended` にし、`task_inputs` の入力をスレッドへ移し、入力があれば次の割り当て (`starting` の行) を作る。この三つは一つのトランザクションで行う。割り当てが `reason = cancel` なら、入力はスレッドへ移すだけで次の割り当ては作らない |

ターンの後の処理の順序は、いまと同じく報告、片付け、圧縮の順になる。
Worker は `turn_result` を送ってから圧縮を行い、その後に `turn_end` を送る。
圧縮が終わるまで割り当ては続くので、そのスレッドに書くのは Worker だけである (5.10)。
`worktree::settle` が worktree を消しても、圧縮は worktree を使わないので困らない。
Worker のプロセスの作業ディレクトリは worktree の外 (`data_dir`) にしておく。

CS の DB の側には次の表を足す (`src-tauri/schema/60_task_leases.sql`)。

```sql
CREATE TABLE IF NOT EXISTS task_leases (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  thread_id INTEGER NOT NULL,
  kind TEXT NOT NULL,           -- turn|integrate
  state TEXT NOT NULL,          -- starting|running|cancelled|ended|lost
  reason TEXT,                  -- cancelled のとき interrupt|cancel
  pid INTEGER,
  holds_slot INTEGER NOT NULL DEFAULT 0, -- 同時実行の枠を持っているか (5.11)
  token_hash TEXT,              -- 割り当て専用のトークンのハッシュ
  plan TEXT NOT NULL,           -- 渡した TurnPlan (認証情報は除く)
  applied_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  ended_at INTEGER
);
-- 送信待ちキューの request の番号から requests.id を引く表 (CS が起動し直した後も tool の親を引けるように)
CREATE TABLE IF NOT EXISTS lease_requests (
  lease_id INTEGER NOT NULL REFERENCES task_leases(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  request_id INTEGER NOT NULL,
  PRIMARY KEY (lease_id, seq)
);
-- 書き込みを伴う問い合わせの答え (送り直されても 1 回だけ動かす)
CREATE TABLE IF NOT EXISTS lease_calls (
  lease_id INTEGER NOT NULL REFERENCES task_leases(id) ON DELETE CASCADE,
  call_id INTEGER NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (lease_id, call_id)
);
-- 割り当ての間に届いたタスクへの入力 (割り当てが終わったらスレッドへ移す)
CREATE TABLE IF NOT EXISTS task_inputs (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  origin TEXT NOT NULL,         -- human|bot|system
  created_at INTEGER NOT NULL
);
```

一つの項目を入れるときは、DB の変更と `applied_seq` の更新 (`request` なら `lease_requests` の行も) を同じトランザクションで行う。
`seq` が `applied_seq` 以下の項目は入れずに `ack` だけを返す。
こうすると、送り直しで同じ項目が 2 回届いても 1 回だけ入る。

取り消された割り当て (`state = cancelled`) からの `activity` は映さない。
いまの `set_turn_status` が取り消し後の状態を書かないのと同じ決まりである。
メッセージ、統計、報告は取り消し後でも入れる (取り消すまでに起きたことの記録なので)。
`ended` と `lost` の割り当てからの WebSocket の接続と項目は拒む。
`lost` にするのは送信待ちキューのファイルを取り込み終えた後なので、拒んで失うものはない。

取り込みは同じコードを二つの経路から呼ぶ。

- WebSocket で届いた項目を順に入れる。
- ファイルから入れる。DB の持ち主は、起動時と数秒おきに `data_dir/workers/*/` を見回る。見回りは、見つけた割り当てごとに 5.8 の表と同じ処理を呼ぶ。

### 5.7 認証情報の更新

Worker は OAuth のアクセストークンの期限が 60 秒より近づくと、`fresh_credential` で CS に新しいものを頼む (いまの `oauth_fresh` が更新を始める時機と同じ)。
MCP のサインインのトークンも同じである。
CS は自分の `AuthStore` で更新し、アクセストークンと期限だけを返す。

CS に繋がらないときは、Worker は次のように動く。

1. 実行中のツールの呼び出しは最後まで待ち、結果を送信待ちキューに入れる。
2. 次のリクエストを送る前で止まる。この時点で `journal` の項目は入っているので、再開できる状態である。
3. 送信待ちキューを閉じ、`lock` を放して終わる。
4. DB の持ち主 (戻ってきた CS か、スタンドアローン復旧モード) が送信待ちキューを取り込む。`journal` の行と、モデルの番で止まった履歴が残っているので、いまの再開の仕組み (`tasks::start` と同じ判定) で新しい割り当てを作って続ける。

アクセストークンの寿命は提供元ごとに違い、どれだけ長いかは確かめていない (未検証)。
寿命が数時間あれば、CS の再起動や短い停止の間に止まることはまずない。

### 5.8 CS が落ちたときと戻ったとき

Worker は WebSocket が切れると、1 秒から始めて最大 10 秒の間隔で繋ぎ直しを試しながら、ターンを続ける。
繋ぎ直すたびに `server.json` を読み直す (CS のポートが変わっているため)。
その間の書き込みはすべて送信待ちキューにたまる。

ターンが終わったときに繋がっていなければ、Worker は送信待ちキューに `closed` を書いて終わる。
同じディスクにあるので、繋ぎ直すのを待ち続ける必要はない。

DB の持ち主 (CS かスタンドアローン復旧モード) は、起動したときに次の順で動く。

1. `db-owner.lock` を取る (6.2)。
2. `ended` でも `lost` でもない割り当ては、下の表のとおりに扱う。
3. 生きている Worker の割り当てのうち、枠を持っているもの (`holds_slot`) の数だけ、同時実行の枠を取った状態にする (5.11)。
4. `task_inputs` に行が残っているタスクは、それをスレッドへ移して始める (取り消し済みのタスクは移すだけにする)。
5. いまの `tasks::start` と同じ再開の判定を行う。ただし、生きている Worker を持つタスクと、2 と 4 で決着したタスクは除く。

順序を 2 から 5 の形に決めておくのは、取り込む前に再開の判定をすると、すでに終わったターンを `journal` の行を見て再開してしまうからである。

| 割り当ての状態 | `lock` | CS の動き |
|---|---|---|
| `running` か `cancelled` | 取れない (Worker が生きている) | そのタスクを再開しない。Worker の `hello` を待ち、`welcome` で入れ終えた番号を返す。`cancelled` なら繋がったときにもう一度 `cancel` を送る |
| `running` か `cancelled` | 取れる (Worker が終わっている) | 送信待ちキューのファイルを取り込む。`turn_end` があれば普通に終わらせる。なければ 5.9 の扱いにする |
| `starting` | 取れない | Worker が割り当てを受け取る前である。作ってから 60 秒たっても `claim` が来なければ pid に TERM を送り、5.9 の扱いにする |
| `starting` | 取れる | 作ってから 60 秒たっていて、pid のプロセスもいなければ、Worker が受け取る前に落ちたと見なす。`lost` にして、新しい割り当てを作る (受け取る前なので、何も実行していない)。60 秒たっていなければ、まだロックを取る前の Worker かもしれないので何もしない |

いまの `limits::prune` は `journal` の行のないスレッドの利用上限の待ちを消すが、Worker の `journal` の項目も CS が DB に入れるので、この判定はそのまま使える (推論)。

### 5.9 Worker が落ちたとき

Worker のプロセスが落ちると、`lock` が外れ、WebSocket が閉じる。
CS は WebSocket が閉じたら `lock` を試し、取れれば送信待ちキューのファイルの残りを取り込んで、割り当てを `lost` にする。

その後の扱いは次のとおりである。

- その割り当てで `turn_result` がすでに入っていれば、ターンは終わっている (落ちたのは圧縮か見直しの途中)。割り当てを `lost` にするだけで、状態も報告カードも変えない。圧縮は次の機会 (次のターンの終わり) に回す。
- `kind = integrate` の割り当てなら、`merge_state` を保留に戻すだけにする。
- 割り当てが `cancelled` で `reason` が `cancel` なら、再開しない (タスクは取り消し済み)。
- `reason` が `interrupt` なら、積んである入力で次の割り当てを作る。
- それ以外は、いまの `tasks::start` と同じ判定にする。`journal` の行があるか、履歴がモデルの番で止まっていれば、新しい割り当てで再開する。結果のなかったツール呼び出しは、いまの仕組みで "Interrupted" の結果になり、再実行はしない。
- どちらでもなければ (報告の催促、スキルの見直し、統合の途中で落ちた場合)、いまと同じく `failed` にする。その割り当てで `report` の項目が入っていれば、それで報告カードを作る (いまは報告がメモリにしかなく、再起動で失われる)。

### 5.10 割り込みと取り消し

ユーザーかボットがタスクにメッセージを送ると、CS は次のように動く。

1. 入力を `task_inputs` に書く。CS が落ちても入力は失われない。
2. 割り当てを `cancelled` (`reason = interrupt`) にして、Worker に `cancel` を送る。
3. Worker はすぐに `cancel_ack` を返し、取り消しのトークンを立てる。いまのループはそこで `Aborted` で返るので、その結果と `turn_end` を送り、終わる。
4. CS は `turn_end` を入れたら、`task_inputs` の入力をスレッドに追記し、新しい割り当てを作る。

一つのタスクのスレッドに書くのは、割り当てがある間はその Worker だけで、ない間は CS だけである。
入力の追記を割り当ての終わりまで待つのはこのためで、いまの `run_turn` も次のターンの始めに追記している (確認済み)。

Worker が `cancel` に 10 秒たっても `cancel_ack` を返さなければ、CS は Worker の pid に TERM を送る。
Worker は TERM を受けると取り消しのトークンを立て、ツールのツリーを落としてから終わる。統合の途中なら、統合を終えてから終わる (下の段落)。
さらに 3 秒たっても終わらなければ KILL を送る。
ツールのツリーは Worker に結びついているので (5.4)、KILL でもコマンドは残らない。
その後は 5.9 と同じ扱いになる。

統合 (`worktree::integrate`) は取り消しのトークンを受け取らない (確認済み)。
統合の途中で `cancel` を受けた Worker は、`cancel_ack` に `integrating: true` を付けて返し、統合を終えてから止まる。
CS はその間は TERM も KILL も送らない。
rebase や早送りの途中で止めると、リポジトリが半端な状態に残るからである。
TERM で止めにきた場合 (スタンドアローン復旧モードからの取り消し、7.1) も、Worker は統合を終えてから止まるので、どちらの経路でも同じ扱いになる。
統合が固まると取り消しが効かないのは、いまと同じである (いまも統合は取り消しのトークンを受け取らない)。

取り消し (`task_cancel`) も同じ流れで、`reason` が `cancel` になり、新しい割り当ては作らない。

### 5.11 同時実行の枠と利用上限の待ち

枠 (`Slots`) は CS が持つ。
CS は枠を取ってから Worker を起動する (利用上限の待ちが残っているターンは、いまと同じく枠を取らずに起動する)。
枠は割り当ての id ごとに持つ。`task_leases` の `holds_slot` に、その割り当てが枠を持っているかを書く。
`slot_take` と `slot_release` は、同じ割り当てから何度届いても結果が同じになる (持っているのに取る、持っていないのに返す、は何もしない)。
CS が起動し直したときは、生きている Worker の割り当てのうち `holds_slot` が立っているものの数だけ枠を取った状態から始める (5.8)。利用上限の待ちで枠を返している割り当ては数えない。

利用上限の待ちに入ると、いまのループは枠を返し、待ち終わってから取り直す (`TurnSlot`)。
Worker では、この返却と取り直しを `slot_release` と `slot_take` の問い合わせにする。
CS が落ちているときは、返却も取り直しもせずにそのまま続ける。
このとき、先に枠を返した Worker が取り直さずに続けるので、枠の数を一時的に超えることがある。
超えることは許し、CS が戻ったら 5.8 の 3 で実際の数に合わせる。
CS が落ちている間は新しい Worker を起動しないので、超えるのは CS が落ちる前に枠を返していた Worker の数までである。

### 5.12 ターンの後の git の統合

統合 (rebase、`pre_merge` のフック、本体の既定のブランチの早送り) は Worker が行う。
`pre_merge` と `post_create` のフックはいまは空だが、中身が入れば cargo のテストのような重い処理になりうる。
それを CS に置くと方針 1 に反するので、Worker に置く。

いまの worktree のロックはプロセスの中の static なので、ステップ 1 でファイルロックに替える。
置き場は `data_dir/locks/<リポジトリのパスのハッシュ>.{repo,merge,fetch}.lock` で、shim と同じく std の `File::try_lock` (Unix では `flock`) を使う。
これで、Worker 同士の間でも、Worker と CS (worktree の作成) の間でも排他が効く。

統合の前に「回答待ちの判断があるか」(`reports::open_for_task`) を問い合わせる。
CS が落ちていれば、いまのコードがエラーのときにする扱いと同じく「保留」にする (確認済み: `unwrap_or_else(|e| { ...; true })`)。
保留の理由が「CS に繋がらなかった」だけなら、CS はその `turn_result` を入れたときに、統合だけを行う割り当て (`kind = integrate`) を作る。
これはいまの `task_merge` と同じ処理を Worker で動かすものである。

### 5.13 Frontend client と CS (ステップ 3)

- 148 個の Tauri コマンドのうち、データを扱うものを `POST /api/<コマンド名>` で受ける。引数と戻り値の JSON はいまの invoke と同じにし、`src/api.ts` の `invoke` を `call` (fetch) に置き換えれば済むようにする。
- `State<'_, AppState>` を受けるコマンドは 140 個ある (確認済み)。どれも `&AppState` を受ける普通の関数に直して CS に移す。機械的な書き換えである。
- `tool_output_image` はバイナリ (`tauri::ipc::Response`) を返すので、JSON の形に収まらない。`GET /api/tool_output_image?path=...` で画像のバイト列をそのまま返す。
- 窓、OS 通知、リンクを開く操作、フォントのような OS に結びつくものは、Frontend client の Tauri コマンドとして残す。
- イベントは `GET /api/events` の WebSocket で流す。いまの `core-event`、`core-resync`、`login-ui`、`navigate` をそのまま載せる。
- Frontend client は起動時に `data_dir/server.json` からポートとトークンを読む。WebSocket が切れたら画面の上に「CS に繋がっていません」と出し、繋ぎ直しを続ける。30 秒続いたら「スタンドアローン復旧モードで起動」のボタンを足す。
- CS は `~/Library/LaunchAgents/net.udama.ioti.server.plist` の LaunchAgent (`KeepAlive` あり) で動かす。窓を閉じても、Frontend client が落ちても、タスクと Discord は止まらない。
- LaunchAgent は macOS での置き方である。CS 本体は launchd に固有の仕様 (ソケットの受け渡しなど) を使わず、`ioti server --identifier <識別子>` の 1 行で前景で動き、止める要求で片付けて終わる形にする。Linux では同じ 1 行を systemd の user unit に書く (14.2)。
- Tauri の CSP に `connect-src http://127.0.0.1:* ws://127.0.0.1:*` を足す。

## 6. DB と単一の正本

### 6.1 書き手

harness.db に書くのは次のものだけである。

| 書き手 | いつ |
|---|---|
| DB の持ち主 (CS かスタンドアローン復旧モード) | いつも |
| shim の `record_wait` | 同時実行数を制限するコマンドが枠を待ったとき (`command_waits` だけ。いまのまま) |

Worker は harness.db を開かない。
これもテストで確かめる。
harness.db のない一時の `data_dir` で `ioti worker` に 1 ターン動かさせ、終わった後も harness.db ができていないことを確かめる (`Core::open` を呼べばファイルができるので、呼んでいれば落ちる)。

### 6.2 DB の持ち主の排他

CS とスタンドアローン復旧モードは、起動するとすぐに `data_dir/db-owner.lock` にファイルロック (std の `File::try_lock`、待たない) を取る。
取れたら、ファイルの中身を自分の pid と役割 (`server` か `standalone`) に書き替える。
取れなければ、中身の pid と役割を示して終わる。

これで、CS が生きているのにスタンドアローン復旧モードを起動してしまうことも、アプリを二つ起動してしまうことも防げる。
プロセスが落ちればロックは OS が外すので、落ちた後に残ったロックを手で消す必要はない。

### 6.3 WAL とスキーマ

- DB の持ち主が一つなので、いまの設定 (WAL、busy_timeout 5 秒) のままでよい。
- スキーマのマイグレーションは DB の持ち主が起動時に行う。いまの `Db::open_with` のままである。
- Worker は送信待ちキューの形式 (`v`) だけを知っていればよい。CS は知らない `v` の項目を入れずに残し、警告を出す。手で確かめてから取り込み直せるように、ファイルは消さない。

## 7. スタンドアローン復旧モード

### 7.1 何が起きるか

`ioti --standalone` で起動すると、いまのアプリと同じ 1 プロセスの形で動く。

- `db-owner.lock` を取り、harness.db を直接開く。
- 画面、チャット、ルーチン、Discord を動かす。Selfupgrade に話しかけて、Discord からも画面からも復旧の作業を頼める。
- タスクのターンは Worker を起動せず、プロセスの中で `tasks::exec::execute` を `DirectTaskStore` で動かす。
- CS の HTTP の待ち受けは開かない。CS に固有のコード (待ち受け、割り当て、WebSocket の取り込み) が壊れていても起動できるようにするためである。
- 送信待ちキューのファイルの見回り (5.6) は行う。
- 生きている Worker のタスクは、その Worker が終わって `lock` が外れるまで再開しない。その間にそのタスクへ届いた入力は `task_inputs` に積むだけにし、プロセスの中で新しいターンを始めない。取り消しは Worker の pid に TERM を送って行う (WebSocket がないので `cancel` を送れないため。統合の途中なら Worker は統合を終えてから止まる)。
- 5.6 と 5.8 の「次の割り当てを作る」は、スタンドアローン復旧モードでは「プロセスの中でターンを始める」と読み替える。`lock` が外れた後の積んだ入力も、こうして始める。

### 7.2 ステップ 2 の間の手順

ステップ 2 では CS はアプリのプロセスの中にある。
アプリが起動しない、または固まったときは次のようにする。
実行ファイルの場所は、本体のチェックアウト (`~/programs/my-harness`) で作った開発ビルドの場合である。

```sh
DATA="$HOME/Library/Application Support/net.udama.ioti"
# 1. 固まったアプリが残っていれば止める (db-owner.lock の 1 行目がその pid)
kill "$(head -1 "$DATA/db-owner.lock")"
# 2. スタンドアローン復旧モードで起動する
"$HOME/programs/my-harness/target/debug/ioti" --standalone
```

`pkill ioti` は使わない。
Worker も同じ `ioti` の実行ファイルなので、実行中のタスクまで止めてしまう。

復旧の作業が終わったら、スタンドアローン復旧モードの窓を閉じて終わらせ、いつもどおりアプリを起動する。
DB は同じファイルなので、移し替えるものはない。
スタンドアローン復旧モードの中で実行中だったタスクは、いまの再開の仕組みで続きから動く。

### 7.3 ステップ 3 からの手順

ステップ 3 では CS は launchd の下で動く。
落ちても launchd が起動し直すので、起動し直しても落ち続けるときにスタンドアローン復旧モードを使う。

```sh
# 1. launchd に CS を起動し直させないよう外す
launchctl bootout gui/$(id -u)/net.udama.ioti.server
# 2. 画面の「スタンドアローン復旧モードで起動」を押す。手で起動するなら次の 1 行
"$HOME/programs/my-harness/target/debug/ioti" --standalone
# 3. 直したら、スタンドアローン復旧モードを終わらせてから CS を戻す
launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/net.udama.ioti.server.plist"
```

画面のボタンは、`db-owner.lock` を取れるかを先に確かめ、取れないときは持っている pid を示して止める。

上の手順は macOS のものである。Linux で systemd の user unit から動かす場合は、1 を `systemctl --user stop ioti-server.service`、3 を `systemctl --user start ioti-server.service` に置き換える (unit の名前は 14.2 の雛形で決める)。

### 7.4 防げることと防げないこと

| 壊れたところ | スタンドアローン復旧モードで復旧できるか |
|---|---|
| CS の待ち受け、割り当て、WebSocket、取り込みのコード | できる (使わない) |
| Worker の起動と繋ぎ直しのコード | できる (使わない) |
| 画面と CS の間の HTTP のコード (ステップ 3) | できる (1 プロセスなので使わない) |
| DB の層、マイグレーション、チャットのターンなど共通のコード | できない。git で前の版に戻してビルドし直す手作業になる |
| harness.db のファイルそのもの | できない。この設計の範囲の外である |

## 8. 段階的移行

### 8.1 ステップ 1: Store と実行ループの境界の整理

1 プロセスのままで、動きは変えない。

- ioti-core: `agent::LoopStore` と `DbStore` を足し、`LoopParams` に `store` を足す。`agent.rs`、`limits.rs`、`compaction.rs` の DB への書き込みを `store` に通す。ioti-core を変えるので、`app-against-core-branch` のスキルの手順で、core のブランチに対してアプリを作って試し、core を先に取り込む。
- ioti-core: `image_generate` が DB から読んでいるボットと役割は、外から渡せる形にする。
- my-harness: `tasks.rs` を `tasks/control.rs` と `tasks/exec.rs` に分け、`TurnPlan` (5.3) と `TaskStore` (5.2) と `DirectTaskStore` を足す。タスクの道具 (`tools/tasks.rs`、`tools/reports.rs`、メモリの道具、開発用サーバーの道具、`skill`、`team.rs`、`speculate.rs`、`skills_review.rs`) は、DB に触れる部分を `TaskStore` に通す。
- my-harness: `skills::judge` から `skill_feedback` の書き込みを分ける (5.2)。
- my-harness: `worktree.rs` の三つのロックをファイルロックに替える (5.12)。
- ioti-router: `AuthStore` に、OAuth とサインインのトークンの更新を外に頼むための trait を足す (Worker で使う)。

終わりの条件は次のとおりである。

- いまのテストがすべて通る。
- `exec.rs` に `core.db` が出てこないことを確かめるテストと、`query_only` の Core で `execute` が動くテストが通る (5.2)。
- 台本どおりに答える LLM (`ScriptedLlm`) で 1 ターンを動かし、スレッドの `events` の中身が分ける前と同じになる。

### 8.2 ステップ 2: Worker のプロセス分離

この段階では、Frontend client と CS は一つのプロセス (いまのアプリ) のままである。

- `ioti worker` (5.1、5.4) と `RemoteTaskStore`、送信待ちキュー (5.6) を足す。
- アプリのプロセスの中に CS の待ち受け (axum、`127.0.0.1` のランダムなポート、`server.json`) と、`/worker/v1/claim`、`/worker/v1/connect` を足す。
- `task_leases`、`lease_requests`、`lease_calls`、`task_inputs` の表と、取り込みの処理と、送信待ちキューのファイルの見回りを足す。
- ioti-platform: 親が死んでも残る子を起動し、`Tree` を落としても殺さない `Tree::spawn_detached` を足す。Worker の起動に使う。
- ioti-platform に `AsyncTree::spawn_tied` を足し、Worker の中の bash と stdio の MCP サーバーをそれで起動する (5.4)。
- 起動時の順序 (5.8) と、割り込み、取り消し (5.10)、枠の数え直し (5.11) を `tasks/control.rs` に足す。
- `--standalone` と `db-owner.lock` を足す (6.2、7.1)。

終わりの条件は次のとおりである。

- タスクの実行中に `bun run reload rust` をしても、タスクのターンは止まらず、ツール呼び出しが "Interrupted" にならない。
- タスクの実行中にアプリのプロセスを `kill -9` で落とし、起動し直すと、その間の結果が 1 回だけ入り、画面に出る。
- アプリが落ちたままでターンが終わったとき、送信待ちキューのファイルが残り、次の起動で取り込まれる。
- Worker を `kill -9` で落とすと、bash のコマンドも止まり、タスクが `journal` から続きを始める。
- `--standalone` で起動でき、CS が生きているときは `db-owner.lock` で断られる。

### 8.3 ステップ 3: Frontend client と CS の HTTP と WebSocket での分離

- `ioti server` を足す。`data_dir` は、すでにある `ioti_platform::dirs::data(<識別子>)` で決める。識別子は引数 `--identifier` で渡し (LaunchAgent の plist に書く)、既定だけを `net.udama.ioti` にする。試験用のインスタンス (9.2) の CS が本物の harness.db を開かないようにするためである。古い識別子からの移し替え (`relocate`) は `ioti server` では行わず、済んでいないときは起動を断って、Frontend client かスタンドアローン復旧モードで一度起動するよう示す。
- Tauri コマンドを `POST /api/<コマンド名>` に載せ替え、イベントを `/api/events` の WebSocket で流す (5.13)。
- `src/api.ts` の `invoke` は fetch に、`listen` は WebSocket に置き換える。
- Frontend client に、繋がっていないときの表示とスタンドアローン復旧モードのボタンを足す。
- 常駐の定義ファイルを置く手順を足す。macOS は LaunchAgent の plist、Linux は systemd の user unit の雛形である (14.2)。

終わりの条件は次のとおりである。

- 窓を閉じても、Frontend client を `kill -9` で落としても、タスクと Discord が動き続ける。
- Frontend client を起動し直すと、繋ぎ直して同じ画面に戻る。
- CS を `kill -9` で落とすと、launchd が起動し直し、画面が繋ぎ直し、Worker の結果が入る。

## 9. 確かめ方

### 9.1 テスト

| 確かめること | どうやって |
|---|---|
| 実行部分が DB に直接触れない | `exec.rs` のソースを読むテスト。`query_only` の Core で `execute` を動かすテスト |
| 分けても結果が同じ | `ScriptedLlm` で 1 ターンを動かし、`events` の中身を分ける前のものと比べる |
| 同じ項目が 2 回入らない | 同じ送信待ちキューを 2 回取り込み、`events` と `requests` の行の数が変わらないこと |
| 書き込みを伴う問い合わせが 2 回動かない | 同じ `call_id` で 2 回問い合わせ、`task_team` の行が 1 行であること |
| 取り消し後の状態が上書きされない | `cancelled` の割り当てから `activity` を送り、`tasks.status` が `cancelled` のままであること |
| 起動時の順序 | 終わった Worker の送信待ちキュー (`turn_end` あり) と `journal` の行が残った状態で起動し、ターンが再開されないこと |
| ターンの結果の後に落ちても上書きしない | `turn_result` を入れた後に Worker を落とし、状態が `done` のままで、報告カードが 1 枚であること |
| 積んだ入力が残らない | `turn_end` の後、次の割り当てを作る前に CS を落とし、起動し直すと入力がスレッドへ移ってターンが始まること |
| 枠を二重に数えない | 利用上限の待ちで枠を返した Worker がいる状態で CS を起動し直し、待ちが終わった後の枠の数が 1 つ分であること |
| Worker が harness.db を開かない | harness.db のない `data_dir` で `ioti worker` を動かし、終わってもできていないこと |
| 道具の定義が一致する | CS と Worker で同じ割り当てから作った `tools_hash` が等しいこと |
| DB の持ち主が一人 | `db-owner.lock` を持つプロセスがいるときに `--standalone` が断られること |
| 送り直し | WebSocket を途中で切り、繋ぎ直した後に `welcome` の番号の次から送られ、抜けも重なりもないこと |

### 9.2 実機での確かめ

いま動いているアプリには触らず、`app-lifecycle-repro` のスキルの手順で、別の識別子の試験用のインスタンスを立てて行う。
ポート 1421 と 1423 は使わない。

- 8.2 と 8.3 の終わりの条件をそのまま試す。
- Worker 1 本あたりの起動の時間とメモリ (RSS) を測る。同時に 4 本 (`max_concurrent_tasks` の既定) 動かしたときの合計も測る。
- 同時に 4 本のタスクが書き込むときの、CS の取り込みの待ち時間を測る。

## 10. 作業の分け方

作業の単位には WK (Worker の分離) を付けた。
同じステップの中で、触るファイルが重ならないものは並行して進められる。

| 略号 | 中身 | 触る場所 | 前提 |
|---|---|---|---|
| WK-1a | `LoopStore` と `DbStore`、`LoopParams::store`、`image_generate` の読み出しの分離 | ioti-core の `agent.rs`、`limits.rs`、`compaction.rs`、`tools/image.rs` | なし |
| WK-1b | `tasks.rs` を制御と実行に分け、`TurnPlan`、`TaskStore`、`DirectTaskStore` を足す。DB に直接触れないことを確かめるテスト | `tasks.rs`、`tasks/`、`tools/`、`skills/`、`skills_review.rs` | WK-1a |
| WK-1c | worktree のロックをファイルロックに替える | `worktree.rs` | なし |
| WK-1d | `AuthStore` の更新を外に頼むための trait | ioti-router の `auth.rs` | なし |
| WK-2a | 待ち受け、`server.json`、四つの表、取り込み、見回り | `src-tauri/src/server/` (新規)、`schema/60_task_leases.sql` | WK-1b |
| WK-2b | `ioti worker`、`RemoteTaskStore`、送信待ちキュー | `src-tauri/src/worker/` (新規)、`main.rs` | WK-1b、WK-1d |
| WK-2c | `Tree::spawn_detached` と `AsyncTree::spawn_tied`、bash と MCP の起動の切り替え | ioti-platform の `process`、ioti-core の `tools/shell.rs`、`mcp.rs` | なし |
| WK-2d | 起動時の順序、割り込み、取り消し、枠の数え直し | `tasks/control.rs` | WK-2a、WK-2b、WK-2c |
| WK-2e | `--standalone`、`db-owner.lock` | `lib.rs` | WK-2a |
| WK-3a | `ioti server` と Tauri を使わない起動 | `lib.rs` | ステップ 2 |
| WK-3b | Tauri コマンドの HTTP への載せ替えとイベントの WebSocket | `commands/`、`server/` | WK-3a |
| WK-3c | `src/api.ts` の置き換え、繋がっていないときの表示 | `src/` | WK-3b |
| WK-3d | Frontend client の Tauri の部分、常駐の定義ファイル (LaunchAgent の plist と systemd の user unit の雛形) | `shell.rs`、`tauri.conf.json` | WK-3b |

WK-1a、WK-1c、WK-1d、WK-2c は互いに独立しているので、最初に並行して進められる。

## 11. 未確定の点とリスク

- チャットは CS に残る (方針 5)。CS が落ちると、チャットのターンと、チャットの中で動く bash などの道具も止まる。
- タスクは守られるが、方針 1 の「CS をツールの実行の単一障害点にしない」は、チャットについては満たさない。将来チャットも Worker に移すなら、会話ごとに常駐する Worker が要る (4.5 の常駐の案)。
- ステップ 3 で画面を持たない CS から OS 通知を出せるかは確かめていない (未検証)。アプリのバンドルの中の実行ファイルとして起動すれば出せる見込みである。出せなければ、Frontend client が動いているときは画面から出し、動いていないときは Discord に任せる。
- OAuth のアクセストークンの寿命は確かめていない (未検証)。短い提供元では、CS が止まっている間に Worker が止まりやすくなる (5.7)。
- Worker 1 本あたりのメモリと起動の時間は測っていない (未検証)。9.2 で測る。
- いまのプロセスの標本 (`process_samples`、`agent_samples`) は、標本を取るプロセスの中で動くループしか数えない (推論)。Worker のメモリと履歴の大きさは、Worker から標本を送る仕組みを足すまで統計に出ない。
- antigravity-cli は提供元の CLI のプロセスを動かす作りで、認証情報をどう渡すかは確かめていない (未検証)。割り当ての認証情報だけで動かない場合は、antigravity-cli のモデルのタスクだけ 1 プロセスで動かす逃げ道が要る。
- 大きなツールの出力 (`tool-outputs`)、報告の画像 (`report_images`)、ボットの作業場所は、同じディスクにあることを前提にしている。別マシンへ移すときは、ここを送る仕組みが要る (この設計の範囲の外)。
- 別マシンへ移すときは、Worker の生死を `lock` のファイルで見る方法が使えない。割り当てに世代の番号を付け、古い世代からの項目を断る形 (fencing token) が要る。
- shim はいまも harness.db に直接書く。Worker の bash の中の shim も同じなので、厳密には Worker のプロセスツリーから harness.db への書き込みが残る。失敗しても捨てる統計なので、Mac 単体の間はこのままにする。
- スタンドアローン復旧モードは同じコードを使うので、共通の部分の不具合からは復旧できない (7.4)。
- 送信待ちキューの形式を変えるときは、古い Worker が残っている間は古い `v` も入れられるようにしておく必要がある。
- 道具の定義のうち、DB から作る部分 (`skill` の説明文の一覧など) が CS と Worker で一致するかは、`tools_hash` の確かめで初めて分かる (推論)。一致しない道具は、割り当てに定義の材料を足して直す。
- 複数拠点に広げると、同じ OAuth のセッションが自宅と外出先の二つの IP アドレスから使われ、提供元に検知されて失効するおそれがある。LLM 通信の出口を提供元ごとに設定する仕組みが要る (13 章)。Mac 単体のステップ 1 から 3 では要らない。
- 13 章の出口を CS の機能にすると、CS が再起動する間は、自宅を通すと選んだ提供元の LLM のリクエストが止まり、流れている途中の応答は切れる (13.4)。ステップの境目で止めて `journal` から再開する形で吸収するが、CS の再起動の多さは測っていない (未検証)。
- 自宅を通す提供元が API 以外にどのホストへ繋ぐか (OAuth のトークンの交換など) は確かめていない (未検証)。CS の宛先の許可の一覧 (13.6) に漏れがあると、その提供元の通信が断られる。
- Secret Service のない Linux (画面のない Debian のサーバーなど) では、MCP のサインインのトークンを保管できない。ioti-router の `signin_store` は OS の保管の仕組みがないと失敗を返す (確認済み)。CS を Debian に置く前に、保管の境界 (14.2) に権限 0600 のファイルの実装を足す必要がある。
- いまの `ioti` は Tauri をリンクするので、Linux では画面を使わない `ioti server` でも webkit2gtk などの共有ライブラリがないと起動しない見込みである (推論)。画面のない機械で CS を動かすには、CS と Worker の経路を Tauri に依存しない形でビルドできるようにする (14.2)。
- Windows で Worker に止める要求を送る手段 (Unix の TERM に当たるもの) は確かめていない (未検証)。14.2 の `process::ask_to_quit` の Windows の実装で決める。

## 12. 決めること

ユーザーに残す選択はない。
比べて決められるものは、4 章で理由を添えて決めた。
13 章と 14 章の論点のうち、複数拠点と他の OS に固有のものは、ステップ 1 から 3 の範囲の外なので、その設計に入るときに決める。
14 章の境界の区分と、それを守る仕組み (14.3) はステップ 1 から適用する。

## 13. 複数拠点に広げるときの LLM 通信の出口 (将来の拡張)

この章はステップ 1 から 3 の範囲の外である。
自宅の Debian で CS を動かし、外出先の Mac などで Worker を動かすような複数拠点の構成に広げるとき、LLM 通信をどこから出すかの設定が要る。
その理由と、出口の置き方、方式、設定の論点を書いておく。
ステップ 1 から 3 では何も足さない。
方針 1 のとおり、Mac 単体では CS も含めて LLM 通信を中継するものは置かない。

### 13.1 なぜ要るか

Mac 単体では CS と Worker が同じ回線から出るので、提供元から見た接続元の IP アドレスは一つである。
複数拠点では、同じ OAuth のセッションが二つの IP アドレスから使われる。
4.3 の採用案では OAuth の更新は CS だけが行うので、更新のリクエストは自宅の IP アドレスから出て、そのアクセストークンを使う LLM のリクエストは外出先の Worker の IP アドレスから出る。
Worker が自宅と外出先の両方で動けば、同じトークンが使われる IP アドレスはターンごとにも変わる。
提供元がこれを不正利用の疑いとして検知し、セッションを失効させたり、アカウントに制限をかけたりするおそれがある。
どの程度の IP アドレスの変化で検知されるかは確かめていない (未検証)。
失効すればその提供元のタスクがすべて止まり、サインインし直すまで戻らないので、起きる前に防ぐ側に倒す。

そこで、Worker の LLM 通信を提供元ごとに「直接出す」か「自宅の拠点を通して出す」かを設定できるようにする。
自宅の拠点を通せば、更新も利用も、提供元からは自宅の IP アドレスに見える。

### 13.2 いまの通信の作り (確認済み)

- ioti-router の LLM のリクエストは、プロセスに一つの共有の `reqwest::Client` (`router/src/wire/http.rs` の `CLIENT`) から出る。OAuth の更新と利用上限の問い合わせは、`router/src/auth/oauth.rs` の `Net` が持つ別のクライアントから出る。Bedrock は自分でクライアントを作る。
- どのクライアントもプロキシを指定していない。指定がないとき、reqwest 0.13 は環境変数 (`HTTPS_PROXY`、`HTTP_PROXY`、`NO_PROXY` など) を読み、機能 `system-proxy` が有効なら OS のプロキシの設定も読む (reqwest と hyper-util のソースで確認)。IOTI のビルドで `system-proxy` が有効になっているかは確かめていない (未検証)。
- そのため、いまでもプロセスの環境変数でプロキシを通すことはできる。ただし効くのはプロセス全体で、提供元ごとには分けられない。core の MCP のクライアントも reqwest で同じ環境変数を読み、Worker の bash の子プロセス (git、curl など) も環境変数を受け継ぐので、道具の通信まで自宅を通ることになる。
- ioti-router の `reqwest` は機能 `socks` を有効にしていない。SSH の動的転送 (`ssh -D`) のような SOCKS のプロキシはこのままでは使えず、HTTP の CONNECT を受けるプロキシが要る。

### 13.3 出口の置き方の案

| 案 | 良い点 | 悪い点 |
|---|---|---|
| a: すべて直接出す (いまのまま) | 何も足さない。自宅の拠点が落ちても LLM と話せる | 13.1 の IP アドレスの食い違いが起きる |
| b: 自宅の拠点に CS とは別のプロセスで転送用のプロキシを置く (task #965 の版で推した案) | CS のプロセスの再起動に引きずられない | プロセスの起動と監視、待ち受けのポート、プロキシの認証の秘密を一つずつ増やす。Worker は CS とは別の接続先と秘密を機械ごとに持つ。どの宛先を通してよいかを知らないので、宛先を絞るには許可の一覧を別に持たせる。自宅の回線や自宅の機械が止まれば結局止まる |
| **c: CS の機能としてプロキシを持たせる (推す)** | 置くものが増えない (起動、監視、ポート、秘密)。Worker がすでに持つ CS への接続先と割り当て専用のトークン (5.5) でそのまま繋がる。OAuth の更新元と利用の出口が同じプロセスなので、IP アドレスが揃うことが構成で決まる。CS は割り当てでどの提供元を自宅から出すかを知っているので、宛先を絞れる (13.6) | CS が再起動する間は、自宅を通す提供元の通信が止まる (13.4 で吸収する)。CS のプロセスにトンネルの転送が乗る (LLM の通信の量は小さいので負荷は小さい見込み。推論) |
| d: Worker のプロセスの環境変数 `HTTPS_PROXY` で通す | コードの変更が要らない (13.2) | 提供元ごとに分けられず、道具の通信まで自宅を通る |
| e: CS が API のリクエストを受けて提供元へ送り直す (中継型) | Worker にアクセストークンを渡さずに済む | 提供元ごとの API の形とストリーミングを CS が扱う。ioti-router の送信の部分を CS 側にも持つ二重の作りになる。外部の CLI (antigravity-cli) には使えない。CS が中身とトークンをすべて見る |

複数拠点の設計に入るときの出発点として c を推す。
task #965 の版では、CS が落ちても通信が続く点を重く見て b を推していた。
しかし、b で CS と分けて得られるのは「CS のプロセスだけが止まっている間」の差だけである (13.4)。
その差と引き換えに、起動、監視、ポート、秘密、宛先の一覧を CS と別に持つことになるので、c の方が見合う。

### 13.4 単一障害点と方針 1 の整理

方針 1 の「CS を LLM 通信の単一障害点にしない」は、Mac 単体 (ステップ 1 から 3) で、CS の落下や再起動が実行中のタスクの LLM 通信を巻き込まないようにするためのものである。
ステップ 1 から 3 では、CS は LLM 通信を中継しない。
これは c を採っても変わらない。

複数拠点で「自宅から出す」と選んだ提供元は、どの案でも自宅の回線と自宅の機械に依存する。
別のプロセスにしても、自宅の停電、回線の断、機械の再起動で通信は止まる。
b と c で差が出るのは、自宅の機械は動いていて CS のプロセスだけが止まる場合に限られる。
ステップ 3 以降の CS は、画面とも Worker とも分かれた常駐のサーバーで、画面の更新では再起動しない。
再起動はアプリの本体の更新と不具合のときに限られる (推論)。

CS が再起動する間の扱いは次のとおりにする。

1. CS を通るトンネルが切れ、流れている途中の LLM の応答は失敗する。途中まで受けた応答は捨てる。
2. Worker は、5.8 の WebSocket の繋ぎ直しと同じ間隔 (1 秒から最大 10 秒) で CS に繋ぎ直しを試し、繋がったら同じリクエストを送り直す。
3. 繋がらないまま次の LLM のリクエストが要る状態が続くときは、5.7 の期限切れと同じく、ステップの境目で止まり、送信待ちキューを閉じて終わる。戻った CS が `journal` からそのタスクを続ける。どれだけ待ってから止めるかは、複数拠点の設計で決める。
4. `direct` (直接出す) と決めた提供元の通信と、bash などの道具の実行は、CS の再起動の影響を受けない。送信待ちキューの扱いも 5.8 と同じである。

いまの ioti-router に、通信の失敗の後でリクエストを送り直す仕組みがあるかは確かめていない (未検証)。
なければ、2 の送り直しは Worker の側で足す。

この整理に合わせ、方針 1 に「複数拠点で利用者が自宅から出すと選んだ提供元に限り、CS の出口の機能を通す」を例外として書き足した (方針 5 のチャットと同じ扱い)。

### 13.5 プロキシの方式と待ち受け

方式は HTTP CONNECT のトンネルを軸にする。
Worker が `CONNECT api.anthropic.com:443` を CS に送り、CS は提供元へ TCP で繋いで、あとはバイト列をそのまま両方向に流す。
TLS は Worker と提供元の間で張られ、CS は復号しない。
CS に見えるのは宛先のホストとポートと量だけで、中身もトークンも見えない。
API の形に依存しないので、提供元の追加や API の変更にも、`HTTPS_PROXY` を読む外部の CLI にも同じ仕組みで効く。
標準の HTTP の仕組みなので、OS にも依存しない (方針 6)。

reqwest は、https の宛先に http のプロキシを指定すると CONNECT でトンネルを張り、`Proxy::custom_http_auth` で指定した値を CONNECT の `Proxy-Authorization` に付ける (reqwest 0.13.5 の `proxy.rs` と `connect.rs` で確認済み)。

待ち受けは次の二つを比べる。

| 案 | 良い点 | 悪い点 |
|---|---|---|
| **CS の既存の待ち受けで CONNECT を分ける (推す)** | ポートも Worker が知る接続先も一つのままである。WebSocket と同じ upgrade の仕組みを使うので、足すものが少ない | CS の HTTP の入口に CONNECT の分岐が入る |
| CS の中で別のポートを開く | API とプロキシの入口を分けて書ける。待ち受けの範囲を別に絞れる | ポートが二つになり、`server.json` と Worker の設定に項目が一つ増える |

axum の `Router` は CONNECT の宛先の形 (`host:port`) を経路として扱わない。
そこで、hyper の `service_fn` で CONNECT を先に分け、残りを `Router` に渡す。
CONNECT は `hyper::upgrade::on` で取り出した接続と提供元への TCP を `tokio::io::copy_bidirectional` で繋ぐ。
接続は `http1::Builder` の `serve_connection(...).with_upgrades()` で受ける。
axum の公式の例 `examples/http-proxy` がこの形である (確認済み)。
待ち受けを HTTP/2 にする場合は CONNECT の扱いが違うので、プロキシの分岐は HTTP/1.1 の接続で受ける。

中継型 (13.3 の e) は、API の形とストリーミングを CS が扱う分だけ作りが重く、外部の CLI に使えないので採らない。

### 13.6 CS の機能だから掛けられる守り

1. **認証は割り当て専用のトークンを流用する**：Worker は CONNECT の `Proxy-Authorization` に割り当て専用のトークン (5.5) を入れる。CS は `task_leases` に残したハッシュと照らし、`running` か `cancelled` の割り当てのトークンだけを通す。割り当てが終わったトークンは断るので、使える期間はターンの間に限られる。プロキシのための秘密を新しく作らず、Worker の機械にも置かない。
2. **宛先を許可の一覧で絞る**：CS は割り当てを作るとき、どの提供元とどの MCP サーバーを `home` (自宅から出す) にしたかを知っている。その提供元の API のホスト (カタログの base URL から取る) と、`home` にした MCP サーバーのホストだけで、割り当てごとの許可の一覧を作る。一覧にない宛先と 443 以外のポートへの CONNECT は 403 で断る。これでオープンプロキシにならず、割り当てのトークンが漏れても、任意の宛先や道具の通信には使えない。API 以外のホストが要る提供元は、カタログに出口用のホストを書き足す (どのホストが要るかは未検証。11 章)。
3. **待ち受けの範囲**：複数拠点では、CS の待ち受けを VPN (Tailscale など) のアドレスに限り、インターネットには開かない。これは CS の API と WebSocket に要る条件と同じで、プロキシのために足すものはない。

### 13.7 設定の論点

1. **設定の単位**：提供元と認証方式の組で決め、既定は直接にする。OAuth の提供元 (anthropic、openai-codex、github-copilot、antigravity-cli、xai-oauth) は一つのセッションを使い回すので、自宅を通す候補になる。API キーの提供元は直接で足りることが多い。anthropic のように OAuth と API キーの両方がある提供元は、認証方式ごとに分けて選べるようにする。
2. **設定の置き場所**：「どの出口から出すか」は CS が持つ方針とし、提供元ごとに `direct` (直接) か `home` (自宅の拠点を通す) かを決める。CS は割り当ての認証情報の表 (5.3) の各行に出口を入れて渡す。たとえば `"anthropic": { "kind": "oauth", "access": "…", "expires": 1766000000000, "egress": "home" }` である。欄がないときは直接として読めば、出口を知らない古い CS と新しい Worker の組でも動く。Worker は別のプロキシの URL も秘密も持たず、`home` の行は「いま繋いでいる CS をプロキシとして、割り当て専用のトークンで使う」と読む。自宅の LAN の中で動く Worker では、`home` を直接と同じに扱ってよい (回線の IP アドレスが同じため)。これは Worker の機械ごとの任意の設定にし、既定は CS を通す。
3. **対象の通信**：同じ認証情報を使う通信は同じ出口から出す。LLM のリクエストのほか、`image_generate`、提供元の web_search、Worker で行うなら利用上限の問い合わせも含める。MCP のサインインのトークン (`mcp:<名前>`) にも同じ問題があるので、サーバーごとに選べるようにする。OAuth の更新は CS が行うので、CS が自宅にあれば自宅の IP アドレスから出る。bash、web_fetch、git などの道具の通信は対象にしない。
4. **繋がらないときの扱い**：自宅を通す提供元で CS に繋がらないとき、直接に切り替えると 13.1 の食い違いを自分で起こす。そのため直接には切り替えず、13.4 の手順で送り直し、戻らなければステップの境目で止まって送信待ちキューを閉じる。
5. **実装の場所**：ioti-router の共有のクライアントを出口ごとに分ける (`direct` と `home` の二つの `reqwest::Client`)。`home` のクライアントは `reqwest::Proxy::all(<CS の URL>)` に `custom_http_auth(<割り当て専用のトークン>)` を付けて作る。Worker のプロセスは一つの割り当てだけを動かすので、`home` のクライアントはプロセスに一つで足りる。`Net` と Bedrock のクライアントも同じである。CS の側は、待ち受けに CONNECT の分岐と、トークンと許可の一覧の照合を足す。antigravity-cli は提供元の CLI のプロセスを動かすので、子プロセスの環境変数 `HTTPS_PROXY` にトークン付きの URL を入れて渡すことになる。その CLI が従うかと、同じ利用者の他のプロセスから環境変数が見える点の扱いは確かめていない (未検証)。
6. **SOCKS は要らない**：CS が CONNECT を受けるので、SSH の動的転送 (`ssh -D`) のような SOCKS のプロキシは使わない。ioti-router の `reqwest` の機能 `socks` も無効のままでよい。

## 14. クロスプラットフォーム対応と拡張のための境界

方針 6 の中身である。
ステップ 1 から 3 は Mac 単体で組むが、CS、Worker、Frontend client を Linux (自宅の Debian など) と Windows でも動かせる形は崩さない。
そのため、OS で違うものと、拡張 (他の OS への対応、複数拠点化) で差し替えるものは、次の五つの境界の内側に閉じ込める。
境界の外にある実行部分 (`tasks::exec::execute`、エージェントループ、送信待ちキュー、取り込み) は、どの OS で動くかも、拠点がいくつあるかも知らない。
この章の区分は、ステップ 1 から適用する。

### 14.1 いまの土台 (確認済み)

- ioti-core の `ioti-platform` は、OS で違うものを一つの API にまとめる crate である。`platform/src/lib.rs` の規則で、ほかの crate (ioti-router、ioti-core、ioti-discord、アプリ) は `cfg(unix)`、`cfg(windows)`、`cfg(target_os)` を持たず、`std::os::unix` と `std::os::windows` も名指ししない。
- 中身は `dirs` (ホーム、データ、キャッシュの場所)、`fs` (権限、リンク、利用者だけが読める私用のファイル)、`process` (`unix.rs` と `windows.rs`、プロセスツリー、`alive`)、`signal` (Unix の INT、TERM、HUP と Windows の Ctrl+C などを `Quit` にまとめる)、`secrets` (macOS の Keychain、Windows の Credential Manager、それ以外の Secret Service) などである。
- `clippy.toml` の `disallowed-methods` が、`std::process::Command::new` や `std::fs::canonicalize` を直接呼ぶことを禁じ、`ioti-platform` の関数へ誘導する。
- アプリで `cfg(target_os)` を持つのは、Tauri の API の差を扱う `src-tauri/src/os.rs` だけという規則である。ただし `src-tauri/src/projects.rs` にも Windows 用の定数が一つ `cfg(windows)` で置かれている。
- CI (`.github/workflows/ci.yml`) は macOS、Windows、Ubuntu の三つで `cargo clippy` と `cargo test` を回している。

この設計で足すものは、すべてこの規則と CI の下に置く。

### 14.2 境界の区分

| 境界 | 内側に閉じ込めるもの | 外から見える形 | この設計で足すもの | 入る段階 |
|---|---|---|---|---|
| 1. OS に固有の抽象 (`ioti-platform`) | プロセスツリーの扱い、止める要求、データと設定の場所の解決、ファイルロック | `Tree::spawn_tied`、`Tree::spawn_detached`、`AsyncTree::spawn_tied`、`process::alive`、`process::ask_to_quit`、`signal::Quit`、`dirs::data`、`fs::private`。ロックは std の `File::lock` と `File::try_lock` (Unix は `flock`、Windows は `LockFileEx`) | `spawn_detached` と `AsyncTree::spawn_tied` (5.4、8.2)。Worker に止める要求を送る `ask_to_quit` (Unix は TERM、Windows の手段は未検証)。worktree のロック (`worktree.rs`)、`db-owner.lock`、Worker の `lock` は std の関数で取り、OS の関数を直接呼ばない。Worker の生死は pid でなくロックで見る (pid の再利用にも OS の差にも影響されない) | ステップ 1 と 2 |
| 2. 常駐サービスの起動管理 | macOS の launchd (LaunchAgent の plist)、Linux の systemd (user unit)、Windows の常駐の仕組み (未定) | `ioti server --identifier <識別子>` の 1 行。前景で動き、`signal::Quit` の要求で片付けて終わる。ログはファイルに書く。再起動は管理する側に任せる | CS 本体は launchd のソケットの受け渡しや `KeepAlive` の仕様に依存しない。定義ファイルは OS ごとの雛形として本体と分けて置く (WK-3d)。CS と Worker の経路は Tauri に依存しない形でビルドできるようにし、画面の部品のない Linux でも起動できるようにする | ステップ 3 |
| 3. 認証情報の保管と更新 | 保管：ioti-router の `Secrets` trait (Keychain、Credential Manager、Secret Service、私用のファイル)。更新：`AuthStore` の更新を外に頼む trait (WK-1d) | Worker は保管に触れず、割り当てで受け取り、更新は `fresh_credential` で CS に頼む (5.7) | 更新の trait。複数拠点の前に、Secret Service のない Linux 向けに、サインインのトークンも権限 0600 のファイルに置ける `Secrets` の実装 (11 章) | ステップ 1 (更新)、複数拠点 (保管) |
| 4. 通信 | CS と Worker、Frontend client と CS、LLM 通信の出口 | HTTP と WebSocket (4.2、5.5、5.13)、HTTP CONNECT (13.5)。TCP のアドレスとトークンだけで繋がる | Unix ドメインソケット、名前付きパイプ、XPC は使わない。Mac 単体は `127.0.0.1`、複数拠点は VPN のアドレスに変えるだけにする。`server.json` は `fs::private` で書く (Unix は 0600、Windows では利用者のプロファイルのアクセス権を受け継ぎ、利用者だけが読める) | ステップ 2 と 3、複数拠点 |
| 5. 永続化と実行ループ | DB に書くか、送信待ちキューに書くか | `LoopStore` (ioti-core) と `TaskStore` (アプリ)。実装は `DbStore`、`DirectTaskStore`、`RemoteTaskStore` | 5.2 のとおり。実行部分は DB もプロセスの形も知らない | ステップ 1 |

拡張するときに替えるのは、それぞれの境界の内側だけである。
たとえば Debian で CS を動かすときは、境界 2 の定義ファイル (systemd の user unit) と、境界 3 の保管の実装を足し、境界 4 の待ち受けのアドレスを変える。
Windows で Worker を動かすときは、境界 1 の Windows の実装 (`ask_to_quit` と `spawn_detached`) を足す。
どちらの場合も、`tasks::exec::execute` と送信待ちキューのコードは変えない。

### 14.3 境界を守る仕組み

注意書きでなく、ツールで強制する。

- 新しく足す OS の関数で、直接呼ぶと OS の差が漏れるものは、`ioti-platform` に置いたうえで `clippy.toml` の `disallowed-methods` (型なら `disallowed-types`) に足す。CI の `cargo clippy -- -D warnings` で止まる。
- 9.1 の Worker と CS のテスト (送信待ちキュー、取り込み、送り直し、`ioti worker` の 1 ターン) は、CI の三つの OS すべてで回す。
- Linux の CI で、画面の部品を使わずに `ioti server` が起動して `/worker/v1/claim` に答えることを確かめるテストを足す (ステップ 3)。境界 2 の「CS を Tauri と launchd に依存させない」を確かめるためである。

### 14.4 文中の macOS に固有の書き方の読み替え

この設計は Mac 単体で書いたので、本文には macOS の名前が出てくる。
他の OS では次のとおり読み替える。

| 本文の書き方 | 境界 | Linux | Windows |
|---|---|---|---|
| launchd、LaunchAgent、`launchctl` (5.13、7.3、8.3) | 2 | systemd の user unit と `systemctl --user`。ログインしていなくても動かすには `loginctl enable-linger` | 未定 (タスク スケジューラかサービス) |
| pid に TERM を送る (5.8、5.10、7.1) | 1 | TERM | `process::ask_to_quit` の Windows の実装 (未検証) |
| `flock` (5.4、5.12) | 1 | `flock` | `LockFileEx` (std が選ぶ) |
| 権限 0600 (4.2) | 4 | 0600 | `fs::private` (利用者のプロファイルの中のアクセス権を受け継ぐ) |
| Keychain (2.4、4.3) | 3 | Secret Service、なければ私用のファイル (MCP のサインインは除く。11 章) | Credential Manager |
| `~/Library/...` の `data_dir` | 1 | `dirs::data` (XDG) | `dirs::data` (Known Folders) |
| 画面を持たない CS からの OS 通知 (11 章) | 2 | セッションのない常駐では出せない見込み (推論)。Discord に任せる | 未検証 |
