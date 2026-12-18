mod batch_ops;
mod dataset_health;
mod insert_word;
mod lama_inpaint;
mod move_to;
mod watchdog;
mod watermark_scan;

use image::imageops::FilterType;
use image::GenericImageView;
use rayon::prelude::*;
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::{AppHandle, Emitter, State};
use walkdir::WalkDir;

static CANCEL_FLAG: AtomicBool = AtomicBool::new(false);
static SCAN_ID: AtomicU64 = AtomicU64::new(0);

const THUMB_SIZE_NORMAL: u32 = 200;
const THUMB_SIZE_HIGH: u32 = 400;
const IMAGE_EXTENSIONS: &[&str] = &[
    "jpg", "jpeg", "png", "webp", "gif", "bmp", "tiff", "tif", "avif",
];

fn thumb_cache_dir() -> PathBuf {
    let base = dirs::data_local_dir()
        .unwrap_or_else(std::env::temp_dir);
    base.join("crz-imagekit").join("thumb-cache")
}

#[tauri::command]
fn make_file_writable(path: String) -> Result<bool, String> {
    let path = Path::new(&path);
    if !path.is_file() {
        return Err(format!("Not a file: {}", path.display()));
    }

    let mut permissions = fs::metadata(path)
        .map_err(|e| format!("metadata {}: {}", path.display(), e))?
        .permissions();
    let was_readonly = permissions.readonly();
    if was_readonly {
        permissions.set_readonly(false);
        fs::set_permissions(path, permissions)
            .map_err(|e| format!("make writable {}: {}", path.display(), e))?;
    }
    Ok(was_readonly)
}

#[cfg(test)]
mod file_permission_tests {
    use super::make_file_writable;
    use std::fs;

    #[test]
    fn clears_readonly_attribute() {
        let path = std::env::temp_dir().join(format!(
            "crz-imagekit-readonly-test-{}.tmp",
            std::process::id()
        ));
        fs::write(&path, b"test").expect("create test file");

        let mut permissions = fs::metadata(&path).expect("test metadata").permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&path, permissions).expect("mark test file read-only");

        let changed = make_file_writable(path.to_string_lossy().into_owned())
            .expect("make test file writable");
        assert!(changed);
        assert!(!fs::metadata(&path).expect("updated metadata").permissions().readonly());

        fs::remove_file(path).expect("remove test file");
    }
}

