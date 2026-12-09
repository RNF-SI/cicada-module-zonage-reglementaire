export const ZONE_COLORS = ['#025359', '#B74D5D', '#04854B', '#C97B2B', '#4E6B8A', '#8A4F7D'];

export const state = {
  context: null,
  access: null,
  pendingTexteRequests: [],
  otherTextes: [],
  lockedZonesCount: 0,
  referentiel: null,
  zpfByCode: {},
  regimeVariants: {},
  textes: [],
  zones: [],
  dispositions: [],
  // Données noyau CICADA (strictement lecture seule)
  cicadaBridgeAvailable: false,
  cicadaSites: [],
  cicadaSitesById: {},
  cicadaPlans: [],
  activeTab: 'textes',
  selectedZoneId: null,
  selectedParentIds: new Set(),
  // État du formulaire disposition
  dispEditId: null,
  dispMultiParentIds: [],
  dispSelectedCodes: [],
  dispSelectedAttrs: [],
  // Cartes Leaflet
  zonesMap: null,
  zonesLayerGroup: null,
  cicadaSitesLayerGroup: null,
  zoneLayersById: {},
  editMap: null,
  editDrawnItems: null,
};
