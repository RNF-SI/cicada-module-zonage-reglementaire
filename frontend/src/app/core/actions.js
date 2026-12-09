// Bus léger d'actions transverses (évite les imports circulaires entre features et main.js)
export const actions = {
  refreshAllData: async () => {},
  switchTab: () => {},
  openZonesForTexte: () => {},
  openDispositionsForTexte: () => {},
  openDispositionsForZone: () => {},
};

export function registerActions(handlers) {
  Object.assign(actions, handlers);
}
