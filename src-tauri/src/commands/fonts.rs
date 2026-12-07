//! The font families installed on this machine, for the font pickers in Settings › appearance.
//! A webview has no Local Font Access API everywhere (`queryLocalFonts` is Chromium only), so the font files are
//! read here, the same way on every system: `fontdb` finds the system's fonts and `ttf-parser` reads their tables.

use std::collections::HashMap;

use fontdb::Database;
use serde::Serialize;
use ttf_parser::{Face, PlatformId, name_id};

#[derive(Serialize)]
pub struct FontFamily {
    name: String,
    /// The Latin letters share one advance (also true for Japanese programming fonts that do not set the monospace flag).
    mono: bool,
}

/// Visible families, sorted by name.
#[tauri::command]
pub async fn font_families() -> Vec<FontFamily> {
    tauri::async_runtime::spawn_blocking(list)
        .await
        .unwrap_or_default()
}

/// The number a font's name table gives the language of the BCP 47 tag `tag`: the tables number languages as
/// Windows does (LCIDs, the `lcid` crate). A tag with a script (`zh-Hans-CN`) is tried without it, and a tag
/// without a region (`ja`) stands for its default one (`ja-JP`).
fn name_language(tag: &str) -> Option<u16> {
    let parts: Vec<&str> = tag.split('-').collect();
    let shorter = match parts[..] {
        [language, .., region] if parts.len() > 2 => format!("{language}-{region}"),
        _ => tag.to_owned(),
    };
    let id = [tag, shorter.as_str(), parts[0]]
        .into_iter()
        .find_map(|t| <&lcid::LanguageId>::try_from(t).ok())?
        .lcid as u16;
    // A language alone has no sublanguage (the bits above the tenth): 1 is its default.
    Some(if id >> 10 == 0 { id | 1 << 10 } else { id })
}

/// The family name of the font in the language numbered `language`, when it has one: in exactly that language,
/// else in the same language of another region (the ten low bits are the language).
fn localized(font: &Face, language: u16) -> Option<String> {
    let named = |same: &dyn Fn(u16) -> bool| {
        [name_id::TYPOGRAPHIC_FAMILY, name_id::FAMILY]
            .into_iter()
            .find_map(|id| {
                font.names()
                    .into_iter()
                    .filter(|n| n.name_id == id && n.platform_id == PlatformId::Windows)
                    .find(|n| same(n.language_id))
                    .and_then(|n| n.to_string())
            })
    };
    named(&|l| l == language).or_else(|| named(&|l| l & 0x3ff == language & 0x3ff))
}

/// Whether `i` and `M` are equally wide in the font.
fn same_advance(font: &Face) -> bool {
    let advance = |c| font.glyph_index(c).and_then(|g| font.glyph_hor_advance(g));
    matches!((advance('i'), advance('M')), (Some(i), Some(m)) if i > 0 && i == m)
}

fn list() -> Vec<FontFamily> {
    let mut db = Database::new();
    db.load_system_fonts();
    let language = ioti_platform::locale::language().and_then(|tag| name_language(&tag));
    // By the English name, the first of a face: one family is many faces, and not each has the localized name.
    let mut families: HashMap<&str, (Option<String>, bool)> = HashMap::new();
    for face in db.faces() {
        // Families starting with "." are system-private (".SF NS" and the like).
        let Some((english, _)) = face.families.first().filter(|(n, _)| !n.starts_with('.')) else {
            continue;
        };
        // What the file tells beyond `fontdb`: the name in the user's language, and the widths.
        let (name, mono) = db
            .with_face_data(face.id, |data, index| {
                let font = Face::parse(data, index).ok()?;
                Some((
                    language.and_then(|l| localized(&font, l)),
                    face.monospaced || same_advance(&font),
                ))
            })
            .flatten()
            .unwrap_or((None, face.monospaced));
        let family = families.entry(english.as_str()).or_insert((None, true));
        family.0 = family.0.take().or(name);
        // A family with one face that is not (Osaka with Osaka-Mono in it) is not offered as monospaced.
        family.1 &= mono;
    }
    let mut list: Vec<FontFamily> = families
        .into_iter()
        .map(|(english, (localized, mono))| FontFamily {
            name: localized.unwrap_or_else(|| english.to_owned()),
            mono,
        })
        // A private family is private under its name in every language.
        .filter(|f| !f.name.starts_with('.'))
        .collect();
    list.sort_by_cached_key(|f| (f.name.to_lowercase(), f.name.clone()));
    list.dedup_by(|a, b| a.name == b.name);
    list
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_system_families_and_tells_mono() {
        let fams = list();
        assert!(!fams.is_empty());
        assert!(fams.iter().all(|f| !f.name.starts_with('.')));
        assert!(
            fams.windows(2).all(|w| w[0].name != w[1].name),
            "a family is listed twice"
        );
        // One of these comes with macOS, Windows and most Linux desktops; a machine with none tells nothing.
        let known = ["Menlo", "Consolas", "DejaVu Sans Mono"];
        if let Some(mono) = fams.iter().find(|f| known.contains(&f.name.as_str())) {
            assert!(mono.mono, "{}", mono.name);
        }
    }

    #[test]
    fn a_language_tag_names_the_language_of_the_name_table() {
        assert_eq!(name_language("ja-JP"), Some(0x0411));
        assert_eq!(name_language("ja"), Some(0x0411));
        assert_eq!(name_language("zh-Hans-CN"), Some(0x0804));
        assert_eq!(name_language("en-US"), Some(0x0409));
        assert_eq!(name_language("xx-YY"), None);
    }
}
