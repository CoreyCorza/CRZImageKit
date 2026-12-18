use image::image_dimensions;
use image::imageops::{self, FilterType};
use image::DynamicImage;
use image::ImageFormat;
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

fn is_image_file(path: &Path) -> bool {
    path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| {
            matches!(
                e.to_ascii_lowercase().as_str(),
                "jpg" | "jpeg" | "png" | "gif" | "webp" | "bmp" | "tif" | "tiff" | "ico"
            )
        })
        .unwrap_or(false)
}

/// Lists image files in a folder (sorted by file name). Used from `spawn_blocking` where needed.
fn sorted_image_pathbufs_in_folder(folder: String) -> Result<Vec<PathBuf>, String> {
    let dir = Path::new(&folder);
    if !dir.is_dir() {
        return Err(format!("Not a directory: {}", folder));
    }
    let mut paths: Vec<PathBuf> = fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.is_file() && is_image_file(p))
        .collect();
    paths.sort_by(|a, b| {
        a.file_name()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .cmp(&b.file_name().unwrap_or_default().to_ascii_lowercase())
    });
    Ok(paths)
}

/// When `only_paths` is `None`, list all images in the folder. Otherwise use only those paths
/// (must be existing files, image types, direct children of `folder`); sorted by file name
/// like a full folder scan; duplicates removed.
fn resolve_image_paths_for_ops(
    folder: &str,
    only_paths: Option<Vec<String>>,
) -> Result<Vec<PathBuf>, String> {
    if let Some(list) = only_paths {
        if list.is_empty() {
            return Ok(vec![]);
        }
        let dir = Path::new(folder);
        if !dir.is_dir() {
            return Err(format!("Not a directory: {}", folder));
        }
        let folder_canon = dir.canonicalize().map_err(|e| format!("{}: {}", folder, e))?;
        let mut seen = HashSet::new();
        let mut out: Vec<PathBuf> = Vec::new();
        for s in list {
            let t = s.trim();
            if t.is_empty() {
                continue;
            }
            let p = PathBuf::from(t);
            if !p.is_file() {
                return Err(format!("Not a file: {}", t));
            }
            let p_canon = p
                .canonicalize()
                .map_err(|e| format!("{}: {}", t, e))?;
            if p_canon.parent() != Some(folder_canon.as_path()) {
                return Err(format!("File is not in the open folder: {}", t));
            }
            if !is_image_file(&p_canon) {
                return Err(format!("Not a supported image file: {}", t));
            }
            let key = p_canon.to_string_lossy().to_string();
            if seen.insert(key) {
                out.push(p_canon);
            }
        }
        out.sort_by(|a, b| {
            a.file_name()
                .unwrap_or_default()
                .to_ascii_lowercase()
                .cmp(&b.file_name().unwrap_or_default().to_ascii_lowercase())
        });
        Ok(out)
    } else {
        sorted_image_pathbufs_in_folder(folder.to_string())
    }
}

fn target_format_from_str(s: &str) -> Result<ImageFormat, String> {
    match s.to_ascii_lowercase().as_str() {
        "png" => Ok(ImageFormat::Png),
        "jpg" | "jpeg" => Ok(ImageFormat::Jpeg),
        "webp" => Ok(ImageFormat::WebP),
        "bmp" | "bitmap" => Ok(ImageFormat::Bmp),
        "gif" => Ok(ImageFormat::Gif),
        "tif" | "tiff" => Ok(ImageFormat::Tiff),
        _ => Err(format!("Unsupported format: {}", s)),
    }
}

fn extension_for_format(fmt: ImageFormat) -> &'static str {
    match fmt {
        ImageFormat::Png => "png",
        ImageFormat::Jpeg => "jpg",
        ImageFormat::WebP => "webp",
        ImageFormat::Bmp => "bmp",
        ImageFormat::Gif => "gif",
        ImageFormat::Tiff => "tiff",
        _ => "img",
    }
}

#[derive(Clone, serde::Serialize)]
struct ConvertLogLine {
    line: String,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TaskProgressPayload {
    percent: f64,
}

fn emit_task_progress(app: &AppHandle, percent: f64) {
    let _ = app.emit(
        "task-progress",
        TaskProgressPayload {
            percent: percent.clamp(0.0, 100.0),
        },
    );
}

fn emit_check_progress(app: &AppHandle, line: impl Into<String>) {
    let _ = app.emit(
        "check-progress",
        ConvertLogLine {
            line: line.into(),
        },
    );
}

/// Live status for long per-file passes (throttled so the log is not 1 line per file).
/// Batch size for parallel image work (same spirit as convert: ~2× CPU cores, capped).
fn check_parallel_chunk_size() -> usize {
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    (threads * 2).clamp(8, 48)
}

fn emit_check_file_phase(app: &AppHandle, phase: &str, i: usize, n: usize, path: &Path) {
    const EVERY: usize = 20;
    let idx = i + 1;
    if !(i == 0 || idx == n || idx % EVERY == 0) {
        return;
    }
    let pct = if n > 0 {
        (idx as f64 / n as f64) * 100.0
    } else {
        100.0
    };
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy())
        .unwrap_or_default();
    emit_check_progress(
        app,
        format!("[{}] {:.0}% ({}/{}) — {}", phase, pct, idx, n, name),
    );
}

fn task_cancelled(cancel: &Arc<AtomicBool>) -> bool {
    cancel.load(Ordering::Relaxed)
}

#[derive(Default)]
pub struct TaskCancelState {
    requested: Arc<AtomicBool>,
}

#[tauri::command]
pub fn cancel_current_task(state: State<TaskCancelState>) -> Result<(), String> {
    state.requested.store(true, Ordering::Relaxed);
    Ok(())
}

struct ConvertSingleOutcome {
    lines: Vec<String>,
    skipped: bool,
    /// Decode/save/rename error; do not count as converted or skipped.
    failed: bool,
    /// Original path when `failed` (for Explorer links in the summary).
    failed_path: Option<String>,
    /// User cancelled before this file started (worker bailed out early).
    cancelled: bool,
}

/// Picks `stem.ext`, or `stem (n).ext` if that name is already taken by another file.
fn resolve_output_path(
    parent: &Path,
    stem: &str,
    target_ext: &str,
    source: &Path,
) -> Result<(PathBuf, bool), String> {
    let default_out = parent.join(format!("{}.{}", stem, target_ext));
    if default_out == source || !default_out.exists() {
        return Ok((default_out, false));
    }
    let mut n = 2u32;
    while n <= 100_000 {
        let alt = parent.join(format!("{} ({}).{}", stem, n, target_ext));
        if !alt.exists() {
            return Ok((alt, true));
        }
        n += 1;
    }
    Err(format!(
        "Could not find a free output name for {} (wanted {})",
        source.display(),
        default_out.display()
    ))
}

fn bytes_look_like_riff_webp(bytes: &[u8]) -> bool {
    bytes.len() >= 12 && bytes.get(0..4) == Some(b"RIFF") && bytes.get(8..12) == Some(b"WEBP")
}

/// Open an image for conversion. Order:
/// 1. `image` (fast path)
/// 2. libwebp static decode (covers many files `image` mishandles)
/// 3. libwebp **animated** demux → first frame (static `webp::Decoder` returns `None` for anim WebP)
/// 4. `load_from_memory` (format sniff)
/// 64-bit difference hash (9×8 grayscale); Hamming distance measures visual similarity.
const DUP_DHASH_MAX_HAMMING: u32 = 10;

fn perceptual_dhash_64(img: &DynamicImage) -> u64 {
    let g = img.grayscale().into_luma8();
    let small = imageops::resize(&g, 9, 8, FilterType::Triangle);
    let mut bits = 0u64;
    let mut k = 0u32;
    for y in 0..8u32 {
        for x in 0..8u32 {
            let left = small.get_pixel(x, y).0[0];
            let right = small.get_pixel(x + 1, y).0[0];
            if left > right {
                bits |= 1u64 << k;
            }
            k += 1;
        }
    }
    bits
}

struct DuplicateDsu {
    parent: Vec<usize>,
}

impl DuplicateDsu {
    fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
        }
    }

    fn find(&mut self, mut i: usize) -> usize {
        while self.parent[i] != i {
            self.parent[i] = self.parent[self.parent[i]];
            i = self.parent[i];
        }
        i
    }

    fn union(&mut self, i: usize, j: usize) {
        let a = self.find(i);
        let b = self.find(j);
        if a != b {
            self.parent[a] = b;
        }
    }
}

