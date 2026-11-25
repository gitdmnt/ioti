# 設計: project と issue と報告キューの統合、タスクごとの worktree

task #58 の成果物である。コードは変えていない。
`docs/roadmap.md` の M3 (プロジェクトと issue の自動消化)、M9 (サブエージェントのタスク)、M12 (報告のキュー) を読んだ前提で書く。
判断が分かれる点には案を並べ、おすすめに「推奨」と書いた。ユーザーに決めてもらう点は最後の「判断事項」にまとめた。

## 1. 要約

- project は「名前の付いた作業場所」に縮める。中身は git リポジトリのパス、既定ブランチ、worktree に持ち込むディレクトリの一覧、記憶だけにする。
- issue はなくす。作業の単位はタスク、判断と結果の記録は `task_reports` (報告のキュー) に一本化する。issue の `needs_input` と `review` は、キューの判断事項に置き換わる。
- scheduler と worker (issue の自動消化) は消す。同時実行の制御はタスクのキューが既に持っている。
- project は Bot がツールで登録し、タスクに割り当て、別の project へ移せる。ユーザーが手で登録する前提をなくす。
- project を持つタスクは、必ず自分の git worktree とブランチ (`harness/task-<id>`) で作業する。ターンが終わるたびにハーネスが既定ブランチへ取り込む (rebase してから fast-forward)。衝突はそのタスク自身が解く。
- ビルドの `target` は、worktree を作るときに APFS のクローン (copy on write) で持ち込む。実測で 62 GB の `target` を 19 秒、追加の使用量ほぼ 0 で複製でき、その後のビルドは workspace の crate だけを作り直した。
- 左のサイドバーから project を外す。project の一覧と編集は設定の中に置く。issue ボードと issue 詳細は消す。タスクの画面に差分のタブを足す。
- GitHub 連携 (Issues 同期、PR、マージ) は今回消し、必要になったらタスクの取り込み方法の一つとして作り直す。

## 2. 現状の確認

### 2.1 実データ

`harness.db` を読み取り専用で確かめた (2026-11-26)。

| 表 | 件数 |
|---|---|
| projects | 0 |
| issues | 0 |
| tasks | 58 |
| tasks のうち project_id を持つもの | 0 |

タスクは 58 件すべてが Bot の作業ディレクトリ (`bots/<id>`) を cwd にして始まり、`bash` で `cd /Users/naot/programs/my-harness` してからリポジトリを触っている。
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

`/Users/naot/programs/my-harness/target` は 62 GB、ファイル数は 15 万である。
内訳を見ると、依存 crate の成果物は合計 10 GB ほどで、残りの約 48 GB は workspace の crate (`harness-core` 21 GB、`my-harness` と `my-herness` 計 20 GB、`router` 4.6 GB、`herness-core` 2.6 GB) の古いハッシュの成果物だった。`harness-core` だけで 41 個のハッシュがある。
つまりディスクを食っているのは依存ではなく、作り直すたびに溜まる workspace の古い成果物である。これは worktree と関係なく掃除できる (判断事項 D18)。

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
| 欠点 | 「まだ始めない作業」の置き場がなくなる | #48 を捨てる。窓口が増える | 同じ概念が二つ残り、どちらに書くかを毎回迷う |

推奨は案 A である。理由は三つある。

- 実際に使われているのはタスクとキューで、issue は 0 件である。使われている側に寄せるほうが安全である。
- ユーザーは窓口を一つにしたい。issue ボードとコメントと回答欄は、M12 で捨てた「レポートの束」と同じ形の二つ目の窓口になる。
- issue が持っていた役割は、下の表のとおりタスクとキューでほぼ覆える。

「まだ始めない作業の置き場」(バックログ) は、当面は作らない。今のユーザーは頼んだらすぐ始めさせており、先の予定は `docs/roadmap.md` と Bot の記憶にある。必要になったら、タスクに「先行タスクが終わったら始める」(`after`) を足す形で作る (3.4)。

### 3.2 issue の機能の行き先

