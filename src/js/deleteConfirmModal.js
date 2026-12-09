const MODAL_ID = 'delete-confirm-modal';

let inited = false;
let resolvePending = null;

function closeModal(accepted) {
  const root = document.getElementById(MODAL_ID);
  if (root) {
    root.classList.remove('is-open');
    root.hidden = true;
    root.setAttribute('aria-hidden', 'true');
  }
  document.removeEventListener('keydown', onDocumentKey, true);
  if (resolvePending) {
    const fn = resolvePending;
    resolvePending = null;
    fn(accepted);
  }
}

function onDocumentKey(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeModal(false);
  }
}

export function initDeleteConfirmModal() {
  if (inited) return;
  inited = true;
  const root = document.getElementById(MODAL_ID);
  if (!root) return;
  const backdrop = root.querySelector('.app-modal__backdrop');
  const cancel = root.querySelector('#delete-confirm-cancel');
  const ok = root.querySelector('#delete-confirm-ok');
  backdrop?.addEventListener('click', () => closeModal(false));
  cancel?.addEventListener('click', () => closeModal(false));
  ok?.addEventListener('click', () => closeModal(true));
}

/**
 * @param {{ title: string, message: string }} opts
 * @returns {Promise<boolean>}
 */
export function openDeleteConfirmModal({ title, message }) {
  const root = document.getElementById(MODAL_ID);
  if (!root) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    resolvePending = resolve;
    const t = root.querySelector('#delete-confirm-title');
    const m = root.querySelector('#delete-confirm-message');
    if (t) t.textContent = title;
    if (m) m.textContent = message;
    root.hidden = false;
    root.classList.add('is-open');
    root.setAttribute('aria-hidden', 'false');
    document.addEventListener('keydown', onDocumentKey, true);
    requestAnimationFrame(() => {
      root.querySelector('#delete-confirm-ok')?.focus({ preventScroll: true });
    });
  });
}
