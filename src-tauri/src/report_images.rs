//! OWNER: CoreBots. Local images and HTML files in a report, copied into the app's data folder when the report is filed.
//!
//! A report's Markdown may show images of local files (`![alt](/path.png)`, `![alt](<path>)` or a `file://`
//! URL; the same links the transcript's `localImagePath` takes) and link local HTML files (`[title](<path>)`,
//! which the transcript's `localHtmlPath` turns into a button opening it in the browser). Those files live where
//! the author made them (a repository, the screenshot folder) and are often removed or overwritten later, and the
//! transcript only reads files under `data_dir` (`tools::image::read_output`, `open_local_html`). So `localize`
//! copies each one into the author's thread folder under `tool-outputs` (`report-<stamp>-<n>.<ext>`) and points
//! the link at the copy. The copies go with the thread (a deleted bot, a forget agent's thread) and with a report
//! the forget agent deletes (`forget.rs`).
//!
//! A report that shows an image that is missing or not a readable image is refused, so the author takes
//! it again or drops it while it still can. Images already under `data_dir` are checked, not copied;
//! images larger than `MAX_BYTES` stay as they are. Links in code are not images.
//!
//! An HTML file must be one file that loads nothing else (`html_violations`): a copy that loaded its scripts,
//! styles or images from beside the original or from the web would break once the original goes or offline.
//! Any HTML file that does not hold, under `data_dir` or not, refuses the report.

use std::collections::BTreeMap;
use std::ops::Range;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;

use crate::reports::Body;
use ioti_core::Core;

/// Larger images are left as they are (not copied, the link unchanged); larger HTML files are refused.
const MAX_BYTES: u64 = 64 << 20;

/// `![alt](path)` or `[title](path)`, the path bare or in `<>`, with an optional title. Group 1: `!` of an
/// image, 2: the bracketed path, 3: the bare one.
static MD_LINK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(!?)\[[^\[\]\n]*\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"\n]*")?\s*\)"#).unwrap()
});

/// What a report's HTML file must hold to: the advice its refusal ends with.
const SELF_CONTAINED: &str = "an HTML file must be one self-contained file: write its scripts, styles and images \
     into it (`<script>`, `<style>`, `<svg>`, `data:` URIs) and point `<a href>` only at `https://`, `http://`, \
     `mailto:` or `#`";

/// Copies the local images and HTML files `body` links into `tool-outputs/<thread_id>` and rewrites their
/// links to the copies (`file://` URLs, percent-encoded). Errors, copying nothing, when an image is missing
/// or not an image, or an HTML file is missing or not self-contained.
pub fn localize(core: &Core, thread_id: i64, body: &mut Body) -> anyhow::Result<()> {
    let mut texts = texts(body);
    let mut sources: Vec<PathBuf> = Vec::new();
    for t in &texts {
        for (_, p) in links(t) {
            if !sources.contains(&p) {
                sources.push(p);
            }
        }
    }
    if sources.is_empty() {
        return Ok(());
    }
    let data_dir = ioti_platform::fs::canonicalize(&core.data_dir)?;
    let mut bad = Vec::new();
    let mut copy = Vec::new();
    for p in sources {
        match check(&p, &data_dir) {
            Check::Bad(why) => bad.push(format!("{}: {why}", p.display())),
            Check::Copy(data, ext) => copy.push((p, data, ext)),
            Check::Keep => {}
        }
    }
    anyhow::ensure!(
        bad.is_empty(),
        "the report links files it cannot keep:\n{}\nTake them again (and keep them until the report is \
         filed), fix them or remove them from the report, then call again",
        bad.join("\n")
    );
    if copy.is_empty() {
        return Ok(());
    }
    let dir = ioti_core::agent::spill_dir(core, thread_id);
    std::fs::create_dir_all(&dir)?;
    let stamp = ioti_core::now_ms();
    let mut to: BTreeMap<PathBuf, String> = BTreeMap::new();
    for (n, (from, data, ext)) in copy.into_iter().enumerate() {
        let path = dir.join(format!("report-{stamp}-{}.{ext}", n + 1));
        std::fs::write(&path, data)?;
        to.insert(from, file_url(&path));
    }
    for t in &mut texts {
        let mut out = String::clone(t);
        for (span, p) in links(t).into_iter().rev() {
            if let Some(url) = to.get(&p) {
                out.replace_range(span, url);
            }
        }
        **t = out;
    }
    Ok(())
}

