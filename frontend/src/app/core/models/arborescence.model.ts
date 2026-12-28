import {
  ActiviteZpf,
  Disposition,
  DispositionAttribut,
  DispositionPorteeSelection,
  ExceptionParentTargetInfo,
  QualificatifRef,
  TagVariant,
  Texte,
  Zone,
} from './zonages.models';

export type ArboViewMode = 'zones' | 'articles' | 'usages';

export type ArboEntityType =
  | 'zone'
  | 'zone_unassigned'
  | 'article'
  | 'usage'
  | 'disposition'
  | 'exception';

export interface ArboTooltipDetail {
  label: string;
  value: string;
}

export interface ArboNode {
  key: string;
  name: string;
  entityType: ArboEntityType;
  /** Libellé de type affiché en en-tête de case (ex. « ZONE GÉOGRAPHIQUE », « DISPOSITION »). */
  typeLabel: string;
  /** Métadonnée secondaire concise sous le titre (ex. surface en ha, nombre de règles). */
  subtitle?: string;
  /** Régime réglementaire pour les cases `disposition` et `exception`. */
  regime?: string;
  regimeVariant?: TagVariant;
  /** Identifiant cible au double-clic (`id_zone` pour `zone`, `id_disposition` sinon). */
  targetId?: number;
  /** Section cible explicite au double-clic (`zones` ou `dispositions`). */
  targetSection?: 'zones' | 'dispositions';
  /** Colonnes laissées vides devant la case pour aligner les feuilles (ex. disposition sans exception). */
  offset?: number;
  /** Nombre de colonnes occupées par la case (défaut : 1). */
  span?: number;
  /** Contenu riche affiché dans le tooltip au survol. */
  tooltipType: string;
  tooltipTitle: string;
  tooltipDetails: ArboTooltipDetail[];
  tooltipVerbatim?: string;
  children?: ArboNode[];
}

/**
 * Palette officielle du tableau d'arborescence CICADA (alignée sur Plans de gestion #591).
 * Chaque combinaison fond / texte respecte le contraste WCAG AA.
 */
export const ARBO_COLORS: Record<ArboEntityType, string> = {
  zone: '#025359',
  zone_unassigned: '#746F6E',
  article: '#C0E3CF',
  usage: '#B74D5D',
  disposition: '#F5B399',
  exception: '#FEC180',
};

export const ARBO_TEXT_COLORS: Record<ArboEntityType, string> = {
  zone: '#ffffff',
  zone_unassigned: '#ffffff',
  article: '#025359',
  usage: '#ffffff',
  disposition: '#025359',
  exception: '#025359',
};

export interface ArboBuildHelpers {
  zpfByCode: Record<string, ActiviteZpf>;
  qualificatifsByCode: Record<string, QualificatifRef>;
  dispositionPortees: (d: Disposition) => DispositionPorteeSelection[];
  dispositionPorteeSummary: (d: Disposition) => string;
  unlistedAttributs: (d: Disposition) => DispositionAttribut[];
  exceptionParentTargetInfo?: (
    exc: Disposition,
    parent: Disposition,
  ) => ExceptionParentTargetInfo | null;
  regimeVariant: (regime: string) => TagVariant;
  formatArticle: (article: string | null | undefined) => string;
  formatAlinea: (alinea: string | null | undefined) => string;
  formatArticleAlinea: (d: Pick<Disposition, 'article' | 'alinea'>) => string;
}

const SANS_ARTICLE_LABEL = 'Sans article précisé';

function compareArticlesNaturally(a: string, b: string): number {
  if (a === b) return 0;
  if (a === SANS_ARTICLE_LABEL) return 1;
  if (b === SANS_ARTICLE_LABEL) return -1;
  return a.localeCompare(b, 'fr', { numeric: true, sensitivity: 'base' });
}

function formatSurface(surface: number | null | undefined): string {
  if (surface === null || surface === undefined) return '';
  return `${surface.toLocaleString('fr-FR')} ha`;
}

