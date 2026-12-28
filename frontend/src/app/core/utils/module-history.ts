import type { ModuleViewMode, TexteDetailSection } from '../models/zonages.models';

export type SubFormRoute =
  | { kind: 'texte-create' }
  | { kind: 'texte-edit'; texteId: number }
  | { kind: 'zone-create'; prefillSiteId: number | null }
  | { kind: 'zone-edit'; zoneId: number }
  | {
      kind: 'disp-create';
      parentId: number | null;
      multiParentIds: number[] | null;
      defaultZoneIds: number[] | null;
    }
  | { kind: 'disp-edit'; dispositionId: number }
  | null;

export interface ModuleRouteState {
  viewMode: ModuleViewMode;
  selectedTexteId: number | null;
  texteDetailSection: TexteDetailSection;
  filterZoneId: string;
  subForm: SubFormRoute;
}

export interface BrowserHistoryPayload {
  __cicadaZonages: true;
  entryId: number;
  depth: number;
  isForm: boolean;
  route: ModuleRouteState;
}

const SECTION_TO_SLUG: Record<TexteDetailSection, string> = {
  overview: '',
  zones: 'zones',
  dispositions: 'dispositions',
  arborescence: 'arborescence',
  'edit-texte': 'modifier',
  exports: 'exports',
  settings: 'parametres',
};

export function createHomeRoute(): ModuleRouteState {
  return {
    viewMode: 'home',
    selectedTexteId: null,
    texteDetailSection: 'overview',
    filterZoneId: '',
    subForm: null,
  };
}

export function isTransientFormRoute(route: ModuleRouteState): boolean {
  if (route.subForm !== null) {
    return true;
  }
  return route.viewMode === 'texte-detail' && route.texteDetailSection === 'edit-texte';
}

export function isBrowserHistoryPayload(value: unknown): value is BrowserHistoryPayload {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<BrowserHistoryPayload>;
  return (
    candidate.__cicadaZonages === true &&
    typeof candidate.entryId === 'number' &&
    typeof candidate.depth === 'number' &&
    typeof candidate.isForm === 'boolean' &&
    Boolean(candidate.route && typeof candidate.route === 'object')
  );
}

export function buildUrlWithHash(hash: string): string {
  const normalizedHash = hash.startsWith('#') ? hash : `#${hash}`;
  return `${window.location.pathname}${window.location.search}${normalizedHash}`;
}

export function serializeRouteToHash(route: ModuleRouteState): string {
  if (route.viewMode === 'home') {
    return '#/';
  }

  if (route.viewMode === 'explorer') {
    return '#/explorer';
  }

  if (route.viewMode === 'saisie') {
    if (route.subForm?.kind === 'texte-create') {
      return '#/textes/nouveau';
    }
    if (route.subForm?.kind === 'texte-edit') {
      return `#/textes/${route.subForm.texteId}/edition`;
    }
    return '#/textes';
  }

  const tid = route.selectedTexteId;
  if (!tid || tid <= 0) {
    return '#/textes';
  }

  const section = route.texteDetailSection;
  if (section === 'zones') {
    if (route.subForm?.kind === 'zone-create') {
      const qs = route.subForm.prefillSiteId ? `?site=${route.subForm.prefillSiteId}` : '';
      return `#/textes/${tid}/zones/nouvelle${qs}`;
    }
    if (route.subForm?.kind === 'zone-edit') {
      return `#/textes/${tid}/zones/${route.subForm.zoneId}/modifier`;
    }
    return `#/textes/${tid}/zones`;
  }

  if (section === 'dispositions') {
    const params = new URLSearchParams();

    if (route.subForm?.kind === 'disp-create') {
      if (route.subForm.multiParentIds?.length) {
        params.set('parents', route.subForm.multiParentIds.join(','));
        if (route.subForm.defaultZoneIds?.length) {
          params.set('zones', route.subForm.defaultZoneIds.join(','));
        }
        const qs = params.toString();
        return `#/textes/${tid}/dispositions/exception-commune${qs ? `?${qs}` : ''}`;
      }
      if (route.subForm.parentId) {
        if (route.subForm.defaultZoneIds?.length) {
          params.set('zones', route.subForm.defaultZoneIds.join(','));
        }
        const qs = params.toString();
        return `#/textes/${tid}/dispositions/${route.subForm.parentId}/exception${qs ? `?${qs}` : ''}`;
      }
      if (route.subForm.defaultZoneIds?.length) {
        params.set('zones', route.subForm.defaultZoneIds.join(','));
      }
      const qs = params.toString();
      return `#/textes/${tid}/dispositions/nouvelle${qs ? `?${qs}` : ''}`;
    }

    if (route.subForm?.kind === 'disp-edit') {
      return `#/textes/${tid}/dispositions/${route.subForm.dispositionId}/modifier`;
    }

    return `#/textes/${tid}/dispositions`;
  }

  const slug = SECTION_TO_SLUG[section];
  return slug ? `#/textes/${tid}/${slug}` : `#/textes/${tid}`;
}

