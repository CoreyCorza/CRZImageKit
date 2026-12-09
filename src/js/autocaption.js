import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import {
  entries,
  selectedIndices,
  interactionMode,
  setCaptionForPath,
  getCaptionForPath,
  setVerifyFlagged,
  clearAllVerifyFlags,
  verifyFlaggedPaths,
  verifyReasons,
} from './state.js';
import { syncVisibleCaptionInputsFromState, refreshVisibleVerifyFlags } from './grid.js';

let dockOpen = false;
let autocaptionDockPreferredOpen = false;
let serverPort = 8090;
let serverReady = false;
let serverStarting = false;
let runCancelled = false;
let activeContextSize = null;

const PATH_KEYS = {
  llama: 'crz-imagekit-llama-dir',
  model: 'crz-imagekit-llama-model',
  mmproj: 'crz-imagekit-llama-mmproj',
  ctx: 'crz-imagekit-llama-ctx-size',
  prompt: 'crz-imagekit-llama-prompt',
  verifyPrompt: 'crz-imagekit-llama-verify-prompt',
  thinking: 'crz-imagekit-llama-thinking',
  visionGpu: 'crz-imagekit-llama-vision-gpu',
  uncaptionedOnly: 'crz-imagekit-llama-uncaptioned-only',
};

const DEFAULT_PROMPT = 'Describe the content in the image';
const LEGACY_DEFAULT_PROMPTS = new Set([
  'Describe this image',
  'Describe the image',
]);
const CTX_DEFAULT = 4096;
const CTX_MIN = 2048;
const CTX_MAX = 32768;
const CTX_STEP = 256;
const SERVER_INTER_IMAGE_DELAY_MS = 0;
const SERVER_RETRY_BACKOFF_MS = 0;

function ui() {
  return {
    dock: document.getElementById('autocaption-dock'),
    toggleBtn: document.getElementById('btn-autocaption'),
    status: document.getElementById('auto-caption-status'),
    runBtn: document.getElementById('auto-caption-run-btn'),
    verifyBtn: document.getElementById('auto-caption-verify-btn'),
    cancelBtn: document.getElementById('auto-caption-cancel-btn'),
    verifyCancelBtn: document.getElementById('auto-caption-verify-cancel-btn'),
    terminal: document.getElementById('auto-caption-terminal'),
    terminalClear: document.getElementById('auto-caption-terminal-clear'),
    llamaPath: document.getElementById('auto-caption-llama-path'),
    modelPath: document.getElementById('auto-caption-model-path'),
    mmprojPath: document.getElementById('auto-caption-mmproj-path'),
    browseLlama: document.getElementById('auto-caption-browse-llama'),
    browseModel: document.getElementById('auto-caption-browse-model'),
    browseMmproj: document.getElementById('auto-caption-browse-mmproj'),
    ctxSlider: document.getElementById('auto-caption-ctx-slider'),
    ctxInput: document.getElementById('auto-caption-ctx'),
    prompt: document.getElementById('auto-caption-prompt'),
    verifyPrompt: document.getElementById('auto-caption-verify-prompt'),
    thinkingToggle: document.getElementById('auto-caption-thinking'),
    uncaptionedOnlyToggle: document.getElementById('auto-caption-uncaptioned-only'),
    serverToggleBtn: document.getElementById('server-toggle-btn'),
    serverCancelBtn: document.getElementById('server-cancel-btn'),
    minimizeBtn: document.getElementById('autocaption-minimize-btn'),
    vramWrap: document.getElementById('vram-bar-wrap'),
    vramLabel: document.getElementById('vram-label'),
    vramFill: document.getElementById('vram-bar-fill'),
  };
}

let terminalAutoScroll = true;

function appendLog(message) {
  const { terminal } = ui();
  if (!terminal) return;
  terminal.textContent += `${message}\n`;
  if (terminalAutoScroll) {
    terminal.scrollTop = terminal.scrollHeight;
  }
}

function initTerminalScrollTracking() {
  const { terminal } = ui();
  if (!terminal) return;
  terminal.addEventListener('scroll', () => {
    const atBottom = terminal.scrollTop + terminal.clientHeight >= terminal.scrollHeight - 20;
    terminalAutoScroll = atBottom;
  });
}

function applyAutocaptionDockOpen(open) {
  const { dock, toggleBtn } = ui();
  if (!dock) return;
  dockOpen = open;
  dock.classList.toggle('autocaption-dock--open', open);
  dock.setAttribute('aria-hidden', open ? 'false' : 'true');
  toggleBtn?.setAttribute('aria-expanded', open ? 'true' : 'false');
  toggleBtn?.setAttribute('aria-pressed', open ? 'true' : 'false');
  if (open) updateServerStatusUI();
}