function formatQualifiersAndConditions(d: Disposition, helpers: ArboBuildHelpers): string {
  const parts: string[] = [];
  const attrs = helpers.unlistedAttributs(d);
  if (attrs.length > 0) {
    parts.push(
      attrs
        .map((a) => (a.attribut ? `${a.attribut} : ${a.valeur}` : a.valeur))
        .join(', '),
    );
  }
  if (d.condition_temporelle?.trim()) {
    parts.push(d.condition_temporelle.trim());
  }
  if (d.condition_quantitative?.trim()) {
    parts.push(d.condition_quantitative.trim());
  }
  if (d.condition_autre?.trim()) {
    parts.push(d.condition_autre.trim());
  }
  return parts.join(' · ');
}

function buildDispositionTooltipDetails(
  d: Disposition,
  zoneNames: string[],
  helpers: ArboBuildHelpers,
): ArboTooltipDetail[] {
  const details: ArboTooltipDetail[] = [];
  const ref = helpers.formatArticleAlinea(d);
  if (ref) {
    details.push({ label: 'Référence', value: ref });
  }
  details.push({ label: 'Régime', value: d.regime || 'Non renseigné' });

  const porteeSummary = helpers.dispositionPorteeSummary(d);
  if (porteeSummary) {
    details.push({ label: 'Portée', value: porteeSummary });
  }

  const attrs = helpers.unlistedAttributs(d);
  if (attrs.length > 0) {
    details.push({
      label: 'Qualificatifs',
      value: attrs.map((a) => (a.attribut ? `${a.attribut} : ${a.valeur}` : a.valeur)).join(' · '),
    });
  }
  if (d.condition_temporelle?.trim()) {
    details.push({ label: 'Condition temporelle de la disposition', value: d.condition_temporelle.trim() });
  }
  if (d.condition_quantitative?.trim()) {
    details.push({ label: 'Condition quantitative de la disposition', value: d.condition_quantitative.trim() });
  }
  if (d.condition_autre?.trim()) {
    details.push({ label: 'Condition particulière', value: d.condition_autre.trim() });
  }
  if (zoneNames.length > 0) {
    details.push({ label: 'Zones d’application', value: zoneNames.join(', ') });
  }
  return details;
}

function buildDispositionCellNode(
  d: Disposition,
  keyPrefix: string,
  includeArticleInHeader: boolean,
  allZonesById: Map<number, Zone>,
  helpers: ArboBuildHelpers,
  children?: ArboNode[],
): ArboNode {
  const porteeSummary = helpers.dispositionPorteeSummary(d);
  const extra = formatQualifiersAndConditions(d, helpers);
  const name = extra ? `${porteeSummary} — ${extra}` : porteeSummary;

  let typeLabel = 'Disposition';
  if (includeArticleInHeader) {
    const artRef = helpers.formatArticleAlinea(d);
    if (artRef) typeLabel = `Disposition · ${artRef}`;
  } else if (d.alinea?.trim()) {
    typeLabel = `Disposition · ${helpers.formatAlinea(d.alinea)}`;
  }

  const zoneNames = (d.zone_ids || [])
    .map((zid) => allZonesById.get(zid)?.nom_zone)
    .filter((n): n is string => Boolean(n));

  return {
    key: `${keyPrefix}:disp:${d.id_disposition}`,
    name,
    entityType: 'disposition',
    typeLabel,
    regime: d.regime,
    regimeVariant: helpers.regimeVariant(d.regime),
    targetId: d.id_disposition,
    targetSection: 'dispositions',
    tooltipType: helpers.formatArticleAlinea(d)
      ? `Disposition · ${helpers.formatArticleAlinea(d)}`
      : 'Disposition réglementaire',
    tooltipTitle: porteeSummary,
    tooltipDetails: buildDispositionTooltipDetails(d, zoneNames, helpers),
    tooltipVerbatim: d.verbatim?.trim() || undefined,
    children: children && children.length > 0 ? children : undefined,
  };
}

