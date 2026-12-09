/* global L */
import { actions } from '../../core/actions.js';
import { api } from '../../core/api.js';
import { state, ZONE_COLORS } from '../../core/state.js';
import { attachBaseLayers } from '../../shared/map-layers.js';
import { closeModal, confirmDialog, esc, openModal, showToast } from '../../shared/ui.js';

export function setupZonesEvents() {
  document.getElementById('zone-filter-texte').addEventListener('change', () => {
    renderZonesList();
    renderZonesOnMap();
  });
  document.getElementById('toggle-cicada-sites-layer').addEventListener('change', renderCicadaSitesOnMap);
  document.getElementById('btn-import-cicada-geom').addEventListener('click', importCicadaSiteGeometry);
  document.getElementById('btn-new-zone').addEventListener('click', () => openZoneModal(null));
  document.getElementById('form-zone').addEventListener('submit', saveZone);
  document.getElementById('z-geojson-file').addEventListener('change', onGeojsonFileUpload);
  document.getElementById('btn-sync-geom-map').addEventListener('click', syncTextareaToEditMap);
}

export function ensureZonesMap() {
  if (state.zonesMap) return;
  state.zonesMap = L.map('zones-map').setView([43.52, 4.58], 11);
  attachBaseLayers(state.zonesMap);
  state.cicadaSitesLayerGroup = L.featureGroup().addTo(state.zonesMap);
  state.zonesLayerGroup = L.featureGroup().addTo(state.zonesMap);
}

export function renderCicadaSitesOnMap() {
  if (!state.zonesMap || !state.cicadaSitesLayerGroup) return;
  state.cicadaSitesLayerGroup.clearLayers();
  const checked = document.getElementById('toggle-cicada-sites-layer')?.checked;
  if (!checked || !state.cicadaSites.length) return;

  for (const s of state.cicadaSites) {
    if (!s.geom) continue;
    const layer = L.geoJSON(s.geom, {
      style: {
        color: '#746F6E',
        weight: 2,
        dashArray: '6 5',
        fillColor: '#025359',
        fillOpacity: 0.06,
      },
    });
    layer.bindPopup(`
      <strong>Site CICADA #${s.id_site} (lecture seule)</strong><br/>
      ${esc(s.nom_site)}<br/>
      <span style="font-size:12px; color:#746F6E;">${esc([s.type_site, s.id_inpn].filter(Boolean).join(' · '))}</span>
    `);
    layer.addTo(state.cicadaSitesLayerGroup);
  }
}

function importCicadaSiteGeometry() {
  const sid = Number(document.getElementById('z-import-cicada-site').value || 0);
  if (!sid) {
    showToast('Choisissez un site CICADA dans la liste.', true);
    return;
  }
  const site = state.cicadaSitesById[sid];
  if (!site || !site.geom) {
    showToast('Ce site CICADA ne possède pas de géométrie.', true);
    return;
  }
  document.getElementById('z-geom').value = JSON.stringify(site.geom);
  if (!document.getElementById('z-nom').value.trim()) {
    document.getElementById('z-nom').value = `Périmètre — ${site.nom_site}`;
  }
  syncTextareaToEditMap();
  showToast(`Géométrie du site CICADA « ${site.nom_site} » copiée dans le formulaire.`);
}

function filteredZones() {
  const tid = document.getElementById('zone-filter-texte').value;
  if (!tid) return state.zones;
  return state.zones.filter((z) => (z.texte_ids || []).includes(Number(tid)));
}

