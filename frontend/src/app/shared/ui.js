import { state } from '../core/state.js';

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));

let toastTimer = null;

export function showToast(msg, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
  }, 3400);
}

export function openModal(id) {
  document.getElementById(id).classList.add('open');
}

export function closeModal(id) {
  document.getElementById(id).classList.remove('open');
}

export function confirmDialog({
  title = 'Confirmation',
  message = '',
  confirmLabel = 'Confirmer',
  danger = true,
} = {}) {
  return new Promise((resolve) => {
    const backdrop = document.getElementById('modal-confirm');
    const titleEl = document.getElementById('modal-confirm-title');
    const msgEl = document.getElementById('modal-confirm-message');
    const okBtn = document.getElementById('btn-confirm-ok');
    const cancelBtn = document.getElementById('btn-confirm-cancel');
    const closeBtn = document.getElementById('btn-confirm-close');

    titleEl.textContent = title;
    msgEl.textContent = message;
    okBtn.textContent = confirmLabel;
    okBtn.className = danger ? 'btn btn-danger' : 'btn btn-primary';

    const cleanup = (result) => {
      backdrop.classList.remove('open');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn.removeEventListener('click', onCancel);
      backdrop.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKeydown);
      resolve(result);
    };

    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onBackdrop = (e) => {
      if (e.target === backdrop) cleanup(false);
    };
    const onKeydown = (e) => {
      if (e.key === 'Escape') cleanup(false);
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn.addEventListener('click', onCancel);
    backdrop.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKeydown);

    backdrop.classList.add('open');
    okBtn.focus();
  });
}

export function regimeTag(regime) {
  const variant = state.regimeVariants[regime] || 'neutral';
  return `<span class="tag tag--${variant}">${esc(regime)}</span>`;
}

export function statutTag(statut) {
  const map = {
    'En vigueur': { v: 'success', icon: 'fi-rr-check' },
    'Modifié': { v: 'info', icon: 'fi-rr-file-check' },
    'Non en vigueur': { v: 'warning', icon: 'fi-rr-edit' },
    'Suspendu': { v: 'warning', icon: 'fi-rr-edit' },
    'Codifié': { v: 'info', icon: 'fi-rr-file-check' },
    'Annulé en partie': { v: 'salmon', icon: 'fi-rr-exclamation' },
    'Annulé': { v: 'danger', icon: 'fi-rr-cross' },
    'Abrogé': { v: 'neutral', icon: 'fi-rr-box' },
  };
  const cfg = map[statut] || { v: 'neutral', icon: '' };
  const iconHtml = cfg.icon ? `<i class="fi ${cfg.icon}" aria-hidden="true"></i>` : '';
  return `<span class="tag tag--${cfg.v}">${iconHtml}${esc(statut)}</span>`;
}

export function porteeLabel(typePortee, codePortee) {
  if (typePortee === 'Texte') return 'Texte général';
  if (typePortee === 'Activité') {
    const act = state.zpfByCode[codePortee];
    return act ? `${act.code} — ${act.libelle}` : codePortee;
  }
  return codePortee;
}

export function fillSelect(elId, items, { emptyLabel = null, withDetail = false } = {}) {
  const sel = document.getElementById(elId);
  const prev = sel.value;
  let html = emptyLabel !== null ? `<option value="">${esc(emptyLabel)}</option>` : '';
  for (const item of items) {
    const lbl = withDetail && item.detail ? `${item.label} (${item.detail})` : item.label;
    html += `<option value="${esc(item.code)}">${esc(lbl)}</option>`;
  }
  sel.innerHTML = html;
  if (prev && [...sel.options].some((o) => o.value === prev)) {
    sel.value = prev;
  }
}
