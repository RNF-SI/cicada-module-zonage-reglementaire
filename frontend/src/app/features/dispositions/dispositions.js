import { actions } from '../../core/actions.js';
import { api } from '../../core/api.js';
import { state } from '../../core/state.js';
import { closeModal, confirmDialog, esc, openModal, porteeLabel, regimeTag, showToast } from '../../shared/ui.js';

export function setupDispositionsEvents() {
  ['disp-filter-texte', 'disp-filter-zone', 'disp-filter-portee', 'disp-filter-regime', 'disp-filter-q'].forEach((id) => {
    document.getElementById(id).addEventListener('input', renderDispositions);
    document.getElementById(id).addEventListener('change', renderDispositions);
  });
  document.getElementById('btn-new-disp').addEventListener('click', () => openDispositionModal({}));
  document.getElementById('btn-multi-exception').addEventListener('click', openMultiParentExceptionModal);
  document.getElementById('btn-clear-selection').addEventListener('click', () => {
    state.selectedParentIds.clear();
    renderDispositions();
  });
  document.getElementById('d-texte').addEventListener('change', () => {
    renderDispositionParentOptions();
    renderDispositionZonesCheckboxes();
  });
  document.querySelectorAll('input[name="d-type-portee"]').forEach((r) => {
    r.addEventListener('change', () => {
      state.dispSelectedCodes = [];
      renderPorteePicker();
      renderAttributsGrid();
    });
  });
  document.getElementById('d-portee-search').addEventListener('input', renderPorteePicker);
  document.getElementById('d-show-all-pratiques').addEventListener('change', renderAttributsGrid);
  document.getElementById('form-disp').addEventListener('submit', saveDisposition);
}

