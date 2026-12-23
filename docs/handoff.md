# 引き継ぎ

IOTI の開発を引き継ぐエージェント向けの文書である。
設計の決定事項とマイルストーンの進み具合は `docs/roadmap.md` にあり、この文書はそれを読む前提で、作業の進め方と現状だけを書く。

## プロダクトの概要

macOS 向けの Tauri v2 デスクトップアプリで、LLM の Bot を常駐させる。

表示名は IOTI で、公開リポジトリは github.com/gitdmnt/ioti である。bundle identifier は `net.udama.ioti`、実行ファイルは `ioti` である。アプリデータは `~/Library/Application Support/net.udama.ioti/` に、タスクの worktree は `~/Library/Caches/net.udama.ioti/wt/` に置く。crate と package の名前 (`my-harness`、`harness-core`、`core_lib`)、DB のファイル名、設定のキー、環境変数 `HARNESS_*`、ローカルのリポジトリのディレクトリ名は、名前を変える前のまま残している。変えると既存のデータやビルドが壊れる。

以前の identifier は `com.naot.myharness` である。新しいデータディレクトリに `harness.db` も `relocated.json` もなく、古いほうに `harness.db` があれば、起動時に一度だけ古いデータを新しいほうへコピーする (`crates/core/src/relocate.rs`、呼び出しは `src-tauri/src/lib.rs` の `data_home`)。
- 古いディレクトリには書き込まず、消しもしない。DB は SQLite の backup API で WAL ごと写し、ほかのファイルはコピーする。`harness.db*` という名前の手動バックアップは写さない。
- 写した DB の中で、古いデータディレクトリの下を指す絶対パスを新しいパスに書き換える。`tasks.worktree` は書き換えない。既存のタスクの worktree は古い `~/Library/Caches/com.naot.myharness/wt/` に残り、新しいタスクだけが新しい置き場を使う。
- Keychain の項目は新しい service にコピーし、古い項目は残す。WebKit のデータ (表示の状態などの localStorage) もコピーする。
- 送信欄の下書きは localStorage に置かず、DB の `bots.draft` と `tasks.draft` に置く (`src-tauri/src/drafts.rs`、`src/drafts.ts`)。バンドルしないビルドの WebKit のデータは実行ファイル名ごと (`~/Library/WebKit/ioti`) なので、タスクが試験のために起動したアプリとも共有される。ほかのプロセスが書くと、こちらの書き込みが `database is locked` (517) で失敗し続け、古い値に戻る (task #718)。
- `net.udama.ioti` 以外の identifier で起動したアプリ (試験用) は、その identifier から決まる WebKit のデータストア (`~/Library/WebKit/ioti/WebsiteDataStore/<UUID>`) を使い、ユーザーのアプリの localStorage を開かない (`src-tauri/src/lib.rs` の `own_webview_store`、task #722)。ユーザーのアプリは既定のストアのままなので、表示の設定やタスク一覧の状態はそのまま残る。
- 途中で失敗したら新しいディレクトリは作らず、古いデータディレクトリを読み書きできる状態で使って起動し、通知とログで知らせる。次の起動でもう一度試す。
- コピーの内容は新しいディレクトリの `relocated.json` に残る。
- 実データで試すには `HARNESS_RELOCATE_FROM=<古いデータディレクトリ> cargo test -p harness-core -- --ignored --nocapture real_data` を使う。コピー元は読むだけで、コピー先は一時ディレクトリである。コードの中の「harness」は、ハーネスという仕組みを指す語として使い続ける。

- **Bot**：名前、アバター、役割、モデルを持ち、永続スレッドを一本持つ。メインエージェントは人間との窓口とタスク管理だけを行い、実作業はサブエージェントのタスクに任せる (M9)。
- **SOUL.md と USER.md**：Bot ごとの人格 (SOUL.md) と全 Bot 共通のユーザー像 (USER.md) をファイルで持ち、プロンプトに記憶と同じ単位で凍結して入れる (M13)。
- **記憶**：記憶は永続し、可視性 (pinned は全文、indexed は索引の1行、search は検索だけ) を記憶ごとに持つ。プロンプトに入れる量は token の予算で抑え、無効化はトリガーと期限で降格させる (M10)。システムプロンプトの先頭部分は圧縮の区切り (epoch) ごとに固定し、キャッシュを効かせる。
- **プロジェクト**：git リポジトリを名前を付けて登録する。issue、worker、scheduler は廃止した (`docs/design-projects.md`、M16)。タスクごとの worktree と取り込みは実装中である。既定のブランチに上流 (`origin/main` など) があれば、worktree を作る前と取り込みの rebase の前にそれを fetch し (30 秒で打ち切り)、ローカルのブランチが遅れているだけなら早送りする (`worktree.rs` の `fetch`、`advance`)。ローカルが進んでいるか分岐しているとき、fetch に失敗したときは、ローカルのブランチのまま続ける。push はしない。
- **タスクの指示と範囲**：`task_create` の指示は、目的 (`goal`)、変えてよい範囲と不変条件 (`scope`)、受け入れ要件 (`acceptance`)、自由度 (`solution_space`) の四つの欄に分かれ、どれかが空ならタスクを立てない。サブエージェントは四つを見出し付きで受け取る (`tasks.rs` の `TaskInput::instruction`)。`scope.paths` と `scope.may_delete` は glob の列で `tasks.scope` に保存し、取り込みの前にブランチの差分と照らし合わせる (`scope.rs`、`worktree.rs` の `run`)。範囲の外のファイルの追加と変更、`may_delete` にない削除があったときのふるまいは、設定 `scope_check` (真偽値、既定は切。設定画面の「予算とタスク」のタスクの欄で切り替える。`scope::CHECK_KEY`) で決まる。切のときは止めずに取り込み、ボットへ渡す取り込みの行 (`Merged into ...`) の後ろに範囲の外のファイルの一覧を1行で添える (`worktree::Integration` の `unchecked`、`tasks.rs` の `describe`)。サブエージェントへの指示の範囲の段落も、止めずに取り込んでボットに知らせる旨の文になる。入のときは取り込まずに `merge_state` を `held` にして、そのターンの報告を報告カードにする (`reports::hold_for_scope`、判断の id は `out_of_scope`)。「取り込む」と答えると範囲にそのファイルを足し、答えで再開したタスクのターンの終わりに取り込む。それ以外の答えでは止めたまま、範囲の外の変更を取り消すようタスクに伝える。`tasks.scope` が NULL の古いタスクは照らし合わせない。
- **忘却**：別のエージェントが、指定された内容をスレッド、記憶、タスク、プロジェクトのフックから物理削除する。プレビューを人間が承認してから実行する。
- **model router**：omp のカタログ (5,871 model) とサブスクの OAuth を使う。送受信は手書きで、Bedrock だけ `genai` を使う。
- **統計と通知**：統計は数値と ID だけを保存する。通知先は OS の通知、Dock バッジ、Discord の三つだけ。

## リポジトリの構成

| 場所 | 中身 |
|---|---|
| `../ioti-core/router` (別リポジトリ ioti-core。このリポジトリの隣に置き、`Cargo.toml` の `workspace.dependencies` から path 依存で読む) | カタログ (`catalog.json`、ioti-core の `scripts/dump-catalog.ts` で生成)、認証 (`auth/`、Keychain)、wire 層 (`wire/`)、quota 取得、テスト用の `scripted.rs` |
| `../ioti-core/core` (package `harness-core`、lib `core_lib`) | Tauri に依存しない本体。`bots.rs`、`tasks.rs`、`reports.rs` (報告と報告カード)、`agent.rs` (エージェントループ)、`prefix.rs`、`memory.rs`、`recall.rs` (発言ごとの記憶の想起)、`compaction.rs`、`tools/`、`web/` (omp から移植した `web_search` / `web_fetch`。検索チェーンは設定 `web_search_chain`、既定は omp と同じ)、`projects.rs`、`worktree.rs`、`forget.rs`、`stats.rs`、`notify.rs`、`discord/` (ボットごとの Discord ボットとの双方向のやり取り、`docs/discord.md`) |
| `../ioti-core/core/schema` | 所有者ごとの SQL (`00_core`、`10_bots`、`20_projects`、`30_stats`、`40_forget`)。SQLite、WAL、FTS5 (trigram トークナイザ。日本語の語も部分一致で当たる。3文字に満たない語は `memory::FullText` が本文と照らす。`docs/roadmap.md` の「全文検索」)、`secure_delete=ON` |
| `src-tauri` (package `my-harness`) | トレイ、通知、Dock バッジ、ディープリンク (`harness://bot|task/<id>`、`harness://stats`)、`commands/` の Tauri コマンド |
| `src` | React。`App.tsx` (ルーティングと右側のタスク一覧)、`api.ts` (型とコマンド)、`components.tsx`、`views/`、`i18n/` (UI の文言、日本語と英語) |
| `src/App.css` | 見た目のすべて。先頭の 3 つのかたまり (物差し、色と影、役割) がデザイントークンで、部品はトークンだけを読む。色や角や余白を直すときは、部品ではなくトークンの値を変える。決まりと理由は `docs/design-theme.md` (5 節、9 節、10 節)。表示の設定 (色あい、差し色、壁紙、フォント、ぼかし) は `appearance.ts` と `util.ts` の `applyTheme` が `<html>` に書く |
| `docs/design-skills.md` | スキルの設計、決定 (K1 から K11、N1 から N8)、実装の記録 (11.1) |
| `docs/design-connectors.md` | 接続先 (MCP を共通の境界にした外部サービスとの連携) の設計。未実装 |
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

チェックとビルドは、いつも `--workspace` で行い、`-p` を混ぜない (タスクへの指示の雛形にも `-p` を書かない)。選ぶ package によって、共有する依存 (`rustix`、`libc` など) の features の組み合わせが変わる。すると依存のハッシュが別になり、同じ crate が何通りも作られて `target` が膨らむ (2026-11 の調査で、harness-core だけで 41 個のハッシュができていた)。`cargo test --workspace` と `cargo clippy --workspace --all-targets` を使えば、組み合わせは一通りに保たれる。
`[profile.dev]` の `split-debuginfo = "packed"` も外さない。macOS の既定 (`unpacked`) では、incremental ビルドのたびに古い `.o` がハッシュのディレクトリに溜まり続け、`target` が 60GB を超えた。
`target` の容量が `target_size_warn_gb` (既定 20) を超えると、数時間に一度の確認で通知 (`disk_low`) が届く。届いたら、他のビルドが止まっているときに `cargo clean` する。
直近の結果は、core 197 件 (1 件 ignore)、router 86 件、src-tauri 2 件がすべて通っている。

### ビルドの調停と sccache

タスクの `bash` が起動するプロセスには、ハーネスが次の環境変数を入れる (`src-tauri/src/build_env.rs`)。
複数のタスクが同時に cargo を動かしても、マシン全体で動く rustc の数を一定に保つためである。

- `CARGO_MAKEFLAGS=--jobserver-auth=fifo:~/Library/Caches/net.udama.ioti/build/jobserver`。ハーネスが GNU make 互換の jobserver (トークンの入った fifo) を一つ持ち、すべての cargo、rustc、sccache がそこからトークンを取る。トークンの数は設定 `build_jobs` で、未設定ならコア数から 2 を引いた数になる。cargo は 1 本ごとに自前のトークンを 1 個持つので、n 本が同時に動くと rustc は最大でトークン数 + n 本になる。`MAKEFLAGS` には入れない (macOS の make 3.81 は `fifo:` を解釈できない)。
- `RUSTC_WRAPPER=sccache` と `SCCACHE_DIR`、`SCCACHE_SERVER_UDS`、`SCCACHE_CACHE_SIZE=4G`、`SCCACHE_ALLOW_INCREMENTAL=1`。キャッシュとサーバーのソケットは `~/Library/Caches/net.udama.ioti/build/` に置く。sccache が見つからなければ (PATH、`/opt/homebrew/bin`、`/usr/local/bin`、`~/.cargo/bin` を探す) この組は入れず、jobserver だけが働く。入れるには `brew install sccache` のあとアプリを再起動する。

タイムアウトや取り消しで kill されたコマンドは、持っていたトークンを返さない。`bash` が 1 本も動いていない瞬間には誰もトークンを使っていないので、最後の 1 本が終わるたびに fifo を空にして入れ直す。`build_jobs` の変更も同じ瞬間に反映される。

設定 `command_limits` に並べたコマンド (名前と上限の組の一覧。既定は cargo の上限 1、設定画面の「予算とタスク」の「同時実行数を制限するコマンド」で編集する) は、マシン全体で名前ごとに上限の本数までしか同時に動かない。ただし node、npm、npx、bun、bunx の 5 つは 1 つの枠を共有し、合わせて上限の本数までしか動かない。旧設定 `serial_commands` (名前の一覧) は起動時のマイグレーションで各名前の上限 1 として移され、消える。ボットとタスクの `bash` では `PATH` の先頭に `~/Library/Caches/net.udama.ioti/build/bin` が入る。アプリは起動時と設定の保存時に、そこへ名前ごとにアプリ自身の実行ファイルへのハードリンク (シム。リンクを作れなければコピー) を置き、一覧から外れた名前のシムを消す。シムは `~/Library/Caches/net.udama.ioti/build/<名前>-lock.1` から `.<上限>` までの枠のファイルを順に開き、待たずにロックを試す。空いた枠があればそれを持ったまま、`PATH` 上でシム自身を除いた次の同名のコマンドを、枠のファイルを渡さずに子として実行し、その終了コードで終わる。どの枠も埋まっていれば 1 秒おきに試し直す。枠は名前ごとに別なので、cargo は cargo 同士だけで待ち、別の名前のコマンドとは同時に動く。node、npm、npx、bun、bunx だけは、どの名前で呼ばれても枠のファイル `node-lock.<番号>` を使い、互いに待つ。5 つの上限の値がそろっていないときは、一覧にあるものの中で最も小さい値を共有の上限にする (node が 4、npm が 2 なら合わせて 2 本)。一部だけが一覧にあるときは、一覧にある名前だけが枠を共有し、一覧にない名前はシムがないので待たず、本数にも数えない。枠を共有するので、`npm run x | node y` のように 5 つのうち 2 つを 1 行で同時に動かすと、後の方は先の方が終わるまで始まらない。先の方が出力を読まれるのを待つ (パイプが一杯になる) か、サーバーのように終わらないと、`bash` の制限時間まで進まない。先の出力をファイルに書いてから次を動かす。引数 (cargo のサブコマンドなど) は区別しない。待ったときだけ「<名前> のロックを N 秒待った」と stderr に 1 行出る。枠を取った実行ごとに、時刻、名前、待った時間 (待たなければ 0) をデータフォルダの `command-waits.jsonl` に JSON で 1 行追記し (書く先は環境変数 `IOTI_COMMAND_WAITS_FILE`、シムは `harness.db` を開かない)、アプリが起動時と 30 秒おきにそれを `command_waits` に移して、統計画面の「負荷」タブに出す。待っている間に kill された実行は残らない。待ち時間は `bash` の制限時間に含まれ、時間切れや取り消しでプロセスグループが kill されるとシムも死んで枠はすぐ空く。枠を取ったシムは `IOTI_COMMAND_SLOT_HELD=1` を立てるので、その中から呼ばれるシム (build.rs やテストの中の cargo、npm の中の node など) は名前にかかわらず枠を取らずに素通りする。開発用サーバー (`dev_server_start`) とユーザーが手で起動する `tauri dev` にはこの `PATH` を渡さないので対象外である。

sccache で共有されるのは依存 crate である。worktree の `target` は本体の複製なので dev ビルドの成果物は最初からあるが、clippy 用の成果物 (check) は本体で作られないため、タスクごとに依存 500 個余りを作り直していた。これがキャッシュから出る。workspace の crate は incremental のまま、キャッシュしない。
`SCCACHE_BASEDIRS` は使わない。依存のソースは `~/.cargo` にあってどの worktree からも同じパスなので、指定しなくても新しい worktree で 87% がヒットする (外れるのは `OUT_DIR` を読む crate とその下流)。basedirs はサーバーの起動時に固定されるため、増減する worktree を追うにはサーバーの再起動が要る。
`SCCACHE_CLIENT_SIDE` も使わない。クライアント側で実行すると crate ごとに dep-info の計算をやり直し、全ヒットでも sccache なしより CPU を使った。

本体のチェックアウトで人が動かす cargo と `tauri dev` には、どちらも入れていない。dev ビルドの依存は本体の `target` に残っていて作り直しが起きず、workspace の crate は incremental でキャッシュの対象外なので、得るものがない。

2026-11 の計測 (10 コア、新しい worktree 3 本で同時に `cargo clippy --workspace --all-targets`、他のタスクも動いている状態):

| | 3 本が終わるまで | rustc の同時数 (最大 / 平均) | CPU 時間 (1 本あたり user + sys) |
|---|---|---|---|
| 以前 | 190〜275 秒 | 30〜36 / 20 | 375〜417 秒 |
| jobserver (8 トークン) のみ | 262 秒 | 11 / 8.5 | 379 秒 |
| jobserver と sccache | 135 秒 (初めてのパス、ヒット 87%) | 15 / 8 | 60〜76 秒 と サーバー側 |

### 秘密情報の保存先

release ビルドでは Keychain の項目を一つ (service `net.udama.ioti`、account `credentials`) 使う。
debug ビルドでは Keychain の許可ダイアログを避けるため、0600 の JSON ファイルに保存する。
環境変数 `HARNESS_KEYCHAIN=1` または `0` で切り替えられる。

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

### UI の文言 (i18n)

UI は日本語と英語に対応している。仕組みは `src/i18n/` にあり、外部のライブラリは使っていない。

- `en.ts` がキーの正本である。`ja.ts` は `Messages` (`typeof en`) の型を付けて書くので、キーの欠けや余り、引数の食い違いは `tsc` (`bun run build`) が見つける。
- 文言を足すときは、`en.ts` と `ja.ts` の同じ場所に同じキーを足す。画面ごとに節 (`bot`、`task`、`stats` など) を分けている。どの画面でも使う語は `common` に置く。
- 引数のある文言は関数にする (例: `tries: (n: number, max: number) => ...`)。語順は言語ごとに関数の中で決め、呼び出し側で文字列をつながない。
- 部品から `import { t } from "../i18n"` して `t.bot.deleteBot` のように読む。`t` は言語を切り替えると差し替わる ES module のライブバインディングで、`App` が `useLang()` で全体を描き直す。モジュールの直下の定数で `t.*` を読むと切り替えに追従しないので、関数の中で読む。ローカル変数に `t` という名前を付けない。
- メタデータの行の区切りは `t.common.sep` を使う (英語は ` · `、日本語は全角の空白)。
- 日付と数値は `src/util.ts` の `fmtTime`、`fmtDate`、`fmtNum`、`fmtUsd`、`fmtPct`、`fmtMs`、`fmtCountdown` を使う。中で `Intl` と `locale` を使うので言語に追従する。`toLocaleString()` を引数なしで呼ばない。
- 言語の設定は `ui_language` (`ja`、`en`、`system`) で、未設定なら OS の言語に従う。localStorage にも写しを置き、最初の描画から正しい言語で出す。
- 翻訳しないもの: ツールの名前 (`bash`、`read` など)、effort の段階の名前、ロールの名前、モデルと provider の ID、Rust から届くエラーの本文、モデルに渡すプロンプトとツールの説明。
- Rust から出る文言 (OS の通知、アプリ内のトースト、Discord の通知、トレイのメニュー) は `crates/core/src/i18n.rs` の辞書にある。`Msg` に variant を足し、`Msg::text` に日本語と英語の腕を書く。言語ごとの `match` にワイルドカードを書かないので、片方が欠けるとコンパイルが通らない。呼び出し側は `i18n::lang(core)` で言語を得て `Msg::Foo { .. }.text(lang)` で文字列にする。言語は通知を作るたびに `ui_language` から読むので、設定の変更は再起動なしで効く (`system` のときは macOS の `AppleLanguages` の先頭に従う)。トレイのメニューは `ui_language` の保存時とウィンドウのフォーカス時に作り直す (`shell::refresh_tray`)。テストの `all()` に新しい variant を足すと、日本語に中黒とダッシュがないかを確かめる。エラー、OAuth の案内、system-input の文面は英語のままにする。
- 日本語の訳では中黒とダッシュを使わない。短く自然な UI の日本語にし、訳語は既存の `ja.ts` に合わせる (ボット、タスク、レポート、記憶、ロール、推論の強さ、issue など)。

## 現状

M0 から M7 と M9 は実装済みである。
M10 (記憶 v2) は P1 (可視性、トリガー、予算)、P2 (統合、`consolidate.rs`)、P3 (`invalidate_note` の判定、`invalidate.rs`、記憶ビューの拡充) を実装した。
加えて、ユーザーの発言ごとにアプリが記憶を検索し、当たった記憶の題 (`#id`、日付、題) を `<harness-note kind="recall">` の注記として発言の後ろに添える (`recall.rs`、呼び出しは `bots.rs` の `run_turn`)。注記はスレッドに保存し、作り直さない (作り直すとその後ろのキャッシュが崩れる)。pinned、凍結プレフィックスの記憶の区分に出ている記憶、今の会話で添えた記憶は添えない。関連度 (`memory::search_scored` の bm25) が `recall::MIN_SCORE` 未満の記憶も添えず、内容語 (`memory::content_words`) が `recall::MIN_CONTENT_CHARS` 文字に満たない発言 (「作業して」「OK」など) は検索しない。system input には付けない。詳しくは `docs/roadmap.md` の M10「想起」にある。
M11 (モデルのロール、`roles.rs`) は実装済みで、タスクは `role` でモデルと reasoning effort を選ぶ。
ロールは Bot ごとに持ち (`bots.model_roles`、Bot の編集画面で設定する)、`default` ロールのモデルは Bot のモデルそのものである。Bot 自身のターンは `default`、裏で走る記憶の呼び出しは `smol` のモデルと effort を使う。
判定は `judge` ロールで行い、入口は `crates/core/src/judge.rs` の `ask` 1つである (状態と型つきの問いを渡し、型つきの答えを受け取る)。`judge` には判定専用モデル (TypeSafe の Jev、`Llm::judge`) もチャットモデル (問いを指示文にして JSON で答えさせる、確率なし) も入れられ、ターン終わりの行動点検 (`bots.rs` の `action_check`) もこの入口を通る。
effort の段階は omp に合わせて `minimal` から `max` までの6つで、モデルが対応しない段階は router が下へ丸める (`crates/router/src/thinking.rs`、段階の情報はカタログの `compat.thinking`)。effort が未設定なら何も送らない。これとは別の値として `off` があり、provider ごとに thinking を切る指示を送る (omp の `off` と同じ本文)。推論を切れないモデル (`compat.thinking.requires_effort`) では `off` を既定の段階で送り、UI の選択肢にも出さない。effort が未設定のときも、これらのモデルには既定の段階を送る (omp と同じ。Synthetic の行は omp に合わせて除く)。
統計の calendar タブ (`calendar.rs`) は、tasks と requests から稼働区間をその場で組み立てる。メインスレッドは、間隔が 5 分未満のリクエストを一つのセッションにまとめる。
その上に常に出すヒートマップ (`heatmap.rs`、`stats_heatmap`) は、UI が送るマスの境目ごとに、同時に動いていた本数 (リクエストとツール呼び出しの `ts - duration_ms` から `ts` の区間をマスで切って足し、記録のある時間で割る)、トークン、費用、リクエスト数を返す。トークンと費用と回数は `ts` のマスに数える。最初の記録より前と今より後のマスは `reported` を偽にし、0 とは別の見た目にする。並べ方と段階は `src/heatmap.ts` にある。
M12 (報告と報告カード、回答フォーム、`reports.rs`、`forms.rs`) は実装済みである。ユーザーに答えてもらうこと、対応してもらうことは、既定では報告 (ユーザー向けの説明と判断事項の組) として出し、ユーザーの判断待ちに入れる。例外は Bot の `ask_user` で、問いだけの即席のフォームをすぐに開く。今すぐ答えが要るときだけに使う。タスクは `ask_user` を持たない。判断事項は回答フォーム (表 `user_forms`) になり、説明は報告カードとして Bot の会話に出る。フォームは右のサイドバー (`TaskTray`) の「回答フォーム」パネルにあり、カードの「回答フォームを開く」でそこへ切り替わる。タスクのターンが終わると、報告ステップ (`tasks.rs` の `report_step`) が `task_report` で構造化した報告を書かせる。判断事項のない報告はメインエージェントに system input として届く。判断事項のある報告と、作業中のタスクの `report` と、Bot の `report` は、件 (`task_reports`) とフォームとカードを同時に作る。カードは Bot のスレッドにハーネスノート (`thread::append_note`、本文が `<harness-note` で始まる user ロールの項目、origin `note`) として入り、Bot のターンは起こさない。タスクの報告への回答は、ハーネスがそのままタスクにメッセージとして渡し (終わったタスクは再開する)、件を解決済みにして、渡したことをノートに残す。Bot 自身の報告と `ask_user` のフォームへの回答は system input として Bot に届く。ユーザーがフォームの「質問を送る」を使うと、ユーザーのメッセージとして Bot に届き、Bot がチャットで補う。主題ごとに開いている件は一つで、タスクの次の報告は前の件を置き換え (superseded)、Bot は `report` の `id` で自分の報告か自分のタスクの報告に足す。タスクの報告に足した判断事項は `by_bot` の印を持ち、回答はタスクに届くうえ、Bot にも system input で届く。タスクの次の `task_report` も Bot が足した判断事項を残す。`queue` とタスクの `ask` はなくした。タスクのプロンプトには USER.md を入れ、説明と判断事項をユーザーの言語 (USER.md が日本語なら日本語) で書かせ、英語で書くことを禁じる。答えが要ることを文章で尋ねるのは、タスクにも Bot にも禁じている (ユーザーが始めた自由な議論だけは例外)。起動時の `reports::post_missing_cards` が、カードのない古い件をカードつきの件に作り直す。`ask_user` の未回答のフォームはそのまま残る。以前の `report_to_user` と reports タブはなくなり、古い表は起動時に `task_reports` へ移る。タスクを動かすテストのスクリプトには、最終メッセージの後に `task_report` の呼び出しと締めの返事が要る (`tasks.rs` のテストの `filed`)。判断事項のある報告を出すテストでは、Bot のスレッドにカードのノートが入るので、`bot_inputs` の数にそれも数える。報告が手元の画像を Markdown で指すときは、出した時点で出し手のスレッドの `tool-outputs` に写し、リンクを写しの `file://` の URL に書き換える。無い画像や画像でないファイルを指す報告はツールのエラーで断る (`report_images.rs`、`reports::submit` と `tasks::file_report` が呼ぶ。`task_report` の分は呼ばれた時点で済ませるので、ターンの終わりの `submit` では呼ばない)。
M13 (SOUL.md と USER.md、`persona.rs`) は実装済みである。SOUL.md は `bots/<id>/SOUL.md`、USER.md はアプリデータ直下にあり、エポックのプレフィックスを描くときに読む。ユーザー像は更新パスと統合パスが USER.md に書き (上限は `user_md_max_chars`)、記憶には出来事と作業の知識を残す。USER.md の初版は各 Bot の pinned の記憶から手で作った。元の記憶の整理は各 Bot に任せている。
さらに SOUL.md は、リクエストごとに末尾へ `<system-reminder>` として履歴に保存せず付け足す (`StreamOptions.tail_reminder`、omp の per-call context と同じ考え方)。会話が長くなるとプレフィックスの SOUL.md は遠くなり口調の規則が守られなくなるため。Anthropic ではキャッシュの目印をその一つ前のメッセージに置くので、キャッシュは壊れない。要約リクエストでは付けない。
M14 (ファイル編集ツール、`tools/hashline/`) は実装済みである。`read` は `[PATH#TAG]` と `行番号:本文` で返し、`edit` は `PUT`、`CUT`、`REM`、`MV` のパッチをタグつきで受け取る (omp 18.22.0 の hashline 方式の移植)。`grep` もヒットしたファイルごとに `[PATH#TAG]` と `*行番号:本文` で返し、見せた行を既読にするので、検索結果からそのまま `edit` できる。ヒットは 1 ファイルあたり 10 件 (1 ファイルだけを検索したときは 50 件) までである。古いタグと、見せていない行への編集は、回復の手順を添えて拒否する。状態はスレッドの id ごとにメモリに持つ。文字列置換の旧 `edit` は廃止した。書き込みの安全性として、書く直前に各ファイルを読み直して確かめた時点のバイト列と比べ (同じプロセスの中ではパスごとのロックの中で行い、`write` も同じロックを使う)、4 桁のタグが偶然合っても、そのタグを出したときの内容の 64 ビットの指紋が今と違えば古いタグとして扱い (4MB を超えるファイルもタグと指紋の組だけを持って同じように扱う)、複数のファイルの書き込みが途中で失敗したら書いたファイルを元に戻す (`REM` と `MV` も含む。戻せなかったときはファイルごとの状態をエラーに書く)。実装は `tools/hashline/commit.rs` と `store.rs` で、テストはモデルを使わない単体テストである (報告 #10 の案 3)。
M15 (サブスクの利用枠) は実装済みである。Claude と Codex の応答ヘッダーから 5 時間と週間の使用率、リセット時刻、制限の状態を毎回取り (`router::quota::from_headers`)、usage エンドポイントの定期取得 (`quota_poll_min`) と同じ `quota_snapshots` に記録する。サイドバーの下に常にバーと残り時間を出し、制限に達すると `quota_exhausted` で OS と Discord に知らせる。制限に達した 429 はすぐには再試行せず、ターンをリセットまで待たせてから送り直す (`limits.rs`、`limit_waits`)。待ちは再起動しても続き、タスクの行に「制限待ち」と再開予定の時刻を出す。別のモデルへの切り替えはしない。
Bot の返事の未読 (`unread.rs`) は、返事のターン (完了とエラー) が、その会話を画面に出していないときに終わると、`bots.unread` を 1 つ増やす。画面に出ているとは、UI が開いている Bot (`bot_open`) がそれで、かつウィンドウにフォーカスがある (シェルが `WindowEvent::Focused` で知らせる) ことで、そうなった時点で 0 に戻す。件数は左のサイドバーのアバターの右上に橙の数で出し、Dock バッジにも足す。OS の通知は種類 `bot_reply` (既定は OS だけ) で、題名は Bot の名前、本文は返事の先頭であり、押すとその会話を開く。Discord に返事が届いた会話と、ルーティンの結果 (`routine_result` が別に知らせる) では通知を出さず、未読だけ付ける。以前の Bot の状態 `done` (返事のあと 3 秒だけ出た) と通知 `long_task_done` (5 分以上のターン) は、これと同じ意味なのでなくした。
Bot の会話の入力欄は、送り方を2つに分けている (omp の steer と follow-up に倣う、`src/sendKey.ts` の `composerKey`)。Ctrl/Cmd+Shift+Enter は走っているターンを止めてすぐ送る (`bots::send_user_message`)。Ctrl/Cmd+Enter と送信ボタンは、Bot が動いている間はターンを止めず、メッセージを表 `queued_inputs` に入れ (`bots::queue_user_message`)、ターンが終わってから1件ずつ、古い順に、それぞれ自分のターンで読ませる (omp の既定の `one-at-a-time`)。割り込みのメッセージと再開するターンは、キューより先に走る。何もしていない Bot には、どちらのキーでもすぐ送る。キューは DB にあるので再起動のあとに読まれる (`bots::start`)。待っているメッセージは会話の末尾に細い枠の吹き出しで「待ち」として出し、「取り消す」で入力欄に戻せる。停止ボタンはターンを止めるうえで、待っているメッセージをすべて入力欄に戻す (omp の Esc と同じ)。Discord、回答フォーム、ルーティン、タスクの報告などの経路は今までどおり割り込みか system input のままである。タスクの会話の入力欄では、どちらのキーも今までどおり送る。
M8 (画像生成) は、カタログの画像モデル、router の `generate_image`、Bot のツール `image_generate` を実装した。アバター生成の UI と参照画像 (編集) はまだない。

スキル (M17、設計は `docs/design-skills.md`。実装の記録は 11.1) は、読み込み、自動作成、見直し、直接の編集、整理を実装済みである。コアは ioti-core の `core/src/skills.rs` と `skills/` (`rename.rs`、`stash.rs`、`read.rs`、`settings.rs`) と `tools/skills.rs` (`skill`)、アプリは `src-tauri/src/skills.rs` と `skills/` (`judge.rs` が困難さの判定)、`skills_review.rs` と `skills_review/files.rs` (見直しと、その道具の制限)、`skills_curate.rs` (しまう)、`forget/skills.rs` にある。スキルは普通のファイルで、書き込みの専用の経路はない (第 3 版)。画面は `src/views/Skills.tsx` (設定のタブ)、Tauri のコマンドは `src-tauri/src/commands/skills.rs` である。
- 置き場：共通 `<データ>/skills/`、ボット専用 `bots/<id>/skills/`、外部 (`~/.claude/skills`、`~/.agents/skills`)、リポジトリ、同梱 `skills-bundled/` (`ioti-skill-writing`)。しまったスキルは `skills-stash/` に置く。リポジトリのスキルは、見直しがタスクの worktree で直し、ハーネスがタスクのブランチへコミットする
- 読み込みと優先順：プロンプトの節 `skills` に一覧、本文は `skill` ツール。同じ名前ならリポジトリ、ボット専用、共通、外部、同梱の順に勝つ
- 自動作成：ターンが done で終わり報告が出た直後、取り込みの前に `skills::judge` が見直しに進むかを数字だけで決め、`skills_review::after_turn` が走る。報告の `learned` と `skill_feedback` は判定の材料で、ボットへの引き継ぎには出ない。見直しは、最後のリクエストから 4 分以内なら分身方式、そうでなければ要約方式。スイッチは設定 `skill_review_mode`
- 書き込み：ユーザー、ボット、見直しは普通のファイルの道具で書く。見直しの `read`、`write`、`edit` は `skills_review/files.rs` がスキルのディレクトリの中だけに絞る。frontmatter、名前、大きさ、秘密らしい文字列は発見の同期が検査し、合わないものを理由つきで一覧から外す。名前の変更は `skill` の `rename`。変更の履歴は持たない
- 整理：7 日ごとに暇なボットの枠で走り、20 日で「もうすぐしまう」、40 日でしまう。外部、リポジトリ、同梱のスキルは表示だけ。まとめない。前回の整理でしまったものは、まとめて戻せる
- 画面の文言は `src/i18n/` の `skills` の節。統計の種類 `skill` は見直しと整理のリクエストである
- 残り：見直しの全体のスイッチと利用枠の下限の画面は未実装である (`docs/roadmap.md` の M17)。弱点は、外部のスキルが IOTI での読まれた回数だけで数えられること、見直しが書くスキルに悪意のある文が残りうること

### 実環境で確認していないこと

テストはモックの LLM とモックの HTTP サーバーで行っており、次の項目は実際の環境で一度も動かしていない。

- 実際のプロバイダへの呼び出しと各 OAuth ログイン。特に Codex の Responses、Claude のサブスク認証、Anthropic の adaptive thinking (`anthropic-beta` ヘッダが要るかもしれない) が怪しい。
- `off` の送り方は omp の本文と照合しただけで、実際のプロバイダに送っていない。特に Anthropic の adaptive しかないモデル (`output_config.effort: low` だけを送る)、Sonnet 5.5 の `between_tools`、Gemini の `thinkingBudget: 0`、Antigravity の `off` の ID と `MINIMAL`、各ホストの `reasoning_disable_mode` が未確認である。Bedrock の Haiku 5.5 は `genai` の制約で切る指示を送れていない。
- effort の新しい送り方。Anthropic の `xhigh` と `max`、`thinking.display`、予算の thinking に付ける `display`、Antigravity の段階ごとのモデル ID、kimi 方言の `thinking.effort` は、omp の本文と照合しただけで、実際のプロバイダに送っていない。task #43 の分 (Kimi Code を Anthropic 互換の窓口へ Bearer で送ること、Vertex の Claude で effort を付けないこと、GPT 5.6 Pro の `reasoning.mode: pro`、Qwen 3.8 の `reasoning_effort` と Alibaba、DeepSeek、Modular の追加の欄、各 wire で temperature を落とすこと) も同じく未確認である。task #51 の、effort 未設定で推論を切れないモデルに既定の段階を送ること (K3 なら `thinking: adaptive` と `output_config.effort: low`) も、実際のプロバイダでは確かめていない。
- task #52 の分 (ClinePass と Fireworks の送るモデル ID、xAI で `reasoning.summary` を外すこと、`include` を外すホスト、Claude 5 の `thinking.block_binding` と `thinking-binding-controls-2026-08-01` の beta、`off` で binding だけの adaptive を送ること、Copilot で推論の欄を送らないこと、Moonshot K2.6 の `thinking.keep`) も、omp の本文と照合しただけである。Claude 5 の prefix の不一致の 400 は omp なら再試行するが、router は再試行しない。Bedrock の Claude 5 には binding を送れていない。
- Bedrock の経路 (テストがない)。
- TypeSafe の Jev への実際の送信 (`crates/router/src/wire/systemone.rs`)。キーがなく、公式の API リファレンスの例とモックのサーバーで確かめただけである。キーなしの `GET /v1/models` は 403 を返した (資料は 401 と書く)。
- スキルの見直しと整理を実際のモデルで動かして、良いスキルができるか。見直し、整理、まとめるは、モックのモデルのテストで確かめただけである。分身方式のキャッシュの当たりは SK-V0 の実測 (設計書 9.2) があるが、実際のタスクの終わりの流れでは見ていない。
- hashline の `edit`。モデルがパッチ言語を正しく書けるか、拒否の文面から自力で回復できるかは、実際のモデルで見ていない。
- サブエージェントのタスクの一連の流れ (作成、実行、メインエージェントへの報告、人間からの直接指示)。
- `gh` を使う PR、push、マージ、同期と、Discord への配信。
- Discord の双方向のやり取り (`docs/discord.md`)。偽のトークンで Gateway が 4004 を返し、致命的な切断として扱うことまでは確かめた。本物のトークンでの DM、画像、名前とアイコンの同期、スリープ明けの読み込みは未確認。Discord での言葉の返事を報告の回答として記録する流れ (`report` の `list` と `answer`) はテストで確かめたが、実際のモデルが返事をどこまで正しく解釈するかは未確認。返事の画像 (生成画像と、ローカルのファイルを指す Markdown の画像を、その画像を書いた部分のメッセージに添付する。ボットには何も伝えず、ハーネスが送るときに黙って添付する。`discord/images.rs`) は、文章からの取り出し、置き場所、枚数と大きさの分け方、縮小をテストで確かめたが、本物の Discord への添付の送信と、権限のないチャンネルでの文章だけへの切り替えは未確認。
- 返事の中のファイルの埋め込み (`![[/絶対パス]]`、行の範囲は `#L10-L20`。`crates/core/src/embed.rs`、画面は `src/embeds.ts` と `src/views/Transcript.tsx`、Discord は `discord/embeds.rs`)。読み取り、範囲、Discord での展開、モデルの文脈に中身が入らないことはテストで確かめ、画面は Tauri の呼び出しをモックしたヘッドレスのブラウザで確かめた。実際のアプリでの表示と、本物の Discord へのコードブロックと添付の送信は未確認。
- 制限に達したときの実際の応答。Claude の 429 のヘッダーと Codex の 429 の本文は、公開されている情報と codex-rs のソースに合わせただけで、実物を受けていない。正常時のヘッダーは 2026-11-25 に両方で確かめた。
- `harness://` のディープリンク (パッケージしたビルドでしか動かない)。
- OS の通知を押したときにリンクを開く処理 (`shell::setup_notification_clicks`、通知の `extra` の `link`)。macOS では通知ごとに押されるのを待つスレッドが立つ。
- 未読の判定に使うウィンドウのフォーカスの出来事 (`WindowEvent::Focused`) が、隠したときや Dock から戻したときに期待どおり届くか。
- Keychain が拒否されたときの警告表示、実際の WebKit でのアバターのドラッグ&ドロップ、IME の変換確定の Enter を無視する処理 (`src/util.ts` の `installImeEnterGuard`)。

### 既知の課題

- プロジェクトを指定したタスクは、worktree を作らずリポジトリで直接作業する。同じプロジェクトのタスクを同時に動かすと、編集がぶつかりうる。
- 制限待ちはエージェントのループの中だけで行う。記憶の更新、圧縮、統合などの単発の呼び出し (`agent::complete`) は、断られたら今までどおり失敗する。
- チャット欄の rate limit 表示で、quota の provider id とカタログの provider 名が食い違う場合がある (例：`openai-codex` と `openai`)。
- OpenRouter の `reasoning_details` と Responses の暗号化された reasoning は、`Content::Thinking.signature` に JSON で入れている (pi-ai と同じ方式)。専用のフィールドにするかは保留している。
- カレンダーでは、後からの指示で再開したタスクを、ターンの間の待ち時間も含めて一つの区間で表示する。実行中のリクエストは終わるまで記録されないので、メインスレッドの区間は最後に終わったリクエストまでになる。
- `gemini_cli.rs` はストリームの解析を `wire/google.rs` と共有しておらず、約100行が重複している。
- ルートの `README.md` は Tauri のテンプレートのままで、書き直すか消すかをユーザーに確認していない。

## 参考にするソース

omp の実装を移植の参考にしてきた。
`~/.bun/install/global/node_modules/@oh-my-pi/` の `pi-ai/src` (各プロトコルと OAuth)、`pi-catalog/src` (カタログ)、`omp-stats/src` (統計) を見る。
編集ツール (hashline) の本体は npm の配布物ではネイティブのバイナリに入っていてソースがない。GitHub の `can1357/oh-my-pi` のタグ `v18.22.0` にある `crates/edit/src/modes/hashline/` と `crates/edit/src/store.rs` を見る (パッケージ名は `omp-edit`)。
`grep` の出力の形とタグの付け方は、npm の `pi-coding-agent/src/tools/grep.ts` と `pi-tui/src/tools/grouped-file-output.ts` にある。

## ユーザーとのやり取り

- 返答は日本語で簡潔に書く。
- 独立した作業は並列に分けて進めると喜ばれる。
- 通知先を三つ (OS、Dock バッジ、Discord) 以外に増やさない。
- ツール、キャッシュ、コンテキスト管理の設計は、ロードマップの「別途検討する設計」に残してある。仮の実装はあるが、方式は確定していない。