export function toggleAutocaptionDock() {
  const next = !dockOpen;
  autocaptionDockPreferredOpen = next;
  applyAutocaptionDockOpen(next);
  if (next) startVramPolling();
  else stopVramPolling();
}

function getSavedPaths() {
  return {
    llamaDir: localStorage.getItem(PATH_KEYS.llama) || '',
    modelPath: localStorage.getItem(PATH_KEYS.model) || '',
    mmprojPath: localStorage.getItem(PATH_KEYS.mmproj) || '',
  };
}

function setSavedPaths({ llamaDir, modelPath, mmprojPath }) {
  if (llamaDir != null) localStorage.setItem(PATH_KEYS.llama, llamaDir);
  if (modelPath != null) localStorage.setItem(PATH_KEYS.model, modelPath);
  if (mmprojPath != null) localStorage.setItem(PATH_KEYS.mmproj, mmprojPath);
}

function updatePathDisplays() {
  const { llamaPath, modelPath, mmprojPath } = ui();
  const { llamaDir, modelPath: model, mmprojPath: mmproj } = getSavedPaths();
  if (llamaPath) {
    llamaPath.textContent = llamaDir ? (llamaDir.replace(/^.*[\\/]/, '') || llamaDir) : 'Not set';
    llamaPath.title = llamaDir;
  }
  if (modelPath) {
    modelPath.textContent = model ? (model.replace(/^.*[\\/]/, '') || model) : 'Not set';
    modelPath.title = model;
  }
  const thinkingToggle = ui().thinkingToggle;
  if (thinkingToggle) {
    const isMuse = /muse[-_]glimmer/i.test(model || '');
    thinkingToggle.disabled = isMuse;
    thinkingToggle.checked = isMuse || localStorage.getItem(PATH_KEYS.thinking) === '1';
    const label = thinkingToggle.closest('label')?.querySelector('span');
    if (label) label.textContent = isMuse ? 'Thinking (always enabled for Muse)' : 'Thinking';
  }
  if (mmprojPath) {
    mmprojPath.textContent = mmproj ? (mmproj.replace(/^.*[\\/]/, '') || mmproj) : 'Not set';
    mmprojPath.title = mmproj;
  }
  updateServerStatusUI();
}

function snapContextSize(value) {
  const n = Math.round(Number(value) / CTX_STEP) * CTX_STEP;
  if (!Number.isFinite(n)) return CTX_MIN;
  return Math.max(CTX_MIN, Math.min(CTX_MAX, n));
}

function updateContextUi(value) {
  const { ctxSlider, ctxInput } = ui();
  const v = snapContextSize(value);
  if (ctxSlider) ctxSlider.value = String(v);
  if (ctxInput) ctxInput.value = String(v);
  updateCtxRestartHint();
}

function updateCtxRestartHint() {
  const hint = document.getElementById('ctx-restart-hint');
  if (!hint) return;
  if (!serverReady || activeContextSize === null) {
    hint.classList.add('autocaption-hidden');
    return;
  }
  const { ctxInput } = ui();
  const current = snapContextSize(ctxInput?.value || CTX_DEFAULT);
  if (current !== activeContextSize) {
    hint.textContent = 'Restart server to apply';
    hint.classList.remove('autocaption-hidden');
  } else {
    hint.classList.add('autocaption-hidden');
  }
}

function getPrompt() {
  const { prompt } = ui();
  const value = prompt?.value?.trim() || '';
  return value || DEFAULT_PROMPT;
}

function updateServerStatusUI() {
  const {
    serverToggleBtn,
    serverCancelBtn,
    runBtn,
    verifyBtn,
  } = ui();
  const paths = getSavedPaths();
  const hasPaths = !!(paths.llamaDir && paths.modelPath && paths.mmprojPath);
  if (!serverToggleBtn) return;
  // Cancel is only offered while a start is in flight.
  const showCancel = serverStarting && !serverReady;
  if (serverCancelBtn) {
    serverCancelBtn.classList.toggle('autocaption-hidden', !showCancel);
    if (showCancel) serverCancelBtn.disabled = false;
  }
  if (serverReady) {
    serverToggleBtn.textContent = 'Stop Server';
    serverToggleBtn.disabled = false;
    if (runBtn) runBtn.disabled = !hasPaths;
    if (verifyBtn) verifyBtn.disabled = !hasPaths;
    return;
  }
  if (serverStarting) {
    serverToggleBtn.textContent = 'Starting Server...';
    serverToggleBtn.disabled = true;
    if (runBtn) runBtn.disabled = true;
    if (verifyBtn) verifyBtn.disabled = true;
    return;
  }
  serverToggleBtn.textContent = 'Start Server';
  serverToggleBtn.disabled = false;
  if (runBtn) runBtn.disabled = !hasPaths;
  if (verifyBtn) verifyBtn.disabled = !hasPaths;
}