export function renderDispositions() {
  const tid = document.getElementById('disp-filter-texte').value;
  const zid = document.getElementById('disp-filter-zone').value;
  const tp = document.getElementById('disp-filter-portee').value;
  const reg = document.getElementById('disp-filter-regime').value;
  const q = document.getElementById('disp-filter-q').value.trim().toLowerCase();

  const matches = (d) => {
    if (tid && d.id_texte !== Number(tid)) return false;
    if (zid && !(d.zone_ids || []).includes(Number(zid))) return false;
    if (tp && d.type_portee !== tp) return false;
    if (reg && d.regime !== reg) return false;
    if (q) {
      const hay = `${d.article} ${d.verbatim} ${d.code_portee} ${porteeLabel(d.type_portee, d.code_portee)} ${d.condition_temporelle} ${d.condition_quantitative} ${d.condition_autre}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  };

  const texteMap = Object.fromEntries(state.textes.map((t) => [t.id_texte, t]));
  const byId = Object.fromEntries(state.dispositions.map((d) => [d.id_disposition, d]));
  const childrenMap = {};
  const roots = [];

  for (const d of state.dispositions) {
    if (d.id_disposition_parente && byId[d.id_disposition_parente]) {
      (childrenMap[d.id_disposition_parente] ||= []).push(d);
    } else {
      roots.push(d);
    }
  }

  const visibleGroups = roots
    .map((root) => {
      const kids = childrenMap[root.id_disposition] || [];
      const rootMatch = matches(root);
      const kidsMatch = kids.filter(matches);
      if (!rootMatch && !kidsMatch.length) return null;
      return { root, kids: rootMatch ? kids : kidsMatch };
    })
    .filter(Boolean);

  // Barre multi-parents
  const selBar = document.getElementById('multi-parent-bar');
  const validSelected = [...state.selectedParentIds].filter((id) => byId[id] && !byId[id].id_disposition_parente);
  state.selectedParentIds = new Set(validSelected);
  selBar.style.display = validSelected.length >= 2 ? 'flex' : 'none';
  document.getElementById('multi-parent-count').textContent = String(validSelected.length);

  const container = document.getElementById('dispositions-list');
  if (!visibleGroups.length) {
    container.innerHTML = '<div class="empty-box">Aucune disposition ne correspond aux filtres courants.</div>';
    return;
  }

  const renderRow = (d, isException) => {
    const t = texteMap[d.id_texte];
    const attrsHtml = (d.attributs || [])
      .map((a) => `<span class="tag tag--salmon">${esc(a.attribut)} : ${esc(a.valeur)}</span>`)
      .join('');
    const zonesHtml = (d.zones || [])
      .map((z) => `<span class="tag">${esc(z.nom_zone)}</span>`)
      .join('');
    const conds = [
      d.condition_temporelle ? `<span><strong>Période :</strong> ${esc(d.condition_temporelle)}</span>` : '',
      d.condition_quantitative ? `<span><strong>Quantité :</strong> ${esc(d.condition_quantitative)}</span>` : '',
      d.condition_autre ? `<span><strong>Autre :</strong> ${esc(d.condition_autre)}</span>` : '',
    ].filter(Boolean).join('');

    return `
      <div class="disp-row ${isException ? 'disp-row--exception' : ''}">
        <div>
          ${isException
            ? '<span title="Exception rattachée à la règle mère" style="color:var(--terra-cotta); font-weight:800;">↳</span>'
            : `<input type="checkbox" class="parent-select-cb" data-parent-cb="${d.id_disposition}" ${state.selectedParentIds.has(d.id_disposition) ? 'checked' : ''} title="Sélectionner pour créer une exception commune" />`
          }
        </div>
        <div>
          <div class="disp-meta">
            <span class="mono" style="color:var(--gray-dark);">#${d.id_disposition}</span>
            ${isException ? `<span class="tag tag--terra">Exception (parent #${d.id_disposition_parente})</span>` : ''}
            ${d.article ? `<span class="tag tag--primary">${esc(d.article)}</span>` : ''}
            <span class="tag tag--info">${esc(d.type_portee)}</span>
            <strong>${esc(porteeLabel(d.type_portee, d.code_portee))}</strong>
            ${regimeTag(d.regime)}
            ${!tid && t ? `<span class="muted">· ${esc(t.nom_reglementation)}</span>` : ''}
          </div>
          ${d.verbatim ? `<div class="disp-verbatim">« ${esc(d.verbatim)} »</div>` : ''}
          ${attrsHtml || zonesHtml ? `<div class="disp-meta" style="margin-top:6px;">${attrsHtml}${zonesHtml}</div>` : ''}
          ${conds ? `<div class="disp-conditions">${conds}</div>` : ''}
        </div>
        <div class="disp-actions">
          ${!isException
            ? `<button type="button" class="btn btn-terra btn-sm" data-add-exc="${d.id_disposition}"><i class="fi fi-rr-plus-small" aria-hidden="true"></i> Exception</button>`
            : ''}
          <button type="button" class="btn-icon-only" data-edit-disp="${d.id_disposition}" title="Modifier la disposition" aria-label="Modifier la disposition">
            <i class="fi fi-rr-pencil" aria-hidden="true"></i>
          </button>
          <button type="button" class="btn-icon-only btn-icon-only--danger" data-del-disp="${d.id_disposition}" title="Supprimer la disposition" aria-label="Supprimer la disposition">
            <i class="fi fi-rr-trash" aria-hidden="true"></i>
          </button>
        </div>
      </div>
    `;
  };

  container.innerHTML = visibleGroups
    .map(({ root, kids }) => `
      <div class="disp-group">
        ${renderRow(root, false)}
        ${kids.map((k) => renderRow(k, true)).join('')}
      </div>
    `)
    .join('');

  container.querySelectorAll('[data-parent-cb]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const id = Number(cb.dataset.parentCb);
      if (cb.checked) state.selectedParentIds.add(id);
      else state.selectedParentIds.delete(id);
      renderDispositions();
    });
  });

  container.querySelectorAll('[data-add-exc]').forEach((b) => {
    b.addEventListener('click', () => {
      const parent = byId[Number(b.dataset.addExc)];
      if (parent) openDispositionModal({ parent });
    });
  });

  container.querySelectorAll('[data-edit-disp]').forEach((b) => {
    b.addEventListener('click', () => {
      const disp = byId[Number(b.dataset.editDisp)];
      if (disp) openDispositionModal({ disposition: disp });
    });
  });

  container.querySelectorAll('[data-del-disp]').forEach((b) => {
    b.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: 'Supprimer la disposition',
        message: 'Supprimer cette disposition (et ses éventuelles exceptions rattachées) ?',
        confirmLabel: 'Supprimer',
      });
      if (!ok) return;
      try {
        await api(`./api/dispositions/${b.dataset.delDisp}`, { method: 'DELETE' });
        await actions.refreshAllData();
        showToast('Disposition supprimée.');
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}

function openMultiParentExceptionModal() {
  const parents = [...state.selectedParentIds]
    .map((id) => state.dispositions.find((d) => d.id_disposition === id))
    .filter(Boolean);
  if (!parents.length) return;
  const textesIds = new Set(parents.map((p) => p.id_texte));
  if (textesIds.size > 1) {
    showToast('Sélectionnez des règles mères appartenant au même texte.', true);
    return;
  }
  openDispositionModal({ multiParents: parents });
}

export function openDispositionModal({ disposition = null, parent = null, multiParents = null } = {}) {
  if (!state.textes.length) {
    showToast('Enregistrez d’abord un texte réglementaire (Étape 1).', true);
    return;
  }
  document.getElementById('form-disp').reset();
  state.dispEditId = disposition ? disposition.id_disposition : null;
  state.dispMultiParentIds = multiParents ? multiParents.map((p) => p.id_disposition) : [];

  const activeFilterTid = document.getElementById('disp-filter-texte').value;
  const defaultTid = disposition
    ? disposition.id_texte
    : parent
      ? parent.id_texte
      : multiParents
        ? multiParents[0].id_texte
        : (activeFilterTid || state.textes[0].id_texte);

  document.getElementById('d-id').value = disposition ? disposition.id_disposition : '';
  document.getElementById('d-texte').value = String(defaultTid);
  document.getElementById('d-texte').disabled = Boolean(disposition || parent || multiParents);

  renderDispositionParentOptions(
    disposition ? disposition.id_disposition_parente : (parent ? parent.id_disposition : null)
  );
  document.getElementById('d-parent').disabled = Boolean(multiParents);

  const titleEl = document.getElementById('modal-disp-title');
  const bannerEl = document.getElementById('disp-parent-banner');
  const infoEl = document.getElementById('disp-parent-info');
  const matrixWrap = document.getElementById('disp-matrix-suggestions');
  const pillsEl = document.getElementById('disp-matrix-pills');

  bannerEl.style.display = 'none';
  matrixWrap.style.display = 'none';
  pillsEl.innerHTML = '';

  if (disposition) {
    titleEl.textContent = `Modifier la disposition #${disposition.id_disposition}`;
  } else if (multiParents) {
    titleEl.textContent = `Créer une exception commune (${multiParents.length} règles mères)`;
    bannerEl.style.display = 'block';
    infoEl.innerHTML = `<strong>Exception répliquée sur ${multiParents.length} dispositions mères :</strong> ` +
      multiParents.map((p) => `<span class="tag tag--info">#${p.id_disposition} ${esc(porteeLabel(p.type_portee, p.code_portee))}</span>`).join(' ');
    showMatrixSuggestions(multiParents, matrixWrap, pillsEl);
  } else if (parent) {
    titleEl.textContent = `Nouvelle exception à la règle #${parent.id_disposition}`;
    bannerEl.style.display = 'block';
    infoEl.innerHTML = `<strong>Règle mère #${parent.id_disposition} (${esc(parent.article || 'sans article')}) :</strong> ` +
      `${esc(porteeLabel(parent.type_portee, parent.code_portee))} — ${regimeTag(parent.regime)}`;
    showMatrixSuggestions([parent], matrixWrap, pillsEl);
  } else {
    titleEl.textContent = 'Nouvelle disposition réglementaire (4_Disposition)';
  }

  document.getElementById('d-article').value = disposition
    ? disposition.article
    : (parent?.article || multiParents?.[0]?.article || '');
  document.getElementById('d-regime').value = disposition
    ? disposition.regime
    : (parent || multiParents ? 'Autorisé conformément au droit commun' : 'Interdit strict');
  document.getElementById('d-verbatim').value = disposition ? disposition.verbatim : '';
  document.getElementById('d-cond-temp').value = disposition ? disposition.condition_temporelle : '';
  document.getElementById('d-cond-quant').value = disposition ? disposition.condition_quantitative : '';
  document.getElementById('d-cond-autre').value = disposition ? disposition.condition_autre : '';

  const defaultPortee = disposition
    ? disposition.type_portee
    : (parent?.type_portee === 'Thème' ? 'Activité' : 'Activité');
  document.querySelector(`input[name="d-type-portee"][value="${defaultPortee}"]`).checked = true;

  state.dispSelectedCodes = disposition && disposition.code_portee ? [disposition.code_portee] : [];
  state.dispSelectedAttrs = disposition ? JSON.parse(JSON.stringify(disposition.attributs || [])) : [];

  const preZones = disposition
    ? disposition.zone_ids
    : (parent ? parent.zone_ids : (multiParents ? multiParents[0].zone_ids : []));
  renderDispositionZonesCheckboxes(preZones);
  renderPorteePicker();
  renderAttributsGrid();

  openModal('modal-disp');
}

function showMatrixSuggestions(parents, matrixWrap, pillsEl) {
  const matrice = state.referentiel.matrice_theme_zpf || {};
  const codes = new Set();
  for (const p of parents) {
    if (p.type_portee === 'Thème' && matrice[p.code_portee]) {
      matrice[p.code_portee].forEach((c) => codes.add(c));
    }
  }
  if (!codes.size) return;
  matrixWrap.style.display = 'block';
  pillsEl.innerHTML = [...codes].map((c) => {
    const act = state.zpfByCode[c];
    const lbl = act ? `${c} — ${act.libelle}` : c;
    return `<button type="button" class="suggestion-pill" data-suggest-code="${esc(c)}">+ ${esc(lbl)}</button>`;
  }).join('');

  pillsEl.querySelectorAll('[data-suggest-code]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelector('input[name="d-type-portee"][value="Activité"]').checked = true;
      const code = btn.dataset.suggestCode;
      if (!state.dispSelectedCodes.includes(code)) {
        if (state.dispEditId) state.dispSelectedCodes = [code];
        else state.dispSelectedCodes.push(code);
      }
      renderPorteePicker();
      renderAttributsGrid();
    });
  });
}

