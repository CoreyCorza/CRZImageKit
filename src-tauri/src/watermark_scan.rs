use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use tauri::{path::BaseDirectory, AppHandle, Emitter, Manager};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

static SCANNING: AtomicBool = AtomicBool::new(false);
static CANCELLED: AtomicBool = AtomicBool::new(false);
static CHILD_PID: AtomicU32 = AtomicU32::new(0);

#[tauri::command]
pub fn cancel_watermark_scan() {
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
pub async fn scan_watermarks(
    app: AppHandle,
    paths: Vec<String>,
    threshold: f32,
) -> Result<(), String> {
    if SCANNING.swap(true, Ordering::SeqCst) {
        return Err("A watermark scan is already running.".into());
    }
    CANCELLED.store(false, Ordering::SeqCst);
    let result = tauri::async_runtime::spawn_blocking(move || scan_blocking(app, paths, threshold)).await;
    CHILD_PID.store(0, Ordering::SeqCst);
    SCANNING.store(false, Ordering::SeqCst);
    result.map_err(|e| e.to_string())?
}

fn scan_blocking(app: AppHandle, paths: Vec<String>, threshold: f32) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    if !(0.0..=1.0).contains(&threshold) {
        return Err("Threshold must be between 0 and 1.".into());
    }
    if CANCELLED.load(Ordering::SeqCst) {
        return Ok(());
    }

    let detector = app.path().resolve("resources/watermark-detector.exe", BaseDirectory::Resource)
        .map_err(|e| format!("Locate bundled watermark detector: {e}"))?;
    let model = app.path().resolve("resources/watermark.onnx", BaseDirectory::Resource)
        .map_err(|e| format!("Locate bundled watermark model: {e}"))?;
    if !detector.is_file() || !model.is_file() {
        return Err("Bundled watermark detector or model is missing. Reinstall ImageKit.".into());
    }
    let mut cmd = Command::new(&detector);
    cmd.arg(&model)
        .arg(threshold.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Start watermark detector: {e}"))?;
    CHILD_PID.store(child.id(), Ordering::SeqCst);
    if CANCELLED.load(Ordering::SeqCst) {
        let _ = child.kill();
        let _ = child.wait();
        CHILD_PID.store(0, Ordering::SeqCst);
        return Ok(());
    }
    let input = serde_json::to_vec(&paths).map_err(|e| e.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(&input).map_err(|e| e.to_string())?;
    }
    let stderr = child.stderr.take().ok_or("Detector stderr unavailable")?;
    let errors = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = std::io::Read::read_to_string(&mut BufReader::new(stderr), &mut text);
        text
    });
    let stdout = child.stdout.take().ok_or("Detector stdout unavailable")?;
    for line in BufReader::new(stdout).lines() {
        let line = line.map_err(|e| e.to_string())?;
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) {
            if value.get("path").is_some() {
                let _ = app.emit("watermark-scan-progress", value);
            }
        }
    }
    let exit = child.wait().map_err(|e| e.to_string())?;
    CHILD_PID.store(0, Ordering::SeqCst);
    let detail = errors.join().unwrap_or_default();
    if CANCELLED.load(Ordering::SeqCst) {
        return Ok(());
    }
    if !exit.success() {
        return Err(format!("Watermark detector failed: {}", detail.trim()));
    }
    Ok(())
}
