import { actions } from '../../core/actions.js';
import { api } from '../../core/api.js';
import { state } from '../../core/state.js';
import { confirmDialog, esc, showToast, statutTag } from '../../shared/ui.js';

export function setupTextesEvents() {
  ['filter-texte-q', 'filter-texte-statut', 'filter-texte-type'].forEach((id) => {
    document.getElementById(id).addEventListener('input', renderTextes);
    document.getElementById(id).addEventListener('change', renderTextes);
  });
  document.getElementById('btn-new-texte').addEventListener('click', () => openTexteForm(null));
  document.getElementById('btn-back-textes').addEventListener('click', showTextesList);
  document.getElementById('btn-cancel-texte').addEventListener('click', showTextesList);
  document.querySelectorAll('input[name="t-perm"]').forEach((r) => {
    r.addEventListener('change', toggleDateFin);
  });
  document.getElementById('t-statut').addEventListener('change', updateTexteStatutPreview);
  document.getElementById('t-doc-file').addEventListener('change', updatePickedDocLabel);
  setupDocDropzone();
  document.getElementById('form-texte').addEventListener('submit', saveTexte);
}

export function renderTextes() {
  const q = document.getElementById('filter-texte-q').value.trim().toLowerCase();
  const st = document.getElementById('filter-texte-statut').value;
  const tp = document.getElementById('filter-texte-type').value;

  const list = state.textes.filter((t) => {
    if (st && t.statut_texte !== st) return false;
    if (tp && t.type_texte !== tp) return false;
    if (q) {
      const hay = `${t.nom_reglementation} ${t.titre_texte} ${t.ref} ${t.autorite} ${t.type_reglementation}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  document.getElementById('textes-count').textContent = String(list.length);
  const tbody = document.getElementById('textes-tbody');
  if (!list.length) {
    const emptyMsg = !state.textes.length && !state.access?.has_global_access
      ? "Aucun texte réglementaire dans votre périmètre pour le moment. Enregistrez un texte ou demandez l'accès à un texte existant ci-dessous."
      : 'Aucun texte réglementaire trouvé.';
    tbody.innerHTML = `<tr><td colspan="5" class="muted" style="text-align:center; padding:28px;">${emptyMsg}</td></tr>`;
    return;
  }

  const accessSourceTag = (src) => {
    if (src === 'organisme') return '<span class="tag tag--info"><i class="fi fi-rr-building"></i> Organisme gestionnaire</span>';
    if (src === 'granted') return '<span class="tag tag--success"><i class="fi fi-rr-check"></i> Accès accordé</span>';
    if (src === 'owner') return '<span class="tag tag--warning"><i class="fi fi-rr-star"></i> Créé par vous</span>';
    return '';
  };

  tbody.innerHTML = list.map((t) => {
    const permTag = t.permanent_temporaire
      ? '<span class="tag tag--info">Permanent</span>'
      : `<span class="tag tag--warning">Temporaire${t.date_fin ? ' (fin ' + esc(t.date_fin) + ')' : ''}</span>`;
    const docLink = t.document
      ? `<a href="./api/documents/${encodeURIComponent(t.document)}" download><i class="fi fi-rr-clip"></i> Pièce jointe</a>`
      : '';
    const urlLink = t.url
      ? `<a href="${esc(t.url)}" target="_blank" rel="noopener"><i class="fi fi-rr-link-alt"></i> Lien officiel</a>`
      : '';
    const links = [docLink, urlLink].filter(Boolean).join('');

    return `
      <tr>
        <td class="col-texte-name">
          <div>
            <span class="texte-id-meta">#${t.id_texte}</span>
            <span class="texte-name">${esc(t.nom_reglementation)}</span>
          </div>
          <div class="texte-title">${esc(t.titre_texte)}</div>
          <div class="texte-meta">
            ${t.type_reglementation ? esc(t.type_reglementation) : ''}
            ${t.ref ? ` · Réf. <span class="mono">${esc(t.ref)}</span>` : ''}
            ${t.id_site ? ` · Site ${state.cicadaSitesById[t.id_site] ? esc(state.cicadaSitesById[t.id_site].nom_site) : '#' + t.id_site}` : ''}
            ${t.id_texte_modifie ? ` · Modifie texte #${t.id_texte_modifie}` : ''}
          </div>
          ${links ? `<div class="texte-links">${links}</div>` : ''}
        </td>
        <td class="col-texte-forme">
          <div><strong>${esc(t.type_texte || '—')}</strong></div>
          <div class="muted">${esc(t.autorite || '—')}</div>
          ${t.date_entree_vigueur ? `<div class="muted">Vigueur : ${esc(t.date_entree_vigueur)}</div>` : ''}
        </td>
        <td class="col-texte-statut">
          <div class="cell-stack">
            ${statutTag(t.statut_texte)}
            ${permTag}
            ${accessSourceTag(t.access_source)}
            ${t.periode ? `<span class="muted">${esc(t.periode)}</span>` : ''}
          </div>
        </td>
        <td class="col-texte-stats">
          <div><strong>${t.nb_zones}</strong> zone(s)</div>
          <div><strong>${t.nb_dispositions}</strong> disposition(s)</div>
          ${t.auteur_saisie ? `<div class="muted">Par ${esc(t.auteur_saisie)}</div>` : ''}
        </td>
        <td class="col-actions">
          <div class="actions-content">
            <button type="button" class="btn-action" data-open-zones="${t.id_texte}" title="Voir les zones géographiques">
              <span>Zones</span>
              <i class="fi fi-rr-map" aria-hidden="true"></i>
            </button>
            <button type="button" class="btn-action" data-open-disps="${t.id_texte}" title="Voir les dispositions">
              <span>Dispositions</span>
              <i class="fi fi-rr-eye" aria-hidden="true"></i>
            </button>
            <button type="button" class="btn-icon-only" data-edit-texte="${t.id_texte}" title="Modifier le texte" aria-label="Modifier le texte">
              <i class="fi fi-rr-pencil" aria-hidden="true"></i>
            </button>
            <button type="button" class="btn-icon-only btn-icon-only--danger" data-del-texte="${t.id_texte}" title="Supprimer le texte" aria-label="Supprimer le texte">
              <i class="fi fi-rr-trash" aria-hidden="true"></i>
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('[data-open-zones]').forEach((b) => {
    b.addEventListener('click', () => {
      actions.openZonesForTexte(b.dataset.openZones);
    });
  });
  tbody.querySelectorAll('[data-open-disps]').forEach((b) => {
    b.addEventListener('click', () => {
      actions.openDispositionsForTexte(b.dataset.openDisps);
    });
  });
  tbody.querySelectorAll('[data-edit-texte]').forEach((b) => {
    b.addEventListener('click', () => {
      const t = state.textes.find((x) => x.id_texte === Number(b.dataset.editTexte));
      if (t) openTexteForm(t);
    });
  });
  tbody.querySelectorAll('[data-del-texte]').forEach((b) => {
    b.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: 'Supprimer le texte réglementaire',
        message: 'Supprimer ce texte et toutes ses dispositions associées ?',
        confirmLabel: 'Supprimer',
      });
      if (!ok) return;
      try {
        await api(`./api/textes/${b.dataset.delTexte}`, { method: 'DELETE' });
        await actions.refreshAllData();
        showToast('Texte supprimé.');
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}

function toggleDateFin() {
  const isPerm = document.querySelector('input[name="t-perm"]:checked').value === '1';
  document.getElementById('t-date-fin-wrap').style.display = isPerm ? 'none' : 'flex';
}

function updateTexteStatutPreview() {
  const val = document.getElementById('t-statut').value || 'En vigueur';
  document.getElementById('t-statut-preview').innerHTML = statutTag(val);
}

function updatePickedDocLabel() {
  const inp = document.getElementById('t-doc-file');
  const lbl = document.getElementById('t-doc-picked-name');
  if (inp.files && inp.files[0]) {
    const f = inp.files[0];
    const kb = Math.max(1, Math.round(f.size / 1024));
    lbl.textContent = `Fichier prêt : ${f.name} (${kb} Ko)`;
  } else {
    lbl.textContent = 'Aucun nouveau fichier sélectionné';
  }
}

function setupDocDropzone() {
  const dz = document.getElementById('t-doc-dropzone');
  const inp = document.getElementById('t-doc-file');
  if (!dz || !inp) return;
  ['dragenter', 'dragover'].forEach((ev) => {
    dz.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    dz.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
    });
  });
  dz.addEventListener('drop', (e) => {
    const files = e.dataTransfer?.files;
    if (files && files.length) {
      inp.files = files;
      updatePickedDocLabel();
    }
  });
}

export function showTextesList() {
  document.getElementById('textes-list-view').style.display = 'block';
  document.getElementById('texte-form-view').style.display = 'none';
  if (actions.setHeroFormMode) actions.setHeroFormMode(null);
}

export function openTexteForm(t) {
  document.getElementById('form-texte').reset();
  const formTitle = t
    ? `Modifier le texte #${t.id_texte} — ${t.nom_reglementation}`
    : 'Enregistrer un texte réglementaire';
  document.getElementById('page-texte-title').textContent = formTitle;
  if (actions.setHeroFormMode) {
    actions.setHeroFormMode(t ? t.nom_reglementation : 'Enregistrer un texte réglementaire');
  }
  document.getElementById('t-id').value = t ? t.id_texte : '';
  document.getElementById('t-nom').value = t ? t.nom_reglementation : '';
  document.getElementById('t-titre').value = t ? t.titre_texte : '';
  document.getElementById('t-type-regl').value = t ? t.type_reglementation : '';
  document.getElementById('t-type-texte').value = t ? t.type_texte : '';
  document.getElementById('t-autorite').value = t ? t.autorite : '';
  document.getElementById('t-statut').value = t ? t.statut_texte : 'En vigueur';
  document.getElementById('t-id-site').value = t && t.id_site ? t.id_site : '';
  const siteSel = document.getElementById('t-site-select');
  if (siteSel) siteSel.value = t && t.id_site ? String(t.id_site) : '';
  document.getElementById('t-ref').value = t ? t.ref : '';
  document.getElementById('t-url').value = t ? t.url : '';
  const permVal = t ? (t.permanent_temporaire ? '1' : '0') : '1';
  document.querySelector(`input[name="t-perm"][value="${permVal}"]`).checked = true;
  document.getElementById('t-date-fin').value = t ? t.date_fin : '';
  document.getElementById('t-periode').value = t ? t.periode : '';
  document.getElementById('t-date-sig').value = t ? t.date_signature : '';
  document.getElementById('t-date-pub').value = t ? t.date_publication : '';
  document.getElementById('t-date-vig').value = t ? t.date_entree_vigueur : '';
  document.getElementById('t-modifie').value = t && t.id_texte_modifie ? String(t.id_texte_modifie) : '';
  document.getElementById('t-auteur').value = t
    ? t.auteur_saisie
    : (state.context?.user_name || '');
  document.getElementById('t-validateur').value = t ? t.validateur : '';
  document.getElementById('t-date-val').value = t ? t.date_validation : '';
  document.getElementById('t-doc-picked-name').textContent = 'Aucun nouveau fichier sélectionné';
  document.getElementById('t-doc-current').innerHTML = t && t.document
    ? `Fichier actuellement archivé : <a href="./api/documents/${encodeURIComponent(t.document)}" download>${esc(t.document)}</a>`
    : 'Glissez-déposez le texte officiel ici ou cliquez sur « Choisir un fichier… ».';
  toggleDateFin();
  updateTexteStatutPreview();

  document.getElementById('textes-list-view').style.display = 'none';
  document.getElementById('texte-form-view').style.display = 'block';
  window.scrollTo({ top: 0, behavior: 'smooth' });
  setTimeout(() => document.getElementById('t-nom').focus(), 80);
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error('Impossible de lire le fichier.'));
    reader.readAsDataURL(file);
  });
}

