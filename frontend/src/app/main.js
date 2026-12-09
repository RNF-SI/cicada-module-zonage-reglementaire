import { registerActions } from './core/actions.js';
import { api } from './core/api.js';
import { state } from './core/state.js';
import {
  renderTexteAccessSections,
  setupAccessEvents,
} from './features/access/access.js';
import { renderDispositions, setupDispositionsEvents } from './features/dispositions/dispositions.js';
import { renderReferentielTabs, setupReferentielEvents } from './features/referentiel/referentiel.js';
import { renderTextes, setupTextesEvents, showTextesList } from './features/textes/textes.js';
import { ensureZonesMap, renderZonesList, renderZonesOnMap, setupZonesEvents } from './features/zones/zones.js';
import { closeModal, confirmDialog, esc, fillSelect, showToast } from './shared/ui.js';

async function init() {
  registerActions({
    refreshAllData,
    switchTab,
    openZonesForTexte: (texteId) => {
      document.getElementById('zone-filter-texte').value = texteId;
      switchTab('zones');
      renderZonesList();
      renderZonesOnMap();
    },
    openDispositionsForTexte: (texteId) => {
      document.getElementById('disp-filter-texte').value = texteId;
      switchTab('dispositions');
      renderDispositions();
    },
    openDispositionsForZone: (zoneId) => {
      document.getElementById('disp-filter-zone').value = zoneId;
      switchTab('dispositions');
      renderDispositions();
    },
  });

  setupEvents();
  try {
    const [ctx, ref, cicadaSitesRes, cicadaPlansRes] = await Promise.all([
      api('./api/context'),
      api('./api/referentiel'),
      api('./api/cicada/sites').catch(() => ({ available: false, items: [] })),
      api('./api/cicada/plans').catch(() => ({ available: false, items: [] })),
    ]);
    state.context = ctx;
    state.access = ctx.access || { requires_access: false, is_super_admin: false, has_global_access: true };
    state.referentiel = ref;
    state.cicadaBridgeAvailable = Boolean(cicadaSitesRes?.available);
    state.cicadaSites = cicadaSitesRes?.items || [];
    state.cicadaSitesById = Object.fromEntries(state.cicadaSites.map((s) => [s.id_site, s]));
    state.cicadaPlans = cicadaPlansRes?.items || [];
    ref.activites_zpf.forEach((a) => { state.zpfByCode[a.code] = a; });
    ref.nomenclatures.REGIME.forEach((r) => { state.regimeVariants[r.code] = r.variant || 'neutral'; });

    const resetDemoBtn = document.getElementById('btn-reset-demo');
    if (resetDemoBtn) resetDemoBtn.style.display = state.access.is_super_admin ? 'inline-flex' : 'none';

    populateStaticSelects();
    populateCicadaSiteControls();
    renderContext();
    renderReferentielTabs();
    await refreshAllData();
  } catch (err) {
    showToast(err.message || 'Erreur de chargement initial', true);
  }
}

async function refreshAllData() {
  const [ctx, textesRes, zonesRes, dispsRes, catalogRes] = await Promise.all([
    api('./api/context'),
    api('./api/textes'),
    api('./api/zones'),
    api('./api/dispositions'),
    api('./api/access/catalog').catch(() => ({ pending: [], other: [], locked_zones_count: 0 })),
  ]);
  state.context = ctx;
  state.access = ctx.access || state.access;
  state.textes = textesRes.items || [];
  state.zones = zonesRes.items || [];
  state.dispositions = dispsRes.items || [];
  state.pendingTexteRequests = catalogRes?.pending || [];
  state.otherTextes = catalogRes?.other || [];
  state.lockedZonesCount = catalogRes?.locked_zones_count || 0;

  renderContext();
  populateDynamicSelects();
  renderTextes();
  renderTexteAccessSections();
  renderZonesList();
  if (state.activeTab === 'zones') {
    ensureZonesMap();
    renderZonesOnMap();
  }
  renderDispositions();
}

function renderContext() {
  const ctx = state.context;
  if (!ctx) return;
  document.getElementById('ctx-user').textContent = ctx.user_name || 'Utilisateur local';
  const badge = document.getElementById('ctx-bridge-badge');
  if (state.cicadaBridgeAvailable) {
    badge.className = 'tag tag--primary';
    badge.textContent = `Noyau CICADA (lecture seule) : ${state.cicadaSites.length} site(s) · ${state.cicadaPlans.length} plan(s)`;
  } else {
    badge.className = 'tag tag--info';
    badge.textContent = 'Base module autonome (hors pont CICADA)';
  }
  document.getElementById('ctx-meta').textContent =
    `Conteneur : ${ctx.hostname} · Préfixe : ${ctx.base_path} · ${ctx.isolation_notice}`;
  document.getElementById('kpi-textes').textContent = ctx.stats.nb_textes;
  document.getElementById('kpi-zones').textContent = ctx.stats.nb_zones;
  document.getElementById('kpi-dispositions').textContent = ctx.stats.nb_dispositions;
  document.getElementById('kpi-exceptions').textContent = ctx.stats.nb_exceptions;
  document.getElementById('kpi-zpf').textContent = ctx.stats.nb_activites_zpf;
}

