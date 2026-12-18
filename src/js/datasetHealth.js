import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  entries,
  selectedIndices,
  interactionMode,
  currentFolder,
  thumbPathsByPath,
  thumbDims,
  thumbDimsByPath,
  setVerifyFlagged,
  clearVerifyFlagged,
  verifyReasons,
  removeCaptionsForPaths,
  removeBookmarksForPaths,
  getCaptionForPath,
  onCaptionChanged,
  imageCountEl,
  emptyState,
  isEditDatasetActive,
} from './state.js';
import {
  refreshVisibleVerifyFlags,
  removeEntriesByPaths,
  refreshVisibleBookmarkStyles,
  notifyBookmarkListeners,
} from './grid.js';
import {
  DEFAULT_SIM_THRESHOLD,
  DEFAULT_OUTLIER_Z,
  scoreTone,
  aspectBucketForDims,
  computeLiveHealthSummary,
} from './datasetHealthScoring.js';

const SIM_THRESHOLD_KEY = 'crz-imagekit-health-sim-threshold';
const OUTLIER_Z_KEY = 'crz-imagekit-health-outlier-z';
const HEALTH_REASON_PREFIX = 'Health: ';

export { DEFAULT_SIM_THRESHOLD, DEFAULT_OUTLIER_Z, computeLiveHealthSummary };

function fileNameFromPath(p) {
  const s = String(p || '').replace(/[/\\]+$/, '');
  const m = s.match(/[^/\\]+$/);
  return m ? m[0] : s;
}

function clearHealthFlagsOnly() {
  let cleared = 0;
  for (const [path, reason] of [...verifyReasons.entries()]) {
    if (!reason || !reason.includes(HEALTH_REASON_PREFIX)) continue;
    const kept = reason
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith(HEALTH_REASON_PREFIX));
    if (kept.length > 0) {
      setVerifyFlagged(path, kept.join('; '));
    } else {
      clearVerifyFlagged(path);
    }
    cleared += 1;
  }
  refreshVisibleVerifyFlags();
  return cleared;
}

function applyHealthFlags(paths, tagLabel) {
  clearHealthFlagsOnly();
  const reasonText = `${HEALTH_REASON_PREFIX}${tagLabel}`;
  for (const path of paths) {
    const prev = verifyReasons.get(path);
    if (!prev) {
      setVerifyFlagged(path, reasonText);
    } else if (!prev.includes(reasonText)) {
      setVerifyFlagged(path, `${prev}; ${reasonText}`);
    }
  }
  refreshVisibleVerifyFlags();
}

function setHeaderDotState(dotEl, state) {
  if (!dotEl) return;
  dotEl.classList.remove('is-warn', 'is-bad', 'is-pulse');
  if (!state) {
    dotEl.hidden = true;
    return;
  }
  dotEl.hidden = false;
  if (state === 'running') {
    dotEl.classList.add('is-pulse');
  } else if (state === 'warn') {
    dotEl.classList.add('is-warn');
  } else if (state === 'bad') {
    dotEl.classList.add('is-bad');
  }
}

