//! OWNER: StatsNotify. The ioti app's strings for the user (notifications, the report and form messages in Discord,
//! the tray menu) in the UI language, beside core's (`crate::i18n`, re-exported here).
//!
//! Every [`Msg`] arm matches on [`Lang`] without a wildcard, so a message missing one language does not compile.

pub use ioti_core::i18n::{LANG_KEY, Lang, lang, system_lang, wait};

/// Which budget ran out.
#[derive(Clone, Copy, Debug)]
pub enum BudgetScope {
    Daily,
    Monthly,
}

impl BudgetScope {
    /// `stats::BudgetStatus::scope`: `daily` | `monthly`.
    pub fn from_stats(scope: &str) -> Self {
        match scope {
            "daily" => Self::Daily,
            _ => Self::Monthly,
        }
    }
}

/// The ioti app's messages; core's are `crate::i18n::Msg`.
#[derive(Clone, Debug)]
pub enum Msg<'a> {
    // notify.rs
    TestTitle,
    TestBody,
    BudgetExceeded(BudgetScope),
    /// Body of the stats budget alert.
    BudgetSpent {
        spent: f64,
        limit: f64,
    },
    QuotaExhausted {
        provider: &'a str,
        window: &'a str,
    },
    QuotaLow {
        provider: &'a str,
        window: &'a str,
    },
    /// `pct` is 0..100; `resets` is the wait and the ISO time when the reset is ahead.
    QuotaUsed {
        pct: f64,
        resets: Option<(&'a str, &'a str)>,
    },
    /// Body of the notice when a turn starts waiting for a usage limit: `resumes` is the wait and the ISO
    /// time of the retry when the reset is known, else it retries every `retry`.
    LimitWait {
        resumes: Option<(&'a str, &'a str)>,
        retry: &'a str,
    },
    // target_size.rs
    TargetSizeTitle {
        repo: &'a str,
    },
    TargetSizeBody {
        path: &'a str,
        gb: f64,
        limit_gb: f64,
    },
    DiscordOpen,
    // bots.rs
    /// The end of a bot reply notification whose turn stopped on an error (`unread.rs`).
    BotStopped,
    // routines.rs
    RoutineTitle {
        bot: &'a str,
        id: i64,
    },
    BotFallbackName {
        id: i64,
    },
    // reports.rs
    ReportQueue,
    ReportDecisions {
        n: usize,
    },
    /// Added to a report card's explanation: the task's branch was not merged. `list` = one Markdown list
    /// line per file outside the task's scope.
    ScopeHeld {
        list: &'a str,
    },
    ScopeKind(crate::scope::Kind),
    ScopeQuestion,
    /// The first option: `reports::scope_answer` reads it as the go-ahead.
    ScopeAccept,
    ScopeSendBack,
    ScopeReason,
    /// The card text of a task that held its merge (`reports::hold_for_merge`).
    MergeHeld,
    MergeQuestion,
    /// The second option; the first is `ScopeAccept`, which `reports::merge_answer` reads as the go-ahead.
    MergeKeep,
    MergeReason,
    // forms.rs
    /// The user's 「質問を送る」 on a report card, as their message to the bot: the heading. `task` = the
    /// report's task (id, title), None for the bot's own report.
    FormAskHead {
        report: i64,
        task: Option<(i64, &'a str)>,
    },
    /// One asked question in that message; `text` empty = just explain it.
    FormAskItem {
        question: &'a str,
        text: &'a str,
    },
    // projects.rs
    ProjectRegistered {
        name: &'a str,
    },
    /// Body: where, and whether `git init` made the repository.
    ProjectRegisteredAt {
        path: &'a str,
        initialized: bool,
    },
    /// After the recommended option of a question in the Discord form notice.
    DiscordRecommended,
    /// After a question of the Discord form notice that takes several options.
    DiscordMulti,
    /// How to answer the form from Discord: reply in words.
    DiscordFormFooter,
    /// A quick form (`ask_user`) opened; its questions follow.
    DiscordFormWaiting {
        id: i64,
        title: &'a str,
    },
    /// A report card arrived; its explanation and questions follow. `task` None = the bot's own report.
    DiscordReportWaiting {
        id: i64,
        task: Option<&'a str>,
    },
    /// A task's completion report (no decisions) posted in Discord: the heading.
    DiscordReportDone {
        id: i64,
        task: &'a str,
    },
    // src-tauri shell.rs
    TrayShow,
    TrayQuit,
}

