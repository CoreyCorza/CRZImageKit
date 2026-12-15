/** Rounded custom list for panel format dropdowns; native <select> kept for .value / disabled. */

let openInstance = null;
let escapeBound = false;

function closeOpenInstance() {
  if (!openInstance) return;
  const { wrap, dropdown, trigger, scrollEl } = openInstance;
  dropdown.hidden = true;
  dropdown.classList.remove('is-above');
  dropdown.style.width = '';
  trigger.setAttribute('aria-expanded', 'false');
  trigger.classList.remove('is-open-above');
  if (dropdown.parentElement === document.body) {
    wrap.appendChild(dropdown);
  }
  if (scrollEl) scrollEl.removeEventListener('scroll', closeOpenInstance);
  openInstance = null;
  document.removeEventListener('pointerdown', onDocPointerDown, true);
  window.removeEventListener('resize', closeOpenInstance);
}

function onDocPointerDown(ev) {
  if (!openInstance) return;
  const { wrap, dropdown, trigger } = openInstance;
  const t = ev.target;
  if (wrap.contains(t) || dropdown.contains(t)) return;
  closeOpenInstance();
}

function updateTriggerLabel(select, trigger) {
  const opt = select.options[select.selectedIndex];
  const span = trigger.querySelector('.panel-select-value');
  const text = opt ? opt.textContent : '';
  if (span) span.textContent = text;
}

function setOptionAriaSelected(dropdown, value) {
  dropdown.querySelectorAll('.panel-select-option').forEach((el) => {
    el.setAttribute('aria-selected', el.dataset.value === value ? 'true' : 'false');
  });
}

function rebuildOptions(dropdown, select) {
  dropdown.replaceChildren();
  for (let i = 0; i < select.options.length; i += 1) {
    const o = select.options[i];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'panel-select-option';
    b.setAttribute('role', 'option');
    b.dataset.value = o.value;
    b.textContent = o.textContent;
    b.setAttribute('aria-selected', o.selected ? 'true' : 'false');
    if (o.disabled) b.disabled = true;
    dropdown.appendChild(b);
  }
}

function positionDropdown(trigger, dropdown) {
  const r = trigger.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  dropdown.hidden = false;
  dropdown.style.visibility = 'hidden';
  const width = r.width;
  dropdown.style.width = `${width}px`;
  let left = r.left;
  if (left < 8) left = 8;
  if (left + width > vw - 8) left = Math.max(8, vw - 8 - width);
  const dh = dropdown.offsetHeight;
  dropdown.style.visibility = '';

  const openAbove = r.bottom + dh > vh - 8 && r.top - dh >= 8;
  const top = openAbove ? Math.max(8, r.top - dh + 1) : r.bottom - 1;
  dropdown.classList.toggle('is-above', openAbove);
  trigger.classList.toggle('is-open-above', openAbove);

  dropdown.style.position = 'fixed';
  dropdown.style.top = `${top}px`;
  dropdown.style.left = `${left}px`;
  dropdown.style.zIndex = '9000';
}

function openMenu(inst) {
  closeOpenInstance();
  const { wrap, dropdown, trigger, select } = inst;
  rebuildOptions(dropdown, select);
  document.body.appendChild(dropdown);
  positionDropdown(trigger, dropdown);
  trigger.setAttribute('aria-expanded', 'true');
  setOptionAriaSelected(dropdown, select.value);
  const scrollEl = trigger.closest('.settings-pages, .header-tool-popover, .util-mode-drawer');
  if (scrollEl) scrollEl.addEventListener('scroll', closeOpenInstance, { passive: true });
  openInstance = { wrap, dropdown, trigger, select, scrollEl: scrollEl || null };
  document.addEventListener('pointerdown', onDocPointerDown, true);
  window.addEventListener('resize', closeOpenInstance);
}

function attachWrap(wrap) {
  const trigger = wrap.querySelector('.panel-select-trigger');
  const select = wrap.querySelector('.panel-select-native');
  const dropdown = wrap.querySelector('.panel-select-dropdown');
  if (!trigger || !select || !dropdown) return;

  select.addEventListener('change', () => {
    updateTriggerLabel(select, trigger);
    if (!dropdown.hidden) setOptionAriaSelected(dropdown, select.value);
  });

  trigger.addEventListener('click', (ev) => {
    ev.preventDefault();
    if (trigger.disabled) return;
    if (openInstance?.wrap === wrap && !dropdown.hidden) {
      closeOpenInstance();
      return;
    }
    openMenu({ wrap, trigger, select, dropdown });
  });

  dropdown.addEventListener('click', (ev) => {
    const opt = ev.target.closest('.panel-select-option');
    if (!opt || opt.disabled) return;
    const val = opt.dataset.value;
    if (select.value !== val) {
      select.value = val;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    updateTriggerLabel(select, trigger);
    closeOpenInstance();
  });

  updateTriggerLabel(select, trigger);

  const syncDisabled = () => {
    trigger.disabled = select.disabled;
  };
  syncDisabled();
  const mo = new MutationObserver(syncDisabled);
  mo.observe(select, { attributes: true, attributeFilter: ['disabled'] });
}

export function initPanelSelects(root) {
  if (!escapeBound) {
    escapeBound = true;
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') closeOpenInstance();
    });
  }
  root?.querySelectorAll('.panel-select-wrap').forEach((wrap) => attachWrap(wrap));
}