fn thumb_cache_key(path: &Path, thumb_size: u32) -> Option<String> {
    let metadata = fs::metadata(path).ok()?;
    let mtime = metadata.modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    // FNV-1a 64-bit: deterministic across runs (unlike DefaultHasher)
    let mut h: u64 = 0xcbf29ce484222325;
    for b in path.to_string_lossy().as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    for b in mtime.to_le_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    for b in metadata.len().to_le_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    for b in thumb_size.to_le_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    Some(format!("v2-{:016x}", h))
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct ImageEntry {
    pub index: usize,
    pub filename: String,
    pub path: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
struct ThumbReady {
    index: usize,
    source_path: String,
    thumb_path: String,
    scan_id: u64,
    width: u32,
    height: u32,
}

#[derive(Debug, Clone, Serialize)]
struct ScanComplete {
    scan_id: u64,
}

#[derive(Debug, Clone, Serialize)]
struct ScanResult {
    entries: Vec<ImageEntry>,
    scan_id: u64,
}

#[derive(Debug, Clone, Serialize)]
struct EditDatasetScanResult {
    control1: Vec<ImageEntry>,
    control2: Vec<ImageEntry>,
    target: Vec<ImageEntry>,
    scan_id: u64,
}

#[derive(Clone, Serialize)]
struct CaptionResult {
    request_id: u32,
    success: bool,
    stdout: Option<String>,
    error: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct ServerStatus {
    pub running: bool,
    pub port: Option<u16>,
    pub model_path: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct GpuVram {
    pub used_mb: u64,
    pub total_mb: u64,
}

pub struct CaptionState {
    pub current: Arc<Mutex<Option<Child>>>,
}

pub struct LlamaServerState {
    pub process: Arc<Mutex<Option<Child>>>,
    pub port: Arc<Mutex<Option<u16>>>,
    pub model_path: Arc<Mutex<Option<String>>>,
    pub http_client: reqwest::Client,
    /// Rolling tail of llama-server stderr, used to report why a load failed.
    pub last_log: Arc<Mutex<VecDeque<String>>>,
    /// Set by `cancel_llama_server_start` to abort an in-flight model load that
    /// is stalling (health never comes up), so the user isn't stuck for 300s.
    pub cancel_start: Arc<AtomicBool>,
}

fn is_image_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| IMAGE_EXTENSIONS.contains(&e.to_lowercase().as_str()))
        .unwrap_or(false)
}

fn collect_images(folder: &str) -> Vec<ImageEntry> {
    let mut entries: Vec<ImageEntry> = WalkDir::new(folder)
        .max_depth(1)
        .into_iter()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file() && is_image_file(e.path()))
        .enumerate()
        .map(|(i, e)| ImageEntry {
            index: i,
            filename: e.file_name().to_string_lossy().to_string(),
            path: e.path().to_string_lossy().to_string(),
            size_bytes: e.metadata().map(|m| m.len()).unwrap_or(0),
        })
        .collect();

    entries.sort_by(|a, b| natord::compare(&a.filename, &b.filename));
    for (i, entry) in entries.iter_mut().enumerate() {
        entry.index = i;
    }
    entries
}

/// For each image, reads a sidecar with the same stem and extension `.txt` in the same folder
/// (e.g. `photo.jpg` + `photo.txt`) if that file exists.
#[tauri::command]
fn load_caption_sidecars(folder: String) -> Result<HashMap<String, String>, String> {
    let images = collect_images(&folder);
    let mut out = HashMap::new();
    for e in images {
        let p = Path::new(&e.path);
        let sidecar = p.with_extension("txt");
        if !sidecar.is_file() {
            continue;
        }
        let text = fs::read_to_string(&sidecar).map_err(|err| {
            format!("read {}: {}", sidecar.display(), err)
        })?;
        out.insert(e.path, text);
    }
    Ok(out)
}

/// Writes each image's caption to a sidecar `stem.txt` next to the file; empty string removes the sidecar.
#[tauri::command]
fn save_caption_sidecars(captions: HashMap<String, String>) -> Result<(), String> {
    for (image_path, text) in captions {
        let p = Path::new(&image_path);
        if !p.is_file() {
            continue;
        }
        if !is_image_file(p) {
            continue;
        }
        let sidecar = p.with_extension("txt");
        if text.is_empty() {
            let _ = fs::remove_file(&sidecar);
        } else {
            fs::write(&sidecar, text).map_err(|e| {
                format!("write {}: {}", sidecar.display(), e)
            })?;
        }
    }
    Ok(())
}

fn generate_thumbnail(src: &Path, dst: &Path, thumb_size: u32) -> Result<(u32, u32), String> {
    let img = image::open(src).map_err(|e| format!("decode {}: {e}", src.display()))?;
    let (w, h) = img.dimensions();
    let scale = thumb_size as f64 / w.max(h) as f64;
    let nw = ((w as f64 * scale).round() as u32).max(1);
    let nh = ((h as f64 * scale).round() as u32).max(1);
    let thumb = img.resize_exact(nw, nh, FilterType::Triangle);
    // Publish only complete JPEGs: another scan must never read a partial write.
    let temp = dst.with_extension(format!("{}.jpg", uuid::Uuid::new_v4()));
    let result = thumb.save(&temp)
        .map_err(|e| format!("save {}: {e}", temp.display()))
        .and_then(|_| fs::rename(&temp, dst).map_err(|e| format!("publish {}: {e}", dst.display())));
    if result.is_err() { let _ = fs::remove_file(&temp); }
    result?;
    Ok((w, h))
}

#[tauri::command]
fn scan_folder(folder: String) -> Result<ScanResult, String> {
    let scan_id = SCAN_ID.fetch_add(1, Ordering::SeqCst) + 1;
    CANCEL_FLAG.store(false, Ordering::SeqCst);
    Ok(ScanResult { entries: collect_images(&folder), scan_id })
}

#[tauri::command]
fn scan_edit_dataset_folders(
    control1: String,
    control2: String,
    target: String,
) -> Result<EditDatasetScanResult, String> {
    for (label, folder) in [
        ("Control 1", control1.as_str()),
        ("Control 2", control2.as_str()),
        ("Target", target.as_str()),
    ] {
        let path = Path::new(folder);
        if folder.trim().is_empty() || !path.is_dir() {
            return Err(format!("{} folder does not exist: {}", label, folder));
        }
    }
    let scan_id = SCAN_ID.fetch_add(1, Ordering::SeqCst) + 1;
    CANCEL_FLAG.store(false, Ordering::SeqCst);
    Ok(EditDatasetScanResult {
        control1: collect_images(&control1),
        control2: collect_images(&control2),
        target: collect_images(&target),
        scan_id,
    })
}

// Explicit handshake: the frontend installs entries and scan ID before starting work.
#[tauri::command]
fn start_thumbnails(app: AppHandle, scan_id: u64, entries: Vec<ImageEntry>, high_res: bool, force: bool) -> Result<(), String> {
    if SCAN_ID.load(Ordering::SeqCst) != scan_id { return Ok(()); }
    let cache = thumb_cache_dir();
    fs::create_dir_all(&cache).map_err(|e| format!("cache dir: {e}"))?;
    let thumb_size = if high_res { THUMB_SIZE_HIGH } else { THUMB_SIZE_NORMAL };
    std::thread::spawn(move || {
        let entries_clone = entries;
        entries_clone.par_iter().for_each(|entry| {
            if CANCEL_FLAG.load(Ordering::Relaxed) {
                return;
            }
            if SCAN_ID.load(Ordering::Relaxed) != scan_id {
                return;
            }

            let src = Path::new(&entry.path);

            let (dst, key) = if let Some(k) = thumb_cache_key(src, thumb_size) {
                (cache.join(format!("{}.jpg", k)), Some(k))
            } else {
                let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
                (cache.join(format!("nocache_{}_{}_{}.jpg", scan_id, entry.index, ts)), None)
            };

            if !force && dst.exists() {
                let (w, h) = if let Some(ref k) = key {
                    image_dimensions_from_cache(src, &cache, k)
                } else {
                    image::image_dimensions(src).unwrap_or((200, 200))
                };
                let _ = app.emit(
                    "thumbnail-ready",
                    ThumbReady {
                        index: entry.index,
                        source_path: entry.path.clone(),
                        thumb_path: dst.to_string_lossy().to_string(),
                        scan_id,
                        width: w,
                        height: h,
                    },
                );
                return;
            }

            match generate_thumbnail(src, &dst, thumb_size) {
                Ok((w, h)) => {
                    if let Some(ref k) = key {
                        let dim_path = cache.join(format!("{}.dim", k));
                        let _ = fs::write(&dim_path, format!("{} {}", w, h));
                    }
                    let _ = app.emit(
                        "thumbnail-ready",
                        ThumbReady {
                            index: entry.index,
                            source_path: entry.path.clone(),
                            thumb_path: dst.to_string_lossy().to_string(),
                            scan_id,
                            width: w,
                            height: h,
                        },
                    );
                }
                Err(e) => {
                    eprintln!("thumb fail [{}]: {}", entry.filename, e);
                    let _ = app.emit(
                        "thumbnail-ready",
                        ThumbReady {
                            index: entry.index,
                            source_path: entry.path.clone(),
                            thumb_path: String::new(),
                            scan_id,
                            width: 200,
                            height: 200,
                        },
                    );
                }
            }
        });

        if !CANCEL_FLAG.load(Ordering::Relaxed) && SCAN_ID.load(Ordering::Relaxed) == scan_id {
            let _ = app.emit("scan-complete", ScanComplete { scan_id });
        }
    });

    Ok(())
}

fn image_dimensions_from_cache(src: &Path, cache_dir: &Path, key: &str) -> (u32, u32) {
    let dim_path = cache_dir.join(format!("{}.dim", key));
    if let Ok(content) = fs::read_to_string(&dim_path) {
        let parts: Vec<&str> = content.trim().split(' ').collect();
        if parts.len() == 2 {
            if let (Ok(w), Ok(h)) = (parts[0].parse::<u32>(), parts[1].parse::<u32>()) {
                return (w, h);
            }
        }
    }
    if let Ok((w, h)) = image::image_dimensions(src) {
        let _ = fs::write(&dim_path, format!("{} {}", w, h));
        return (w, h);
    }
    // Fallback: read thumbnail dimensions as approximation rather than failing
    let thumb_path = cache_dir.join(format!("{}.jpg", key));
    if let Ok((tw, th)) = image::image_dimensions(&thumb_path) {
        return (tw, th);
    }
    (200, 200)
}

#[derive(serde::Deserialize)]
struct RethumbItem {
    index: usize,
    path: String,
}

#[tauri::command]
fn rethumb(app: AppHandle, scan_id: u64, items: Vec<RethumbItem>, high_res: bool) -> Result<(), String> {
    let cache = thumb_cache_dir();
    fs::create_dir_all(&cache).map_err(|e| format!("cache dir: {e}"))?;
    let thumb_size = if high_res { THUMB_SIZE_HIGH } else { THUMB_SIZE_NORMAL };

    std::thread::spawn(move || {
        items.par_iter().for_each(|item| {
            if CANCEL_FLAG.load(Ordering::Relaxed) {
                return;
            }
            if SCAN_ID.load(Ordering::Relaxed) != scan_id {
                return;
            }
            let src = Path::new(&item.path);
            let dst = if let Some(key) = thumb_cache_key(src, thumb_size) {
                let p = cache.join(format!("{}.jpg", key));
                let _ = fs::remove_file(&p);
                let dim_p = cache.join(format!("{}.dim", key));
                let _ = fs::remove_file(&dim_p);
                p
            } else {
                let ts = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs();
                cache.join(format!("nocache_{}_{}_{}.jpg", scan_id, item.index, ts))
            };
            if let Ok((w, h)) = generate_thumbnail(src, &dst, thumb_size) {
                if let Some(key) = thumb_cache_key(src, thumb_size) {
                    let dim_path = cache.join(format!("{}.dim", key));
                    let _ = fs::write(&dim_path, format!("{} {}", w, h));
                }
                let _ = app.emit(
                    "thumbnail-ready",
                    ThumbReady {
                        index: item.index,
                        source_path: item.path.clone(),
                        thumb_path: dst.to_string_lossy().to_string(),
                        scan_id,
                        width: w,
                        height: h,
                    },
                );
            }
        });
    });

    Ok(())
}

#[tauri::command]
fn rescan_entries_only(folder: String) -> Result<ScanResult, String> {
    CANCEL_FLAG.store(true, Ordering::SeqCst);
    let scan_id = SCAN_ID.fetch_add(1, Ordering::SeqCst) + 1;
    CANCEL_FLAG.store(false, Ordering::SeqCst);
    let entries = collect_images(&folder);
    Ok(ScanResult { entries, scan_id })
}

#[tauri::command]
fn cancel_scan() {
    CANCEL_FLAG.store(true, Ordering::SeqCst);
}

/// Pull the most relevant line(s) out of a stderr tail so the UI can say *why*
/// a load failed instead of a generic "it didn't work".
fn extract_error(tail: &str) -> String {
    const KEYS: &[&str] = &[
        "error", "failed", "out of memory", "cuda", "terminate", "assert",
        "cannot", "unable", "not found", "no such", "panic",
    ];
    let hits: Vec<&str> = tail
        .lines()
        .filter(|l| {
            let lc = l.to_lowercase();
            KEYS.iter().any(|k| lc.contains(k))
        })
        .collect();
    if !hits.is_empty() {
        hits.join("\n")
    } else if tail.trim().is_empty() {
        "(llama-server produced no output)".to_string()
    } else {
        tail.to_string()
    }
}

/// Append any new bytes written to the llama-server log file to the UI log and
/// the rolling error buffer. Polled while waiting for the model to load.
fn drain_log(
    path: &Path,
    pos: &mut u64,
    carry: &mut String,
    app: &AppHandle,
    log_arc: &Arc<Mutex<VecDeque<String>>>,
) {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return,
    };
    if f.seek(SeekFrom::Start(*pos)).is_err() {
        return;
    }
    let mut bytes = Vec::new();
    if f.read_to_end(&mut bytes).is_err() || bytes.is_empty() {
        return;
    }
    *pos += bytes.len() as u64;
    carry.push_str(&String::from_utf8_lossy(&bytes));
    while let Some(idx) = carry.find('\n') {
        let line: String = carry.drain(..=idx).collect();
        let line = line.trim_end_matches(['\r', '\n']).to_string();
        if line.is_empty() {
            continue;
        }
        let _ = app.emit("caption-log", format!("[server] {}", line));
        if let Ok(mut log) = log_arc.lock() {
            log.push_back(line);
            while log.len() > 400 {
                log.pop_front();
            }
        }
    }
}

