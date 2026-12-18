use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{path::BaseDirectory, AppHandle, Emitter, Manager};
use uuid::Uuid;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const MAX_DRAFT_STEPS: usize = 15;

struct LamaWorker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    backend: String,
}

static WORKER: OnceLock<Mutex<Option<LamaWorker>>> = OnceLock::new();
static DRAFT_STACK: OnceLock<Mutex<HashMap<String, Vec<PathBuf>>>> = OnceLock::new();
static REQ_ID: AtomicU64 = AtomicU64::new(1);
static BATCH_RUNNING: AtomicBool = AtomicBool::new(false);
static BATCH_CANCELLED: AtomicBool = AtomicBool::new(false);

fn worker_lock() -> &'static Mutex<Option<LamaWorker>> {
    WORKER.get_or_init(|| Mutex::new(None))
}

fn draft_lock() -> &'static Mutex<HashMap<String, Vec<PathBuf>>> {
    DRAFT_STACK.get_or_init(|| Mutex::new(HashMap::new()))
}

fn draft_dir() -> Result<PathBuf, String> {
    let dir = std::env::temp_dir()
        .join("crz-imagekit")
        .join("heal-drafts");
    fs::create_dir_all(&dir).map_err(|e| format!("Create heal drafts dir: {e}"))?;
    Ok(dir)
}

fn remove_files_quiet(paths: Vec<PathBuf>) {
    for p in paths {
        let _ = fs::remove_file(p);
    }
}

fn kill_child(child: &mut Child) {
    let pid = child.id();
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    }
    #[cfg(not(windows))]
    {
        let _ = child.kill();
    }
    let _ = child.wait();
}

pub fn shutdown_worker() {
    if let Ok(mut guard) = worker_lock().lock() {
        if let Some(mut w) = guard.take() {
            let _ = writeln!(w.stdin, "{{\"cmd\":\"quit\"}}");
            let _ = w.stdin.flush();
            kill_child(&mut w.child);
        }
    }
}

pub fn cleanup_all_drafts() {
    let to_remove: Vec<PathBuf> = if let Ok(mut map) = draft_lock().lock() {
        map.drain().flat_map(|(_, v)| v).collect()
    } else {
        vec![]
    };
    remove_files_quiet(to_remove);
}

