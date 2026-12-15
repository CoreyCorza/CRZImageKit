const popoverGroups = new Map();

export function initPopover(triggerEl, popoverEl, { buildContent, delay = 200, placement = 'bottom', group = null } = {}) {
  let showTimeout = null;
  let hideTimeout = null;
  let isVisible = false;
  let pointerInPopover = false;

  function hasEditableFocus() {
    const active = document.activeElement;
    if (!active || !popoverEl.contains(active)) return false;
    const tag = active.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable;
  }

  function hasOpenChildDropdown() {
    return Boolean(popoverEl.querySelector('.panel-select-trigger[aria-expanded="true"]'));
  }

  function position() {
    const rect = triggerEl.getBoundingClientRect();
    popoverEl.style.left = '';
    popoverEl.style.right = '';
    popoverEl.style.top = '';
    popoverEl.style.bottom = '';
    if (placement === 'left') {
      popoverEl.style.right = (window.innerWidth - rect.left + 6) + 'px';
      popoverEl.style.top = Math.max(8, Math.min(rect.top, window.innerHeight - popoverEl.offsetHeight - 8)) + 'px';
    } else if (placement === 'bottom-left') {
      const maxLeft = Math.max(8, window.innerWidth - popoverEl.offsetWidth - 8);
      popoverEl.style.left = Math.max(8, Math.min(rect.left, maxLeft)) + 'px';
      popoverEl.style.top = (rect.bottom + 6) + 'px';
    } else if (placement === 'bottom') {
      popoverEl.style.right = (window.innerWidth - rect.right) + 'px';
      popoverEl.style.top = (rect.bottom + 6) + 'px';
    } else {
      popoverEl.style.right = (window.innerWidth - rect.right) + 'px';
      popoverEl.style.bottom = (window.innerHeight - rect.top + 6) + 'px';
    }
  }

  function hideImmediate() {
    clearTimeout(showTimeout);
    clearTimeout(hideTimeout);
    showTimeout = null;
    hideTimeout = null;
    pointerInPopover = false;
    if (!isVisible) return;
    popoverEl.classList.remove('visible');
    isVisible = false;
    if (triggerEl.hasAttribute('aria-expanded')) triggerEl.setAttribute('aria-expanded', 'false');
  }

  function show() {
    clearTimeout(hideTimeout);
    if (isVisible) return;
    clearTimeout(showTimeout);
    const reveal = () => {
      showTimeout = null;
      if (group) {
        const siblings = popoverGroups.get(group);
        if (siblings) {
          for (const sib of siblings) {
            if (sib !== api) sib.hideImmediate();
          }
        }
      }
      if (buildContent) buildContent(popoverEl);
      position();
      popoverEl.classList.add('visible');
      isVisible = true;
      if (triggerEl.hasAttribute('aria-expanded')) triggerEl.setAttribute('aria-expanded', 'true');
    };
    if (delay <= 0) reveal();
    else showTimeout = setTimeout(reveal, delay);
  }

  function hide() {
    clearTimeout(showTimeout);
    hideTimeout = setTimeout(() => {
      if (pointerInPopover || hasEditableFocus() || hasOpenChildDropdown()) return;
      popoverEl.classList.remove('visible');
      isVisible = false;
      if (triggerEl.hasAttribute('aria-expanded')) triggerEl.setAttribute('aria-expanded', 'false');
    }, 110);
  }

  const api = { show, hide, hideImmediate };
  if (group) {
    if (!popoverGroups.has(group)) popoverGroups.set(group, new Set());
    popoverGroups.get(group).add(api);
  }

  triggerEl.addEventListener('mouseenter', show);
  triggerEl.addEventListener('mouseleave', hide);
  triggerEl.addEventListener('focus', show);
  triggerEl.addEventListener('blur', hide);
  popoverEl.addEventListener('mouseenter', () => {
    pointerInPopover = true;
    clearTimeout(hideTimeout);
  });
  popoverEl.addEventListener('mouseleave', () => {
    pointerInPopover = false;
    hide();
  });
  popoverEl.addEventListener('focusin', () => clearTimeout(hideTimeout));
  popoverEl.addEventListener('focusout', () => {
    if (!pointerInPopover) hide();
  });

  return api;
}

export function initClickPopover(triggerEl, popoverEl, { buildContent, placement = 'bottom' } = {}) {
  let isVisible = false;

  function position() {
    const rect = triggerEl.getBoundingClientRect();
    popoverEl.style.top = '';
    popoverEl.style.bottom = '';
    popoverEl.style.left = '';
    popoverEl.style.right = '';
    if (placement === 'left') {
      popoverEl.style.right = (window.innerWidth - rect.left + 6) + 'px';
      popoverEl.style.top = `${Math.max(8, Math.min(rect.top, window.innerHeight - popoverEl.offsetHeight - 8))}px`;
    } else if (placement === 'bottom') {
      popoverEl.style.right = (window.innerWidth - rect.right) + 'px';
      popoverEl.style.top = (rect.bottom + 6) + 'px';
    } else {
      popoverEl.style.right = (window.innerWidth - rect.right) + 'px';
      popoverEl.style.bottom = (window.innerHeight - rect.top + 6) + 'px';
    }
  }

  function toggle() {
    isVisible = !isVisible;
    if (isVisible) {
      if (buildContent) buildContent(popoverEl);
      position();
      popoverEl.classList.add('visible');
      triggerEl.classList.add('active');
    } else {
      popoverEl.classList.remove('visible');
      triggerEl.classList.remove('active');
    }
  }

  function hide() {
    if (!isVisible) return;
    isVisible = false;
    popoverEl.classList.remove('visible');
    triggerEl.classList.remove('active');
  }

  triggerEl.addEventListener('click', (e) => {
    e.stopPropagation();
    toggle();
  });

  popoverEl.addEventListener('click', (e) => e.stopPropagation());

  document.addEventListener('click', () => hide());

  return { toggle, hide };
}