async function ensureServerRunning() {
  if (serverReady) return true;
  // Another start is already in flight — wait for it to settle, don't race it.
  if (serverStarting) {
    while (serverStarting) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return serverReady;
  }

  const { llamaDir, modelPath, mmprojPath } = getSavedPaths();
  if (!llamaDir || !modelPath || !mmprojPath) {
    appendLog('Set the llama.cpp folder, model, and mmproj first.');
    return false;
  }

  const { status, ctxInput } = ui();
  const contextSize = snapContextSize(ctxInput?.value || CTX_DEFAULT);
  serverStarting = true;
  updateServerStatusUI();
  if (status) status.textContent = 'Loading model...';
  appendLog('Loading model onto GPU...');

  try {
    // start_llama_server resolves only when the model is loaded and ready,
    // or rejects with the actual reason it failed. No polling, no limbo.
    serverPort = await invoke('start_llama_server', {
      llamaDir,
      modelPath,
      mmprojPath,
      port: 8090,
      contextSize,
      mmprojOnGpu: localStorage.getItem(PATH_KEYS.visionGpu) !== '0',
    });
    serverReady = true;
    serverStarting = false;
    activeContextSize = contextSize;
    updateServerStatusUI();
    updateCtxRestartHint();
    if (status) status.textContent = 'Model loaded.';
    appendLog(`Model loaded on GPU. (ctx: ${contextSize})`);
    return true;
  } catch (error) {
    serverReady = false;
    serverStarting = false;
    updateServerStatusUI();
    const msg = String(error);
    if (/cancel/i.test(msg)) {
      if (status) status.textContent = 'Server start cancelled.';
      appendLog('Server start cancelled.');
    } else {
      if (status) status.textContent = 'Model load failed.';
      appendLog(`Model failed to load:\n${msg}`);
    }
    return false;
  }
}

async function stopServer() {
  try {
    await invoke('stop_llama_server');
  } catch {
    // noop
  }
  serverReady = false;
  serverStarting = false;
  activeContextSize = null;
  updateServerStatusUI();
  updateCtxRestartHint();
}

function getThinkingEnabled() {
  const { thinkingToggle } = ui();
  return !!thinkingToggle?.checked;
}

async function runCaptionViaServer(imagePath, prompt, retryCount = 0) {
  try {
    const caption = await invoke('caption_image', {
      imagePath,
      prompt,
      enableThinking: getThinkingEnabled(),
    });
    return caption;
  } catch (error) {
    const msg = String(error?.message || error || '');
    const retriable = msg.includes('failed to process image') || msg.includes('request_failed');
    if (retryCount < 3 && retriable) {
      // appendLog(`  Retry ${retryCount + 1}: server needs a moment...`);
      await new Promise((r) => setTimeout(r, SERVER_RETRY_BACKOFF_MS));
      return runCaptionViaServer(imagePath, prompt, retryCount + 1);
    }
    throw error;
  }
}

function selectedOrAllTargets() {
  if (interactionMode === 'select') {
    const selected = Array.from(selectedIndices)
      .sort((a, b) => a - b)
      .map((index) => entries[index])
      .filter(Boolean);
    return { mode: 'selected', items: selected };
  }
  return { mode: 'all', items: [...entries] };
}