enum Check {
    /// Why the file cannot be kept, with what to do.
    Bad(String),
    /// Under `data_dir`, or an image too large to copy.
    Keep,
    /// The bytes and the extension of their format.
    Copy(Vec<u8>, &'static str),
}

fn check(p: &Path, data_dir: &Path) -> Check {
    let html = is_html(p);
    let missing = || {
        Check::Bad(match html {
            true => "missing, larger than 64 MiB or not UTF-8 text".into(),
            false => "missing or not a readable image".into(),
        })
    };
    let Ok(real) = ioti_platform::fs::canonicalize(p) else {
        return missing();
    };
    match std::fs::metadata(&real) {
        Ok(m) if m.is_file() && m.len() > MAX_BYTES && !html => return Check::Keep,
        Ok(m) if m.is_file() && m.len() <= MAX_BYTES => {}
        _ => return missing(),
    }
    let Ok(data) = std::fs::read(&real) else {
        return missing();
    };
    let ext = if html {
        let Ok(text) = std::str::from_utf8(&data) else {
            return missing();
        };
        let found = html_violations(text);
        if !found.is_empty() {
            return Check::Bad(format!(
                "loads or links what is not in it ({}); {SELF_CONTAINED}",
                found.join("; ")
            ));
        }
        "html"
    } else {
        match ioti_router::sniff_image(&data) {
            None => return missing(),
            Some("image/jpeg") => "jpg",
            Some("image/gif") => "gif",
            Some("image/webp") => "webp",
            Some(_) => "png",
        }
    };
    if real.starts_with(data_dir) {
        Check::Keep
    } else {
        Check::Copy(data, ext)
    }
}

fn is_html(p: &Path) -> bool {
    p.extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("html"))
}

/// Every text of the report the app renders as Markdown.
fn texts(b: &mut Body) -> Vec<&mut String> {
    let mut out = vec![&mut b.explanation, &mut b.outcome];
    out.extend(b.checks.iter_mut());
    out.extend(b.risks.iter_mut());
    for d in &mut b.decisions {
        out.push(&mut d.question);
        out.push(&mut d.reason);
        out.extend(d.options.iter_mut());
        out.extend(d.recommended.as_mut());
    }
    out
}

/// The local images `text` shows and the local HTML files it links: the span of each link's destination
/// (with its angle brackets) and the path it names.
fn links(text: &str) -> Vec<(Range<usize>, PathBuf)> {
    let code = code_ranges(text);
    MD_LINK
        .captures_iter(text)
        .filter(|c| {
            let at = c.get(0).unwrap().start();
            !code.iter().any(|r| r.contains(&at))
        })
        .filter_map(|c| {
            let (span, dest) = match (c.get(2), c.get(3)) {
                (Some(m), _) => (m.start() - 1..m.end() + 1, m.as_str()),
                (None, Some(m)) => (m.range(), m.as_str()),
                _ => return None,
            };
            Some((span, local_path(dest, !c[1].is_empty())?))
        })
        .collect()
}

