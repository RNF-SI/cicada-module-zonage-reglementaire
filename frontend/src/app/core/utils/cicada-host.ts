let certifiedHostOrigin = '';

function normalizeOrigin(raw: string | null | undefined): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return url.origin;
    }
  } catch {
    // URL invalide ignorée
  }
  return '';
}

/**
 * Enregistre en mémoire (jamais dans `sessionStorage`) l'origine parente CICADA
 * certifiée côté serveur via `/api/context` (`host_origin` issu de `X-Cicada-Host-Origin`).
 */
export function setCicadaHostOrigin(raw: string | null | undefined): void {
  const normalized = normalizeOrigin(raw);
  if (normalized) {
    certifiedHostOrigin = normalized;
  }
}

/**
 * Résout l'origine parente CICADA certifiée côté serveur pour les échanges `postMessage`
 * inter-origines : utilise l'origine certifiée en mémoire ou la balise
 * `<meta name="cicada-host-origin">` injectée par le backend depuis l'en-tête proxy
 * `X-Cicada-Host-Origin` (jamais un paramètre d'URL ni `sessionStorage`).
 */
export function getCicadaHostOrigin(): string {
  if (certifiedHostOrigin) return certifiedHostOrigin;

  const metaEl = document.querySelector('meta[name="cicada-host-origin"]');
  const fromMeta = normalizeOrigin(metaEl?.getAttribute('content'));
  if (fromMeta) {
    certifiedHostOrigin = fromMeta;
    return fromMeta;
  }

  const fromReferrer = normalizeOrigin(document.referrer);
  if (fromReferrer) return fromReferrer;

  return window.location.origin;
}

/**
 * Vérifie strictement qu'un `MessageEvent` reçu provient bien de la fenêtre parente
 * CICADA sur son origine certifiée.
 */
export function isTrustedCicadaHostMessage(event: MessageEvent): boolean {
  if (window.parent && window.parent !== window && event.source !== window.parent) {
    return false;
  }
  return event.origin === getCicadaHostOrigin();
}
