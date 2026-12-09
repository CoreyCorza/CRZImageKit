//! Image Watchdog — folder monitoring that converts newly added raster images to
//! PNG (and renames JPEGs) with random 10-char stems. Ported from the standalone
//! ImageWatchdog app into a module so it can share CRZ ImageKit's Tauri runtime.
//!
//! Everything here is namespaced under `mod watchdog`, so helper names that also
//! exist at the crate root (e.g. `collect_images`, `is_image_file`) do not clash.

use image::{DynamicImage, ImageReader};
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

const ID_CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

const PROCESS_EXTENSIONS: &[&str] = &["png", "gif", "webp", "bmp", "tif", "tiff", "ico"];
const COUNT_EXTENSIONS: &[&str] = &[
    "jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff", "ico",
];

#[derive(Default, Deserialize, Serialize)]
struct FoldersFile {
    folders: Vec<String>,
}

fn folders_store_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("imagewatchdog_folders.json"))
}

fn load_folders_disk(app: &AppHandle) -> Vec<PathBuf> {
    let path = match folders_store_path(app) {
        Ok(p) => p,
        Err(_) => return Vec::new(),
    };
    let text = fs::read_to_string(path).unwrap_or_default();
    let parsed: Option<FoldersFile> = serde_json::from_str(&text).ok();
    parsed
        .map(|s| {
            s.folders
                .into_iter()
                .map(PathBuf::from)
                .filter(|p| p.is_dir())
                .collect()
        })
        .unwrap_or_default()
}

fn save_folders_disk(app: &AppHandle, folders: &[PathBuf]) -> Result<(), String> {
    let path = folders_store_path(app)?;
    let data = FoldersFile {
        folders: folders
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect(),
    };
    let text = serde_json::to_string_pretty(&data).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| e.to_string())
}

fn log_emit(app: &AppHandle, line: impl Into<String>) {
    let _ = app.emit("watchdog-log", serde_json::json!({ "line": line.into() }));
}

fn counts_changed_emit(app: &AppHandle) {
    let _ = app.emit("watchdog-counts-changed", serde_json::json!({}));
}

#[derive(Clone, Serialize)]
pub struct WatchStateDto {
    pub running: bool,
    pub conversion_paused: bool,
    pub folders: Vec<String>,
    pub folder_counts: Vec<FolderImageCountDto>,
}

#[derive(Clone, Serialize, Debug, PartialEq, Eq)]
pub struct FolderImageCountDto {
    pub path: String,
    pub name: String,
    pub depth: usize,
    pub count: usize,
    pub total_count: usize,
}

struct WatchSession {
    stop: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    dispatch: DispatchState,
    join: Option<thread::JoinHandle<()>>,
}

impl WatchSession {
    fn shutdown(mut self, app: &AppHandle) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(h) = self.join.take() {
            if h.join().is_err() {
                log_emit(app, "Watcher thread join error");
            }
        }
    }
}

struct Inner {
    folders: Vec<PathBuf>,
    session: Option<WatchSession>,
}

pub struct WatchdogAppState(Mutex<Inner>);

impl WatchdogAppState {
    pub fn new() -> Self {
        WatchdogAppState(Mutex::new(Inner {
            folders: Vec::new(),
            session: None,
        }))
    }
}

/// Load persisted watch folders from disk into the managed state. Called from the
/// app's `setup` hook so the panel shows the last session's folders on launch.
pub fn init_folders(app: &AppHandle, state: &WatchdogAppState) {
    let loaded = load_folders_disk(app);
    if let Ok(mut inner) = state.0.lock() {
        inner.folders = loaded;
    }
}

#[derive(Clone, Default)]
struct DispatchState {
    in_flight: Arc<Mutex<HashSet<PathBuf>>>,
}

struct InFlightRelease {
    dispatch: DispatchState,
    path: PathBuf,
}

impl Drop for InFlightRelease {
    fn drop(&mut self) {
        if let Ok(mut g) = self.dispatch.in_flight.lock() {
            g.remove(&self.path);
        }
    }
}

fn has_watchdog_generated_stem(path: &Path) -> bool {
    match path.file_stem().and_then(|s| s.to_str()) {
        Some(stem) if stem.len() == 10 => stem.chars().all(|c| c.is_ascii_alphanumeric()),
        _ => false,
    }
}