fn open_image_for_convert(path: &Path) -> Result<DynamicImage, String> {
    let err_image = match image::open(path) {
        Ok(img) => return Ok(img),
        Err(e) => e,
    };

    let bytes = fs::read(path).map_err(|e| format!("{} — {}", path.display(), e))?;

    let try_webp = path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("webp"))
        || bytes_look_like_riff_webp(&bytes);

    if try_webp {
        if let Some(webp_image) = webp::Decoder::new(&bytes).decode() {
            return Ok(webp_image.to_image());
        }
        if let Ok(anim) = webp::AnimDecoder::new(&bytes).decode() {
            if let Some(frame0) = anim.get_frame(0) {
                return Ok(DynamicImage::from(&frame0));
            }
        }
    }

    if let Ok(img) = image::load_from_memory(&bytes) {
        return Ok(img);
    }

    Err(format!("{} — {}", path.display(), err_image))
}

/// Heavy image work runs inside this (called from `spawn_blocking`).
fn convert_single_image(path: PathBuf, fmt: ImageFormat) -> Result<ConvertSingleOutcome, String> {
    let target_ext = extension_for_format(fmt);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or_else(|| format!("Bad file name: {}", path.display()))?;
    let parent = path.parent().ok_or("No parent path")?;
    let default_out = parent.join(format!("{}.{}", stem, target_ext));

    let current_ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if current_ext == target_ext && path == default_out {
        return Ok(ConvertSingleOutcome {
            lines: vec![format!(
                "Skip (already {}): {}",
                target_ext,
                path.display()
            )],
            skipped: true,
            failed: false,
            failed_path: None,
            cancelled: false,
        });
    }

    let (out_path, used_alt_name) =
        resolve_output_path(parent, stem, target_ext, &path)?;

    let img = open_image_for_convert(&path)?;
    img.save_with_format(&out_path, fmt)
        .map_err(|e| format!("{} — {}", out_path.display(), e))?;

    let mut log = Vec::new();
    if used_alt_name {
        log.push(format!(
            "Name in use ({}); wrote to {}",
            default_out.display(),
            out_path.display()
        ));
    }
    log.push(format!("Wrote {}", out_path.display()));
    if path != out_path {
        fs::remove_file(&path).map_err(|e| format!("Remove {}: {}", path.display(), e))?;
        log.push(format!("Removed {}", path.display()));
    }
    Ok(ConvertSingleOutcome {
        lines: log,
        skipped: false,
        failed: false,
        failed_path: None,
        cancelled: false,
    })
}

fn convert_format_label(fmt: ImageFormat, target_ext: &str) -> String {
    match fmt {
        ImageFormat::Png => "PNG".into(),
        ImageFormat::Jpeg => "JPEG".into(),
        ImageFormat::WebP => "WebP".into(),
        ImageFormat::Bmp => "BMP".into(),
        ImageFormat::Gif => "GIF".into(),
        ImageFormat::Tiff => "TIFF".into(),
        _ => target_ext.to_uppercase(),
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertImagesResult {
    /// Human-readable type, e.g. "PNG", "JPEG".
    pub format_label: String,
    /// File extension used on disk, e.g. "png", "jpg".
    pub extension: String,
    pub converted: u32,
    pub skipped: u32,
    pub failed: u32,
    pub total: u32,
    /// Paths that failed conversion (same order as logged errors).
    pub failed_paths: Vec<String>,
}

#[tauri::command]
pub async fn convert_images(
    app: AppHandle,
    folder: String,
    target_format: String,
    only_source_format: bool,
    source_format: String,
    only_paths: Option<Vec<String>>,
) -> Result<ConvertImagesResult, String> {
    let cancel = app.state::<TaskCancelState>().requested.clone();
    cancel.store(false, Ordering::Relaxed);

    let fmt = target_format_from_str(&target_format)?;
    let target_ext = extension_for_format(fmt);
    let format_label = convert_format_label(fmt, target_ext);
    let mut paths = resolve_image_paths_for_ops(&folder, only_paths)?;

    let mut filter_key: Option<String> = None;
    if only_source_format {
        let want = convert_source_filter_key(&source_format)?;
        let total_in_folder = paths.len();
        paths.retain(|p| path_ext_key(p) == want);
        filter_key = Some(want.clone());
        app.emit(
            "convert-progress",
            ConvertLogLine {
                line: format!(
                    "Only converting .{} → .{}: {} of {} image file(s) in folder.",
                    want,
                    target_ext,
                    paths.len(),
                    total_in_folder
                ),
            },
        )
        .map_err(|e| e.to_string())?;
    }

    if paths.is_empty() {
        emit_task_progress(&app, 100.0);
        let line = match filter_key {
            Some(w) => format!("No .{} files to convert to .{}.", w, target_ext),
            None => "No images to convert.".into(),
        };
        app.emit("convert-progress", ConvertLogLine { line })
            .map_err(|e| e.to_string())?;
        return Ok(ConvertImagesResult {
            format_label,
            extension: target_ext.to_string(),
            converted: 0,
            skipped: 0,
            failed: 0,
            total: 0,
            failed_paths: vec![],
        });
    }

    let total = paths.len() as u32;
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    // Smaller chunks + per-file cancel checks → cancel applies sooner (less in-flight work).
    let chunk = (threads * 2).clamp(4, 24);
    emit_task_progress(&app, 0.0);
    app
        .emit(
            "convert-progress",
            ConvertLogLine {
                line: format!(
                    "Converting {} file(s) using up to {} parallel workers (chunks of ~{})…",
                    total, threads, chunk
                ),
            },
        )
        .map_err(|e| e.to_string())?;

    let mut converted: u32 = 0;
    let mut skipped: u32 = 0;
    let mut failed: u32 = 0;
    let mut failed_paths: Vec<String> = Vec::new();

    let mut start = 0usize;
    while start < paths.len() {
        if task_cancelled(&cancel) {
            emit_task_progress(&app, 100.0);
            return Err("Cancelled.".into());
        }
        let end = (start + chunk).min(paths.len());
        let chunk_paths: Vec<PathBuf> = paths[start..end].to_vec();
        start = end;

        let fmt_chunk = fmt;
        let cancel_chunk = cancel.clone();
        let outcomes: Vec<ConvertSingleOutcome> = tauri::async_runtime::spawn_blocking(move || {
            let mut indexed: Vec<(usize, ConvertSingleOutcome)> = chunk_paths
                .into_iter()
                .enumerate()
                .collect::<Vec<_>>()
                .into_par_iter()
                .map(|(i, path)| {
                    if task_cancelled(&cancel_chunk) {
                        return (
                            i,
                            ConvertSingleOutcome {
                                lines: vec![],
                                skipped: false,
                                failed: false,
                                failed_path: None,
                                cancelled: true,
                            },
                        );
                    }
                    let path_str = path.to_string_lossy().into_owned();
                    let o = match convert_single_image(path, fmt_chunk) {
                        Ok(o) => o,
                        Err(e) => ConvertSingleOutcome {
                            lines: vec![e],
                            skipped: false,
                            failed: true,
                            failed_path: Some(path_str),
                            cancelled: false,
                        },
                    };
                    (i, o)
                })
                .collect::<Vec<(usize, ConvertSingleOutcome)>>();
            indexed.sort_by_key(|(i, _)| *i);
            indexed.into_iter().map(|(_, o)| o).collect::<Vec<ConvertSingleOutcome>>()
        })
        .await
        .map_err(|e| format!("convert chunk task failed: {}", e))?;

        let mut chunk_had_cancel = false;
        for outcome in outcomes {
            if outcome.cancelled {
                chunk_had_cancel = true;
                continue;
            }
            if outcome.failed {
                failed += 1;
                let p = outcome
                    .failed_path
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        outcome.lines.first().and_then(|l| {
                            l.split(" — ")
                                .next()
                                .map(|s| s.trim().to_owned())
                                .filter(|s| !s.is_empty())
                        })
                    });
                if let Some(p) = p {
                    failed_paths.push(p);
                }
            } else if outcome.skipped {
                skipped += 1;
            } else {
                converted += 1;
            }
            for line in outcome.lines {
                app
                    .emit(
                        "convert-progress",
                        ConvertLogLine { line },
                    )
                    .map_err(|e| e.to_string())?;
            }
        }
        if chunk_had_cancel {
            emit_task_progress(&app, 100.0);
            return Err("Cancelled.".into());
        }
        if paths.len() > 0 {
            emit_task_progress(&app, (start as f64 / paths.len() as f64) * 100.0);
        }
    }

    emit_task_progress(&app, 100.0);

    Ok(ConvertImagesResult {
        format_label,
        extension: target_ext.to_string(),
        converted,
        skipped,
        failed,
        total,
        failed_paths,
    })
}

