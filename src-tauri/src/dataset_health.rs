use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use tauri::{path::BaseDirectory, AppHandle, Emitter, Manager};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

static ANALYZING: AtomicBool = AtomicBool::new(false);
static CANCELLED: AtomicBool = AtomicBool::new(false);
static CHILD_PID: AtomicU32 = AtomicU32::new(0);

#[tauri::command]
pub fn cancel_dataset_health() {
    CANCELLED.store(true, Ordering::SeqCst);
    let pid = CHILD_PID.load(Ordering::SeqCst);
    if pid != 0 {
        #[cfg(windows)]
        {
            let _ = Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
        }
        #[cfg(not(windows))]
        {
            let _ = Command::new("kill").arg(pid.to_string()).output();
        }
    }
}

#[tauri::command]
pub async fn analyze_dataset_health(
    app: AppHandle,
    paths: Vec<String>,
) -> Result<serde_json::Value, String> {
    if ANALYZING.swap(true, Ordering::SeqCst) {
        return Err("A dataset health analysis is already running.".into());
    }
    CANCELLED.store(false, Ordering::SeqCst);
    let result = tauri::async_runtime::spawn_blocking(move || analyze_blocking(app, paths)).await;
    CHILD_PID.store(0, Ordering::SeqCst);
    ANALYZING.store(false, Ordering::SeqCst);
    result.map_err(|e| e.to_string())?
}

fn analyze_blocking(app: AppHandle, paths: Vec<String>) -> Result<serde_json::Value, String> {
    if paths.is_empty() {
        return Err("No images to analyze.".into());
    }
    if CANCELLED.load(Ordering::SeqCst) {
        return Err("Cancelled".into());
    }

    let analyzer = app
        .path()
        .resolve("resources/dataset-health.exe", BaseDirectory::Resource)
        .map_err(|e| format!("Locate bundled dataset health analyzer: {e}"))?;
    let model = app
        .path()
        .resolve("resources/dinov2-small.onnx", BaseDirectory::Resource)
        .map_err(|e| format!("Locate bundled DINOv2 model: {e}"))?;
    if !analyzer.is_file() || !model.is_file() {
        return Err(
            "Bundled dataset health analyzer or DINOv2 model is missing. Run scripts/build-dataset-health.ps1."
                .into(),
        );
    }

    let mut cmd = Command::new(&analyzer);
    cmd.arg(&model)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Start dataset health analyzer: {e}"))?;
    CHILD_PID.store(child.id(), Ordering::SeqCst);

    if CANCELLED.load(Ordering::SeqCst) {
        let _ = child.kill();
        let _ = child.wait();
        CHILD_PID.store(0, Ordering::SeqCst);
        return Err("Cancelled".into());
    }

    let input = serde_json::to_vec(&paths).map_err(|e| e.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(&input).map_err(|e| e.to_string())?;
    }

    let stderr = child.stderr.take().ok_or("Analyzer stderr unavailable")?;
    let errors = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = std::io::Read::read_to_string(&mut BufReader::new(stderr), &mut text);
        text
    });

    let stdout = child.stdout.take().ok_or("Analyzer stdout unavailable")?;
    let mut final_report: Option<serde_json::Value> = None;

    for line in BufReader::new(stdout).lines() {
        let line = line.map_err(|e| e.to_string())?;
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) {
            match value.get("type").and_then(|v| v.as_str()) {
                Some("progress") => {
                    let _ = app.emit("dataset-health-progress", value);
                }
                Some("report") => {
                    final_report = Some(value);
                }
                _ => {}
            }
        }
    }

    let exit = child.wait().map_err(|e| e.to_string())?;
    CHILD_PID.store(0, Ordering::SeqCst);
    let detail = errors.join().unwrap_or_default();

    if CANCELLED.load(Ordering::SeqCst) {
        return Err("Cancelled".into());
    }
    if !exit.success() {
        return Err(format!("Dataset health analyzer failed: {}", detail.trim()));
    }
    final_report.ok_or_else(|| "Dataset health analyzer produced no report.".into())
}