export function renderZonesList() {
  const list = filteredZones();
  const el = document.getElementById('zones-list');
  if (!list.length) {
    el.innerHTML = '<div class="empty-box">Aucune zone géographique pour ce filtre. Cliquez sur « + Nouvelle zone » pour en créer une.</div>';
    return;
  }

  el.innerHTML = list.map((z, idx) => {
    const color = ZONE_COLORS[idx % ZONE_COLORS.length];
    const textesBadges = (z.textes || [])
      .map((t) => `<span class="tag tag--info">#${t.id_texte} ${esc(t.nom_reglementation)}</span>`)
      .join('');
    return `
      <div class="zone-item ${state.selectedZoneId === z.id_zone ? 'selected' : ''}" data-select-zone="${z.id_zone}">
        <div class="zone-item-head">
          <div style="display:flex; align-items:center; gap:8px;">
            <span style="width:12px; height:12px; border-radius:3px; background:${color}; display:inline-block; flex-shrink:0;"></span>
            <span class="zone-item-title">#${z.id_zone} — ${esc(z.nom_zone)}</span>
          </div>
          <span class="tag ${z.geom_json ? 'tag--success' : 'tag--warning'}">
            ${z.geom_json ? esc(z.geom_json.type) : 'Sans géom.'}
          </span>
        </div>
        ${z.description ? `<p class="muted" style="margin:6px 0;">${esc(z.description)}</p>` : ''}
        <div style="display:flex; flex-wrap:wrap; gap:4px; margin:6px 0;">
          ${textesBadges || '<span class="muted">Non rattachée à un texte</span>'}
        </div>
        <div class="zone-item-footer">
          <span class="muted">${z.nb_dispositions} disposition(s)${z.surface_ha ? ` · ${z.surface_ha} ha` : ''}</span>
          <div class="actions-content">
            <button type="button" class="btn-action" data-zone-disps="${z.id_zone}" title="Voir les dispositions de cette zone">
              <span>Dispositions</span>
              <i class="fi fi-rr-eye" aria-hidden="true"></i>
            </button>
            <button type="button" class="btn-icon-only" data-edit-zone="${z.id_zone}" title="Modifier la zone" aria-label="Modifier la zone">
              <i class="fi fi-rr-pencil" aria-hidden="true"></i>
            </button>
            <button type="button" class="btn-icon-only btn-icon-only--danger" data-del-zone="${z.id_zone}" title="Supprimer la zone" aria-label="Supprimer la zone">
              <i class="fi fi-rr-trash" aria-hidden="true"></i>
            </button>
          </div>
        </div>
      </div>
    `;
  }).join('');

  el.querySelectorAll('[data-select-zone]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const zid = Number(card.dataset.selectZone);
      state.selectedZoneId = zid;
      renderZonesList();
      const layer = state.zoneLayersById[zid];
      if (layer && state.zonesMap) {
        if (layer.getBounds) state.zonesMap.fitBounds(layer.getBounds().pad(0.25));
        layer.openPopup();
      }
    });
  });
  el.querySelectorAll('[data-zone-disps]').forEach((b) => {
    b.addEventListener('click', () => {
      actions.openDispositionsForZone(b.dataset.zoneDisps);
    });
  });
  el.querySelectorAll('[data-edit-zone]').forEach((b) => {
    b.addEventListener('click', () => {
      const z = state.zones.find((x) => x.id_zone === Number(b.dataset.editZone));
      if (z) openZoneModal(z);
    });
  });
  el.querySelectorAll('[data-del-zone]').forEach((b) => {
    b.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: 'Supprimer la zone géographique',
        message: 'Supprimer cette zone géographique ?',
        confirmLabel: 'Supprimer',
      });
      if (!ok) return;
      try {
        await api(`./api/zones/${b.dataset.delZone}`, { method: 'DELETE' });
        await actions.refreshAllData();
        showToast('Zone supprimée.');
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}

export function renderZonesOnMap() {
  if (!state.zonesMap || !state.zonesLayerGroup) return;
  renderCicadaSitesOnMap();
  state.zonesLayerGroup.clearLayers();
  state.zoneLayersById = {};

  const list = filteredZones();
  list.forEach((z, idx) => {
    if (!z.geom_json) return;
    const color = ZONE_COLORS[idx % ZONE_COLORS.length];
    const layer = L.geoJSON(z.geom_json, {
      style: { color, weight: 2.5, fillColor: color, fillOpacity: 0.22 },
    });
    layer.bindPopup(`
      <strong>#${z.id_zone} — ${esc(z.nom_zone)}</strong><br/>
      <span style="font-size:12px;">${esc(z.description || '')}</span><br/>
      <span style="font-size:12px; color:#025359;"><b>${z.nb_dispositions}</b> disposition(s) · <b>${z.textes.length}</b> texte(s)</span>
    `);
    layer.on('click', () => {
      state.selectedZoneId = z.id_zone;
      renderZonesList();
    });
    layer.addTo(state.zonesLayerGroup);
    state.zoneLayersById[z.id_zone] = layer;
  });

  if (state.zonesLayerGroup.getLayers().length) {
    state.zonesMap.fitBounds(state.zonesLayerGroup.getBounds().pad(0.18));
  }
}