export function initDatasetHealth({ jumpToPath } = {}) {
  const analyzeBtn = document.getElementById('health-analyze-btn');
  const cancelBtn = document.getElementById('health-cancel-btn');
  const clearFlagsBtn = document.getElementById('health-clear-flags-btn');
  const statusEl = document.getElementById('health-status');
  const progressWrap = document.getElementById('health-progress-wrap');
  const progressFill = document.getElementById('health-progress-fill');
  const resultsEl = document.getElementById('health-results');
  const aspectBoxEl = document.getElementById('health-aspect-box');
  const captionsBoxEl = document.getElementById('health-captions-box');
  const hudWrapEl = document.getElementById('capsule-hud-bars');
  const hudAspectEl = document.getElementById('capsule-hud-aspect');
  const hudCaptionsEl = document.getElementById('capsule-hud-captions');
  const staleNoteEl = document.getElementById('health-stale-note');
  const headerDot = document.getElementById('header-health-dot');
  if (!analyzeBtn || !resultsEl) return;

  let running = false;
  let cancelled = false;
  let lastReport = null;
  let analyzedFolder = null;
  let analyzedCount = 0;
  let simThreshold = Number(localStorage.getItem(SIM_THRESHOLD_KEY)) || DEFAULT_SIM_THRESHOLD;
  let outlierZ = Number(localStorage.getItem(OUTLIER_Z_KEY)) || DEFAULT_OUTLIER_Z;
  if (!Number.isFinite(simThreshold) || simThreshold < 0.76 || simThreshold > 0.96) simThreshold = DEFAULT_SIM_THRESHOLD;
  if (!Number.isFinite(outlierZ) || outlierZ < 1.5 || outlierZ > 3.5) outlierZ = DEFAULT_OUTLIER_Z;

  // Preserve open/closed state of collapsible sections across live slider re-renders
  const openSections = new Set(['redundancy', 'outliers', 'hotspots']);

  function thumbSrc(path) {
    return convertFileSrc(thumbPathsByPath.get(path) || path);
  }

  function makeThumbButton(path, badgeText = '') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dh-thumb-btn';
    const fname = fileNameFromPath(path);
    const img = document.createElement('img');
    img.className = 'dh-thumb-img';
    img.src = thumbSrc(path);
    img.alt = fname;
    img.loading = 'lazy';
    img.decoding = 'async';
    btn.appendChild(img);
    if (badgeText) {
      const badge = document.createElement('span');
      badge.className = 'dh-thumb-badge';
      badge.textContent = badgeText;
      btn.appendChild(badge);
    }
    btn.addEventListener('click', () => {
      jumpToPath?.(path);
    });
    return btn;
  }

  function pruneDeletedPathFromReport(deletedPath) {
    if (!lastReport) return;
    if (lastReport.redundancy?.pairs) {
      lastReport.redundancy.pairs = lastReport.redundancy.pairs.filter(
        (p) => p.pathA !== deletedPath && p.pathB !== deletedPath,
      );
    }
    if (lastReport.outliers?.items) {
      lastReport.outliers.items = lastReport.outliers.items.filter((o) => o.path !== deletedPath);
    }
    if (Array.isArray(lastReport.hotspots)) {
      const nextTotal = Math.max(1, (lastReport.total || 1) - 1);
      lastReport.hotspots = lastReport.hotspots
        .map((h) => {
          const paths = (h.paths || []).filter((p) => p !== deletedPath);
          return { ...h, paths, count: paths.length, share: paths.length / nextTotal };
        })
        .filter((h) => h.count >= 3);
    }
    if (typeof lastReport.total === 'number' && lastReport.total > 0) {
      lastReport.total -= 1;
    }
    analyzedCount = entries.length;
    clearVerifyFlagged(deletedPath);
    refreshVisibleVerifyFlags();
  }

  async function deleteDuplicateImage(path) {
    try {
      const result = await invoke('delete_files', { paths: [path] });
      const failed = Array.isArray(result?.failed) ? result.failed : [];
      if (failed.length > 0) {
        statusEl.textContent = `Delete failed: ${failed[0]}`;
        return;
      }
      removeCaptionsForPaths([path]);
      removeBookmarksForPaths([path]);
      removeEntriesByPaths([path]);
      refreshVisibleBookmarkStyles();
      notifyBookmarkListeners();
      if (imageCountEl) {
        if (entries.length > 0) {
          imageCountEl.textContent = `${entries.length} images`;
        } else {
          imageCountEl.textContent = '';
          imageCountEl.classList.remove('visible');
          if (emptyState) {
            emptyState.classList.remove('hidden');
            const emptyText = emptyState.querySelector('.empty-state-text');
            if (emptyText) emptyText.textContent = 'No images found in this folder';
          }
        }
      }
      pruneDeletedPathFromReport(path);
      statusEl.textContent = `Deleted ${fileNameFromPath(path)} and its caption.`;
      renderReport();
    } catch (err) {
      statusEl.textContent = `Delete failed: ${String(err)}`;
    }
  }

  function makePairSide(path, pct) {
    const wrap = document.createElement('div');
    wrap.className = 'dh-pair-side';
    const thumbBtn = makeThumbButton(path, '', `Similarity ${pct} — click to jump`);
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'dh-pair-del-btn';
    const fname = fileNameFromPath(path);
    delBtn.setAttribute('aria-label', `Delete ${fname} and caption`);
    delBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void deleteDuplicateImage(path);
    });
    wrap.append(thumbBtn, delBtn);
    return wrap;
  }

  function computeLiveAspectCounts() {
    const counts = { square: 0, landscape: 0, portrait: 0 };
    let measured = 0;
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      const d = thumbDims.get(i) || (e?.path ? thumbDimsByPath.get(e.path) : null);
      if (!d) continue;
      const b = aspectBucketForDims(d.width, d.height);
      if (b) {
        counts[b] += 1;
        measured += 1;
      }
    }
    return { counts, measured };
  }

  function renderHudBars() {
    if (!hudWrapEl || !hudAspectEl || !hudCaptionsEl) return;
    if (entries.length === 0 || isEditDatasetActive()) {
      hudWrapEl.hidden = true;
      return;
    }
    hudWrapEl.hidden = false;

    // 1. Aspect ratios pill
    const isFreshReport = Boolean(lastReport && analyzedFolder === currentFolder && analyzedCount === entries.length);
    let counts;
    let totalDims = 0;
    if (isFreshReport && lastReport.aspect?.counts) {
      counts = lastReport.aspect.counts;
      totalDims = (counts.square || 0) + (counts.landscape || 0) + (counts.portrait || 0);
    } else {
      const live = computeLiveAspectCounts();
      counts = live.counts;
      totalDims = live.measured;
    }

    if (totalDims === 0) {
      hudAspectEl.innerHTML = `<div class="capsule-hud-bar" data-tooltip="Aspect Ratios: reading dimensions…"></div>`;
    } else {
      const sq = counts.square || 0;
      const la = counts.landscape || 0;
      const po = counts.portrait || 0;
      const pctSq = (sq / totalDims) * 100;
      const pctLa = (la / totalDims) * 100;
      const pctPo = (po / totalDims) * 100;
      const segs = [];
      if (sq > 0) segs.push(`<div class="capsule-hud-seg capsule-hud-seg--sq" style="width:${pctSq.toFixed(2)}%" data-tooltip="Square: ${sq} (${Math.round(pctSq)}%)"></div>`);
      if (la > 0) segs.push(`<div class="capsule-hud-seg capsule-hud-seg--la" style="width:${pctLa.toFixed(2)}%" data-tooltip="Landscape: ${la} (${Math.round(pctLa)}%)"></div>`);
      if (po > 0) segs.push(`<div class="capsule-hud-seg capsule-hud-seg--po" style="width:${pctPo.toFixed(2)}%" data-tooltip="Portrait: ${po} (${Math.round(pctPo)}%)"></div>`);
      hudAspectEl.innerHTML = `<div class="capsule-hud-bar">${segs.join('')}</div>`;
    }

    // 2. Captions pill
    const total = entries.length;
    let captioned = 0;
    for (const e of entries) {
      const text = e?.path ? getCaptionForPath(e.path) : '';
      if (text && text.trim().length > 0) captioned += 1;
    }
    const missing = total - captioned;
    const pctDone = (captioned / total) * 100;
    const pctMiss = (missing / total) * 100;
    const capSegs = [];
    if (captioned > 0) capSegs.push(`<div class="capsule-hud-seg capsule-hud-seg--done" style="width:${pctDone.toFixed(2)}%" data-tooltip="Captioned: ${captioned} / ${total} (${Math.round(pctDone)}%)"></div>`);
    if (missing > 0) capSegs.push(`<div class="capsule-hud-seg capsule-hud-seg--miss" style="width:${pctMiss.toFixed(2)}%" data-tooltip="Missing captions: ${missing} / ${total} (${Math.round(pctMiss)}%)"></div>`);
    hudCaptionsEl.innerHTML = `<div class="capsule-hud-bar">${capSegs.join('')}</div>`;
  }

  let hudRaf = 0;
  function scheduleHudRefresh() {
    if (hudRaf) return;
    hudRaf = requestAnimationFrame(() => {
      hudRaf = 0;
      renderHudBars();
    });
  }

  function renderAspectTopBar() {
    renderHudBars();
    if (!aspectBoxEl) return;
    const isFreshReport = Boolean(lastReport && analyzedFolder === currentFolder && analyzedCount === entries.length);
    let counts;
    let total = 0;
    if (isFreshReport && lastReport.aspect?.counts) {
      counts = lastReport.aspect.counts;
      total = (counts.square || 0) + (counts.landscape || 0) + (counts.portrait || 0);
    } else {
      const live = computeLiveAspectCounts();
      counts = live.counts;
      total = live.measured;
    }

    if (entries.length === 0) {
      aspectBoxEl.innerHTML = '<div class="dh-aspect-empty">Open a folder to view aspect-ratio balance.</div>';
      return;
    }
    if (total === 0) {
      aspectBoxEl.innerHTML = '<div class="dh-aspect-empty">Reading image dimensions…</div>';
      return;
    }

    const pctSq = Math.round(((counts.square || 0) / total) * 100);
    const pctLa = Math.round(((counts.landscape || 0) / total) * 100);
    const pctPo = Math.round(((counts.portrait || 0) / total) * 100);

    const ent = isFreshReport ? (lastReport.aspect?.entanglement || null) : null;
    let pillHtml = '';
    if (ent) {
      const entTone = ent.detected ? 'bad' : (ent.tested && ent.zScore >= 2.2) ? 'warn' : 'good';
      const entLabel = ent.detected ? `Entangled (${ent.zScore.toFixed(1)}σ)` : 'Balanced';
      pillHtml = `<span class="dh-pill dh-pill--${entTone}">${entLabel}</span>`;
    }

    let entNoteHtml = '';
    if (ent && ent.detected) {
      const [b1, b2] = ent.comparedBuckets || ['bucket A', 'bucket B'];
      entNoteHtml = `<p class="dh-ent-note is-alert">Style–aspect entanglement: ${b1} vs ${b2} cluster in distinct visual styles (z = +${ent.zScore.toFixed(1)}σ, p = ${ent.pValue}).</p>`;
    } else if (ent && ent.tested) {
      const [b1, b2] = ent.comparedBuckets || ['bucket A', 'bucket B'];
      entNoteHtml = `<p class="dh-ent-note">No style–aspect entanglement between ${b1} and ${b2} (z = ${ent.zScore >= 0 ? '+' : ''}${ent.zScore.toFixed(1)}σ).</p>`;
    }

    aspectBoxEl.innerHTML = `
      <div class="dh-aspect-head">
        <span class="dh-aspect-title">Aspect Ratios</span>
        ${pillHtml}
      </div>
      <div class="dh-aspect-bar">
        <div class="dh-aspect-seg dh-aspect-seg--sq" style="width:${pctSq}%"></div>
        <div class="dh-aspect-seg dh-aspect-seg--la" style="width:${pctLa}%"></div>
        <div class="dh-aspect-seg dh-aspect-seg--po" style="width:${pctPo}%"></div>
      </div>
      <div class="dh-aspect-legend">
        <span><i class="dh-dot dh-dot--sq"></i>Square ${counts.square || 0} (${pctSq}%)</span>
        <span><i class="dh-dot dh-dot--la"></i>Landscape ${counts.landscape || 0} (${pctLa}%)</span>
        <span><i class="dh-dot dh-dot--po"></i>Portrait ${counts.portrait || 0} (${pctPo}%)</span>
      </div>
      ${entNoteHtml}
    `;
  }

  function renderCaptionsTopBar() {
    renderHudBars();
    if (!captionsBoxEl) return;
    const total = entries.length;
    if (total === 0) {
      captionsBoxEl.innerHTML = '<div class="dh-aspect-empty">Open a folder to view caption coverage.</div>';
      return;
    }
    const missingPaths = [];
    let captioned = 0;
    for (const e of entries) {
      const text = e?.path ? getCaptionForPath(e.path) : '';
      if (text && text.trim().length > 0) captioned += 1;
      else if (e?.path) missingPaths.push(e.path);
    }
    const missing = total - captioned;
    const pctDone = Math.round((captioned / total) * 100);
    const pctMiss = 100 - pctDone;
    const pillTone = missing === 0 ? 'good' : (captioned === 0 ? 'bad' : 'warn');
    const pillText = missing === 0 ? '100% captioned' : `${missing} missing`;

    captionsBoxEl.innerHTML = `
      <div class="dh-aspect-head">
        <span class="dh-aspect-title">Captions</span>
        <div class="dh-aspect-head-right">
          ${missing > 0 ? '<button type="button" class="dh-mini-btn dh-cap-flag-btn">Flag missing</button>' : ''}
          <span class="dh-pill dh-pill--${pillTone}">${pillText}</span>
        </div>
      </div>
      <div class="dh-aspect-bar">
        <div class="dh-aspect-seg dh-cap-seg--done" style="width:${pctDone}%"></div>
        <div class="dh-aspect-seg dh-cap-seg--miss" style="width:${pctMiss}%"></div>
      </div>
      <div class="dh-aspect-legend">
        <span><i class="dh-dot dh-dot--done"></i>Captioned ${captioned} (${pctDone}%)</span>
        <span><i class="dh-dot dh-dot--miss"></i>Missing ${missing} (${pctMiss}%)</span>
      </div>
    `;

    captionsBoxEl.querySelector('.dh-cap-flag-btn')?.addEventListener('click', () => {
      applyHealthFlags(missingPaths, 'Missing caption');
      statusEl.textContent = `Flagged ${missingPaths.length} image${missingPaths.length === 1 ? '' : 's'} missing captions.`;
    });
  }

  function checkStaleBanner() {
    if (!staleNoteEl) return;
    if (!lastReport) {
      staleNoteEl.hidden = true;
      return;
    }
    const stale = analyzedFolder !== currentFolder || analyzedCount !== entries.length;
    staleNoteEl.hidden = !stale;
  }

  function renderReport() {
    renderAspectTopBar();
    renderCaptionsTopBar();
    if (!lastReport) {
      resultsEl.hidden = true;
      resultsEl.replaceChildren();
      return;
    }
    resultsEl.hidden = false;
    checkStaleBanner();

    const summary = computeLiveHealthSummary(lastReport, simThreshold, outlierZ);
    const tone = scoreTone(summary.score);
    setHeaderDotState(headerDot, tone);

    const frag = document.createDocumentFragment();

    // 1. Score hero card
    const hero = document.createElement('div');
    hero.className = `dh-hero dh-hero--${tone}`;
    hero.innerHTML = `
      <div class="dh-score-ring dh-score-ring--${tone}">
        <span class="dh-score-num">${summary.score}</span>
        <span class="dh-score-grade">${summary.grade}</span>
      </div>
      <div class="dh-hero-meta">
        <div class="dh-hero-verdict"></div>
        <div class="dh-hero-sub">${lastReport.total} images · mean sim ${(lastReport.coherence?.meanSimilarity ?? 0).toFixed(2)} · ${lastReport.backend || 'CPU'}</div>
      </div>
    `;
    hero.querySelector('.dh-hero-verdict').textContent = summary.verdict;
    frag.appendChild(hero);

    // Helper to build collapsible section
    function makeSection(key, title, pillText, pillTone, buildBody) {
      const sec = document.createElement('div');
      sec.className = 'dh-section';
      const isOpen = openSections.has(key);

      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'dh-section-head';
      head.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      head.innerHTML = `
        <span class="dh-section-chevron" aria-hidden="true">▸</span>
        <span class="dh-section-title"></span>
        <span class="dh-pill dh-pill--${pillTone}"></span>
      `;
      head.querySelector('.dh-section-title').textContent = title;
      head.querySelector('.dh-pill').textContent = pillText;

      const body = document.createElement('div');
      body.className = 'dh-section-body';
      body.hidden = !isOpen;
      if (isOpen) sec.classList.add('is-open');

      head.addEventListener('click', () => {
        const next = body.hidden;
        body.hidden = !next;
        sec.classList.toggle('is-open', next);
        head.setAttribute('aria-expanded', next ? 'true' : 'false');
        if (next) openSections.add(key);
        else openSections.delete(key);
      });

      buildBody(body);
      sec.append(head, body);
      return sec;
    }

    // ── Section 1: Semantic Redundancy ──
    const redCount = summary.redundantPairs.length;
    const redTone = redCount === 0 ? 'good' : redCount <= 4 ? 'warn' : 'bad';
    frag.appendChild(makeSection(
      'redundancy',
      'Too Similar',
      redCount === 0 ? 'Clean' : `${redCount} pair${redCount === 1 ? '' : 's'}`,
      redTone,
      (body) => {
        const atDefaultSim = Math.abs(simThreshold - DEFAULT_SIM_THRESHOLD) < 0.001;
        const ctrl = document.createElement('div');
        ctrl.className = 'dh-slider-row';
        ctrl.innerHTML = `
          <span class="dh-slider-label">Threshold</span>
          <input type="range" class="popover-slider dh-sim-slider" min="0.76" max="0.96" step="0.01" value="${simThreshold.toFixed(2)}">
          <span class="dh-slider-val">${Math.round(simThreshold * 100)}%</span>
          <button type="button" class="dh-slider-reset" aria-label="Reset threshold to default (${Math.round(DEFAULT_SIM_THRESHOLD * 100)}%)" ${atDefaultSim ? 'disabled' : ''}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
          </button>
        `;
        const slider = ctrl.querySelector('input');
        const valEl = ctrl.querySelector('.dh-slider-val');
        const resetBtn = ctrl.querySelector('.dh-slider-reset');
        slider.addEventListener('input', () => {
          simThreshold = Number(slider.value);
          valEl.textContent = `${Math.round(simThreshold * 100)}%`;
          resetBtn.disabled = Math.abs(simThreshold - DEFAULT_SIM_THRESHOLD) < 0.001;
        });
        slider.addEventListener('change', () => {
          localStorage.setItem(SIM_THRESHOLD_KEY, simThreshold.toFixed(2));
          renderReport();
        });
        resetBtn.addEventListener('click', () => {
          simThreshold = DEFAULT_SIM_THRESHOLD;
          localStorage.removeItem(SIM_THRESHOLD_KEY);
          renderReport();
        });
        body.appendChild(ctrl);

        if (redCount === 0) {
          const p = document.createElement('p');
          p.className = 'dh-empty';
          p.textContent = `No image pairs above ${Math.round(simThreshold * 100)}% visual similarity.`;
          body.appendChild(p);
          return;
        }

        const actRow = document.createElement('div');
        actRow.className = 'dh-action-row';
        const flagBtn = document.createElement('button');
        flagBtn.type = 'button';
        flagBtn.className = 'dh-mini-btn';
        flagBtn.textContent = `Flag ${summary.redundantPaths.length} redundant`;
        flagBtn.addEventListener('click', () => {
          applyHealthFlags(summary.redundantPaths, `Redundant (>=${Math.round(simThreshold * 100)}%)`);
          statusEl.textContent = `Flagged ${summary.redundantPaths.length} redundant image(s) in gallery.`;
        });
        actRow.appendChild(flagBtn);
        body.appendChild(actRow);

        const list = document.createElement('div');
        list.className = 'dh-pair-list';
        for (const pair of summary.redundantPairs) {
          const row = document.createElement('div');
          row.className = 'dh-pair-row';
          const pct = `${Math.round(pair.similarity * 100)}%`;
          row.append(
            makePairSide(pair.pathA, pct),
            Object.assign(document.createElement('span'), { className: 'dh-pair-sim', textContent: pct }),
            makePairSide(pair.pathB, pct),
          );
          list.appendChild(row);
        }
        body.appendChild(list);
      },
    ));

    // ── Section 2: Visual Outliers ──
    const outCount = summary.outlierPaths.length;
    const outTone = outCount === 0 ? 'good' : outCount <= 3 ? 'warn' : 'bad';
    frag.appendChild(makeSection(
      'outliers',
      'Visual Outliers',
      outCount === 0 ? 'Clean' : `${outCount} flagged`,
      outTone,
      (body) => {
        const atDefaultZ = Math.abs(outlierZ - DEFAULT_OUTLIER_Z) < 0.01;
        const ctrl = document.createElement('div');
        ctrl.className = 'dh-slider-row';
        ctrl.innerHTML = `
          <span class="dh-slider-label">Sensitivity</span>
          <input type="range" class="popover-slider" min="1.5" max="3.5" step="0.1" value="${outlierZ.toFixed(1)}">
          <span class="dh-slider-val">${outlierZ.toFixed(1)}σ</span>
          <button type="button" class="dh-slider-reset" aria-label="Reset sensitivity to default (${DEFAULT_OUTLIER_Z.toFixed(1)}σ)" ${atDefaultZ ? 'disabled' : ''}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
          </button>
        `;
        const slider = ctrl.querySelector('input');
        const valEl = ctrl.querySelector('.dh-slider-val');
        const resetBtn = ctrl.querySelector('.dh-slider-reset');
        slider.addEventListener('input', () => {
          outlierZ = Number(slider.value);
          valEl.textContent = `${outlierZ.toFixed(1)}σ`;
          resetBtn.disabled = Math.abs(outlierZ - DEFAULT_OUTLIER_Z) < 0.01;
        });
        slider.addEventListener('change', () => {
          localStorage.setItem(OUTLIER_Z_KEY, outlierZ.toFixed(1));
          renderReport();
        });
        resetBtn.addEventListener('click', () => {
          outlierZ = DEFAULT_OUTLIER_Z;
          localStorage.removeItem(OUTLIER_Z_KEY);
          renderReport();
        });
        body.appendChild(ctrl);

        if (outCount > 0) {
          const actRow = document.createElement('div');
          actRow.className = 'dh-action-row';
          const flagBtn = document.createElement('button');
          flagBtn.type = 'button';
          flagBtn.className = 'dh-mini-btn';
          flagBtn.textContent = `Flag ${outCount} outlier${outCount === 1 ? '' : 's'}`;
          flagBtn.addEventListener('click', () => {
            applyHealthFlags(summary.outlierPaths, 'Visual outlier');
            statusEl.textContent = `Flagged ${outCount} outlier image(s) in gallery.`;
          });
          actRow.appendChild(flagBtn);
          body.appendChild(actRow);
        }

        const label = document.createElement('div');
        label.className = 'dh-sub-label';
        label.textContent = outCount > 0
          ? 'Farthest from dataset mean (highlighted above threshold):'
          : 'No strong outliers — top farthest from dataset mean:';
        body.appendChild(label);

        const strip = document.createElement('div');
        strip.className = 'dh-thumb-grid';
        const showItems = (lastReport.outliers?.items || []).slice(0, Math.max(8, outCount));
        for (const item of showItems) {
          const isHit = item.zScore >= outlierZ && item.distance >= 0.34;
          const btn = makeThumbButton(
            item.path,
            `${item.zScore >= 0 ? '+' : ''}${item.zScore.toFixed(1)}σ`,
            `Distance ${item.distance.toFixed(2)} (${item.zScore >= 0 ? '+' : ''}${item.zScore.toFixed(2)}σ from median)`,
          );
          if (isHit) btn.classList.add('is-flagged');
          strip.appendChild(btn);
        }
        body.appendChild(strip);
      },
    ));

    // ── Section 3: Dominant Subject Hotspots ──
    const hotspots = lastReport.hotspots || [];
    const maxHotShare = hotspots.reduce((m, h) => Math.max(m, h.share || 0), 0);
    const hotTone = maxHotShare >= 0.22 ? 'bad' : maxHotShare >= 0.15 ? 'warn' : 'good';
    frag.appendChild(makeSection(
      'hotspots',
      'Subject Hotspots',
      hotspots.length === 0 ? 'Balanced' : `${hotspots.length} group${hotspots.length === 1 ? '' : 's'}`,
      hotTone,
      (body) => {
        if (hotspots.length === 0) {
          const p = document.createElement('p');
          p.className = 'dh-empty';
          p.textContent = 'No tightly concentrated subject sub-clusters dominating this folder.';
          body.appendChild(p);
          return;
        }
        for (let idx = 0; idx < hotspots.length; idx += 1) {
          const h = hotspots[idx];
          const card = document.createElement('div');
          card.className = 'dh-cluster-card';
          const head = document.createElement('div');
          head.className = 'dh-cluster-head';
          head.innerHTML = `<span class="dh-cluster-title">Hotspot #${idx + 1} · ${h.count} imgs (${Math.round(h.share * 100)}%, avg ${Math.round(h.avgSimilarity * 100)}%)</span>`;
          const flagBtn = document.createElement('button');
          flagBtn.type = 'button';
          flagBtn.className = 'dh-mini-btn';
          flagBtn.textContent = 'Flag';
          flagBtn.addEventListener('click', () => {
            applyHealthFlags(h.paths, `Hotspot #${idx + 1}`);
            statusEl.textContent = `Flagged ${h.count} image(s) in Hotspot #${idx + 1}.`;
          });
          head.appendChild(flagBtn);
          card.appendChild(head);

          const thumbs = document.createElement('div');
          thumbs.className = 'dh-thumb-row';
          for (const p of (h.paths || [])) {
            thumbs.appendChild(makeThumbButton(p));
          }
          card.appendChild(thumbs);
          body.appendChild(card);
        }
      },
    ));

    resultsEl.replaceChildren(frag);
  }

  clearFlagsBtn?.addEventListener('click', () => {
    const count = clearHealthFlagsOnly();
    statusEl.textContent = count > 0
      ? `Cleared ${count} health flag${count === 1 ? '' : 's'}.`
      : 'No health flags to clear.';
  });

  analyzeBtn.addEventListener('click', async () => {
    if (running) return;
    const targets = interactionMode === 'select'
      ? [...selectedIndices].sort((a, b) => a - b).map((i) => entries[i]).filter(Boolean)
      : [...entries];
    if (targets.length < 2) {
      statusEl.textContent = targets.length === 0
        ? (interactionMode === 'select' ? 'Select images to analyze.' : 'No images loaded.')
        : 'Load at least 2 images to run Dataset Health.';
      return;
    }

    running = true;
    cancelled = false;
    setHeaderDotState(headerDot, 'running');
    analyzeBtn.disabled = true;
    if (clearFlagsBtn) clearFlagsBtn.disabled = true;
    if (cancelBtn) cancelBtn.hidden = false;
    if (progressWrap) progressWrap.hidden = false;
    if (progressFill) progressFill.style.transform = 'scaleX(0)';

    const paths = targets.map((e) => e.path);
    statusEl.textContent = `Embedding 0/${paths.length} images with DINOv2…`;

    let unlisten;
    try {
      unlisten = await listen('dataset-health-progress', (event) => {
        const p = event.payload;
        if (!p) return;
        const done = Number(p.done || 0);
        const total = Math.max(1, Number(p.total || paths.length));
        const pct = Math.max(0, Math.min(1, done / total));
        if (progressFill) progressFill.style.transform = `scaleX(${pct})`;
        const dev = p.backend === 'GPU' ? 'GPU' : (p.backend || '');
        if (p.phase === 'analyzing') {
          statusEl.textContent = `Computing similarity, outliers & clusters (${dev})…`;
        } else {
          statusEl.textContent = `Embedding ${done}/${total}${dev ? ` (${dev})` : ''}…`;
        }
      });

      const report = await invoke('analyze_dataset_health', { paths });
      lastReport = report;
      analyzedFolder = currentFolder;
      analyzedCount = entries.length;
      if (progressFill) progressFill.style.transform = 'scaleX(1)';
      const errs = report.errors?.length || 0;
      statusEl.textContent = `Analyzed ${report.total} images (${report.backend || 'CPU'})${errs ? `, ${errs} read error${errs === 1 ? '' : 's'}` : ''}.`;
      renderReport();
    } catch (err) {
      const msg = String(err);
      if (cancelled || msg.includes('Cancelled')) {
        statusEl.textContent = 'Analysis cancelled.';
      } else {
        statusEl.textContent = `Health analysis failed: ${msg}`;
      }
      setHeaderDotState(headerDot, lastReport ? scoreTone(computeLiveHealthSummary(lastReport, simThreshold, outlierZ).score) : null);
    } finally {
      unlisten?.();
      running = false;
      analyzeBtn.disabled = false;
      if (clearFlagsBtn) clearFlagsBtn.disabled = false;
      if (cancelBtn) cancelBtn.hidden = true;
      if (progressWrap) progressWrap.hidden = true;
    }
  });

  cancelBtn?.addEventListener('click', async () => {
    cancelled = true;
    cancelBtn.disabled = true;
    try {
      await invoke('cancel_dataset_health');
    } finally {
      cancelBtn.disabled = false;
    }
  });

  renderAspectTopBar();
  renderCaptionsTopBar();
  onCaptionChanged(() => {
    renderCaptionsTopBar();
    scheduleHudRefresh();
  });

  // Keep the persistent bottom HUD bars live-synced as thumbnails load, folders change, or images are deleted.
  listen('thumb-ready', () => scheduleHudRefresh()).catch(() => {});
  listen('scan-complete', () => scheduleHudRefresh()).catch(() => {});
  window.addEventListener('edit-dataset-state-changed', () => scheduleHudRefresh());
  if (imageCountEl && typeof MutationObserver !== 'undefined') {
    const obs = new MutationObserver(() => scheduleHudRefresh());
    obs.observe(imageCountEl, { childList: true, characterData: true, subtree: true });
  }

  return {
    onPopoverOpen() {
      checkStaleBanner();
      renderAspectTopBar();
      renderCaptionsTopBar();
    },
  };
}