function buildExceptionCellNode(
  exc: Disposition,
  parent: Disposition,
  keyPrefix: string,
  allZonesById: Map<number, Zone>,
  helpers: ArboBuildHelpers,
  children?: ArboNode[],
): ArboNode {
  const excPortee = helpers.dispositionPorteeSummary(exc);
  const parentPortee = helpers.dispositionPorteeSummary(parent);
  const extra = formatQualifiersAndConditions(exc, helpers);

  let name: string;
  if (excPortee === parentPortee && extra) {
    name = extra;
  } else if (extra) {
    name = `${excPortee} — ${extra}`;
  } else {
    name = excPortee || exc.verbatim?.trim() || 'Exception';
  }

  const excRef = helpers.formatArticleAlinea(exc);
  const parentRef = helpers.formatArticleAlinea(parent);
  let typeLabel = 'Exception';
  if (excRef && excRef !== parentRef) {
    typeLabel = `Exception · ${excRef}`;
  }

  const effectiveZoneIds =
    exc.zone_ids && exc.zone_ids.length > 0 ? exc.zone_ids : parent.zone_ids || [];
  const zoneNames = effectiveZoneIds
    .map((zid) => allZonesById.get(zid)?.nom_zone)
    .filter((n): n is string => Boolean(n));

  const targetInfo = helpers.exceptionParentTargetInfo?.(exc, parent) ?? null;
  const tooltipDetails = buildDispositionTooltipDetails(exc, zoneNames, helpers);
  if (targetInfo) {
    tooltipDetails.unshift({
      label: 'Portée(s) mère(s) rattachée(s)',
      value: targetInfo.fullLabel,
    });
  }

  return {
    key: `${keyPrefix}:exc:${exc.id_disposition}`,
    name,
    entityType: 'exception',
    typeLabel,
    subtitle: targetInfo ? targetInfo.badgeLabel : undefined,
    regime: exc.regime,
    regimeVariant: helpers.regimeVariant(exc.regime),
    targetId: exc.id_disposition,
    targetSection: 'dispositions',
    tooltipType: excRef ? `Exception · ${excRef}` : 'Exception réglementaire',
    tooltipTitle: excPortee === parentPortee && extra ? `${excPortee} (${extra})` : name,
    tooltipDetails,
    tooltipVerbatim: exc.verbatim?.trim() || undefined,
    children: children && children.length > 0 ? children : undefined,
  };
}

function buildZoneLeafNode(
  zone: Zone,
  keyPrefix: string,
  offset = 0,
): ArboNode {
  const surf = formatSurface(zone.surface_ha);
  const details: ArboTooltipDetail[] = [];
  if (surf) {
    details.push({ label: 'Surface', value: surf });
  }
  if (zone.description?.trim()) {
    details.push({ label: 'Description', value: zone.description.trim() });
  }
  details.push({
    label: 'Dispositions rattachées',
    value: `${zone.nb_dispositions} disposition${zone.nb_dispositions > 1 ? 's' : ''}`,
  });

  return {
    key: `${keyPrefix}:zone:${zone.id_zone}`,
    name: zone.nom_zone,
    entityType: 'zone',
    typeLabel: 'Zone géographique',
    subtitle: surf || undefined,
    targetId: zone.id_zone,
    targetSection: 'zones',
    offset: offset > 0 ? offset : undefined,
    tooltipType: 'Zone géographique',
    tooltipTitle: zone.nom_zone,
    tooltipDetails: details,
  };
}

function buildUnassignedZoneNode(
  texte: Texte,
  keyPrefix: string,
  offset = 0,
  children?: ArboNode[],
): ArboNode {
  const isFullSite = Boolean(texte.couvre_site_entier);
  const name = isFullSite
    ? 'Périmètre complet du site'
    : 'Sans zone géographique rattachée';
  return {
    key: `${keyPrefix}:zone:unassigned`,
    name,
    entityType: 'zone_unassigned',
    typeLabel: 'Périmètre',
    offset: offset > 0 ? offset : undefined,
    tooltipType: 'Périmètre réglementaire',
    tooltipTitle: name,
    tooltipDetails: [
      {
        label: 'Portée spatiale',
        value: isFullSite
          ? 'Le texte couvre le périmètre entier du site sans découpage en sous-zones.'
          : 'Ces dispositions ne sont pas encore associées à une zone géographique précise.',
      },
    ],
    children: children && children.length > 0 ? children : undefined,
  };
}