fn format_index(n: u32, padding: u32) -> String {
    if padding == 0 {
        n.to_string()
    } else {
        format!("{:0width$}", n, width = padding as usize)
    }
}

fn rename_images_sync(
    app: &AppHandle,
    cancel: &Arc<AtomicBool>,
    folder: String,
    basename: String,
    start: u32,
    padding: u32,
    only_paths: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    let base = basename.trim();

    let paths = resolve_image_paths_for_ops(&folder, only_paths)?;

    if paths.is_empty() {
        emit_task_progress(app, 100.0);
        return Ok(vec!["No images to rename".into()]);
    }

    let file_count = paths.len() as f64;
    emit_task_progress(app, 0.0);

    let mut log = Vec::new();
    let parent = paths[0].parent().ok_or("No parent path")?;

    // Detect which images have a .txt sidecar
    let txt_exists: Vec<bool> = paths
        .iter()
        .map(|p| p.with_extension("txt").exists())
        .collect();

    let mut tmp_paths = Vec::with_capacity(paths.len());
    let mut tmp_txt_paths: Vec<Option<PathBuf>> = Vec::with_capacity(paths.len());
    for (i, p) in paths.iter().enumerate() {
        if task_cancelled(cancel) {
            emit_task_progress(app, 100.0);
            return Err("Cancelled.".into());
        }
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        tmp_paths.push(parent.join(format!(".__crz_tmp_{:04}.{}", i, ext)));
        if txt_exists[i] {
            tmp_txt_paths.push(Some(parent.join(format!(".__crz_tmp_{:04}.txt", i))));
        } else {
            tmp_txt_paths.push(None);
        }
    }

    // Phase 1: move images (and their txt sidecars) to temp names
    for (i, path) in paths.iter().enumerate() {
        if task_cancelled(cancel) {
            emit_task_progress(app, 100.0);
            return Err(
                "Cancelled (folder may contain .__crz_tmp_* files — fix before renaming again)."
                    .into(),
            );
        }
        if tmp_paths[i].exists() {
            return Err(format!(
                "Temporary name already exists: {}",
                tmp_paths[i].display()
            ));
        }
        fs::rename(path, &tmp_paths[i]).map_err(|e| {
            format!(
                "Rename to temp ({} → {}): {}",
                path.display(),
                tmp_paths[i].display(),
                e
            )
        })?;
        if let Some(ref tmp_txt) = tmp_txt_paths[i] {
            let txt_src = path.with_extension("txt");
            if txt_src.exists() {
                fs::rename(&txt_src, tmp_txt).map_err(|e| {
                    format!("Rename txt to temp ({} → {}): {}", txt_src.display(), tmp_txt.display(), e)
                })?;
            }
        }
        emit_task_progress(app, ((i + 1) as f64 / file_count) * 50.0);
    }

    // Phase 2: move from temp names to final sequential names
    for (i, tmp_path) in tmp_paths.iter().enumerate() {
        if task_cancelled(cancel) {
            emit_task_progress(app, 100.0);
            return Err(
                "Cancelled (folder may be partially renamed — inspect and fix manually).".into(),
            );
        }
        let ext = paths[i]
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let index = start.saturating_add(i as u32);
        let new_name = format!("{}{}.{}", base, format_index(index, padding), ext);
        let dest = parent.join(&new_name);
        if dest.exists() {
            return Err(format!("Target exists: {}", dest.display()));
        }
        fs::rename(tmp_path, &dest).map_err(|e| {
            format!(
                "Rename to final ({} → {}): {}",
                tmp_path.display(),
                dest.display(),
                e
            )
        })?;
        if let Some(ref tmp_txt) = tmp_txt_paths[i] {
            if tmp_txt.exists() {
                let txt_dest = parent.join(format!("{}{}.txt", base, format_index(index, padding)));
                fs::rename(tmp_txt, &txt_dest).map_err(|e| {
                    format!("Rename txt to final ({} → {}): {}", tmp_txt.display(), txt_dest.display(), e)
                })?;
            }
        }
        log.push(format!(
            "{} → {}",
            paths[i].file_name().unwrap().to_string_lossy(),
            dest.file_name().unwrap().to_string_lossy()
        ));
        emit_task_progress(app, 50.0 + ((i + 1) as f64 / file_count) * 50.0);
    }

    Ok(log)
}

#[tauri::command]
pub async fn rename_images(
    app: AppHandle,
    folder: String,
    basename: String,
    start: u32,
    padding: u32,
    only_paths: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    let cancel = app.state::<TaskCancelState>().requested.clone();
    cancel.store(false, Ordering::Relaxed);
    let app_block = app.clone();
    let cancel_block = cancel.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        rename_images_sync(
            &app_block,
            &cancel_block,
            folder,
            basename,
            start,
            padding,
            only_paths,
        )
    })
    .await
    .map_err(|e| format!("rename_images task failed: {}", e))??;
    emit_task_progress(&app, 100.0);
    Ok(result)
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResizeImagesResult {
    pub resized: u32,
    pub skipped: u32,
    pub failed: u32,
    pub total: u32,
    pub failed_paths: Vec<String>,
    pub resized_paths: Vec<String>,
}

struct ResizeSingleOutcome {
    lines: Vec<String>,
    skipped: bool,
    failed: bool,
    failed_path: Option<String>,
    cancelled: bool,
}

fn resize_image_longest_edge(path: &Path, max_longest: u32, cancel: &Arc<AtomicBool>) -> Result<ResizeSingleOutcome, String> {
    if task_cancelled(cancel) {
        return Ok(ResizeSingleOutcome {
            lines: vec![],
            skipped: false,
            failed: false,
            failed_path: None,
            cancelled: true,
        });
    }
    if max_longest < 1 {
        return Err("Max longest side must be at least 1 pixel.".into());
    }
    let (w0, h0) = image_dimensions(path).map_err(|e| format!("{} — {}", path.display(), e))?;
    let longest0 = w0.max(h0);
    if longest0 <= max_longest {
        return Ok(ResizeSingleOutcome {
            lines: vec![format!(
                "Skip (already ≤ {} px longest side): {}",
                max_longest,
                path.file_name().map(|s| s.to_string_lossy()).unwrap_or_default()
            )],
            skipped: true,
            failed: false,
            failed_path: None,
            cancelled: false,
        });
    }
    let scale = max_longest as f64 / longest0 as f64;
    let w = ((w0 as f64 * scale).round() as u32).max(1);
    let h = ((h0 as f64 * scale).round() as u32).max(1);

    let img = open_image_for_convert(path)?;
    let resized = img.resize(w, h, FilterType::Lanczos3);
    let parent = path.parent().ok_or("No parent path")?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| format!("Bad file name: {}", path.display()))?;
    let work = parent.join(format!("__crz_resizing__{name}"));
    if work.exists() {
        let _ = fs::remove_file(&work);
    }
    resized
        .save(&work)
        .map_err(|e| format!("{} — {}", work.display(), e))?;
    fs::remove_file(path).map_err(|e| format!("remove {}: {}", path.display(), e))?;
    fs::rename(&work, path)
        .map_err(|e| format!("replace {}: {}", path.display(), e))?;
    Ok(ResizeSingleOutcome {
        lines: vec![format!("Resized {} → {}×{} px", name, w, h)],
        skipped: false,
        failed: false,
        failed_path: None,
        cancelled: false,
    })
}