/// Ties spawned child processes to a Windows Job Object configured to kill them
/// when this app process dies — even on a hard crash, where exit handlers don't
/// run. Prevents orphaned llama-server processes from holding VRAM.
#[cfg(target_os = "windows")]
mod jobkill {
    use std::os::windows::io::AsRawHandle;
    use std::sync::OnceLock;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject,
        JobObjectExtendedLimitInformation, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    // Store the raw handle value; kept open for the app's lifetime on purpose so
    // KILL_ON_JOB_CLOSE only fires when this process actually dies.
    static JOB: OnceLock<usize> = OnceLock::new();

    fn job() -> Option<HANDLE> {
        let raw = JOB.get_or_init(|| unsafe {
            let h = match CreateJobObjectW(None, PCWSTR::null()) {
                Ok(h) => h,
                Err(_) => return 0usize,
            };
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let _ = SetInformationJobObject(
                h,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            h.0 as usize
        });
        if *raw == 0 {
            None
        } else {
            Some(HANDLE(*raw as *mut core::ffi::c_void))
        }
    }

    pub fn tie_to_app(child: &std::process::Child) {
        if let Some(j) = job() {
            let hproc = HANDLE(child.as_raw_handle() as *mut core::ffi::c_void);
            unsafe {
                let _ = AssignProcessToJobObject(j, hproc);
            }
        }
    }
}

#[tauri::command]
async fn start_llama_server(
    app: AppHandle,
    state: State<'_, LlamaServerState>,
    llama_dir: String,
    model_path: String,
    mmproj_path: String,
    port: Option<u16>,
    context_size: Option<u32>,
    mmproj_on_gpu: Option<bool>,
) -> Result<u16, String> {
    // Clone shared handles up front so we never hold a lock across an .await.
    let process_arc = state.process.clone();
    let port_arc = state.port.clone();
    let model_path_arc = state.model_path.clone();
    let log_arc = state.last_log.clone();
    let client = state.http_client.clone();
    let cancel_flag = state.cancel_start.clone();

    // Fresh start: clear any leftover cancel request from a previous attempt.
    cancel_flag.store(false, Ordering::SeqCst);

    // Kill any server we already started (frees its VRAM before we reload).
    // Bounded kill on a blocking-pool thread; if the old process refuses to die
    // (stuck in a driver call), fail fast instead of racing it for the port.
    let prev_child = {
        process_arc
            .lock()
            .map_err(|_| "Lock poisoned".to_string())?
            .take()
    };
    if let Some(mut child) = prev_child {
        let app_kill = app.clone();
        let confirmed = tauri::async_runtime::spawn_blocking(move || {
            kill_llama_process(&mut child, &app_kill)
        })
        .await
        .unwrap_or(false);
        if !confirmed {
            return Err(
                "The previous llama-server is still shutting down (possibly stuck in a GPU driver call). Wait a few seconds and try again.".to_string(),
            );
        }
    }
    *port_arc.lock().map_err(|_| "Lock poisoned".to_string())? = None;
    *model_path_arc.lock().map_err(|_| "Lock poisoned".to_string())? = None;

    let port = port.unwrap_or(8090);

    // Validate everything up front so failures are immediate and specific.
    let exe_name = if cfg!(target_os = "windows") {
        "llama-server.exe"
    } else {
        "llama-server"
    };
    let exe_path = Path::new(&llama_dir).join(exe_name);
    if !exe_path.exists() {
        return Err(format!(
            "llama-server not found at {}. Check the llama.cpp folder.",
            exe_path.display()
        ));
    }
    if !Path::new(&model_path).exists() {
        return Err(format!("Model file not found: {}", model_path));
    }
    if !Path::new(&mmproj_path).exists() {
        return Err(format!("mmproj file not found: {}", mmproj_path));
    }

    let mut args = vec![
        "-m".to_string(),
        model_path.clone(),
        "--mmproj".to_string(),
        mmproj_path,
        "--port".to_string(),
        port.to_string(),
        "--host".to_string(),
        "127.0.0.1".to_string(),
        // Force the entire model onto the GPU. If it doesn't fit, llama-server
        // errors out and exits (reported below) instead of silently using CPU.
        "--n-gpu-layers".to_string(),
        "999".to_string(),
        // Disable llama.cpp's auto memory-fit pass. It probes device memory and
        // intermittently hangs for minutes at "fitting params to device memory …"
        // — the non-deterministic reload stall we hit (GPU VRAM is actually free).
        // We already pin offload with --n-gpu-layers, so the fit pass has nothing
        // to decide. Upstream bug: ggml-org/llama.cpp#19912, discussion #19878.
        "-fit".to_string(),
        "off".to_string(),
        // ImageKit captions sequentially; reserve one full context per request.
        "--parallel".to_string(),
        "1".to_string(),
    ];
    if !mmproj_on_gpu.unwrap_or(true) {
        args.push("--no-mmproj-offload".to_string());
    }
    if let Some(c) = context_size {
        args.push("-c".to_string());
        args.push(c.to_string());
    }

    let path_env = {
        let base = std::env::var("PATH").unwrap_or_default();
        let mut extra = vec![llama_dir.clone()];
        let cuda_base = Path::new(r"C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA");
        if cuda_base.is_dir() {
            if let Ok(entries) = std::fs::read_dir(cuda_base) {
                for entry in entries.flatten() {
                    let bin = entry.path().join("bin");
                    if bin.is_dir() {
                        extra.push(bin.to_string_lossy().to_string());
                    }
                }
            }
        }
        extra.push(base);
        extra.join(";")
    };

    // Fresh capture buffer for this launch.
    if let Ok(mut log) = log_arc.lock() {
        log.clear();
    }

    // Send llama-server output to a log file instead of a pipe. A pipe can fill
    // and block the child mid-load (the silent "loading forever" hang); a file
    // never blocks the writer. We tail the file below for the UI + error report.
    let log_dir = dirs::data_local_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("crz-imagekit");
    let _ = std::fs::create_dir_all(&log_dir);
    let log_path = log_dir.join("llama-server.log");
    let log_file = std::fs::File::create(&log_path)
        .map_err(|e| format!("Failed to create server log file: {}", e))?;
    let log_file2 = log_file
        .try_clone()
        .map_err(|e| format!("Failed to prepare server log: {}", e))?;

    let child = Command::new(&exe_path)
        .current_dir(&llama_dir)
        .env("PATH", &path_env)
        .args(&args)
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_file2))
        .spawn()
        .map_err(|e| format!("Failed to start llama-server: {}", e))?;

    // Tie the server's lifetime to this app so it can't orphan and hold VRAM if
    // the app closes or crashes.
    #[cfg(target_os = "windows")]
    jobkill::tie_to_app(&child);

    let pid = child.id();
    *process_arc.lock().map_err(|_| "Lock poisoned".to_string())? = Some(child);
    *port_arc.lock().map_err(|_| "Lock poisoned".to_string())? = Some(port);
    *model_path_arc.lock().map_err(|_| "Lock poisoned".to_string())? = Some(model_path);

    let _ = app.emit(
        "caption-log",
        format!("llama-server starting on port {} (PID {})", port, pid),
    );

    // Wait until the model is loaded (health OK) or the process dies. We tail the
    // log file each iteration so the UI shows real progress, and on failure we
    // return the actual reason captured from that log.
    let health_url = format!("http://127.0.0.1:{}/health", port);
    let start = std::time::Instant::now();
    let max_wait = std::time::Duration::from_secs(300);
    let mut log_pos: u64 = 0;
    let mut log_carry = String::new();
    loop {
        drain_log(&log_path, &mut log_pos, &mut log_carry, &app, &log_arc);

        // User asked to cancel a stalling load — dispatch the kill to a detached
        // thread and bail out NOW. A load wedged in a CUDA driver call can be
        // unkillable for a while; waiting on it here would trap the UI in
        // "Cancelling..." until the driver lets go.
        if cancel_flag.load(Ordering::SeqCst) {
            let child = {
                process_arc
                    .lock()
                    .map_err(|_| "Lock poisoned".to_string())?
                    .take()
            };
            if let Some(child) = child {
                kill_llama_process_detached(child, app.clone());
            }
            *port_arc.lock().map_err(|_| "Lock poisoned".to_string())? = None;
            *model_path_arc.lock().map_err(|_| "Lock poisoned".to_string())? = None;
            let _ = app.emit("caption-log", "[server] start cancelled by user");
            return Err("Server start cancelled.".to_string());
        }

        // Did llama-server exit? Then the load failed — report the real reason.
        let exited = {
            let mut proc = process_arc.lock().map_err(|_| "Lock poisoned".to_string())?;
            match proc.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(_)) => {
                        proc.take();
                        true
                    }
                    Ok(None) => false,
                    Err(_) => {
                        proc.take();
                        true
                    }
                },
                None => true, // stopped from elsewhere
            }
        };
        if exited {
            drain_log(&log_path, &mut log_pos, &mut log_carry, &app, &log_arc);
            *port_arc.lock().map_err(|_| "Lock poisoned".to_string())? = None;
            *model_path_arc.lock().map_err(|_| "Lock poisoned".to_string())? = None;
            // If a cancel raced the process death, report it as a cancel, not a failure.
            if cancel_flag.load(Ordering::SeqCst) {
                return Err("Server start cancelled.".to_string());
            }
            let tail = log_arc
                .lock()
                .ok()
                .map(|l| {
                    let mut v: Vec<String> = l.iter().rev().take(40).cloned().collect();
                    v.reverse();
                    v.join("\n")
                })
                .unwrap_or_default();
            return Err(format!("Model failed to load.\n{}", extract_error(&tail)));
        }

        // Ready? /health returns 200 only once the model is fully loaded.
        if let Ok(resp) = client
            .get(&health_url)
            .timeout(std::time::Duration::from_secs(3))
            .send()
            .await
        {
            if resp.status().is_success() {
                drain_log(&log_path, &mut log_pos, &mut log_carry, &app, &log_arc);
                let _ = app.emit("caption-log", "[server] model loaded and ready");
                return Ok(port);
            }
        }

        // Backstop against a true hang (alive but never ready). Not a fallback —
        // we kill it (detached, same unkillable-process hazard as cancel) and
        // report a clear timeout.
        if start.elapsed() > max_wait {
            let child = {
                process_arc
                    .lock()
                    .map_err(|_| "Lock poisoned".to_string())?
                    .take()
            };
            if let Some(child) = child {
                kill_llama_process_detached(child, app.clone());
            }
            *port_arc.lock().map_err(|_| "Lock poisoned".to_string())? = None;
            *model_path_arc.lock().map_err(|_| "Lock poisoned".to_string())? = None;
            return Err(format!(
                "Timed out after {}s waiting for the model to load.",
                max_wait.as_secs()
            ));
        }

        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
}

