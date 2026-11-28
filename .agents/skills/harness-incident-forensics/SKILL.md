---
name: harness-incident-forensics
description: "IOTI のボットやタスクが失敗した経緯（指示漏れ、報告漏れ、反映忘れなど）を、会話記録とタスク記録から読み取り専用で再構成するとき。"
---

## いつ使う
ボットがなぜ失敗したかの原因調査や再発防止の設計を頼まれたとき。記憶だけでなく、実際の会話とタスクの指示を時刻つきで確かめる。

## データの場所
- `~/Library/Application Support/net.udama.ioti/harness.db`（WAL あり）。必ず `sqlite3 -readonly` で開く。
- 時刻はミリ秒の epoch。`datetime(created_at/1000,'unixepoch','localtime')` で読む。
- 長い出力は tool-outputs に保存されるので、`cut -c1-1500` などで切って読む。

## 手順
1. `select id,name from bots` でボットを特定する（ゆずは bot 3 だった。変わりうるので毎回確かめる）。
2. `select id,title,status,bot_id,thread_id,project_id,merge_state,scope from tasks where id in (...)` で関係するタスクを確認する。タスクの指示文（Goal、Acceptance）は、そのタスクの thread の最初の message にある:
   `select json_extract(body,'$.content[0].text') from events where thread_id=T and kind='message' order by id limit 1`
3. ボット本体の会話は `threads.kind='bot'` の thread にある。user と assistant の本文だけを時刻順に出す:
   ```
   select e.id, datetime(e.created_at/1000,'unixepoch','localtime'), json_extract(e.body,'$.role'),
     replace(group_concat(j.value->>'text',' '),char(10),' ')
   from events e, json_each(e.body,'$.content') j
   where thread_id=T and created_at between A and B and kind='message'
     and j.value->>'type'='text' and json_extract(e.body,'$.role') in ('user','assistant')
   group by e.id order by e.id
   ```
   タスクの完了やマージの知らせは、role user の `<system-input>` として出てくる。
4. 記憶は `memory_search` で探す。見える範囲（pinned、indexed、search）を必ず確かめる。search の記憶はプロンプトに出ないので、「記憶にあった」と「目に入っていた」は別のこととして扱う。
5. 成果物の側でも裏を取る。git log の時刻、ビルド成果物の mtime、`lsof -nP -iTCP:<port> -sTCP:LISTEN` と `ps -o lstart` でサーバーがいつ起動したかを見て、反映した時刻を会話と突き合わせる。
6. 仕組みの側では、ハーネスのコード（`crates/core/src/worktree.rs` の取り込み、`tools/shell.rs` の本体チェックアウト拒否、`prefix.rs` の指示文）と `docs/design-*.md` の設計を比べ、設計にはあるが実装されていない接点を探す。

## 落とし穴
- 事実（記録で確かめたもの）と推測（ボットが内部でどう判断したか）を分けて書く。
- 「注意不足」で終わらせない。指示文、完了の知らせ、フック、行動点検のどこで機械的に強制できるかを比べる。
- 何も書き換えない。DB は読み取り専用で開く。
