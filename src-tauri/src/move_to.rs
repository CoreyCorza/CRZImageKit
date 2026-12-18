use rand::Rng;
use serde::Serialize;
use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

const RANDOM_STEM_CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
const RANDOM_STEM_LEN: usize = 6;

fn join_stem_and_ext(destination: &Path, stem: &OsStr, ext: Option<&OsStr>) -> PathBuf {
    let mut name = OsString::from(stem);
    if let Some(ext) = ext {
        name.push(".");
        name.push(ext);
    }
    destination.join(name)
}

fn collect_occupied_stems(destination: &Path) -> Result<HashSet<String>, String> {
    let mut stems = HashSet::new();
    for entry in fs::read_dir(destination).map_err(|e| format!("Read destination: {e}"))? {
        let entry = entry.map_err(|e| format!("Read destination entry: {e}"))?;
        let path = entry.path();
        if let Some(name) = path.file_name() {
            stems.insert(name.to_string_lossy().to_lowercase());
        }
        if let Some(stem) = path.file_stem() {
            stems.insert(stem.to_string_lossy().to_lowercase());
        }
    }
    Ok(stems)
}

fn random_alphanumeric_stem() -> String {
    let mut rng = rand::thread_rng();
    (0..RANDOM_STEM_LEN)
        .map(|_| {
            let idx = rng.gen_range(0..RANDOM_STEM_CHARS.len());
            RANDOM_STEM_CHARS[idx] as char
        })
        .collect()
}

fn resolve_target_paths(source: &Path, destination: &Path) -> Result<(PathBuf, PathBuf), String> {
    let stem = source.file_stem().ok_or("Image has no filename")?;
    let ext = source.extension();
    let occupied = collect_occupied_stems(destination)?;

    let stem_str = stem.to_string_lossy();
    let stem_key = stem_str.to_lowercase();
    let original_target = join_stem_and_ext(destination, stem, ext);
    let original_sidecar = join_stem_and_ext(destination, stem, Some(OsStr::new("txt")));

    if !occupied.contains(&stem_key) && !original_target.exists() && !original_sidecar.exists() {
        return Ok((original_target, original_sidecar));
    }

    // Pure-digit stem: scan forward preserving zero-padding width (e.g. 001 -> 087).
    if !stem_str.is_empty() && stem_str.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(start_num) = stem_str.parse::<u64>() {
            let width = stem_str.len();
            let mut candidate_num = start_num;
            while let Some(next_num) = candidate_num.checked_add(1) {
                candidate_num = next_num;
                let candidate_stem = format!("{candidate_num:0width$}");
                let candidate_key = candidate_stem.to_lowercase();
                if occupied.contains(&candidate_key) {
                    continue;
                }
                let candidate_os = OsStr::new(&candidate_stem);
                let target = join_stem_and_ext(destination, candidate_os, ext);
                let sidecar = join_stem_and_ext(destination, candidate_os, Some(OsStr::new("txt")));
                if !target.exists() && !sidecar.exists() {
                    return Ok((target, sidecar));
                }
            }
        }
    }

    // Non-numerical stem: generate a random 6-char lowercase alphanumeric stem (e.g. 0d4k8z).
    for _ in 0..1024 {
        let candidate_stem = random_alphanumeric_stem();
        if occupied.contains(&candidate_stem) {
            continue;
        }
        let candidate_os = OsStr::new(&candidate_stem);
        let target = join_stem_and_ext(destination, candidate_os, ext);
        let sidecar = join_stem_and_ext(destination, candidate_os, Some(OsStr::new("txt")));
        if !target.exists() && !sidecar.exists() {
            return Ok((target, sidecar));
        }
    }

    Err(format!(
        "Could not find an available filename in {}",
        destination.display()
    ))
}

fn move_file(source: &Path, target: &Path) -> Result<(), String> {
    match fs::rename(source, target) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::CrossesDevices => {
            fs::copy(source, target).map_err(|e| {
                let _ = fs::remove_file(target);
                format!("Copy {}: {e}", source.display())
            })?;
            if let Err(e) = fs::remove_file(source) {
                let _ = fs::remove_file(target);
                return Err(format!("Remove original {}: {e}", source.display()));
            }
            Ok(())
        }
        Err(error) => Err(error.to_string()),
    }
}

