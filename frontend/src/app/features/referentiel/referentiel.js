import { state } from '../../core/state.js';
import { esc } from '../../shared/ui.js';

export function setupReferentielEvents() {
  document.querySelectorAll('.subtab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sub = btn.dataset.subtab;
      document.querySelectorAll('.subtab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      ['zpf', 'attributs', 'nomenclatures', 'matrice'].forEach((k) => {
        document.getElementById(`ref-subtab-${k}`).style.display = k === sub ? 'block' : 'none';
      });
    });
  });

  ['ref-zpf-q', 'ref-zpf-level', 'ref-zpf-milieu'].forEach((id) => {
    document.getElementById(id).addEventListener('input', renderZpfTable);
    document.getElementById(id).addEventListener('change', renderZpfTable);
  });
}

export function renderReferentielTabs() {
  renderZpfTable();

  // Attributs & Pratiques
  const attrHtml = `
    <h3 class="ref-section-title">Attributs transversaux (${state.referentiel.attributs_transversaux.length})</h3>
    <div class="table-container" style="margin-bottom:24px;">
      <table class="cicada-table">
        <thead><tr><th>Attribut</th><th>Code</th><th>Valeur</th><th>Description</th></tr></thead>
        <tbody>
          ${state.referentiel.attributs_transversaux.map((a) => `
            <tr>
              <td><strong>${esc(a.attribut)}</strong></td>
              <td class="mono">${esc(a.code)}</td>
              <td>${esc(a.valeur)}</td>
              <td class="muted">${esc(a.description)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
    <h3 class="ref-section-title">Pratiques et modalités associées (${state.referentiel.pratiques_associees.length})</h3>
    <div class="table-container">
      <table class="cicada-table">
        <thead><tr><th>Branche ZPF</th><th>Attribut</th><th>Code</th><th>Valeur</th></tr></thead>
        <tbody>
          ${state.referentiel.pratiques_associees.map((p) => `
            <tr>
              <td><strong>${esc(p.branche_label)}</strong></td>
              <td>${esc(p.attribut)}</td>
              <td class="mono">${esc(p.code)}</td>
              <td>${esc(p.valeur)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
  document.getElementById('ref-subtab-attributs').innerHTML = attrHtml;

  // Nomenclatures
  const nom = state.referentiel.nomenclatures;
  document.getElementById('ref-subtab-nomenclatures').innerHTML = Object.entries(nom).map(([key, items]) => `
    <div class="ref-card">
      <h3 class="ref-section-title">${esc(key)} (${items.length})</h3>
      <div style="display:flex; flex-wrap:wrap; gap:6px;">
        ${items.map((it) => `
          <span class="tag ${it.variant ? 'tag--' + it.variant : ''}" title="${esc(it.detail || '')}">
            ${esc(it.label)}${it.detail ? ` — ${esc(it.detail)}` : ''}
          </span>
        `).join('')}
      </div>
    </div>
  `).join('');

  // Matrice Thème <-> ZPF
  const mat = state.referentiel.matrice_theme_zpf;
  document.getElementById('ref-subtab-matrice').innerHTML = `
    <p class="section-description">
      Cette matrice relie chaque thème transversal aux branches d'activités ZPF les plus susceptibles d'être visées en exception (aide à la saisie des exceptions).
    </p>
    <div class="table-container">
      <table class="cicada-table">
        <thead><tr><th>Thème transversal</th><th>Branches / activités ZPF associées</th></tr></thead>
        <tbody>
          ${Object.entries(mat).map(([theme, codes]) => `
            <tr>
              <td><strong>${esc(theme)}</strong></td>
              <td>
                <div style="display:flex; flex-wrap:wrap; gap:5px;">
                  ${codes.map((c) => {
                    const act = state.zpfByCode[c];
                    return `<span class="tag tag--info">${esc(c)}${act ? ' — ' + esc(act.libelle) : ''}</span>`;
                  }).join('')}
                </div>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
}

export function renderZpfTable() {
  const q = document.getElementById('ref-zpf-q').value.trim().toLowerCase();
  const lvl = document.getElementById('ref-zpf-level').value;
  const mil = document.getElementById('ref-zpf-milieu').value;

  const list = state.referentiel.activites_zpf.filter((a) => {
    if (lvl !== '' && a.niveau !== Number(lvl)) return false;
    if (mil && !a.milieux.includes(mil)) return false;
    if (q) {
      const hay = `${a.code} ${a.libelle} ${a.definition} ${a.exemples}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const tbody = document.getElementById('ref-zpf-tbody');
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="muted">Aucune activité ZPF trouvée.</td></tr>';
    return;
  }

  tbody.innerHTML = list.map((a) => `
    <tr>
      <td class="mono" style="font-weight:700; color:var(--primary); white-space:nowrap;">${esc(a.code)}</td>
      <td><span class="tag">Niv. ${a.niveau}</span></td>
      <td class="${q ? '' : 'lvl-' + a.niveau}">${esc(a.libelle)}</td>
      <td>
        ${a.definition ? `<div>${esc(a.definition)}</div>` : ''}
        ${a.exemples ? `<div class="muted" style="margin-top:3px;">Ex. ${esc(a.exemples)}</div>` : ''}
      </td>
      <td>
        <div style="display:flex; flex-wrap:wrap; gap:4px;">
          ${a.milieux.map((m) => `<span class="tag tag--success">${esc(m)}</span>`).join('')}
        </div>
      </td>
    </tr>
  `).join('');
}