| issue の機能 | 行き先 |
|---|---|
| タイトル、本文、受け入れ条件 | タスクのタイトルと最初の指示。受け入れ条件は指示の中に書く |
| 状態 `open` | なくす (バックログは持たない) |
| 状態 `queued`、`running` | タスクの `queued`、`thinking`、`working` |
| 状態 `needs_input` | サブエージェントの `ask` と、判断事項つきの `task_report`。どちらもキューに入る |
| 状態 `review` | なくす。取り込みは自動で、止めたいときはサブエージェントが報告で保留を指定する (5.4)。別エージェントのレビューは後回し |
| 状態 `done`、`failed`、`cancelled` | タスクの同名の状態 |
| 優先度 | なくす。メインエージェントが作る順番で決まる |
| ラベル | なくす |
| 依存の DAG | 当面なくす。後で `after` として戻す |
| 試行回数、別モデルでの再試行 | なくす。失敗の報告を受けたメインエージェントが、ロールを変えて作り直す |
| コメント | タスクのスレッド (`task_message`、ユーザーの直接指示) |
| ブランチと worktree | タスクが持つ (5 章) |
| 差分ビュー | タスクの画面のタブ (6 章) |
| PR、GitHub Issues 同期 | 消す。後で作り直す (8 章) |
| roadmap の取り込み | 消す。メインエージェントが roadmap を読んでタスクを作れば足りる |
| 担当 Bot への短い報告 | 既にある報告ステップ |
| プロジェクトの記憶への書き込み | 残す (7 章) |
| 予算の上限と超過の通知 | 消す。project ごとのコストは統計に出ている (判断事項 D16) |
| project ごとの同時実行数 | 消す。全体の `max_concurrent_tasks` と worktree の上限で抑える |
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
  carry TEXT NOT NULL DEFAULT '[]',      -- worktree にクローンで持ち込む相対パスの JSON 配列。空なら自動検出
  bot_id INTEGER REFERENCES bots(id) ON DELETE SET NULL, -- 記憶を持つ Bot (登録した Bot)
  archived_at INTEGER,                   -- 一覧と Bot のツールから隠す
  created_at INTEGER NOT NULL
);
```

消す列は `test_cmd`、`lint_cmd`、`worker_model`、`budget_usd`、`concurrency`、`github_repo`、`github_label`、`budget_hold` である。
テストと lint のコマンドは、リポジトリの文書 (my-harness なら `docs/handoff.md`) か project の記憶に書いてあれば、サブエージェントが読んで実行する。ハーネスが実行する場面がなくなるので、列として持つ理由がない。
モデルはロール (M11) で選ぶので `worker_model` も要らない。

#### tasks (列を足す)

| 列 | 型 | 意味 |
|---|---|---|
| `project_id` | 既存 | 作業する project。NULL なら Bot の作業ディレクトリ |
| `isolation` | TEXT、既定 `worktree` | `worktree` か `none`。`none` は project のチェックアウトをそのまま読む (読むだけのタスク向け) |
| `worktree` | TEXT | worktree の絶対パス。まだ作っていないか、片付けたあとは NULL |
| `branch` | TEXT | `harness/task-<id>`。片付けたあとも、未取り込みの commit があれば残る |
| `base_sha` | TEXT | 最後に rebase した既定ブランチの commit |
| `merge_state` | TEXT、既定 `none` | `none` (取り込むものがない)、`pending` (未取り込みの commit がある)、`merged`、`held` (サブエージェントが保留)、`conflict` (衝突を解けなかった)、`blocked` (メインのチェックアウトの都合で取り込めない) |
| `merged_sha` | TEXT | 最後に取り込んだときの既定ブランチの先頭 |

状態 (`status`) は今の六つのままにする。取り込みの状態を `status` に混ぜないのは、タスクが `done` でも取り込みが `conflict` のことがあり、二つは別の軸だからである。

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

### 3.4 後で足すもの: after

`task_create` に `after: [task_id, ...]` を足す。指定したタスクがすべて `done` かつ `merged` になるまで `queued` のまま待ち、始まるときの worktree は、先行タスクの取り込みを含む既定ブランチから作る。
表は `task_deps(task_id, depends_on)` を足すだけで、待ちの判定は今のタスクのキューに入れる。
先行タスクが `failed` か `cancelled` になったら、待っているタスクは始めず、メインエージェントに system input で知らせる。
これは今回の必須の範囲に入れない (判断事項 D2)。

## 4. Bot のツール

メインエージェント (orchestrator) のツールに次を足す。サブエージェントには渡さない。

| ツール | 引数 | 動作 |
|---|---|---|
| `project_list` | なし | `#id name path (branch) 実行中 n 件、worktree n 個` の行を返す。アーカイブ済みは出さない |
| `project_create` | `path`、`name` (省略可) | 検証 (4.1) を通ったら登録する。同じリポジトリが登録済みなら、その project をそのまま返す (何度呼んでも安全) |
| `project_update` | `id`、`name`、`default_branch`、`carry`、`archived` | 指定した項目だけを変える。`path` は変えられない |
| `task_create` | 既存の引数に加えて `project`、`worktree` | `project` は id、名前、絶対パスのどれか。絶対パスで未登録なら、`project_create` と同じ検証をして登録する。`worktree: false` で `isolation` を `none` にする |
| `task_move` | `id`、`project` (`null` で Bot の作業ディレクトリへ) | タスクの作業場所を変える (4.2) |
| `task_get` | 既存 | 返す JSON に `project`、`branch`、`worktree`、`merge_state`、既定ブランチとの commit 数の差、差分の要約 (`git diff --stat`) を足す |
| `task_merge` | `id` | `held`、`conflict`、`blocked` のタスクの取り込みをやり直す |

`task_create` の `project_id` は `project` に置き換える。Bot が id を調べる一手間をなくし、「リポジトリのパスを指示文に書く」今の癖から「`project` に渡す」へ移しやすくするためである。
メインエージェントのプロンプト (`prefix.rs`) には、「リポジトリでの作業は指示文にパスを書かず `project` で渡す。そうするとタスクは専用の worktree で動く」と書く。あわせて、登録済みの project の名前とパスの一覧をプレフィックスに入れる (件数が少ないので全件)。

