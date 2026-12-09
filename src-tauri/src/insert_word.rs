use std::{collections::HashMap, fs, path::Path};
use serde::Serialize;

#[derive(Default, Serialize)]
pub struct InsertResult {
    captions: HashMap<String, String>,
    skipped: usize,
    errors: Vec<String>,
}

fn insert_word(caption: &str, word: &str, append: bool) -> Option<String> {
    // Use a trimmed view only for blank/duplicate detection. The returned
    // caption keeps every original whitespace character exactly where it was.
    let text = caption.trim();
    if text.is_empty() { return None; }
    let edge = if append { text.strip_suffix(',').unwrap_or(text).trim_end() } else { text };
    let lower = edge.to_lowercase();
    let word_lower = word.to_lowercase();
    let already_present = lower == word_lower || if append {
        lower.strip_suffix(&word_lower).is_some_and(|prefix| prefix.trim_end().ends_with(','))
    } else {
        lower.strip_prefix(&word_lower).is_some_and(|suffix| suffix.trim_start().starts_with(','))
    };
    if already_present { return None; }
    Some(if append {
        format!("{}, {}", caption, word)
    } else {
        format!("{}, {}", word, caption)
    })
}

fn process_batch(paths: Vec<String>, word: String, append: bool) -> InsertResult {
    let mut result = InsertResult::default();
    for path in paths {
        let image = Path::new(&path);
        let sidecar = image.with_extension("txt");
        let update = (|| -> Result<Option<String>, String> {
            if !image.is_file() { return Err(format!("Image no longer exists: {path}")); }
            if !sidecar.exists() { return Ok(None); }
            let caption = fs::read_to_string(&sidecar).map_err(|e| format!("{}: {e}", sidecar.display()))?;
            let Some(next) = insert_word(&caption, &word, append) else { return Ok(None); };
            // Keep the original intact if writing or replacing the file fails.
            if fs::metadata(&sidecar).map_err(|e| e.to_string())?.permissions().readonly() {
                return Err(format!("Read-only caption: {}", sidecar.display()));
            }
            let temp = sidecar.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
            let saved = fs::write(&temp, &next).and_then(|_| fs::rename(&temp, &sidecar));
            if let Err(error) = saved {
                let _ = fs::remove_file(&temp);
                return Err(format!("{}: {error}", sidecar.display()));
            }
            Ok(Some(next))
        })();
        match update {
            Ok(Some(next)) => { result.captions.insert(path, next); }
            Ok(None) => result.skipped += 1,
            Err(error) => result.errors.push(error),
        }
    }
    result
}

#[tauri::command]
pub async fn insert_caption_word_batch(paths: Vec<String>, word: String, append: bool) -> Result<InsertResult, String> {
    let word = word.trim().to_owned();
    if word.is_empty() { return Err("Enter a word or phrase first.".into()); }
    if paths.len() > 64 { return Err("Caption batch exceeds 64 images.".into()); }
    tauri::async_runtime::spawn_blocking(move || process_batch(paths, word, append))
        .await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_and_duplicates() {
        assert_eq!(insert_word("a portrait", "token", false).as_deref(), Some("token, a portrait"));
        assert_eq!(insert_word("a portrait, ", "token", true).as_deref(), Some("a portrait, , token"));
        for text in ["TOKEN", "token, a portrait", " token , portrait"] {
            assert!(insert_word(text, "token", false).is_none());
        }
        for text in ["TOKEN", "portrait, token", "portrait, TOKEN, "] {
            assert!(insert_word(text, "token", true).is_none());
        }
        assert!(insert_word(" \n", "token", false).is_none());
        assert!(insert_word("tokenized, portrait", "token", false).is_some());
        assert!(insert_word("portrait, mytoken", "token", true).is_some());
        assert_eq!(insert_word("portrait", "a.b [x]", false).as_deref(), Some("a.b [x], portrait"));
        assert_eq!(
            insert_word("  portrait  \n", "token", false).as_deref(),
            Some("token,   portrait  \n")
        );
        assert_eq!(
            insert_word("  portrait  \n", "token", true).as_deref(),
            Some("  portrait  \n, token")
        );
    }

    #[test]
    fn updates_only_requested_sidecars_and_reports_failures() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&dir).unwrap();
        for name in ["selected", "other", "blank", "locked"] {
            fs::write(dir.join(format!("{name}.png")), b"image").unwrap();
            fs::write(dir.join(format!("{name}.txt")), if name == "blank" { "" } else { "portrait" }).unwrap();
        }
        let locked = dir.join("locked.txt");
        let mut permissions = fs::metadata(&locked).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&locked, permissions).unwrap();
        let paths = ["selected", "blank", "locked"].map(|name| dir.join(format!("{name}.png")).to_string_lossy().into_owned());
        let result = process_batch(paths.to_vec(), "token".into(), true);
        assert_eq!(result.captions.len(), 1);
        assert_eq!(result.skipped, 1);
        assert_eq!(result.errors.len(), 1);
        assert_eq!(fs::read_to_string(dir.join("selected.txt")).unwrap(), "portrait, token");
        assert_eq!(fs::read_to_string(dir.join("other.txt")).unwrap(), "portrait");
        assert_eq!(fs::read_to_string(&locked).unwrap(), "portrait");
        let mut permissions = fs::metadata(&locked).unwrap().permissions();
        permissions.set_readonly(false);
        fs::set_permissions(&locked, permissions).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }
}