#[tauri::command]
pub async fn resize_images(
    app: AppHandle,
    folder: String,
    max_longest_side_px: u32,
    only_paths: Option<Vec<String>>,
) -> Result<ResizeImagesResult, String> {
    let cancel = app.state::<TaskCancelState>().requested.clone();
    cancel.store(false, Ordering::Relaxed);
    let paths = resolve_image_paths_for_ops(&folder, only_paths)?;
    if paths.is_empty() {
        emit_task_progress(&app, 100.0);
        return Ok(ResizeImagesResult {
            resized: 0,
            skipped: 0,
            failed: 0,
            total: 0,
            failed_paths: vec![],
            resized_paths: vec![],
        });
    }
    let total = paths.len() as u32;
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let chunk = (threads * 2).clamp(4, 24);
    emit_task_progress(&app, 0.0);
    app
        .emit(
            "convert-progress",
            ConvertLogLine {
                line: format!(
                    "Resizing to max longest side {} px ({} file(s), chunks of ~{})…",
                    max_longest_side_px, total, chunk
                ),
            },
        )
        .map_err(|e| e.to_string())?;
    let mut resized: u32 = 0;
    let mut skipped: u32 = 0;
    let mut failed: u32 = 0;
    let mut failed_paths: Vec<String> = Vec::new();
    let mut resized_paths: Vec<String> = Vec::new();
    let mut start = 0usize;
    while start < paths.len() {
        if task_cancelled(&cancel) {
            emit_task_progress(&app, 100.0);
            return Err("Cancelled.".into());
        }
        let end = (start + chunk).min(paths.len());
        let chunk_paths: Vec<PathBuf> = paths[start..end].to_vec();
        start = end;
        let cancel_chunk = cancel.clone();
        let max_px = max_longest_side_px;
        let outcomes: Vec<(String, Result<ResizeSingleOutcome, String>)> =
            tauri::async_runtime::spawn_blocking(move || {
                chunk_paths
                    .into_par_iter()
                    .map(|path| {
                        let path_str = path.to_string_lossy().into_owned();
                        let res = if task_cancelled(&cancel_chunk) {
                            Ok(ResizeSingleOutcome {
                                lines: vec![],
                                skipped: false,
                                failed: false,
                                failed_path: None,
                                cancelled: true,
                            })
                        } else {
                            resize_image_longest_edge(&path, max_px, &cancel_chunk)
                        };
                        (path_str, res)
                    })
                    .collect()
            })
            .await
            .map_err(|e| format!("resize chunk task failed: {}", e))?;
        for (path_str, o) in outcomes {
            match o {
                Ok(outcome) => {
                    if outcome.cancelled {
                        emit_task_progress(&app, 100.0);
                        return Err("Cancelled.".into());
                    }
                    if outcome.failed {
                        failed += 1;
                        if let Some(p) = outcome.failed_path.filter(|s| !s.is_empty()) {
                            failed_paths.push(p);
                        }
                    } else if outcome.skipped {
                        skipped += 1;
                    } else {
                        resized += 1;
                        resized_paths.push(path_str.clone());
                    }
                    for line in outcome.lines {
                        app
                            .emit("convert-progress", ConvertLogLine { line })
                            .map_err(|e| e.to_string())?;
                    }
                }
                Err(e) => {
                    failed += 1;
                    if !path_str.is_empty() {
                        failed_paths.push(path_str);
                    }
                    app
                        .emit("convert-progress", ConvertLogLine { line: e })
                        .map_err(|e2| e2.to_string())?;
                }
            }
        }
        if paths.len() > 0 {
            emit_task_progress(
                &app,
                (start as f64 / paths.len() as f64) * 100.0,
            );
        }
    }
    emit_task_progress(&app, 100.0);
    Ok(ResizeImagesResult {
        resized,
        skipped,
        failed,
        total,
        failed_paths,
        resized_paths,
    })
}

fn normalize_ext_for_compare(ext: &str) -> String {
    match ext.to_ascii_lowercase().as_str() {
        "jpeg" | "jpe" => "jpg".into(),
        "tif" => "tiff".into(),
        s => s.to_string(),
    }
}

fn path_ext_key(path: &Path) -> String {
    let raw = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    normalize_ext_for_compare(&raw)
}

fn convert_source_filter_key(source_format: &str) -> Result<String, String> {
    let fmt = target_format_from_str(source_format)?;
    let ext = extension_for_format(fmt);
    Ok(normalize_ext_for_compare(ext))
}

/// SI units (1000): normal decimal kB / MB / GB for display.
fn fmt_bytes(n: u64) -> String {
    const K: u64 = 1000;
    const M: u64 = K * 1000;
    const G: u64 = M * 1000;
    if n >= G {
        format!("{:.2} GB", n as f64 / G as f64)
    } else if n >= M {
        format!("{:.2} MB", n as f64 / M as f64)
    } else if n >= K {
        format!("{:.2} kB", n as f64 / K as f64)
    } else {
        format!("{} B", n)
    }
}