function renderDispositionParentOptions(selectedParentId = null) {
  const tid = Number(document.getElementById('d-texte').value);
  const sel = document.getElementById('d-parent');
  const candidates = state.dispositions.filter(
    (d) => d.id_texte === tid && !d.id_disposition_parente && d.id_disposition !== state.dispEditId
  );
  let html = '<option value="">Aucune (règle principale)</option>';
  for (const c of candidates) {
    html += `<option value="${c.id_disposition}">#${c.id_disposition} (${esc(c.article || '—')}) — ${esc(porteeLabel(c.type_portee, c.code_portee))} [${esc(c.regime)}]</option>`;
  }
  sel.innerHTML = html;
  if (selectedParentId) sel.value = String(selectedParentId);
}

function renderDispositionZonesCheckboxes(preselected = []) {
  const tid = Number(document.getElementById('d-texte').value);
  const linkedZones = state.zones.filter((z) => (z.texte_ids || []).includes(tid));
  const list = linkedZones.length ? linkedZones : state.zones;
  const pre = new Set(preselected);
  const wrap = document.getElementById('d-zones-checks');
  if (!list.length) {
    wrap.innerHTML = '<span class="muted">Aucune zone enregistrée (vous pourrez en créer dans l\'Étape 2).</span>';
    return;
  }
  wrap.innerHTML = list.map((z) => `
    <label>
      <input type="checkbox" value="${z.id_zone}" ${pre.has(z.id_zone) ? 'checked' : ''} />
      #${z.id_zone} ${esc(z.nom_zone)}
    </label>
  `).join('');
}