/// The path of a link to a local image (`image`) or HTML file, as `localImagePath` and `localHtmlPath`
/// (src/images.ts) read it: a path from a root (`/a`, on Windows also `C:\a`) or a `file://` URL, with an image
/// extension or `.html`.
pub(crate) fn local_path(dest: &str, image: bool) -> Option<PathBuf> {
    let path = match dest.get(..7) {
        Some(s) if s.eq_ignore_ascii_case("file://") => {
            let path = urlencoding::decode(&dest[7..]).ok()?.into_owned();
            // The URL of a Windows path has a `/` before the drive: `file:///C:/a.png`.
            match path.strip_prefix('/') {
                Some(rest) if has_prefix(rest) => rest.to_owned(),
                _ => path,
            }
        }
        _ => dest.to_owned(),
    };
    let ext = Path::new(&path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let wanted = match image {
        true => matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif"),
        false => ext == "html",
    };
    (Path::new(&path).has_root() && wanted).then(|| PathBuf::from(path))
}

/// Whether the path starts with a drive or a share (which only Windows paths do).
fn has_prefix(path: &str) -> bool {
    matches!(
        Path::new(path).components().next(),
        Some(Component::Prefix(_))
    )
}

/// `file://` URL of an absolute path. Encoded, because the Markdown renderer percent-encodes a bare path
/// with spaces (`Application Support`) and only a `file://` URL is decoded back.
pub(crate) fn file_url(p: &Path) -> String {
    let mut url = String::from("file://");
    for part in p.components() {
        let name = part.as_os_str().to_string_lossy();
        match part {
            Component::RootDir => {}
            // The drive of a Windows path is not encoded: `file:///C:/a.png`.
            Component::Prefix(_) => url.extend(["/", &*name]),
            _ => url.extend(["/", &*urlencoding::encode(&name)]),
        }
    }
    url
}

/// Byte ranges of code: fenced blocks and inline code spans.
fn code_ranges(text: &str) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    let mut fence: Option<(usize, &str)> = None;
    let mut pos = 0;
    for line in text.split_inclusive('\n') {
        let t = line.trim_start();
        let marker = ["```", "~~~"].into_iter().find(|m| t.starts_with(m));
        match (fence, marker) {
            (None, Some(m)) => fence = Some((pos, m)),
            (Some((start, m)), Some(n)) if m == n => {
                out.push(start..pos + line.len());
                fence = None;
            }
            _ => {}
        }
        pos += line.len();
    }
    if let Some((start, _)) = fence {
        out.push(start..text.len());
    }
    let b = text.as_bytes();
    let run = |mut i: usize| {
        let s = i;
        while i < b.len() && b[i] == b'`' {
            i += 1;
        }
        (i, i - s)
    };
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'`' {
            i += 1;
            continue;
        }
        let (after, n) = run(i);
        let mut j = after;
        let mut end = None;
        while j < b.len() {
            if b[j] == b'`' {
                let (k, m) = run(j);
                if m == n {
                    end = Some(k);
                    break;
                }
                j = k;
            } else {
                j += 1;
            }
        }
        match end {
            Some(e) => {
                out.push(i..e);
                i = e;
            }
            None => i = after,
        }
    }
    out
}

/// What an HTML document loads from outside itself or links to besides web pages, one entry each.
fn html_violations(html: &str) -> Vec<String> {
    let lower = html.to_ascii_lowercase();
    let line = |at: usize| html[..at].matches('\n').count() + 1;
    let mut out = Vec::new();
    let mut i = 0;
    while let Some(k) = lower[i..].find('<') {
        let at = i + k;
        if lower[at..].starts_with("<!--") {
            i = lower[at..].find("-->").map_or(html.len(), |e| at + e + 3);
            continue;
        }
        let Some((name, attrs, end)) = start_tag(html, at) else {
            i = at + 1;
            continue;
        };
        i = end;
        let mut bad = |what: String| out.push(format!("line {}: {what}", line(at)));
        for (attr, value) in &attrs {
            let ok = match (name.as_str(), attr.as_str()) {
                (_, "style") => {
                    css_violations(value).into_iter().for_each(&mut bad);
                    true
                }
                ("script", "src" | "href" | "xlink:href") | ("link" | "base", "href") => false,
                ("meta", "http-equiv") => !value.trim().eq_ignore_ascii_case("refresh"),
                ("a" | "area", "href" | "xlink:href") => web_link(value),
                ("image" | "use" | "feimage", "href" | "xlink:href")
                | (
                    "img" | "audio" | "video" | "source" | "track" | "iframe" | "frame" | "embed"
                    | "object" | "input",
                    "src" | "srcset" | "data" | "poster",
                ) => inline(value),
                _ => true,
            };
            if !ok {
                bad(format!("<{name} {attr}=\"{}\">", short(value)));
            }
        }
        if matches!(name.as_str(), "script" | "style") {
            let close = lower[i..]
                .find(&format!("</{name}"))
                .map_or(html.len(), |e| i + e);
            if name == "style" {
                css_violations(&html[i..close])
                    .into_iter()
                    .for_each(&mut bad);
            }
            i = close;
        }
    }
    out
}

/// A start tag: its name and attributes (names lowercased) and where it ends.
type Tag = (String, Vec<(String, String)>, usize);