function parsePositiveInt(raw: string | undefined | null): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function parsePositiveIntList(raw: string | null): number[] | null {
  if (!raw) return null;
  const items = raw
    .split(',')
    .map((part) => parsePositiveInt(part.trim()))
    .filter((id): id is number => id !== null);
  return items.length > 0 ? items : null;
}

/**
 * Analyse un hash d'URL du module (`#/...`).
 * Retourne `null` si le hash ne correspond pas au préfixe `#/` (ex: ancre Leaflet `#` ou `#close`).
 */
export function parseRouteFromHash(rawHash: string, allowEmptyAsHome = false): ModuleRouteState | null {
  const trimmed = (rawHash || '').trim();
  if (!trimmed) {
    return allowEmptyAsHome ? createHomeRoute() : null;
  }
  if (!trimmed.startsWith('#/')) {
    return null;
  }

  const withoutHash = trimmed.slice(2); // retire '#/'
  const qIndex = withoutHash.indexOf('?');
  const pathPart = qIndex >= 0 ? withoutHash.slice(0, qIndex) : withoutHash;
  const queryPart = qIndex >= 0 ? withoutHash.slice(qIndex + 1) : '';
  const params = new URLSearchParams(queryPart);
  const segments = pathPart
    .split('/')
    .map((s) => decodeURIComponent(s.trim()))
    .filter(Boolean);

  if (segments.length === 0) {
    return createHomeRoute();
  }

  if (segments[0] === 'explorer') {
    return {
      viewMode: 'explorer',
      selectedTexteId: null,
      texteDetailSection: 'overview',
      filterZoneId: '',
      subForm: null,
    };
  }

  if (segments[0] === 'textes') {
    if (segments.length === 1) {
      return {
        viewMode: 'saisie',
        selectedTexteId: null,
        texteDetailSection: 'overview',
        filterZoneId: '',
        subForm: null,
      };
    }

    if (segments[1] === 'nouveau') {
      return {
        viewMode: 'saisie',
        selectedTexteId: null,
        texteDetailSection: 'overview',
        filterZoneId: '',
        subForm: { kind: 'texte-create' },
      };
    }

    const tid = parsePositiveInt(segments[1]);
    if (!tid) {
      return {
        viewMode: 'saisie',
        selectedTexteId: null,
        texteDetailSection: 'overview',
        filterZoneId: '',
        subForm: null,
      };
    }

    if (segments.length === 2) {
      return {
        viewMode: 'texte-detail',
        selectedTexteId: tid,
        texteDetailSection: 'overview',
        filterZoneId: '',
        subForm: null,
      };
    }

    const sub = segments[2];
    if (sub === 'edition') {
      return {
        viewMode: 'saisie',
        selectedTexteId: null,
        texteDetailSection: 'overview',
        filterZoneId: '',
        subForm: { kind: 'texte-edit', texteId: tid },
      };
    }

    if (sub === 'modifier') {
      return {
        viewMode: 'texte-detail',
        selectedTexteId: tid,
        texteDetailSection: 'edit-texte',
        filterZoneId: '',
        subForm: null,
      };
    }

    if (sub === 'arborescence') {
      return {
        viewMode: 'texte-detail',
        selectedTexteId: tid,
        texteDetailSection: 'arborescence',
        filterZoneId: '',
        subForm: null,
      };
    }

    if (sub === 'exports') {
      return {
        viewMode: 'texte-detail',
        selectedTexteId: tid,
        texteDetailSection: 'exports',
        filterZoneId: '',
        subForm: null,
      };
    }

    if (sub === 'parametres') {
      return {
        viewMode: 'texte-detail',
        selectedTexteId: tid,
        texteDetailSection: 'settings',
        filterZoneId: '',
        subForm: null,
      };
    }

    if (sub === 'zones') {
      let subForm: SubFormRoute = null;
      if (segments[3] === 'nouvelle') {
        subForm = {
          kind: 'zone-create',
          prefillSiteId: parsePositiveInt(params.get('site')),
        };
      } else if (segments[4] === 'modifier') {
        const zid = parsePositiveInt(segments[3]);
        if (zid) {
          subForm = { kind: 'zone-edit', zoneId: zid };
        }
      }
      return {
        viewMode: 'texte-detail',
        selectedTexteId: tid,
        texteDetailSection: 'zones',
        filterZoneId: '',
        subForm,
      };
    }

    if (sub === 'dispositions') {
      const filterZoneParam = parsePositiveInt(params.get('zone'));
      const filterZoneId = filterZoneParam ? String(filterZoneParam) : '';
      const defaultZoneIds = parsePositiveIntList(params.get('zones'));
      let subForm: SubFormRoute = null;

      if (segments[3] === 'nouvelle') {
        subForm = {
          kind: 'disp-create',
          parentId: null,
          multiParentIds: null,
          defaultZoneIds,
        };
      } else if (segments[3] === 'exception-commune') {
        subForm = {
          kind: 'disp-create',
          parentId: null,
          multiParentIds: parsePositiveIntList(params.get('parents')),
          defaultZoneIds,
        };
      } else if (segments[4] === 'modifier') {
        const did = parsePositiveInt(segments[3]);
        if (did) {
          subForm = { kind: 'disp-edit', dispositionId: did };
        }
      } else if (segments[4] === 'exception') {
        const parentId = parsePositiveInt(segments[3]);
        if (parentId) {
          subForm = {
            kind: 'disp-create',
            parentId,
            multiParentIds: null,
            defaultZoneIds,
          };
        }
      }

      return {
        viewMode: 'texte-detail',
        selectedTexteId: tid,
        texteDetailSection: 'dispositions',
        filterZoneId,
        subForm,
      };
    }

    return {
      viewMode: 'texte-detail',
      selectedTexteId: tid,
      texteDetailSection: 'overview',
      filterZoneId: '',
      subForm: null,
    };
  }

  return createHomeRoute();
}

/**
 * Analyse l'URL complète et le hash courant de la fenêtre.
 * - Sans caractère `#` dans l'URL (URL initiale du module dans l'iframe CICADA) -> accueil du module.
 * - Avec `#/...` -> route interne correspondante.
 * - Avec `#` seul ou `#close` (ancres internes Leaflet) -> `null` (à ignorer).
 */
export function parseRouteFromLocation(href: string, rawHash: string): ModuleRouteState | null {
  if (!href.includes('#')) {
    return createHomeRoute();
  }
  return parseRouteFromHash(rawHash, false);
}

export function areRoutesEqual(a: ModuleRouteState, b: ModuleRouteState): boolean {
  return serializeRouteToHash(a) === serializeRouteToHash(b);
}