/// Stop a running llama-server. Async so the blocking kill (taskkill + wait +
/// sleep) is offloaded off the main thread via spawn_blocking — otherwise the UI
/// freezes while the process tears down.
#[tauri::command]
async fn stop_llama_server(app: AppHandle, state: State<'_, LlamaServerState>) -> Result<(), String> {
    let process_arc = state.process.clone();
    let port_arc = state.port.clone();
    let model_path_arc = state.model_path.clone();

    let child = {
        process_arc
            .lock()
            .map_err(|_| "Lock poisoned".to_string())?
            .take()
    };
    if let Some(mut child) = child {
        let _ = app.emit("caption-log", "Stopping llama-server...");
        let app2 = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            kill_llama_process(&mut child, &app2);
        })
        .await;
    }
    *port_arc.lock().map_err(|_| "Lock poisoned".to_string())? = None;
    *model_path_arc.lock().map_err(|_| "Lock poisoned".to_string())? = None;
    Ok(())
}

/// Abort an in-flight `start_llama_server` that is stalling on model load.
///
/// Deliberately does NO blocking work: it only raises a cancel flag and returns.
/// This is a synchronous command, so it runs on the main (UI) thread — killing a
/// process here (taskkill + child.wait + sleep, which can drag while a mid-load
/// CUDA process tears down) would freeze the whole window. Instead the
/// `start_llama_server` loop, which runs on a worker thread, sees the flag within
/// a couple of seconds and kills the child off the main thread.
#[tauri::command]
fn cancel_llama_server_start(app: AppHandle, state: State<LlamaServerState>) -> Result<(), String> {
    state.cancel_start.store(true, Ordering::SeqCst);
    let _ = app.emit("caption-log", "Cancelling server start...");
    Ok(())
}