async function runAutocaption() {
  const {
    runBtn,
    cancelBtn,
    status,
  } = ui();
  if (!entries.length) {
    status.textContent = 'No images loaded.';
    return;
  }

  const { llamaDir, modelPath, mmprojPath } = getSavedPaths();
  if (!llamaDir || !modelPath || !mmprojPath) {
    status.textContent = 'Set llama.cpp folder, model, and mmproj.';
    return;
  }

  const target = selectedOrAllTargets();
  if (target.mode === 'selected' && target.items.length === 0) {
    status.textContent = 'Select one or more images first.';
    return;
  }
  const uncaptionedOnly = !!ui().uncaptionedOnlyToggle?.checked;
  if (uncaptionedOnly) {
    target.items = target.items.filter((entry) => !getCaptionForPath(entry.path).trim());
    if (target.items.length === 0) {
      status.textContent = 'No uncaptioned images to caption.';
      appendLog('No uncaptioned images to caption.');
      return;
    }
  }

  runBtn.disabled = true;
  cancelBtn.classList.remove('autocaption-hidden');
  runCancelled = false;
  const prompt = getPrompt();

  appendLog('--- Run started ---');
  appendLog(`Target mode: ${target.mode}`);
  if (uncaptionedOnly) appendLog('Only uncaptioned images: on');
  appendLog(`Images: ${target.items.length}`);
  appendLog(`Context size: ${snapContextSize(ui().ctxInput?.value || CTX_DEFAULT)}`);

  const useServer = await ensureServerRunning();
  if (!useServer) {
    status.textContent = 'Server unavailable.';
    appendLog('Server unavailable.');
    runBtn.disabled = false;
    cancelBtn.classList.add('autocaption-hidden');
    return;
  }
  appendLog('Using server mode - model is cached in memory.');

  stopVramPolling();

  const start = Date.now();
  let completed = 0;
  try {
    for (let i = 0; i < target.items.length; i += 1) {
      if (runCancelled) {
        status.textContent = `Cancelled after ${completed}/${target.items.length} images.`;
        appendLog(`Cancelled by user after ${completed} images.`);
        break;
      }
      const entry = target.items[i];
      if (uncaptionedOnly && getCaptionForPath(entry.path).trim()) {
        appendLog(`[${i + 1}/${target.items.length}] ${entry.filename} — skipped (caption added during run)`);
        continue;
      }
      status.textContent = `Captioning ${i + 1}/${target.items.length} — ${entry.filename}`;
      appendLog(`[${i + 1}/${target.items.length}] ${entry.filename}`);

      if (i > 0) {
        await new Promise((r) => setTimeout(r, SERVER_INTER_IMAGE_DELAY_MS));
      }

      const imageStart = Date.now();
      let caption;
      try {
        caption = await runCaptionViaServer(entry.path, prompt);
      } catch (err) {
        const msg = String(err?.message || err || '');
        if (msg.includes('exceed_context_size') || msg.includes('exceeds the available context size')) {
          appendLog(`  -> SKIPPED (image too large for current context size, increase it and retry)`);
          continue;
        }
        throw err;
      }

      if (uncaptionedOnly && getCaptionForPath(entry.path).trim()) {
        appendLog('  -> SKIPPED (caption added during run)');
        continue;
      }

      setCaptionForPath(entry.path, caption);
      try {
        await invoke('save_caption_sidecars', { captions: { [entry.path]: caption } });
      } catch (err) {
        appendLog(`  Sidecar save warning: ${String(err)}`);
      }
      syncVisibleCaptionInputsFromState();
      completed += 1;
      const sec = ((Date.now() - imageStart) / 1000).toFixed(1);
      appendLog(`  -> OK (${sec}s)`);
      await new Promise((r) => requestAnimationFrame(r));
    }
  } catch (error) {
    status.textContent = `Error after ${completed}/${target.items.length}: ${String(error)}`;
    appendLog(`Error: ${String(error)}`);
    runBtn.disabled = false;
    cancelBtn.classList.add('autocaption-hidden');
    startVramPolling();
    return;
  }

  startVramPolling();

  if (!runCancelled) {
    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    const avgTime = completed > 0
      ? ((Date.now() - start) / 1000 / completed).toFixed(1)
      : '?';
    status.textContent = `Done. Captioned ${completed} image${completed !== 1 ? 's' : ''} in ${elapsed}s (avg ${avgTime}s/img).`;
    appendLog(`Done. Captioned ${completed} image(s) in ${elapsed}s (avg ${avgTime}s/image).`);
  }
  runBtn.disabled = false;
  cancelBtn.classList.add('autocaption-hidden');
}

const DEFAULT_VERIFY_PROMPT = `You are a caption accuracy checker. You will be shown an image and a caption that was written to describe it.

Check if the caption accurately describes:
- The viewing angle / camera perspective
- Body pose and position
- Number of people/subjects
- Key physical details

Caption to verify:
"{CAPTION}"

Respond with ONLY one of:
PASS - if the caption is accurate
FAIL: [brief reason] - if the caption has errors

Be strict about viewing angles and poses. If the caption says "from behind" but the image shows a front view, that's a FAIL.`;

function getVerifyPrompt() {
  const { verifyPrompt } = ui();
  const value = verifyPrompt?.value?.trim() || '';
  return value || DEFAULT_VERIFY_PROMPT;
}

