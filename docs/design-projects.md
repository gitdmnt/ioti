# 設計: project と issue と報告キューの統合、タスクごとの worktree

task #58 の成果物である。コードは変えていない。
`docs/roadmap.md` の M3 (プロジェクトと issue の自動消化)、M9 (サブエージェントのタスク)、M12 (報告のキュー) を読んだ前提で書く。
第 3 版である。第 1 版の判断事項 D1 から D18 への回答 (キュー #22)、第 2 版の N1 から N6 への回答 (キュー #29)、第 3 版の Q1 から Q4 への回答 (キュー #31) を反映した。回答の一覧は 11.1 から 11.3 にある。残っている判断事項はない。
案を並べた表は、選ばなかった案も経緯として残してある。

## 1. 要約

- project は「名前の付いた作業場所」に縮める。中身は git リポジトリのパス、既定ブランチ、取り込み方、worktree に持ち込むディレクトリの一覧、フック、記憶だけにする。
- issue はなくす。作業の単位はタスク、判断と結果の記録は `task_reports` (報告のキュー) に一本化する。issue の `needs_input` と `review` は、キューの判断事項に置き換わる。
- scheduler と worker (issue の自動消化) は消す。同時実行の制御はタスクのキューが既に持っている。
- 「まだ始めないタスク」と依存をタスクに持たせる。`task_create` の `start: false` と `after` で作り、状態は `waiting` になる。依存先が終わって取り込まれたら自動で始まる。
- project は Bot がツールで登録し、タスクに割り当て、別の project へ移せる。git でないディレクトリは、検証を通ったら登録時に `git init` する。
- project を持つタスクは、必ず自分の git worktree とブランチ (`harness/task-<id>`) で作業する。ターンが終わるたびにハーネスが既定ブランチへ取り込む (rebase してから fast-forward)。衝突はそのタスク自身が解く。
- ハーネスは固定の検査をしない。project ごとのフック (`post_create`、`pre_merge`、`post_merge`) に好きなコマンドを置ける。`pre_merge` が失敗したら取り込みを止めてタスクに戻す。フックは Bot がツールで作り、読み、変え、消せる。
- GitHub のリモートを持つ project では、取り込み方として PR を選べる (既定は rebase と fast-forward のまま)。GitHub Issues は、タスクに番号をひも付ける軽い形で扱う。
- ビルドの `target` は、worktree を作るときに APFS のクローン (copy on write) で持ち込む。実測で 62 GB の `target` を 19 秒、追加の使用量ほぼ 0 で複製でき、その後のビルドは workspace の crate だけを作り直した。
- worktree の数と空き容量に上限は設けない。代わりに、設定の project の節に worktree の数と容量を出し、個別に消せるようにする。
- 左のサイドバーから project を外す。project の一覧と編集は設定の中に置く。issue ボードと issue 詳細は消す。タスクの画面に差分のタブを足す。

## 2. 現状の確認

### 2.1 実データ

`harness.db` を読み取り専用で確かめた (2026-11-26)。

| 表 | 件数 |
|---|---|
| projects | 0 |
| issues | 0 |
| tasks | 58 |
| tasks のうち project_id を持つもの | 0 |

タスクは 58 件すべてが Bot の作業ディレクトリ (`bots/<id>`) を cwd にして始まり、`bash` で `cd ~/programs/my-harness` してからリポジトリを触っている。
`read` や `edit` は cwd の外を拒否するので、リポジトリのファイルは `bash` 経由でしか読めていない。この設計タスク自身もそうだった。
つまり「project を指定したタスクが worktree を作らない」以前に、project がそもそも使われていない。
タスクに project を割り当てる経路を Bot の手元に置くことが、worktree より先に要る。

### 2.2 コードの現状

| 部分 | 場所 | 行数 | 使われ方 |
|---|---|---|---|
| project の CRUD と検証 | `crates/core/src/projects.rs` | 306 | UI のフォームからだけ作れる |
| issue、依存、コメント、状態遷移、承認とマージ、roadmap 取り込み | `crates/core/src/issues.rs` | 744 | 未使用 |
| worker (worktree、計画、実装、検証、レビュー、commit) | `crates/core/src/worker.rs` | 1241 | 未使用 |
| scheduler (優先度、DAG、同時実行、予算) | `crates/core/src/scheduler.rs` | 373 | 未使用 (毎 tick 空振り) |
| GitHub (Issues 同期、PR) | `crates/core/src/github.rs` | 182 | 未使用、実環境で未確認 |
| タスク | `crates/core/src/tasks.rs` | 1261 | 毎日使っている |
| 報告のキュー | `crates/core/src/reports.rs` | 784 | 毎日使っている |
| issue ボード、issue 詳細 | `src/views/Board.tsx`、`IssueDetail.tsx` | 計 500 弱 | 未使用 |

issue まわりは、`forget.rs`、`stats.rs`、`notify.rs`、`calendar.rs`、`memory.rs` (トリガーの対象)、`threads.issue_id`、`requests.issue_id`、ディープリンク `harness://issue/<id>` にも枝を伸ばしている。

### 2.3 omp の確認

omp (`pi-coding-agent/src`、18.22) を読んだ結果は次のとおりである。

- project という概念はない。セッションもサブエージェントも cwd を受け取るだけである。
- サブエージェントの隔離はある。`task` ツールの `isolated: true` で、タスクごとに作業コピーを作る (`task/worktree.ts`、`task/isolation-runner.ts`)。設定 `task.isolation.enabled` の既定は off である。
- 隔離の作り方 (`isolation.backend`) は、APFS のクローン、btrfs、ZFS、reflink、overlayfs、再帰コピー (git worktree が使えればそれ) から選ぶ。既定の `auto` は OS に合うものを選ぶ。
- 設定 `worktree.clone` (既定 on) は、新しい worktree を「今のチェックアウトの copy on write のクローン」として始める。目的は、git が無視しているビルド成果物 (`node_modules`、`target`) を持ち越すことである。
- 取り込み方 (`task.isolation.merge`) は `patch` (差分をまとめて `git apply`、既定) と `branch` (タスクごとに commit して親へ載せる) の二つである。`branch` では、タスクのブランチの commit を親の HEAD へ順に cherry-pick する。作業ツリーを stash せず、触るファイルに未コミットの変更があれば拒否する。リポジトリごとのロックで直列にする (`utils/repo-lock.ts`)。
- 取り込みに失敗したら、ブランチかパッチを残して、親エージェントにその場所と回復の手順を文章で返す (`prompts/tools/isolation-error.md`)。
- 隔離したサブエージェントは、終わったあとに再開もメッセージ送信もできない。

真似る点は、タスクごとの隔離、copy on write でのビルド成果物の持ち越し、リポジトリごとのロック、失敗時にブランチを残すこと、の四つである。
合わせない点は二つある。
一つは、omp のサブエージェントは一回きりだが、このハーネスのタスクは判断待ちのあとで再開することである。そのため worktree をターンをまたいで持ち続ける必要がある。
もう一つは project である。omp は cwd を渡すだけだが、このハーネスの Bot は特定のリポジトリの中で起動しないので、「どこで作業するか」を名前で指せるものが要る。それを project と呼び、できるだけ薄く保つ。

### 2.4 target の実測

`~/programs/my-harness/target` は 62 GB、ファイル数は 15 万である。
内訳を見ると、依存 crate の成果物は合計 10 GB ほどで、残りの約 48 GB は workspace の crate (`harness-core` 21 GB、`my-harness` と `my-herness` 計 20 GB、`router` 4.6 GB、`herness-core` 2.6 GB) の古いハッシュの成果物だった。`harness-core` だけで 41 個のハッシュがある。
つまりディスクを食っているのは依存ではなく、作り直すたびに溜まる workspace の古い成果物である。原因の調査と掃除は別のタスクで行う (5.8)。

次に、worktree へ `target` を持ち込む方法を実際に試した。

| 手順 | 結果 |
|---|---|
| `git worktree add --detach <別の場所> HEAD` | 1 秒未満 |
| `cp -cRp target <worktree>/target` (APFS のクローン) | 19 秒、空き容量の変化はほぼ 0 |
| worktree で `cargo build -p harness-core --lib` | 19 秒。461 単位のうち `router` と `harness-core` だけを作り直した |
| ビルド後の空き容量 | 0.7 GB 減った |

クローンした `target` の依存 crate の成果物はそのまま使われ、パスが変わった workspace の crate だけが作り直された。
試した worktree は消してあり、リポジトリには何も残していない。

## 3. データモデル

### 3.1 issue と報告の統合: 三つの案

| | 案 A: issue をタスクとキューに吸収する (推奨) | 案 B: issue を残し、報告を issue に寄せる | 案 C: issue を Bot 専用の裏方として残す |
|---|---|---|---|
| 作業の単位 | タスク | issue (その下にタスクか worker) | issue からタスクを起こす |
| 判断待ち | `task_reports` のキュー (今のまま) | issue の `needs_input` とコメント | `task_reports` のキュー |
| 結果の記録 | タスクのスレッドと `task_reports` | issue のコメントと状態遷移 | 両方 |
| ユーザーの窓口 | メインエージェントだけ | メインエージェントと issue ボード | メインエージェントだけ |
| 表の数 | projects、tasks、task_reports | 上に加えて issues、issue_deps、issue_comments、issue_transitions | 同左 |
| 消せるコード | issues、worker、scheduler、github、Board、IssueDetail (約 3000 行) | reports の大半を捨てて作り直す | worker と Board だけ |
| 欠点 | 「まだ始めない作業」の置き場がなくなる (3.4 で補う) | #48 を捨てる。窓口が増える | 同じ概念が二つ残り、どちらに書くかを毎回迷う |

推奨は案 A である。理由は三つある。

- 実際に使われているのはタスクとキューで、issue は 0 件である。使われている側に寄せるほうが安全である。
- ユーザーは窓口を一つにしたい。issue ボードとコメントと回答欄は、M12 で捨てた「レポートの束」と同じ形の二つ目の窓口になる。
- issue が持っていた役割は、下の表のとおりタスクとキューでほぼ覆える。

案 A に決まった。「まだ始めない作業の置き場」(バックログ) と依存は、タスクの側に作る (3.4)。

### 3.2 issue の機能の行き先

| issue の機能 | 行き先 |
|---|---|
| タイトル、本文、受け入れ条件 | タスクのタイトルと最初の指示。受け入れ条件は指示の中に書く |
| 状態 `open` | タスクの `waiting` (`start: false` で作ったもの。3.4) |
| 状態 `queued`、`running` | タスクの `queued`、`thinking`、`working` |
| 状態 `needs_input` | サブエージェントの `ask` と、判断事項つきの `task_report`。どちらもキューに入る |
| 状態 `review` | なくす。取り込みは自動で、止めたいときはサブエージェントが報告で保留を指定する (5.4)。検査は project のフックで挟む。別エージェントのレビューは後回し |
| 状態 `done`、`failed`、`cancelled` | タスクの同名の状態 |
| 優先度 | なくす。メインエージェントが作る順番で決まる |
| ラベル | なくす |
| 依存の DAG | タスクの `after` と `task_deps` (3.4) |
| 試行回数、別モデルでの再試行 | なくす。失敗の報告を受けたメインエージェントが、ロールを変えて作り直す |
| コメント | タスクのスレッド (`task_message`、ユーザーの直接指示) |
| ブランチと worktree | タスクが持つ (5 章) |
| 差分ビュー | タスクの画面のタブ (6 章) |
| PR、GitHub Issues 同期 | タスクの取り込み方 `pr` と、タスクへの issue 番号のひも付けに作り替える (8 章) |
| roadmap の取り込み | 消す。メインエージェントが roadmap を読んでタスクを作れば足りる |
| 担当 Bot への短い報告 | 既にある報告ステップ |
| プロジェクトの記憶への書き込み | 残す (7 章) |
| 予算の上限と超過の通知 | 消す。project ごとのコストは統計に出ている |
| project ごとの同時実行数 | 消す。全体の `max_concurrent_tasks` で抑える |
| scheduler | 消す |
| worker | 消す |

### 3.3 表

#### projects (作り替える)

```sql
CREATE TABLE projects (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  path TEXT NOT NULL UNIQUE,            -- git の toplevel を正規化したパス
  default_branch TEXT NOT NULL,          -- 登録時に検出する
  integrate TEXT NOT NULL DEFAULT 'local', -- 取り込み方の既定。local (rebase と fast-forward) か pr
  remote TEXT,                           -- push 先のリモートの名前。登録時に origin があれば入れる
  github_repo TEXT,                      -- owner/name。remote の URL が GitHub のときに登録時に入れる
  carry TEXT NOT NULL DEFAULT '[]',      -- worktree にクローンで持ち込む相対パスの JSON 配列。空なら自動検出
  bot_id INTEGER REFERENCES bots(id) ON DELETE SET NULL, -- 記憶を持つ Bot (登録した Bot)
  archived_at INTEGER,                   -- 一覧と Bot のツールから隠す
  created_at INTEGER NOT NULL
);
```

消す列は `test_cmd`、`lint_cmd`、`worker_model`、`budget_usd`、`concurrency`、`github_label`、`budget_hold` である。`github_repo` は残すが、手で入れる欄ではなく、リモートの URL から検出した値になる。
テストと lint のコマンドは、ハーネスに走らせたければ `pre_merge` のフックに置く (5.4)。走らせないなら、リポジトリの文書 (IOTI なら `docs/handoff.md`) か project の記憶に書いておき、サブエージェントが読んで実行する。
モデルはロール (M11) で選ぶので `worker_model` も要らない。

#### tasks (列を足す)

| 列 | 型 | 意味 |
|---|---|---|
| `project_id` | 既存 | 作業する project。NULL なら Bot の作業ディレクトリ |
| `isolation` | TEXT、既定 `worktree` | `worktree` か `none`。`none` は project のチェックアウトをそのまま読む (読むだけのタスク向け) |
| `worktree` | TEXT | worktree の絶対パス。まだ作っていないか、片付けたあとは NULL |
| `branch` | TEXT | `harness/task-<id>`。片付けたあとも、未取り込みの commit があれば残る |
| `base_sha` | TEXT | 最後に rebase したときの基点の commit。次の rebase は `git rebase --onto <基点の今の先頭> <base_sha>` で行う (8.3) |
| `base_ref` | TEXT | 基点にするブランチ。NULL なら既定の基点 (`local` は既定ブランチ、`pr` は `<remote>/<default_branch>`)。PR を待っている依存先の上に積んだタスクでは `harness/task-<依存先>` が入る (8.3) |
| `merge_state` | TEXT、既定 `none` | `none` (取り込むものがない)、`pending` (未取り込みの commit がある)、`merged`、`held` (サブエージェントが保留)、`conflict` (衝突を解けなかった)、`hook_failed` (`pre_merge` のフックを通せなかった)、`blocked` (メインのチェックアウトの都合で取り込めない)、`pr_open` (PR を出してマージを待っている)、`stacked` (PR を待つ依存先の上に積んであり、依存先のマージを待っている。8.3)、`pr_closed` (PR がマージされずに閉じられた) |
| `merged_sha` | TEXT | 最後に取り込んだときの既定ブランチの先頭 |
| `integrate` | TEXT | このタスクだけの取り込み方 (`local` か `pr`)。NULL なら project の既定 |
| `pr_number`、`pr_url` | INTEGER、TEXT | 出した PR |
| `github_issue` | INTEGER | ひも付けた GitHub の issue の番号 (8.4) |
| `hold` | INTEGER、既定 0 | 1 なら `task_start` を呼ぶまで始めない (3.4) |

状態 (`status`) には `waiting` を一つ足して七つにする。`waiting` は「まだ始めていない」で、`hold` が 1 か、`after` の依存先が終わっていないタスクである。`queued` (実行の枠が空くのを待っている) とは分ける。
取り込みの状態を `status` に混ぜないのは、タスクが `done` でも取り込みが `conflict` のことがあり、二つは別の軸だからである。

#### task_deps (新規)

```sql
CREATE TABLE task_deps (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on)
);
```

#### project_hooks (新規)

```sql
CREATE TABLE project_hooks (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  point TEXT NOT NULL CHECK (point IN ('post_create','pre_merge','post_merge')),
  name TEXT NOT NULL,                    -- 短い名前 (例: clippy)。project と point の中で一意
  command TEXT NOT NULL,                 -- bash -c で走らせる 1 行
  timeout_secs INTEGER NOT NULL DEFAULT 600,
  enabled INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,   -- 同じ point の中の順番
  created_at INTEGER NOT NULL,
  UNIQUE (project_id, point, name)
);
```

#### task_reports (変えない)

キューはそのまま使う。
取り込みの結果は表に持たせず、メインエージェントへ渡す文面 (system input とキューの 1 件) の末尾にハーネスが 1 行足す。
例: `Integrated into main: 3 commits, a1b2c3d..d4e5f6a.`、`Not integrated: rebase onto main conflicted in src/App.tsx (branch harness/task-61 kept).`

#### 消す表と列

| 対象 | 扱い |
|---|---|
| `issues`、`issue_deps`、`issue_comments` | DROP |
| `issue_transitions` (統計) | DROP |
| `threads.issue_id` | 列を消す。外部キーのある列は `ALTER TABLE DROP COLUMN` で消せず、参照先の表だけ消すと `threads` への書き込みが失敗するので、`threads` を作り直す (`memories` の v2 移行と同じやり方) |
| `threads.kind` の `worker` と `review` | 新しく作られなくなる。既存の行は 0 件 |
| `requests.issue_id`、`tool_calls.issue_id`、`notification_log.issue_id` | 外部キーのない整数である。索引 `idx_requests_issue` を消してから列を消す。手間なら NULL のまま残し、`ponytail:` を書く |
| `memory_triggers` の対象 `issue:<id>` | 対象の種類から `issue` を外す。既存の行があれば、その記憶を `review` 扱いにしてからトリガーを消す |
| 設定キー | scheduler の同時実行数、GitHub 同期の間隔、project の予算に関するものを消す |

### 3.4 まだ始めないタスクと依存

> 実装済みの `after` は次の形で、以降の記述のうち自動で始める部分を置き換える。`task_create` の `after` で作ったタスクは `waiting` になり、worktree も実行枠も持たない。先行のターンが終わってボットへ返る報告（system input、報告カード、`task_merge` の返り値）と `task_get` の `dependents` に、後続の id、題、状態、先行が完了してマージ済みか、他に未完了の先行を載せる。ハーネスは後続を始めない。ボットが `task_start` を呼ぶと、先行がすべて `done` かつ `merge_state` が `merged` か `none` のときだけ始まり、先行の最後の応答を指示の後ろのメッセージとして付ける。worktree は最初のターンで切るので、そのときの最新の既定ブランチから作られる。先行が失敗、中止、マージ保留などのときは待機のままで、返却に「先行が未達」の状態を示す。`start: false`、`ignore_after`、PR の積み上げは入れていない。

今回の範囲に入れる (D2 の回答)。バックログの表は作らず、タスクそのものを「始めない状態」で作れるようにする。

- `task_create` に `start: false` を足す。`hold` が 1、状態が `waiting` のタスクができる。指示文は保存されるが、スレッドのターンは始まらない。`task_start` で始める。
- `task_create` に `after: [task_id, ...]` を足す。`task_deps` に行が入り、状態は `waiting` になる。`start: false` と併用できる (その場合は、依存が解けても `task_start` を待つ)。
- 依存が解けたとみなす条件は、依存先の `status` が `done` で、`merge_state` が `merged` か `none` であること。project を持たないタスクは `done` だけでよい。つまり「終わって、既定ブランチに入った」である。依存先が `held` などで止まっている間は待ち続ける。
- 例外が一つある。依存先が PR を出してマージを待っている (`pr_open`) ときは、マージを待たずに始め、依存先のブランチの上に積む (N3 の回答。8.3)。
- 判定するのは、依存先の取り込みが終わったとき、project のないタスクが `done` になったとき、依存先が PR を出したとき、PR のマージを検出したとき、`task_start` が呼ばれたとき、起動時、である。全部の依存が解けていて `hold` が 0 なら、状態を `queued` にして今のキューに入れる。ここから先は普通のタスクと同じで、worktree は依存先の取り込みを含む既定ブランチから作られる。
- 始めるとき、最初の指示の前に、依存先ごとの 1 行 (`#61 <題>: <報告の outcome の先頭>`) をハーネスが足す。依存先が何をしたかを、メインエージェントが指示文に書き写さずに済む。
- 依存先が `failed` か `cancelled` になったら、待っているタスクは始めず、メインエージェントに system input で 1 回知らせる (`Task #63 waits for #61, which failed.`)。メインエージェントは、依存先を直して再開するか、`task_start` の `ignore_after` で始めるか、取り消すかを決める。依存先が `conflict`、`hook_failed`、`pr_closed` のときは、その知らせが別に届くので、待ちの側からは重ねて知らせない。
- 依存を付けられるのは作るときだけにする。相手は既にあるタスクなので、循環はできない。付け替えたいときは、取り消して作り直す (まだ始まっていないので失うものがない)。
- `waiting` のタスクへの `task_message` と、UI からの入力は、指示に追記するだけで始めない。
- 一度始まったタスクは、依存先があとで再開されても止めない。
- `waiting` のタスクは実行の枠も worktree も使わない。

## 4. Bot のツール

メインエージェント (orchestrator) のツールに次を足す。サブエージェントには渡さない。

| ツール | 引数 | 動作 |
|---|---|---|
| `project_list` | `id` (省略可) | `#id name path (branch、取り込み方) 実行中 n 件、待ち n 件、worktree n 個` の行を返す。アーカイブ済みは出さない。`id` を渡すと、その project の詳細 (リモート、残りブランチの数、持ち込むパス、記憶を持つ Bot) と記憶 (pinned の全文と索引) を返す (アーカイブ済みも可) |
| `project_create` | `path`、`name` (省略可) | 検証 (4.1) を通ったら登録する。git でなければ `git init` する (4.3)。同じリポジトリが登録済みなら、その project をそのまま返す (何度呼んでも安全) |
| `project_update` | `id`、`name`、`default_branch`、`integrate`、`carry`、`archived` | 指定した項目だけを変える。`path` は変えられない。`integrate` を `pr` にできるのは `github_repo` があり、`gh auth status` が通るときだけ |
| `project_hook_list` | `project` | その project のフックを、点ごとに順番どおり返す (id、名前、コマンド、制限時間、有効か) |
| `project_hook_create` | `project`、`point`、`name`、`command`、`timeout_secs` (省略可)、`position` (省略可) | フックを足す |
| `project_hook_update` | `id`、`name`、`command`、`timeout_secs`、`position`、`enabled` | 指定した項目だけを変える |
| `project_hook_delete` | `id` | フックを消す |
| `task_create` | 既存の引数に加えて `project`、`worktree`、`after`、`start`、`integrate`、`github_issue` | `project` は id、名前、絶対パスのどれか。id と名前は `project_list` で調べる (ツールの説明にそう書く)。絶対パスで未登録なら、`project_create` と同じ検証をして登録する。`worktree: false` で `isolation` を `none` にする。`after` と `start: false` は 3.4、`integrate` と `github_issue` は 8 章 |
| `task_start` | `id`、`ignore_after` (省略可) | `waiting` のタスクの `hold` を外す。依存が残っていれば待ち続ける。`ignore_after: true` なら依存を消して始める |
| `task_move` | `id`、`project` (`null` で Bot の作業ディレクトリへ)、`worktree` (省略可) | タスクの作業場所を変える (4.2)。`project` は `task_create` と同じ形 |
| `task_get` | 既存 | 返す JSON に `project` (id、名前、パス、既定ブランチ、取り込み方)、`branch`、`worktree`、`merge_state`、`base_ref`、`merged_sha`、`after`、PR の番号と URL、`diff` (既定ブランチとの commit 数の差 `ahead` と `behind`、差分の要約 `git diff --stat`、worktree の未コミットのファイル数) を足す |
| `task_merge` | `id`、`integrate` (省略可) | `held`、`conflict`、`hook_failed`、`blocked`、`pr_closed` のタスクと、失敗したターンの commit が残る (`pending`) タスクの取り込みをやり直す。実行中のタスクには使えない (ターンの終わりに取り込まれる)。衝突やフックの失敗は、タスクに戻さずにすぐ `conflict` か `hook_failed` にして返す (解かせるのは `task_message`)。`integrate` を渡すと、そのタスクの取り込み方を変えてからやり直す。`pr_open` のタスクに呼ぶと、自動マージの依頼をやり直す (8.2)。`pr_closed` の依存先に積んだタスクに呼ぶと、既定の基点へ付け替える (8.3) |

`task_create` の `project_id` は `project` に置き換える (古い名前の `project_id` も受け付ける)。名前や絶対パスでも渡せるようにして、「リポジトリのパスを指示文に書く」今の癖から「`project` に渡す」へ移しやすくするためである。
メインエージェントのプロンプト (`prefix.rs`) には、「リポジトリでの作業は指示文にパスを書かず `project` で渡す。そうするとタスクは専用の worktree で動く。project の id と名前は `project_list` で調べる」と書く。

project の一覧と project の記憶は、メインエージェントのプロンプト (プレフィックス) に常には入れない (ユーザーの方針)。Bot に渡すのは、Bot が `project_list` で探したとき (一覧、または `id` を渡したときの詳細と記憶) と、その project を扱うとき (`project_create` で登録済みの project を返すときの詳細と記憶、`task_create` や `task_move` の返事に出る project の名前と場所) だけにする。プレフィックスに入れないので、project が増えても、登録や記憶の変更でプロンプトのキャッシュが外れることもない。

project の削除は Bot のツールにしない。Bot はアーカイブだけができ、削除はユーザーが設定画面で行う。
フックは Bot が自由に作り、変え、消せる。Bot は既に `bash` で何でも実行できるので、新しい権限にはならない。Bot がフックを足すか変えるか消したときは、project の登録と同じく、トーストで 1 行知らせる。

### 4.1 誤ったリポジトリを登録しないための検証

`project_create` (と `task_create` の自動登録) は、次を順に確かめる。どれかに反したら、理由と直し方を返して登録しない。

1. `path` を正規化する (`canonicalize`、シンボリックリンクを解く)。存在するディレクトリであること。
2. ホームの下なら、ホームそのものでないこと。ホームからの相対パスに、`.` で始まる要素 (`.ssh`、`.config` など) と `Library`、`AppData` を含まないこと。アプリのデータディレクトリと worktree の置き場もこれで除かれる。
3. ホームの外 (`D:\naoto\programming\altpaint2` のような別のドライブや `/srv/code` など) も登録できる。ただし次は断る。
   - ドライブのルートとファイルシステムのルートそのもの (`C:\`、`D:\`、`\\server\share`、`/`)。
   - ルートの直下にある、OS とインストールしたソフトと各ユーザーのホームの置き場と、その下。Windows ではどのドライブでも `Windows`、`Program Files`、`Program Files (x86)`、`ProgramData`、`Users`、`$Recycle.Bin`、`System Volume Information`、`Recovery`、`PerfLogs` など。Linux と macOS では `/usr`、`/etc`、`/bin`、`/sbin`、`/lib`、`/var`、`/opt`、`/boot`、`/dev`、`/proc`、`/sys`、`/run`、`/root`、`/home`、`/Users`、`/System`、`/Library`、`/Applications`、`/private` など。名前は大文字小文字を区別せずに比べる。一覧はコードの `ROOT_SYSTEM_DIRS` にある。
   - パスのどこかに `.` で始まる要素があるところ。
   - システムの一時ディレクトリ (`std::env::temp_dir()`) の下は一覧の対象から外す。持ち主はユーザーで、macOS では `/private/var/folders` の下にあるため。
   ホームの外にもユーザーがリポジトリを置く (データ用のドライブなど) ので、許す場所を並べるのではなく、システムの場所を並べて除く。持ち主、書き込めるか、入れ子のリポジトリ、大きさなどの 4.3 の検証はホームの外でも同じに効く。
4. `git rev-parse --show-toplevel` が成功すれば、git のリポジトリとして以下を続ける。結果が `path` と違うときは、toplevel のほうを登録する (サブディレクトリを渡されても、リポジトリの根を登録する)。失敗したら (どのリポジトリの中でもなければ)、4.3 の検証と `git init` へ進む。
5. linked worktree でないこと (`git rev-parse --git-common-dir` が toplevel の `.git` を指すこと)。worktree を渡されたら、本体のパスを添えて拒否する。
6. bare リポジトリでないこと。
7. 既定ブランチを検出できること。`origin/HEAD` の指す名前、なければ今チェックアウトしているブランチ、の順に採る。detached HEAD で `origin/HEAD` もなければ拒否する。
8. 正規化したパスが登録済みなら、新しく作らず既存の project を返す。

名前を省いたらディレクトリ名にし、重なったら末尾に数字を付ける。
登録したら、アプリ内のトーストと OS の通知で「project <名前> を <パス> で登録した」と知らせる。`git init` したときは、それも文面に入れる。承認は求めない (D3 の回答)。
Bot は既に `bash` でどこでも触れるので、登録が新しい権限を与えるわけではない。検証の目的は、間違った場所に worktree とブランチを作らないことと、間違った場所を `git init` しないことである。

### 4.2 task_move

タスクを別の project に移す場面は二つある。メインエージェントが project を付け忘れて作った、または、作業の途中で別のリポジトリの仕事だと分かった、である。

- 拒否の判定 (次の項目) は割り込む前に行う。拒否するときは、実行中のターンをそのまま続けさせる。
- 実行中のターンがあれば割り込んで止める (`task_message` と同じ)。移す処理はタスクのキューに入れ、止めたターンが終わってから行う (ツールが動いている worktree を消さないため)。そのあと、タスクは新しい場所で続きのターンを始める。そこで改めて拒否の条件に当たったら、移さずに、そのことを system input でタスクに伝えて元の場所で続ける。終わっているタスク (`done`、`failed`、`cancelled`) はその場で移し、ターンは始めない。次の `task_message` で新しい場所で再開する。
- 元の worktree に未コミットの変更か未取り込みの commit があれば拒否し、先に取り込むか捨てるように返す。commit を別のリポジトリへ運ぶことはしない。ブランチだけが残っている (worktree は片付け済み) 場合も、未取り込みの commit があれば同じく拒否する。
- 元の worktree を片付け、`project_id` を書き換える。取り込みの列 (`branch`、`base_sha`、`base_ref`、`merge_state`、`merged_sha`、`integrate`、`pr_number`、`pr_url`) は初期値に戻す。`worktree` を渡せば `isolation` も変える。渡さなければ前の値を引き継ぐ (project なしへ移すときは `worktree` に戻す)。新しい worktree は次のターンの最初に作る。
- スレッドに「作業ディレクトリが <新しいパス> に変わった」という system input を足す。新しい worktree の場所は `<worktree_root>/<project_id>/<task_id>` で決まっているので、作る前に書ける。タスクのプレフィックスは cwd を含んで凍結されているので、そのスレッドのスナップショットを捨てて作り直す (プロンプトキャッシュは 1 回外れる)。
- 統計の `requests.project_id` は、移したあとのリクエストから新しい project になる。過去の行は書き換えない。
- 今と同じ場所 (同じ project で同じ `isolation`) への移動はエラーにする。アーカイブ済みの project へは移せない。

### 4.3 git でないディレクトリの登録と git init

git でないディレクトリも登録できる (D4 の回答)。project は worktree を前提にするので、登録するときにハーネスが `git init` する。
`git init` は、その場所に `.git` を作り、中身を全部 commit する。場所を間違えると害が大きいので、4.1 の 1 から 3 に加えて次を確かめる。どれかに反したら、何もせずに理由を返す。

| 確かめること | 理由 |
|---|---|
| ホームの直下の決まったディレクトリそのものでない (`Desktop`、`Documents`、`Downloads`、`Pictures`、`Movies`、`Music`、`Public`、`Applications`)。その中のサブディレクトリはよい | 物置を丸ごとリポジトリにしない。ドライブのルート、ホームそのもの、`~/Library` の下、システムの場所、`.` で始まる場所は 4.1 で既に除かれている |
| ホームの下では、ホームからの深さが 2 以上か、深さ 1 なら上の一覧にない名前である | `~/foo` は許すが、既定の物置は許さない |
| 子孫に `.git` を持つディレクトリがない (深さ 4 まで調べる) | リポジトリの置き場 (`~/programs` など) を丸ごと init しない。見つけたら、そのパスを添えて「この中の一つを登録する」と返す |
| 中身が小さい。既定の無視の名前 (下の一覧) を除いて数え、5,000 ファイルか 200 MB を超えたら数えるのをやめて断る | 既存の大きなディレクトリを丸ごと commit しない |
| 50 MB を超えるファイルがない (無視の名前を除く) | 動画やディスクイメージを commit しない |
| ディレクトリの持ち主が今のユーザーで、書き込める | |
| シンボリックリンクを解いたあとのパスで上を確かめる | リンク経由ですり抜けさせない |

しきい値は設定にせず定数で持つ。断られた場所をそれでも project にしたいときは、ユーザーか Bot が自分で `git init` と最初の commit をしてから登録すればよい (git のリポジトリなら 4.1 だけで通る)。断るときの文面にもそう書く。

`path` が存在しないときは、親が存在して親の場所が上の検証 (大きさ以外) を通るなら、ディレクトリを 1 段だけ作る。新しいものを作り始める場面のためである。

init の手順は次のとおりにする。

1. `git init -b main`。既定ブランチは `main` に固定する。
2. `.gitignore` がなければ作る。中身は、`.DS_Store`、`.env`、`.env.*`、それに下の一覧のうちその場所に実際にあるものだけにする。`.gitignore` が既にあれば触らない。
3. `git add -A` して `git commit -m "Initial commit"` する。ユーザーの git の名前とメールが未設定なら、この commit だけ `IOTI <harness@localhost>` で行う。ファイルが一つもなければ `--allow-empty` で空の commit を作る (worktree を作るには commit が一つ要る)。
4. 途中で失敗したら、作った `.git` と、自分が作った `.gitignore` を消して元に戻す。

既定の無視の名前は、`node_modules`、`target`、`dist`、`build`、`.venv`、`venv`、`__pycache__`、`.next`、`.DS_Store` とする。
最初の commit に中身を全部入れるのは、入れないと worktree にファイルが現れず、タスクが作業できないからである。秘密の入りやすい `.env` は、上のとおり `.gitignore` で外す。
リモートは作らない。push もしない。

## 5. タスクごとの worktree

### 5.1 場所とブランチ

- ブランチ名は `harness/task-<task_id>` にする。
- 置き場は、設定 `worktree_root` (既定 `~/Library/Caches/<identifier>/wt`) の下の `<project_id>/<task_id>` にする。

今の worker は `<アプリのデータ>/worktrees/` に置くが、そのパスは `Application Support` の空白を含み、ビルドスクリプトやシェルの引数で壊れやすい。
リポジトリの中 (`<repo>/.worktrees/`) に置く案は、メインのチェックアウトで動く vite、cargo、grep が中を歩くのでやめる。
`Caches` の下は空白がなく、Spotlight とバックアップの対象からも外れる。消えて困るのは未コミットの変更だけで、commit は本体の `.git` に入っている (D10 の回答)。

### 5.2 作るタイミングと手順

タスクを作った時点では作らず、最初のターンが始まるとき (`tasks.rs` の `prepare`) に作る。キューで待っている間に既定ブランチが進んでも、新しいところから始められる。

1. リポジトリごとのロックを取る (プロセス内の mutex。omp の `withRepoLock` と同じ)。
2. `git worktree prune` のあと、`git worktree add -b harness/task-<id> <場所> <基点>`。基点は、取り込み方が `local` なら既定ブランチ、`pr` なら fetch したあとの `<remote>/<default_branch>` である (8.1)。
3. `carry` の各パスを `cp -cRp <repo>/<パス> <worktree>/<パス>` でクローンする。`carry` が空なら、リポジトリの直下にある `target` と `node_modules` のうち、存在して git が無視しているものを対象にする。クローンに失敗しても (APFS でないなど) タスクは続け、進捗メモに書く。
4. ロックを放してから、`post_create` のフックを worktree で走らせる (5.4)。失敗してもタスクは始め、出力の末尾を最初の入力に足す。
5. `tasks.worktree`、`branch`、`base_sha` を書く。
6. cwd を worktree にしてターンを始める。

再開するターンでは、worktree が残っていればそれを使う。片付け済みなら、ブランチが残っていればそこから、なければ既定ブランチから作り直す。場所に git が使えない中身 (空のディレクトリ、本体側の記録が消えた worktree) が残っていたら、すぐに消して同じ手順で作り直す。残るのはブランチに commit 済みの分だけで、未コミットの変更は残さない。消して作り直したことと、何から作ったか (ブランチか、ブランチが消えていれば既定ブランチか) を、進捗メモとタスクへの system input で伝える。作れなければターンは始めずに失敗にする。
ターンの最初に、worktree がきれいで基点が `base_sha` より進んでいれば、`git rebase --onto <基点> <base_sha>` で追いつかせる。衝突したら中止して、そのまま始める (取り込みのときに改めて扱う)。

`isolation` が `none` のタスクは、project のチェックアウトを cwd にする。worktree もブランチも作らない。プロンプトには「このチェックアウトは他のタスクと共有している。ファイルを変えない」と書く。調査や設計だけのタスク向けである (D13 の回答)。

### 5.3 サブエージェントへの伝え方

project を持つタスクのプレフィックスに、次の内容を足す (英語で書く)。

- 作業ディレクトリは project <名前> の git worktree で、ブランチ `harness/task-<id>` を既定ブランチの <sha> から切ってある。
- 作業はこのブランチに commit する。ブランチを切り替えない。push しない。
- 本体のチェックアウト <パス> は触らない。ほかのタスクとユーザーが使っている。
- ターンが終わると、ハーネスがこのブランチを既定ブランチに rebase して取り込む (取り込み方が `pr` なら push して PR を出す)。報告の判断事項が回答を待っているときは、回答のあとのターンの終わりに取り込む。取り込むかどうかをユーザーに聞かない。
- 取り込みの前にハーネスが走らせるフック (`pre_merge`) の名前とコマンドの一覧。失敗すると取り込まれず、出力と一緒にターンが戻ってくるので、終える前に自分で走らせておく。
- ビルドの成果物 (`target` など) は本体のクローンで、最初のビルドでは workspace の crate だけが作り直される。

`read`、`edit`、`grep` は cwd の外を拒否するので、worktree が cwd になれば、これらのツールで本体を書き換えることはできない。
`bash` は外へ出られる。指示文にリポジトリの絶対パスが書かれていると、サブエージェントは `cd` で本体へ行ってしまう。そこで、worktree を持つタスクの `bash` は、コマンドに本体のパスが文字列として含まれていたら実行せず、「このタスクは worktree <パス> で作業する。相対パスを使う」と返す。雑な一致だが、誤りの大半はこれで止まる。読むだけの用途で本体を見たいときの抜け道は作らない (worktree に同じものがある)。

### 5.4 既定ブランチへの取り込み

#### 誰がいつ取り込むか

| 案 | 内容 | 評価 |
|---|---|---|
| 1 | ターンが正常に終わるたびに、ハーネスが自動で取り込む。サブエージェントは報告の `hold_merge` で止められる | 止めたときに取り込みの可否を聞く設問が要り、承認のあとにもう一度聞かれる (#834 でやめた) |
| 2 (採用) | 回答を待つ判断事項がないターンの終わりに自動で取り込む | 判断待ちの間は main に入らないが、承認の前の作業が入らず、取り込みを別に聞く必要がない |
| 3 | メインエージェントが `task_merge` を呼ぶ | メインエージェントのターンとトークンを毎回使う。呼び忘れる |
| 4 | ユーザーがボタンで承認する | 窓口が増える。issue の `review` と同じで、使われなくなる |

案 2 を採る (#834)。最初は案 1 だったが、`hold_merge` で止めたターンに取り込みの設問を足すと、形や内容を承認したあとにも取り込みを聞くことになり、ユーザーには押すだけの確認になった。回答を待つ判断事項は、ターン末の報告の判断事項と、タスクの開いている報告カード (`reports::open_for_task`) の両方を見る。`speculate` の有無で変えない。タスクが取り込みの可否を判断事項にすると、`task_report` と `report` が断る (`reports::refuse_merge_questions`、id か設問に取り込みの語とブランチの語がそろうもの)。

#### 手順

順番は、作業のターン、報告ステップ、取り込み、メインエージェントへの引き渡し、とする。
報告ステップを先にするのは、報告の判断事項を読むためと、作業のターンのプロンプトキャッシュをそのまま使うためである。

取り込みは project ごとに 1 件ずつ行う (取り込みのロック)。フックが数分かかっても、その間にほかのタスクの取り込みが割り込まないので、「検査を通した組み合わせ」がそのまま既定ブランチに入る。待たされるのは、既にターンを終えたタスクの引き渡しだけである。
git の管理情報を書き換える短い操作 (worktree の作成と削除、fast-forward) は、これとは別のリポジトリごとのロックで守る。worktree の作成が取り込みに待たされないようにするためである。

1. worktree に未コミットの変更があれば、取り込みは commit 済みの分だけで進め、引き渡しの文面に「未コミットの変更は取り込まれず、タスクが終われば worktree ごと消える」と足す。ハーネスが勝手に commit することはしない。
2. ブランチが基点より進んでいなければ `none` で終わる。前に取り込んだことがあれば `merged` のままにする。どちらも「取り込むものが残っていない」の意味で、`merge_state` は毎回ブランチの実際の状態から決め直す。片付けのあとで再開してブランチを既定ブランチから作り直したときも、特別に戻す処理はいらない。新しい commit があれば、次のターンの終わりに `pending` から通常どおり取り込む。
   進んでいても、推奨案で作業を続けた分岐点が残っていれば (下の「推奨案での投機的実行」)、`held` にして終わる。`task_merge` も同じである。回答を待つ判断事項があるときも、ターンの終わりは `held` にして終わる (`task_merge` は取り込む)。
3. 取り込みのロックを取る。
4. worktree で `git rebase --onto <基点> <base_sha>` を行う。衝突したら 5.5 へ。`--onto` と `base_sha` を使うのは、基点の側が rebase や squash で書き換わっていても、自分の commit だけを載せ替えるためである。
5. `pre_merge` のフックを、worktree で順番に走らせる。失敗したら 5.5 へ。
6. 取り込み方が `pr` なら、ここから 8.1 の手順 (push と PR) に進む。
7. リポジトリごとのロックの中で、本体のチェックアウトに対して `git merge --ff-only harness/task-<id>` を行う。その前に、本体が既定ブランチをチェックアウトしていることを確かめる。
8. 成功したら `merge_state` を `merged`、`merged_sha` と `base_sha` を新しい先頭にする。
9. `post_merge` のフックを、本体のチェックアウトで走らせる。失敗しても取り込みは戻さず、出力の末尾を引き渡しの文面に足す。
10. 取り込みのロックを放す。このタスクを待っている `waiting` のタスクを判定する (3.4)。
11. 本体が別のブランチにいる、または取り込む変更と重なる未コミットの変更が本体にあるときは、`blocked` にして理由を文面に足す。ブランチは残る。次のターンの終わりか `task_merge` でやり直す。

取り込み方は rebase してから fast-forward にする (D6 の回答)。

| 案 | 評価 |
|---|---|
| rebase と fast-forward (推奨) | 履歴が一直線で、今の「小さい commit を main に積む」形と同じになる。衝突は worktree の中で起き、本体を汚さない |
| `merge --no-ff` (今の `issues::approve`) | マージ commit がタスクごとに増える。衝突が本体のチェックアウトで起きる |
| cherry-pick (omp の `branch`) | 結果は rebase と同じだが、本体の作業ツリーで 1 commit ずつ進むので、途中で止まると本体が中途半端になる |

rebase すると commit のハッシュが変わるので、報告の `commits` に書かれたハッシュは古くなりうる。ハーネスが足す 1 行に、取り込み後の範囲 (`a1b2c3d..d4e5f6a`) を書く。

#### 推奨案での投機的実行

作業の途中の `report` は待たずに戻る。git worktree で働くタスクが `recommended` 付きの判断事項を出したときは、タスクはその推奨案を仮の答えとして作業を続ける (`tasks/speculate.rs`)。

1. カードを出す前に、ハーネスが worktree のその時点の状態を commit にして `refs/ioti/task-<id>/fork-<n>` に置く。親は HEAD、中身は未コミットの変更と追跡していないファイルを含めた作業ツリーである (ignore されたファイルは含めない)。専用の一時 index で作るので、タスクの index とブランチは動かない。`task_forks` に、推奨案で進めた判断事項の id とカードを残す。
2. 分岐点が残っている間は、ターンの終わりも `task_merge` も取り込まない (`held`、引き渡しの文面は「回答待ち」)。設問は付かない。
3. 回答がそろったら、そのタスクの分岐点をすべて決着させる。どれも推奨どおりなら、行と ref を消し、回答で再開したターンの終わりに通常どおり取り込む。推奨案の選択肢に添えた自由記述は選択を変えないものとし、回答と一緒にタスクへ渡す。
4. 1つでも違えば、違う判断事項を含むいちばん古い分岐点を戻り先として残し、ほかを消す。回答で再開したターンの最初 (`worktree::ensure` の直後) に、ブランチをその HEAD に戻し、そのときの未コミットの変更を unstaged で戻し、あとで足された追跡外のファイルを消す。そのうえで行と ref を消す。タスクには回答と巻き戻しの説明を渡し、やり直させる。戻せなかったときは行を残して取り込みを止めたまま、次のターンの最初にもう一度試す。
5. カードが回答なしで閉じたとき (破棄、Bot の resolve) は、推奨案のまま進めた作業を残し、分岐点を消す。

ターン末の報告は開いているカードを置き換えるが、推奨案で進めた判断事項は報告に書かれていなくてもカードに残す。

無効にする方法は二つある。`task_create` の `speculate: false` (`tasks.speculate`) と、`report` の `speculate: false` である。無効のときも `report` は待たずに戻り、タスクには答えを仮定せず答えに関わらない作業を続けるか、ターンを終えるよう伝える。

#### フック

取り込みの前に、ハーネスが決まったテストや lint を走らせることはしない。代わりに、project ごとにコマンドを挟める点を三つ用意する (D8 の回答)。

| 点 | いつ | どこで | 失敗したとき |
|---|---|---|---|
| `post_create` | worktree を作り、`carry` を持ち込んだ直後 | worktree | タスクは始める。出力の末尾を最初の入力に足す |
| `pre_merge` | rebase のあと、fast-forward か push の前 | worktree | 取り込みを止め、タスクに戻す (5.5) |
| `post_merge` | 既定ブランチに入った直後 (PR なら、マージを検出して本体を進めた直後) | 本体のチェックアウト | 取り込みは戻さない。出力の末尾をメインエージェントへの文面に足す |

- フックは 1 行のシェルのコマンドで、`bash -c` で走らせる。終了コードが 0 なら成功である。同じ点のフックは `position` の順に走らせ、最初の失敗で止める。
- 制限時間 (`timeout_secs`、既定 600 秒) を過ぎたら、プロセスグループごと止めて失敗にする。
- 環境変数で文脈を渡す。`HARNESS_TASK_ID`、`HARNESS_PROJECT` (名前)、`HARNESS_BRANCH`、`HARNESS_DEFAULT_BRANCH`、`HARNESS_BASE_SHA`、`HARNESS_HEAD_SHA`、`HARNESS_WORKTREE`、`HARNESS_MAIN_CHECKOUT` である。
- 出力は末尾の 4 KB だけを使う。全文は `<アプリのデータ>/hook-logs/<task>-<point>-<name>.log` に上書きで残し、文面にそのパスを書く。
- 走っている間、タスクの進捗メモに `pre_merge: clippy` のように出す。タスクの状態は `working` のままにする。
- `worktree: false` のタスクと、取り込むものがないターンでは走らせない。
- `pre_merge` は、取り込む commit があるターンの終わりに毎回走る。重い検査を置くと、その分だけ引き渡しが遅れる。何を置くかは project の持ち主が決める。「既定ブランチが動いていたときだけ走らせる」という条件は、必要になったら足す。

使い方の例を挙げる。`post_create` に `bun install --frozen-lockfile`、`pre_merge` に `cargo clippy --workspace -- -D warnings` と `cargo test --workspace`、`post_merge` に `bun run reload`、である。IOTI に何を置くかは、段階 4 の実環境の確認で決める。

フックの作成と編集は、Bot のツール (4 章の `project_hook_*`) と、設定の project の節 (6.2) の両方からできる。
別エージェントによるレビュー (worker の review) は消す。要るときは、メインエージェントが `slow` ロールのタスクを `worktree: false` で作って、ブランチの差分を読ませる。

### 5.5 衝突

rebase が衝突したら、ハーネスは `git rebase --abort` で戻し、同じタスクに system input を送ってターンをもう一度回す。
文面は「既定ブランチが進み、<ファイルの一覧> で衝突した。`git rebase <default_branch>` をやり直して解き、検査を通してからターンを終える」とする。
衝突を解くのに必要な文脈を一番持っているのは、その変更を書いたタスク自身である。メインエージェントにもユーザーにも解かせない (D7 の回答)。

`pre_merge` のフックが失敗したときも同じ形で戻す。文面は「取り込みの前のフック <名前> が失敗した。<出力の末尾>。直して commit してからターンを終える」とする。

衝突とフックの失敗を合わせて、2 回まで戻す。それでも取り込めなければ `merge_state` を `conflict` か `hook_failed` にし、引き渡しの文面にその旨を足す。ブランチは残る。worktree は手番の終わりに片付ける (5.6)。
このとき報告に判断事項がなくても、メインエージェントへ system input として届くので、メインエージェントが次の手 (もう一度指示する、捨てる、ユーザーに聞く) を決める。
戻している間は取り込みのロックを放す。ほかのタスクの取り込みを止めないためである。

### 5.6 後片付けと、数と容量の表示

worktree を消す (`git worktree remove --force` と `git worktree prune`) のは次のときである。

- タスクが `done` で、そのタスクの未解決のキュー (`queued` か `taken`) がないとき。`merge_state` も未コミットの変更の有無も問わない。未コミットの変更は worktree ごと消える。手番の終わりの取り込みの直後、`task_merge` のあと、最後の 1 件が解決されたとき、起動時に消す。ブランチは、基点にない commit があるか、`merge_state` が `pr_open` か `stacked` なら残し、それ以外は消す (D12 の回答)。
- `held`、`blocked`、`conflict`、`hook_failed` のタスクも、取り込みを待つ間 worktree を持ち続けない。取り込みを待つ commit はブランチにある。`task_merge` と再開は、worktree がなければブランチから作り直してから取り込む (5.4)。`task_merge` が作り直してから取り込み終えるまでは、片付けはそのタスクに触れない。2026-12 には、`pr` の取り込みが未実装で常に `blocked` になる project (survey) と、`held` のまま判断されないタスクの worktree が残り続け、合わせて 100 GB を超えた。
- git が使えない中身 (`.git` だけが残ったもの、本体側の記録が消えたもの) も同じく消す。project のリポジトリそのものがなくなっていれば、ディレクトリを消して `worktree` を NULL にし、`branch` は残す。
- タスクが `cancelled` か `failed` になってから 24 時間たったとき。未取り込みの commit があればブランチは残し、なければ消す。
- `task_move` で別の project に移したとき。
- 起動時に、どのタスクにも結び付いていない worktree が置き場にあれば消す。

判断待ちのあるタスクは高い確率で再開するので、その間は worktree を残して作り直しを避ける。`task_message` (UI からの指示も同じ) が終わったタスクを再開するときは、その呼び出しの中で状態を `queued` に戻す。片付けは終わったタスクにしか触れないので、これから使う worktree を消して作り直すことはない (#77 では、メッセージとキューの解決が同じミリ秒に来て、消した直後に作り直していた)。

worktree の数にも空き容量にも上限は設けない (D11 の回答)。代わりに、今どれだけあるかを見えるようにする。

- 設定の project の節に、project ごとの worktree の数と合計の容量、置き場のボリュームの空き容量を出す (6.2)。
- project の行を開くと、worktree が 1 個 1 行で並ぶ。タスクの番号と題、タスクの状態、取り込みの状態、容量、最後に使った時刻を出す。
- 行ごとに「消す」を置く。実行中のタスクの worktree は消せない。未コミットの変更か未取り込みの commit があるときは、その旨を行に出して、もう一度押すと消す。未取り込みの commit があればブランチは残す。消したあとでタスクが再開されたら、ブランチか既定ブランチから作り直す。
- 残ったブランチ (`harness/task-*`) の件数も同じ場所に出し、一括で消せるようにする。
- Bot には、`project_list` の行に worktree の数を出す。

容量は `du` で測ると、クローンで共有している分も数えてしまい、実際に増えた量より大きく出る。APFS はファイルごとの「ほかと共有していない分」を返せるので (`getattrlist` の `ATTR_CMNEXT_PRIVATESIZE`)、それを足し合わせた値を主に出す。15 万ファイルを数えるので、節を開いたときに裏で測り、結果を使い回す。この値が現実的な時間で取れるかは、段階 3 の最初に確かめる。取れなければ、持ち込んだディレクトリを除いた `du` の値で代える。
IOTI では、worktree 1 個あたりの追加の使用量は、ライブラリのビルドだけで 0.7 GB、テストと Tauri のビルドまで行うと 2 から 4 GB と見込む。

### 5.7 target の扱い: 四つの案

| 案 | ディスク | ビルド時間 | 問題 |
|---|---|---|---|
| A: worktree ごとに APFS クローンで持ち込む (推奨) | 最初は 0、あとは作り直した分だけ (実測 0.7 GB から) | 最初のビルドで workspace の crate だけ作り直す (実測 19 秒) | macOS の APFS に依存する。本体の `target` を掃除しても、クローンが残っている間はその分の領域が戻らない |
| B: `CARGO_TARGET_DIR` を全 worktree で共有する | 増えない | 依存は共有できる | cargo がビルドの間 `target` をロックするので、並行のビルドが直列になる。workspace の crate は worktree を行き来するたびに作り直す。ソースの時刻だけで新旧を判定する箇所があり、別の worktree の成果物を誤って使うおそれがある。dev サーバーのビルドとも取り合う |
| C: sccache | キャッシュの分だけ増える | 依存のコンパイルは速くなる | incremental と併用できず、リンクと workspace の crate には効かない。導入と設定が要る (今は入っていない) |
| D: worktree ごとに空の `target` から作る | 1 個あたり 10 GB 以上 | 最初のビルドが数分から十数分 | 空きが足りない |

推奨は案 A である。omp の `worktree.clone` と同じ考え方で、実測でも成り立った。
`carry` は Rust に限らない。`node_modules` も同じ手順で持ち込むので、worktree で `bun run build` がそのまま動く。
APFS でないボリュームでは `cp -c` が失敗するので、そのときは持ち込みを飛ばして空から作る (案 D になる)。

案 A に決まった (D9 の回答)。ただし実測したのは `cargo build -p harness-core --lib` だけである。次を、worktree の実装の最初の段階 (10 章の V0) で、クローンした worktree の中で確かめる。

| 確かめるコマンド | 見ること |
|---|---|
| `cargo test --workspace` | 依存 crate を作り直さないこと。作り直した単位の数と時間 |
| `cargo clippy --workspace --all-targets` | 同上 (clippy は別の成果物を持つ) |
| `cargo build -p my-harness` と `bun run tauri build` の Rust の部分 | ビルドスクリプトが絶対パスを埋め込む crate (tauri、tauri-build、wry など) が作り直されるか |
| `bun run build` | クローンした `node_modules` でそのまま通るか |

依存の作り直しが起きたら、どの crate がなぜ作り直されたかを `CARGO_LOG=cargo::core::compiler::fingerprint=info` で調べる。数個で済むなら受け入れる。大半が作り直されるなら、worktree の場所を固定の名前にして使い回す、依存だけ別の `target` を共有する、などの代案を出してから先へ進む。

#### V0 の結果

条件: cargo 1.100.0、rustc 1.100.0。本体の `target` は 21.7 GB、ファイル 29,743 個 (直前に掃除されていた)。本体で `cargo test --workspace` と `cargo clippy --workspace --all-targets -- -D warnings` を通して温めた。`cargo build --workspace` は本体では走らせず (動いているアプリのバイナリを置き換えないため)、`tauri dev` が本体で作った成果物をそのまま使った。worktree は `~/Library/Caches/<identifier>/wt/v0` に作った。容量は、全部のファイルについて `getattrlist` の `ATTR_CMNEXT_PRIVATESIZE` (クローン元と共有していない分) を足して測った。S1 の容量の表示もこの方法で取れる。

表 1: コマンドごとに、クローンし直した `target` で 1 回ずつ走らせた。

| コマンド | 単位の数 | 作り直した単位 | ビルドの時間 | ビルド後の共有していない分 |
|---|---|---|---|---|
| `cp -cRp target` (クローン) | | | 4.5 秒 | 0.00 GB |
| `cargo test --workspace` | 681 | 9 | 31.4 秒 (テストの実行を含めて 41 秒) | 3.63 GB |
| `cargo clippy --workspace --all-targets -- -D warnings` | 754 | 10 | 11.5 秒 | 0.41 GB |
| `cargo build --workspace` | 677 | 6 | 32.8 秒 | 1.34 GB |

表 2: 一つのクローンで、検査の順に続けて走らせた。手順は下の避け方の 1 のとおり。ほかのタスクのビルドと重なって機械が混んでいたので、時間は表 1 より長い。

| コマンド | 作り直した単位 | ビルドの時間 | 共有していない分 (累計) |
|---|---|---|---|
| `cargo test --workspace` | 9 | 36.9 秒 | 3.63 GB |
| `cargo clippy --workspace --all-targets -- -D warnings` | 10 | 19.7 秒 | 4.05 GB |
| `cargo build --workspace` | 3 | 62.3 秒 | 5.21 GB |
| 2 巡目 (3 つとも) | 0 | 各 0.4 秒 | 5.21 GB |
| `cp -cRp node_modules` のあと `bun run build` | | 0.3 秒と 2.2 秒で通った | 0.00 GB |

作り直した単位は、どのコマンドでも workspace の 3 crate (`router`、`harness-core`、`my-harness` の lib、bin、テスト、ビルドスクリプト) だけだった。依存の crate は 0 個で、`tauri`、`tauri-build`、`wry` も作り直さなかった。本体の `tauri dev` が作った依存の成果物を、worktree の `cargo build --workspace` がそのまま使えた。
5.21 GB の内訳は `incremental` 2.4 GB、`build/my-harness` 1.9 GB、`build/harness-core` 0.7 GB、`build/router` 0.3 GB である。表 2 の `cargo build` で `harness-core` と `my-harness` をもう一度作るのは、テストのビルドでは dev-dependencies の feature が混ざって lib の成果物が別になるためで、クローンとは関係がない (本体でも同じことが起きる)。

作り直しの理由は fingerprint のログで確かめた。cargo 1.100 ではログの target が `cargo::compiler::fingerprint` に変わっているので、上の段落の `CARGO_LOG` はこちらの名前で使う。

- workspace の lib: `StaleItem(ChangedFile)`。worktree のソースの mtime (チェックアウトの時刻) が、クローンした dep-info の mtime (`-p` で本体のビルドの時刻のまま) より新しいため。パスは理由になっていない。workspace の crate の単位のハッシュは worktree の場所によらず本体と同じで (`build/harness-core/<hash>` の名前が全部一致した)、fingerprint の中のパスも workspace からの相対である。worktree の場所の違いで古いハッシュが増えることもない (C1 の手がかり)。
- `my-harness` のビルドスクリプトの実行: `RerunIfChangedOutputPathsChanged`。`tauri-build` が `tauri.conf.json` と `capabilities` を絶対パスで `rerun-if-changed` に出すため。実行は 0.3 秒ほどで、`my-harness` はどのみち mtime で作り直す。
- 依存のビルドスクリプトの出力 (`libsqlite3-sys` などの `rustc-link-search`) は本体の `target` の絶対パスを持っているが、cargo が `root-output` を見て新しい `target` のパスに読み替える。worktree でのリンクの `-L` は全部 worktree の `target` を指し、本体の `target` を参照する rustc の呼び出しは 0 個だった。本体の `target` を掃除しても、worktree のビルドは壊れない。

見つかった危険は、中身の違う成果物を新しいと誤って判定することである。
1 回目の連続の計測では、チェックアウトから 10 分ほどあとにクローンし直した。その間に、本体の `target` へ新しいコミット (`forms::explain` の引数が変わった `25e7fec`) の `harness-core` が書き込まれていた。fingerprint に `/private/tmp/mh-wt48` のパスが残っており、ほかのタスクが `CARGO_TARGET_DIR` で本体の `target` を使ってビルドしたとみられる。成果物の mtime が worktree のソースより新しく、単位のハッシュも同じなので、cargo は古いソースの worktree で新しいソースの `harness-core` を fresh と判定し、`my-harness` のコンパイルが型の不一致で失敗した。型が合ってしまえば、失敗せずに違う中身のまま通ることもありうる。本体自身も同じ理由で誤判定しうるので、本体の `target` をほかの作業ツリーから `CARGO_TARGET_DIR` で使わないことも project の記憶に書く (D1)。

避け方と、W1 でクローンを使う条件:

1. クローンをチェックアウトより先に行う。`git worktree add --no-checkout <path> <ref>`、`cp -cRp <本体>/target <path>/target`、`git -C <path> reset --hard` の順にする。これで worktree のソースの mtime が、クローンした成果物のどれよりも新しくなり、workspace の crate は必ず作り直される。表 2 はこの手順で測った。チェックアウトのあとにクローンする場合は、クローンのあとに追跡しているファイルを全部 `touch` しても同じになる。
2. `cp` には `-p` を付けたままにする。1 の順序を守れば `-p` がなくても安全だが、両方を外すと全部の成果物がソースより新しくなり、workspace の crate を作り直さずに本体の成果物を使ってしまう。
3. mtime ではなく中身のハッシュで判定する `-Zchecksum-freshness` は nightly だけなので使わない。workspace の 3 crate の作り直し (1 コマンドあたり 10 秒から 1 分) は受け入れる。
4. 1 個の worktree は、3 つの検査を通すと 5 GB ほどを持つ。2.4 の 0.7 GB は lib だけを作った場合の値である。並行の worktree が 10 個なら 50 GB ほどになるので、S1 の容量の表示と片付けが要る。
5. `bun run tauri build` (release) は確かめていない。本体の `target` に release の成果物がないので、クローンしても空から作るのと同じになる。サブエージェントの検査には含めないので、W1 の前提にはしない。
6. クローンの最中に本体で依存のビルドが走ると、書きかけのファイルを写すおそれがある。依存を作り直すのは `Cargo.lock` が変わったときくらいなので、W1 では、ビルドが説明のつかない失敗をしたら worktree の `target` を消して空から作り直す逃げ道を用意するだけにする。

結論: W1 は案 A のクローンを使ってよい。条件は 1 と 2 (チェックアウトの前に `cp -cRp` でクローンする) で、依存の作り直しは起きない。

### 5.8 IOTI 自身を編集するタスク

動いているアプリは、本体のチェックアウト (`~/programs/my-harness`) から `bun run dev:manual` で起動した dev ビルドである。ファイルの監視はしていないので、本体のファイルが取り込みで変わっても、`reload` を呼ぶまでアプリは変わらない。

- サブエージェントは worktree で検査 (`cargo fmt`、`clippy`、`test`、`bun run build`) を通す。UI の見た目は、今までどおりモックのブラウザのスクリーンショットで確かめる。
- サブエージェントは `bun run reload` を呼ばない。`reload` が読むのは本体のソースで、自分の worktree の変更は映らない。`reload rust` はアプリごと再起動して、ほかのタスクのターンを中断する。
- 取り込みのあとの `reload` (web) と `reload rust` は、メインエージェントが行う (D17 の回答)。web はいつでもよい。rust は、実行中のタスクがないときか、ユーザーに頼まれたときに 1 回だけ行う。web の `reload` は `post_merge` のフックに置くこともできるが、置くかどうかは段階 4 で決める。
- この運用は IOTI に固有なので、コードには書かず、project の記憶 (pinned) に書く。`docs/handoff.md` の「起動と反映」も合わせて直す。
- `target` の古い成果物 (2.4) は二つに分けて扱う (D18 の回答)。ハッシュが増え続ける原因の調査は、メインエージェントが別のタスクとして起こす。削除は、動いているタスクがなくなったときに、最後の `reload rust` を行うタスクが `cargo clean` をしてから再起動する。worktree がクローンを持っている間はその分の領域が戻らないので、残っている worktree が少ないときに行うのがよい。`cargo clean` の直後に作る worktree は小さい `target` をクローンするので、最初のビルドは依存から作り直しになる。この決まりも project の記憶に書く。

worktree の変更を、取り込む前に実際のアプリで見たい場合がある。そのためには、別のポートと別のデータディレクトリで二つ目の dev を起こす必要がある (同じ DB を二つのアプリが開くのは危ない)。データディレクトリを環境変数で差し替える仕組みが今はないので、これは後の課題にする。

### 5.9 メインエージェントはどちらを見るか

メインエージェントは本体のチェックアウト、つまり取り込み済みの状態を見る。
取り込みがターンごとに自動で行われるので、本体はほぼ最新である。
取り込まれていない作業 (`held`、`conflict`、実行中) は、`task_get` の差分の要約で知る。細かく読みたいときは、`worktree: false` のタスクを作るか、`bash` で `git diff <default_branch>...harness/task-<id>` を読む。
メインエージェントに worktree の中を直接読ませるツールは足さない。メインエージェントの仕事は窓口と割り振りで、コードを読むのはタスクの仕事である。

## 6. UI

### 6.1 左のサイドバー

「プロジェクト」の見出し、project の行、新規作成のボタンを外す。残るのは Bot の一覧、利用枠のメーター、忘却、統計、設定である。
ホームの件数の表示から project を外す。

### 6.2 project の一覧と詳細

置き場所の案は三つある。

| 案 | 評価 |
|---|---|
| 設定の中に「プロジェクト」の節を置く (推奨) | project は Bot が登録するもので、ユーザーが見るのは確認と手直しのときだけである。設定に置けば、左にも右にも項目が増えない |
| 左の下 (忘却、統計の並び) に 1 項目足す | 決定 1 (左の主役にしない) には反しないが、開く頻度に対して目立ちすぎる |
| 右のトレイに三つ目のタブを足す | トレイは「今動いているもの」の場所で、ほとんど変わらない一覧を置くと性格が混ざる |

設定の「プロジェクト」の節は、1 project が 1 行の表にする。列は、名前、パス、既定ブランチ、取り込み方、実行中のタスク数、worktree の数と合計の容量、残っているブランチの数、である。表の上に、置き場のボリュームの空き容量を 1 行で出す。
行を開くと、その場で次が出る。モーダルも別ページも作らない。

- 編集の欄: 名前、既定ブランチ、取り込み方 (GitHub のリモートがあるときだけ `pr` を選べる)、持ち込むパス。
- フック: 点ごとに、名前、コマンド、制限時間、有効かどうかの行。その場で足し、変え、消せる。
- worktree: 5.6 の一覧と、行ごとの「消す」。残りブランチの一括削除。
- アーカイブと削除。

手で登録する入口として、表の下に「パスを指定して追加」を 1 行だけ置く。検証は Bot のツールと同じものを通す (git でなければ `git init` することを、押す前にその行に出す)。
project の記憶は、今の記憶ビューの対象の切り替えに project を並べて見せる (今もその形なら変えない)。

### 6.3 タスクと判断待ち

右のトレイのタブ (タスク、判断待ち) は #48 のままにする。足すのは次だけである。

- タスクの行のメタ情報 (id、経過時間の並び) に project の名前を文字で足す。色の付いたチップにはしない。
- `merge_state` が `conflict`、`hook_failed`、`blocked`、`held`、`pr_open`、`stacked`、`pr_closed` のときだけ、同じメタ情報の並びにその語を出す。`merged` と `none` は何も出さない。色に意味を持たせず、語で示す。
- `waiting` のタスクは、タスクのタブの中で、動いているタスクの下にまとめて並べる。行の形はほかのタスクと同じで、メタ情報に `#61 #62 の後` (依存があるとき) か `未開始` (`start: false` のとき) を出す。専用の画面やボードは作らない。
- `waiting` のタスクを開くと、タスクの画面に保存された指示が出る。ヘッダーに「開始」を一つ置く (`task_start` と同じ。依存が残っていれば、依存を無視して始めるかをその場で確かめる)。入力欄からの送信は指示への追記になる。
- タスクの画面 (`TaskView`) のヘッダーのメタ情報に、project、ブランチ、取り込みの状態、PR へのリンクを足す。
- タスクの画面に、スレッドと差分を切り替えるタブを足す。差分は `IssueDetail.tsx` の差分ビューを移す。中身は、worktree があれば未コミットを含む既定ブランチとの差、なければブランチとの差、取り込み済みなら `base..merged_sha` の差である。
- 判断待ちのタブは変えない。取り込みの失敗は判断待ちには積まず、メインエージェントに届く (5.5)。

### 6.4 消す画面

`Board.tsx` と `IssueDetail.tsx` を消す (差分ビューだけタスクの画面に移す)。`App.tsx` のルート `board` と `issue`、`ProjectEditor` のモーダル、ディープリンク `harness://issue/<id>` を消す。
統計の project 別の内訳は残す (`requests.project_id` はタスクでも入っている)。統計のうち issue の状態遷移を使う部分 (カレンダーの issue の区間、issue の件数の集計) は消す。
i18n の `en.ts` と `ja.ts` から issue とボードの節を消し、設定の project の節とタスクのメタ情報の語を足す。

## 7. 記憶

project の記憶 (`memories.project_id`、`Scope::Project`) は残す。今の規則も基本はそのまま使う。

- 記憶を持つ Bot は `projects.bot_id` で、`project_create` を呼んだ Bot が入る。`project_update` では変えず、変えたいときはユーザーが設定で変える。Bot が消えたら NULL になり、次にその project でタスクを作った Bot が引き継ぐ。
- project の記憶は、メインエージェントのプレフィックスに常には入れない (4 章のユーザーの方針)。Bot が `project_list` に `id` を渡したときと、`project_create` が登録済みの project を返すときに、pinned の全文と索引を M10 の予算 (`memory_budget_project` 500 token) の中で返す (P1 で実装済み)。メインのボットのプレフィックスからは外した (`render_projects` と `memory_project_full` は削除)。サブエージェントのプレフィックスに入れるのは M1 で行う。
- サブエージェントのプレフィックスには、今は project の記憶が入っていない (worker には入っていた)。project を持つタスクには、worker と同じ規則 (pinned の全文と索引を同じ予算に収める) で入れる。リポジトリでの作法 (検査のコマンド、`reload` の決まり) をここに書けば、指示文に毎回書かずに済む。
- サブエージェントは今 `memory_search` と `memory_get` だけを持つ。書き込みはメインエージェントが報告を読んで行う、という分担は変えない。
- トリガーの対象から `issue` を外す。タスクのイベントに `merged` を足す (`task:<id>` が取り込まれたら無効にする、と書ける)。
- 忘却 (`forget.rs`) から issue の検索と削除を外す。project の記憶は今までどおり対象である。worktree のファイルとブランチの中身は、リポジトリの中身と同じく忘却の対象外である。

## 8. GitHub 連携と PR

今回作る (D15 の回答)。今の `github.rs` (Issues の取り込み、コメントの鏡写し、push と PR 作成) と `issues::approve` の `gh pr merge` は issue に結び付いていて、実際の GitHub で一度も動かしていない。これは消し、タスクに載せ替えた新しい `github.rs` を書く。
`web/scrapers/github.rs` は web_fetch 用の別物なので残す。
GitHub とのやり取りは、今と同じく `gh` コマンドで行う。トークンをハーネスが持たずに済む。

### 8.1 取り込み方 pr

取り込み方の既定は `local` (rebase と fast-forward) のままである。`pr` は次のどちらかで選ぶ。

- project の既定を変える: `project_update` の `integrate: "pr"`、または設定の project の節。
- タスクごとに選ぶ: `task_create` の `integrate: "pr"`、または `task_merge` の `integrate`。

`pr` を選べるのは、project に `github_repo` があるとき (登録時に `remote` の URL が `github.com` の `owner/name` と読めたとき) で、`gh auth status` が通るときだけである。満たさなければ、理由を返して断る。

`pr` のタスクは、基点が `<remote>/<default_branch>` になる。worktree を作るときと rebase の前に `git fetch <remote> <default_branch>` を行う。ローカルの既定ブランチにだけある commit (`local` で取り込まれて、まだ push されていないもの) を PR に混ぜないためである。

5.4 の手順 7 から先は次のようになる。

1. `git push --force-with-lease <remote> harness/task-<id>`。ターンごとに rebase するので、2 回目からは強制の push になる。
2. PR がまだなければ `gh pr create --head harness/task-<id> --base <default_branch>` で作る。題はタスクの題、本文は報告の outcome と `Task #<id>`、ひも付いた issue があれば `Closes #<n>` である。既にあれば push だけで PR は更新される。
3. `merge_state` を `pr_open` にし、`pr_number` と `pr_url` を書く。
4. PR の base が既定ブランチなら、自動マージを頼む (8.2)。
5. 引き渡しの文面に `Opened PR <url>.` か `Updated PR <url>.` と、自動マージの結果 (`merged`、`auto-merge enabled`、できなかった理由) を足す。
6. push か PR の作成に失敗したら `blocked` にして、`gh` の出力を文面に足す。

`pre_merge` のフックは push の前に走る。`post_merge` は、マージを検出して本体を進めたあとに走る。

### 8.2 PR のマージと検出

`pre_merge` が通って PR を出したら、ハーネスがそのまま自動マージを頼む (N1 の回答)。

- 呼ぶのは `gh pr merge <n> --auto <方式>` である。GitHub の側に必須のチェックやレビューがあれば、それが済んだ時点で GitHub がマージする。なければ、その場でマージされる。
- 方式は、リポジトリが許しているものから rebase、squash、merge の順に選ぶ (`gh repo view --json rebaseMergeAllowed,squashMergeAllowed,mergeCommitAllowed`。結果は project ごとに覚えておく)。履歴を一直線に保つためである。
- リポジトリが自動マージを許していない、または「必須の条件がないので自動マージにできない」と断られたら、`--auto` を外して直接マージする。それも断られたら (レビューが要る、衝突している)、`pr_open` のままにして、理由をメインエージェントへの文面に足す。
- `--delete-branch` は付けない。リモートのブランチは、上に積んだタスクの付け替え (8.3) が済んでからハーネスが消す。
- つまり、人の目を通したいリポジトリでは、GitHub の branch protection で必須のレビューかチェックを設定する。設定がなければ、`pr` は「GitHub を経由する `local`」として動く。
- 回答を待つ判断事項があるターンでは、push も PR も行わない。
- `pr_open` のタスクへの `task_merge` は、この自動マージの依頼をやり直す。

`pr_open` のタスクがある間だけ、5 分ごと (設定 `github_poll_secs`、既定 300) に `gh pr view <n> --json state,mergedAt,mergeCommit,reviewDecision,statusCheckRollup` を読む。自動マージを頼んだ直後、`task_merge` の直後、そのタスクの画面を開いたときにも読む。

- マージされていたら、`git fetch` し、本体が既定ブランチにいて fast-forward できるなら `git merge --ff-only <remote>/<default_branch>` で本体を進める。できなければ (ローカルにだけある commit がある、未コミットの変更が重なる)、本体は触らず、その旨を文面に足す。`merge_state` を `merged` にし、`post_merge` を走らせ、上に積んだタスクの基点を付け替え (8.3)、ローカルとリモートのブランチを消し (ローカルは `-D`。squash でマージされると未マージに見えるため)、待っているタスクを判定し、メインエージェントに `PR <url> was merged.` を system input で渡す。その場でマージされたときは、この知らせを引き渡しの文面にまとめる。
- マージされずに閉じられていたら、`pr_closed` にしてメインエージェントに知らせる。ブランチは残す。
- レビューで変更を求められたら (`reviewDecision` が `CHANGES_REQUESTED` に変わったら)、または必須のチェックが失敗したら、メインエージェントに 1 回知らせる。タスクへの指示はメインエージェントが `task_message` で行う (N2 の回答)。指示を受けたタスクがターンを終えると、同じ PR に push され、自動マージの依頼はそのまま生きている。

### 8.3 PR を待つ依存先の上に積む

`after` の依存先が PR を出してマージを待っている間に、待つ側のタスクを始める (N3 の回答)。必須のレビューがあるリポジトリでは PR が何時間も開くので、その間も後続の作業を進めるためである。

始める条件:

- 依存先のうち、まだ既定ブランチに入っていないものが 1 件だけで、それが `pr_open` であること。ほかの依存先は 3.4 の条件 (`done` で `merged` か `none`) を満たしていること。
- `pr_open` の依存先が 2 件以上あるときは、1 件に減るまで待つ。二つのブランチの上に同時には積めないからである。
- 判定の点に「依存先が PR を出したとき」を足す。

積み方:

- 待つ側のタスクの `base_ref` に `harness/task-<依存先>` を入れ、worktree をそのブランチの先頭から作る。`base_sha` はその先頭である。
- サブエージェントのプロンプトには、「このブランチは、まだマージされていない task #<依存先> の PR の上に積んである。依存先の commit は自分の変更ではない」と足す。
- ターンの終わりの取り込みは 5.4 と同じ手順で、基点が依存先のブランチになる。rebase と `pre_merge` のあとは、取り込み方で分かれる。
  - `pr` のタスク: push し、PR を `--base harness/task-<依存先>` で作る (積んだ PR)。GitHub では自分の commit だけが差分に出る。自動マージは頼まない (頼むと依存先のブランチにマージされてしまう)。`merge_state` は `pr_open` になる。
  - `local` のタスク: 既定ブランチには入れない (依存先の未マージの commit まで入ってしまう)。`merge_state` を `stacked` にして、依存先のマージを待つ。
- 積んだタスクの上に、さらに別のタスクを積める。条件は同じである。

依存先が直されたとき (積み直し):

- 依存先のタスクが再開され、ターンの終わりにブランチが書き換わって push されたら、ハーネスはその上に積んだタスクを順に積み直す。
- 積み直しは `git rebase --onto <依存先の新しい先頭> <base_sha>` である。`base_sha` (前に積んだときの依存先の先頭) を使うので、依存先が rebase で commit を作り直していても、自分の commit だけが載せ替わる。
- 積んだタスクのターンが走っている間は触らない。そのターンの終わりの取り込みが同じ rebase を行う。
- 走っていなければ、ハーネスがその場で行う (worktree が片付け済みならブランチから作り直す)。きれいに載ったら `pre_merge` を走らせ、`pr` なら push する。ターンは回さない。メインエージェントへは、依存先の引き渡しの文面に `Restacked #63 on #61.` を 1 行足すだけにする。
- 衝突したか `pre_merge` が失敗したら、5.5 と同じく、積んだタスクに system input を送ってターンを回す。回数の数え方も同じである。
- 連鎖 (A の上に B、B の上に C) では、B の積み直しが終わって B のブランチが変わった時点で C を積み直す。

依存先がマージされたとき (基点の付け替え):

1. 8.2 のマージの検出の中で、依存先のリモートのブランチを消す前に行う。
2. 積んだタスクの `base_ref` を NULL に戻す。基点は既定の基点 (`pr` なら fetch した `<remote>/<default_branch>`、`local` なら進めたあとの既定ブランチ) になる。
3. `git rebase --onto <新しい基点> <base_sha>` で載せ替える。依存先が squash でマージされていても、`base_sha` より前の commit は載せないので、依存先の変更が二重にならない。
4. `pre_merge` を走らせる。
5. `pr` のタスクは、push してから `gh pr edit <n> --base <default_branch>` で PR の base を付け替え、ここで自動マージを頼む。`local` のタスクは、5.4 の手順 8 から先 (fast-forward) へ進み、`stacked` から `merged` になる。
6. 積んだタスクのターンが走っている間は、`base_ref` だけを戻しておき、残りはそのターンの終わりの取り込みに任せる。
7. 衝突と `pre_merge` の失敗は、積み直しと同じく、そのタスクに戻す。

依存先の PR がマージされずに閉じられた (`pr_closed`) ときは、積んだタスクは動かさない。メインエージェントへの知らせに、上に積んでいるタスクの番号を足す。メインエージェントは、依存先を直して出し直すか、積んだタスクを取り消すか、`task_merge` で既定の基点に付け替えるか (`base_sha` より後の自分の commit だけを載せる) を決める。

### 8.4 GitHub Issues

issue という入れ物はハーネスからなくしたので、GitHub Issues の鏡を持つことはしない。タスクに番号をひも付けるだけにする (N4 の回答)。

- `task_create` の `github_issue: <n>` で、タスクに issue の番号を持たせる (`tasks.github_issue`)。project に `github_repo` が要る。
- 同じ project で、同じ番号を持つ取り消されていないタスクが既にあれば、新しく作らずにそのタスクを返す。取り込みを何度走らせても重ならない。
- ひも付いたタスクが PR を出すとき、本文に `Closes #<n>` を入れる。PR がマージされると、GitHub の側で issue が閉じる。
- 取り込み方が `local` のタスクでは、ハーネスは GitHub に何も書かない (push していないので、閉じる根拠がない)。
- issue の一覧を読むのは Bot である。メインエージェントが `gh issue list -R <owner/name>` を読み、`start: false` と `github_issue` を付けてタスクを作る。これが「GitHub の issue をバックログに入れる」形になる。定期的に行いたければ、既にあるルーチン (`routines.rs`) にその指示を書く。ハーネスに専用の同期のループは作らない。
- タスクの画面のヘッダーに、issue へのリンクを出す。

## 9. 移行

実データが 0 件なので、データの移行はない。起動時の `migrate` で次を行う。

1. `projects` を新しい列で作り直す (0 件なので DROP して CREATE でよい。念のため、行があれば `name`、`path`、`default_branch`、`bot_id`、`created_at` だけを写す)。
2. `threads` を `issue_id` なしで作り直し、行を写す。
3. `issues`、`issue_deps`、`issue_comments`、`issue_transitions` を DROP する。
4. `tasks` に `isolation`、`worktree`、`branch`、`base_sha`、`base_ref`、`merge_state`、`merged_sha`、`integrate`、`pr_number`、`pr_url`、`github_issue`、`hold` を足す (`ADDED_COLUMNS`)。
5. `task_deps` と `project_hooks` を作る。
6. 統計の `issue_id` の列と索引を消す。
7. `memory_triggers` の `issue` の行を片付ける。
8. 設定の要らなくなったキーを消す。
9. `<アプリのデータ>/worktrees/` が残っていれば消す。

`schema/20_issues.sql` は `20_projects.sql` に名前を変え、`projects` と `project_hooks` を置く。
スキーマの変更は、後の段階の分 (`task_deps`、`project_hooks`、PR の列) も含めて最初の段階で全部入れる。後の段階のタスクが並行で `db.rs` とスキーマを触らずに済むようにするためである。

### 9.1 UI とコアの間のコマンド

UI とコアを別のタスクで並行に作れるように、Tauri のコマンドの名前と形を先に決めておく。

| コマンド | 引数 | 返すもの |
|---|---|---|
| `projects_list` | なし | project の行。3.3 の列に、実行中のタスク数、待ちのタスク数、worktree の数、残りブランチの数を足したもの |
| `project_create` | `path`、`name?` | 登録した project (`initialized` で `git init` したかを返す) |
| `project_check` | `path` | 登録せずに検証だけを行う。通るか、`git init` が要るか、断る理由 |
| `project_update` | `id` と、変える項目 (`name`、`default_branch`、`integrate`、`carry`、`archived`) | 変えたあとの project |
| `project_delete` | `id` | なし |
| `project_worktrees` | `id` | worktree の行 (`task_id`、題、タスクの状態、`merge_state`、パス、ブランチ、未コミットの有無、未取り込みの commit 数、最後に使った時刻) |
| `worktree_sizes` | `project_id` | `task_id` ごとの容量と、ボリュームの空き。遅いので別のコマンドにする |
| `worktree_remove` | `task_id`、`force` | なし。`force` なしで未コミットか未取り込みがあれば、その旨のエラー |
| `project_branches_prune` | `id` | 消した数 |
| `project_hooks` | `project_id` | フックの行 |
| `project_hook_save` | フック (`id` があれば更新) | 保存したフック |
| `project_hook_delete` | `id` | なし |
| `task_start` | `id`、`ignore_after?` | なし |
| `task_diff` | `id` | 差分の文字列 (6.3 の中身) |
| `tasks_list`、`task_get` | 既存 | `Task` に `project_name`、3.3 で足した列、`after` (依存先の id の配列) を足す |

消すコマンドは、`project_get` と、`issue` で始まるもの全部、`import_roadmap` である。

コードは次のとおりにする。

| ファイル | 扱い |
|---|---|
| `crates/core/src/issues.rs`、`worker.rs`、`scheduler.rs`、`github.rs` | 消す。`worker.rs` の git の小さな関数 (`git`、`git_raw`、`cmd`) と worktree の作成と削除は、新しい `worktree.rs` に移す。`github.rs` は 8 章の中身で書き直す |
| `crates/core/src/projects.rs` | 列を減らし、検証を 4.1 と 4.3 に置き換える。`git init`。`spent_usd` と予算まわりを消す |
| `crates/core/src/worktree.rs` (新規) | worktree の作成、持ち込み、rebase、取り込み、片付け、一覧と容量、二つのロック |
| `crates/core/src/hooks.rs` (新規) | フックの CRUD と実行 |
| `crates/core/src/github.rs` (書き直し) | push、PR の作成、状態の読み取り、マージ、ポーリング |
| `crates/core/src/tasks.rs` | `prepare` の cwd、ターンの終わりの取り込み、衝突とフックの失敗での再ターン、片付けの呼び出し、`waiting` と `after` の判定 |
| `crates/core/src/tools/tasks.rs`、`tools/projects.rs` (新規)、`tools/reports.rs` | `project`、`worktree`、`after`、`start`、`integrate`、`github_issue`、`task_start`、`task_move`、`task_merge`、`project_*`、`project_hook_*`、`task_report` の `hold_merge` |
| `crates/core/src/tools/shell.rs` | 本体のパスを含むコマンドの拒否 |
| `crates/core/src/prefix.rs`、`memory.rs` | メインとサブのプロンプトの文面、project の記憶の入れ方、トリガーの対象 |
| `crates/core/src/notify.rs`、`i18n.rs` | issue の通知 (完了、失敗、マージ、入力待ち、予算) を消す。バッジの件数はキューだけにする。project の登録とフックの変更の通知を足す |
| `crates/core/src/stats.rs`、`calendar.rs`、`forget.rs`、`bots.rs`、`agent.rs` (`Attribution.issue_id`)、`lib.rs`、`db.rs` | issue への参照を消す |
| `src-tauri/src/commands/issues.rs` | 消し、9.1 のコマンドを新しい `commands/projects.rs` と `commands/tasks.rs` に置く |
| `src-tauri/src/shell.rs`、`lib.rs` | ディープリンクの `issue` を消す |
| `src/views/Board.tsx`、`IssueDetail.tsx` | 消す (差分ビューは `TaskView.tsx` へ) |
| `src/App.tsx`、`api.ts`、`views/Settings.tsx`、`views/TaskView.tsx`、`views/Stats.tsx`、`views/Calendar.tsx`、`i18n/*` | 6 章のとおり |
| `docs/roadmap.md`、`docs/handoff.md` | M3 を「廃止、M16 に置き換え」と書き、M16 としてこの設計を載せる。handoff の概要、構成、既知の課題、起動と反映を直す |

消える Rust は約 2500 行、TypeScript は約 500 行である。足すのは、`worktree.rs`、`hooks.rs`、`github.rs`、tools を合わせて 1200 行ほどと見込む。

## 10. 実装の分割

今は worktree がないので、同じファイルを触る作業は並べられない。段階 1 と 2 では、ファイルが重ならない組だけを並行にする (今の進め方、つまり同じ作業ツリーで自分のファイルだけを commit する)。
段階 2 が入って IOTI を project として登録したあとは、ハーネス自身の作業が worktree で動く。段階 3 は、同じファイルを触るタスクも並べられる (重なりは rebase で解かれる。これがそのまま実地の試験になる)。

role は Bot のロール表の名前である。`slow` は強くて深いモデル、`default` は Bot のモデル、`smol` は安くて速いモデルを指す。

| 段階 | id | 作業 | 主なファイル | 依存 | role |
|---|---|---|---|---|---|
| 0 | V0 | `target` のクローンの検証 (5.7 の表)。コードは変えない。結果をこの文書の 5.7 に書き足す | `docs/design-projects.md` | なし | default |
| 1 | R1 | issue、worker、scheduler、古い github を消す (Rust)。スキーマを全部入れる (9 章の 1 から 9)。通知、統計、忘却、記憶のトリガーから issue を外す。`projects.rs` の列を減らす。9.1 のうち project の CRUD のコマンド | 9 章の「消す」と参照元、`projects.rs` (構造体と CRUD)、`db.rs`、`schema/`、`src-tauri/src/commands/`、`src-tauri/src/lib.rs`、`shell.rs` | なし | slow |
| 1 | U1 | UI から issue ボード、issue 詳細、左の project を消す。設定に project の節を作る (一覧、編集、手動の追加)。9.1 の形に合わせ、まだないコマンドはモックで作る | `src/` (`App.tsx`、`api.ts`、`views/Settings.tsx`、`Board.tsx`、`IssueDetail.tsx`、`Stats.tsx`、`Calendar.tsx`、`i18n/*`、モック) | なし (9.1 が契約) | default |
| 2 | W1 | `worktree.rs` とタスクへの組み込み (作成、持ち込み、cwd、rebase、`local` の取り込み、衝突での再ターン、片付け、起動時の掃除、二つのロック)。`task_report` の `hold_merge`。`bash` の本体パスの拒否。サブのプレフィックス。フックと PR を差し込む場所は、関数の呼び出し口だけ空で用意する | `worktree.rs`、`tasks.rs`、`tools/reports.rs`、`tools/shell.rs`、`prefix.rs` | R1、V0 | slow |
| 2 | P1 | 登録の検証 (4.1) と `git init` (4.3)、`project_list`、`project_create`、`project_update` のツール、登録の通知 | `projects.rs` (検証)、`tools/projects.rs`、`tools/mod.rs`、`notify.rs`、`i18n.rs` | R1。W1 と並行できる | default |
| 2 | T1 | `task_create` の `project` と `worktree`、`task_move`、`task_merge`、`task_get` の拡張、メインのプロンプト (project の一覧は入れず、`project_list` で調べるように書く) | `tools/tasks.rs`、`prefix.rs`、`tasks.rs` (小さく) | W1、P1 | default |
| 2 | G1 | 関門: `reload rust` で反映し、IOTI を project として登録する。二つのタスクを同時に動かして、取り込み、衝突、`blocked`、片付けを確かめる | なし | T1 | メインエージェント |
| 3 | A1 | `waiting`、`start: false`、`after`、`task_start`、依存の判定と知らせ、最初の入力への依存先の 1 行。判定は「依存先ごとの状態から、始めるか、どの基点で始めるかを返す」一つの関数にまとめ、GH2 が `pr_open` の枝を足せるようにする | `tasks.rs`、`tools/tasks.rs`、`commands/tasks.rs` | G1 | slow |
| 3 | A2 | UI: トレイの待ちのタスクの並び、タスクの画面の「開始」。タスクの行とヘッダーのメタ情報、差分のタブ、`task_diff` | `views/TaskView.tsx`、`api.ts`、`i18n/*`、`commands/tasks.rs` | G1 (A1 とは 9.1 が契約) | default |
| 3 | H1 | フック: `hooks.rs` (CRUD と実行)、取り込みと worktree の作成への差し込み、`project_hook_*` のツール、コマンド、サブのプロンプトへの一覧、設定の project の節のフックの欄 | `hooks.rs`、`worktree.rs`、`tasks.rs`、`tools/projects.rs`、`prefix.rs`、`commands/projects.rs`、`views/Settings.tsx` | G1 | slow |
| 3 | S1 | worktree の数と容量の表示、個別の削除、残りブランチの削除 (コアと UI)。最初に `ATTR_CMNEXT_PRIVATESIZE` で容量が取れるかを確かめる | `worktree.rs` (一覧と容量)、`commands/projects.rs`、`views/Settings.tsx` | G1 | default |
| 3 | M1 | 記憶: サブのプレフィックスに project の記憶、メインのプレフィックスから led project の記憶を外す (7 章)、トリガーの `merged` | `memory.rs`、`prefix.rs` | G1 | default |
| 3 | D1 | 文書: roadmap の M16、handoff の更新。IOTI の project の記憶 (検査、reload、`cargo clean` の決まり) を書く | `docs/` | G1 | smol |
| 3 | GH1 | GitHub: 新しい `github.rs` (push、PR の作成と更新、自動マージの依頼と方式の選択と直接マージへの切り替え、状態の読み取り、ポーリング、マージの検出と本体の fast-forward、ブランチの削除)、`integrate` と `github_issue`、`task_merge` の PR の枝、`pr` の基点、PR と issue のリンクの表示 | `github.rs`、`worktree.rs`、`tasks.rs`、`tools/tasks.rs`、`tools/projects.rs`、`lib.rs` (ポーリングの起動)、`views/TaskView.tsx` | H1 (フックの差し込みと同じ場所を触る) | slow |
| 3 | GH2 | 積み上げ (8.3): `pr_open` の依存先での開始と `base_ref`、積んだ PR (`--base`、自動マージなし)、`local` の `stacked`、依存先が直されたときの積み直し、マージされたときの基点の付け替えと `gh pr edit --base`、連鎖、`pr_closed` の知らせ、サブのプロンプトの 1 行 | `worktree.rs`、`github.rs`、`tasks.rs`、`prefix.rs` | GH1、A1 | slow |
| 4 | G2 | 実環境の確認: フックを IOTI に置いて試す。捨ててよい GitHub のリポジトリで PR の一巡を試す (作成、更新、必須の条件がないときのその場のマージ、branch protection があるときの自動マージ、自動マージを許していないリポジトリ、閉じられたとき)。積み上げを試す (2 段の連鎖、依存先の修正での積み直し、squash でのマージのあとの付け替え)。`after` の連鎖を試す | なし | 段階 3 の全部 | メインエージェントと default |
| 5 | C1 | `target` のハッシュが増え続ける原因の調査 (メインエージェントが起こす)。動いているタスクがなくなったときの、最後の `reload rust` のタスクでの `cargo clean` | なし | いつでも | default |
| 後 | | フックの「既定ブランチが動いたときだけ」の条件、二つ目の dev (データディレクトリの差し替え)、PR のレビューコメントをタスクへ自動で戻すこと | | | |

並行にできる組は次のとおりである。

- 段階 0 と 1: V0、R1、U1 の三つを同時に動かせる。R1 と U1 は 9.1 のコマンドの形を契約にして、互いを待たない。U1 が先に入っても、コマンドがない間は project の節が空になるだけである。
- 段階 2: W1 と P1 を同時に動かせる (`projects.rs` は P1 だけ、`tasks.rs` と `prefix.rs` は W1 だけが触る)。T1 はその二つのあとに 1 本で行う。
- 段階 3: A1、A2、H1、S1、M1、D1 を同時に動かせる。全員が worktree で動くので、`tasks.rs`、`worktree.rs`、`Settings.tsx` の重なりは rebase で解く。GH1 は H1 のあとにする。取り込みの手順の同じ場所に枝を足すので、並べると衝突が意味の上でも起きやすいからである。GH2 は GH1 と A1 のあとに 1 本で行う。
- 同時に動かす数は `max_concurrent_tasks` (今 4) に収まる。段階 3 の 6 本は、4 本と 2 本に分かれて流れる。

テストは、`worker.rs` と `projects.rs` にある一時リポジトリのテスト用の関数 (`temp_repo`) を `worktree.rs` に移して使う。
最低限、次を自動テストにする。

- W1: 二つのタスクが別のファイルを変えて両方取り込まれる。同じ行を変えて、後のタスクに衝突の system input が届く。本体に重なる未コミットの変更があると `blocked` になる。`hold_merge` で取り込まれない。片付けの条件。基点の側が書き換わっても (`base_sha` より前の commit が別のハッシュになっても)、`--onto` の rebase で自分の commit だけが載る。
- P1: 検証 4.1 の各項目。4.3 の各項目 (物置の名前、子孫の `.git`、大きさ、大きいファイル)。`git init` のあとに worktree が作れる。失敗したら元に戻る。
- A1: 依存先が取り込まれたら始まる。依存先が失敗したら始まらず、知らせが 1 回届く。`start: false` は `task_start` まで始まらない。
- H1: `pre_merge` の失敗で取り込まれず、タスクに戻る。2 回で `hook_failed` になる。制限時間。`post_merge` の失敗で取り込みが戻らない。
- GH1: `gh` を偽のコマンドに差し替えて、PR の作成、更新、自動マージの依頼、断られたときの直接マージへの切り替え、マージの検出、閉じられたときの状態の遷移を確かめる。ローカルの bare リポジトリをリモートにして push を確かめる。
- GH2: 依存先が `pr_open` になったら始まり、依存先のブランチから worktree ができる。`pr_open` の依存先が 2 件なら始まらない。依存先のブランチを書き換えると積み直される。衝突したらタスクに戻る。依存先を squash でマージした形にして付け替えると、依存先の変更が二重にならない。`local` のタスクが `stacked` から `merged` になる。

## 11. 判断事項

### 11.1 決まったこと (キュー #22 の回答)

| id | 問い | 決まったこと | 反映した場所 |
|---|---|---|---|
| D1 | issue と報告の統合の形 | A: issue をなくし、タスクとキューに吸収する | 3 章 |
| D2 | 「まだ始めない作業」と依存 | 今回作る。`start: false`、`after`、`task_deps`。依存先が終わったら自動で始まる。UI はトレイのタスクのタブに待ちとして並べる | 3.4、6.3 |
| D3 | Bot による project の登録の承認 | 承認なし。検証して通知で知らせる | 4.1 |
| D4 | git でないディレクトリ | 登録できる。登録時に `git init` する。危険な場所を断る検証、最初の commit、`.gitignore` を決めた | 4.3 |
| D5 | 取り込みのタイミング | ターンの終わりに自動。回答を待つ判断事項があれば、回答のあとのターンの終わり (#834。当初は `hold_merge` で保留できた) | 5.4 |
| D6 | 取り込み方 | rebase と fast-forward | 5.4 |
| D7 | 衝突を誰が解くか | そのタスク自身が 2 回まで。だめならメインエージェントへ | 5.5 |
| D8 | 取り込みの前の検査 | 固定の検査はしない。project ごとのフック (`post_create`、`pre_merge`、`post_merge`) と、Bot の CRUD ツール | 5.4、4 章 |
| D9 | `target` の扱い | APFS クローン。`cargo test`、clippy、Tauri のビルドでの確認を最初の段階に入れる | 5.7、10 章の V0 |
| D10 | worktree の置き場 | `~/Library/Caches/<identifier>/wt` | 5.1 |
| D11 | 上限 | なし。数と容量の表示と、個別の削除を作る | 5.6、6.2 |
| D12 | worktree を消すタイミング | 手番を終えて判断待ちがなくなったらすぐ。取り込み済みかどうかも、未コミットの変更があるかどうかも問わない (2026-12 に変更) | 5.6 |
| D13 | 読むだけのタスク | `worktree: false` で本体を読む | 5.2 |
| D14 | project の一覧の置き場 | 設定の中の節 | 6.2 |
| D15 | GitHub 連携と PR | 今回作る。取り込み方の一つとして PR を選べる。既定は rebase と fast-forward。Issues は番号のひも付け | 8 章 |
| D16 | project の予算と同時実行数 | 両方消す | 3.2 |
| D17 | IOTI の `reload` | タスクは呼ばない。取り込みのあとにメインエージェントが行う | 5.8 |
| D18 | `target` の古い成果物 | 原因の調査は別タスク。削除は、動いているタスクがなくなったときの最後の `reload rust` のタスクで `cargo clean` | 5.8、10 章の C1 |

### 11.2 決まったこと (キュー #29 の回答)

| id | 問い | 決まったこと | 反映した場所 |
|---|---|---|---|
| N1 | PR を誰がマージするか | b: `pre_merge` が通ったら自動でマージする (`gh pr merge --auto`) | 8.1、8.2 |
| N2 | PR のレビューで変更を求められたとき | a: メインエージェントに知らせるだけ | 8.2 |
| N3 | `after` の依存先が PR を待っているとき | b: PR を出した時点で始め、依存先のブランチの上に積む。積み直しと基点の付け替えを行う | 3.4、8.3 |
| N4 | GitHub Issues との同期の形 | a: 番号のひも付けだけ | 8.4 |
| N5 | `git init` の最初の commit | a: `.gitignore` で外したもの以外を全部。しきい値は 5,000 ファイル、200 MB、1 ファイル 50 MB | 4.3 |
| N6 | 取り込みの直列化 | a: project ごとに 1 件ずつ | 5.4 |

### 11.3 決まったこと (キュー #31 の回答)

N1 と N3 を設計に落とす中で出た点である。回答はどれも第 3 版の本文のとおりで、設計の中身は変わらない。記号は、キューでは M1 から M4 だった。10 章のタスク M1 (記憶) と重なるので、ここでは Q1 から Q4 と書く。

| id | 問い | 決まったこと | 反映した場所 |
|---|---|---|---|
| Q1 (キューの M1) | 自動マージの方式 | a: リポジトリが許すものから rebase、squash、merge の順に選ぶ | 8.2 |
| Q2 (キューの M2) | 必須の条件がなく `--auto` が使えないリポジトリ | a: その場で直接マージする。人の目を通したいリポジトリは branch protection で止める | 8.2 |
| Q3 (キューの M3) | `pr_open` の依存先が 2 件以上あるタスク | a: 1 件に減るまで待つ | 3.4、8.3 |
| Q4 (キューの M4) | 依存先が直されたときの積み直しを誰が行うか | a: ハーネスが自動で行い、衝突かフックの失敗のときだけタスクに戻す | 8.3 |

## 12. 未確認の点とリスク

- `target` のクローンは、`cargo build -p harness-core --lib` だけで確かめた。`cargo test --workspace`、`cargo clippy`、Tauri のビルド (ビルドスクリプトが `OUT_DIR` の絶対パスを埋め込む) で依存の作り直しが起きないかは、V0 で確かめる。起きても正しさは保たれ、遅くなるだけである。
- `cp -cRp` で 15 万ファイルを複製するのに 19 秒かかった。古い成果物を掃除すれば短くなる。
- 上限をなくしたので、worktree が増えて空きがなくなることを止めるものは表示だけである。空きは約 58 GB、worktree 1 個で最大 4 GB と見込むので、同時に 4 本なら余裕がある。
- 重い `pre_merge` を置くと、取り込みが 1 件ずつなので、引き渡しが数分単位で遅れる。2 回失敗すると `hook_failed` で止まり、メインエージェントの手が要る。
- フックは Bot が自由に書き換えられる。検査を外して通すこともできるので、変更はトーストで知らせるが、止めはしない。
- PR の経路は、偽の `gh` とローカルのリモートでしか自動テストできない。本物の GitHub での確認は G2 で行う。`gh` の出力の形が変わると壊れる。
- `pr` のタスクはターンごとに強制の push をする。PR に人が commit を足していると `--force-with-lease` が断るので、そのときは `blocked` になる。
- `local` と `pr` を同じ project で混ぜると、ローカルの既定ブランチとリモートがずれ、PR のマージのあとに本体を fast-forward できないことがある。そのときは本体を触らずに知らせるだけなので、ユーザーかメインエージェントが push か pull で合わせる。
- `git init` の検証は、決まった名前としきい値による。許すべき場所を断ることも、その逆もありうる。断られたら自分で `git init` すれば登録できる。
- 容量の表示 (ほかと共有していない分) が現実的な時間で取れるかは未確認である (S1 の最初に確かめる)。
- ユーザーが本体のチェックアウトで未コミットの編集をしていると、重なるファイルの取り込みが `blocked` になる。頻発するなら、ユーザー自身も worktree で作業するか、取り込み先を別のチェックアウトにする案を考える。
- `bash` の本体パスの拒否は文字列の一致で、すり抜けも誤検出もありうる。
- R1 は消す範囲が広い (約 30 ファイルに参照がある)。データが 0 件なので実害は出にくいが、統計とカレンダーの表示は目で確かめる。
- worktree が動き出すまでの段階 1 と 2 は、今と同じ干渉の中で作業することになる。
- 自動マージの `gh pr merge --auto` が、必須の条件のないリポジトリでその場でマージするか、エラーを返すかは、`gh` と GitHub の設定による。どちらでも動くように直接マージへの切り替えを入れたが、実際の振る舞いは G2 で確かめる。
- 必須の条件のないリポジトリでは、`pr` はすぐにマージされる。人の目を通すかどうかは、ハーネスではなく GitHub の branch protection が決める。
- 積み上げは、手順が多い (積み直し、付け替え、連鎖、走っているターンとの兼ね合い)。GH2 が一番壊れやすいので、自動テストを厚くし、G2 で本物の GitHub でも確かめる。
- 積んだ PR の base を付け替える前に依存先のリモートのブランチが消えると (GitHub の「マージ後にブランチを消す」設定)、GitHub が積んだ PR を自動で付け替えるか、閉じる。閉じられたら `pr_closed` になるので、`task_merge` で出し直す。