function renderPorteePicker() {
  const typePortee = document.querySelector('input[name="d-type-portee"]:checked').value;
  const wrap = document.getElementById('d-portee-picker-wrap');
  const isEdit = Boolean(state.dispEditId);

  if (typePortee === 'Texte') {
    wrap.style.display = 'none';
    updateSaveDispButtonLabel();
    return;
  }
  wrap.style.display = 'block';
  document.getElementById('d-portee-multi-hint').textContent = isEdit
    ? 'Mode modification : 1 code unique'
    : 'Sélection multiple autorisée (1 disposition par code)';

  const q = document.getElementById('d-portee-search').value.trim().toLowerCase();
  const listEl = document.getElementById('d-portee-list');

  // Chips sélectionnés
  const chipsEl = document.getElementById('d-portee-selected');
  chipsEl.innerHTML = state.dispSelectedCodes.map((c) => `
    <span class="chip-remove">
      ${esc(porteeLabel(typePortee, c))}
      <button type="button" data-remove-portee="${esc(c)}">&times;</button>
    </span>
  `).join('');
  chipsEl.querySelectorAll('[data-remove-portee]').forEach((b) => {
    b.addEventListener('click', () => {
      state.dispSelectedCodes = state.dispSelectedCodes.filter((x) => x !== b.dataset.removePortee);
      renderPorteePicker();
      renderAttributsGrid();
    });
  });

  if (typePortee === 'Thème') {
    const themes = state.referentiel.nomenclatures.THEME.filter((t) =>
      !q || t.label.toLowerCase().includes(q)
    );
    listEl.innerHTML = themes.map((t) => {
      const checked = state.dispSelectedCodes.includes(t.code);
      return `
        <label class="picker-option ${checked ? 'checked' : ''}">
          <input type="${isEdit ? 'radio' : 'checkbox'}" name="portee-opt" value="${esc(t.code)}" ${checked ? 'checked' : ''} />
          <span>${esc(t.label)}</span>
        </label>
      `;
    }).join('');
  } else {
    const acts = state.referentiel.activites_zpf.filter((a) => {
      if (!q) return true;
      return `${a.code} ${a.libelle} ${a.definition} ${a.exemples}`.toLowerCase().includes(q);
    });
    listEl.innerHTML = acts.slice(0, 120).map((a) => {
      const checked = state.dispSelectedCodes.includes(a.code);
      return `
        <label class="picker-option lvl-${q ? 0 : a.niveau} ${checked ? 'checked' : ''}">
          <input type="${isEdit ? 'radio' : 'checkbox'}" name="portee-opt" value="${esc(a.code)}" ${checked ? 'checked' : ''} />
          <div>
            <span class="mono" style="color:var(--primary); font-weight:700;">${esc(a.code)}</span>
            <span>${esc(a.libelle)}</span>
            ${a.exemples ? `<div class="muted" style="font-size:11.5px;">Ex. ${esc(a.exemples)}</div>` : ''}
          </div>
        </label>
      `;
    }).join('') + (acts.length > 120 ? `<div class="muted" style="padding:6px;">… ${acts.length - 120} autres résultats : affinez la recherche.</div>` : '');
  }

  listEl.querySelectorAll('input[name="portee-opt"]').forEach((inp) => {
    inp.addEventListener('change', () => {
      const val = inp.value;
      if (isEdit) {
        state.dispSelectedCodes = [val];
      } else if (inp.checked) {
        if (!state.dispSelectedCodes.includes(val)) state.dispSelectedCodes.push(val);
      } else {
        state.dispSelectedCodes = state.dispSelectedCodes.filter((x) => x !== val);
      }
      renderPorteePicker();
      renderAttributsGrid();
    });
  });

  updateSaveDispButtonLabel();
}