/// Kill the llama-server process tree and confirm (bounded) that it died.
///
/// Never waits unbounded: a child wedged in a kernel-mode CUDA/driver call can
/// survive TerminateProcess until that call unwinds, so a plain `child.wait()`
/// can block for minutes — that's exactly how cancelling a stuck load left the
/// app in an endless "Cancelling..." state. We poll `try_wait` with a deadline
/// instead. Returns true once the process is confirmed dead.
fn kill_llama_process(child: &mut Child, app: &AppHandle) -> bool {
    let pid = child.id();

    #[cfg(target_os = "windows")]
    {
        // Kill only our process tree by PID — never a blanket /IM that would
        // also take down another app's llama-server.
        let _ = Command::new("taskkill")
            .args(&["/T", "/F", "/PID", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = child.kill();
    }

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut confirmed_dead = false;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                confirmed_dead = true;
                break;
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(150));
            }
            Err(_) => break,
        }
    }

    if !confirmed_dead {
        confirmed_dead = !is_process_alive(pid);
    }
    if confirmed_dead {
        let _ = app.emit("caption-log", "Server stopped. Process terminated, VRAM should be freed.");
    } else {
        let _ = app.emit(
            "caption-log",
            format!(
                "Warning: process {} is not dying yet (likely stuck in a GPU driver call). It should exit once that call returns; check Task Manager if VRAM stays used.",
                pid
            ),
        );
    }
    confirmed_dead
}

