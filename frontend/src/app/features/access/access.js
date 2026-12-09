import { actions } from '../../core/actions.js';
import { state } from '../../core/state.js';
import { esc, showToast, statutTag } from '../../shared/ui.js';

function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function accessStatusTag(status) {
  const map = {
    pending: { cls: 'tag--warning', icon: 'fi-rr-edit', label: 'En attente de validation' },
    approved: { cls: 'tag--success', icon: 'fi-rr-check', label: 'Accès accordé' },
    rejected: { cls: 'tag--danger', icon: 'fi-rr-cross', label: 'Demande refusée' },
    cancelled: { cls: 'tag--neutral', icon: 'fi-rr-cross', label: 'Demande annulée' },
    expired: { cls: 'tag--neutral', icon: 'fi-rr-clock', label: 'Demande expirée' },
    none: { cls: 'tag--info', icon: 'fi-rr-lock', label: 'Accès sur demande' },
  };
  const cfg = map[status] || { cls: 'tag--neutral', icon: '', label: status || 'Inconnu' };
  const iconHtml = cfg.icon ? `<i class="fi ${cfg.icon}" aria-hidden="true"></i>` : '';
  return `<span class="tag ${cfg.cls}">${iconHtml}${esc(cfg.label)}</span>`;
}

function isEmbeddedInCicada() {
  return Boolean(window.parent && window.parent !== window);
}

function requestAccessViaCicada(texte) {
  if (!isEmbeddedInCicada()) {
    showToast("Ouvrez ce module depuis l'interface CICADA pour soumettre une demande d'accès.", true);
    return;
  }
  window.parent.postMessage(
    {
      type: 'cicada:module:request-access',
      resourceId: texte.resource_id || `texte:${texte.id_texte}`,
      resourceLabel: texte.nom_reglementation || `Texte #${texte.id_texte}`,
    },
    window.location.origin,
  );
}

function navigateToCicadaMyRequests() {
  if (!isEmbeddedInCicada()) return;
  window.parent.postMessage(
    { type: 'cicada:module:navigate-requests' },
    window.location.origin,
  );
}

export function setupAccessEvents() {
  const filterOther = document.getElementById('filter-other-texte-q');
  if (filterOther) {
    filterOther.addEventListener('input', renderOtherTextesTable);
  }

  const btnGoRequest = document.getElementById('btn-zones-go-request-access');
  if (btnGoRequest) {
    btnGoRequest.addEventListener('click', () => {
      actions.switchTab('textes');
      setTimeout(() => {
        document.getElementById('other-textes-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);
    });
  }

  // Rafraîchit automatiquement la liste dès que la modale CICADA soumet une demande
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin) return;
    const data = event.data;
    if (data && typeof data === 'object' && data.type === 'cicada:host:access-requested') {
      actions.refreshAllData();
    }
  });
}