function splitRootsAndChildren(dispositions: Disposition[]): {
  roots: Disposition[];
  childrenByParent: Map<number, Disposition[]>;
} {
  const byId = new Map<number, Disposition>();
  for (const d of dispositions) {
    byId.set(d.id_disposition, d);
  }
  const childrenByParent = new Map<number, Disposition[]>();
  const roots: Disposition[] = [];
  for (const d of dispositions) {
    if (d.id_disposition_parente && byId.has(d.id_disposition_parente)) {
      const list = childrenByParent.get(d.id_disposition_parente) || [];
      list.push(d);
      childrenByParent.set(d.id_disposition_parente, list);
    } else {
      roots.push(d);
    }
  }
  return { roots, childrenByParent };
}

/**
 * Construit le sous-arbre `Disposition -> [Exception | décalage] -> Zone` utilisé
 * par les vues « Articles → Zones » et « Thèmes & activités → Zones ».
 */
function buildDispositionToZonesNode(
  d: Disposition,
  kids: Disposition[],
  keyPrefix: string,
  includeArticleInHeader: boolean,
  texte: Texte,
  zonesById: Map<number, Zone>,
  helpers: ArboBuildHelpers,
): ArboNode {
  const parentZones = (d.zone_ids || [])
    .map((zid) => zonesById.get(zid))
    .filter((z): z is Zone => Boolean(z));

  if (kids.length === 0) {
    const zoneLeaves =
      parentZones.length > 0
        ? parentZones.map((z) => buildZoneLeafNode(z, `${keyPrefix}:d${d.id_disposition}`, 1))
        : [buildUnassignedZoneNode(texte, `${keyPrefix}:d${d.id_disposition}`, 1)];
    return buildDispositionCellNode(
      d,
      keyPrefix,
      includeArticleInHeader,
      zonesById,
      helpers,
      zoneLeaves,
    );
  }

  const coveredByExceptions = new Set<number>();
  const exceptionNodes: ArboNode[] = kids.map((exc) => {
    const excZoneIds = exc.zone_ids && exc.zone_ids.length > 0 ? exc.zone_ids : d.zone_ids || [];
    const excZones = excZoneIds
      .map((zid) => zonesById.get(zid))
      .filter((z): z is Zone => Boolean(z));
    for (const z of excZones) {
      coveredByExceptions.add(z.id_zone);
    }
    const excZoneLeaves =
      excZones.length > 0
        ? excZones.map((z) => buildZoneLeafNode(z, `${keyPrefix}:e${exc.id_disposition}`, 0))
        : [buildUnassignedZoneNode(texte, `${keyPrefix}:e${exc.id_disposition}`, 0)];
    return buildExceptionCellNode(
      exc,
      d,
      `${keyPrefix}:d${d.id_disposition}`,
      zonesById,
      helpers,
      excZoneLeaves,
    );
  });

  // Zones où la disposition mère s'applique sans aucune exception :
  // affichées avec un décalage d'une colonne (`offset = 1`) pour rester alignées en colonne 4.
  const uncoveredZones = parentZones.filter((z) => !coveredByExceptions.has(z.id_zone));
  const directZoneLeaves = uncoveredZones.map((z) =>
    buildZoneLeafNode(z, `${keyPrefix}:d${d.id_disposition}:direct`, 1),
  );

  return buildDispositionCellNode(
    d,
    keyPrefix,
    includeArticleInHeader,
    zonesById,
    helpers,
    [...directZoneLeaves, ...exceptionNodes],
  );
}

/**
 * Vue 1 : `Zones → Articles → Dispositions → Exceptions`
 */