/// Fire-and-forget kill on a background thread, for paths that must hand control
/// back to the UI immediately (cancel, load timeout). The thread does the bounded
/// kill/confirm and reports via caption-log when the process actually dies.
fn kill_llama_process_detached(mut child: Child, app: AppHandle) {
    std::thread::spawn(move || {
        let _ = kill_llama_process(&mut child, &app);
    });
}

#[cfg(target_os = "windows")]
fn is_process_alive(pid: u32) -> bool {
    Command::new("tasklist")
        .args(&["/FI", &format!("PID eq {}", pid), "/NH"])
        .output()
        .map(|o| {
            let out = String::from_utf8_lossy(&o.stdout);
            out.contains(&pid.to_string())
        })
        .unwrap_or(false)
}

#[cfg(not(target_os = "windows"))]
fn is_process_alive(pid: u32) -> bool {
    Command::new("kill")
        .args(&["-0", &pid.to_string()])
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[tauri::command]
fn get_llama_server_status(state: State<LlamaServerState>) -> ServerStatus {
    let mut running = false;
    if let Ok(mut proc) = state.process.lock() {
        if let Some(child) = proc.as_mut() {
            match child.try_wait() {
                Ok(Some(_exit)) => {
                    proc.take();
                    *state.port.lock().unwrap() = None;
                    *state.model_path.lock().unwrap() = None;
                }
                Ok(None) => running = true,
                Err(_) => {
                    proc.take();
                }
            }
        }
    }
    let port = state.port.lock().ok().and_then(|p| *p);
    let model_path = state.model_path.lock().ok().and_then(|m| m.clone());
    ServerStatus {
        running,
        port,
        model_path,
    }
}

#[tauri::command]
fn run_llama_caption_async(
    app: AppHandle,
    state: State<CaptionState>,
    request_id: u32,
    llama_dir: String,
    model_path: String,
    mmproj_path: String,
    image_path: String,
    prompt: Option<String>,
    context_size: Option<u32>,
) -> Result<u32, String> {
    let prompt = prompt.unwrap_or_else(|| "Describe this image in detail.".to_string());
    let exe_name = if cfg!(target_os = "windows") {
        "llama-mtmd-cli.exe"
    } else {
        "llama-mtmd-cli"
    };
    let exe_path = Path::new(&llama_dir).join(exe_name);
    if !exe_path.exists() {
        return Err(format!("Executable not found: {}", exe_path.display()));
    }

    let mut args = vec![
        "-m".to_string(),
        model_path,
        "--mmproj".to_string(),
        mmproj_path,
        "--image".to_string(),
        image_path,
        "-p".to_string(),
        prompt,
    ];
    if let Some(c) = context_size {
        args.push("-c".to_string());
        args.push(c.to_string());
    }

    let app_clone = app.clone();
    let state_arc = state.current.clone();
    std::thread::spawn(move || {
        let mut child = match Command::new(&exe_path)
            .current_dir(&llama_dir)
            .args(&args)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                let _ = app_clone.emit(
                    "caption-result",
                    CaptionResult {
                        request_id,
                        success: false,
                        stdout: None,
                        error: Some(e.to_string()),
                    },
                );
                return;
            }
        };

        let stdout = match child.stdout.take() {
            Some(s) => s,
            None => {
                let _ = app_clone.emit(
                    "caption-result",
                    CaptionResult {
                        request_id,
                        success: false,
                        stdout: None,
                        error: Some("Missing stdout from process".to_string()),
                    },
                );
                return;
            }
        };
        let _ = state_arc.lock().map(|mut current| {
            let _ = current.replace(child);
        });

        let mut collected = String::new();
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            if let Ok(s) = line {
                if !s.is_empty() {
                    let _ = app_clone.emit("caption-log", s.clone());
                    collected.push_str(&s);
                    collected.push('\n');
                }
            }
        }

        let mut success = false;
        let mut error = None;
        let child_opt = state_arc.lock().ok().and_then(|mut c| c.take());
        if let Some(mut proc) = child_opt {
            match proc.wait() {
                Ok(status) if status.success() => success = true,
                Ok(_) => error = Some("Process exited with error".to_string()),
                Err(e) => error = Some(e.to_string()),
            }
        } else {
            error = Some("Cancelled".to_string());
        }

        let _ = app_clone.emit(
            "caption-result",
            CaptionResult {
                request_id,
                success,
                stdout: Some(collected),
                error,
            },
        );
    });

    Ok(request_id)
}