function updateSaveDispButtonLabel() {
  const btn = document.getElementById('btn-save-disp');
  if (state.dispEditId) {
    btn.textContent = 'Enregistrer les modifications';
    return;
  }
  const typePortee = document.querySelector('input[name="d-type-portee"]:checked').value;
  const nbCodes = typePortee === 'Texte' ? 1 : Math.max(1, state.dispSelectedCodes.length);
  const nbParents = Math.max(1, state.dispMultiParentIds.length);
  const total = nbCodes * nbParents;
  btn.textContent = total > 1
    ? `Créer ${total} dispositions`
    : 'Enregistrer la disposition';
}

function renderAttributsGrid() {
  const selectedCodes = new Set(state.dispSelectedAttrs.map((a) => a.code));
  const chipsEl = document.getElementById('d-attributs-selected');
  chipsEl.innerHTML = state.dispSelectedAttrs.map((a) => `
    <span class="chip-remove">
      ${esc(a.attribut)} : ${esc(a.valeur)} <span class="mono">(${esc(a.code)})</span>
      <button type="button" data-rm-attr="${esc(a.code)}">&times;</button>
    </span>
  `).join('');
  chipsEl.querySelectorAll('[data-rm-attr]').forEach((b) => {
    b.addEventListener('click', () => {
      state.dispSelectedAttrs = state.dispSelectedAttrs.filter((x) => x.code !== b.dataset.rmAttr);
      renderAttributsGrid();
    });
  });

  const showAllPratiques = document.getElementById('d-show-all-pratiques').checked;
  const typePortee = document.querySelector('input[name="d-type-portee"]:checked').value;

  // Groupement attributs transversaux
  const groups = [];
  const transMap = {};
  for (const a of state.referentiel.attributs_transversaux) {
    (transMap[a.attribut] ||= []).push({ ...a, type: 'transversal' });
  }
  for (const [k, items] of Object.entries(transMap)) {
    groups.push({ title: `Transversal · ${k}`, items });
  }

  // Pratiques associées (filtrées par branche ZPF sélectionnée sauf si "Tout afficher")
  const pratMap = {};
  for (const p of state.referentiel.pratiques_associees) {
    const matchBranch = showAllPratiques || (
      typePortee === 'Activité' &&
      state.dispSelectedCodes.some((c) => c === p.branche || c.startsWith(p.branche + '.') || p.branche.startsWith(c + '.'))
    );
    if (matchBranch) {
      const key = `${p.branche_label} — ${p.attribut}`;
      (pratMap[key] ||= []).push({ ...p, type: 'pratique' });
    }
  }
  for (const [k, items] of Object.entries(pratMap)) {
    groups.push({ title: `Pratique · ${k}`, items });
  }

  const grid = document.getElementById('d-attributs-grid');
  grid.innerHTML = groups.map((g) => `
    <div class="attr-card">
      <div class="attr-card-title">${esc(g.title)}</div>
      <div class="attr-chip-list">
        ${g.items.map((it) => `
          <button
            type="button"
            class="attr-toggle ${selectedCodes.has(it.code) ? 'selected' : ''}"
            data-attr-code="${esc(it.code)}"
            data-attr-name="${esc(it.attribut)}"
            data-attr-val="${esc(it.valeur)}"
            data-attr-type="${esc(it.type)}"
            title="${esc(it.description || it.valeur)}"
          >${esc(it.valeur)}</button>
        `).join('')}
      </div>
    </div>
  `).join('');

  grid.querySelectorAll('[data-attr-code]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = btn.dataset.attrCode;
      if (selectedCodes.has(code)) {
        state.dispSelectedAttrs = state.dispSelectedAttrs.filter((x) => x.code !== code);
      } else {
        state.dispSelectedAttrs.push({
          attribut: btn.dataset.attrName,
          code,
          valeur: btn.dataset.attrVal,
          type: btn.dataset.attrType,
        });
      }
      renderAttributsGrid();
    });
  });
}