export function buildZonesArborescence(
  texte: Texte,
  zones: Zone[],
  dispositions: Disposition[],
  helpers: ArboBuildHelpers,
): ArboNode[] {
  const zonesById = new Map<number, Zone>(zones.map((z) => [z.id_zone, z]));
  const { roots, childrenByParent } = splitRootsAndChildren(dispositions);

  const buildArticleNodesForScope = (
    scopedRoots: Disposition[],
    zoneId: number | null,
    scopePrefix: string,
  ): ArboNode[] => {
    const byArticle = new Map<string, Disposition[]>();
    for (const d of scopedRoots) {
      const artLabel = helpers.formatArticle(d.article) || SANS_ARTICLE_LABEL;
      const list = byArticle.get(artLabel) || [];
      list.push(d);
      byArticle.set(artLabel, list);
    }

    const sortedArticles = [...byArticle.keys()].sort(compareArticlesNaturally);
    return sortedArticles.map((artLabel) => {
      const artDisps = byArticle.get(artLabel) || [];
      const dispNodes = artDisps.map((d) => {
        const allKids = childrenByParent.get(d.id_disposition) || [];
        const applicableKids =
          zoneId === null
            ? allKids
            : allKids.filter(
                (exc) => !exc.zone_ids || exc.zone_ids.length === 0 || exc.zone_ids.includes(zoneId),
              );
        const excNodes = applicableKids.map((exc) =>
          buildExceptionCellNode(
            exc,
            d,
            `${scopePrefix}:art:${artLabel}:d${d.id_disposition}`,
            zonesById,
            helpers,
          ),
        );
        return buildDispositionCellNode(
          d,
          `${scopePrefix}:art:${artLabel}`,
          false,
          zonesById,
          helpers,
          excNodes,
        );
      });

      return {
        key: `${scopePrefix}:art:${artLabel}`,
        name: artLabel,
        entityType: 'article' as const,
        typeLabel: 'Article',
        subtitle: `${artDisps.length} règle${artDisps.length > 1 ? 's' : ''}`,
        targetId: artDisps[0]?.id_disposition,
        targetSection: 'dispositions' as const,
        tooltipType: 'Article du texte',
        tooltipTitle: artLabel,
        tooltipDetails: [
          {
            label: 'Contenu dans cette zone',
            value: `${artDisps.length} disposition${artDisps.length > 1 ? 's' : ''} principale${artDisps.length > 1 ? 's' : ''}`,
          },
        ],
        children: dispNodes,
      };
    });
  };

  const result: ArboNode[] = zones.map((z) => {
    const zRoots = roots.filter((d) => (d.zone_ids || []).includes(z.id_zone));
    const articleNodes = buildArticleNodesForScope(zRoots, z.id_zone, `v-zones:z${z.id_zone}`);
    const surf = formatSurface(z.surface_ha);
    const rulesCountLabel =
      zRoots.length > 0
        ? `${zRoots.length} règle${zRoots.length > 1 ? 's' : ''}`
        : 'Aucune disposition';
    const subtitle = surf ? `${surf} · ${rulesCountLabel}` : rulesCountLabel;

    const details: ArboTooltipDetail[] = [];
    if (surf) details.push({ label: 'Surface', value: surf });
    if (z.description?.trim()) details.push({ label: 'Description', value: z.description.trim() });
    details.push({ label: 'Règles principales', value: rulesCountLabel });

    return {
      key: `v-zones:z${z.id_zone}`,
      name: z.nom_zone,
      entityType: 'zone',
      typeLabel: 'Zone géographique',
      subtitle,
      targetId: z.id_zone,
      targetSection: 'zones',
      tooltipType: 'Zone géographique',
      tooltipTitle: z.nom_zone,
      tooltipDetails: details,
      children: articleNodes.length > 0 ? articleNodes : undefined,
    };
  });

  const unassignedRoots = roots.filter(
    (d) => !d.zone_ids || d.zone_ids.length === 0 || !d.zone_ids.some((zid) => zonesById.has(zid)),
  );
  if (unassignedRoots.length > 0) {
    const articleNodes = buildArticleNodesForScope(unassignedRoots, null, 'v-zones:unassigned');
    result.push(buildUnassignedZoneNode(texte, 'v-zones', 0, articleNodes));
  }

  return result;
}

