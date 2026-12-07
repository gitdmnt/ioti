//! Local files the transcript shows: generated images (M8) and HTML files opened in the browser.

use std::path::{Path, PathBuf};

use tauri::ipc::Response;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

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
/// in an editor. Only HTML files under the image roots (`tool-outputs`, `bots`) are opened.
#[tauri::command]
pub fn open_local_html(app: AppHandle, state: State<'_, AppState>, path: String) -> Res<()> {
    let path = html_in(&state.core.image_roots(), &path)?;
    match default_browser() {
        Some(browser) => app
            .opener()
            .open_path(path.to_string_lossy(), Some(browser.to_string_lossy()))?,
        None => app
            .opener()
            .open_path(path.to_string_lossy(), None::<&str>)?,
    }
    Ok(())
}

/// The real path of an existing `.html` file under one of the roots.
fn html_in(roots: &[PathBuf], path: &str) -> anyhow::Result<PathBuf> {
    let path = Path::new(path).canonicalize()?;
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
        .filter_map(|r| r.canonicalize().ok())
        .any(|r| path.starts_with(r));
    anyhow::ensure!(inside, "not in an allowed folder: {}", path.display());
    Ok(path)
}

/// The application macOS opens `https://` links with.
#[cfg(target_os = "macos")]
fn default_browser() -> Option<PathBuf> {
    use objc2_core_foundation::{CFRetained, CFString, CFURL};
    use std::ptr::NonNull;

    #[link(name = "CoreServices", kind = "framework")]
    unsafe extern "C" {
        fn LSCopyDefaultApplicationURLForURL(
            url: &CFURL,
            roles: u32,
            error: *mut *mut std::ffi::c_void,
        ) -> Option<NonNull<CFURL>>;
    }
    let url = CFURL::from_string(
        None,
        &CFString::from_static_str("https://example.com"),
        None,
    )?;
    // SAFETY: the function follows the Copy rule (the caller owns the returned URL); a null error is allowed.
    let app = unsafe {
        CFRetained::from_raw(LSCopyDefaultApplicationURLForURL(
            &url,
            u32::MAX,
            std::ptr::null_mut(),
        )?)
    };
    app.to_file_path()
}

#[cfg(not(target_os = "macos"))]
fn default_browser() -> Option<PathBuf> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_in_takes_only_existing_html_files_under_the_roots() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("tool-outputs");
        std::fs::create_dir_all(root.join("1")).unwrap();
        let ok = root.join("1/r.HTML");
        let txt = root.join("1/r.txt");
        let outside = dir.path().join("o.html");
        for p in [&ok, &txt, &outside] {
            std::fs::write(p, "<p>x</p>").unwrap();
        }
        let roots = [root.clone()];
        let s = |p: &Path| p.to_string_lossy().into_owned();
        assert_eq!(
            html_in(&roots, &s(&ok)).unwrap(),
            ok.canonicalize().unwrap()
        );
        for bad in [
            s(&txt),
            s(&outside),
            s(&root.join("1/gone.html")),
            s(&root.join("1/../../o.html")),
            s(&root),
        ] {
            assert!(html_in(&roots, &bad).is_err(), "{bad}");
        }
        assert!(html_in(&[], &s(&ok)).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn default_browser_is_an_app() {
        let app = default_browser().expect("a default browser");
        assert_eq!(app.extension().unwrap(), "app", "{}", app.display());
    }
}