fn spawn_worker(app: &AppHandle) -> Result<LamaWorker, String> {
    let exe = app
        .path()
        .resolve("resources/lama-inpaint.exe", BaseDirectory::Resource)
        .map_err(|e| format!("Locate bundled Big-LaMa worker: {e}"))?;
    let model = app
        .path()
        .resolve("resources/lama_fp32.onnx", BaseDirectory::Resource)
        .map_err(|e| format!("Locate bundled Big-LaMa ONNX model: {e}"))?;
    if !exe.is_file() || !model.is_file() {
        return Err(
            "Bundled Big-LaMa worker or lama_fp32.onnx model is missing. Run scripts/build-lama-inpaint.ps1."
                .into(),
        );
    }

    let mut cmd = Command::new(&exe);
    cmd.arg(&model)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Start Big-LaMa worker: {e}"))?;
    let stdin = child.stdin.take().ok_or("Big-LaMa stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("Big-LaMa stdout unavailable")?;
    let mut reader = BufReader::new(stdout);

    let mut ready_line = String::new();
    let n = reader
        .read_line(&mut ready_line)
        .map_err(|e| format!("Read Big-LaMa startup: {e}"))?;
    if n == 0 {
        kill_child(&mut child);
        return Err("Big-LaMa worker exited before becoming ready.".into());
    }
    let ready: serde_json::Value = serde_json::from_str(ready_line.trim())
        .map_err(|e| format!("Invalid Big-LaMa startup response: {e}"))?;
    if !ready.get("ready").and_then(|v| v.as_bool()).unwrap_or(false) {
        kill_child(&mut child);
        return Err(format!("Big-LaMa failed to initialize: {}", ready_line.trim()));
    }
    let backend = ready
        .get("backend")
        .and_then(|v| v.as_str())
        .unwrap_or("CPU")
        .to_string();

    Ok(LamaWorker {
        child,
        stdin,
        stdout: reader,
        backend,
    })
}

fn send_request(
    app: &AppHandle,
    payload: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let mut guard = worker_lock()
        .lock()
        .map_err(|_| "Big-LaMa worker lock poisoned".to_string())?;

    let need_spawn = match guard.as_mut() {
        Some(w) => matches!(w.child.try_wait(), Ok(Some(_)) | Err(_)),
        None => true,
    };
    if need_spawn {
        if let Some(mut old) = guard.take() {
            kill_child(&mut old.child);
        }
        *guard = Some(spawn_worker(app)?);
    }

    let worker = guard.as_mut().ok_or("Big-LaMa worker unavailable")?;
    let line = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    if let Err(e) = writeln!(worker.stdin, "{line}").and_then(|_| worker.stdin.flush()) {
        if let Some(mut old) = guard.take() {
            kill_child(&mut old.child);
        }
        let mut fresh = spawn_worker(app)?;
        writeln!(fresh.stdin, "{line}")
            .and_then(|_| fresh.stdin.flush())
            .map_err(|e2| format!("Write to Big-LaMa worker failed ({e} / {e2})"))?;
        *guard = Some(fresh);
    }

    let worker = guard.as_mut().ok_or("Big-LaMa worker unavailable")?;
    let mut resp_line = String::new();
    let n = worker
        .stdout
        .read_line(&mut resp_line)
        .map_err(|e| format!("Read Big-LaMa response: {e}"))?;
    if n == 0 {
        if let Some(mut old) = guard.take() {
            kill_child(&mut old.child);
        }
        return Err("Big-LaMa worker terminated unexpectedly.".into());
    }
    let mut resp: serde_json::Value = serde_json::from_str(resp_line.trim())
        .map_err(|e| format!("Parse Big-LaMa response: {e}"))?;
    if resp.get("backend").is_none() {
        resp["backend"] = serde_json::Value::String(worker.backend.clone());
    }
    Ok(resp)
}

fn atomic_copy_file(src: &Path, dst: &Path) -> Result<(), String> {
    let parent = dst.parent().unwrap_or_else(|| Path::new("."));
    let name = dst
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("image");
    let tmp = parent.join(format!(".{name}.heal-save.tmp"));
    fs::copy(src, &tmp).map_err(|e| format!("Write healed temp file: {e}"))?;
    if let Err(e) = fs::rename(&tmp, dst) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Replace target image: {e}"));
    }
    Ok(())
}