export function renderTexteAccessSections() {
  const hasGlobal = Boolean(state.access?.has_global_access);
  const pendingCard = document.getElementById('pending-textes-card');
  const otherCard = document.getElementById('other-textes-card');
  const zonesNotice = document.getElementById('zones-locked-notice');
  if (!pendingCard || !otherCard) return;

  if (hasGlobal) {
    pendingCard.style.display = 'none';
    otherCard.style.display = 'none';
    if (zonesNotice) zonesNotice.style.display = 'none';
    return;
  }

  const pending = state.pendingTexteRequests || [];
  const other = state.otherTextes || [];
  const lockedZones = Number(state.lockedZonesCount || 0);

  if (zonesNotice) {
    if (lockedZones > 0 && (other.length > 0 || pending.length > 0)) {
      document.getElementById('zones-locked-count').textContent = String(lockedZones);
      zonesNotice.style.display = 'flex';
    } else {
      zonesNotice.style.display = 'none';
    }
  }

  // Section 2 : Textes en attente de validation (suivi dans CICADA « Mes demandes »)
  document.getElementById('pending-textes-count').textContent = String(pending.length);
  if (!pending.length) {
    pendingCard.style.display = 'none';
  } else {
    pendingCard.style.display = 'block';
    const tbody = document.getElementById('pending-textes-tbody');
    tbody.innerHTML = pending.map((t) => `
      <tr>
        <td>
          <div>
            <span class="texte-id-meta">#${t.id_texte}</span>
            <span class="texte-name">${esc(t.nom_reglementation)}</span>
            ${t.in_user_organisme ? ' <span class="tag tag--info">Votre organisme</span>' : ''}
          </div>
          <div class="texte-meta">
            ${t.type_reglementation ? esc(t.type_reglementation) : ''}
            ${t.id_site ? `${t.type_reglementation ? ' · ' : ''}Site ${t.nom_site ? esc(t.nom_site) : '#' + t.id_site}` : ''}
            · ${t.nb_zones} zone(s) · ${t.nb_dispositions} disposition(s)
          </div>
        </td>
        <td>
          <div><strong>${esc(t.type_texte || '—')}</strong></div>
          <div class="muted">${esc(t.autorite || '—')}</div>
        </td>
        <td>
          <div>${esc(formatDateTime(t.requested_at))}</div>
          ${t.justification ? `<div class="muted" style="margin-top:2px;">« ${esc(t.justification)} »</div>` : ''}
        </td>
        <td>
          <div class="actions-content" style="justify-content:flex-start;">
            ${accessStatusTag('pending')}
            ${isEmbeddedInCicada() ? '<button type="button" class="btn-action" data-open-my-requests="1"><span>Mes demandes</span><i class="fi fi-rr-arrow-right" aria-hidden="true"></i></button>' : ''}
          </div>
        </td>
      </tr>
    `).join('');

    tbody.querySelectorAll('[data-open-my-requests]').forEach((btn) => {
      btn.addEventListener('click', navigateToCicadaMyRequests);
    });
  }

  // Section 3 : Demander l'accès à un texte réglementaire
  if (!other.length) {
    otherCard.style.display = 'none';
  } else {
    otherCard.style.display = 'block';
    renderOtherTextesTable();
  }
}

function renderOtherTextesTable() {
  const other = state.otherTextes || [];
  const q = (document.getElementById('filter-other-texte-q')?.value || '').trim().toLowerCase();
  const list = other.filter((t) => {
    if (!q) return true;
    const hay = `${t.nom_reglementation} ${t.nom_site} ${t.type_texte} ${t.autorite} ${t.type_reglementation}`.toLowerCase();
    return hay.includes(q);
  });

  document.getElementById('other-textes-count').textContent = String(list.length);
  const tbody = document.getElementById('other-textes-tbody');
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="muted" style="text-align:center; padding:24px;">Aucun autre texte réglementaire ne correspond à votre recherche.</td></tr>';
    return;
  }

  tbody.innerHTML = list.map((t) => {
    const prevBadge = t.access_status && t.access_status !== 'none'
      ? `<div style="margin-bottom:4px;">${accessStatusTag(t.access_status)}</div>`
      : '';
    const commentHtml = t.decision_comment
      ? `<div class="muted" style="font-size:12px; margin-bottom:6px;">« ${esc(t.decision_comment)} »</div>`
      : '';
    const btnLabel = t.access_status === 'rejected'
      ? "Redemander l'accès"
      : "Demander l'accès";

    return `
      <tr>
        <td>
          <div>
            <span class="texte-id-meta">#${t.id_texte}</span>
            <span class="texte-name">${esc(t.nom_reglementation)}</span>
            ${t.in_user_organisme ? ' <span class="tag tag--info">Votre organisme</span>' : ''}
          </div>
          <div class="texte-meta">
            ${t.type_reglementation ? esc(t.type_reglementation) : ''}
            ${t.id_site ? `${t.type_reglementation ? ' · ' : ''}Site ${t.nom_site ? esc(t.nom_site) : '#' + t.id_site}` : ''}
          </div>
        </td>
        <td>
          <div><strong>${esc(t.type_texte || '—')}</strong></div>
          <div class="muted">${esc(t.autorite || '—')}</div>
        </td>
        <td>
          <div><strong>${t.nb_zones}</strong> zone(s)</div>
          <div class="muted">${t.nb_dispositions} disposition(s)</div>
        </td>
        <td>${statutTag(t.statut_texte)}</td>
        <td class="col-actions">
          ${prevBadge}
          ${commentHtml}
          <button type="button" class="btn btn-secondary btn-sm" data-request-texte-access="${t.id_texte}">
            <i class="fi fi-rr-lock" aria-hidden="true"></i>
            <span>${esc(btnLabel)}</span>
          </button>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('[data-request-texte-access]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tid = Number(btn.dataset.requestTexteAccess);
      const item = other.find((x) => x.id_texte === tid);
      if (item) requestAccessViaCicada(item);
    });
  });
}