project の削除は Bot のツールにしない。Bot はアーカイブだけができ、削除はユーザーが設定画面で行う。

### 4.1 誤ったリポジトリを登録しないための検証

`project_create` (と `task_create` の自動登録) は、次を順に確かめる。どれかに反したら、理由と直し方を返して登録しない。

1. `path` を正規化する (`canonicalize`、シンボリックリンクを解く)。存在するディレクトリであること。
2. ユーザーのホームの下にあること。ホームそのものは不可。
3. ホームからの相対パスに、`.` で始まる要素 (`.ssh`、`.config` など) と `Library` を含まないこと。アプリのデータディレクトリと worktree の置き場もこれで除かれる。
4. `git rev-parse --show-toplevel` が成功すること。結果が `path` と違うときは、toplevel のほうを登録する (サブディレクトリを渡されても、リポジトリの根を登録する)。
5. linked worktree でないこと (`git rev-parse --git-common-dir` が toplevel の `.git` を指すこと)。worktree を渡されたら、本体のパスを添えて拒否する。
6. bare リポジトリでないこと。
7. 既定ブランチを検出できること。`origin/HEAD` の指す名前、なければ今チェックアウトしているブランチ、の順に採る。detached HEAD で `origin/HEAD` もなければ拒否する。
8. 正規化したパスが登録済みなら、新しく作らず既存の project を返す。

名前を省いたらディレクトリ名にし、重なったら末尾に数字を付ける。
登録したら、アプリ内のトーストと OS の通知で「project <名前> を <パス> で登録した」と知らせる。承認は求めない (判断事項 D3)。
Bot は既に `bash` でどこでも触れるので、登録が新しい権限を与えるわけではない。検証の目的は、間違った場所に worktree とブランチを作らないことである。

git でないディレクトリは登録できないことにする (判断事項 D4)。project を作る目的が worktree だからで、git でない場所での作業は、今までどおり Bot の作業ディレクトリと `bash` で行う。

### 4.2 task_move

タスクを別の project に移す場面は二つある。メインエージェントが project を付け忘れて作った、または、作業の途中で別のリポジトリの仕事だと分かった、である。

- 実行中のターンがあれば割り込んで止める (`task_message` と同じ)。
- 元の worktree に未コミットの変更か未取り込みの commit があれば拒否し、先に取り込むか捨てるように返す。commit を別のリポジトリへ運ぶことはしない。
- 元の worktree を片付け、`project_id` を書き換える。新しい worktree は次のターンの最初に作る。
- スレッドに「作業ディレクトリが <新しいパス> に変わった」という system input を足す。タスクのプレフィックスは cwd を含んで凍結されているので、そのスレッドのスナップショットを捨てて作り直す (プロンプトキャッシュは 1 回外れる)。
- 統計の `requests.project_id` は、移したあとのリクエストから新しい project になる。過去の行は書き換えない。

## 5. タスクごとの worktree

### 5.1 場所とブランチ

- ブランチ名は `harness/task-<task_id>` にする。
- 置き場は、設定 `worktree_root` (既定 `~/Library/Caches/com.naot.myharness/wt`) の下の `<project_id>/<task_id>` にする。

今の worker は `<アプリのデータ>/worktrees/` に置くが、そのパスは `Application Support` の空白を含み、ビルドスクリプトやシェルの引数で壊れやすい。
リポジトリの中 (`<repo>/.worktrees/`) に置く案は、メインのチェックアウトで動く vite、cargo、grep が中を歩くのでやめる。
`Caches` の下は空白がなく、Spotlight とバックアップの対象からも外れる。消えて困るのは未コミットの変更だけで、commit は本体の `.git` に入っている (判断事項 D10)。

### 5.2 作るタイミングと手順

タスクを作った時点では作らず、最初のターンが始まるとき (`tasks.rs` の `prepare`) に作る。キューで待っている間に既定ブランチが進んでも、新しいところから始められる。

1. リポジトリごとのロックを取る (プロセス内の mutex。omp の `withRepoLock` と同じ)。
2. 上限を確かめる (5.6)。超えていたら、タスクを `queued` に戻して進捗メモに理由を書く。
3. `git worktree prune` のあと、`git worktree add -b harness/task-<id> <場所> <default_branch>`。
4. `carry` の各パスを `cp -cRp <repo>/<パス> <worktree>/<パス>` でクローンする。`carry` が空なら、リポジトリの直下にある `target` と `node_modules` のうち、存在して git が無視しているものを対象にする。クローンに失敗しても (APFS でないなど) タスクは続け、進捗メモに書く。
5. `tasks.worktree`、`branch`、`base_sha` を書く。
6. cwd を worktree にしてターンを始める。

再開するターンでは、worktree が残っていればそれを使う。片付け済みなら、ブランチが残っていればそこから、なければ既定ブランチから作り直す。
ターンの最初に、worktree がきれいで既定ブランチが `base_sha` より進んでいれば、`git rebase <default_branch>` で追いつかせる。衝突したら中止して、そのまま始める (取り込みのときに改めて扱う)。