async function runVerifyCaptions() {
  const {
    runBtn,
    verifyBtn,
    verifyCancelBtn,
    status,
  } = ui();
  const cancelBtn = verifyCancelBtn;
  if (!entries.length) {
    status.textContent = 'No images loaded.';
    return;
  }

  const { llamaDir, modelPath, mmprojPath } = getSavedPaths();
  if (!llamaDir || !modelPath || !mmprojPath) {
    status.textContent = 'Set llama.cpp folder, model, and mmproj.';
    return;
  }

  const target = selectedOrAllTargets();
  if (target.mode === 'selected' && target.items.length === 0) {
    status.textContent = 'Select one or more images first.';
    return;
  }

  const itemsWithCaptions = target.items.filter(e => {
    const cap = getCaptionForPath(e.path);
    return cap && cap.trim().length > 0;
  });

  if (itemsWithCaptions.length === 0) {
    status.textContent = 'No captions to verify.';
    return;
  }

  runBtn.disabled = true;
  verifyBtn.disabled = true;
  cancelBtn.classList.remove('autocaption-hidden');
  runCancelled = false;

  const autofix = document.getElementById('auto-caption-autofix')?.checked ?? false;

  appendLog('--- Verify started ---');
  appendLog(`Images with captions: ${itemsWithCaptions.length}`);
  if (autofix) appendLog('Auto-fix enabled — failed captions will be rewritten.');

  const useServer = await ensureServerRunning();
  if (!useServer) {
    status.textContent = 'Server unavailable.';
    appendLog('Server unavailable.');
    runBtn.disabled = false;
    verifyBtn.disabled = false;
    cancelBtn.classList.add('autocaption-hidden');
    return;
  }

  stopVramPolling();
  clearAllVerifyFlags();
  refreshVisibleVerifyFlags();

  const start = Date.now();
  let completed = 0;
  let flagged = 0;
  try {
    for (let i = 0; i < itemsWithCaptions.length; i += 1) {
      if (runCancelled) {
        status.textContent = `Verify cancelled after ${completed}/${itemsWithCaptions.length}. Flagged: ${flagged}`;
        appendLog(`Cancelled after ${completed} images. Flagged: ${flagged}`);
        break;
      }
      const entry = itemsWithCaptions[i];
      const caption = getCaptionForPath(entry.path);
      status.textContent = `Verifying ${i + 1}/${itemsWithCaptions.length} — ${entry.filename}`;

      const prompt = getVerifyPrompt().replace('{CAPTION}', caption);

      const imageStart = Date.now();
      const response = await runCaptionViaServer(entry.path, prompt);
      const trimmed = response.trim();
      const passed = trimmed.toUpperCase().startsWith('PASS');

      if (!passed) {
        flagged += 1;
        const reason = trimmed.startsWith('FAIL:') ? trimmed.slice(5).trim() : trimmed;
        setVerifyFlagged(entry.path, reason);
        appendLog(`[${i + 1}/${itemsWithCaptions.length}] ${entry.filename} — FAIL: ${reason}`);

        if (autofix) {
          status.textContent = `Fixing ${i + 1}/${itemsWithCaptions.length} — ${entry.filename}`;
          const fixPrompt = `Here is a caption that was written for this image:\n"${caption}"\n\nThe following issue was identified: ${reason}\n\nRewrite the caption to fix this issue. Keep the same style, length, and detail level. Only fix what was wrong. Output ONLY the corrected caption, nothing else.`;
          const fixedCaption = await runCaptionViaServer(entry.path, fixPrompt);
          if (fixedCaption && fixedCaption.trim().length > 0) {
            setCaptionForPath(entry.path, fixedCaption.trim());
            try {
              await invoke('save_caption_sidecars', { captions: { [entry.path]: fixedCaption.trim() } });
            } catch (err) {
              appendLog(`  Sidecar save warning: ${String(err)}`);
            }
            syncVisibleCaptionInputsFromState();
            appendLog(`  -> Fixed`);
          }
        }
      } else {
        appendLog(`[${i + 1}/${itemsWithCaptions.length}] ${entry.filename} — PASS`);
      }

      completed += 1;
      refreshVisibleVerifyFlags();
      const sec = ((Date.now() - imageStart) / 1000).toFixed(1);
      appendLog(`  (${sec}s)`);
      await new Promise((r) => requestAnimationFrame(r));
    }
  } catch (error) {
    status.textContent = `Verify error after ${completed}: ${String(error)}`;
    appendLog(`Error: ${String(error)}`);
    runBtn.disabled = false;
    verifyBtn.disabled = false;
    cancelBtn.classList.add('autocaption-hidden');
    startVramPolling();
    return;
  }

  startVramPolling();

  if (!runCancelled) {
    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    status.textContent = `Verify done. ${flagged} flagged out of ${completed} in ${elapsed}s.`;
    appendLog(`Verify done. ${flagged} flagged / ${completed} checked in ${elapsed}s.`);
  }
  runBtn.disabled = false;
  verifyBtn.disabled = false;
  cancelBtn.classList.add('autocaption-hidden');
}

let vramInterval = null;
async function updateVram() {
  const { vramWrap, vramLabel, vramFill } = ui();
  if (!vramWrap || !vramLabel || !vramFill) return;
  try {
    const gpu = await invoke('get_gpu_vram');
    const used = Number(gpu.used_mb || 0);
    const total = Number(gpu.total_mb || 0);
    const pct = total > 0 ? (used / total) * 100 : 0;
    vramLabel.textContent = `VRAM ${used} / ${total} MB`;
    vramFill.style.width = `${pct.toFixed(1)}%`;
    vramFill.classList.remove('warn', 'critical');
    if (pct >= 90) vramFill.classList.add('critical');
    else if (pct >= 80) vramFill.classList.add('warn');
    vramWrap.classList.remove('autocaption-hidden');
  } catch {
    vramWrap.classList.add('autocaption-hidden');
    stopVramPolling();
  }
}

