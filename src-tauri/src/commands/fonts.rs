//! The font families installed on this Mac, for the font pickers in Settings › appearance.
//! WKWebView has no Local Font Access API (`queryLocalFonts` is Chromium only), so Core Text lists them.

use serde::Serialize;

#[derive(Serialize)]
pub struct FontFamily {
    name: String,
    /// The Latin letters share one advance (also true for Japanese programming fonts that do not set the monospace trait).
    mono: bool,
}

/// Visible families in Core Text's display order.
#[tauri::command]
pub async fn font_families() -> Vec<FontFamily> {
    tauri::async_runtime::spawn_blocking(list)
        .await
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn list() -> Vec<FontFamily> {
    use objc2_core_foundation::{CFArray, CFRetained, CFString, CGSize};
    use objc2_core_text::{
        CTFont, CTFontManagerCopyAvailableFontFamilyNames, CTFontOrientation, CTFontSymbolicTraits,
    };
    use std::ptr::NonNull;

    // SAFETY: the function returns an array of CFStrings.
    let names = unsafe {
        CFRetained::cast_unchecked::<CFArray<CFString>>(CTFontManagerCopyAvailableFontFamilyNames())
    };
    names
        .iter()
        .map(|name| {
            // SAFETY: a null matrix is allowed; the glyph and advance buffers hold `count` entries.
            let mono = unsafe {
                let font = CTFont::with_name(&name, 12.0, std::ptr::null());
                let mut chars = ['i' as u16, 'M' as u16];
                let mut glyphs = [0u16; 2];
                let mut adv = [CGSize::ZERO; 2];
                font.symbolic_traits()
                    .contains(CTFontSymbolicTraits::MonoSpaceTrait)
                    || (font.glyphs_for_characters(
                        NonNull::from(&mut chars).cast(),
                        NonNull::from(&mut glyphs).cast(),
                        2,
                    ) && {
                        font.advances_for_glyphs(
                            CTFontOrientation::Horizontal,
                            NonNull::from(&mut glyphs).cast(),
                            adv.as_mut_ptr(),
                            2,
                        );
                        adv[0].width > 0.0 && (adv[0].width - adv[1].width).abs() < 0.01
                    })
            };
            FontFamily {
                name: name.to_string(),
                mono,
            }
        })
        // Families starting with "." are system-private (".SF NS" and the like).
        .filter(|f| !f.name.starts_with('.'))
        .collect()
}

#[cfg(not(target_os = "macos"))]
fn list() -> Vec<FontFamily> {
    Vec::new()
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    #[test]
    fn lists_system_families_and_tells_mono() {
        let fams = super::list();
        let get = |n: &str| fams.iter().find(|f| f.name == n).map(|f| f.mono);
        assert_eq!(get("Menlo"), Some(true));
        assert_eq!(get("Helvetica"), Some(false));
        assert!(fams.iter().all(|f| !f.name.starts_with('.')));
    }
}