/// Parse stem as `basename` + index with the same rules as `format_index` / rename.
fn parse_index_from_stem(stem: &str, base: &str, padding: u32) -> Option<u32> {
    if !stem.starts_with(base) {
        return None;
    }
    let num_part = &stem[base.len()..];
    if num_part.is_empty() {
        return None;
    }
    if padding > 0 {
        if num_part.len() != padding as usize {
            return None;
        }
        if !num_part.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        num_part.parse().ok()
    } else if num_part.chars().all(|c| c.is_ascii_digit()) {
        num_part.parse().ok()
    } else {
        None
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckImagesResult {
    pub lines: Vec<String>,
    /// All images share one extension group (after jpg/jpeg/tif normalize).
    pub formats_match: bool,
    /// Sequential names OK: every file matches the pattern, no duplicate indices, no gaps in range.
    pub names_match: bool,
    /// No file exceeds `max_file_size_bytes` when that check runs (vacuously true if not run).
    pub size_ok: bool,
    /// Longest-side check passed when that check runs (no violating images and no dimension read errors).
    pub dimensions_ok: bool,
    /// Full decode succeeded for every file when that check runs (vacuously true if not run).
    pub decode_ok: bool,
    /// Whether the format/extension check ran (if false, `formats_match` is vacuously true).
    pub ran_format_check: bool,
    /// Whether the basename + padding sequence check ran (if false, `names_match` is vacuously true).
    pub ran_sequence_check: bool,
    /// Whether the max file size check ran.
    pub ran_size_check: bool,
    /// Whether the max longest-side (pixels) check ran.
    pub ran_dimension_check: bool,
    /// Whether the corrupted / full-decode check ran.
    pub ran_corrupt_check: bool,
    /// No visually similar pairs (perceptual hash) when that check runs.
    pub duplicates_ok: bool,
    /// Whether the visual duplicate check ran.
    pub ran_duplicates_check: bool,
    /// Full paths to remove to drop duplicates (one keeper per group: first file name, case-insensitive sort).
    pub visual_duplicate_paths_to_delete: Vec<String>,
    /// Full paths per duplicate group (same order as log "Group N" sections), for UI thumbnails.
    pub visual_duplicate_groups: Vec<Vec<String>>,
}

fn check_images_sync(
    app: &AppHandle,
    cancel: &Arc<AtomicBool>,
    folder: String,
    basename: String,
    padding: u32,
    check_formats: bool,
    check_sequence: bool,
    check_max_file_size: bool,
    max_file_size_bytes: u64,
    check_max_longest_side: bool,
    max_longest_side_px: u32,
    longest_side_exceeds_threshold: bool,
    check_corrupt: bool,
    check_duplicates: bool,
    only_paths: Option<Vec<String>>,
) -> Result<CheckImagesResult, String> {
    if !check_formats
        && !check_sequence
        && !check_max_file_size
        && !check_max_longest_side
        && !check_corrupt
        && !check_duplicates
    {
        return Err("No checks selected".into());
    }
    if check_sequence && padding > 12 {
        return Err("Padding must be 0 to 12".into());
    }
    if check_max_file_size && max_file_size_bytes == 0 {
        return Err("Max file size must be greater than 0 when that check is enabled".into());
    }
    if check_max_longest_side && max_longest_side_px == 0 {
        return Err("Longest-side limit must be at least 1 pixel when that check is enabled".into());
    }

    let base = basename.trim();
    let restrict_to_selection = only_paths.is_some();
    let paths = resolve_image_paths_for_ops(&folder, only_paths)?;

    let mut lines: Vec<String> = Vec::new();
    let mut duplicates_ok = true;
    let mut ran_duplicates_check = false;
    let mut visual_duplicate_paths_to_delete: Vec<String> = Vec::new();
    let mut visual_duplicate_groups: Vec<Vec<String>> = Vec::new();

    if paths.is_empty() {
        lines.push("No image files in folder.".into());
        emit_task_progress(app, 100.0);
        return Ok(CheckImagesResult {
            lines,
            formats_match: true,
            names_match: if check_sequence { false } else { true },
            size_ok: true,
            dimensions_ok: true,
            decode_ok: true,
            ran_format_check: check_formats,
            ran_sequence_check: check_sequence,
            ran_size_check: check_max_file_size,
            ran_dimension_check: check_max_longest_side,
            ran_corrupt_check: check_corrupt,
            duplicates_ok: true,
            ran_duplicates_check: check_duplicates,
            visual_duplicate_paths_to_delete: Vec::new(),
            visual_duplicate_groups: Vec::new(),
        });
    }

    let file_count = paths.len() as f64;
    let pair_count = if paths.len() > 1 {
        (paths.len() * (paths.len() - 1) / 2) as f64
    } else {
        0.0
    };
    let w_format = if check_formats { 1.0 } else { 0.0 };
    let w_size = if check_max_file_size { file_count } else { 0.0 };
    let w_dim = if check_max_longest_side { file_count } else { 0.0 };
    let w_corrupt = if check_corrupt { file_count } else { 0.0 };
    let w_dup_hash = if check_duplicates { file_count } else { 0.0 };
    let w_dup_pairs = if check_duplicates && pair_count > 0.0 {
        pair_count
    } else {
        0.0
    };
    let w_seq = if check_sequence { file_count } else { 0.0 };
    let total_w = (w_format
        + w_size
        + w_dim
        + w_corrupt
        + w_dup_hash
        + w_dup_pairs
        + w_seq)
        .max(1.0);
    let mut done_units = 0.0;
    emit_task_progress(app, 0.0);
    emit_check_progress(
        app,
        if restrict_to_selection {
            format!("Starting check — {} selected image file(s).", paths.len())
        } else {
            format!("Starting check — {} image file(s) in folder.", paths.len())
        },
    );

    let mut formats_match = true;
    if check_formats {
        if task_cancelled(cancel) {
            emit_task_progress(app, 100.0);
            return Err("Cancelled.".into());
        }
        emit_check_progress(app, "Checking file extensions…");
        let mut ext_counts: HashMap<String, usize> = HashMap::new();
        for p in &paths {
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let key = normalize_ext_for_compare(&ext);
            *ext_counts.entry(key).or_insert(0) += 1;
        }
        if ext_counts.len() > 1 {
            lines.push("Mixed image extensions (not all the same format):".into());
            let mut pairs: Vec<_> = ext_counts.iter().collect();
            pairs.sort_by(|a, b| b.1.cmp(a.1));
            for (e, n) in pairs {
                lines.push(format!("  · {} → {} file(s)", e, n));
            }
        } else {
            let only = ext_counts.keys().next().map(|s| s.as_str()).unwrap_or("?");
            lines.push(format!("All images use the same extension ({}).", only));
        }
        formats_match = ext_counts.len() == 1;
        done_units += w_format;
        emit_task_progress(app, (done_units / total_w) * 100.0);
    }

    let mut size_ok = true;
    if check_max_file_size {
        if task_cancelled(cancel) {
            emit_task_progress(app, 100.0);
            return Err("Cancelled.".into());
        }
        emit_check_progress(
            app,
            format!(
                "Checking file sizes in parallel (max {} per file)…",
                fmt_bytes(max_file_size_bytes)
            ),
        );
        if !lines.is_empty() {
            lines.push(String::new());
        }
        lines.push(format!(
            "File size check (max {} per file):",
            fmt_bytes(max_file_size_bytes)
        ));
        if task_cancelled(cancel) {
            emit_task_progress(app, 100.0);
            return Err("Cancelled.".into());
        }
        let mut meta_rows: Vec<(usize, PathBuf, std::io::Result<fs::Metadata>)> = paths
            .par_iter()
            .enumerate()
            .map(|(i, p)| (i, p.clone(), fs::metadata(p)))
            .collect();
        meta_rows.sort_by_key(|(i, _, _)| *i);
        let mut too_large: Vec<(PathBuf, u64)> = Vec::new();
        for (i, p, meta) in meta_rows {
            if task_cancelled(cancel) {
                emit_task_progress(app, 100.0);
                return Err("Cancelled.".into());
            }
            let len = meta
                .map_err(|e| format!("{} — {}", p.display(), e))?
                .len();
            if len > max_file_size_bytes {
                too_large.push((p.clone(), len));
            }
            emit_check_file_phase(app, "size", i, paths.len(), &p);
            emit_task_progress(
                app,
                ((done_units + (i as f64 + 1.0) / file_count * w_size) / total_w) * 100.0,
            );
        }
        too_large.sort_by(|a, b| b.1.cmp(&a.1));
        if too_large.is_empty() {
            lines.push(format!(
                "All {} image file(s) are within the size limit.",
                paths.len()
            ));
        } else {
            lines.push(format!(
                "{} file(s) exceed the limit:",
                too_large.len()
            ));
            for (p, sz) in too_large.iter().take(60) {
                lines.push(format!(
                    "  · {} — {}",
                    p.file_name().unwrap().to_string_lossy(),
                    fmt_bytes(*sz)
                ));
            }
            if too_large.len() > 60 {
                lines.push(format!("  · … and {} more", too_large.len() - 60));
            }
        }
        size_ok = too_large.is_empty();
        done_units += w_size;
    }

    let mut dimensions_ok = true;
    if check_max_longest_side {
        let dim_progress_msg = if longest_side_exceeds_threshold {
            format!(
                "Reading dimensions from headers in parallel (max longest side {} px)…",
                max_longest_side_px
            )
        } else {
            format!(
                "Reading dimensions from headers in parallel (min longest side {} px)…",
                max_longest_side_px
            )
        };
        emit_check_progress(app, dim_progress_msg);
        if !lines.is_empty() {
            lines.push(String::new());
        }
        let dim_header = if longest_side_exceeds_threshold {
            format!("Longest-side check (larger than {} px):", max_longest_side_px)
        } else {
            format!("Longest-side check (smaller than {} px):", max_longest_side_px)
        };
        lines.push(dim_header);
        if task_cancelled(cancel) {
            emit_task_progress(app, 100.0);
            return Err("Cancelled.".into());
        }
        let mut dim_rows: Vec<(usize, Result<(u32, u32), image::ImageError>)> = paths
            .par_iter()
            .enumerate()
            .map(|(i, p)| (i, image_dimensions(p)))
            .collect();
        dim_rows.sort_by_key(|(i, _)| *i);
        let mut bad_dimensions: Vec<(PathBuf, u32, u32, u32)> = Vec::new();
        let mut read_errors: Vec<(PathBuf, String)> = Vec::new();
        for (i, dim_res) in dim_rows {
            if task_cancelled(cancel) {
                emit_task_progress(app, 100.0);
                return Err("Cancelled.".into());
            }
            let p = &paths[i];
            match dim_res {
                Ok((w, h)) => {
                    let longest = w.max(h);
                    let violates = if longest_side_exceeds_threshold {
                        longest > max_longest_side_px
                    } else {
                        longest < max_longest_side_px
                    };
                    if violates {
                        bad_dimensions.push((p.clone(), w, h, longest));
                    }
                }
                Err(e) => read_errors.push((p.clone(), e.to_string())),
            }
            emit_check_file_phase(app, "dimensions", i, paths.len(), p);
            emit_task_progress(
                app,
                ((done_units + (i as f64 + 1.0) / file_count * w_dim) / total_w) * 100.0,
            );
        }
        if longest_side_exceeds_threshold {
            bad_dimensions.sort_by(|a, b| b.3.cmp(&a.3));
        } else {
            bad_dimensions.sort_by(|a, b| a.3.cmp(&b.3));
        }
        if bad_dimensions.is_empty() && read_errors.is_empty() {
            let ok_line = if longest_side_exceeds_threshold {
                format!(
                    "All {} image file(s) are within the longest-side limit (≤ {} px).",
                    paths.len(),
                    max_longest_side_px
                )
            } else {
                format!(
                    "All {} image file(s) meet the longest-side minimum (≥ {} px).",
                    paths.len(),
                    max_longest_side_px
                )
            };
            lines.push(ok_line);
        } else {
            if !bad_dimensions.is_empty() {
                let bad_title = if longest_side_exceeds_threshold {
                    format!(
                        "{} file(s) are larger than {} px on the longest side:",
                        bad_dimensions.len(),
                        max_longest_side_px
                    )
                } else {
                    format!(
                        "{} file(s) are smaller than {} px on the longest side:",
                        bad_dimensions.len(),
                        max_longest_side_px
                    )
                };
                lines.push(bad_title);
                for (p, w, h, longest) in bad_dimensions.iter().take(60) {
                    lines.push(format!(
                        "  · {} — {}×{} px (longest {})",
                        p.file_name().unwrap().to_string_lossy(),
                        w,
                        h,
                        longest
                    ));
                }
                if bad_dimensions.len() > 60 {
                    lines.push(format!("  · … and {} more", bad_dimensions.len() - 60));
                }
            }
            if !read_errors.is_empty() {
                if !bad_dimensions.is_empty() {
                    lines.push(String::new());
                }
                lines.push(format!(
                    "Could not read dimensions for {} file(s):",
                    read_errors.len()
                ));
                for (p, err) in read_errors.iter().take(25) {
                    lines.push(format!(
                        "  · {} — {}",
                        p.file_name().unwrap().to_string_lossy(),
                        err
                    ));
                }
                if read_errors.len() > 25 {
                    lines.push(format!("  · … and {} more", read_errors.len() - 25));
                }
            }
        }
        dimensions_ok = bad_dimensions.is_empty() && read_errors.is_empty();
        done_units += w_dim;
    }

    let mut decode_ok = true;
    if check_corrupt {
        let chunk_sz = check_parallel_chunk_size();
        emit_check_progress(
            app,
            format!(
                "Decoding every file in parallel batches of ~{} (corrupt check)…",
                chunk_sz
            ),
        );
        if !lines.is_empty() {
            lines.push(String::new());
        }
        lines.push("Corrupted / unreadable check (full decode):".into());
        if task_cancelled(cancel) {
            emit_task_progress(app, 100.0);
            return Err("Cancelled.".into());
        }
        let mut bad: Vec<(PathBuf, String)> = Vec::new();
        let mut start = 0usize;
        while start < paths.len() {
            if task_cancelled(cancel) {
                emit_task_progress(app, 100.0);
                return Err("Cancelled.".into());
            }
            let end = (start + chunk_sz).min(paths.len());
            let batch_bad: Vec<(PathBuf, String)> = paths[start..end]
                .par_iter()
                .filter_map(|p| match image::open(p) {
                    Err(e) => Some((p.clone(), e.to_string())),
                    Ok(_) => None,
                })
                .collect();
            bad.extend(batch_bad);
            emit_check_progress(
                app,
                format!(
                    "[decode] batch {}–{} of {} (parallel)",
                    start + 1,
                    end,
                    paths.len()
                ),
            );
            emit_task_progress(
                app,
                ((done_units + (end as f64) / file_count * w_corrupt) / total_w) * 100.0,
            );
            start = end;
        }
        bad.sort_by(|a, b| {
            a.0.file_name()
                .unwrap_or_default()
                .cmp(b.0.file_name().unwrap_or_default())
        });
        if bad.is_empty() {
            lines.push(format!(
                "All {} file(s) decoded successfully.",
                paths.len()
            ));
        } else {
            lines.push(format!("{} file(s) failed to decode:", bad.len()));
            for (p, err) in bad.iter().take(60) {
                lines.push(format!(
                    "  · {} — {}",
                    p.file_name().unwrap().to_string_lossy(),
                    err
                ));
            }
            if bad.len() > 60 {
                lines.push(format!("  · … and {} more", bad.len() - 60));
            }
        }
        decode_ok = bad.is_empty();
        done_units += w_corrupt;
    }

    if check_duplicates {
        ran_duplicates_check = true;
        if !lines.is_empty() {
            lines.push(String::new());
        }
        lines.push(format!(
            "Visual duplicate check (64-bit dHash; Hamming distance ≤ {} counts as similar):",
            DUP_DHASH_MAX_HAMMING
        ));
        if task_cancelled(cancel) {
            emit_task_progress(app, 100.0);
            return Err("Cancelled.".into());
        }

        let n_paths = paths.len();
        let fp_chunk = check_parallel_chunk_size();
        emit_check_progress(
            app,
            format!(
                "Fingerprinting images in parallel (batches of ~{})…",
                fp_chunk
            ),
        );
        let mut hashes: Vec<Option<u64>> = vec![None; n_paths];
        let mut hash_errors: Vec<(PathBuf, String)> = Vec::new();
        let mut fp_start = 0usize;
        while fp_start < n_paths {
            if task_cancelled(cancel) {
                emit_task_progress(app, 100.0);
                return Err("Cancelled.".into());
            }
            let fp_end = (fp_start + fp_chunk).min(n_paths);
            let batch: Vec<(usize, Result<u64, String>)> = paths[fp_start..fp_end]
                .par_iter()
                .enumerate()
                .map(|(k, p)| {
                    let i = fp_start + k;
                    match open_image_for_convert(p) {
                        Ok(img) => (i, Ok(perceptual_dhash_64(&img))),
                        Err(e) => (i, Err(e)),
                    }
                })
                .collect();
            for (i, res) in batch {
                match res {
                    Ok(h) => hashes[i] = Some(h),
                    Err(e) => hash_errors.push((paths[i].clone(), e)),
                }
            }
            emit_check_progress(
                app,
                format!(
                    "[fingerprint] batch {}–{} of {} (parallel)",
                    fp_start + 1,
                    fp_end,
                    n_paths
                ),
            );
            emit_task_progress(
                app,
                ((done_units + (fp_end as f64) / file_count * w_dup_hash) / total_w) * 100.0,
            );
            fp_start = fp_end;
        }
        done_units += w_dup_hash;

        if !hash_errors.is_empty() {
            lines.push(format!(
                "Could not fingerprint {} file(s) for duplicate detection:",
                hash_errors.len()
            ));
            for (p, err) in hash_errors.iter().take(40) {
                lines.push(format!(
                    "  · {} — {}",
                    p.file_name().unwrap().to_string_lossy(),
                    err
                ));
            }
            if hash_errors.len() > 40 {
                lines.push(format!("  · … and {} more", hash_errors.len() - 40));
            }
        }

        let mut dsu = DuplicateDsu::new(n_paths);
        let total_pairs: u64 = if n_paths > 1 {
            (n_paths as u64) * ((n_paths - 1) as u64) / 2
        } else {
            0
        };
        if total_pairs > 0 {
            emit_check_progress(
                app,
                format!(
                    "Scanning {:.0} fingerprint pairs in parallel (Hamming ≤ {})…",
                    total_pairs as f64,
                    DUP_DHASH_MAX_HAMMING
                ),
            );
        }
        let hashes_ref: &[Option<u64>] = &hashes;
        let edges: Vec<(usize, usize)> = if n_paths > 1 {
            (0..n_paths)
                .into_par_iter()
                .flat_map(|i| {
                    ((i + 1)..n_paths)
                        .filter(|&j| {
                            match (hashes_ref[i], hashes_ref[j]) {
                                (Some(hi), Some(hj)) => {
                                    (hi ^ hj).count_ones() <= DUP_DHASH_MAX_HAMMING
                                }
                                _ => false,
                            }
                        })
                        .map(move |j| (i, j))
                        .collect::<Vec<_>>()
                })
                .collect()
        } else {
            Vec::new()
        };
        if task_cancelled(cancel) {
            emit_task_progress(app, 100.0);
            return Err("Cancelled.".into());
        }
        emit_check_progress(
            app,
            format!(
                "[compare] {} similar pair(s) found (of {:.0} possible); merging groups…",
                edges.len(),
                total_pairs as f64
            ),
        );
        for (i, j) in &edges {
            dsu.union(*i, *j);
        }
        done_units += w_dup_pairs;
        emit_task_progress(app, (done_units / total_w) * 100.0);

        let mut group_map: HashMap<usize, Vec<usize>> = HashMap::new();
        for i in 0..n_paths {
            if hashes[i].is_none() {
                continue;
            }
            let r = dsu.find(i);
            group_map.entry(r).or_default().push(i);
        }

        let mut dup_groups: Vec<Vec<usize>> = group_map
            .into_values()
            .filter(|g| g.len() > 1)
            .collect();
        for g in &mut dup_groups {
            g.sort_by_key(|&idx| {
                paths[idx]
                    .file_name()
                    .unwrap_or_default()
                    .to_ascii_lowercase()
            });
        }
        dup_groups.sort_by_key(|g| {
            paths[g[0]]
                .file_name()
                .unwrap_or_default()
                .to_ascii_lowercase()
        });

        duplicates_ok = hash_errors.is_empty() && dup_groups.is_empty();

        if n_paths < 2 {
            if hash_errors.is_empty() {
                lines.push("Only one image in folder — nothing to compare.".into());
            }
        } else if dup_groups.is_empty() && hash_errors.is_empty() {
            lines.push(format!(
                "No visually similar pairs (Hamming ≤ {}) among {} image(s).",
                DUP_DHASH_MAX_HAMMING,
                n_paths
            ));
        } else if !dup_groups.is_empty() {
            lines.push(format!(
                "{} group(s) of visually similar image(s):",
                dup_groups.len()
            ));
            for (gi, group) in dup_groups.iter().enumerate() {
                lines.push(format!("  Group {}:", gi + 1));
                for &idx in group {
                    lines.push(format!(
                        "    · {}",
                        paths[idx].file_name().unwrap().to_string_lossy()
                    ));
                }
                visual_duplicate_groups.push(
                    group
                        .iter()
                        .map(|&idx| paths[idx].to_string_lossy().into_owned())
                        .collect(),
                );
            }
            for group in &dup_groups {
                for &idx in group.iter().skip(1) {
                    visual_duplicate_paths_to_delete
                        .push(paths[idx].to_string_lossy().into_owned());
                }
            }
        }

        emit_task_progress(app, (done_units / total_w) * 100.0);
    }

    let mut names_match = true;
    if check_sequence {
        if !lines.is_empty() {
            lines.push(String::new());
        }
        lines.push(format!(
            "Sequence check (basename {:?}, padding {}):",
            if base.is_empty() { "(none)" } else { base },
            padding
        ));

        if task_cancelled(cancel) {
            emit_task_progress(app, 100.0);
            return Err("Cancelled.".into());
        }

        emit_check_progress(app, "Checking sequential filenames…");

        let mut by_index: HashMap<u32, Vec<String>> = HashMap::new();
        let mut unmatched: Vec<String> = Vec::new();

        for (i, p) in paths.iter().enumerate() {
            if task_cancelled(cancel) {
                emit_task_progress(app, 100.0);
                return Err("Cancelled.".into());
            }
            let stem = match p.file_stem().and_then(|s| s.to_str()) {
                Some(s) => s.to_string(),
                None => {
                    unmatched.push(p.file_name().unwrap().to_string_lossy().into_owned());
                    continue;
                }
            };
            match parse_index_from_stem(&stem, base, padding) {
                Some(index) => {
                    by_index
                        .entry(index)
                        .or_default()
                        .push(p.file_name().unwrap().to_string_lossy().into_owned());
                }
                None => unmatched.push(p.file_name().unwrap().to_string_lossy().into_owned()),
            }
            emit_check_file_phase(app, "sequence", i, paths.len(), p);
            emit_task_progress(
                app,
                ((done_units + (i as f64 + 1.0) / file_count * w_seq) / total_w) * 100.0,
            );
        }

        if !unmatched.is_empty() {
            lines.push(format!(
                "Files that do not match basename + number pattern ({}):",
                unmatched.len()
            ));
            for u in unmatched.iter().take(40) {
                lines.push(format!("  · {}", u));
            }
            if unmatched.len() > 40 {
                lines.push(format!("  · … and {} more", unmatched.len() - 40));
            }
            lines.push(String::new());
        }

        let indices: Vec<u32> = by_index.keys().copied().collect();
        if indices.is_empty() {
            lines.push("No files matched the sequential naming pattern.".into());
            done_units += w_seq;
            emit_task_progress(app, (done_units / total_w) * 100.0);
            return Ok(CheckImagesResult {
                lines,
                formats_match: if check_formats { formats_match } else { true },
                names_match: false,
                size_ok: if check_max_file_size { size_ok } else { true },
                dimensions_ok: if check_max_longest_side { dimensions_ok } else { true },
                decode_ok: if check_corrupt { decode_ok } else { true },
                ran_format_check: check_formats,
                ran_sequence_check: check_sequence,
                ran_size_check: check_max_file_size,
                ran_dimension_check: check_max_longest_side,
                ran_corrupt_check: check_corrupt,
                duplicates_ok: if check_duplicates { duplicates_ok } else { true },
                ran_duplicates_check,
                visual_duplicate_paths_to_delete,
                visual_duplicate_groups,
            });
        }

        let mut dup_entries: Vec<_> = by_index
            .iter()
            .filter(|(_, names)| names.len() > 1)
            .collect();
        dup_entries.sort_by_key(|(n, _)| **n);
        let has_duplicates = !dup_entries.is_empty();
        if task_cancelled(cancel) {
            emit_task_progress(app, 100.0);
            return Err("Cancelled.".into());
        }
        if has_duplicates {
            lines.push("Duplicate indices:".into());
            for (n, names) in dup_entries {
                lines.push(format!("  · index {}: {}", n, names.join(", ")));
            }
            lines.push(String::new());
        }

        let min_n = *indices.iter().min().unwrap();
        let max_n = *indices.iter().max().unwrap();
        let present: HashSet<u32> = by_index.keys().copied().collect();
        let matched_files: usize = by_index.values().map(|v| v.len()).sum();
        let mut missing: Vec<u32> = Vec::new();
        for n in min_n..=max_n {
            if !present.contains(&n) {
                missing.push(n);
            }
        }

        lines.push(format!(
            "Found indices {} … {} ({} file(s) matched the pattern, {} unique index(es)).",
            min_n,
            max_n,
            matched_files,
            present.len()
        ));

        if missing.is_empty() {
            lines.push("No gaps in that range — sequence is complete.".into());
        } else {
            lines.push(format!(
                "Missing {} file(s) in range {}–{}:",
                missing.len(),
                min_n,
                max_n
            ));
            let formatted: Vec<String> = missing
                .iter()
                .map(|n| {
                    let idx = format_index(*n, padding);
                    if base.is_empty() {
                        format!("{}", idx)
                    } else {
                        format!("{}{}", base, idx)
                    }
                })
                .collect();
            let per_line = 20;
            for group in formatted.chunks(per_line) {
                lines.push(format!("  · {}", group.join(", ")));
            }
        }

        names_match = unmatched.is_empty() && !has_duplicates && missing.is_empty();
        done_units += w_seq;
        emit_task_progress(app, (done_units / total_w) * 100.0);
    }

    Ok(CheckImagesResult {
        lines,
        formats_match: if check_formats { formats_match } else { true },
        names_match: if check_sequence { names_match } else { true },
        size_ok: if check_max_file_size { size_ok } else { true },
        dimensions_ok: if check_max_longest_side { dimensions_ok } else { true },
        decode_ok: if check_corrupt { decode_ok } else { true },
        ran_format_check: check_formats,
        ran_sequence_check: check_sequence,
        ran_size_check: check_max_file_size,
        ran_dimension_check: check_max_longest_side,
        ran_corrupt_check: check_corrupt,
        duplicates_ok: if check_duplicates { duplicates_ok } else { true },
        ran_duplicates_check,
        visual_duplicate_paths_to_delete,
        visual_duplicate_groups,
    })
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteFilesResult {
    pub deleted: u32,
    pub failed: Vec<String>,
}

/// Crops `path` to the pixel rectangle (x, y, width, height) and overwrites the
/// file in its original format. Writes to a temp file first, then replaces, so a
/// failure can't corrupt the original.
#[tauri::command]
pub fn crop_image(path: String, x: u32, y: u32, width: u32, height: u32) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.is_file() {
        return Err(format!("Not a file: {}", path));
    }
    if !is_image_file(p) {
        return Err(format!("Not a supported image file: {}", path));
    }
    if width == 0 || height == 0 {
        return Err("Crop size must be at least 1×1 px.".into());
    }
    let img = open_image_for_convert(p)?;
    let (iw, ih) = (img.width(), img.height());
    if x >= iw || y >= ih {
        return Err("Crop origin is outside the image.".into());
    }
    let cw = width.min(iw - x);
    let ch = height.min(ih - y);
    let cropped = img.crop_imm(x, y, cw, ch);

    let fmt = ImageFormat::from_path(p).map_err(|e| format!("{} — {}", path, e))?;
    let parent = p.parent().ok_or("No parent path")?;
    let name = p
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| format!("Bad file name: {}", path))?;
    let tmp = parent.join(format!("__crz_cropping__{name}"));
    if tmp.exists() {
        let _ = fs::remove_file(&tmp);
    }
    cropped
        .save_with_format(&tmp, fmt)
        .map_err(|e| format!("{} — {}", tmp.display(), e))?;
    fs::remove_file(p).map_err(|e| format!("remove {}: {}", p.display(), e))?;
    fs::rename(&tmp, p).map_err(|e| format!("replace {}: {}", p.display(), e))?;
    Ok(())
}

#[tauri::command]
pub fn transform_image(path: String, op: String) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.is_file() {
        return Err(format!("Not a file: {}", path));
    }
    if !is_image_file(p) {
        return Err(format!("Not a supported image file: {}", path));
    }
    let img = open_image_for_convert(p)?;
    let transformed = match op.as_str() {
        "flip_h" => img.fliph(),
        "flip_v" => img.flipv(),
        "rotate_cw" => img.rotate90(),
        "rotate_ccw" => img.rotate270(),
        _ => return Err(format!("Unsupported transform operation: {}", op)),
    };

    let fmt = ImageFormat::from_path(p).map_err(|e| format!("{} — {}", path, e))?;
    let parent = p.parent().ok_or("No parent path")?;
    let name = p
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| format!("Bad file name: {}", path))?;
    let tmp = parent.join(format!("__crz_transforming__{name}"));
    if tmp.exists() {
        let _ = fs::remove_file(&tmp);
    }
    transformed
        .save_with_format(&tmp, fmt)
        .map_err(|e| format!("{} — {}", tmp.display(), e))?;

    if let Ok(meta) = fs::metadata(p) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = fs::set_permissions(p, perms);
        }
    }

    if let Err(e) = fs::remove_file(p) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("remove {}: {}", p.display(), e));
    }
    if let Err(e) = fs::rename(&tmp, p) {
        return Err(format!("replace {}: {}", p.display(), e));
    }
    Ok(())
}