impl Msg<'_> {
    pub fn text(&self, lang: Lang) -> String {
        use Lang::*;
        use Msg::*;
        match *self {
            TestTitle => match lang {
                Ja => "IOTI のテスト通知".into(),
                En => "IOTI test notification".into(),
            },
            TestBody => match lang {
                Ja => "この通知が見えていれば、通知は届いています。".into(),
                En => "If you can read this, notifications work.".into(),
            },
            BudgetExceeded(scope) => match (lang, scope) {
                (Ja, BudgetScope::Daily) => "1日の予算を超えました".into(),
                (Ja, BudgetScope::Monthly) => "1か月の予算を超えました".into(),
                (En, BudgetScope::Daily) => "Budget exceeded: daily".into(),
                (En, BudgetScope::Monthly) => "Budget exceeded: monthly".into(),
            },
            BudgetSpent { spent, limit } => match lang {
                Ja => format!("使用額 ${spent:.2} / ${limit:.2}"),
                En => format!("${spent:.2} spent of ${limit:.2}"),
            },
            QuotaExhausted { provider, window } => match lang {
                Ja => format!("上限に到達: {provider} {window}"),
                En => format!("Limit reached: {provider} {window}"),
            },
            TargetSizeTitle { repo } => match lang {
                Ja => format!("{repo} の target が大きくなっています"),
                En => format!("{repo}'s target is getting large"),
            },
            TargetSizeBody { path, gb, limit_gb } => match lang {
                Ja => format!(
                    "{path} が {gb:.1}GB あります (しきい値 {limit_gb:.0}GB)。ビルドが止まっているときに cargo clean してください"
                ),
                En => format!(
                    "{path} is {gb:.1}GB (limit {limit_gb:.0}GB). Run cargo clean while no build is running"
                ),
            },
            QuotaLow { provider, window } => match lang {
                Ja => format!("サブスク枠の残りわずか: {provider} {window}"),
                En => format!("Quota low: {provider} {window}"),
            },
            QuotaUsed { pct, resets } => match (lang, resets) {
                (Ja, None) => format!("{pct:.0}% 使用"),
                (Ja, Some((wait, at))) => format!("{pct:.0}% 使用、{wait}後に回復 ({at})"),
                (En, None) => format!("{pct:.0}% used"),
                (En, Some((wait, at))) => format!("{pct:.0}% used, resets in {wait} ({at})"),
            },
            LimitWait { resumes, retry } => match (lang, resumes) {
                (Ja, Some((wait, at))) => {
                    format!("制限で止まった作業は {wait}後 ({at}) に自動で再開します")
                }
                (Ja, None) => format!("リセット時刻が不明なため、{retry}ごとに再試行します"),
                (En, Some((wait, at))) => {
                    format!("Work held by the limit resumes by itself in {wait} ({at})")
                }
                (En, None) => format!("Reset time unknown: retrying every {retry}"),
            },
            DiscordOpen => match lang {
                Ja => "開く".into(),
                En => "Open".into(),
            },
            BotStopped => match lang {
                Ja => "エラーで止まりました。".into(),
                En => "Stopped on an error.".into(),
            },
            RoutineTitle { bot, id } => match lang {
                Ja => format!("{bot}: ルーティン #{id}"),
                En => format!("{bot}: routine #{id}"),
            },
            BotFallbackName { id } => match lang {
                Ja => format!("ボット {id}"),
                En => format!("Bot {id}"),
            },
            ReportQueue => match lang {
                Ja => "判断待ちの報告".into(),
                En => "report waiting for you".into(),
            },
            ReportDecisions { n } => match lang {
                Ja => format!("報告のキューで判断 {n} 件が待っています。"),
                En => format!(
                    "{n} decision{} waiting in the report queue.",
                    if n == 1 { "" } else { "s" }
                ),
            },
            ScopeHeld { list } => match lang {
                Ja => format!(
                    "このタスクのブランチは、指示で決めた「変えてよい範囲」の外のファイルを変えているため、取り込みを止めています。\n\n{list}"
                ),
                En => format!(
                    "This task's branch changes files outside the scope its instruction set, so it was not merged.\n\n{list}"
                ),
            },
            ScopeKind(kind) => {
                use crate::scope::Kind::*;
                match (lang, kind) {
                    (Ja, Added) => "追加",
                    (Ja, Modified) => "変更",
                    (Ja, Deleted) => "削除",
                    (En, Added) => "added",
                    (En, Modified) => "changed",
                    (En, Deleted) => "deleted",
                }
                .into()
            }
            ScopeQuestion => match lang {
                Ja => "範囲の外の変更を取り込みますか。".into(),
                En => "Merge the changes outside the scope?".into(),
            },
            ScopeAccept => match lang {
                Ja => "取り込む".into(),
                En => "Merge them".into(),
            },
            ScopeSendBack => match lang {
                Ja => "取り込まずにタスクへ戻して直させる".into(),
                En => "Do not merge; send the task back to undo them".into(),
            },
            ScopeReason => match lang {
                Ja => "指示した範囲に入っていない変更です。取り込むと、上のファイルの変更がそのまま既定のブランチに入ります。戻すと、タスクが範囲の外の変更を取り消してから、もう一度取り込みを試します。".into(),
                En => "These changes are not in the scope the instruction set. Merging puts them into the default branch as they are. Sending the task back makes it undo them and try the merge again.".into(),
            },
            MergeHeld => match lang {
                Ja => "このタスクは取り込みを止めて終わったため、ブランチのコミットはまだ既定のブランチに入っていません。".into(),
                En => "This task held the merge, so its branch's commits are not in the default branch yet.".into(),
            },
            MergeQuestion => match lang {
                Ja => "このタスクのブランチを既定のブランチに取り込みますか。".into(),
                En => "Merge this task's branch into the default branch?".into(),
            },
            MergeKeep => match lang {
                Ja => "まだ取り込まずブランチを残す".into(),
                En => "Do not merge yet; keep the branch".into(),
            },
            MergeReason => match lang {
                Ja => "取り込むと、タスクがもう一度短く動いて終わるときにブランチが既定のブランチに入ります。残すと、ブランチはそのまま残り、あとからでも取り込めます。".into(),
                En => "Merging puts the branch into the default branch when the task ends a short turn again. Keeping it leaves the branch as it is; it can still be merged later.".into(),
            },
            FormAskHead {
                report,
                task: Some((id, title)),
            } => match lang {
                Ja => format!("タスク #{id}「{title}」の報告 #{report} について質問です。"),
                En => format!("A question about report #{report} of task #{id} \"{title}\":"),
            },
            FormAskHead { report, task: None } => match lang {
                Ja => format!("報告 #{report} について質問です。"),
                En => format!("A question about report #{report}:"),
            },
            FormAskItem { question, text: "" } => match lang {
                Ja => format!("- 「{question}」: 詳しく説明してください。"),
                En => format!("- \"{question}\": please explain this in detail."),
            },
            FormAskItem { question, text } => match lang {
                Ja => format!("- 「{question}」: {text}"),
                En => format!("- \"{question}\": {text}"),
            },
            ProjectRegistered { name } => match lang {
                Ja => format!("project {name} を登録しました"),
                En => format!("Registered project {name}"),
            },
            ProjectRegisteredAt { path, initialized } => match (lang, initialized) {
                (Ja, false) => format!("{path} で登録しました。"),
                (Ja, true) => format!(
                    "{path} で登録しました。git のリポジトリではなかったので、git init して最初の commit を作りました。"
                ),
                (En, false) => format!("Registered at {path}."),
                (En, true) => format!(
                    "Registered at {path}. It was not a git repository, so git init ran and made a first commit."
                ),
            },
            TrayShow => match lang {
                Ja => "IOTI を表示".into(),
                En => "Show IOTI".into(),
            },
            TrayQuit => match lang {
                Ja => "終了".into(),
                En => "Quit".into(),
            },
            DiscordRecommended => match lang {
                Ja => " (おすすめ)".into(),
                En => " (recommended)".into(),
            },
            DiscordMulti => match lang {
                Ja => " (複数選べます)".into(),
                En => " (pick one or more)".into(),
            },
            DiscordFormFooter => match lang {
                Ja => "ここに言葉で返事をすれば回答になります。例: 「1はB、2はおすすめで」。一部だけ答えた場合は残りを聞き返します。アプリの回答フォームでも答えられます。".into(),
                En => "Reply here in your own words to answer, e.g. \"1: B, 2: as recommended\". If you answer only some questions, I ask about the rest. You can also answer in the app's answer form.".into(),
            },
            DiscordFormWaiting { id, title: "" } => match lang {
                Ja => format!("質問が届いています (フォーム #{id})"),
                En => format!("A question is waiting (form #{id})"),
            },
            DiscordFormWaiting { id, title } => match lang {
                Ja => format!("質問が届いています (フォーム #{id}): {title}"),
                En => format!("A question is waiting (form #{id}): {title}"),
            },
            DiscordReportWaiting {
                id,
                task: Some(task),
            } => match lang {
                Ja => format!("タスク {task} から判断のお願いが届きました (報告 #{id})。"),
                En => format!("Task {task} needs your decision (report #{id})."),
            },
            DiscordReportWaiting { id, task: None } => match lang {
                Ja => format!("判断のお願いです (報告 #{id})。"),
                En => format!("This needs your decision (report #{id})."),
            },
            DiscordReportDone { id, task } => match lang {
                Ja => format!("タスク {task} から完了報告が届きました (報告 #{id})。"),
                En => format!("Task {task} reported (report #{id})."),
            },        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all() -> Vec<Msg<'static>> {
        use Msg::*;
        vec![
            TestTitle,
            TestBody,
            BudgetSpent {
                spent: 1.0,
                limit: 2.0,
            },
            QuotaExhausted {
                provider: "anthropic",
                window: "5h",
            },
            QuotaLow {
                provider: "anthropic",
                window: "5h",
            },
            QuotaUsed {
                pct: 91.0,
                resets: None,
            },
            QuotaUsed {
                pct: 91.0,
                resets: Some(("2h 05m", "2026-01-01T10:00")),
            },
            LimitWait {
                resumes: None,
                retry: "10m",
            },
            LimitWait {
                resumes: Some(("2h 05m", "2026-01-01T10:00")),
                retry: "10m",
            },
            TargetSizeTitle { repo: "r" },
            TargetSizeBody {
                path: "/p/target",
                gb: 21.5,
                limit_gb: 20.0,
            },
            DiscordOpen,
            BotStopped,
            RoutineTitle { bot: "Ann", id: 2 },
            BotFallbackName { id: 4 },
            ReportQueue,
            ReportDecisions { n: 2 },
            ScopeHeld { list: "- x\n" },
            ScopeKind(crate::scope::Kind::Deleted),
            ScopeQuestion,
            ScopeAccept,
            ScopeSendBack,
            ScopeReason,
            MergeHeld,
            MergeQuestion,
            MergeKeep,
            MergeReason,
            FormAskHead {
                report: 3,
                task: Some((5, "t")),
            },
            FormAskHead {
                report: 3,
                task: None,
            },
            FormAskItem {
                question: "q",
                text: "",
            },
            FormAskItem {
                question: "q",
                text: "why?",
            },
            ProjectRegistered { name: "p" },
            ProjectRegisteredAt {
                path: "/Users/u/p",
                initialized: false,
            },
            ProjectRegisteredAt {
                path: "/Users/u/p",
                initialized: true,
            },
            DiscordRecommended,
            DiscordMulti,
            DiscordFormFooter,
            DiscordReportWaiting {
                id: 2,
                task: Some("#1 t"),
            },
            DiscordReportWaiting { id: 2, task: None },
            DiscordReportDone {
                id: 2,
                task: "#1 t",
            },
            DiscordFormWaiting { id: 1, title: "t" },
            DiscordFormWaiting { id: 1, title: "" },
            TrayShow,
            TrayQuit,
        ]
    }

    #[test]
    fn japanese_avoids_middle_dots_and_dashes() {
        for m in all() {
            let (ja, en) = (m.text(Lang::Ja), m.text(Lang::En));
            assert!(!ja.is_empty() && !en.is_empty(), "{m:?}");
            assert!(!ja.contains(['・', '·', '—', '–', '―', '‐']), "{m:?}: {ja}");
        }
    }
}