async function saveTexte(e) {
  e.preventDefault();
  const submitMode = e.submitter?.dataset?.submitMode || 'list';
  const id = document.getElementById('t-id').value;
  const payload = {
    nom_reglementation: document.getElementById('t-nom').value.trim(),
    titre_texte: document.getElementById('t-titre').value.trim(),
    type_reglementation: document.getElementById('t-type-regl').value,
    type_texte: document.getElementById('t-type-texte').value,
    autorite: document.getElementById('t-autorite').value,
    statut_texte: document.getElementById('t-statut').value,
    id_site: (
      state.cicadaBridgeAvailable && state.cicadaSites.length
        ? document.getElementById('t-site-select').value
        : document.getElementById('t-id-site').value
    ) || null,
    ref: document.getElementById('t-ref').value.trim(),
    url: document.getElementById('t-url').value.trim(),
    permanent_temporaire: document.querySelector('input[name="t-perm"]:checked').value === '1',
    date_fin: document.getElementById('t-date-fin').value,
    periode: document.getElementById('t-periode').value.trim(),
    date_signature: document.getElementById('t-date-sig').value,
    date_publication: document.getElementById('t-date-pub').value,
    date_entree_vigueur: document.getElementById('t-date-vig').value,
    id_texte_modifie: document.getElementById('t-modifie').value || null,
    auteur_saisie: document.getElementById('t-auteur').value.trim(),
    validateur: document.getElementById('t-validateur').value.trim(),
    date_validation: document.getElementById('t-date-val').value,
  };

  try {
    const saved = id
      ? await api(`./api/textes/${id}`, { method: 'PUT', body: payload })
      : await api('./api/textes', { method: 'POST', body: payload });

    const fileInput = document.getElementById('t-doc-file');
    if (fileInput.files && fileInput.files[0]) {
      const file = fileInput.files[0];
      const b64 = await fileToBase64(file);
      await api(`./api/textes/${saved.id_texte}/document`, {
        method: 'POST',
        body: { filename: file.name, content_base64: b64 },
      });
    }

    showTextesList();
    await actions.refreshAllData();
    showToast(id ? 'Texte mis à jour.' : 'Texte réglementaire enregistré.');

    if (submitMode === 'zones') {
      actions.openZonesForTexte(String(saved.id_texte));
    }
  } catch (err) {
    showToast(err.message, true);
  }
}
