import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';

// Image Watchdog side-panel tab. Ported from the standalone ImageWatchdog app and
// adapted to CRZ ImageKit's narrow, vertically-stacked side panel (the original's
// draggable horizontal splitters are dropped in favour of stacked cards). Talks to
// the `watchdog::*` Tauri commands and listens for `watchdog-*` events.

const LOG_MAX_LINES = 200;
const IMAGE_COUNT_GREEN_THRESHOLD = 30;

let els = null;
let eventsBound = false;
let stateRefreshTimer = null;

function fmtErr(e) {
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object' && typeof e.message === 'string') return e.message;
  return String(e);
}

function appendLog(line) {
  if (!els?.log) return;
  const row = document.createElement('div');
  row.className = 'wd-log-row';
  row.textContent = line;
  els.log.appendChild(row);
  while (els.log.children.length > LOG_MAX_LINES) {
    els.log.firstChild?.remove();
  }
  els.log.scrollTop = els.log.scrollHeight;
}

function scheduleStateRefresh() {
  clearTimeout(stateRefreshTimer);
  stateRefreshTimer = setTimeout(() => {
    refreshState();
  }, 120);
}

function setMonitoringUi(running, paused) {
  if (!els) return;
  els.btnStart.disabled = running;
  els.btnPause.disabled = !running;
  els.btnPause.textContent = paused ? 'Resume' : 'Pause';
  els.btnStop.disabled = !running;
  els.btnAddFolder.disabled = running;
  els.status.textContent = paused ? 'Paused' : running ? 'Monitoring' : 'Stopped';
  els.status.classList.toggle('wd-status-on', running && !paused);
  els.status.classList.toggle('wd-status-paused', running && paused);
  els.hint?.classList.toggle('dim', running);
  const dot = document.getElementById('header-watchdog-dot');
  if (dot) {
    dot.hidden = !running;
    dot.classList.toggle('is-warn', Boolean(running && paused));
  }
}

function renderFolders(paths, running) {
  if (!els?.folderList) return;
  els.folderList.replaceChildren();

  if (els.folderEmpty) els.folderEmpty.hidden = paths.length > 0;

  paths.forEach((path, idx) => {
    const li = document.createElement('li');
    li.className = 'wd-folder-item';
    li.title = path;

    const pathSpan = document.createElement('span');
    pathSpan.className = 'wd-folder-path';
    pathSpan.textContent = path;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wd-btn wd-btn-remove';
    btn.setAttribute('aria-label', 'Remove folder');
    btn.textContent = '✕';
    btn.disabled = !!running;
    btn.addEventListener('click', async () => {
      try {
        await invoke('remove_folder', { index: idx });
        await refreshState();
      } catch (err) {
        appendLog(fmtErr(err));
      }
    });

    li.append(pathSpan, btn);
    els.folderList.append(li);
  });
}

function renderFolderCounts(counts) {
  if (!els?.countsBody) return;
  els.countsBody.replaceChildren();

  if (!counts.length) {
    const empty = document.createElement('div');
    empty.className = 'wd-counts-empty';
    empty.textContent = 'No folders selected.';
    els.countsBody.append(empty);
    return;
  }

  counts.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'wd-counts-row';
    row.setAttribute('role', 'row');
    row.title = item.path;

    const name = document.createElement('span');
    name.className = 'wd-counts-name';
    name.setAttribute('role', 'cell');
    name.textContent = item.name || item.path;
    name.style.setProperty('--wd-folder-depth', String(item.depth ?? 0));

    const count = document.createElement('span');
    count.className = 'wd-counts-count';
    count.setAttribute('role', 'cell');
    const directCount = item.count ?? 0;
    const totalCount = item.total_count ?? directCount;
    count.textContent = totalCount === directCount
      ? String(directCount)
      : `${directCount} | ${totalCount}`;
    row.classList.toggle('wd-counts-row-green', totalCount >= IMAGE_COUNT_GREEN_THRESHOLD);

    row.append(name, count);
    els.countsBody.append(row);
  });
}

async function refreshState() {
  if (!els) return;
  try {
    const state = await invoke('get_watch_state');
    const running = !!state.running;
    renderFolders(state.folders ?? [], running);
    renderFolderCounts(state.folder_counts ?? []);
    setMonitoringUi(running, !!state.conversion_paused);
  } catch (e) {
    appendLog(fmtErr(e));
  }
}

export async function initWatchdogPanel() {
  els = {
    btnStart: document.getElementById('wd-btn-start'),
    btnPause: document.getElementById('wd-btn-pause'),
    btnStop: document.getElementById('wd-btn-stop'),
    status: document.getElementById('wd-status'),
    hint: document.getElementById('wd-hint'),
    btnAddFolder: document.getElementById('wd-btn-add-folder'),
    folderList: document.getElementById('wd-folder-list'),
    folderEmpty: document.getElementById('wd-folder-empty'),
    countsBody: document.getElementById('wd-counts-body'),
    log: document.getElementById('wd-log'),
  };
  if (!els.btnStart) return;

  if (!eventsBound) {
    eventsBound = true;
    try {
      await listen('watchdog-log', (ev) => {
        const line = ev.payload?.line;
        if (line) appendLog(line);
      });
      await listen('watchdog-counts-changed', scheduleStateRefresh);
    } catch (e) {
      appendLog(`Event listen: ${fmtErr(e)}`);
    }
  }

  els.btnStart.addEventListener('click', async () => {
    try {
      await invoke('start_watch');
      await refreshState();
    } catch (e) {
      appendLog(fmtErr(e));
    }
  });

  els.btnStop.addEventListener('click', async () => {
    try {
      await invoke('stop_watch');
      await refreshState();
    } catch (e) {
      appendLog(fmtErr(e));
    }
  });

  els.btnPause.addEventListener('click', async () => {
    try {
      await invoke('set_conversion_paused', {
        paused: els.btnPause.textContent !== 'Resume',
      });
      await refreshState();
    } catch (e) {
      appendLog(fmtErr(e));
    }
  });

  els.btnAddFolder.addEventListener('click', async () => {
    try {
      const selected = await open({ directory: true, multiple: false });
      if (!selected) return;
      await invoke('add_folder', { path: selected });
      await refreshState();
    } catch (e) {
      appendLog(fmtErr(e));
    }
  });

  await refreshState();
}