function startVramPolling() {
  if (vramInterval) return;
  updateVram();
  vramInterval = setInterval(updateVram, 2000);
}

function stopVramPolling() {
  if (!vramInterval) return;
  clearInterval(vramInterval);
  vramInterval = null;
}

async function refreshServerStatusFromBackend() {
  try {
    const status = await invoke('get_llama_server_status');
    serverReady = !!status?.running;
    if (status?.port) serverPort = status.port;
  } catch {
    serverReady = false;
  }
  updateServerStatusUI();
}

function initBindings() {
  const { uncaptionedOnlyToggle } = ui();
  if (uncaptionedOnlyToggle) {
    uncaptionedOnlyToggle.checked = localStorage.getItem(PATH_KEYS.uncaptionedOnly) === '1';
    uncaptionedOnlyToggle.addEventListener('change', () => {
      localStorage.setItem(PATH_KEYS.uncaptionedOnly, uncaptionedOnlyToggle.checked ? '1' : '0');
    });
  }
  const visionGpu = document.getElementById('auto-caption-vision-gpu');
  if (visionGpu) {
    visionGpu.checked = localStorage.getItem(PATH_KEYS.visionGpu) !== '0';
    visionGpu.addEventListener('change', () => {
      localStorage.setItem(PATH_KEYS.visionGpu, visionGpu.checked ? '1' : '0');
      appendLog('Vision processor changed. Restart the server to apply.');
    });
  }
  const {
    browseLlama,
    browseModel,
    browseMmproj,
    runBtn,
    cancelBtn,
    terminalClear,
    ctxSlider,
    ctxInput,
    prompt,
    serverToggleBtn,
  } = ui();

  browseLlama?.addEventListener('click', async () => {
    const selected = await open({ directory: true, multiple: false });
    if (!selected || typeof selected !== 'string') return;
    setSavedPaths({ llamaDir: selected });
    updatePathDisplays();
  });

  browseModel?.addEventListener('click', async () => {
    const selected = await open({ multiple: false, filters: [{ name: 'GGUF', extensions: ['gguf'] }] });
    if (!selected || typeof selected !== 'string') return;
    setSavedPaths({ modelPath: selected });
    updatePathDisplays();
  });

  browseMmproj?.addEventListener('click', async () => {
    const selected = await open({ multiple: false, filters: [{ name: 'GGUF', extensions: ['gguf'] }] });
    if (!selected || typeof selected !== 'string') return;
    setSavedPaths({ mmprojPath: selected });
    updatePathDisplays();
  });

  ctxSlider?.addEventListener('input', () => {
    updateContextUi(ctxSlider.value);
    localStorage.setItem(PATH_KEYS.ctx, String(snapContextSize(ctxSlider.value)));
  });
  ctxInput?.addEventListener('change', () => {
    updateContextUi(ctxInput.value);
    localStorage.setItem(PATH_KEYS.ctx, String(snapContextSize(ctxInput.value)));
  });

  prompt?.addEventListener('input', () => {
    localStorage.setItem(PATH_KEYS.prompt, prompt.value);
  });

  const { verifyPrompt } = ui();
  verifyPrompt?.addEventListener('input', () => {
    localStorage.setItem(PATH_KEYS.verifyPrompt, verifyPrompt.value);
  });

  const { thinkingToggle } = ui();
  thinkingToggle?.addEventListener('change', () => {
    localStorage.setItem(PATH_KEYS.thinking, thinkingToggle.checked ? '1' : '0');
  });

  runBtn?.addEventListener('click', runAutocaption);

  const { verifyBtn } = ui();
  verifyBtn?.addEventListener('click', runVerifyCaptions);

  cancelBtn?.addEventListener('click', async () => {
    runCancelled = true;
    try {
      await invoke('cancel_llama_caption');
    } catch {
      // noop
    }
  });

  terminalClear?.addEventListener('click', () => {
    const { terminal } = ui();
    if (terminal) terminal.textContent = '';
  });

  document.getElementById('auto-caption-clear-flags')?.addEventListener('click', () => {
    clearAllVerifyFlags();
    refreshVisibleVerifyFlags();
    appendLog('All verify flags cleared.');
  });

  document.getElementById('auto-caption-save-flags')?.addEventListener('click', () => {
    const data = {};
    for (const path of verifyFlaggedPaths) {
      data[path] = verifyReasons.get(path) || '';
    }
    localStorage.setItem('crz-imagekit-verify-flags', JSON.stringify(data));
    appendLog(`Saved ${verifyFlaggedPaths.size} verify flags.`);
  });

  document.getElementById('auto-caption-load-flags')?.addEventListener('click', () => {
    try {
      const raw = localStorage.getItem('crz-imagekit-verify-flags');
      if (!raw) { appendLog('No saved flags found.'); return; }
      const data = JSON.parse(raw);
      clearAllVerifyFlags();
      for (const [path, reason] of Object.entries(data)) {
        setVerifyFlagged(path, reason);
      }
      refreshVisibleVerifyFlags();
      appendLog(`Loaded ${Object.keys(data).length} verify flags.`);
    } catch {
      appendLog('Failed to load flags.');
    }
  });

  const { verifyCancelBtn, minimizeBtn } = ui();
  verifyCancelBtn?.addEventListener('click', async () => {
    runCancelled = true;
    try {
      await invoke('cancel_llama_caption');
    } catch {
      // noop
    }
  });

  minimizeBtn?.addEventListener('click', () => {
    const panel = document.querySelector('.autocaption-panel');
    if (panel) panel.classList.toggle('autocaption-panel--minimized');
  });

  serverToggleBtn?.addEventListener('click', async () => {
    if (serverReady) {
      await stopServer();
      return;
    }
    await ensureServerRunning();
  });

  const { serverCancelBtn } = ui();
  serverCancelBtn?.addEventListener('click', async () => {
    if (!serverStarting) return;
    const { status } = ui();
    serverCancelBtn.disabled = true;
    if (status) status.textContent = 'Cancelling server start...';
    appendLog('Cancelling server start...');
    try {
      // Kills the stalling llama-server; the in-flight start_llama_server call
      // then rejects and ensureServerRunning() resets the UI.
      await invoke('cancel_llama_server_start');
    } catch (e) {
      appendLog(`Cancel error: ${String(e)}`);
    }
  });
}