`isolation` が `none` のタスクは、project のチェックアウトを cwd にする。worktree もブランチも作らない。プロンプトには「このチェックアウトは他のタスクと共有している。ファイルを変えない」と書く。調査や設計だけのタスク向けである (判断事項 D13)。

### 5.3 サブエージェントへの伝え方

project を持つタスクのプレフィックスに、次の内容を足す (英語で書く)。

- 作業ディレクトリは project <名前> の git worktree で、ブランチ `harness/task-<id>` を既定ブランチの <sha> から切ってある。
- 作業はこのブランチに commit する。ブランチを切り替えない。push しない。
- 本体のチェックアウト <パス> は触らない。ほかのタスクとユーザーが使っている。
- ターンが終わると、ハーネスがこのブランチを既定ブランチに rebase して取り込む。取り込ませたくないときは、`task_report` の `hold_merge` を true にして理由を outcome に書く。
- ビルドの成果物 (`target` など) は本体のクローンで、最初のビルドでは workspace の crate だけが作り直される。

`read`、`edit`、`grep` は cwd の外を拒否するので、worktree が cwd になれば、これらのツールで本体を書き換えることはできない。
`bash` は外へ出られる。指示文にリポジトリの絶対パスが書かれていると、サブエージェントは `cd` で本体へ行ってしまう。そこで、worktree を持つタスクの `bash` は、コマンドに本体のパスが文字列として含まれていたら実行せず、「このタスクは worktree <パス> で作業する。相対パスを使う」と返す。雑な一致だが、誤りの大半はこれで止まる。読むだけの用途で本体を見たいときの抜け道は作らない (worktree に同じものがある)。

### 5.4 既定ブランチへの取り込み

#### 誰がいつ取り込むか

| 案 | 内容 | 評価 |
|---|---|---|
| 1 (推奨) | ターンが正常に終わるたびに、ハーネスが自動で取り込む。サブエージェントは報告の `hold_merge` で止められる | 今は commit がその場で main に入っている。使い勝手を変えずに干渉だけをなくせる |
| 2 | 判断事項のない報告のときだけ自動で取り込む | 判断待ちの間、終わった作業も main に入らず、ほかのタスクがそれを前提にできない |
| 3 | メインエージェントが `task_merge` を呼ぶ | メインエージェントのターンとトークンを毎回使う。呼び忘れる |
| 4 | ユーザーがボタンで承認する | 窓口が増える。issue の `review` と同じで、使われなくなる |

推奨は案 1 である。
判断事項があっても取り込むのは、判断事項の多くが「追加でこれもやるか」「この既知の問題をどうするか」で、できあがった commit を無効にしないからである。判断の結果しだいで捨てる作業のときだけ、サブエージェントが `hold_merge` を使う。

#### 手順

順番は、作業のターン、報告ステップ、取り込み、メインエージェントへの引き渡し、とする。
報告ステップを先にするのは、`hold_merge` を読むためと、作業のターンのプロンプトキャッシュをそのまま使うためである。

1. `hold_merge` が true なら `merge_state` を `held` にして終わる。
2. worktree に未コミットの変更があれば、取り込みは commit 済みの分だけで進め、引き渡しの文面に「未コミットの変更が worktree に残っている」と足す。ハーネスが勝手に commit することはしない。
3. ブランチが既定ブランチより進んでいなければ `none` で終わる。
4. worktree で `git rebase <default_branch>` を行う。衝突したら 5.5 へ。
5. リポジトリごとのロックの中で、本体のチェックアウトに対して `git merge --ff-only harness/task-<id>` を行う。その前に、本体が既定ブランチをチェックアウトしていることを確かめる。
6. 成功したら `merge_state` を `merged`、`merged_sha` と `base_sha` を新しい先頭にする。
7. 本体が別のブランチにいる、または取り込む変更と重なる未コミットの変更が本体にあるときは、`blocked` にして理由を文面に足す。ブランチは残る。次のターンの終わりか `task_merge` でやり直す。

取り込み方は rebase してから fast-forward にする (判断事項 D6)。

| 案 | 評価 |
|---|---|
| rebase と fast-forward (推奨) | 履歴が一直線で、今の「小さい commit を main に積む」形と同じになる。衝突は worktree の中で起き、本体を汚さない |
| `merge --no-ff` (今の `issues::approve`) | マージ commit がタスクごとに増える。衝突が本体のチェックアウトで起きる |
| cherry-pick (omp の `branch`) | 結果は rebase と同じだが、本体の作業ツリーで 1 commit ずつ進むので、途中で止まると本体が中途半端になる |

rebase すると commit のハッシュが変わるので、報告の `commits` に書かれたハッシュは古くなりうる。ハーネスが足す 1 行に、取り込み後の範囲 (`a1b2c3d..d4e5f6a`) を書く。

#### 検査とレビュー