/// Non-destructive preview inpaint: reads from the latest draft (or original if none),
/// writes to a new temp draft file, and never touches the original file on disk until
/// `save_inpaint_draft` is called.
#[tauri::command]
pub async fn inpaint_image(
    app: AppHandle,
    path: String,
    boxes: Option<Vec<[f64; 4]>>,
    mask_png_b64: Option<String>,
    pad_px: Option<i32>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let source_path = {
            let map = draft_lock()
                .lock()
                .map_err(|_| "Draft lock poisoned".to_string())?;
            map.get(&path)
                .and_then(|s| s.last())
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| path.clone())
        };

        let ext = Path::new(&path)
            .extension()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("png");
        let draft_out = draft_dir()?.join(format!("{}.{ext}", Uuid::new_v4()));
        let draft_out_str = draft_out.to_string_lossy().into_owned();

        let id = REQ_ID.fetch_add(1, Ordering::Relaxed);
        let mut req = serde_json::json!({
            "id": id,
            "path": source_path,
            "output_path": draft_out_str,
        });
        if let Some(b) = boxes {
            req["boxes"] = serde_json::json!(b);
        }
        if let Some(m) = mask_png_b64 {
            req["mask_png_b64"] = serde_json::Value::String(m);
        }
        if let Some(p) = pad_px {
            req["pad_px"] = serde_json::json!(p);
        }

        let mut resp = send_request(&app, &req)?;
        let ok = resp.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
        let changed = resp
            .get("changed")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if !ok {
            let _ = fs::remove_file(&draft_out);
            let err = resp
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Inpaint failed");
            return Err(err.to_string());
        }
        if !changed {
            let _ = fs::remove_file(&draft_out);
            let current = draft_lock()
                .lock()
                .ok()
                .and_then(|m| m.get(&path).map(|s| (s.last().cloned(), s.len())))
                .unwrap_or((None, 0));
            resp["draft_path"] = current
                .0
                .map(|p| serde_json::Value::String(p.to_string_lossy().into_owned()))
                .unwrap_or(serde_json::Value::Null);
            resp["undo_count"] = serde_json::json!(current.1);
            return Ok(resp);
        }

        let undo_count = {
            let mut map = draft_lock()
                .lock()
                .map_err(|_| "Draft lock poisoned".to_string())?;
            let stack = map.entry(path.clone()).or_default();
            stack.push(draft_out.clone());
            if stack.len() > MAX_DRAFT_STEPS {
                let evicted = stack.remove(0);
                let _ = fs::remove_file(evicted);
            }
            stack.len()
        };

        resp["draft_path"] = serde_json::Value::String(draft_out_str);
        resp["undo_count"] = serde_json::json!(undo_count);
        Ok(resp)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn undo_inpaint(path: String) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (removed, next_draft, remaining) = {
            let mut map = draft_lock()
                .lock()
                .map_err(|_| "Draft lock poisoned".to_string())?;
            let stack = match map.get_mut(&path) {
                Some(s) if !s.is_empty() => s,
                _ => {
                    return Ok(serde_json::json!({
                        "draft_path": serde_json::Value::Null,
                        "undo_count": 0,
                    }));
                }
            };
            let popped = stack.pop();
            let next = stack.last().cloned();
            let rem = stack.len();
            if rem == 0 {
                map.remove(&path);
            }
            (popped, next, rem)
        };
        if let Some(p) = removed {
            let _ = fs::remove_file(p);
        }
        Ok(serde_json::json!({
            "draft_path": next_draft.map(|p| p.to_string_lossy().into_owned()),
            "undo_count": remaining,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_inpaint_draft(path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let latest = {
            let map = draft_lock()
                .lock()
                .map_err(|_| "Draft lock poisoned".to_string())?;
            map.get(&path).and_then(|s| s.last()).cloned()
        };
        let Some(src) = latest else {
            return Ok(false);
        };
        atomic_copy_file(&src, Path::new(&path))?;
        let removed = {
            let mut map = draft_lock()
                .lock()
                .map_err(|_| "Draft lock poisoned".to_string())?;
            map.remove(&path).unwrap_or_default()
        };
        remove_files_quiet(removed);
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn get_inpaint_draft_state(path: String) -> serde_json::Value {
    let (draft_path, undo_count) = draft_lock()
        .lock()
        .ok()
        .and_then(|m| {
            m.get(&path).map(|s| {
                (
                    s.last().map(|p| p.to_string_lossy().into_owned()),
                    s.len(),
                )
            })
        })
        .unwrap_or((None, 0));
    serde_json::json!({
        "draft_path": draft_path,
        "undo_count": undo_count,
    })
}

#[tauri::command]
pub fn discard_inpaint_draft(path: Option<String>) {
    let to_remove: Vec<PathBuf> = if let Ok(mut map) = draft_lock().lock() {
        if let Some(p) = path {
            map.remove(&p).unwrap_or_default()
        } else {
            map.drain().flat_map(|(_, v)| v).collect()
        }
    } else {
        vec![]
    };
    remove_files_quiet(to_remove);
}

#[tauri::command]
pub fn stop_lama_inpaint() {
    shutdown_worker();
}

#[derive(Debug, Clone, Deserialize)]
pub struct WatermarkCleanItem {
    pub path: String,
    pub boxes: Vec<[f64; 4]>,
}

#[derive(Debug, Clone, Serialize)]
struct WatermarkCleanProgress {
    path: String,
    draft_path: Option<String>,
    ok: bool,
    changed: bool,
    error: Option<String>,
    backend: String,
    done: usize,
    total: usize,
}

#[tauri::command]
pub fn cancel_watermark_clean() {
    BATCH_CANCELLED.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub async fn clean_watermarks_batch(
    app: AppHandle,
    items: Vec<WatermarkCleanItem>,
    draft_only: Option<bool>,
) -> Result<serde_json::Value, String> {
    if BATCH_RUNNING.swap(true, Ordering::SeqCst) {
        return Err("A watermark clean batch is already running.".into());
    }
    BATCH_CANCELLED.store(false, Ordering::SeqCst);
    let use_drafts = draft_only.unwrap_or(false);
    let result = tauri::async_runtime::spawn_blocking(move || {
        let total = items.len();
        let mut cleaned = 0usize;
        let mut errors = 0usize;
        let mut backend = String::new();
        let mut prepared: Vec<serde_json::Value> = Vec::new();

        for (idx, item) in items.into_iter().enumerate() {
            if BATCH_CANCELLED.load(Ordering::SeqCst) {
                break;
            }
            if item.boxes.is_empty() {
                let _ = app.emit(
                    "watermark-clean-progress",
                    WatermarkCleanProgress {
                        path: item.path,
                        draft_path: None,
                        ok: true,
                        changed: false,
                        error: None,
                        backend: backend.clone(),
                        done: idx + 1,
                        total,
                    },
                );
                continue;
            }

            let draft_target: Option<PathBuf> = if use_drafts {
                let ext = Path::new(&item.path)
                    .extension()
                    .and_then(|s| s.to_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("png");
                match draft_dir() {
                    Ok(dir) => Some(dir.join(format!("{}.{ext}", Uuid::new_v4()))),
                    Err(e) => {
                        errors += 1;
                        let _ = app.emit(
                            "watermark-clean-progress",
                            WatermarkCleanProgress {
                                path: item.path,
                                draft_path: None,
                                ok: false,
                                changed: false,
                                error: Some(e),
                                backend: backend.clone(),
                                done: idx + 1,
                                total,
                            },
                        );
                        continue;
                    }
                }
            } else {
                None
            };

            let id = REQ_ID.fetch_add(1, Ordering::Relaxed);
            let mut req = serde_json::json!({
                "id": id,
                "path": item.path,
                "boxes": item.boxes,
            });
            if let Some(ref out_p) = draft_target {
                req["output_path"] = serde_json::Value::String(out_p.to_string_lossy().into_owned());
            }

            match send_request(&app, &req) {
                Ok(resp) => {
                    if let Some(b) = resp.get("backend").and_then(|v| v.as_str()) {
                        backend = b.to_string();
                    }
                    let ok = resp.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                    let changed = resp
                        .get("changed")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let err = resp
                        .get("error")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());

                    let mut emitted_draft: Option<String> = None;
                    if ok && changed {
                        cleaned += 1;
                        if let Some(out_p) = draft_target {
                            let out_str = out_p.to_string_lossy().into_owned();
                            // Store in DRAFT_STACK so save_inpaint_draft / discard_inpaint_draft work directly
                            let replaced = if let Ok(mut map) = draft_lock().lock() {
                                map.insert(item.path.clone(), vec![out_p]).unwrap_or_default()
                            } else {
                                vec![]
                            };
                            remove_files_quiet(replaced);
                            prepared.push(serde_json::json!({
                                "path": item.path,
                                "draft_path": out_str,
                                "boxes": item.boxes,
                            }));
                            emitted_draft = Some(out_str);
                        }
                    } else {
                        if let Some(out_p) = draft_target {
                            let _ = fs::remove_file(out_p);
                        }
                        if !ok {
                            errors += 1;
                        }
                    }

                    let _ = app.emit(
                        "watermark-clean-progress",
                        WatermarkCleanProgress {
                            path: item.path,
                            draft_path: emitted_draft,
                            ok,
                            changed,
                            error: err,
                            backend: backend.clone(),
                            done: idx + 1,
                            total,
                        },
                    );
                }
                Err(e) => {
                    if let Some(out_p) = draft_target {
                        let _ = fs::remove_file(out_p);
                    }
                    errors += 1;
                    let _ = app.emit(
                        "watermark-clean-progress",
                        WatermarkCleanProgress {
                            path: item.path,
                            draft_path: None,
                            ok: false,
                            changed: false,
                            error: Some(e),
                            backend: backend.clone(),
                            done: idx + 1,
                            total,
                        },
                    );
                }
            }
        }

        shutdown_worker();

        Ok(serde_json::json!({
            "cleaned": cleaned,
            "errors": errors,
            "total": total,
            "cancelled": BATCH_CANCELLED.load(Ordering::SeqCst),
            "backend": backend,
            "prepared": prepared,
        }))
    })
    .await;

    BATCH_RUNNING.store(false, Ordering::SeqCst);
    result.map_err(|e| e.to_string())?
}