function hydrateStoredInputs() {
  const { ctxInput, prompt, verifyPrompt, thinkingToggle } = ui();
  updatePathDisplays();

  if (thinkingToggle && !thinkingToggle.disabled) {
    thinkingToggle.checked = localStorage.getItem(PATH_KEYS.thinking) === '1';
  }

  const savedCtx = localStorage.getItem(PATH_KEYS.ctx);
  updateContextUi(savedCtx || CTX_DEFAULT);

  const savedPrompt = localStorage.getItem(PATH_KEYS.prompt);
  if (!prompt) return;
  if (savedPrompt == null) {
    prompt.value = DEFAULT_PROMPT;
    return;
  }
  if (LEGACY_DEFAULT_PROMPTS.has(savedPrompt.trim())) {
    prompt.value = DEFAULT_PROMPT;
    localStorage.setItem(PATH_KEYS.prompt, DEFAULT_PROMPT);
    return;
  }
  prompt.value = savedPrompt;

  const savedVerifyPrompt = localStorage.getItem(PATH_KEYS.verifyPrompt);
  if (verifyPrompt && savedVerifyPrompt != null) {
    verifyPrompt.value = savedVerifyPrompt;
  } else if (verifyPrompt && !savedVerifyPrompt) {
    verifyPrompt.value = DEFAULT_VERIFY_PROMPT;
  }
}

export function syncAutocaptionDockWithCaptionMode(captionModeActive) {
  if (!captionModeActive) {
    applyAutocaptionDockOpen(false);
    stopVramPolling();
    return;
  }
  if (autocaptionDockPreferredOpen) {
    applyAutocaptionDockOpen(true);
    startVramPolling();
  }
}