#[cfg(test)]
mod transform_image_tests {
    use super::transform_image;
    use image::{Rgb, RgbImage};
    use std::fs;

    #[test]
    fn flips_and_rotates_pixels_in_place() {
        let dir = std::env::temp_dir().join(format!(
            "crz-imagekit-transform-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("sample.png");

        // 2x3 image with distinct top-left (red) and bottom-right (blue)
        let mut img = RgbImage::from_pixel(2, 3, Rgb([0, 0, 0]));
        img.put_pixel(0, 0, Rgb([255, 0, 0]));
        img.put_pixel(1, 2, Rgb([0, 0, 255]));
        img.save(&path).unwrap();

        let p_str = path.to_string_lossy().into_owned();

        // Flip horizontally: (0,0) red -> (1,0)
        transform_image(p_str.clone(), "flip_h".into()).unwrap();
        let after_h = image::open(&path).unwrap().to_rgb8();
        assert_eq!(after_h.dimensions(), (2, 3));
        assert_eq!(*after_h.get_pixel(1, 0), Rgb([255, 0, 0]));

        // Flip vertically: (1,0) red -> (1,2)
        transform_image(p_str.clone(), "flip_v".into()).unwrap();
        let after_v = image::open(&path).unwrap().to_rgb8();
        assert_eq!(after_v.dimensions(), (2, 3));
        assert_eq!(*after_v.get_pixel(1, 2), Rgb([255, 0, 0]));

        // Rotate 90 CW: 2x3 becomes 3x2
        transform_image(p_str.clone(), "rotate_cw".into()).unwrap();
        let after_cw = image::open(&path).unwrap().to_rgb8();
        assert_eq!(after_cw.dimensions(), (3, 2));

        // Rotate 90 CCW: back to 2x3 with red at (1,2)
        transform_image(p_str, "rotate_ccw".into()).unwrap();
        let after_ccw = image::open(&path).unwrap().to_rgb8();
        assert_eq!(after_ccw.dimensions(), (2, 3));
        assert_eq!(*after_ccw.get_pixel(1, 2), Rgb([255, 0, 0]));

        fs::remove_dir_all(dir).unwrap();
    }
}

/// Returns the full paths of `.txt` files in `folder` that have no image file
/// with the same stem (e.g. `cat.txt` with no `cat.png`/`cat.jpg`/…). These are
/// caption sidecars left behind after their image was deleted. Sorted by name.
#[tauri::command]
pub fn find_orphan_captions(folder: String) -> Result<Vec<String>, String> {
    let dir = Path::new(&folder);
    if !dir.is_dir() {
        return Err(format!("Not a directory: {}", folder));
    }
    let mut image_stems: HashSet<String> = HashSet::new();
    let mut txt_files: Vec<PathBuf> = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        if is_image_file(&p) {
            if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                image_stems.insert(stem.to_ascii_lowercase());
            }
        } else if p
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("txt"))
        {
            txt_files.push(p);
        }
    }
    let mut orphans: Vec<String> = txt_files
        .into_iter()
        .filter(|p| match p.file_stem().and_then(|s| s.to_str()) {
            Some(stem) => !image_stems.contains(&stem.to_ascii_lowercase()),
            None => false,
        })
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    orphans.sort_by(|a, b| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()));
    Ok(orphans)
}