#[tauri::command]
fn cancel_llama_caption(state: State<CaptionState>) -> Result<(), String> {
    if let Some(mut child) = state
        .current
        .lock()
        .map_err(|_| "Lock poisoned".to_string())?
        .take()
    {
        child.kill().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn caption_image(
    state: State<'_, LlamaServerState>,
    image_path: String,
    prompt: String,
    enable_thinking: Option<bool>,
) -> Result<String, String> {
    let enable_thinking = enable_thinking.unwrap_or(false);
    let port = {
        state
            .port
            .lock()
            .map_err(|_| "Lock poisoned".to_string())?
            .ok_or_else(|| "Server not running".to_string())?
    };
    let client = state.http_client.clone();

    let bytes =
        fs::read(&image_path).map_err(|e| format!("Failed to read {}: {}", image_path, e))?;

    let ext = Path::new(&image_path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("png")
        .to_lowercase();

    let mime = match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "tiff" | "tif" => "image/tiff",
        "avif" => "image/avif",
        _ => "image/png",
    };

    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let data_url = format!("data:{};base64,{}", mime, b64);

    let body = serde_json::json!({
        "model": "gpt-4-vision-preview",
        "messages": [{
            "role": "user",
            "content": [
                { "type": "image_url", "image_url": { "url": data_url } },
                { "type": "text", "text": prompt }
            ]
        }],
        "max_tokens": 1024,
        "temperature": 0.7,
        "chat_template_kwargs": { "enable_thinking": enable_thinking }
    });

    let url = format!("http://127.0.0.1:{}/v1/chat/completions", port);
    let resp = client
        .post(&url)
        .timeout(std::time::Duration::from_secs(120))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("request_failed:{}", e))?;

    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("server_error_{}:{}", code, text));
    }

    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("JSON parse error: {}", e))?;

    let caption = json["choices"][0]["message"]["content"]
        .as_str()
        .map(|s| strip_think_tags(s).trim().to_string())
        .ok_or_else(|| "Unexpected response format".to_string())?;
    if caption.is_empty() {
        return Err("The model returned no caption (it may have used its token budget for reasoning). The existing caption was kept. Try a shorter prompt.".to_string());
    }
    Ok(caption)
}

/// Strip chain-of-thought / reasoning out of a model response so it never lands
/// in a caption. Handles three shapes:
///   1. `<think>…</think>answer`      — normal paired tags.
///   2. `reasoning</think>answer`     — the chat template injected the opening
///      `<think>` as a prompt prefix, so the model only emits the closing tag.
///   3. `answer`                      — no tags at all.
/// Everything up to and including the LAST `</think>` is treated as reasoning.
fn strip_think_tags(s: &str) -> String {
    const CLOSE: &str = "</think>";
    let mut result = s.to_string();

    // Drop complete <think>…</think> blocks first.
    while let Some(start) = result.find("<think>") {
        match result[start..].find(CLOSE) {
            Some(rel_end) => {
                let end = start + rel_end + CLOSE.len();
                result = format!("{}{}", &result[..start], &result[end..]);
            }
            None => {
                // Unclosed opening tag — everything after it is reasoning.
                result.truncate(start);
                break;
            }
        }
    }

    // Handle a lone closing tag (implicit opening from the template): keep only
    // what follows the last </think>.
    if let Some(end) = result.rfind(CLOSE) {
        result = result[end + CLOSE.len()..].to_string();
    }

    // Remove any stray opening tags left behind.
    result = result.replace("<think>", "");
    result.trim().to_string()
}

#[cfg(test)]
mod think_tag_tests {
    use super::strip_think_tags;

    #[test]
    fn strips_paired_tags() {
        assert_eq!(strip_think_tags("<think>reasoning</think>answer"), "answer");
    }

    #[test]
    fn strips_lone_closing_tag_from_template_prefix() {
        // The exact shape we saw: reasoning, a bare </think>, then the real caption.
        let s = "a nude woman on a couch\n</think>\n\na nude woman on a couch";
        assert_eq!(strip_think_tags(s), "a nude woman on a couch");
    }

    #[test]
    fn passes_plain_text_through() {
        assert_eq!(strip_think_tags("just a caption"), "just a caption");
    }

    #[test]
    fn strips_unclosed_opening_tag() {
        assert_eq!(strip_think_tags("answer<think>trailing"), "answer");
    }
}