const SERVER_LOG_SHOW = [
  { match: 'found 1 CUDA', rewrite: (l) => {
    const m = l.match(/found \d+ CUDA.*?Total VRAM:\s*(\d+)\s*MiB/);
    return m ? `GPU detected (${m[1]} MiB VRAM)` : null;
  }},
  { match: 'Device 0:', rewrite: (l) => {
    const m = l.match(/Device 0:\s*(.+?),\s*compute/);
    return m ? `GPU: ${m[1]}` : null;
  }},
  { match: "loading model '", rewrite: (l) => {
    const m = l.match(/loading model '.*[/\\](.+?)'/);
    return m ? `Loading model: ${m[1]}` : null;
  }},
  { match: 'file type   =', rewrite: (l) => {
    const m = l.match(/file type\s*=\s*(.+)/);
    return m ? `Quantization: ${m[1].trim()}` : null;
  }},
  { match: 'file size   =', rewrite: (l) => {
    const m = l.match(/file size\s*=\s*(.+)/);
    return m ? `Model size: ${m[1].trim()}` : null;
  }},
  { match: 'model type            =', rewrite: (l) => {
    const m = l.match(/model type\s*=\s*(.+)/);
    return m ? `Model type: ${m[1].trim()}` : null;
  }},
  { match: 'CUDA0 model buffer', rewrite: (l) => {
    const m = l.match(/(\d+[\d.]*)\s*MiB/);
    return m ? `GPU memory used by model: ${m[1]} MiB` : null;
  }},
  { match: 'loaded multimodal model', rewrite: (l) => {
    const m = l.match(/[/\\]([^/\\]+?)'/);
    return m ? `Vision model loaded: ${m[1]}` : null;
  }},
  { match: 'main: model loaded', rewrite: () => 'Model loaded successfully.' },
  { match: 'server is listening on', rewrite: (l) => {
    const m = l.match(/(http\S+)/);
    return m ? `Server listening on ${m[1]}` : null;
  }},
  { match: 'prompt eval time', rewrite: (l) => {
    const m = l.match(/(\d+[\d.]*)\s*ms\s*\/\s*(\d+)\s*tokens.*?([\d.]+)\s*tokens per second/);
    return m ? `Prompt: ${m[2]} tokens, ${m[3]} tok/s` : null;
  }},
  { match: 'eval time =', rewrite: (l) => {
    if (l.includes('prompt eval')) return null;
    const m = l.match(/(\d+[\d.]*)\s*ms\s*\/\s*(\d+)\s*tokens.*?([\d.]+)\s*tokens per second/);
    return m ? `Generation: ${m[2]} tokens, ${m[3]} tok/s` : null;
  }},
  { match: 'Server stopped.', rewrite: (l) => l },
  { match: 'Warning: process', rewrite: (l) => l },
  { match: 'failed to restore kv cache', rewrite: () => null },
  { match: 'state_seq_set_data', rewrite: () => null },
  { match: 'send_error', rewrite: (l) => {
    const m = l.match(/error:\s*(.+)/);
    return m ? `Server error: ${m[1]}` : null;
  }},
  { match: 'error', caseSensitive: false, rewrite: (l) => {
    if (l.includes('send_error')) return null;
    if (l.includes('n_ctx_seq')) return null;
    if (l.includes('logit bias')) return null;
    return l;
  }},
];

function shouldShowServerLog(line) {
  const clean = line.replace(/\[server\]\s*/g, '').replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!clean) return false;
  for (const rule of SERVER_LOG_SHOW) {
    const haystack = rule.caseSensitive === false ? clean.toLowerCase() : clean;
    const needle = rule.caseSensitive === false ? rule.match.toLowerCase() : rule.match;
    if (haystack.includes(needle)) {
      const out = rule.rewrite(clean);
      // A rule matched: show its rewrite, or hide it if it explicitly returns null.
      return out == null ? false : out;
    }
  }
  // While the model is loading, show every raw line — never go silent during the
  // one phase where things actually go wrong. Once ready, keep the curated view.
  if (!serverReady) return clean;
  return false;
}

export function initAutocaption() {
  // Apply this machine's requested Muse upgrade once; preserve later user choices.
  const setupKey = 'crz-imagekit-muse-b11491-setup';
  if (!localStorage.getItem(setupKey)) {
    const previous = Object.fromEntries(Object.values(PATH_KEYS).map(key => [key, localStorage.getItem(key)]));
    localStorage.setItem(`${setupKey}-backup`, JSON.stringify(previous));
    setSavedPaths({
      llamaDir: String.raw`G:\Coding\llama\llama-b11491-bin-win-cuda-12.4-x64`,
      modelPath: String.raw`C:\Users\CRZ\Documents\New folder\Muse-Glimmer-30B-uncensored.Q3_K_M.gguf`,
      mmprojPath: String.raw`C:\Users\CRZ\Documents\New folder\Muse-Glimmer-30B-uncensored.mmproj-Q8_0.gguf`,
    });
    localStorage.setItem(PATH_KEYS.ctx, '4096');
    localStorage.setItem(PATH_KEYS.visionGpu, '0');
    localStorage.setItem(setupKey, '1');
  }
  const panel = document.querySelector('.autocaption-panel');
  if (panel) {
    for (const eventName of ['pointerdown', 'mousedown', 'click', 'dblclick', 'contextmenu']) {
      panel.addEventListener(eventName, (event) => event.stopPropagation());
    }
  }

  document.getElementById('btn-autocaption')?.addEventListener('click', () => {
    toggleAutocaptionDock();
  });
  initBindings();
  hydrateStoredInputs();
  refreshServerStatusFromBackend();
  initTerminalScrollTracking();
  listen('caption-log', (event) => {
    if (!event.payload) return;
    const line = String(event.payload);
    const result = shouldShowServerLog(line);
    if (result === true) appendLog(line);
    else if (typeof result === 'string') appendLog(result);
  });
}
