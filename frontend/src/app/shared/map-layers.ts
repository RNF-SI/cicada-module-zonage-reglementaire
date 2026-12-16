import type * as LeafletNS from 'leaflet';

export interface DrawHandlerInstance {
  enable(): void;
  disable(): void;
}

declare global {
  interface Window {
    L: typeof LeafletNS & {
      Control: typeof LeafletNS.Control & {
        Draw: new (options: Record<string, unknown>) => LeafletNS.Control;
      };
      Draw: {
        Event: {
          CREATED: string;
          EDITED: string;
          DELETED: string;
          DRAWSTART: string;
          DRAWSTOP: string;
        };
        Polyline: new (map: LeafletNS.Map, options?: Record<string, unknown>) => DrawHandlerInstance;
        Polygon: new (map: LeafletNS.Map, options?: Record<string, unknown>) => DrawHandlerInstance;
        Rectangle: new (map: LeafletNS.Map, options?: Record<string, unknown>) => DrawHandlerInstance;
      };
      drawLocal?: {
        draw?: {
          toolbar?: {
            actions?: { title?: string; text?: string };
            finish?: { title?: string; text?: string };
            undo?: { title?: string; text?: string };
            buttons?: Record<string, string>;
          };
          handlers?: {
            polyline?: { tooltip?: Record<string, string> };
            polygon?: { tooltip?: Record<string, string> };
            rectangle?: { tooltip?: Record<string, string> };
            marker?: { tooltip?: Record<string, string> };
          };
        };
        edit?: {
          toolbar?: {
            actions?: {
              save?: { title?: string; text?: string };
              cancel?: { title?: string; text?: string };
              clearAll?: { title?: string; text?: string };
            };
            buttons?: Record<string, string>;
          };
          handlers?: {
            edit?: { tooltip?: Record<string, string> };
            remove?: { tooltip?: Record<string, string> };
          };
        };
      };
    };
  }
}

let iconsConfigured = false;
let drawLocalConfigured = false;

export function getLeaflet(): Window['L'] {
  const L = window.L;
  if (!iconsConfigured && L?.Icon?.Default) {
    L.Icon.Default.mergeOptions({
      iconRetinaUrl: './assets/vendor/leaflet/images/marker-icon-2x.png',
      iconUrl: './assets/vendor/leaflet/images/marker-icon.png',
      shadowUrl: './assets/vendor/leaflet/images/marker-shadow.png',
    });
    iconsConfigured = true;
  }
  if (!drawLocalConfigured && L?.drawLocal) {
    if (L.drawLocal.draw?.toolbar) {
      L.drawLocal.draw.toolbar.actions = { title: 'Annuler le dessin', text: 'Annuler' };
      L.drawLocal.draw.toolbar.finish = { title: 'Terminer le dessin', text: 'Terminer' };
      L.drawLocal.draw.toolbar.undo = { title: 'Supprimer le dernier point', text: 'Effacer le dernier point' };
      if (L.drawLocal.draw.toolbar.buttons) {
        L.drawLocal.draw.toolbar.buttons['polyline'] = 'Tracer une ligne';
        L.drawLocal.draw.toolbar.buttons['polygon'] = 'Dessiner un polygone';
        L.drawLocal.draw.toolbar.buttons['rectangle'] = 'Dessiner un rectangle';
        L.drawLocal.draw.toolbar.buttons['marker'] = 'Placer un point';
      }
    }
    if (L.drawLocal.draw?.handlers?.polyline?.tooltip) {
      L.drawLocal.draw.handlers.polyline.tooltip['start'] = 'Cliquez pour commencer le tracé.';
      L.drawLocal.draw.handlers.polyline.tooltip['cont'] = 'Cliquez pour poursuivre le tracé.';
      L.drawLocal.draw.handlers.polyline.tooltip['end'] = 'Cliquez sur le dernier point pour terminer.';
    }
    if (L.drawLocal.draw?.handlers?.polygon?.tooltip) {
      L.drawLocal.draw.handlers.polygon.tooltip['start'] = 'Cliquez pour commencer le polygone.';
      L.drawLocal.draw.handlers.polygon.tooltip['cont'] = 'Cliquez pour ajouter un sommet.';
      L.drawLocal.draw.handlers.polygon.tooltip['end'] = 'Cliquez sur le premier point pour fermer le polygone.';
    }
    if (L.drawLocal.draw?.handlers?.rectangle?.tooltip) {
      L.drawLocal.draw.handlers.rectangle.tooltip['start'] = 'Cliquez et glissez pour tracer un rectangle.';
    }
    if (L.drawLocal.draw?.handlers?.marker?.tooltip) {
      L.drawLocal.draw.handlers.marker.tooltip['start'] = 'Cliquez sur la carte pour placer un point.';
    }
    if (L.drawLocal.edit?.toolbar) {
      L.drawLocal.edit.toolbar.actions = {
        save: { title: 'Enregistrer les modifications', text: 'Valider' },
        cancel: { title: 'Annuler les modifications', text: 'Annuler' },
        clearAll: { title: 'Effacer toutes les géométries', text: 'Tout effacer' },
      };
      if (L.drawLocal.edit.toolbar.buttons) {
        L.drawLocal.edit.toolbar.buttons['edit'] = 'Modifier les sommets';
        L.drawLocal.edit.toolbar.buttons['editDisabled'] = 'Aucune géométrie à modifier';
        L.drawLocal.edit.toolbar.buttons['remove'] = 'Supprimer la géométrie';
        L.drawLocal.edit.toolbar.buttons['removeDisabled'] = 'Aucune géométrie à supprimer';
      }
    }
    if (L.drawLocal.edit?.handlers?.edit?.tooltip) {
      L.drawLocal.edit.handlers.edit.tooltip['text'] = 'Déplacez les poignées pour ajuster la géométrie.';
      L.drawLocal.edit.handlers.edit.tooltip['subtext'] = 'Cliquez sur Annuler pour revenir en arrière.';
    }
    if (L.drawLocal.edit?.handlers?.remove?.tooltip) {
      L.drawLocal.edit.handlers.remove.tooltip['text'] = 'Cliquez sur une forme pour la supprimer.';
    }
    drawLocalConfigured = true;
  }
  return L;
}

export function attachBaseLayers(
  map: LeafletNS.Map,
  layersPosition: LeafletNS.ControlPosition = 'bottomleft',
): void {
  const L = getLeaflet();
  const osm = L.tileLayer(
    'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    },
  );
  const planIgn = L.tileLayer(
    'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&FORMAT=image/png&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}',
    { maxZoom: 18, attribution: '&copy; IGN — Géoplateforme (Plan IGN v2)' },
  );
  const orthoIgn = L.tileLayer(
    'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&FORMAT=image/jpeg&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}',
    { maxZoom: 19, attribution: '&copy; IGN — Géoplateforme (Photographies aériennes)' },
  );
  const cartoVoyager = L.tileLayer(
    'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
    { maxZoom: 19, subdomains: 'abcd', attribution: '&copy; OpenStreetMap &copy; CARTO' },
  );
  osm.addTo(map);
  L.control
    .layers(
      {
        OpenStreetMap: osm,
        'Plan IGN v2': planIgn,
        'Photo aérienne IGN': orthoIgn,
        'CARTO Voyager': cartoVoyager,
      },
      {},
      { position: layersPosition },
    )
    .addTo(map);
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#39;';
      default:
        return c;
    }
  });
}
