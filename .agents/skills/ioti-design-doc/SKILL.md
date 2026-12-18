---
name: ioti-design-doc
description: "IOTI (my-harness) の機能の設計だけを頼まれ、既存コードと omp を読み取りで調べて docs/design-*.md に日本語の設計文書を書くとき（実装なし）。"
---

# IOTI の設計文書を書く（実装なし）

使う場面: 「設計して」「実現可能性を検討して設計を作って」のように、コードを変えずに docs/ へ設計文書を作るタスク。範囲はたいてい `docs/**` だけ。

## 手順
1. 先に `japanese-tech-writing` を読む。文書はその規範で書く（一文一行、中黒とダッシュを使わない、初出の用語は太字）。
2. 頼んだ側の方針を記憶で確かめる（`memory_search` でタスク番号や主題を引く）。ユーザーが決めた方針は文書の冒頭の「決まっている方針」の節に書き写し、問い直さない。
3. 読み取りで調べる。
   - IOTI: core は `~/programs/ioti-core` の `core/src`、`router/src`、`platform/src`、`discord/src`（作業ディレクトリの外なので `bash` の `sed`、`grep` で読む）。my-harness が固定している版は、ルートの `Cargo.toml` の `rev` で確かめる。その版そのものは `~/.cargo/git/checkouts/ioti-core-*/<rev の先頭 7 文字>/` にあり、手元の `ioti-core` が先へ進んでいても固定版を読める。依存 crate の挙動（reqwest の既定など）は `~/.cargo/registry/src/*/<crate>-<版>/` のソースで確かめ、版は `Cargo.lock` で引く。アプリ側は worktree の `src-tauri/src`。呼び出し元は `grep` で探す（例: `tasks.rs` の `run_turn`、`agent.rs` の `LoopParams`）。
   - omp: `~/.bun/install/global/node_modules/@oh-my-pi/pi-coding-agent/src`（TS のソース。CHANGELOG.md と `config/settings.ts` の移行のコメントに、消えた機能とその経緯が残っている）。作業ディレクトリの外にあるので、`read` ではなく `bash` の `sed`、`grep` で読む。
   - 本番の harness.db、ログ、プロセスは、読み取りでも先にユーザーの許可が要る（USER.md）。許可がなければ読まず、文書に「実データは読んでいない」と書く。
4. 実現できるかが怪しい点は、小さな試行で確かめてよい（例: `sandbox-exec -f` のプロファイル）。`mktemp -d` の中で行い、終わったらすぐ消す。設定の変更と reload はしない。
5. 文書の形は既存の `docs/design-skills.md` に揃える。用語、方針、要約、現状（すべて確認済み）、案の比較の表と選んだ理由、詳細、移行、確かめ方（テストと実機での測定）、作業の分け方（略号は説明つき）、未確定の点とリスク、決めること、の順にする。
6. 事実には「確認済み」「推論」「未検証」の印を付けて書き分ける。
7. タスクの範囲が許すときだけ、`docs/handoff.md` のリポジトリ構成の表に、新しい文書の行を 1 行足す（既存の行は触らない）。範囲が設計書だけなら足さず、報告でそう書く。
8. 書き上げたら、grep で `・`、`—`、`―`、`を、` と空句（重要なのは、正面から、包括的など）が残っていないか確かめる。コードブロックの中の罫線はかまわない。
9. 障害、再起動、並行を扱う設計は、`team_message` の `fresh` のレビュー役に「データが消える、二重に入る、二重に動く、止まったままになる筋書きと、コードについての事実の誤り」を挙げさせる。直した後にもう一度読ませると、直したことで生じた矛盾が見つかる。それからコミットする。
10. 解説用の HTML も頼まれたときは、md を書き終えてから `fork` のメンバーに作らせる（md と同じ用語、インラインの SVG、外部の読み込みなし）。確かめ方は、grep（禁止文字、`E6E4E0`、`border-left` などの片側の枠、`http`、`src=`）、`python3` の `html.parser` と `xml.etree`（SVG）、`node --check`（JS）、ヘッドレスのブラウザでの撮影である。撮った PNG は `read` では見えないので、`dev_server_start` で `python3 -m http.server` を立て、`web_fetch` で開いて見る。見終えたら止めて消す。
    - ヘッドレスのブラウザは `~/Library/Caches/ms-playwright/chromium_headless_shell-*/` の `chrome-headless-shell` が使える。SVG の文字の重なりとはみ出しは目で見なくても調べられる。`/tmp` に HTML の写しを作り、`load` で各 `text` の `getBBox()` を互いに、また囲む `rect` と比べて結果を `body` の属性に書く `<script>` を足す。それを `--virtual-time-budget=2000 --dump-dom` で開き、その属性を grep する。写しは終わったら消す。

## 落とし穴
- ツールの一覧はスレッドの間は固定という約束がある（`LoopParams::tools`、`agent::tool_defs`）。途中でツールを足し引きする案は、プロンプトのキャッシュを壊す。
- ユーザーに聞くのは本当に残った選択だけにする。比べて決められるものは、文書の中で理由を添えて決める。最終報告の decisions は空でもよい。
- 文書の中では、ファイルをリポジトリからの相対パスで書く（既存の文書がそうなっている）。チャットへの報告では絶対パスで書く。