fn is_watchdog_generated_image(path: &Path) -> bool {
    if !has_image_extension(path, COUNT_EXTENSIONS) {
        return false;
    }
    has_watchdog_generated_stem(path)
}

fn is_temp_scratch_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|s| s.to_str())
        .map(|name| name.starts_with('.'))
        .unwrap_or(false)
}

fn has_image_extension(path: &Path, extensions: &[&str]) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| {
            extensions
                .iter()
                .any(|known| known.eq_ignore_ascii_case(ext))
        })
        .unwrap_or(false)
}

fn should_process_as_new_image(path: &Path) -> bool {
    if is_temp_scratch_file(path) {
        return false;
    }
    if is_watchdog_generated_image(path) {
        return false;
    }
    has_image_extension(path, PROCESS_EXTENSIONS)
}

fn should_handle_as_new_image(path: &Path) -> bool {
    if is_temp_scratch_file(path) {
        return false;
    }
    if is_watchdog_generated_image(path) {
        return false;
    }
    has_image_extension(path, COUNT_EXTENSIONS)
}

fn should_count_as_image(path: &Path) -> bool {
    if is_temp_scratch_file(path) {
        return false;
    }
    has_image_extension(path, COUNT_EXTENSIONS)
}

fn folder_display_name(path: &Path) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.to_string())
        .unwrap_or_else(|| path.to_string_lossy().to_string())
}

fn collect_folder_image_counts(root: &Path) -> Vec<FolderImageCountDto> {
    fn walk(dir: &Path, depth: usize, out: &mut Vec<FolderImageCountDto>) -> usize {
        let mut count = 0usize;
        let mut subdirs = Vec::new();

        if let Ok(read) = fs::read_dir(dir) {
            for entry in read.flatten() {
                let path = entry.path();
                match entry.file_type() {
                    Ok(ft) if ft.is_dir() => subdirs.push(path),
                    Ok(ft) if ft.is_file() && should_count_as_image(&path) => count += 1,
                    _ => {}
                }
            }
        }

        subdirs.sort();

        let row_index = out.len();
        out.push(FolderImageCountDto {
            path: dir.to_string_lossy().to_string(),
            name: folder_display_name(dir),
            depth,
            count,
            total_count: count,
        });

        let mut total_count = count;
        for subdir in subdirs {
            total_count += walk(&subdir, depth + 1, out);
        }

        out[row_index].total_count = total_count;
        total_count
    }

    let mut out = Vec::new();
    walk(root, 0, &mut out);
    out
}

fn image_counts_for_roots(roots: &[PathBuf]) -> Vec<FolderImageCountDto> {
    roots
        .iter()
        .flat_map(|root| collect_folder_image_counts(root))
        .collect()
}

fn random_id10() -> String {
    let mut rng = rand::thread_rng();
    (0..10)
        .map(|_| ID_CHARS[rng.gen_range(0..ID_CHARS.len())] as char)
        .collect()
}

fn pick_unique_target_png_path(parent: &Path) -> PathBuf {
    loop {
        let stem = random_id10();
        let p = parent.join(format!("{}.png", stem));
        if !p.exists() {
            return p;
        }
    }
}

fn pick_unique_target_with_extension(parent: &Path, extension: &str) -> PathBuf {
    loop {
        let stem = random_id10();
        let p = parent.join(format!("{stem}.{extension}"));
        if !p.exists() {
            return p;
        }
    }
}

fn decode_image_by_content(path: &Path) -> Result<DynamicImage, String> {
    ImageReader::open(path)
        .map_err(|e| e.to_string())?
        .with_guessed_format()
        .map_err(|e| e.to_string())?
        .decode()
        .map_err(|e| e.to_string())
}

fn log_rename(app: &AppHandle, from: &Path, to: &Path) {
    let prev = from.file_name().map(|n| n.to_string_lossy().to_string());
    let tgt = to.file_name().map(|n| n.to_string_lossy().to_string());
    match (prev, tgt) {
        (Some(from), Some(to)) => log_emit(app, format!("{from} -> {to}")),
        _ => log_emit(app, "image renamed"),
    }
}