取り込みの前に、ハーネスがテストや lint を走らせることはしない (判断事項 D8)。
my-harness の検査一式 (`cargo clippy`、`cargo test`、`bun run build`) は数分かかり、サブエージェントが自分の worktree で既に通している。rebase のあとの組み合わせは未検査になるが、これは今 (同じ作業ツリーに全員が書く) より悪くならない。
壊れたら、次に検査を走らせたタスクかメインエージェントが気づく。頻発するなら、project に `check_cmd` を足して、rebase のあとで既定ブランチが動いていたときだけ走らせる。
別エージェントによるレビュー (worker の review) も消す。要るときは、メインエージェントが `reviewer` ロールのタスクを `worktree: false` で作って、ブランチの差分を読ませる。

### 5.5 衝突

rebase が衝突したら、ハーネスは `git rebase --abort` で戻し、同じタスクに system input を送ってターンをもう一度回す。
文面は「既定ブランチが進み、<ファイルの一覧> で衝突した。`git rebase <default_branch>` をやり直して解き、検査を通してからターンを終える」とする。
衝突を解くのに必要な文脈を一番持っているのは、その変更を書いたタスク自身である。メインエージェントにもユーザーにも解かせない (判断事項 D7)。

これを 2 回まで繰り返す。それでも取り込めなければ `merge_state` を `conflict` にし、引き渡しの文面にその旨を足す。ブランチと worktree は残る。
このとき報告に判断事項がなくても、メインエージェントへ system input として届くので、メインエージェントが次の手 (もう一度指示する、捨てる、ユーザーに聞く) を決める。

### 5.6 後片付けと上限

worktree を消す (`git worktree remove --force` と `git worktree prune`) のは次のときである。

- タスクが `done` で、`merge_state` が `merged` か `none` で、そのタスクの未解決のキュー (`queued` か `taken`) がないとき。取り込みの直後か、最後の 1 件が解決されたときに消す。ブランチも消す (`git branch -d`)。
- タスクが `cancelled` か `failed` になってから 24 時間たったとき。未取り込みの commit があればブランチは残し、なければ消す。
- `task_move` で別の project に移したとき。
- 起動時に、どのタスクにも結び付いていない worktree が置き場にあれば消す。

判断待ちのあるタスクは高い確率で再開するので、その間は worktree を残して作り直しを避ける (判断事項 D12)。
残ったブランチ (`harness/task-*`) は、設定の project の節に件数を出し、そこから一括で消せるようにする。

上限は二つ設ける (判断事項 D11)。

- 設定 `max_worktrees` (既定 6): 全 project の合計。超えるときは、まず片付けの条件を満たすものを消し、それでも超えるなら新しいタスクを `queued` で待たせる。
- 設定 `worktree_min_free_gb` (既定 10): 置き場のボリュームの空きがこれを下回ったら、新しい worktree を作らず待たせ、OS の通知を 1 回出す。

my-harness では、worktree 1 個あたりの追加の使用量は、ライブラリのビルドだけで 0.7 GB、テストと Tauri のビルドまで行うと 2 から 4 GB と見込む。6 個で 20 GB 前後になる。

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

### 5.8 my-harness 自身を編集するタスク

動いているアプリは、本体のチェックアウト (`/Users/naot/programs/my-harness`) から `bun run dev:manual` で起動した dev ビルドである。ファイルの監視はしていないので、本体のファイルが取り込みで変わっても、`reload` を呼ぶまでアプリは変わらない。

- サブエージェントは worktree で検査 (`cargo fmt`、`clippy`、`test`、`bun run build`) を通す。UI の見た目は、今までどおりモックのブラウザのスクリーンショットで確かめる。
- サブエージェントは `bun run reload` を呼ばない。`reload` が読むのは本体のソースで、自分の worktree の変更は映らない。`reload rust` はアプリごと再起動して、ほかのタスクのターンを中断する。
- 取り込みのあとの `reload` (web) と `reload rust` は、メインエージェントが行う。web はいつでもよい。rust は、実行中のタスクがないときか、ユーザーに頼まれたときに 1 回だけ行う。
- この運用は my-harness に固有なので、コードには書かず、project の記憶 (pinned) に書く。`docs/handoff.md` の「起動と反映」も合わせて直す。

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

設定の「プロジェクト」の節は、1 project が 1 行の表にする。列は、名前、パス、既定ブランチ、実行中のタスク数、worktree の数、残っているブランチの数、である。
行を開くと、その場で編集の欄 (名前、既定ブランチ、持ち込むパス) と、アーカイブ、削除、残りブランチの一括削除が出る。モーダルも別ページも作らない。
手で登録する入口として、表の下に「パスを指定して追加」を 1 行だけ置く。検証は Bot のツールと同じものを通す。
project の記憶は、今の記憶ビューの対象の切り替えに project を並べて見せる (今もその形なら変えない)。

### 6.3 タスクと判断待ち

右のトレイのタブ (タスク、判断待ち) は #48 のままにする。足すのは次だけである。