function ensureEditMap() {
  if (state.editMap) return;
  state.editMap = L.map('zone-edit-map').setView([43.52, 4.58], 10);
  attachBaseLayers(state.editMap);
  state.editDrawnItems = new L.FeatureGroup();
  state.editMap.addLayer(state.editDrawnItems);

  const drawControl = new L.Control.Draw({
    edit: { featureGroup: state.editDrawnItems },
    draw: {
      polygon: true,
      rectangle: true,
      polyline: true,
      marker: true,
      circle: false,
      circlemarker: false,
    },
  });
  state.editMap.addControl(drawControl);

  const syncFromDrawn = () => {
    const layers = state.editDrawnItems.getLayers();
    if (!layers.length) {
      document.getElementById('z-geom').value = '';
      return;
    }
    const gj = layers[0].toGeoJSON();
    document.getElementById('z-geom').value = JSON.stringify(gj.geometry);
  };

  state.editMap.on(L.Draw.Event.CREATED, (ev) => {
    state.editDrawnItems.clearLayers();
    state.editDrawnItems.addLayer(ev.layer);
    syncFromDrawn();
  });
  state.editMap.on(L.Draw.Event.EDITED, syncFromDrawn);
  state.editMap.on(L.Draw.Event.DELETED, syncFromDrawn);
}

function syncTextareaToEditMap() {
  ensureEditMap();
  state.editDrawnItems.clearLayers();
  const raw = document.getElementById('z-geom').value.trim();
  if (!raw) return;
  try {
    let obj = JSON.parse(raw);
    if (obj.type === 'Feature') obj = obj.geometry;
    if (obj.type === 'FeatureCollection' && obj.features?.[0]?.geometry) {
      obj = obj.features[0].geometry;
    }
    const layer = L.geoJSON(obj);
    layer.eachLayer((l) => state.editDrawnItems.addLayer(l));
    if (state.editDrawnItems.getLayers().length) {
      state.editMap.fitBounds(state.editDrawnItems.getBounds().pad(0.25));
    }
  } catch {
    showToast('GeoJSON invalide : vérifiez la syntaxe JSON.', true);
  }
}

export function openZoneModal(z) {
  document.getElementById('form-zone').reset();
  document.getElementById('modal-zone-title').textContent = z
    ? `Modifier la zone #${z.id_zone}`
    : 'Nouvelle zone géographique (2_Zone)';
  document.getElementById('z-id').value = z ? z.id_zone : '';
  document.getElementById('z-nom').value = z ? z.nom_zone : '';
  document.getElementById('z-desc').value = z ? z.description : '';
  document.getElementById('z-geom').value = z && z.geom ? z.geom : '';

  const activeFilterTid = Number(document.getElementById('zone-filter-texte').value || 0);
  const linked = new Set(z ? z.texte_ids : (activeFilterTid ? [activeFilterTid] : []));
  const checksWrap = document.getElementById('z-textes-checks');
  checksWrap.innerHTML = state.textes.length
    ? state.textes.map((t) => `
        <label class="picker-option">
          <input type="checkbox" value="${t.id_texte}" ${linked.has(t.id_texte) ? 'checked' : ''} />
          <span><strong>#${t.id_texte}</strong> — ${esc(t.nom_reglementation)}</span>
        </label>
      `).join('')
    : '<span class="muted">Enregistrez un texte pour pouvoir le lier.</span>';

  openModal('modal-zone');
  setTimeout(() => {
    ensureEditMap();
    state.editMap.invalidateSize();
    state.editDrawnItems.clearLayers();
    if (z && z.geom) {
      syncTextareaToEditMap();
    } else {
      state.editMap.setView([43.52, 4.58], 10);
    }
  }, 80);
}

function onGeojsonFileUpload(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const obj = JSON.parse(String(reader.result || ''));
      let geom = obj;
      if (obj.type === 'Feature') geom = obj.geometry;
      else if (obj.type === 'FeatureCollection' && obj.features?.[0]?.geometry) {
        geom = obj.features[0].geometry;
      }
      document.getElementById('z-geom').value = JSON.stringify(geom);
      syncTextareaToEditMap();
      showToast('Géométrie GeoJSON chargée sur la carte.');
    } catch {
      showToast('Fichier GeoJSON invalide.', true);
    }
  };
  reader.readAsText(file);
}

async function saveZone(e) {
  e.preventDefault();
  const id = document.getElementById('z-id').value;
  const texteIds = [...document.querySelectorAll('#z-textes-checks input:checked')].map((i) => Number(i.value));
  const payload = {
    nom_zone: document.getElementById('z-nom').value.trim(),
    description: document.getElementById('z-desc').value.trim(),
    geom: document.getElementById('z-geom').value.trim(),
    texte_ids: texteIds,
  };
  try {
    if (id) {
      await api(`./api/zones/${id}`, { method: 'PUT', body: payload });
    } else {
      await api('./api/zones', { method: 'POST', body: payload });
    }
    closeModal('modal-zone');
    await actions.refreshAllData();
    showToast(id ? 'Zone géographique mise à jour.' : 'Zone géographique enregistrée.');
  } catch (err) {
    showToast(err.message, true);
  }
}