function populateCicadaSiteControls() {
  const selTexte = document.getElementById('t-site-select');
  const inpTexte = document.getElementById('t-id-site');
  const hintTexte = document.getElementById('t-site-hint');
  const importWrap = document.getElementById('z-import-cicada-wrap');
  const importSel = document.getElementById('z-import-cicada-site');
  const layerCount = document.getElementById('cicada-sites-layer-count');

  if (state.cicadaBridgeAvailable && state.cicadaSites.length) {
    selTexte.style.display = 'block';
    inpTexte.style.display = 'none';
    selTexte.innerHTML = '<option value="">— Aucun site lié —</option>' + state.cicadaSites.map((s) => {
      const extra = [s.type_site, s.id_inpn].filter(Boolean).join(' · ');
      return `<option value="${s.id_site}">#${s.id_site} — ${esc(s.nom_site)}${extra ? ' (' + esc(extra) + ')' : ''}</option>`;
    }).join('');
    hintTexte.textContent = `Liste lue en direct depuis CICADA en lecture seule (${state.cicadaSites.length} sites accessibles à votre compte).`;

    const withGeom = state.cicadaSites.filter((s) => Boolean(s.geom));
    layerCount.textContent = `${withGeom.length} périmètre(s) CICADA disponibles`;
    if (withGeom.length) {
      importWrap.style.display = 'flex';
      importSel.innerHTML = '<option value="">— Choisir un site CICADA avec géométrie —</option>' + withGeom.map((s) =>
        `<option value="${s.id_site}">#${s.id_site} — ${esc(s.nom_site)}${s.type_site ? ' (' + esc(s.type_site) + ')' : ''}</option>`
      ).join('');
    }
  } else if (state.cicadaBridgeAvailable) {
    selTexte.style.display = 'none';
    inpTexte.style.display = 'block';
    importWrap.style.display = 'none';
    hintTexte.textContent = "Connecté à CICADA (lecture seule) — aucun site actif n'existe encore dans votre instance.";
    layerCount.textContent = "Connecté à CICADA (0 site dans l'instance)";
  } else {
    selTexte.style.display = 'none';
    inpTexte.style.display = 'block';
    importWrap.style.display = 'none';
    layerCount.textContent = 'Connectez le module via CICADA pour superposer les sites.';
  }
}

function populateStaticSelects() {
  const nom = state.referentiel.nomenclatures;
  fillSelect('filter-texte-statut', nom.STATUT_TEXTE, { emptyLabel: 'Tous les statuts' });
  fillSelect('filter-texte-type', nom.TYPE_TEXTE, { emptyLabel: 'Toutes les formes juridiques' });
  fillSelect('disp-filter-regime', nom.REGIME, { emptyLabel: 'Tous les régimes' });

  fillSelect('t-type-regl', nom.TYPE_REGLEMENTATION, { emptyLabel: '— Choisir —' });
  fillSelect('t-type-texte', nom.TYPE_TEXTE, { emptyLabel: '— Choisir —' });
  fillSelect('t-autorite', nom.AUTORITE, { emptyLabel: '— Choisir —' });
  fillSelect('t-statut', nom.STATUT_TEXTE, { withDetail: true });
  fillSelect('d-regime', nom.REGIME);
}

function populateDynamicSelects() {
  const texteItems = state.textes.map((t) => ({
    code: String(t.id_texte),
    label: `#${t.id_texte} — ${t.nom_reglementation}`,
  }));
  fillSelect('zone-filter-texte', texteItems, { emptyLabel: 'Toutes les zones' });
  fillSelect('disp-filter-texte', texteItems, { emptyLabel: 'Tous les textes' });
  fillSelect('d-texte', texteItems);
  fillSelect('t-modifie', texteItems, { emptyLabel: 'Aucun' });

  const zoneItems = state.zones.map((z) => ({
    code: String(z.id_zone),
    label: `#${z.id_zone} — ${z.nom_zone}`,
  }));
  fillSelect('disp-filter-zone', zoneItems, { emptyLabel: 'Toutes les zones' });
}

function switchTab(tabName) {
  state.activeTab = tabName;
  if (tabName === 'textes') {
    showTextesList();
  }
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
  if (tabName === 'zones') {
    setTimeout(() => {
      ensureZonesMap();
      state.zonesMap.invalidateSize();
      renderZonesOnMap();
    }, 60);
  }
}

function setupEvents() {
  // Onglets principaux
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Fermeture modales
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll('.modal-backdrop').forEach((bd) => {
    if (bd.id === 'modal-confirm') return;
    bd.addEventListener('click', (e) => {
      if (e.target === bd) bd.classList.remove('open');
    });
  });

  // Reset démo
  document.getElementById('btn-reset-demo').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Réinitialiser le jeu de démonstration',
      message: 'Réinitialiser la base du module avec les données de démonstration ?',
      confirmLabel: 'Réinitialiser',
    });
    if (!ok) return;
    try {
      await api('./api/demo/reset', { method: 'POST', body: {} });
      state.selectedParentIds.clear();
      await refreshAllData();
      showToast('Jeu de démonstration réinitialisé.');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  setupTextesEvents();
  setupZonesEvents();
  setupDispositionsEvents();
  setupReferentielEvents();
  setupAccessEvents();
}

document.addEventListener('DOMContentLoaded', init);
