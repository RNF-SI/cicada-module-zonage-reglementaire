import {
  Component,
  ElementRef,
  HostListener,
  NgZone,
  OnDestroy,
  ViewChild,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type * as LeafletNS from 'leaflet';

import { Disposition, Texte, Zone, ZoneTexteRef } from '../../core/models/zonages.models';
import { UiService } from '../../core/services/ui.service';
import { ZONE_COLORS, ZonagesStoreService } from '../../core/services/zonages-store.service';
import { AttributsDisplayComponent } from '../../shared/components/disposition-logic/attributs-display.component';
import { PorteesDisplayComponent } from '../../shared/components/disposition-logic/portees-display.component';
import { TagBadgeComponent } from '../../shared/components/tag-badge/tag-badge.component';
import { zoneInsideOrIntersectsSite } from '../../shared/geo-spatial';
import { attachBaseLayers, escapeHtml, getLeaflet } from '../../shared/map-layers';
import {
  SearchIndex,
  matchesParsedQuery,
  normalizeSearchText,
  parseSearchQuery,
} from '../../shared/search-index';

export type RegimeGroupKey = '' | 'autorise' | 'reglemente' | 'interdit';

export interface SelectedPorteeFilter {
  type: 'Activité' | 'Thème';
  code: string;
  label: string;
}

export interface PorteeOption {
  type: 'Activité' | 'Thème';
  code: string;
  label: string;
  detail: string;
  exemples?: string;
  definition?: string;
  usageCount: number;
  zoneCount: number;
}

export interface ExplorerVisualStatus {
  key: string;
  label: string;
  sublabel: string;
  strokeColor: string;
  fillColor: string;
  dashed: boolean;
  isExceptionOnly: boolean;
  hasExceptions: boolean;
  order: number;
}

export interface ExplorerZoneResult {
  zone: Zone;
  visibleTextes: ZoneTexteRef[];
  allDispositions: Disposition[];
  matchingDispositions: Disposition[];
  mainDispositions: Disposition[];
  exceptionDispositions: Disposition[];
  attachedExceptionsCount: number;
  regimes: string[];
  color: string;
  visualStatus: ExplorerVisualStatus | null;
  hasMultipleRegimes: boolean;
}

export interface ZoneDispositionGroup {
  root: Disposition;
  kids: Disposition[];
}

export interface LegendEntry {
  key: string;
  label: string;
  strokeColor: string;
  fillColor: string;
  dashed: boolean;
  count: number;
  order: number;
}

const REGIME_GROUP_MAP: Record<Exclude<RegimeGroupKey, ''>, string[]> = {
  autorise: ['Autorisé conformément au droit commun', 'Autorisé sous conditions'],
  reglemente: ['Réglementé', 'Soumis à autorisation', 'Soumis à déclaration'],
  interdit: ['Interdit strict', 'Interdiction avec possibilité de dérogation'],
};

const REGIME_GROUP_LABELS: Record<Exclude<RegimeGroupKey, ''>, string> = {
  autorise: 'autorisé',
  reglemente: 'réglementé / soumis à autorisation',
  interdit: 'interdit',
};

const REGIME_COLORS: Record<string, string> = {
  'Autorisé conformément au droit commun': '#04854B',
  'Autorisé sous conditions': '#0D9488',
  'Réglementé': '#0284C7',
  'Soumis à déclaration': '#D97706',
  'Soumis à autorisation': '#EA580C',
  'Interdiction avec possibilité de dérogation': '#B74D5D',
  'Interdit strict': '#E12329',
  'Non applicable': '#746F6E',
  'Autre': '#746F6E',
};

// Ordre du plus restrictif au plus permissif pour déterminer la règle principale dominante
const REGIME_RESTRICTIVENESS = [
  'Interdit strict',
  'Interdiction avec possibilité de dérogation',
  'Soumis à autorisation',
  'Soumis à déclaration',
  'Réglementé',
  'Autorisé sous conditions',
  'Autorisé conformément au droit commun',
  'Non applicable',
  'Autre',
];

// Ordre d'affichage en légende (du vert vers le rouge)
const REGIME_LEGEND_ORDER: Record<string, number> = {
  'Autorisé conformément au droit commun': 10,
  'Autorisé sous conditions': 20,
  'Réglementé': 30,
  'Soumis à déclaration': 32,
  'Soumis à autorisation': 34,
  'Interdiction avec possibilité de dérogation': 65,
  'Interdit strict': 70,
  'Non applicable': 90,
  'Autre': 95,
};

const CADUC_STATUTS = new Set<string>(['Abrogé', 'Annulé']);

const GEOMETRY_TYPE_LABELS: Record<string, string> = {
  Polygon: 'Polygone',
  MultiPolygon: 'Multi-polygone',
  LineString: 'Ligne',
  MultiLineString: 'Multi-ligne',
  Point: 'Point',
  MultiPoint: 'Multi-point',
  GeometryCollection: 'Collection',
};

@Component({
  selector: 'app-explorer-map',
  standalone: true,
  imports: [FormsModule, TagBadgeComponent, PorteesDisplayComponent, AttributsDisplayComponent],
  templateUrl: './explorer-map.component.html',
})
export class ExplorerMapComponent implements OnDestroy {
  readonly store = inject(ZonagesStoreService);
  readonly ui = inject(UiService);
  private readonly ngZone = inject(NgZone);

  @ViewChild('explorerMapContainer') explorerMapContainer?: ElementRef<HTMLDivElement>;
  @ViewChild('porteeCombobox') porteeCombobox?: ElementRef<HTMLElement>;

  // Filtres principaux
  readonly selectedPortee = signal<SelectedPorteeFilter | null>(null);
  readonly porteeInput = signal<string>('');
  readonly porteeDropdownOpen = signal<boolean>(false);
  readonly includeParentRules = signal<boolean>(false);

  readonly regimeGroup = signal<RegimeGroupKey>('');
  readonly exactRegime = signal<string>('');
  readonly includeExceptions = signal<boolean>(true);
  readonly includeCaducs = signal<boolean>(false);

  // Filtres complémentaires
  readonly advancedFiltersOpen = signal<boolean>(false);
  readonly filterSiteId = signal<string>('');
  readonly filterTexteId = signal<string>('');
  readonly filterStatut = signal<string>('');
  readonly filterAttributCode = signal<string>('');
  readonly searchQuery = signal<string>('');

  // État carte & inspection
  readonly showCicadaSitesLayer = signal<boolean>(true);
  readonly mapExpanded = signal<boolean>(false);
  readonly userHasMoved = signal<boolean>(false);
  readonly selectedZoneId = signal<number | null>(null);
  readonly showAllZoneDispositions = signal<boolean>(false);

  private map: LeafletNS.Map | null = null;
  private zonesLayerGroup: LeafletNS.FeatureGroup | null = null;
  private cicadaSitesLayerGroup: LeafletNS.FeatureGroup | null = null;
  private zoneLayersById: Record<
    number,
    { layer: LeafletNS.GeoJSON; strokeColor: string; fillColor: string; dashed: boolean }
  > = {};
  private hasInitialFit = false;
  private lastFilterSignature = '';
  private suppressMoveTracking = false;

  readonly caducTexteIds = computed<Set<number>>(() => {
    const ids = new Set<number>();
    for (const t of this.store.textes()) {
      if (this.isTexteCaduc(t)) {
        ids.add(t.id_texte);
      }
    }
    return ids;
  });

  readonly caducTextesCount = computed<number>(() => this.caducTexteIds().size);

  readonly selectableTextes = computed<Texte[]>(() => {
    const textes = this.store.textes();
    if (this.includeCaducs()) return textes;
    const caducIds = this.caducTexteIds();
    return textes.filter((t) => !caducIds.has(t.id_texte));
  });

  readonly activeDispositions = computed<Disposition[]>(() => {
    const disps = this.store.dispositions();
    if (this.includeCaducs()) return disps;
    const caducIds = this.caducTexteIds();
    return disps.filter((d) => !caducIds.has(d.id_texte));
  });

  readonly rawDispsByZone = computed<Map<number, Disposition[]>>(() => {
    const map = new Map<number, Disposition[]>();
    for (const d of this.store.dispositions()) {
      for (const zid of d.zone_ids || []) {
        let arr = map.get(zid);
        if (!arr) {
          arr = [];
          map.set(zid, arr);
        }
        arr.push(d);
      }
    }
    return map;
  });

  readonly totalExplorableZonesCount = computed<number>(() => {
    const zones = this.store.zones();
    if (this.includeCaducs()) return zones.length;
    const caducIds = this.caducTexteIds();
    const rawByZone = this.rawDispsByZone();
    let count = 0;
    for (const zone of zones) {
      const rawZoneDisps = rawByZone.get(zone.id_zone) || [];
      const hadLinks = (zone.texte_ids || []).length > 0 || rawZoneDisps.length > 0;
      if (!hadLinks) {
        count += 1;
        continue;
      }
      const hasActiveTexte = (zone.texte_ids || []).some((tid) => !caducIds.has(tid));
      const hasActiveDisp = rawZoneDisps.some((d) => !caducIds.has(d.id_texte));
      if (hasActiveTexte || hasActiveDisp) {
        count += 1;
      }
    }
    return count;
  });

  readonly hiddenCaducZonesCount = computed<number>(() =>
    Math.max(0, this.store.zones().length - this.totalExplorableZonesCount()),
  );

  readonly dispositionsById = computed<Record<number, Disposition>>(() => {
    const map: Record<number, Disposition> = {};
    for (const d of this.store.dispositions()) {
      map[d.id_disposition] = d;
    }
    return map;
  });

  readonly hasDispositionFilter = computed<boolean>(() =>
    Boolean(
      this.selectedPortee() ||
        this.regimeGroup() ||
        this.exactRegime() ||
        this.filterAttributCode(),
    ),
  );

  readonly advancedFilterCount = computed<number>(() => {
    let count = 0;
    if (this.filterSiteId()) count += 1;
    if (this.filterTexteId()) count += 1;
    if (this.filterStatut()) count += 1;
    if (this.filterAttributCode()) count += 1;
    if (this.searchQuery().trim()) count += 1;
    if (this.includeParentRules()) count += 1;
    return count;
  });

  readonly hasAnyFilter = computed<boolean>(
    () =>
      this.hasDispositionFilter() ||
      Boolean(
        this.filterSiteId() ||
          this.filterTexteId() ||
          this.filterStatut() ||
          this.searchQuery().trim(),
      ),
  );

  // Options de portée (Activités ZPF + Thèmes) enrichies avec le nombre d'occurrences en base
  readonly allPorteeOptions = computed<PorteeOption[]>(() => {
    const ref = this.store.referentiel();
    if (!ref) return [];
    const disps = this.activeDispositions();

    const actDispCounts: Record<string, number> = {};
    const actZoneSets: Record<string, Set<number>> = {};
    const themeDispCounts: Record<string, number> = {};
    const themeZoneSets: Record<string, Set<number>> = {};

    for (const d of disps) {
      for (const p of this.store.dispositionPortees(d)) {
        if (p.type_portee === 'Activité' && p.code_portee) {
          actDispCounts[p.code_portee] = (actDispCounts[p.code_portee] || 0) + 1;
          const zs = (actZoneSets[p.code_portee] ??= new Set<number>());
          for (const zid of d.zone_ids || []) zs.add(zid);
        } else if (p.type_portee === 'Thème' && p.code_portee) {
          themeDispCounts[p.code_portee] = (themeDispCounts[p.code_portee] || 0) + 1;
          const zs = (themeZoneSets[p.code_portee] ??= new Set<number>());
          for (const zid of d.zone_ids || []) zs.add(zid);
        }
      }
    }

    const options: PorteeOption[] = [];

    for (const t of ref.nomenclatures.THEME || []) {
      options.push({
        type: 'Thème',
        code: t.code,
        label: t.label,
        detail: 'Thème transversal',
        usageCount: themeDispCounts[t.code] || 0,
        zoneCount: themeZoneSets[t.code]?.size || 0,
      });
    }

    for (const a of ref.activites_zpf || []) {
      options.push({
        type: 'Activité',
        code: a.code,
        label: a.libelle,
        detail: a.exemples || a.definition || `Activité ZPF · Niveau ${a.niveau}`,
        exemples: a.exemples,
        definition: a.definition,
        usageCount: actDispCounts[a.code] || 0,
        zoneCount: actZoneSets[a.code]?.size || 0,
      });
    }

    return options;
  });

  // Index plein texte français sur l'ensemble des portées (Activités ZPF + Thèmes)
  readonly porteeSearchIndex = computed<SearchIndex<PorteeOption>>(() => {
    const all = this.allPorteeOptions();
    return new SearchIndex(all, (o) =>
      o.type === 'Thème'
        ? [
            { text: o.label, weight: 3.2 },
            { text: 'theme transversal', weight: 0.8 },
          ]
        : [
            { text: o.code, weight: 3.5 },
            { text: o.label, weight: 3.0 },
            { text: o.exemples || '', weight: 1.8 },
            { text: o.definition || '', weight: 1.0 },
          ],
    );
  });

  // Options présentes dans les données (pour suggestions rapides)
  readonly usedPorteeOptions = computed<PorteeOption[]>(() =>
    this.allPorteeOptions()
      .filter((o) => o.usageCount > 0)
      .sort((a, b) => b.usageCount - a.usageCount || a.label.localeCompare(b.label, 'fr')),
  );

  // Suggestions filtrées du combobox Activité / Thème
  readonly filteredPorteeSuggestions = computed<{
    inData: PorteeOption[];
    referentiel: PorteeOption[];
  }>(() => {
    const rawQuery = this.porteeInput().trim();
    const all = this.allPorteeOptions();

    if (!rawQuery) {
      const inData = this.usedPorteeOptions();
      // Quelques activités populaires du référentiel si l'utilisateur n'a pas encore tapé
      const featuredCodes = new Set(['L.1.11.4', 'L.1.1.1', 'A.5.1', 'L.1.4', 'L.1.3.1', 'A.3']);
      const referentiel = all
        .filter((o) => o.usageCount === 0 && featuredCodes.has(o.code))
        .slice(0, 8);
      return { inData, referentiel };
    }

    const hits = this.porteeSearchIndex().search(rawQuery);

    const inData = hits
      .filter((h) => h.item.usageCount > 0)
      .sort(
        (a, b) =>
          Math.floor(b.score / 45) - Math.floor(a.score / 45) ||
          b.item.usageCount - a.item.usageCount ||
          b.score - a.score ||
          a.item.label.localeCompare(b.item.label, 'fr'),
      )
      .slice(0, 20)
      .map((h) => h.item);

    const referentiel = hits
      .filter((h) => h.item.usageCount === 0)
      .sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label, 'fr'))
      .slice(0, 30)
      .map((h) => h.item);

    return { inData, referentiel };
  });

  // Attributs disponibles pour le filtre avancé (utilisés en priorité)
  readonly availableAttributes = computed<
    Array<{ code: string; label: string; usedCount: number }>
  >(() => {
    const ref = this.store.referentiel();
    if (!ref) return [];
    const counts: Record<string, number> = {};
    for (const d of this.activeDispositions()) {
      const seen = new Set<string>();
      for (const a of d.attributs || []) {
        if (a.code) seen.add(a.code);
      }
      for (const p of this.store.dispositionPortees(d)) {
        if (p.type_portee === 'Qualificatif' && p.code_portee) {
          seen.add(p.code_portee);
        }
      }
      for (const code of seen) {
        counts[code] = (counts[code] || 0) + 1;
      }
    }

    const list: Array<{ code: string; label: string; usedCount: number }> = [];
    for (const a of ref.attributs_transversaux || []) {
      const attrLabel = a.parent_valeur ? `${a.attribut} — ${a.parent_valeur}` : a.attribut;
      list.push({
        code: a.code,
        label: `${attrLabel} : ${a.valeur}`,
        usedCount: counts[a.code] || 0,
      });
    }
    for (const p of ref.pratiques_associees || []) {
      if ((counts[p.code] || 0) > 0) {
        list.push({
          code: p.code,
          label: `${p.attribut} : ${p.valeur} (${p.branche})`,
          usedCount: counts[p.code] || 0,
        });
      }
    }
    return list.sort((a, b) => b.usedCount - a.usedCount || a.label.localeCompare(b.label, 'fr'));
  });

  // Résultats filtrés : chaque entrée représente une zone visible sur la carte
  readonly filteredResults = computed<ExplorerZoneResult[]>(() => {
    const zones = this.store.zones();
    const rawDispsByZone = this.rawDispsByZone();
    const textesById = this.store.textesById();
    const sitesById = this.store.cicadaSitesById();
    const ref = this.store.referentiel();
    const zpfByCode = this.store.zpfByCode();

    const includeCaducs = this.includeCaducs();
    const caducIds = this.caducTexteIds();
    const portee = this.selectedPortee();
    const includeParents = this.includeParentRules();
    const rGroup = this.regimeGroup();
    const exRegime = this.exactRegime();
    const includeExc = this.includeExceptions();
    const siteIdStr = this.filterSiteId();
    const texteIdStr = this.filterTexteId();
    const statut = this.filterStatut();
    const attrCode = this.filterAttributCode();
    const rawSearch = this.searchQuery().trim();
    const parsedSearch = parseSearchQuery(rawSearch);
    const hasTextSearch = parsedSearch.tokens.length > 0;
    const matchingDispsSet = hasTextSearch
      ? this.store.dispositionsSearchIndex().matchingSet(rawSearch)
      : null;
    const dispsById = this.dispositionsById();

    const hasDispFilter = this.hasDispositionFilter();
    const hasFilter = this.hasAnyFilter();

    const allowedRegimes: Set<string> | null = exRegime
      ? new Set([exRegime])
      : rGroup
        ? new Set(REGIME_GROUP_MAP[rGroup])
        : null;

    // Pré-calcul des ancêtres ZPF et thèmes associés si includeParents est actif
    const porteeAncestorCodes = new Set<string>();
    const porteeLinkedThemes = new Set<string>();
    if (portee && portee.type === 'Activité' && includeParents) {
      let cur = zpfByCode[portee.code]?.parent;
      while (cur) {
        porteeAncestorCodes.add(cur);
        cur = zpfByCode[cur]?.parent;
      }
      const matrice = ref?.matrice_theme_zpf || {};
      for (const [themeName, codes] of Object.entries(matrice)) {
        const hit = codes.some(
          (c) =>
            portee.code === c ||
            portee.code.startsWith(`${c}.`) ||
            porteeAncestorCodes.has(c),
        );
        if (hit) porteeLinkedThemes.add(themeName);
      }
    }

    const themeLinkedZpfCodes =
      portee && portee.type === 'Thème' && includeParents
        ? ref?.matrice_theme_zpf?.[portee.code] || []
        : [];

    const singlePorteeMatchesFilter = (p: {
      type_portee: string;
      code_portee: string;
    }): boolean => {
      if (!portee) return true;
      if (portee.type === 'Thème') {
        if (p.type_portee === 'Thème' && p.code_portee === portee.code) return true;
        if (includeParents && p.type_portee === 'Activité' && themeLinkedZpfCodes.length) {
          return themeLinkedZpfCodes.some(
            (c) => p.code_portee === c || p.code_portee.startsWith(`${c}.`),
          );
        }
        return false;
      }
      // Activité ZPF
      if (p.type_portee === 'Activité') {
        if (p.code_portee === portee.code || p.code_portee.startsWith(`${portee.code}.`)) {
          return true;
        }
        if (includeParents && porteeAncestorCodes.has(p.code_portee)) {
          return true;
        }
        return false;
      }
      if (includeParents && p.type_portee === 'Thème') {
        return porteeLinkedThemes.has(p.code_portee);
      }
      return false;
    };

    const matchesPortee = (d: Disposition): boolean => {
      if (!portee) return true;
      const dispPortees = this.store.dispositionPortees(d);
      if (dispPortees.some((p) => singlePorteeMatchesFilter(p))) {
        return true;
      }
      if (d.id_disposition_parente) {
        const parent = dispsById[d.id_disposition_parente];
        const targetInfo = this.store.exceptionParentTargetInfo(d, parent);
        if (targetInfo && targetInfo.targets.some((t) => singlePorteeMatchesFilter(t))) {
          return true;
        }
      }
      return false;
    };

    const matchesRegime = (d: Disposition): boolean => {
      if (!allowedRegimes) return true;
      return allowedRegimes.has(d.regime);
    };

    const matchingAttrCodes = new Set<string>();
    if (attrCode) {
      matchingAttrCodes.add(attrCode);
      for (const a of ref?.attributs_transversaux || []) {
        if (a.parent_code === attrCode) {
          matchingAttrCodes.add(a.code);
        }
      }
    }

    const matchesAttr = (d: Disposition): boolean => {
      if (!attrCode) return true;
      return (
        (d.attributs || []).some((a) => matchingAttrCodes.has(a.code)) ||
        this.store
          .dispositionPortees(d)
          .some((p) => p.type_portee === 'Qualificatif' && matchingAttrCodes.has(p.code_portee))
      );
    };

    const matchesTexteStatut = (idTexte: number): boolean => {
      if (texteIdStr && idTexte !== Number(texteIdStr)) return false;
      if (statut && textesById[idTexte]?.statut_texte !== statut) return false;
      return true;
    };

    const matchesDispSearch = (d: Disposition): boolean => {
      if (!matchingDispsSet) return true;
      return matchingDispsSet.has(d);
    };

    const selectedSite = siteIdStr ? sitesById[Number(siteIdStr)] ?? null : null;
    const numericSiteId = siteIdStr ? Number(siteIdStr) : null;

    const matchesSite = (z: Zone, visibleTexteIds: number[]): boolean => {
      if (numericSiteId === null) return true;
      const linkedViaTexte = visibleTexteIds.some((tid) =>
        this.store.getTexteSiteIds(textesById[tid]).includes(numericSiteId),
      );
      if (linkedViaTexte) return true;
      if (z.geom_json && selectedSite?.geom) {
        return zoneInsideOrIntersectsSite(z.geom_json, selectedSite.geom);
      }
      return false;
    };

    const results: ExplorerZoneResult[] = [];

    zones.forEach((zone, idx) => {
      const rawZoneDisps = rawDispsByZone.get(zone.id_zone) || [];
      const visibleTextes = includeCaducs
        ? zone.textes || []
        : (zone.textes || []).filter((t) => !caducIds.has(t.id_texte));
      const visibleTexteIds = includeCaducs
        ? zone.texte_ids || []
        : (zone.texte_ids || []).filter((tid) => !caducIds.has(tid));
      const zoneDisps = includeCaducs
        ? rawZoneDisps
        : rawZoneDisps.filter((d) => !caducIds.has(d.id_texte));

      if (!includeCaducs) {
        const hadLinks = (zone.texte_ids || []).length > 0 || rawZoneDisps.length > 0;
        const hasVisibleLinks = visibleTexteIds.length > 0 || zoneDisps.length > 0;
        if (hadLinks && !hasVisibleLinks) return;
      }

      if (!matchesSite(zone, visibleTexteIds)) return;

      if (!hasFilter) {
        const defaultColor = ZONE_COLORS[idx % ZONE_COLORS.length];
        results.push({
          zone,
          visibleTextes,
          allDispositions: zoneDisps,
          matchingDispositions: zoneDisps,
          mainDispositions: zoneDisps.filter((d) => !d.id_disposition_parente),
          exceptionDispositions: zoneDisps.filter((d) => Boolean(d.id_disposition_parente)),
          attachedExceptionsCount: zoneDisps.filter((d) => Boolean(d.id_disposition_parente)).length,
          regimes: this.uniqueRegimesOrdered(zoneDisps),
          color: defaultColor,
          visualStatus: null,
          hasMultipleRegimes: false,
        });
        return;
      }

      const matchedDisps = zoneDisps
        .filter(
          (d) =>
            (includeExc || !d.id_disposition_parente) &&
            matchesPortee(d) &&
            matchesRegime(d) &&
            matchesAttr(d) &&
            matchesTexteStatut(d.id_texte) &&
            matchesDispSearch(d),
        )
        .sort((a, b) => Number(Boolean(a.id_disposition_parente)) - Number(Boolean(b.id_disposition_parente)));

      if (hasDispFilter) {
        if (matchedDisps.length === 0) return;
      } else {
        // Filtres uniquement sur texte, statut, site ou recherche libre
        if (texteIdStr && !visibleTexteIds.includes(Number(texteIdStr))) return;
        if (
          statut &&
          !visibleTexteIds.some((tid) => textesById[tid]?.statut_texte === statut)
        ) {
          return;
        }
        if (hasTextSearch) {
          const zoneMatches = matchesParsedQuery(
            parsedSearch,
            zone.nom_zone,
            zone.description,
            visibleTextes.map((t) => t.nom_reglementation).join(' '),
          );
          if (!zoneMatches && matchedDisps.length === 0) return;
        }
      }

      const mainDisps = matchedDisps.filter((d) => !d.id_disposition_parente);
      const excDisps = matchedDisps.filter((d) => Boolean(d.id_disposition_parente));
      const mainIds = new Set(mainDisps.map((d) => d.id_disposition));
      const attachedExceptions = zoneDisps.filter((d) => {
        if (d.id_disposition_parente === null || !mainIds.has(d.id_disposition_parente)) {
          return false;
        }
        if (!portee) return true;
        const parent = dispsById[d.id_disposition_parente];
        const targetInfo = this.store.exceptionParentTargetInfo(d, parent);
        if (!targetInfo) return true;
        return targetInfo.targets.some((t) => singlePorteeMatchesFilter(t));
      });
      const regimes = this.uniqueRegimesOrdered(matchedDisps);
      const fallbackColor = ZONE_COLORS[idx % ZONE_COLORS.length];
      const visualStatus = hasDispFilter
        ? this.computeVisualStatus(mainDisps, excDisps, attachedExceptions, dispsById, fallbackColor)
        : null;

      results.push({
        zone,
        visibleTextes,
        allDispositions: zoneDisps,
        matchingDispositions: matchedDisps,
        mainDispositions: mainDisps,
        exceptionDispositions: excDisps,
        attachedExceptionsCount: attachedExceptions.length,
        regimes,
        color: visualStatus ? visualStatus.strokeColor : fallbackColor,
        visualStatus,
        hasMultipleRegimes: hasDispFilter && regimes.length > 1,
      });
    });

    return results;
  });

  readonly mappedFilteredCount = computed<number>(
    () => this.filteredResults().filter((r) => Boolean(r.zone.geom_json)).length,
  );

  readonly hasMapFeatures = computed<boolean>(() => {
    const hasZoneGeom = this.mappedFilteredCount() > 0;
    const hasSiteGeom =
      !this.hasAnyFilter() &&
      this.showCicadaSitesLayer() &&
      this.store.cicadaSitesWithGeom().length > 0;
    return hasZoneGeom || hasSiteGeom;
  });

  readonly selectedResult = computed<ExplorerZoneResult | null>(() => {
    const zid = this.selectedZoneId();
    if (zid === null) return null;
    return this.filteredResults().find((r) => r.zone.id_zone === zid) ?? null;
  });

  readonly selectedZoneTextes = computed<Texte[]>(() => {
    const res = this.selectedResult();
    if (!res) return [];
    const byId = this.store.textesById();
    return res.visibleTextes
      .map((ref) => byId[ref.id_texte])
      .filter((t): t is Texte => Boolean(t));
  });

  readonly selectedZoneAllGroups = computed<ZoneDispositionGroup[]>(() => {
    const res = this.selectedResult();
    if (!res) return [];
    return this.groupDispositions(res.allDispositions);
  });

  // Légende des statuts affichée sur la carte quand un filtre de disposition est actif
  readonly regimeLegend = computed<LegendEntry[]>(() => {
    if (!this.hasDispositionFilter()) return [];
    const byKey = new Map<string, LegendEntry>();
    for (const r of this.filteredResults()) {
      if (!r.zone.geom_json || !r.visualStatus) continue;
      const st = r.visualStatus;
      const existing = byKey.get(st.key);
      if (existing) {
        existing.count += 1;
      } else {
        byKey.set(st.key, {
          key: st.key,
          label: st.label,
          strokeColor: st.strokeColor,
          fillColor: st.fillColor,
          dashed: st.dashed,
          count: 1,
          order: st.order,
        });
      }
    }
    return [...byKey.values()].sort((a, b) => a.order - b.order);
  });

  readonly exceptionOnlyCount = computed<number>(
    () => this.filteredResults().filter((r) => Boolean(r.visualStatus?.isExceptionOnly)).length,
  );

  // Phrase descriptive claire du filtre actif
  readonly activeFilterSummary = computed<string>(() => {
    if (!this.hasAnyFilter()) {
      if (this.includeCaducs()) {
        return 'Toutes les zones réglementaires sont affichées sur la carte (textes abrogés inclus).';
      }
      return 'Zones réglementaires actives affichées sur la carte (textes abrogés masqués).';
    }

    const parts: string[] = [];
    const portee = this.selectedPortee();
    const exReg = this.exactRegime();
    const rGroup = this.regimeGroup();

    if (portee && (exReg || rGroup)) {
      const regLabel = exReg ? exReg.toLowerCase() : REGIME_GROUP_LABELS[rGroup as Exclude<RegimeGroupKey, ''>];
      parts.push(`Zones où « ${portee.label} » est ${regLabel}`);
    } else if (portee) {
      parts.push(`Zones réglementant « ${portee.label} »`);
    } else if (exReg) {
      parts.push(`Zones avec une règle « ${exReg} »`);
    } else if (rGroup) {
      parts.push(`Zones avec une règle de type « ${REGIME_GROUP_LABELS[rGroup]} »`);
    }

    if (this.filterAttributCode()) {
      const attr = this.availableAttributes().find((a) => a.code === this.filterAttributCode());
      if (attr) parts.push(`attribut ${attr.label}`);
    }
    if (this.filterSiteId()) {
      const site = this.store.cicadaSitesById()[Number(this.filterSiteId())];
      if (site) parts.push(`site ${site.nom_site}`);
    }
    if (this.filterTexteId()) {
      const txt = this.store.textesById()[Number(this.filterTexteId())];
      if (txt) parts.push(`texte « ${txt.nom_reglementation} »`);
    }
    if (this.filterStatut()) {
      parts.push(`statut « ${this.filterStatut()} »`);
    }
    if (this.searchQuery().trim()) {
      parts.push(`mot-clé « ${this.searchQuery().trim()} »`);
    }
    if (this.hasDispositionFilter() && !this.includeExceptions()) {
      parts.push('règles générales uniquement');
    } else if (this.exceptionOnlyCount() > 0) {
      const n = this.exceptionOnlyCount();
      parts.push(`${n} zone${n > 1 ? 's' : ''} uniquement par exception`);
    }
    if (this.includeCaducs()) {
      parts.push('textes abrogés inclus');
    }

    return parts.join(' · ');
  });

  constructor() {
    // Synchronise la carte Leaflet dès que la vue Explorer est active ou que les résultats changent
    effect(() => {
      const isExplorer = this.store.viewMode() === 'explorer';
      const results = this.filteredResults();
      const _sites = this.store.cicadaSites();
      const _showSites = this.showCicadaSitesLayer();
      const filterSig = [
        this.selectedPortee()?.type ?? '',
        this.selectedPortee()?.code ?? '',
        this.includeParentRules() ? '1' : '0',
        this.regimeGroup(),
        this.exactRegime(),
        this.includeExceptions() ? '1' : '0',
        this.includeCaducs() ? '1' : '0',
        this.filterSiteId(),
        this.filterTexteId(),
        this.filterStatut(),
        this.filterAttributCode(),
        this.searchQuery().trim(),
      ].join('|');
      void _sites;
      void _showSites;

      if (!isExplorer) return;

      // Si la zone sélectionnée n'est plus dans les résultats filtrés, on la désélectionne
      const currentSelected = this.selectedZoneId();
      if (
        currentSelected !== null &&
        !results.some((r) => r.zone.id_zone === currentSelected)
      ) {
        this.selectedZoneId.set(null);
      }

      const shouldFit = !this.hasInitialFit || filterSig !== this.lastFilterSignature;
      this.lastFilterSignature = filterSig;

      setTimeout(() => {
        this.ensureMap();
        this.map?.invalidateSize();
        this.renderMapLayers(shouldFit);
      }, 60);
    });

    // Réapplique les styles quand la zone sélectionnée change
    effect(() => {
      const _selectedId = this.selectedZoneId();
      void _selectedId;
      this.refreshZoneStyles();
    });
  }

  ngOnDestroy(): void {
    if (this.map) {
      this.map.remove();
      this.map = null;
      this.zonesLayerGroup = null;
      this.cicadaSitesLayerGroup = null;
      this.zoneLayersById = {};
    }
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    if (
      this.porteeDropdownOpen() &&
      this.porteeCombobox &&
      !this.porteeCombobox.nativeElement.contains(event.target as Node)
    ) {
      this.porteeDropdownOpen.set(false);
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.porteeDropdownOpen()) {
      this.porteeDropdownOpen.set(false);
      return;
    }
    if (this.mapExpanded()) {
      this.toggleMapExpanded();
    }
  }

  // --- Interactions Filtres ---

  onPorteeInputFocus(): void {
    this.porteeDropdownOpen.set(true);
  }

  onPorteeInputChange(value: string): void {
    this.porteeInput.set(value);
    this.porteeDropdownOpen.set(true);
    // Si l'utilisateur vide le champ, on retire aussi la sélection de portée
    if (!value.trim() && this.selectedPortee()) {
      this.selectedPortee.set(null);
      this.includeParentRules.set(false);
    }
  }

  selectPorteeOption(opt: PorteeOption): void {
    this.selectedPortee.set({
      type: opt.type,
      code: opt.code,
      label: opt.label,
    });
    this.porteeInput.set(opt.type === 'Activité' ? `${opt.code} — ${opt.label}` : opt.label);
    this.porteeDropdownOpen.set(false);
  }

  onPorteeEnter(event: Event): void {
    event.preventDefault();
    const { inData, referentiel } = this.filteredPorteeSuggestions();
    const first = inData[0] ?? referentiel[0];
    if (first) {
      this.selectPorteeOption(first);
    }
  }

  clearPortee(): void {
    this.selectedPortee.set(null);
    this.porteeInput.set('');
    this.includeParentRules.set(false);
  }

  setRegimeGroup(group: RegimeGroupKey): void {
    this.exactRegime.set('');
    this.regimeGroup.set(this.regimeGroup() === group ? '' : group);
  }

  onExactRegimeChange(regime: string): void {
    this.exactRegime.set(regime);
    if (!regime) {
      this.regimeGroup.set('');
      return;
    }
    if (REGIME_GROUP_MAP.autorise.includes(regime)) {
      this.regimeGroup.set('autorise');
    } else if (REGIME_GROUP_MAP.reglemente.includes(regime)) {
      this.regimeGroup.set('reglemente');
    } else if (REGIME_GROUP_MAP.interdit.includes(regime)) {
      this.regimeGroup.set('interdit');
    } else {
      this.regimeGroup.set('');
    }
  }

  onFilterStatutChange(statut: string): void {
    this.filterStatut.set(statut);
    if (statut && CADUC_STATUTS.has(statut) && !this.includeCaducs()) {
      this.includeCaducs.set(true);
    }
  }

  setIncludeCaducs(enabled: boolean): void {
    this.includeCaducs.set(enabled);
    if (!enabled) {
      if (this.filterStatut() && CADUC_STATUTS.has(this.filterStatut())) {
        this.filterStatut.set('');
      }
      const selectedTexteId = this.filterTexteId();
      if (selectedTexteId && this.caducTexteIds().has(Number(selectedTexteId))) {
        this.filterTexteId.set('');
      }
    }
  }

  resetAllFilters(): void {
    this.selectedPortee.set(null);
    this.porteeInput.set('');
    this.porteeDropdownOpen.set(false);
    this.includeParentRules.set(false);
    this.regimeGroup.set('');
    this.exactRegime.set('');
    this.includeExceptions.set(true);
    this.includeCaducs.set(false);
    this.filterSiteId.set('');
    this.filterTexteId.set('');
    this.filterStatut.set('');
    this.filterAttributCode.set('');
    this.searchQuery.set('');
    this.selectedZoneId.set(null);
    this.showAllZoneDispositions.set(false);
  }

  // --- Interactions Carte & Panneau ---

  selectZone(zoneId: number, zoom = true): void {
    this.selectedZoneId.set(zoneId);
    this.showAllZoneDispositions.set(!this.hasAnyFilter());
    const entry = this.zoneLayersById[zoneId];
    if (entry && this.map) {
      if (zoom && typeof entry.layer.getBounds === 'function') {
        const b = entry.layer.getBounds();
        if (b.isValid()) {
          this.map.fitBounds(b.pad(0.28));
          this.userHasMoved.set(true);
        }
      }
      entry.layer.openPopup();
    }
  }

  clearSelectedZone(): void {
    this.selectedZoneId.set(null);
    this.map?.closePopup();
  }

  zoomToSelectedZone(): void {
    const zid = this.selectedZoneId();
    if (zid !== null) {
      this.selectZone(zid, true);
    }
  }

  toggleMapExpanded(): void {
    this.mapExpanded.update((v) => !v);
    setTimeout(() => this.map?.invalidateSize(), 120);
  }

  fitVisibleView(): void {
    if (!this.map) return;
    const L = getLeaflet();
    const bounds = L.latLngBounds([]);

    if (this.zonesLayerGroup && this.zonesLayerGroup.getLayers().length) {
      bounds.extend(this.zonesLayerGroup.getBounds());
    }
    if (
      !this.hasAnyFilter() &&
      this.showCicadaSitesLayer() &&
      this.cicadaSitesLayerGroup &&
      this.cicadaSitesLayerGroup.getLayers().length
    ) {
      bounds.extend(this.cicadaSitesLayerGroup.getBounds());
    }

    if (bounds.isValid()) {
      this.suppressMoveTracking = true;
      this.map.fitBounds(bounds.pad(0.16));
      this.hasInitialFit = true;
      setTimeout(() => {
        this.suppressMoveTracking = false;
        this.userHasMoved.set(false);
      }, 150);
    }
  }

  exportFilteredGeoJson(): void {
    const features = this.filteredResults()
      .filter((r) => Boolean(r.zone.geom_json))
      .map((r) => ({
        type: 'Feature',
        geometry: r.zone.geom_json,
        properties: {
          id_zone: r.zone.id_zone,
          nom_zone: r.zone.nom_zone,
          description: r.zone.description,
          surface_ha: r.zone.surface_ha,
          statut_effectif: r.visualStatus?.label ?? null,
          uniquement_par_exception: r.visualStatus?.isExceptionOnly ?? false,
          regimes: r.regimes,
          nb_dispositions_correspondantes: r.matchingDispositions.length,
          nb_dispositions_total: r.allDispositions.length,
          textes: r.visibleTextes.map((t) => t.nom_reglementation),
        },
      }));

    if (!features.length) {
      this.ui.showToast('Aucune géométrie à exporter pour les filtres actuels.', true);
      return;
    }

    const fc = {
      type: 'FeatureCollection',
      features,
    };
    const blob = new Blob([JSON.stringify(fc, null, 2)], {
      type: 'application/geo+json; charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = this.hasAnyFilter()
      ? 'zonages_reglementaires_filtres.geojson'
      : 'zonages_reglementaires_tous.geojson';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  // --- Helpers d'affichage ---

  formatSurface(surface: number | null | undefined): string {
    if (surface === null || surface === undefined) return '—';
    return `${surface.toLocaleString('fr-FR')} ha`;
  }

  formatGeometryType(zone: Zone): string {
    if (!zone.geom_json?.type) return 'Sans géométrie';
    return GEOMETRY_TYPE_LABELS[zone.geom_json.type] || zone.geom_json.type;
  }

  parentDisposition(d: Disposition): Disposition | null {
    if (!d.id_disposition_parente) return null;
    return this.dispositionsById()[d.id_disposition_parente] ?? null;
  }

  texteName(idTexte: number): string {
    return this.store.textesById()[idTexte]?.nom_reglementation || `Texte #${idTexte}`;
  }

  documentUrl(filename: string): string {
    return `./api/documents/${encodeURIComponent(filename)}`;
  }

  regimeColor(regime: string): string {
    return REGIME_COLORS[regime] || '#746F6E';
  }

  isTexteTemporaireExpire(t: Texte | undefined): boolean {
    if (!t || t.permanent_temporaire || !t.date_fin) return false;
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(t.date_fin.trim());
    if (!match) return false;
    return match[1] < this.todayIsoDate();
  }

  isTexteCaduc(t: Texte | undefined): boolean {
    if (!t) return false;
    if (CADUC_STATUTS.has(t.statut_texte)) return true;
    return this.isTexteTemporaireExpire(t);
  }

  // --- Helpers internes ---

  private todayIsoDate(): string {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  private normalizeText(text: string): string {
    return normalizeSearchText(text);
  }

  private uniqueRegimesOrdered(disps: Disposition[]): string[] {
    const present = new Set<string>(disps.map((d) => d.regime).filter(Boolean));
    const ordered = REGIME_RESTRICTIVENESS.filter((r) => present.has(r));
    for (const r of present) {
      if (!ordered.includes(r)) ordered.push(r);
    }
    return ordered;
  }

  private regimePolarity(regime: string): 'interdit' | 'autorise' | 'reglemente' | 'neutre' {
    if (REGIME_GROUP_MAP.interdit.includes(regime)) return 'interdit';
    if (REGIME_GROUP_MAP.autorise.includes(regime)) return 'autorise';
    if (REGIME_GROUP_MAP.reglemente.includes(regime)) return 'reglemente';
    return 'neutre';
  }

  private computeVisualStatus(
    mainDisps: Disposition[],
    excDisps: Disposition[],
    attachedExceptions: Disposition[],
    dispsById: Record<number, Disposition>,
    fallbackColor: string,
  ): ExplorerVisualStatus {
    // Cas 1 : uniquement des exceptions correspondent (ex. filtre « Autorisé » sur une activité interdite sauf dérogation)
    if (mainDisps.length === 0 && excDisps.length > 0) {
      const parentRegimes = [
        ...new Set(
          excDisps
            .map((d) => (d.id_disposition_parente ? dispsById[d.id_disposition_parente]?.regime : ''))
            .filter(Boolean),
        ),
      ];
      const parentSummary = parentRegimes.length
        ? `Règle générale : ${parentRegimes.join(', ')}`
        : 'Dérogation ponctuelle';
      const excRegime = this.uniqueRegimesOrdered(excDisps)[0] || '';
      const pol = this.regimePolarity(excRegime);

      if (pol === 'autorise') {
        return {
          key: 'exception_autorise',
          label: 'Autorisé par exception uniquement',
          sublabel: parentSummary,
          strokeColor: '#04854B',
          fillColor: '#F59E0B',
          dashed: true,
          isExceptionOnly: true,
          hasExceptions: true,
          order: 40,
        };
      }
      if (pol === 'reglemente') {
        return {
          key: 'exception_reglemente',
          label: 'Réglementé par exception uniquement',
          sublabel: parentSummary,
          strokeColor: '#0284C7',
          fillColor: '#F59E0B',
          dashed: true,
          isExceptionOnly: true,
          hasExceptions: true,
          order: 45,
        };
      }
      if (pol === 'interdit') {
        return {
          key: 'exception_interdit',
          label: 'Interdit par exception uniquement',
          sublabel: parentSummary,
          strokeColor: '#E12329',
          fillColor: '#F59E0B',
          dashed: true,
          isExceptionOnly: true,
          hasExceptions: true,
          order: 55,
        };
      }
      return {
        key: 'exception_autre',
        label: 'Par exception uniquement',
        sublabel: parentSummary,
        strokeColor: '#746F6E',
        fillColor: '#F59E0B',
        dashed: true,
        isExceptionOnly: true,
        hasExceptions: true,
        order: 80,
      };
    }

    // Cas 2 : au moins une règle principale correspond
    const mainRegimes = this.uniqueRegimesOrdered(mainDisps);
    const primaryMainRegime = mainRegimes[0] || '';
    const mainPolarities = new Set(mainRegimes.map((r) => this.regimePolarity(r)));

    // Plusieurs règles principales de polarités opposées sur la même zone
    if (mainPolarities.size > 1) {
      return {
        key: 'regimes_mixtes',
        label: 'Régimes mixtes',
        sublabel: mainRegimes.join(' · '),
        strokeColor: '#4E6B8A',
        fillColor: '#81C9D8',
        dashed: true,
        isExceptionOnly: false,
        hasExceptions: attachedExceptions.length > 0,
        order: 50,
      };
    }

    const mainPolarity = this.regimePolarity(primaryMainRegime);
    const divergentExceptions = attachedExceptions.filter(
      (ex) => this.regimePolarity(ex.regime) !== mainPolarity || ex.regime !== primaryMainRegime,
    );
    const hasDivergentExceptions = divergentExceptions.length > 0;
    const excCount = attachedExceptions.length;

    if (mainPolarity === 'interdit' && hasDivergentExceptions) {
      return {
        key: 'interdit_sauf_exceptions',
        label: 'Interdit, sauf exception(s)',
        sublabel: `Règle générale : ${primaryMainRegime} · ${excCount} exception${excCount > 1 ? 's' : ''}`,
        strokeColor: '#E12329',
        fillColor: '#F59E0B',
        dashed: true,
        isExceptionOnly: false,
        hasExceptions: true,
        order: 60,
      };
    }

    if (mainPolarity === 'autorise' && hasDivergentExceptions) {
      return {
        key: 'autorise_sauf_exceptions',
        label: 'Autorisé, sauf exception(s)',
        sublabel: `Règle générale : ${primaryMainRegime} · ${excCount} exception${excCount > 1 ? 's' : ''}`,
        strokeColor: '#04854B',
        fillColor: '#84CC16',
        dashed: true,
        isExceptionOnly: false,
        hasExceptions: true,
        order: 25,
      };
    }

    if (mainPolarity === 'reglemente' && hasDivergentExceptions) {
      return {
        key: 'reglemente_sauf_exceptions',
        label: `${primaryMainRegime}, sauf exception(s)`,
        sublabel: `Règle générale : ${primaryMainRegime} · ${excCount} exception${excCount > 1 ? 's' : ''}`,
        strokeColor: REGIME_COLORS[primaryMainRegime] || '#0284C7',
        fillColor: '#F59E0B',
        dashed: true,
        isExceptionOnly: false,
        hasExceptions: true,
        order: 35,
      };
    }

    const solidColor = REGIME_COLORS[primaryMainRegime] || fallbackColor;
    return {
      key: `regime:${primaryMainRegime}`,
      label: primaryMainRegime || 'Réglementé',
      sublabel: 'Règle générale',
      strokeColor: solidColor,
      fillColor: solidColor,
      dashed: false,
      isExceptionOnly: false,
      hasExceptions: excCount > 0,
      order: REGIME_LEGEND_ORDER[primaryMainRegime] ?? 85,
    };
  }

  private groupDispositions(disps: Disposition[]): ZoneDispositionGroup[] {
    const byId: Record<number, Disposition> = {};
    for (const d of disps) byId[d.id_disposition] = d;

    const childrenMap: Record<number, Disposition[]> = {};
    const roots: Disposition[] = [];

    for (const d of disps) {
      if (d.id_disposition_parente && byId[d.id_disposition_parente]) {
        (childrenMap[d.id_disposition_parente] ??= []).push(d);
      } else {
        roots.push(d);
      }
    }

    return roots.map((root) => ({
      root,
      kids: childrenMap[root.id_disposition] || [],
    }));
  }

  // --- Leaflet ---

  private ensureMap(): void {
    const el = this.explorerMapContainer?.nativeElement;
    if (!el || this.map) return;

    const L = getLeaflet();
    this.map = L.map(el).setView([43.52, 4.58], 11);
    attachBaseLayers(this.map);
    this.cicadaSitesLayerGroup = L.featureGroup().addTo(this.map);
    this.zonesLayerGroup = L.featureGroup().addTo(this.map);

    this.map.on('movestart zoomstart', () => {
      if (this.suppressMoveTracking) return;
      this.ngZone.run(() => {
        this.userHasMoved.set(true);
      });
    });

    this.map.on('click', () => {
      this.ngZone.run(() => {
        if (this.selectedZoneId() !== null) {
          this.selectedZoneId.set(null);
        }
      });
    });
  }

  private getZoneStyle(
    zoneId: number,
    strokeColor: string,
    fillColor: string,
    dashed: boolean,
  ): LeafletNS.PathOptions {
    const selectedId = this.selectedZoneId();
    const isSelected = selectedId === zoneId;
    const isDimmed = selectedId !== null && !isSelected;

    if (isSelected) {
      return {
        color: '#343433',
        weight: 4,
        dashArray: dashed ? '8 5' : undefined,
        opacity: 1,
        fillColor,
        fillOpacity: 0.48,
      };
    }

    if (isDimmed) {
      return {
        color: strokeColor,
        weight: 2,
        dashArray: dashed ? '7 5' : undefined,
        opacity: 0.55,
        fillColor,
        fillOpacity: 0.14,
      };
    }

    return {
      color: strokeColor,
      weight: dashed ? 3 : 2.5,
      dashArray: dashed ? '7 5' : undefined,
      opacity: 0.96,
      fillColor,
      fillOpacity: this.hasDispositionFilter() ? (dashed ? 0.3 : 0.34) : 0.24,
    };
  }

  private refreshZoneStyles(): void {
    if (!this.map) return;
    const selectedId = this.selectedZoneId();

    for (const [zidStr, entry] of Object.entries(this.zoneLayersById)) {
      const zid = Number(zidStr);
      entry.layer.setStyle(
        this.getZoneStyle(zid, entry.strokeColor, entry.fillColor, entry.dashed),
      );
      if (selectedId === zid && typeof entry.layer.bringToFront === 'function') {
        entry.layer.bringToFront();
      }
    }
  }

  private renderCicadaSitesOnMap(): void {
    if (!this.map || !this.cicadaSitesLayerGroup) return;
    this.cicadaSitesLayerGroup.clearLayers();
    if (!this.showCicadaSitesLayer() || !this.store.cicadaSites().length) return;

    const L = getLeaflet();
    for (const s of this.store.cicadaSites()) {
      if (!s.geom) continue;
      const layer = L.geoJSON(s.geom as GeoJSON.GeoJsonObject, {
        style: () => ({
          color: '#746F6E',
          weight: 1.8,
          dashArray: '6 5',
          opacity: this.hasAnyFilter() ? 0.45 : 0.78,
          fillColor: '#025359',
          fillOpacity: 0.03,
        }),
        interactive: false,
      });
      layer.addTo(this.cicadaSitesLayerGroup);
    }
  }

  private renderMapLayers(shouldFit: boolean): void {
    if (!this.map || !this.zonesLayerGroup) return;
    this.renderCicadaSitesOnMap();
    this.zonesLayerGroup.clearLayers();
    this.zoneLayersById = {};

    const L = getLeaflet();
    const results = this.filteredResults();

    for (const item of results) {
      const z = item.zone;
      if (!z.geom_json) continue;

      const strokeColor = item.visualStatus?.strokeColor ?? item.color;
      const fillColor = item.visualStatus?.fillColor ?? item.color;
      const dashed = Boolean(item.visualStatus?.dashed);

      const layer = L.geoJSON(z.geom_json as GeoJSON.GeoJsonObject, {
        style: () => this.getZoneStyle(z.id_zone, strokeColor, fillColor, dashed),
      });

      const statusHtml = item.visualStatus
        ? `<div style="margin:6px 0 4px;">` +
          `<span style="display:inline-flex; align-items:center; gap:6px; padding:3px 9px; border-radius:999px; font-size:11.5px; font-weight:700; color:#343433; background:${dashed ? '#FFF3D6' : '#F3F4F6'}; border:1.5px ${dashed ? 'dashed' : 'solid'} ${escapeHtml(strokeColor)};">` +
          `<span style="width:9px; height:9px; border-radius:2px; background:${escapeHtml(fillColor)}; border:1.5px ${dashed ? 'dashed' : 'solid'} ${escapeHtml(strokeColor)}; display:inline-block;"></span>` +
          `${escapeHtml(item.visualStatus.label)}` +
          `</span>` +
          (item.visualStatus.sublabel
            ? `<div style="font-size:11.5px; color:#746F6E; margin-top:3px;">${escapeHtml(item.visualStatus.sublabel)}</div>`
            : '') +
          `</div>`
        : '';

      const dispSummary = this.hasAnyFilter()
        ? `<b>${item.matchingDispositions.length}</b> règle(s) correspondante(s) · ${item.allDispositions.length} au total`
        : `<b>${item.allDispositions.length}</b> disposition(s) · <b>${item.visibleTextes.length}</b> texte(s)`;

      const tooltipStatus = item.visualStatus
        ? `<br/><span style="font-size:11.5px; color:#746F6E;">${escapeHtml(item.visualStatus.label)}</span>`
        : '';

      layer.bindTooltip(`<strong>${escapeHtml(z.nom_zone)}</strong>${tooltipStatus}`, {
        sticky: true,
        direction: 'top',
      });

      layer.bindPopup(
        `<div class="map-popup-box">` +
          `<strong>${escapeHtml(z.nom_zone)}</strong>` +
          (z.surface_ha
            ? `<div style="font-size:12px; color:#746F6E;">${escapeHtml(this.formatSurface(z.surface_ha))}</div>`
            : '') +
          statusHtml +
          `<div style="font-size:12px; color:#025359; margin-top:4px;">${dispSummary}</div>` +
          `<div class="map-popup-actions">` +
          `<button type="button" class="map-popup-btn map-popup-btn--primary" data-explorer-action="inspect">Voir le détail</button>` +
          `</div>` +
          `</div>`,
      );

      layer.on('popupopen', (ev: LeafletNS.PopupEvent) => {
        const container = ev.popup.getElement();
        if (!container) return;
        const btn = container.querySelector('[data-explorer-action="inspect"]');
        btn?.addEventListener('click', (clickEv) => {
          clickEv.stopPropagation();
          this.ngZone.run(() => {
            this.selectedZoneId.set(z.id_zone);
            this.showAllZoneDispositions.set(!this.hasAnyFilter());
            if (this.mapExpanded()) {
              this.toggleMapExpanded();
            }
          });
        });
      });

      layer.on('click', (e: LeafletNS.LeafletMouseEvent) => {
        L.DomEvent.stopPropagation(e);
        this.ngZone.run(() => {
          this.selectedZoneId.set(z.id_zone);
          this.showAllZoneDispositions.set(!this.hasAnyFilter());
        });
      });

      layer.on('mouseover', () => {
        if (this.selectedZoneId() !== z.id_zone) {
          layer.setStyle({ weight: 3.5, fillOpacity: 0.44 });
        }
      });

      layer.on('mouseout', () => {
        layer.setStyle(this.getZoneStyle(z.id_zone, strokeColor, fillColor, dashed));
      });

      layer.addTo(this.zonesLayerGroup);
      this.zoneLayersById[z.id_zone] = { layer, strokeColor, fillColor, dashed };
    }

    this.refreshZoneStyles();

    if (shouldFit) {
      this.fitVisibleView();
    }
  }
}