- タスクの行のメタ情報 (id、経過時間の並び) に project の名前を文字で足す。色の付いたチップにはしない。
- `merge_state` が `conflict`、`blocked`、`held` のときだけ、同じメタ情報の並びにその語を出す。`merged` と `none` は何も出さない。色に意味を持たせず、語で示す。
- タスクの画面 (`TaskView`) のヘッダーのメタ情報に、project、ブランチ、取り込みの状態を足す。
- タスクの画面に、スレッドと差分を切り替えるタブを足す。差分は `IssueDetail.tsx` の差分ビューを移す。中身は、worktree があれば未コミットを含む既定ブランチとの差、なければブランチとの差、取り込み済みなら `base..merged_sha` の差である。
- 判断待ちのタブは変えない。取り込みの失敗は判断待ちには積まず、メインエージェントに届く (5.5)。

### 6.4 消す画面

`Board.tsx` と `IssueDetail.tsx` を消す (差分ビューだけタスクの画面に移す)。`App.tsx` のルート `board` と `issue`、`ProjectEditor` のモーダル、ディープリンク `harness://issue/<id>` を消す。
統計の project 別の内訳は残す (`requests.project_id` はタスクでも入っている)。統計のうち issue の状態遷移を使う部分 (カレンダーの issue の区間、issue の件数の集計) は消す。
i18n の `en.ts` と `ja.ts` から issue とボードの節を消し、設定の project の節とタスクのメタ情報の語を足す。

## 7. 記憶

project の記憶 (`memories.project_id`、`Scope::Project`) は残す。今の規則も基本はそのまま使う。

- 記憶を持つ Bot は `projects.bot_id` で、`project_create` を呼んだ Bot が入る。`project_update` では変えず、変えたいときはユーザーが設定で変える。Bot が消えたら NULL になり、次にその project でタスクを作った Bot が引き継ぐ。
- メインエージェントのプレフィックスに入る led project の記憶は、M10 の予算 (`memory_budget_project` 500 token、`memory_project_full` 2 件) のままにする。並べる順番の「issue の動き」を「その project のタスクの `updated_at`」に置き換える。
- サブエージェントのプレフィックスには、今は project の記憶が入っていない (worker には入っていた)。project を持つタスクには、worker と同じ規則 (pinned の全文と索引を同じ予算に収める) で入れる。リポジトリでの作法 (検査のコマンド、`reload` の決まり) をここに書けば、指示文に毎回書かずに済む。
- サブエージェントは今 `memory_search` と `memory_get` だけを持つ。書き込みはメインエージェントが報告を読んで行う、という分担は変えない。
- トリガーの対象から `issue` を外す。タスクのイベントに `merged` を足す (`task:<id>` が取り込まれたら無効にする、と書ける)。
- 忘却 (`forget.rs`) から issue の検索と削除を外す。project の記憶は今までどおり対象である。worktree のファイルとブランチの中身は、リポジトリの中身と同じく忘却の対象外である。

## 8. GitHub 連携と PR

今回は消す (判断事項 D15)。`github.rs` (Issues の取り込み、コメントの鏡写し、push と PR 作成) と `issues::approve` の `gh pr merge` は、実際の GitHub で一度も動かしていない。issue がなくなると、同期する相手もなくなる。
`web/scrapers/github.rs` は web_fetch 用の別物なので残す。

後で要るようになったら、次の形で作り直す。

- project に `remote` (push 先) と取り込み方 `integrate` (`local` か `pr`) を足す。
- `pr` の project では、取り込みの手順 5 を「ブランチを push して `gh pr create`」に置き換え、PR の URL をタスクに持たせる。マージは GitHub の側で行い、ハーネスは既定ブランチの fetch で取り込みを検出する。
- GitHub Issues からの取り込みは、メインエージェントが `gh issue list` を読んでタスクを作るルーチンで足りる。専用の同期は作らない。

## 9. 移行

実データが 0 件なので、データの移行はない。起動時の `migrate` で次を行う。

1. `projects` を新しい列で作り直す (0 件なので DROP して CREATE でよい。念のため、行があれば `name`、`path`、`default_branch`、`bot_id`、`created_at` だけを写す)。
2. `threads` を `issue_id` なしで作り直し、行を写す。
3. `issues`、`issue_deps`、`issue_comments`、`issue_transitions` を DROP する。
4. `tasks` に `isolation`、`worktree`、`branch`、`base_sha`、`merge_state`、`merged_sha` を足す (`ADDED_COLUMNS`)。
5. 統計の `issue_id` の列と索引を消す。
6. `memory_triggers` の `issue` の行を片付ける。
7. 設定の要らなくなったキーを消す。
8. `<アプリのデータ>/worktrees/` が残っていれば消す。

`schema/20_issues.sql` は `20_projects.sql` に名前を変え、`projects` だけを残す。

コードは次のとおりにする。