/// The start tag at `at`, if one starts there.
fn start_tag(html: &str, at: usize) -> Option<Tag> {
    let b = html.as_bytes();
    if !b.get(at + 1)?.is_ascii_alphabetic() {
        return None;
    }
    let until = |mut i: usize, stop: &dyn Fn(u8) -> bool| {
        while i < b.len() && !stop(b[i]) {
            i += 1;
        }
        i
    };
    let space = |c: u8| c.is_ascii_whitespace();
    let name_end = |c: u8| space(c) || matches!(c, b'=' | b'>' | b'/');
    let mut i = until(at + 1, &name_end);
    let name = html[at + 1..i].to_ascii_lowercase();
    let mut attrs = Vec::new();
    loop {
        i = until(i, &|c| !space(c) && c != b'/');
        match b.get(i) {
            None => return Some((name, attrs, i)),
            Some(b'>') => return Some((name, attrs, i + 1)),
            _ => {}
        }
        let s = i;
        i = until(i, &name_end);
        let attr = html[s..i].to_ascii_lowercase();
        i = until(i, &|c| !space(c));
        let mut value = "";
        if b.get(i) == Some(&b'=') {
            i = until(i + 1, &|c| !space(c));
            let s = i;
            match b.get(i) {
                Some(&q @ (b'"' | b'\'')) => {
                    i = until(s + 1, &|c| c == q);
                    value = &html[s + 1..i];
                    i = (i + 1).min(b.len());
                }
                _ => {
                    i = until(s, &|c| space(c) || c == b'>');
                    value = &html[s..i];
                }
            }
        }
        attrs.push((attr, value.to_string()));
    }
}

/// What CSS loads from outside itself: `@import` and `url()` other than `data:` and `#id`.
fn css_violations(css: &str) -> Vec<String> {
    let lower = css.to_ascii_lowercase();
    let mut out = Vec::new();
    if lower.contains("@import") {
        out.push("`@import` in CSS".into());
    }
    for (k, _) in lower.match_indices("url(") {
        let rest = &css[k + 4..];
        let v = rest[..rest.find(')').unwrap_or(rest.len())]
            .trim()
            .trim_matches(['"', '\'']);
        if !inline(v) {
            out.push(format!("url({}) in CSS", short(v)));
        }
    }
    out
}

/// Whether a reference stays in the document: a `data:` URI or an element of it.
fn inline(v: &str) -> bool {
    let v = v.trim().to_ascii_lowercase();
    v.starts_with("data:") || v.starts_with('#')
}

/// Whether a link goes to a web page, a mail address or a place in the document.
fn web_link(v: &str) -> bool {
    let v = v.trim().to_ascii_lowercase();
    ["https://", "http://", "mailto:", "#"]
        .iter()
        .any(|p| v.starts_with(p))
}

