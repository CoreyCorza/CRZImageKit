use serde::Serialize;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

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
pub fn move_image_to_subdir(path: String, root: String, destination: String) -> Result<(), String> {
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
    let filename = source.file_name().ok_or("Image has no filename")?;
    let target = destination.join(filename);
    let sidecar = source.with_extension("txt");
    let target_sidecar = target.with_extension("txt");
    if source.parent() == Some(destination.as_path()) {
        return Err("Image is already in this folder".into());
    }
    if target.exists() || target_sidecar.exists() {
        return Err(format!(
            "A file with this name already exists in {}",
            destination.display()
        ));
    }
    let has_sidecar = sidecar.is_file();
    if sidecar.exists() && !has_sidecar {
        return Err(format!("Caption path is not a file: {}", sidecar.display()));
    }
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
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{list_move_destinations, move_image_to_subdir};
    use std::fs;

    #[test]
    fn moves_image_and_caption_without_overwriting() {
        let root = std::env::temp_dir().join(format!(
            "imagekit-move-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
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
        move_image_to_subdir(a, b, c).unwrap();
        assert!(!image.exists());
        assert!(!caption.exists());
        assert_eq!(fs::read(category.join("photo.jpg")).unwrap(), b"image");
        assert_eq!(fs::read(category.join("photo.txt")).unwrap(), b"caption");

        fs::write(&image, b"second image").unwrap();
        let (a, b, c) = args();
        assert!(move_image_to_subdir(a, b, c).is_err());
        assert_eq!(fs::read(&image).unwrap(), b"second image");
        assert_eq!(fs::read(category.join("photo.jpg")).unwrap(), b"image");
        fs::remove_dir_all(root).unwrap();
    }
}
