//! The review's file tools (design-skills 6.6): the task's own `read`, `write` and `edit`, kept to the skill
//! directories the review may change. A call names its files (`path`, or the `[PATH#TAG]` headers of an edit);
//! each must lie in one of the directories, all in the same one, and the tool then runs with that directory as
//! its working directory, so the tool's own check (symlinks, an `MV` destination) holds it there too.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use futures::future::BoxFuture;
use ioti_router::ToolDef;
use serde_json::Value;

use ioti_core::agent::{Tool, ToolCx, ToolOutput};

/// The tools that are kept to the skill directories; the review gets no other file tool.
pub const NAMES: &[&str] = &["read", "write", "edit"];

/// `inner` (one of `NAMES`) kept to `dirs`.
pub struct InSkillDirs {
    pub inner: Arc<dyn Tool>,
    pub dirs: Arc<Dirs>,
}

/// Where the review may read and write skills.
#[derive(Debug, Default)]
pub struct Dirs {
    pub roots: Vec<PathBuf>,
    /// Inside a root but not the review's (`~/.claude/skills/synced`, design-skills 4.2).
    pub denied: Vec<PathBuf>,
}

impl Dirs {
    /// Whether the review may change `path`.
    pub fn holds(&self, path: &Path) -> bool {
        self.root_of(&clean(path)).is_some()
    }

    /// The root that holds `path` (absolute, lexically clean), or None.
    fn root_of(&self, path: &Path) -> Option<&Path> {
        let real = real(path);
        if self.denied.iter().any(|d| real.starts_with(real_dir(d))) {
            return None;
        }
        self.roots
            .iter()
            .find(|r| real.starts_with(real_dir(r)))
            .map(PathBuf::as_path)
    }

    /// `raw` as an absolute path in a root, with the root. A relative path is taken against `cwd` (the task's
    /// working directory) when that lands in a root, else against the one root that already has it (a path the
    /// tool showed relative to the root it ran in).
    fn place(&self, cwd: &Path, raw: &str) -> Result<(PathBuf, PathBuf), String> {
        let p = Path::new(raw);
        let from_cwd = clean(&cwd.join(p));
        if let Some(root) = self.root_of(&from_cwd) {
            return Ok((from_cwd, root.to_path_buf()));
        }
        if p.is_relative() {
            let found: Vec<(PathBuf, PathBuf)> = self
                .roots
                .iter()
                .map(|r| clean(&r.join(p)))
                .filter(|c| c.exists())
                .filter_map(|c| self.root_of(&c).map(|r| (c.clone(), r.to_path_buf())))
                .collect();
            if let [one] = found.as_slice() {
                return Ok(one.clone());
            }
        }
        Err(format!(
            "`{raw}` is not in a skill directory this review may change. Use an absolute path inside one of: {}.",
            self.roots
                .iter()
                .map(|r| r.display().to_string())
                .collect::<Vec<_>>()
                .join(", ")
        ))
    }
}

/// `path` without `.` and `..` components (not touching the disk).
fn clean(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            c => out.push(c),
        }
    }
    out
}

/// `path` with its longest existing ancestor resolved, so a symlink cannot lead out of a root.
fn real(path: &Path) -> PathBuf {
    let mut existing = path.to_path_buf();
    let mut rest = Vec::new();
    while !existing.exists() {
        match existing.file_name() {
            Some(name) => rest.push(name.to_os_string()),
            None => break,
        }
        existing.pop();
    }
    let mut out = ioti_platform::fs::canonicalize(&existing).unwrap_or(existing);
    out.extend(rest.into_iter().rev());
    out
}

fn real_dir(dir: &Path) -> PathBuf {
    real(&clean(dir))
}

/// The files an `edit` patch names: its `[PATH#TAG]` and `[PATH]` header lines.
fn edit_paths(input: &str) -> Vec<(usize, String)> {
    input
        .lines()
        .enumerate()
        .filter_map(|(i, line)| {
            let body = line.trim_end().strip_prefix('[')?.strip_suffix(']')?;
            let path = match body.rsplit_once('#') {
                Some((p, tag)) if tag.len() == 4 && tag.bytes().all(|b| b.is_ascii_hexdigit()) => p,
                _ => body,
            };
            (!path.is_empty()).then(|| (i, path.to_string()))
        })
        .collect()
}

impl InSkillDirs {
    /// The arguments with every named file made absolute, and the one root they are in.
    fn placed(&self, mut args: Value, cwd: &Path) -> Result<(Value, PathBuf), String> {
        let name = self.inner.def().name;
        let mut root: Option<PathBuf> = None;
        let mut one_root = |r: PathBuf| match &root {
            Some(have) if *have != r => {
                Err("Name files of one skill directory per call.".to_string())
            }
            _ => {
                root = Some(r);
                Ok(())
            }
        };
        if name == "edit" {
            let input = args["input"].as_str().unwrap_or_default().to_string();
            let mut lines: Vec<String> = input.lines().map(String::from).collect();
            let named = edit_paths(&input);
            if named.is_empty() {
                return Err("The patch names no file: start it with a `[PATH#TAG]` header.".into());
            }
            for (i, raw) in named {
                let (abs, r) = self.dirs.place(cwd, &raw)?;
                one_root(r)?;
                lines[i] = lines[i].replacen(&raw, &abs.to_string_lossy(), 1);
            }
            let mut joined = lines.join("\n");
            if input.ends_with('\n') {
                joined.push('\n');
            }
            args["input"] = Value::String(joined);
        } else {
            let Some(raw) = args["path"].as_str().map(String::from) else {
                return Err("`path` is required.".into());
            };
            let (abs, r) = self.dirs.place(cwd, &raw)?;
            one_root(r)?;
            args["path"] = Value::String(abs.to_string_lossy().into_owned());
        }
        Ok((args, root.expect("one file at least")))
    }
}