/**
 * Vue 2 : `Articles → Dispositions → Exceptions → Zones`
 */
export function buildArticlesArborescence(
  texte: Texte,
  zones: Zone[],
  dispositions: Disposition[],
  helpers: ArboBuildHelpers,
): ArboNode[] {
  const zonesById = new Map<number, Zone>(zones.map((z) => [z.id_zone, z]));
  const { roots, childrenByParent } = splitRootsAndChildren(dispositions);
  if (roots.length === 0) return [];

  const byArticle = new Map<string, Disposition[]>();
  for (const d of roots) {
    const artLabel = helpers.formatArticle(d.article) || SANS_ARTICLE_LABEL;
    const list = byArticle.get(artLabel) || [];
    list.push(d);
    byArticle.set(artLabel, list);
  }

  return [...byArticle.keys()].sort(compareArticlesNaturally).map((artLabel) => {
    const artDisps = byArticle.get(artLabel) || [];
    const dispNodes = artDisps.map((d) =>
      buildDispositionToZonesNode(
        d,
        childrenByParent.get(d.id_disposition) || [],
        `v-articles:${artLabel}`,
        false,
        texte,
        zonesById,
        helpers,
      ),
    );
    const totalExceptions = artDisps.reduce(
      (acc, d) => acc + (childrenByParent.get(d.id_disposition)?.length || 0),
      0,
    );

    const subtitleParts = [`${artDisps.length} règle${artDisps.length > 1 ? 's' : ''}`];
    if (totalExceptions > 0) {
      subtitleParts.push(`${totalExceptions} exc.`);
    }

    return {
      key: `v-articles:${artLabel}`,
      name: artLabel,
      entityType: 'article' as const,
      typeLabel: 'Article',
      subtitle: subtitleParts.join(' · '),
      targetId: artDisps[0]?.id_disposition,
      targetSection: 'dispositions' as const,
      tooltipType: 'Article du texte',
      tooltipTitle: artLabel,
      tooltipDetails: [
        {
          label: 'Règles principales',
          value: `${artDisps.length} disposition${artDisps.length > 1 ? 's' : ''}`,
        },
        ...(totalExceptions > 0
          ? [
              {
                label: 'Exceptions rattachées',
                value: `${totalExceptions} exception${totalExceptions > 1 ? 's' : ''}`,
              },
            ]
          : []),
      ],
      children: dispNodes,
    };
  });
}

interface UsageBucket {
  key: string;
  sortKey: string;
  typeLabel: string;
  name: string;
  description?: string;
  dispositions: Disposition[];
  matchedPorteeKeysByDisp: Map<number, Set<string>>;
}

function resolveZpfBranch(code: string, zpfByCode: Record<string, ActiviteZpf>): ActiviteZpf | null {
  let current: ActiviteZpf | undefined = zpfByCode[code];
  if (!current) return null;
  // Remonte jusqu'au niveau 1 (ex. A.5 « Activités cynégétiques ») pour un regroupement lisible,
  // ou reste au niveau 0 si la règle porte directement sur une section entière (ex. « A »).
  while (current && current.niveau > 1 && current.parent && zpfByCode[current.parent]) {
    current = zpfByCode[current.parent];
  }
  return current || null;
}

/**
 * Vue 3 : `Thèmes & activités ZPF → Dispositions → Exceptions → Zones`
 */