fn rename_without_conversion(path: &Path, parent: &Path) -> Result<PathBuf, String> {
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .ok_or_else(|| format!("missing extension {:?}", path.display()))?
        .to_ascii_lowercase();
    let target = pick_unique_target_with_extension(parent, &extension);
    fs::rename(path, &target).map_err(|e| e.to_string())?;
    Ok(target)
}

fn convert_any_image(path: &Path, app: &AppHandle) -> Result<(), String> {
    if !path.is_file() {
        return Ok(());
    }
    if !should_handle_as_new_image(path) {
        return Ok(());
    }

    let parent = path
        .parent()
        .ok_or_else(|| format!("missing parent {:?}", path.display()))?;

    if !should_process_as_new_image(path) {
        let target = rename_without_conversion(path, parent)?;
        log_rename(app, path, &target);
        counts_changed_emit(app);
        return Ok(());
    }

    let target = pick_unique_target_png_path(parent);

    let tmp = parent.join(format!(".{}.part", Uuid::new_v4()));
    let img = decode_image_by_content(path)?;
    img.save_with_format(&tmp, image::ImageFormat::Png)
        .map_err(|e| e.to_string())?;
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })?;

    fs::remove_file(path).map_err(|e| e.to_string())?;

    log_rename(app, path, &target);
    counts_changed_emit(app);
    Ok(())
}

fn collect_images(root: &Path, out: &mut Vec<PathBuf>) -> Result<(), std::io::Error> {
    let read = fs::read_dir(root)?;
    for entry in read {
        let entry = entry?;
        let path = entry.path();
        let ft = entry.file_type()?;
        if ft.is_dir() {
            collect_images(&path, out)?;
        } else if ft.is_file() && should_handle_as_new_image(&path) {
            out.push(path);
        }
    }
    Ok(())
}

fn scan_and_enqueue_images(
    folders: &[PathBuf],
    dispatch: &DispatchState,
    app: &AppHandle,
    reason: &'static str,
) {
    for folder in folders {
        let mut found: Vec<PathBuf> = Vec::new();
        if let Err(e) = collect_images(folder, &mut found) {
            log_emit(app, format!("Scan error {:?}: {}", folder, e));
        } else {
            for p in found {
                enqueue_process_image(p, dispatch, app.clone(), reason);
            }
        }
    }
    counts_changed_emit(app);
}

fn enqueue_process_image(
    path: PathBuf,
    dispatch: &DispatchState,
    app: AppHandle,
    reason: &'static str,
) {
    {
        let mut set = dispatch.in_flight.lock().unwrap();
        if !set.insert(path.clone()) {
            return;
        }
    }

    let dispatch = dispatch.clone();
    thread::spawn(move || {
        let release = InFlightRelease {
            dispatch: dispatch.clone(),
            path: path.clone(),
        };

        let _release = release;

        if !path.exists() || !path.is_file() || !should_handle_as_new_image(&path) {
            return;
        }

        let mut last_err = String::new();
        for attempt in 0..45 {
            if attempt > 0 {
                thread::sleep(Duration::from_millis(80));
            }
            match convert_any_image(&path, &app) {
                Ok(()) => return,
                Err(e) => last_err = e,
            }
        }

        log_emit(
            &app,
            format!("{reason}: could not finalize {:?}: {}", path, last_err),
        );
    });
}

fn handle_notify_event(
    paths: &[PathBuf],
    dispatch: &DispatchState,
    app: &AppHandle,
    paused: &Arc<AtomicBool>,
) {
    counts_changed_emit(app);
    if paused.load(Ordering::SeqCst) {
        return;
    }

    for path in paths {
        if path.is_file() && should_handle_as_new_image(path) {
            enqueue_process_image(path.clone(), dispatch, app.clone(), "watch");
        }
    }
}