#[tauri::command]
fn get_gpu_vram() -> Result<GpuVram, String> {
    let mut cmd = Command::new("nvidia-smi");
    cmd.args([
        "--query-gpu=memory.used,memory.total",
        "--format=csv,noheader,nounits",
    ]);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let output = cmd
        .output()
        .map_err(|e| format!("nvidia-smi not found: {}", e))?;
    if !output.status.success() {
        return Err("nvidia-smi failed".to_string());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let first = stdout.lines().next().unwrap_or("");
    let parts: Vec<&str> = first.split(',').map(|s| s.trim()).collect();
    if parts.len() < 2 {
        return Err(format!("Unexpected nvidia-smi output: {}", first));
    }
    let used = parts[0].parse::<u64>().unwrap_or(0);
    let total = parts[1].parse::<u64>().unwrap_or(0);
    Ok(GpuVram {
        used_mb: used,
        total_mb: total,
    })
}

#[cfg(target_os = "windows")]
fn path_for_explorer_select(path: &Path) -> Result<String, String> {
    let abs = fs::canonicalize(path).map_err(|e| format!("{}: {}", path.display(), e))?;
    let s = abs.to_string_lossy().to_string();
    Ok(if s.starts_with(r"\\?\") {
        s.trim_start_matches(r"\\?\").to_string()
    } else {
        s
    })
}

#[tauri::command]
fn resolve_dropped_folders(paths: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut dirs = Vec::new();
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if Path::new(trimmed).is_dir() && seen.insert(trimmed.to_lowercase()) {
            dirs.push(trimmed.to_string());
        }
    }
    dirs
}

#[tauri::command]
fn reveal_in_explorer(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err(format!("Path does not exist: {}", path));
    }

    #[cfg(target_os = "windows")]
    {
        let sel = path_for_explorer_select(p)?.replace('/', "\\");
        Command::new("explorer.exe")
            .arg("/select,")
            .arg(sel)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-R", &path])
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let dir = p.parent().ok_or("No parent directory")?;
        Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(batch_ops::TaskCancelState::default())
        .manage(CaptionState {
            current: Arc::new(Mutex::new(None)),
        })
        .manage(LlamaServerState {
            process: Arc::new(Mutex::new(None)),
            port: Arc::new(Mutex::new(None)),
            model_path: Arc::new(Mutex::new(None)),
            http_client: reqwest::Client::new(),
            last_log: Arc::new(Mutex::new(VecDeque::new())),
            cancel_start: Arc::new(AtomicBool::new(false)),
        })
        .manage(watchdog::WatchdogAppState::new())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            scan_folder,
            scan_edit_dataset_folders,
            start_thumbnails,
            rethumb,
            rescan_entries_only,
            load_caption_sidecars,
            save_caption_sidecars,
            insert_word::insert_caption_word_batch,
            make_file_writable,
            cancel_scan,
            start_llama_server,
            stop_llama_server,
            cancel_llama_server_start,
            get_llama_server_status,
            run_llama_caption_async,
            cancel_llama_caption,
            watermark_scan::scan_watermarks,
            watermark_scan::cancel_watermark_scan,
            dataset_health::analyze_dataset_health,
            dataset_health::cancel_dataset_health,
            caption_image,
            get_gpu_vram,
            resolve_dropped_folders,
            reveal_in_explorer,
            batch_ops::convert_images,
            batch_ops::rename_images,
            batch_ops::resize_images,
            batch_ops::list_images_in_subdirs,
            batch_ops::check_images,
            batch_ops::delete_files,
            move_to::list_move_destinations,
            move_to::move_image_to_subdir,
            batch_ops::find_orphan_captions,
            batch_ops::crop_image,
            batch_ops::transform_image,
            batch_ops::cancel_current_task,
            watchdog::get_watch_state,
            watchdog::set_folders,
            watchdog::add_folder,
            watchdog::remove_folder,
            watchdog::start_watch,
            watchdog::set_conversion_paused,
            watchdog::stop_watch,
            lama_inpaint::inpaint_image,
            lama_inpaint::undo_inpaint,
            lama_inpaint::save_inpaint_draft,
            lama_inpaint::get_inpaint_draft_state,
            lama_inpaint::discard_inpaint_draft,
            lama_inpaint::stop_lama_inpaint,
            lama_inpaint::clean_watermarks_batch,
            lama_inpaint::cancel_watermark_clean,
        ])
        .setup(|app| {
            // Restore the watch folders persisted from the last session so the
            // Image Watchdog panel shows them immediately on launch.
            use tauri::Manager;
            let state = app.state::<watchdog::WatchdogAppState>();
            watchdog::init_folders(app.handle(), &state);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // Make sure llama-server dies with the app so it can't orphan and
            // hold VRAM after the window closes.
            if let tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit = event {
                use tauri::Manager;
                let process_arc = app_handle.state::<LlamaServerState>().process.clone();
                let child_opt = process_arc.lock().ok().and_then(|mut p| p.take());
                if let Some(mut child) = child_opt {
                    kill_llama_process(&mut child, app_handle);
                }
                lama_inpaint::shutdown_worker();
                lama_inpaint::cleanup_all_drafts();
            }
        });
}

#[cfg(test)]
mod thumbnail_tests {
    use super::*;
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn cache_tracks_subsecond_edits_size_path_and_resolution() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("image.png");
        fs::write(&path, b"first").unwrap();
        let set_time = |nanos| {
            fs::File::options().write(true).open(&path).unwrap()
                .set_modified(UNIX_EPOCH + Duration::new(1_700_000_000, nanos)).unwrap();
        };
        set_time(100_000_000);
        let first = thumb_cache_key(&path, 200).unwrap();
        set_time(200_000_000);
        let edited = thumb_cache_key(&path, 200).unwrap();
        assert_ne!(first, edited);
        assert_ne!(edited, thumb_cache_key(&path, 400).unwrap());
        fs::write(&path, b"longer replacement").unwrap();
        set_time(200_000_000);
        assert_ne!(edited, thumb_cache_key(&path, 200).unwrap());
        let other = dir.join("other.png");
        fs::copy(&path, &other).unwrap();
        assert_ne!(thumb_cache_key(&path, 200), thumb_cache_key(&other, 200));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn regeneration_replaces_a_complete_cached_thumbnail() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&dir).unwrap();
        let source = dir.join("image.png");
        let target = dir.join("cached.jpg");
        image::RgbImage::from_pixel(20, 10, image::Rgb([255, 0, 0])).save(&source).unwrap();
        generate_thumbnail(&source, &target, 20).unwrap();
        image::RgbImage::from_pixel(10, 20, image::Rgb([0, 0, 255])).save(&source).unwrap();
        assert_eq!(generate_thumbnail(&source, &target, 20).unwrap(), (10, 20));
        assert_eq!(image::image_dimensions(&target).unwrap(), (10, 20));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(dir).unwrap();
    }
}