fn short(v: &str) -> String {
    match v.char_indices().nth(60) {
        Some((i, _)) => format!("{}…", &v[..i]),
        None => v.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_find_local_images_outside_code() {
        let t = "a ![x](/a/b.png) ![y](</c d/e.JPG> \"t\") ![z](file:///f%20g/h.webp) \
                 ![u](https://x/y.png) ![r](rel.png) [l](/a/b.png) ![t](/a/notes.txt) `![c](/code.png)`\n\
                 ```\n![f](/fenced.png)\n```\n";
        let found: Vec<(String, PathBuf)> = links(t)
            .into_iter()
            .map(|(r, p)| (t[r].to_string(), p))
            .collect();
        assert_eq!(
            found,
            vec![
                ("/a/b.png".into(), PathBuf::from("/a/b.png")),
                ("</c d/e.JPG>".into(), PathBuf::from("/c d/e.JPG")),
                ("file:///f%20g/h.webp".into(), PathBuf::from("/f g/h.webp")),
            ]
        );
    }

    #[test]
    fn links_find_local_html_files_outside_code() {
        let t = "[r](/a/r.html) [s](<file:///c%20d/S.HTML>) ![i](/a/x.html) [w](https://x/y.html) \
                 [m](/a/notes.md) [rel](r.html) `[c](/code.html)`\n```\n[f](/fenced.html)\n```\n";
        let found: Vec<(String, PathBuf)> = links(t)
            .into_iter()
            .map(|(r, p)| (t[r].to_string(), p))
            .collect();
        assert_eq!(
            found,
            vec![
                ("/a/r.html".into(), PathBuf::from("/a/r.html")),
                (
                    "<file:///c%20d/S.HTML>".into(),
                    PathBuf::from("/c d/S.HTML")
                ),
            ]
        );
    }

    /// A link names its file as the system the app runs on writes paths: with its own separator or `/`, and
    /// as the `file://` URL `file_url` makes (on Windows `C:\a\r.html`, `C:/a/r.html`, `file:///C:/a/r.html`).
    #[test]
    fn links_read_the_paths_of_this_system() {
        let dir = tempfile::tempdir().unwrap();
        let html = dir.path().join("my dir").join("r.html");
        let image = dir.path().join("my dir").join("s.PNG");
        let native = html.display().to_string();
        let slashed = native.replace(std::path::MAIN_SEPARATOR, "/");
        let t = format!(
            "[a](<{native}>) [b](<{slashed}>) [c]({}) ![d](<{}>) ![e]({})",
            file_url(&html),
            image.display(),
            file_url(&image)
        );
        let found: Vec<PathBuf> = links(&t).into_iter().map(|(_, p)| p).collect();
        let (html, image) = (html.as_path(), image.as_path());
        assert_eq!(found, [html, html, html, image, image]);
        assert!(!file_url(html).contains(['\\', ' ']));
    }

    #[test]
    fn html_violations_allow_only_what_the_file_holds() {
        let ok = r##"<!DOCTYPE html><html><head><style>body{background:url("data:image/png;base64,AA")}
            .g{fill:url(#grad)}</style>
            <script>const s = "<script src='https://cdn/x.js'><img src=/x.png>" + 'url(x)';</script>
            <!-- <link rel="stylesheet" href="https://fonts/x.css"> --></head>
            <body style="background:url('#p')"><a href="https://example.com">w</a><a href="#top">t</a>
            <a href="MAILTO:a@b">m</a><img src="data:image/png;base64,AA" alt="x > y">
            <svg><defs><linearGradient id="grad"/></defs><use href="#d"/><image xlink:href="data:x"/></svg>
            <p>1 < 2</p></body></html>"##;
        assert_eq!(html_violations(ok), Vec::<String>::new());
        let bad = "<script src=\"https://cdn/x.js\"></script>\n<LINK rel=stylesheet href=s.css>\
            <base href=/><meta http-equiv=\"Refresh\" content=\"0;url=x\">\n<img src='/abs.png'>\
            <video poster=//h/p.jpg></video><iframe src=file:///x></iframe><object data=x.pdf></object>\
            <svg><image href=\"pic.png\"/><use xlink:href=\"s.svg#i\"/></svg>\
            <a href=\"other.html\">r</a><a href=\"/abs.html\">a</a><a href=\"javascript:x()\">j</a>\
            <a href=\"file:///x\">f</a><style>@import 'x.css'; p{background:url(bg.png)}</style>\
            <p style=\"background:url(https://h/i.png)\"></p>";
        let found = html_violations(bad);
        assert_eq!(found.len(), 17, "{found:#?}");
        assert_eq!(found[0], "line 1: <script src=\"https://cdn/x.js\">");
        assert_eq!(found[1], "line 2: <link href=\"s.css\">");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn localize_copies_self_contained_html_and_refuses_the_rest() {
        let (core, _llm, _dir) = crate::testutil::core(vec![], 200_000);
        let src = tempfile::tempdir().unwrap();
        let good = src.path().join("r.html");
        std::fs::write(&good, "<style>p{color:red}</style><p>ok</p>").unwrap();
        let bad = src.path().join("b.html");
        std::fs::write(&bad, "<img src=\"shot.png\">").unwrap();
        let kept = core.data_dir.join("bots/1/k.html");
        std::fs::create_dir_all(kept.parent().unwrap()).unwrap();
        std::fs::write(&kept, "<p>kept</p>").unwrap();

        let mut body = Body {
            explanation: format!("[r]({}) [b]({})", good.display(), bad.display()),
            ..Body::default()
        };
        let err = localize(&core, 7, &mut body).unwrap_err().to_string();
        assert!(
            err.contains("b.html") && err.contains("<img src=\"shot.png\">"),
            "{err}"
        );
        assert!(!err.contains("r.html"), "{err}");
        assert!(!ioti_core::agent::spill_dir(&core, 7).exists());

        let mut body = Body {
            explanation: format!("[r]({}) [k]({})", good.display(), kept.display()),
            ..Body::default()
        };
        localize(&core, 7, &mut body).unwrap();
        let copy = std::fs::read_dir(ioti_core::agent::spill_dir(&core, 7))
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect::<Vec<_>>();
        assert_eq!(copy.len(), 1);
        assert!(copy[0].extension().unwrap() == "html");
        assert_eq!(
            body.explanation,
            format!("[r]({}) [k]({})", file_url(&copy[0]), kept.display())
        );
    }

    #[test]
    fn file_urls_encode_each_segment() {
        assert_eq!(
            file_url(Path::new("/Users/a/Application Support/x/r-1.png")),
            "file:///Users/a/Application%20Support/x/r-1.png"
        );
    }
}