fn run_watcher(
    folders: Vec<PathBuf>,
    app: AppHandle,
    dispatch: DispatchState,
    stop: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
) {
    log_emit(&app, "Watching for new raster images …");

    if !paused.load(Ordering::SeqCst) {
        scan_and_enqueue_images(&folders, &dispatch, &app, "initial scan");
    }

    let (tx, rx) = std::sync::mpsc::channel();
    let mut watcher = match RecommendedWatcher::new(tx, notify::Config::default()) {
        Ok(w) => w,
        Err(e) => {
            log_emit(&app, format!("notify init failed: {e}"));
            return;
        }
    };

    for folder in &folders {
        if let Err(e) = watcher.watch(folder, RecursiveMode::Recursive) {
            log_emit(&app, format!("Could not watch {}: {}", folder.display(), e));
        }
    }

    loop {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(Ok(ev)) => {
                if matches!(ev.kind, EventKind::Remove(_)) {
                    counts_changed_emit(&app);
                    continue;
                }
                handle_notify_event(&ev.paths, &dispatch, &app, &paused);
            }
            Ok(Err(e)) => log_emit(&app, format!("watch error: {e}")),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    drop(watcher);
    log_emit(&app, "Watch stopped.");
}

#[tauri::command]
pub fn get_watch_state(_app: AppHandle, state: State<'_, WatchdogAppState>) -> WatchStateDto {
    let guard = state.0.lock().unwrap();
    let folders = guard.folders.clone();
    WatchStateDto {
        running: guard.session.is_some(),
        conversion_paused: guard
            .session
            .as_ref()
            .map(|session| session.paused.load(Ordering::SeqCst))
            .unwrap_or(false),
        folders: folders
            .iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect(),
        folder_counts: image_counts_for_roots(&folders),
    }
}

#[tauri::command]
pub fn set_folders(
    app: AppHandle,
    state: State<'_, WatchdogAppState>,
    paths: Vec<String>,
) -> Result<(), String> {
    let mut folders: Vec<PathBuf> = Vec::new();
    for raw in paths {
        let pb = PathBuf::from(raw.trim());
        if !pb.is_dir() {
            return Err(format!("Not a directory: {:?}", pb.display()));
        }
        folders.push(pb);
    }
    folders.sort();
    folders.dedup();

    let mut guard = state.0.lock().unwrap();
    if guard.session.is_some() {
        return Err("Stop monitoring before changing folders.".into());
    }
    guard.folders = folders;
    save_folders_disk(&app, &guard.folders)?;
    Ok(())
}

#[tauri::command]
pub fn add_folder(
    app: AppHandle,
    state: State<'_, WatchdogAppState>,
    path: String,
) -> Result<(), String> {
    let pb = PathBuf::from(path.trim());
    if !pb.is_dir() {
        return Err(format!("Not a directory: {:?}", pb.display()));
    }

    let mut guard = state.0.lock().unwrap();
    if guard.session.is_some() {
        return Err("Stop monitoring before editing folders.".into());
    }

    let pcan = pb.canonicalize().map_err(|e| format!("{e}"))?;
    if guard
        .folders
        .iter()
        .any(|f| f.canonicalize().ok().as_ref() == Some(&pcan))
    {
        return Ok(());
    }
    guard.folders.push(pb);
    guard.folders.sort();
    guard.folders.dedup();
    save_folders_disk(&app, &guard.folders)?;
    Ok(())
}

#[tauri::command]
pub fn remove_folder(
    app: AppHandle,
    state: State<'_, WatchdogAppState>,
    index: usize,
) -> Result<(), String> {
    let mut guard = state.0.lock().unwrap();
    if guard.session.is_some() {
        return Err("Stop monitoring before editing folders.".into());
    }
    if index >= guard.folders.len() {
        return Err("Invalid index".into());
    }
    guard.folders.remove(index);
    save_folders_disk(&app, &guard.folders)?;
    Ok(())
}

#[tauri::command]
pub fn start_watch(app: AppHandle, state: State<'_, WatchdogAppState>) -> Result<(), String> {
    let guard = state.0.lock().unwrap();
    if guard.session.is_some() {
        return Ok(());
    }
    if guard.folders.is_empty() {
        return Err("Add at least one folder first.".into());
    }

    let folders = guard.folders.clone();
    drop(guard);

    let stop = Arc::new(AtomicBool::new(false));
    let paused = Arc::new(AtomicBool::new(false));
    let dispatch = DispatchState::default();
    let app_th = app.clone();
    let stop_th = Arc::clone(&stop);
    let paused_th = Arc::clone(&paused);
    let dispatch_th = dispatch.clone();

    let join = thread::spawn(move || run_watcher(folders, app_th, dispatch_th, stop_th, paused_th));

    let mut guard = state.0.lock().unwrap();
    guard.session = Some(WatchSession {
        stop,
        paused,
        dispatch,
        join: Some(join),
    });
    log_emit(&app, "Monitoring started.");
    Ok(())
}

#[tauri::command]
pub fn set_conversion_paused(
    app: AppHandle,
    state: State<'_, WatchdogAppState>,
    paused: bool,
) -> Result<(), String> {
    let (folders, dispatch) = {
        let guard = state.0.lock().unwrap();
        let session = guard
            .session
            .as_ref()
            .ok_or_else(|| "Start monitoring before pausing conversion.".to_string())?;

        session.paused.store(paused, Ordering::SeqCst);
        (guard.folders.clone(), session.dispatch.clone())
    };

    if paused {
        log_emit(
            &app,
            "Conversion paused. Image counts will continue updating.",
        );
    } else {
        log_emit(&app, "Conversion resumed.");
        scan_and_enqueue_images(&folders, &dispatch, &app, "resume scan");
    }

    counts_changed_emit(&app);
    Ok(())
}

#[tauri::command]
pub fn stop_watch(app: AppHandle, state: State<'_, WatchdogAppState>) -> Result<(), String> {
    let session = state.0.lock().unwrap().session.take();
    if let Some(s) = session {
        s.shutdown(&app);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("imagewatchdog-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn counts_images_per_folder_and_subfolder() {
        let root = test_dir();
        let sub = root.join("sub");
        let nested = sub.join("nested");
        fs::create_dir_all(&nested).unwrap();
        fs::write(root.join("a.jpg"), b"x").unwrap();
        fs::write(root.join("a.jpeg"), b"x").unwrap();
        fs::write(root.join("b.PNG"), b"x").unwrap();
        fs::write(root.join("note.txt"), b"x").unwrap();
        fs::write(sub.join("c.webp"), b"x").unwrap();
        fs::write(nested.join("d.gif"), b"x").unwrap();

        let counts = collect_folder_image_counts(&root);
        let actual = counts
            .iter()
            .map(|c| (c.name.clone(), c.depth, c.count, c.total_count))
            .collect::<Vec<_>>();

        assert_eq!(
            actual,
            vec![
                (folder_display_name(&root), 0, 3, 5),
                (String::from("sub"), 1, 1, 2),
                (String::from("nested"), 2, 1, 1),
            ]
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn jpgs_count_but_do_not_convert() {
        let jpg = PathBuf::from("photo.jpg");
        let jpeg = PathBuf::from("photo.jpeg");

        assert!(should_count_as_image(&jpg));
        assert!(should_count_as_image(&jpeg));
        assert!(should_handle_as_new_image(&jpg));
        assert!(should_handle_as_new_image(&jpeg));
        assert!(!should_process_as_new_image(&jpg));
        assert!(!should_process_as_new_image(&jpeg));
    }

    #[test]
    fn watchdog_generated_jpgs_count_but_do_not_rename_again() {
        let generated = PathBuf::from("aB3dE5gH7i.jpg");

        assert!(should_count_as_image(&generated));
        assert!(!should_handle_as_new_image(&generated));
        assert!(!should_process_as_new_image(&generated));
    }

    #[test]
    fn jpgs_are_renamed_without_conversion() {
        let root = test_dir();
        let jpg = root.join("photo.jpg");
        fs::write(&jpg, b"not decoded because rename-only").unwrap();

        let target = rename_without_conversion(&jpg, &root).unwrap();

        assert!(!jpg.exists());
        let renamed = fs::read_dir(&root)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect::<Vec<_>>();

        assert_eq!(renamed.len(), 1);
        assert_eq!(renamed[0], target);
        assert_eq!(renamed[0].extension().and_then(|e| e.to_str()), Some("jpg"));
        assert_eq!(
            fs::read(&renamed[0]).unwrap(),
            b"not decoded because rename-only"
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn decodes_image_by_content_when_extension_is_wrong() {
        let root = test_dir();
        let mislabeled = root.join("actually-png.jpg");
        let img = image::RgbaImage::from_pixel(1, 1, image::Rgba([255, 0, 0, 255]));
        img.save_with_format(&mislabeled, image::ImageFormat::Png)
            .unwrap();

        let decoded = decode_image_by_content(&mislabeled).unwrap();

        assert_eq!(decoded.width(), 1);
        assert_eq!(decoded.height(), 1);

        fs::remove_dir_all(root).unwrap();
    }
}
