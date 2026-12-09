import type * as LeafletNS from 'leaflet';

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
        };
      };
    };
  }
}

let iconsConfigured = false;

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
  return L;
}

export function attachBaseLayers(map: LeafletNS.Map): void {
  const L = getLeaflet();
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
  planIgn.addTo(map);
  L.control
    .layers(
      {
        'Plan IGN v2': planIgn,
        'Photo aérienne IGN': orthoIgn,
        'CARTO Voyager': cartoVoyager,
      },
      {},
      { position: 'topright' },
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
