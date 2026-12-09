/* global L */

export function attachBaseLayers(map) {
  const planIgn = L.tileLayer(
    'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&FORMAT=image/png&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}',
    { maxZoom: 18, attribution: '&copy; IGN — Géoplateforme (Plan IGN v2)' }
  );
  const orthoIgn = L.tileLayer(
    'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&FORMAT=image/jpeg&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}',
    { maxZoom: 19, attribution: '&copy; IGN — Géoplateforme (Photographies aériennes)' }
  );
  const cartoVoyager = L.tileLayer(
    'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
    { maxZoom: 19, subdomains: 'abcd', attribution: '&copy; OpenStreetMap &copy; CARTO' }
  );
  planIgn.addTo(map);
  L.control.layers(
    {
      'Plan IGN v2': planIgn,
      'Photo aérienne IGN': orthoIgn,
      'CARTO Voyager': cartoVoyager,
    },
    {},
    { position: 'topright' }
  ).addTo(map);
}