| ファイル | 扱い |
|---|---|
| `crates/core/src/issues.rs`、`worker.rs`、`scheduler.rs`、`github.rs` | 消す。`worker.rs` の git の小さな関数 (`git`、`git_raw`、`cmd`) と worktree の作成と削除は、新しい `worktree.rs` に移す |
| `crates/core/src/projects.rs` | 列を減らし、検証を 4.1 に置き換える。`spent_usd` と予算まわりを消す |
| `crates/core/src/worktree.rs` (新規) | worktree の作成、持ち込み、rebase、取り込み、片付け、上限、リポジトリごとのロック |
| `crates/core/src/tasks.rs` | `prepare` の cwd、ターンの終わりの取り込み、衝突時の再ターン、片付けの呼び出し、`after` (後) |
| `crates/core/src/tools/tasks.rs`、`tools/projects.rs` (新規)、`tools/reports.rs` | `project`、`worktree`、`task_move`、`task_merge`、`project_*`、`task_report` の `hold_merge` |
| `crates/core/src/tools/shell.rs` | 本体のパスを含むコマンドの拒否 |
| `crates/core/src/prefix.rs`、`memory.rs` | メインとサブのプロンプトの文面、project の記憶の入れ方、トリガーの対象 |
| `crates/core/src/notify.rs`、`i18n.rs` | issue の通知 (完了、失敗、マージ、入力待ち、予算) を消す。バッジの件数はキューだけにする。project 登録と空き容量の通知を足す |
| `crates/core/src/stats.rs`、`calendar.rs`、`forget.rs`、`bots.rs`、`agent.rs` (`Attribution.issue_id`)、`lib.rs`、`db.rs` | issue への参照を消す |
| `src-tauri/src/commands/issues.rs` | 消し、project と差分のコマンドを `commands/tasks.rs` か新しい `commands/projects.rs` に置く |
| `src-tauri/src/shell.rs`、`lib.rs` | ディープリンクの `issue` を消す |
| `src/views/Board.tsx`、`IssueDetail.tsx` | 消す (差分ビューは `TaskView.tsx` へ) |
| `src/App.tsx`、`api.ts`、`views/Settings.tsx`、`views/TaskView.tsx`、`views/Stats.tsx`、`views/Calendar.tsx`、`i18n/*` | 6 章のとおり |
| `docs/roadmap.md`、`docs/handoff.md` | M3 を「廃止、M16 に置き換え」と書き、M16 としてこの設計を載せる。handoff の概要、構成、既知の課題、起動と反映を直す |

消える Rust は約 2500 行、TypeScript は約 500 行である。足すのは `worktree.rs` と tools で 600 行ほどと見込む。

## 10. 実装の分割

今は worktree がないので、同じファイルを触る作業は並べられない。ファイルが重ならない組だけを並行にする。
段階 2 が入ったあとは、ハーネス自身の作業が worktree で動くので、以降は自由に並べられる。

| 段階 | 作業 | 主なファイル | 依存 | 並行 |
|---|---|---|---|---|
| 1a | issue、worker、scheduler、github を消す (Rust)。表の DROP と `threads` の作り直し。通知、統計、忘却、記憶のトリガーから issue を外す。project の列を減らす | 9 章の「消す」と参照元、`projects.rs`、`db.rs`、`schema/` | なし | 1b と並行できる |
| 1b | UI から issue ボード、issue 詳細、左の project を消す。設定に project の節を作る (一覧、編集、手動の追加) | `src/` | コマンドの名前と型を 1a と先に決める | 1a と並行できる |
| 2 | `worktree.rs` とタスクへの組み込み (作成、持ち込み、cwd、rebase、取り込み、衝突時の再ターン、片付け、上限、起動時の掃除)。`task_report` の `hold_merge`。`bash` の本体パスの拒否 | `worktree.rs`、`tasks.rs`、`tools/reports.rs`、`tools/shell.rs`、`prefix.rs` (サブ) | 1a | 3 とは `tools/tasks.rs` と `prefix.rs` が重なるので、3 を先に小さく入れるか、同じタスクにまとめる |
| 3 | Bot のツール (`project_list`、`project_create`、`project_update`、`task_create` の `project` と `worktree`、`task_move`、`task_merge`、`task_get` の拡張) と検証、メインのプロンプト | `tools/projects.rs`、`tools/tasks.rs`、`projects.rs`、`prefix.rs` (メイン) | 1a | 上のとおり |
| 4a | UI: タスクの行とヘッダーのメタ情報、差分のタブ | `TaskView.tsx`、`api.ts`、`commands/tasks.rs` | 2 | 4b、4c と並行できる (以降は worktree が使える) |
| 4b | 記憶: サブのプレフィックスに project の記憶、並べ順、トリガーの `merged` | `memory.rs`、`prefix.rs` | 2、3 | 並行できる |
| 4c | 文書: roadmap の M16、handoff の更新、my-harness の project の記憶 (検査と reload の決まり) を書く | `docs/` | 2、3 | 並行できる |
| 5 | 実環境の確認: my-harness を最初の project として登録し、二つのタスクを同時に動かして、取り込み、衝突、片付け、空き容量を確かめる | なし | 2、3 | |
| 後 | `after` (依存)、`check_cmd`、PR での取り込み、二つ目の dev (データディレクトリの差し替え)、`target` の古い成果物の掃除 | | | |

段階 1a と 1b は、今の進め方 (同じ作業ツリーで、自分のファイルだけを commit する) で並行できる。
段階 2 と 3 は合わせて 1 タスクにするのが安全である。分けるなら、3 のうちスキーマと `projects.rs` の検証だけを先に入れ、ツールは 2 のあとにする。