async function saveDisposition(e) {
  e.preventDefault();
  const id = state.dispEditId;
  const typePortee = document.querySelector('input[name="d-type-portee"]:checked').value;
  if (typePortee !== 'Texte' && !state.dispSelectedCodes.length) {
    showToast('Sélectionnez au moins un code de portée (activité ZPF ou thème).', true);
    return;
  }

  const zoneIds = [...document.querySelectorAll('#d-zones-checks input:checked')].map((i) => Number(i.value));
  const payload = {
    id_texte: Number(document.getElementById('d-texte').value),
    type_portee: typePortee,
    code_portee: typePortee === 'Texte' ? '' : state.dispSelectedCodes[0],
    codes_portee: typePortee === 'Texte' ? [''] : state.dispSelectedCodes,
    regime: document.getElementById('d-regime').value,
    attributs: state.dispSelectedAttrs,
    zone_ids: zoneIds,
    condition_temporelle: document.getElementById('d-cond-temp').value.trim(),
    condition_quantitative: document.getElementById('d-cond-quant').value.trim(),
    condition_autre: document.getElementById('d-cond-autre').value.trim(),
    article: document.getElementById('d-article').value.trim(),
    verbatim: document.getElementById('d-verbatim').value.trim(),
    id_disposition_parente: document.getElementById('d-parent').value || null,
    parent_ids: state.dispMultiParentIds.length ? state.dispMultiParentIds : undefined,
  };

  try {
    if (id) {
      await api(`./api/dispositions/${id}`, { method: 'PUT', body: payload });
      showToast('Disposition mise à jour.');
    } else {
      const res = await api('./api/dispositions', { method: 'POST', body: payload });
      state.selectedParentIds.clear();
      showToast(res.count > 1 ? `${res.count} dispositions créées.` : 'Disposition enregistrée.');
    }
    closeModal('modal-disp');
    await actions.refreshAllData();
  } catch (err) {
    showToast(err.message, true);
  }
}