#[tauri::command]
pub fn delete_files(paths: Vec<String>) -> DeleteFilesResult {
    let mut deleted: u32 = 0;
    let mut failed: Vec<String> = Vec::new();
    for p in paths {
        let p = p.trim();
        if p.is_empty() {
            continue;
        }
        let path = PathBuf::from(p);
        match fs::remove_file(&path) {
            Ok(()) => {
                deleted += 1;
                // Caption sidecar next to the image: same stem, `.txt` (see load_caption_sidecars).
                let sidecar = path.with_extension("txt");
                if sidecar != path && sidecar.is_file() {
                    if fs::remove_file(&sidecar).is_ok() {
                        deleted += 1;
                    }
                }
            }
            Err(e) => failed.push(format!("{} — {}", path.display(), e)),
        }
    }
    DeleteFilesResult { deleted, failed }
}

#[tauri::command]
pub async fn check_images(
    app: AppHandle,
    folder: String,
    basename: String,
    padding: u32,
    check_formats: bool,
    check_sequence: bool,
    check_max_file_size: bool,
    max_file_size_bytes: u64,
    check_max_longest_side: bool,
    max_longest_side_px: u32,
    longest_side_exceeds_threshold: bool,
    check_corrupt: bool,
    check_duplicates: bool,
    only_paths: Option<Vec<String>>,
) -> Result<CheckImagesResult, String> {
    let cancel = app.state::<TaskCancelState>().requested.clone();
    cancel.store(false, Ordering::Relaxed);
    let app_block = app.clone();
    let cancel_block = cancel.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        check_images_sync(
            &app_block,
            &cancel_block,
            folder,
            basename,
            padding,
            check_formats,
            check_sequence,
            check_max_file_size,
            max_file_size_bytes,
            check_max_longest_side,
            max_longest_side_px,
            longest_side_exceeds_threshold,
            check_corrupt,
            check_duplicates,
            only_paths,
        )
    })
    .await
    .map_err(|e| format!("check_images task failed: {}", e))??;
    emit_task_progress(&app, 100.0);
    Ok(result)
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubdirImagesResult {
    pub paths: Vec<String>,
    pub subdir_count: u32,
}

