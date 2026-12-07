//! Local files the transcript shows: generated images (M8) and HTML files opened in the browser.

use std::path::PathBuf;

use tauri::State;
use tauri::ipc::Response;

use super::Res;
use crate::AppState;

/// Raw bytes of a local image for the transcript: `image_generate` outputs (`tool-outputs`) and images in
/// bot folders (`bots`) that replies link as Markdown images. Nothing else is served.
#[tauri::command]
pub fn tool_output_image(state: State<'_, AppState>, path: String) -> Res<Response> {
    Ok(Response::new(crate::tools::image::read_output(
        &state.core,
        &path,
    )?))
}

/// Opens a local HTML file a reply or report links in the default web browser, even when `.html` files open
/// in an editor: `webbrowser` asks the system for the program that opens web pages, not the one for the file.
/// Only HTML files under the image roots (`tool-outputs`, `bots`) are opened.
#[tauri::command]
pub fn open_local_html(state: State<'_, AppState>, path: String) -> Res<()> {
    let path = html_in(&state.core.image_roots(), &path)?;
    let path = path
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("not a Unicode path: {}", path.display()))?;
    webbrowser::open(path).map_err(anyhow::Error::from)?;
    Ok(())
}

/// The real path of an existing `.html` file under one of the roots.
fn html_in(roots: &[PathBuf], path: &str) -> anyhow::Result<PathBuf> {
    let path = ioti_platform::fs::canonicalize(path)?;
    anyhow::ensure!(
        path.is_file()
            && path
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("html")),
        "not an HTML file: {}",
        path.display()
    );
    let inside = roots
        .iter()
        .filter_map(|r| ioti_platform::fs::canonicalize(r).ok())
        .any(|r| path.starts_with(r));
    anyhow::ensure!(inside, "not in an allowed folder: {}", path.display());
    Ok(path)
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    #[test]
    fn html_in_takes_only_existing_html_files_under_the_roots() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("tool-outputs");
        std::fs::create_dir_all(root.join("1")).unwrap();
        let ok = root.join("1").join("r.HTML");
        let txt = root.join("1").join("r.txt");
        let outside = dir.path().join("o.html");
        for p in [&ok, &txt, &outside] {
            std::fs::write(p, "<p>x</p>").unwrap();
        }
        let roots = [root.clone()];
        let s = |p: &Path| p.to_string_lossy().into_owned();
        assert_eq!(
            html_in(&roots, &s(&ok)).unwrap(),
            ioti_platform::fs::canonicalize(&ok).unwrap()
        );
        // A link gives the path with `/` between its names on every system.
        let slashed = s(&ok).replace(std::path::MAIN_SEPARATOR, "/");
        assert_eq!(
            html_in(&roots, &slashed).unwrap(),
            ioti_platform::fs::canonicalize(&ok).unwrap()
        );
        for bad in [
            s(&txt),
            s(&outside),
            s(&root.join("1").join("gone.html")),
            s(&root.join("1").join("..").join("..").join("o.html")),
            s(&root),
        ] {
            assert!(html_in(&roots, &bad).is_err(), "{bad}");
        }
        assert!(html_in(&[], &s(&ok)).is_err());
    }
}