#[derive(Serialize)]
pub struct MoveDestination {
    name: String,
    path: String,
}

#[tauri::command]
pub fn list_move_destinations(root: String) -> Result<Vec<MoveDestination>, String> {
    let root = fs::canonicalize(&root).map_err(|e| format!("Open destination folder: {e}"))?;
    if !root.is_dir() {
        return Err("Destination root is not a folder".into());
    }
    let mut folders = Vec::new();
    for entry in fs::read_dir(&root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            folders.push(MoveDestination {
                name: entry.file_name().to_string_lossy().into_owned(),
                path: entry.path().to_string_lossy().into_owned(),
            });
        }
    }
    folders.sort_by(|a, b| natord::compare(&a.name, &b.name));
    Ok(folders)
}

#[tauri::command]
pub fn move_image_to_subdir(
    path: String,
    root: String,
    destination: String,
) -> Result<String, String> {
    let source = fs::canonicalize(&path).map_err(|e| format!("Open image: {e}"))?;
    if !source.is_file() || !crate::is_image_file(&source) {
        return Err("Source is not an image file".into());
    }
    let root = fs::canonicalize(&root).map_err(|e| format!("Open destination folder: {e}"))?;
    let destination =
        fs::canonicalize(&destination).map_err(|e| format!("Open destination: {e}"))?;
    if !destination.is_dir() || destination.parent() != Some(root.as_path()) {
        return Err("Destination must be a direct subfolder of the selected folder".into());
    }
    if source.parent() == Some(destination.as_path()) {
        return Err("Image is already in this folder".into());
    }
    let sidecar = source.with_extension("txt");
    let has_sidecar = sidecar.is_file();
    if sidecar.exists() && !has_sidecar {
        return Err(format!("Caption path is not a file: {}", sidecar.display()));
    }
    let (target, target_sidecar) = resolve_target_paths(&source, &destination)?;
    move_file(&source, &target).map_err(|e| format!("Move image: {e}"))?;
    if has_sidecar {
        if let Err(error) = move_file(&sidecar, &target_sidecar) {
            if let Err(rollback) = move_file(&target, &source) {
                return Err(format!(
                    "Move caption: {error}; image rollback also failed: {rollback}"
                ));
            }
            return Err(format!("Move caption: {error}; image was restored"));
        }
    }
    Ok(target.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::{list_move_destinations, move_image_to_subdir};
    use std::fs;
    use std::path::{Path, PathBuf};

    fn make_temp_root(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "imagekit-move-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn moves_image_and_caption_and_renames_non_numeric_collision_to_random_stem() {
        let root = make_temp_root("non-numeric");
        let category = root.join("category");
        fs::create_dir_all(&category).unwrap();
        let image = root.join("photo.jpg");
        let caption = root.join("photo.txt");
        fs::write(&image, b"image").unwrap();
        fs::write(&caption, b"caption").unwrap();
        let args = || {
            (
                image.to_string_lossy().into_owned(),
                root.to_string_lossy().into_owned(),
                category.to_string_lossy().into_owned(),
            )
        };
        assert_eq!(
            list_move_destinations(root.to_string_lossy().into_owned())
                .unwrap()
                .len(),
            1
        );
        let (a, b, c) = args();
        let moved_first = move_image_to_subdir(a, b, c).unwrap();
        assert_eq!(
            Path::new(&moved_first).file_name().unwrap().to_string_lossy(),
            "photo.jpg"
        );
        assert!(!image.exists());
        assert!(!caption.exists());
        assert_eq!(fs::read(category.join("photo.jpg")).unwrap(), b"image");
        assert_eq!(fs::read(category.join("photo.txt")).unwrap(), b"caption");

        fs::write(&image, b"second image").unwrap();
        fs::write(&caption, b"second caption").unwrap();
        let (a, b, c) = args();
        let moved_second = move_image_to_subdir(a, b, c).unwrap();
        let moved_second_path = Path::new(&moved_second);
        let new_stem = moved_second_path
            .file_stem()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert_eq!(new_stem.len(), 6);
        assert!(new_stem
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()));
        assert_eq!(moved_second_path.extension().unwrap(), "jpg");
        assert!(!image.exists());
        assert!(!caption.exists());
        assert_eq!(fs::read(moved_second_path).unwrap(), b"second image");
        assert_eq!(
            fs::read(moved_second_path.with_extension("txt")).unwrap(),
            b"second caption"
        );
        assert_eq!(fs::read(category.join("photo.jpg")).unwrap(), b"image");
        assert_eq!(fs::read(category.join("photo.txt")).unwrap(), b"caption");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn numeric_collision_picks_next_available_number_preserving_padding() {
        let root = make_temp_root("numeric");
        let category = root.join("category");
        fs::create_dir_all(&category).unwrap();

        for n in 1..=86 {
            fs::write(category.join(format!("{n:03}.jpg")), b"existing").unwrap();
        }
        // Stray huge numeric ID should not disrupt sequential numbering.
        fs::write(category.join("14188599.jpg"), b"stray").unwrap();

        let image = root.join("001.jpg");
        let caption = root.join("001.txt");
        fs::write(&image, b"moved image").unwrap();
        fs::write(&caption, b"moved caption").unwrap();

        let moved = move_image_to_subdir(
            image.to_string_lossy().into_owned(),
            root.to_string_lossy().into_owned(),
            category.to_string_lossy().into_owned(),
        )
        .unwrap();
        assert_eq!(
            Path::new(&moved).file_name().unwrap().to_string_lossy(),
            "087.jpg"
        );
        assert!(!image.exists());
        assert!(!caption.exists());
        assert_eq!(fs::read(category.join("087.jpg")).unwrap(), b"moved image");
        assert_eq!(fs::read(category.join("087.txt")).unwrap(), b"moved caption");
        assert_eq!(fs::read(category.join("001.jpg")).unwrap(), b"existing");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn avoids_stem_collision_across_different_extensions_and_orphan_captions() {
        let root = make_temp_root("cross-ext");
        let category = root.join("category");
        fs::create_dir_all(&category).unwrap();

        fs::write(category.join("001.png"), b"existing png").unwrap();
        fs::write(category.join("002.txt"), b"orphan caption").unwrap();

        let image = root.join("001.jpg");
        let caption = root.join("001.txt");
        fs::write(&image, b"new jpg").unwrap();
        fs::write(&caption, b"new caption").unwrap();

        let moved = move_image_to_subdir(
            image.to_string_lossy().into_owned(),
            root.to_string_lossy().into_owned(),
            category.to_string_lossy().into_owned(),
        )
        .unwrap();
        assert_eq!(
            Path::new(&moved).file_name().unwrap().to_string_lossy(),
            "003.jpg"
        );
        assert_eq!(fs::read(category.join("003.jpg")).unwrap(), b"new jpg");
        assert_eq!(fs::read(category.join("003.txt")).unwrap(), b"new caption");
        assert_eq!(fs::read(category.join("001.png")).unwrap(), b"existing png");
        assert_eq!(fs::read(category.join("002.txt")).unwrap(), b"orphan caption");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn preserves_multi_dot_filename_when_no_collision() {
        let root = make_temp_root("multi-dot");
        let category = root.join("category");
        fs::create_dir_all(&category).unwrap();

        let image = root.join("my.photo.v1.jpg");
        let caption = root.join("my.photo.v1.txt");
        fs::write(&image, b"img").unwrap();
        fs::write(&caption, b"cap").unwrap();

        let moved = move_image_to_subdir(
            image.to_string_lossy().into_owned(),
            root.to_string_lossy().into_owned(),
            category.to_string_lossy().into_owned(),
        )
        .unwrap();
        assert_eq!(
            Path::new(&moved).file_name().unwrap().to_string_lossy(),
            "my.photo.v1.jpg"
        );
        assert_eq!(fs::read(category.join("my.photo.v1.jpg")).unwrap(), b"img");
        assert_eq!(fs::read(category.join("my.photo.v1.txt")).unwrap(), b"cap");
        fs::remove_dir_all(root).unwrap();
    }
}
