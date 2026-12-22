//! Local files the transcript shows: generated images (M8) and HTML files opened in the browser.

use std::path::PathBuf;

use tauri::State;
use tauri::ipc::Response;

use super::{Res, blocking};
use crate::AppState;

/// Raw bytes of a local image for the transcript: `image_generate` outputs (`tool-outputs`) and images in
/// bot folders (`bots`) that replies link as Markdown images. Nothing else is served.
#[tauri::command]
pub async fn tool_output_image(state: State<'_, AppState>, path: String) -> Res<Response> {
    blocking(&state, move |core| {
        crate::tools::image::read_output(core, &path).map(Response::new)
    })
    .await
}

/// Opens a local HTML file a reply or report links in the default web browser, even when `.html` files open
/// in an editor: `webbrowser` asks the system for the program that opens web pages, not the one for the file.
#[tauri::command]
pub async fn open_local_html(path: String) -> Res<()> {
    tauri::async_runtime::spawn_blocking(move || -> Res<()> {
        let path = existing_html(&path)?;
        let path = path
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("not a Unicode path: {}", path.display()))?;
        webbrowser::open(path).map_err(anyhow::Error::from)?;
        Ok(())
    })
    .await?
}

/// The real path of an existing `.html` file.
fn existing_html(path: &str) -> anyhow::Result<PathBuf> {
    let path = ioti_platform::fs::canonicalize(path)?;
    anyhow::ensure!(
        path.is_file()
            && path
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("html")),
        "not an HTML file: {}",
        path.display()
    );
    Ok(path)
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    #[test]
    fn existing_html_takes_only_existing_html_files_in_any_folder() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("tool-outputs").join("1");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(dir.path().join("d.html")).unwrap();
        let upper = sub.join("r.HTML");
        let txt = sub.join("r.txt");
        let other = dir.path().join("o.html");
        for p in [&upper, &txt, &other] {
            std::fs::write(p, "<p>x</p>").unwrap();
        }
        let s = |p: &Path| p.to_string_lossy().into_owned();
        let real = |p: &Path| ioti_platform::fs::canonicalize(p).unwrap();
        assert_eq!(existing_html(&s(&upper)).unwrap(), real(&upper));
        assert_eq!(existing_html(&s(&other)).unwrap(), real(&other));
        assert_eq!(
            existing_html(&s(&sub.join("..").join("..").join("o.html"))).unwrap(),
            real(&other)
        );
        // A link gives the path with `/` between its names on every system.
        let slashed = s(&upper).replace(std::path::MAIN_SEPARATOR, "/");
        assert_eq!(existing_html(&slashed).unwrap(), real(&upper));
        for bad in [
            s(&txt),
            s(&sub.join("gone.html")),
            s(&sub),
            s(&dir.path().join("d.html")),
        ] {
            assert!(existing_html(&bad).is_err(), "{bad}");
        }
    }
}