#[tauri::command]
pub fn list_images_in_subdirs(root: String) -> Result<SubdirImagesResult, String> {
    let dir = Path::new(&root);
    if !dir.is_dir() {
        return Err(format!("Not a directory: {}", root));
    }
    let mut paths: Vec<String> = Vec::new();
    let mut subdirs_with_images: HashSet<PathBuf> = HashSet::new();
    for entry in walkdir::WalkDir::new(dir)
        .min_depth(2)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        if entry.file_type().is_file() && is_image_file(entry.path()) {
            if let Some(parent) = entry.path().parent() {
                subdirs_with_images.insert(parent.to_path_buf());
            }
            paths.push(entry.path().to_string_lossy().into_owned());
        }
    }
    paths.sort_by(|a, b| natord::compare(a, b));
    Ok(SubdirImagesResult {
        paths,
        subdir_count: subdirs_with_images.len() as u32,
    })
}

#[cfg(test)]
mod subdir_images_tests {
    use super::list_images_in_subdirs;
    use std::fs;

    #[test]
    fn lists_only_images_inside_subdirectories() {
        let root = std::env::temp_dir().join(format!(
            "crz-imagekit-subdirs-test-{}",
            uuid::Uuid::new_v4()
        ));
        let sub_a = root.join("sub_a");
        let sub_b = root.join("sub_b");
        let nested = sub_b.join("nested");
        fs::create_dir_all(&sub_a).unwrap();
        fs::create_dir_all(&nested).unwrap();

        // Direct image in root should be skipped (depth 1)
        fs::write(root.join("root.jpg"), b"x").unwrap();
        // Images inside subdirs (depth >= 2) should be included
        fs::write(sub_a.join("a1.png"), b"x").unwrap();
        fs::write(sub_a.join("a1.txt"), b"caption").unwrap();
        fs::write(sub_b.join("b1.webp"), b"x").unwrap();
        fs::write(nested.join("n1.jpg"), b"x").unwrap();

        let res = list_images_in_subdirs(root.to_string_lossy().into_owned()).unwrap();
        assert_eq!(res.paths.len(), 3);
        assert_eq!(res.subdir_count, 3);
        assert!(res.paths.iter().all(|p| !p.ends_with("root.jpg") && !p.ends_with(".txt")));

        fs::remove_dir_all(root).unwrap();
    }
}