export function buildUsagesArborescence(
  texte: Texte,
  zones: Zone[],
  dispositions: Disposition[],
  helpers: ArboBuildHelpers,
): ArboNode[] {
  const zonesById = new Map<number, Zone>(zones.map((z) => [z.id_zone, z]));
  const { roots, childrenByParent } = splitRootsAndChildren(dispositions);
  if (roots.length === 0) return [];

  const buckets = new Map<string, UsageBucket>();

  const addToBucket = (
    bucketKey: string,
    sortKey: string,
    typeLabel: string,
    name: string,
    d: Disposition,
    porteeKey?: string,
    description?: string,
  ): void => {
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        key: bucketKey,
        sortKey,
        typeLabel,
        name,
        description,
        dispositions: [],
        matchedPorteeKeysByDisp: new Map<number, Set<string>>(),
      };
      buckets.set(bucketKey, bucket);
    }
    if (!bucket.dispositions.some((x) => x.id_disposition === d.id_disposition)) {
      bucket.dispositions.push(d);
    }
    if (porteeKey) {
      let keySet = bucket.matchedPorteeKeysByDisp.get(d.id_disposition);
      if (!keySet) {
        keySet = new Set<string>();
        bucket.matchedPorteeKeysByDisp.set(d.id_disposition, keySet);
      }
      keySet.add(porteeKey);
    }
  };

  for (const d of roots) {
    const portees = helpers.dispositionPortees(d);
    if (portees.length === 0) {
      addToBucket('other:general', '9:general', 'Portée', 'Portée générale', d);
      continue;
    }

    for (const p of portees) {
      const pKey = `${p.type_portee}::${p.code_portee}`;
      if (p.type_portee === 'Activité') {
        const branch = resolveZpfBranch(p.code_portee, helpers.zpfByCode);
        if (branch) {
          addToBucket(
            `zpf:${branch.code}`,
            `0:${branch.code}`,
            'Activité ZPF',
            `${branch.code} · ${branch.libelle}`,
            d,
            pKey,
            branch.definition || undefined,
          );
        } else {
          const code = p.code_portee || 'Activité';
          addToBucket(`zpf:${code}`, `0:${code}`, 'Activité ZPF', code, d, pKey);
        }
      } else if (p.type_portee === 'Thème') {
        const theme = p.code_portee || 'Thème transversal';
        addToBucket(`theme:${theme}`, `1:${theme}`, 'Thème réglementaire', theme, d, pKey);
      } else if (p.type_portee === 'Qualificatif') {
        const q = helpers.qualificatifsByCode[p.code_portee];
        const attrName = q?.attribut || 'Qualificatifs';
        addToBucket(`qualif:${attrName}`, `2:${attrName}`, 'Qualificatif', attrName, d, pKey);
      } else {
        addToBucket('other:general', '9:general', 'Portée', 'Portée générale', d);
      }
    }
  }

  return [...buckets.values()]
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey, 'fr', { numeric: true, sensitivity: 'base' }))
    .map((bucket) => {
      const dispNodes = bucket.dispositions.map((d) => {
        const allKids = childrenByParent.get(d.id_disposition) || [];
        const bucketMatchedKeys = bucket.matchedPorteeKeysByDisp.get(d.id_disposition);
        const scopedKids = allKids.filter((exc) => {
          const info = helpers.exceptionParentTargetInfo?.(exc, d);
          if (!info || !bucketMatchedKeys || bucketMatchedKeys.size === 0) {
            return true;
          }
          return info.targets.some((t) => bucketMatchedKeys.has(t.key));
        });
        return buildDispositionToZonesNode(
          d,
          scopedKids,
          `v-usages:${bucket.key}`,
          true,
          texte,
          zonesById,
          helpers,
        );
      });

      const details: ArboTooltipDetail[] = [
        {
          label: 'Règles rattachées',
          value: `${bucket.dispositions.length} disposition${bucket.dispositions.length > 1 ? 's' : ''}`,
        },
      ];
      if (bucket.description) {
        details.push({ label: 'Définition ZPF', value: bucket.description });
      }

      return {
        key: `v-usages:${bucket.key}`,
        name: bucket.name,
        entityType: 'usage' as const,
        typeLabel: bucket.typeLabel,
        subtitle: `${bucket.dispositions.length} règle${bucket.dispositions.length > 1 ? 's' : ''}`,
        targetId: bucket.dispositions[0]?.id_disposition,
        targetSection: 'dispositions' as const,
        tooltipType: bucket.typeLabel,
        tooltipTitle: bucket.name,
        tooltipDetails: details,
        children: dispNodes,
      };
    });
}