impl Tool for InSkillDirs {
    fn def(&self) -> ToolDef {
        self.inner.def()
    }

    fn call<'a>(&'a self, args: Value, cx: &'a ToolCx) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            let (args, root) = match self.placed(args, &cx.cwd) {
                Ok(p) => p,
                Err(e) => return ToolOutput::error(e),
            };
            // The tool checks against its working directory as it is on disk.
            if self.inner.def().name != "read"
                && let Err(e) = std::fs::create_dir_all(&root)
            {
                return ToolOutput::error(format!("Cannot create {}: {e}.", root.display()));
            }
            let inner_cx = ToolCx {
                thread_id: cx.thread_id,
                cwd: root,
                cancel: cx.cancel.clone(),
                // No spilled outputs and no USER.md: the skill directory only.
                spill_dir: None,
                model: cx.model.clone(),
                writable: Vec::new(),
            };
            self.inner.call(args, &inner_cx).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_util::sync::CancellationToken;

    fn tool(core: &Arc<ioti_core::Core>, name: &str, dirs: &Arc<Dirs>) -> InSkillDirs {
        let turn = ioti_core::tools::Turn {
            thread_id: 1,
            channel: None,
            speakers: &[],
        };
        InSkillDirs {
            inner: core.tools.make(name, core, &turn).unwrap(),
            dirs: dirs.clone(),
        }
    }

    fn text(out: &ToolOutput) -> String {
        out.content
            .iter()
            .filter_map(|c| match c {
                ioti_router::Content::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    /// The tools write and edit inside the skill directories and refuse every file outside them: another
    /// directory, `..`, a symlink out, the denied `synced`, an edit that names a file outside, two roots at once.
    #[tokio::test]
    async fn the_review_writes_skill_directories_only() {
        let (core, _llm, dir) = crate::testutil::core(vec![], 200_000);
        let base = ioti_platform::fs::canonicalize(dir.path()).unwrap();
        let (skills, other, task) = (base.join("skills"), base.join("shared"), base.join("task"));
        std::fs::create_dir_all(skills.join("synced")).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::create_dir_all(&task).unwrap();
        // Where links may be made, a link out of the skills is one more way out that is refused.
        let mut outside = vec![
            task.join("x.md"),
            skills.join("../task/x.md"),
            skills.join("synced/x/SKILL.md"),
            base.join("USER.md"),
        ];
        if ioti_platform::fs::symlinks_allowed(&base) {
            ioti_platform::fs::symlink(&task, skills.join("out")).unwrap();
            outside.push(skills.join("out/x.md"));
        }
        let dirs = Arc::new(Dirs {
            roots: vec![skills.clone(), other.clone()],
            denied: vec![skills.join("synced")],
        });
        let (write, edit) = (tool(&core, "write", &dirs), tool(&core, "edit", &dirs));
        let cx = ToolCx {
            thread_id: 1,
            cwd: task.clone(),
            cancel: CancellationToken::new(),
            spill_dir: None,
            model: None,
            writable: Vec::new(),
        };
        let file = skills.join("deploy/SKILL.md");
        let out = write
            .call(
                serde_json::json!({"path": file.to_str().unwrap(), "content": "a\nb\n"}),
                &cx,
            )
            .await;
        assert!(!out.is_error, "{}", text(&out));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "a\nb\n");
        // The reply's header is relative to the skill directory, and an edit on it lands on the same file.
        let shown = text(&out);
        let header = shown.lines().next().unwrap().to_string();
        assert!(header.starts_with("[deploy/SKILL.md#"), "{shown}");
        let out = edit
            .call(
                serde_json::json!({"input": format!("{header}\nPUT 2.=2:\n+c\n")}),
                &cx,
            )
            .await;
        assert!(!out.is_error, "{}", text(&out));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "a\nc\n");

        for path in outside {
            let out = write
                .call(
                    serde_json::json!({"path": path.to_str().unwrap(), "content": "no"}),
                    &cx,
                )
                .await;
            assert!(out.is_error, "{}: {}", path.display(), text(&out));
        }
        let out = write
            .call(serde_json::json!({"path": "x.md", "content": "no"}), &cx)
            .await;
        assert!(out.is_error, "relative to the task's directory");
        let out = edit
            .call(
                serde_json::json!({"input": format!("[{}]\nPUT >$:\n+no\n", task.join("y.md").display())}),
                &cx,
            )
            .await;
        assert!(out.is_error, "{}", text(&out));
        let out = edit
            .call(
                serde_json::json!({"input": format!("[{}]\nPUT >$:\n+x\n[{}]\nPUT >$:\n+y\n",
                    file.display(), other.join("a/SKILL.md").display())}),
                &cx,
            )
            .await;
        assert!(text(&out).contains("one skill directory"), "{}", text(&out));
        // An MV out of the directory is held by the tool's own check.
        let out = edit
            .call(
                serde_json::json!({"input": format!("[{}]\nMV {}\n", file.display(), task.join("moved.md").display())}),
                &cx,
            )
            .await;
        assert!(out.is_error, "{}", text(&out));
        assert!(file.exists());
        assert_eq!(std::fs::read_dir(&task).unwrap().count(), 0);
        assert!(!base.join("USER.md").exists());
    }
}
