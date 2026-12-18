import '../css/tooltip.css';

const SELECTOR = '[data-tooltip]';
const TIP_ID = 'app-tooltip';

const HIDE_DELAY_MS = 50;

const ATTR = 'data-tooltip';

let tipEl = null;
let currentOwner = null;
let hideTimer = null;
let inited = false;

function ensureTip() {
  if (tipEl) return tipEl;
  tipEl = document.createElement('div');
  tipEl.id = TIP_ID;
  tipEl.setAttribute('role', 'tooltip');
  tipEl.setAttribute('aria-hidden', 'true');
  document.body.appendChild(tipEl);
  return tipEl;
}

function positionTip(el, owner) {
  const r = owner.getBoundingClientRect();
  const pad = 8;
  const gap = 6;
  const tw = el.offsetWidth;
  const th = el.offsetHeight;
  const pos = owner.getAttribute('data-tooltip-pos');
  let left;
  let top;
  if (pos === 'left' || owner.closest('.toolpanel')) {
    const sideGap = pos === 'left' ? 12 : gap;
    left = r.left - tw - sideGap;
    top = r.top + (r.height - th) / 2;
  } else if (pos === 'right') {
    left = r.right + 12;
    top = r.top + (r.height - th) / 2;
  } else {
    left = r.left + r.width / 2 - tw / 2;
    top = r.bottom + gap;
    if (top + th > window.innerHeight - pad) {
      top = r.top - th - gap;
    }
  }
  left = Math.max(pad, Math.min(left, window.innerWidth - tw - pad));
  top = Math.max(pad, Math.min(top, window.innerHeight - th - pad));
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

function showNow(owner) {
  const text = owner.getAttribute(ATTR);
  if (!text) return;
  const el = ensureTip();
  el.textContent = text;
  el.classList.toggle('toolpanel-tooltip', !!owner.closest('.toolpanel'));
  if (currentOwner && currentOwner !== owner) {
    currentOwner.removeAttribute('aria-describedby');
  }
  currentOwner = owner;
  currentOwner.setAttribute('aria-describedby', TIP_ID);
  el.classList.add('is-visible');
  el.setAttribute('aria-hidden', 'false');
  positionTip(el, owner);
}

function hideNow() {
  if (!tipEl) return;
  tipEl.classList.remove('is-visible');
  tipEl.setAttribute('aria-hidden', 'true');
  if (currentOwner) {
    currentOwner.removeAttribute('aria-describedby');
  }
  currentOwner = null;
}

function clearTimers() {
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
}

function scheduleShow(owner) {
  clearTimers();
  showNow(owner);
}

function scheduleHide() {
  clearTimeout(hideTimer);
  hideTimer = null;
  hideAfterDelay();
}

function hideAfterDelay() {
  hideTimer = setTimeout(() => {
    hideTimer = null;
    hideNow();
  }, HIDE_DELAY_MS);
}

function onMouseOver(e) {
  const from = e.target;
  if (!from || !from.closest) return;
  const owner = from.closest(SELECTOR);
  if (owner) {
    clearTimeout(hideTimer);
    hideTimer = null;
    if (currentOwner === owner && tipEl?.classList.contains('is-visible')) {
      return;
    }
    scheduleShow(owner);
  }
}

function onMouseOut(e) {
  const from = e.target;
  if (!from || !from.closest) return;
  const to = e.relatedTarget;
  const fromOwner = from.closest(SELECTOR);
  if (!fromOwner) return;
  if (to && fromOwner.contains(to)) return;
  scheduleHide();
}

function onFocusIn(e) {
  const t = e.target;
  if (!t || !t.closest) return;
  const owner = t.closest(SELECTOR);
  if (owner) {
    clearTimers();
    showNow(owner);
  }
}

function onFocusOut(e) {
  const t = e.target;
  if (!t || !t.closest) return;
  const owner = t.closest(SELECTOR);
  if (!owner) return;
  const to = e.relatedTarget;
  if (to && owner.contains(to)) return;
  hideNow();
}

function onScrollOrResize() {
  if (currentOwner) hideNow();
}

function onKeyDown(e) {
  if (e.key === 'Escape') hideNow();
}

/**
 * Move `title` to `data-tooltip` and remove `title` so the browser
 * never shows the native tooltip. Call on `root` and its descendants.
 */
export function migrateTitleToDataTooltipUnder(root) {
  function migrate(el) {
    const t = el.getAttribute('title');
    if (t == null) return;
    if (t === '') {
      el.removeAttribute('title');
      return;
    }
    if (!el.hasAttribute(ATTR)) {
      el.setAttribute(ATTR, t);
    }
    el.removeAttribute('title');
  }
  if (root.nodeType === 1) {
    if (root.hasAttribute('title')) migrate(root);
    root.querySelectorAll('[title]').forEach(migrate);
  }
}

let titleObserver = null;

export function initAppTooltip() {
  if (inited) return;
  inited = true;
  ensureTip();
  migrateTitleToDataTooltipUnder(document.body);

  document.addEventListener('mouseover', onMouseOver, true);
  document.addEventListener('mouseout', onMouseOut, true);
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('focusout', onFocusOut, true);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('scroll', onScrollOrResize, true);
  window.addEventListener('resize', onScrollOrResize);

  if (!titleObserver) {
    titleObserver = new MutationObserver((records) => {
      for (const m of records) {
        if (m.type === 'childList') {
          for (const n of m.addedNodes) {
            if (n.nodeType === 1) {
              migrateTitleToDataTooltipUnder(n);
            }
          }
        }
        if (m.type === 'attributes' && m.attributeName === 'title' && m.target.nodeType === 1) {
          migrateTitleToDataTooltipUnder(m.target);
        }
        if (m.type === 'attributes' && m.attributeName === ATTR && m.target === currentOwner && tipEl?.classList.contains('is-visible')) {
          const nextText = m.target.getAttribute(ATTR);
          if (nextText) {
            tipEl.textContent = nextText;
            positionTip(tipEl, currentOwner);
          } else {
            hideNow();
          }
        }
      }
    });
    titleObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['title', ATTR],
    });
  }
}