テストは、`worker.rs` と `projects.rs` にある一時リポジトリのテスト用の関数 (`temp_repo`) を `worktree.rs` に移して使う。
最低限、次を自動テストにする。二つのタスクが別のファイルを変えて両方取り込まれる。同じ行を変えて、後のタスクに衝突の system input が届く。本体に重なる未コミットの変更があると `blocked` になる。`hold_merge` で取り込まれない。片付けの条件。検証 4.1 の各項目。

## 11. 判断事項

各項目に選択肢とおすすめを書いた。おすすめどおりでよければ「全部おすすめで」と答えてもらえば足りる。

| id | 問い | 選択肢 | おすすめ |
|---|---|---|---|
| D1 | issue と報告の統合の形 | A: issue をなくし、タスクとキューに吸収する / B: issue を残し、報告を issue に寄せる / C: issue を Bot 専用の裏方として残す | A |
| D2 | 「まだ始めない作業」と依存 | a: 今回は作らず、後で `after` を足す / b: 今回 `after` まで作る / c: バックログの表を残す | a |
| D3 | Bot による project の登録に承認が要るか | a: 承認なし。検証を通し、通知で知らせる / b: 初回だけユーザーの承認を取る / c: 設定で許可したディレクトリの下だけ自動 | a |
| D4 | git でないディレクトリを project にできるか | a: git だけ / b: 何でも登録できる (worktree なし) | a |
| D5 | 既定ブランチへの取り込みのタイミング | 1: ターンの終わりに自動、サブエージェントが保留できる / 2: 判断事項がないときだけ自動 / 3: メインエージェントが `task_merge` / 4: ユーザーが承認 | 1 |
| D6 | 取り込み方 | rebase と fast-forward / `merge --no-ff` / cherry-pick | rebase と fast-forward |
| D7 | 衝突を誰が解くか | a: そのタスク自身 (2 回まで、だめならメインエージェントへ) / b: メインエージェント / c: ユーザー | a |
| D8 | 取り込みの前の検査とレビュー | a: ハーネスは何もしない (サブエージェントが worktree で通す) / b: project の検査コマンドを毎回走らせる / c: 別エージェントのレビューを挟む | a |
| D9 | `target` の扱い | A: worktree ごとに APFS クローン / B: `CARGO_TARGET_DIR` の共有 / C: sccache / D: 空から | A |
| D10 | worktree の置き場 | a: `~/Library/Caches/com.naot.myharness/wt` / b: アプリのデータの下 (空白を含む) / c: リポジトリの隣 | a |
| D11 | 上限 | worktree 6 個と空き 10 GB / 別の数値 / 上限なし | 6 個と 10 GB |
| D12 | worktree を消すタイミング | a: 取り込み済みで判断待ちがなくなったらすぐ / b: 終わってから一定時間 / c: 手動 | a |
| D13 | 読むだけのタスク | a: `worktree: false` で本体を読める / b: 常に worktree を作る | a |
| D14 | project の一覧の置き場 | a: 設定の中の節 / b: 左の下に 1 項目 / c: 右のトレイの三つ目のタブ | a |
| D15 | GitHub 連携と PR | a: 今回消し、後で取り込み方の一つとして作り直す / b: コードを残して眠らせる / c: 今回タスクに載せ替える | a |
| D16 | project の予算と同時実行数 | a: 消す / b: 予算だけ残す / c: 両方残す | a |
| D17 | my-harness の `reload` | a: サブエージェントは呼ばず、取り込み後にメインエージェントが行う (rust は実行中のタスクがないとき) / b: 今までどおり各タスクが呼ぶ | a |
| D18 | `target` の古い成果物 (約 48 GB) の掃除 | a: 別タスクで原因 (ハッシュが増え続ける理由) を調べて掃除する / b: `cargo clean` だけ行う / c: 何もしない | a |

## 12. 未確認の点とリスク

- `target` のクローンは、`cargo build -p harness-core --lib` だけで確かめた。`cargo test --workspace`、`cargo clippy`、Tauri のビルド (ビルドスクリプトが `OUT_DIR` の絶対パスを埋め込む) で依存の作り直しが起きないかは、段階 2 で確かめる。起きても正しさは保たれ、遅くなるだけである。
- `cp -cRp` で 15 万ファイルを複製するのに 19 秒かかった。古い成果物を掃除すれば短くなる。
- rebase のあとの組み合わせは検査されない (5.4)。
- ユーザーが本体のチェックアウトで未コミットの編集をしていると、重なるファイルの取り込みが `blocked` になる。頻発するなら、ユーザー自身も worktree で作業するか、取り込み先を別のチェックアウトにする案を考える。
- `bash` の本体パスの拒否は文字列の一致で、すり抜けも誤検出もありうる。
- 段階 1a は消す範囲が広い (約 30 ファイルに参照がある)。データが 0 件なので実害は出にくいが、統計とカレンダーの表示は目で確かめる。
- worktree が動き出すまでの段階 1 と 2 は、今と同じ干渉の中で作業することになる。
