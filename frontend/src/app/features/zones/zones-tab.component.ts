import {
  Component,
  ElementRef,
  HostListener,
  Input,
  NgZone,
  OnDestroy,
  ViewChild,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type * as LeafletNS from 'leaflet';

import {
  CicadaSite,
  SitesDisplayMode,
  Texte,
  Zone,
} from '../../core/models/zonages.models';
import { ApiService } from '../../core/services/api.service';
import { UiService } from '../../core/services/ui.service';
import { ZONE_COLORS, ZonagesStoreService } from '../../core/services/zonages-store.service';
import { TagBadgeComponent } from '../../shared/components/tag-badge/tag-badge.component';
import { zoneInsideOrIntersectsSite } from '../../shared/geo-spatial';
import { attachBaseLayers, escapeHtml, getLeaflet } from '../../shared/map-layers';
import { SearchIndex } from '../../shared/search-index';
import { ZoneModalComponent, ZoneSavedEvent } from './zone-modal.component';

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
  selector: 'app-zones-tab',
  standalone: true,
  imports: [FormsModule, TagBadgeComponent, ZoneModalComponent],
  templateUrl: './zones-tab.component.html',
})
export class ZonesTabComponent implements OnDestroy {
  readonly store = inject(ZonagesStoreService);
  readonly ui = inject(UiService);
  private readonly api = inject(ApiService);
  private readonly ngZone = inject(NgZone);

  @ViewChild('zonesMapContainer') zonesMapContainer?: ElementRef<HTMLDivElement>;

  readonly scopedTexteIdSig = signal<number | null>(null);
  readonly lockedSig = signal<boolean>(false);

  @Input() set scopedTexteId(val: number | null) {
    this.scopedTexteIdSig.set(val);
    if (val !== null) {
      this.store.zoneFilterTexteId.set(String(val));
    }
  }

  @Input() set locked(val: boolean) {
    this.lockedSig.set(Boolean(val));
  }

  readonly showCicadaSitesLayer = signal<boolean>(true);
  readonly sitesDisplayMode = signal<SitesDisplayMode>('reference');
  readonly mapExpanded = signal<boolean>(false);
  readonly userHasMoved = signal<boolean>(false);

  readonly selectedSiteId = signal<number | null>(null);
  readonly filterListBySelectedSite = signal<boolean>(false);
  readonly selectedZoneId = signal<number | null>(null);

  // Recherche & pagination (alignés sur « Mes sites »)
  readonly searchTerm = signal<string>('');
  readonly currentPage = signal<number>(1);
  readonly pageSize = 10;

  readonly modalOpen = signal<boolean>(false);
  readonly editingZone = signal<Zone | null>(null);
  readonly prefillSite = signal<CicadaSite | null>(null);
  readonly coveringSites = signal<boolean>(false);

  private zonesMap: LeafletNS.Map | null = null;
  private zonesLayerGroup: LeafletNS.FeatureGroup | null = null;
  private cicadaSitesLayerGroup: LeafletNS.FeatureGroup | null = null;
  private zoneLayersById: Record<number, { layer: LeafletNS.GeoJSON; color: string }> = {};
  private siteLayersById: Record<number, LeafletNS.GeoJSON> = {};
  private hasInitialFit = false;
  private lastFilterTexteId = '';
  private suppressMoveTracking = false;

  readonly effectiveTexteFilterId = computed<string>(() => {
    const scoped = this.scopedTexteIdSig();
    return scoped !== null ? String(scoped) : this.store.zoneFilterTexteId();
  });

  readonly activeFilteredTexte = computed<Texte | null>(() => {
    const tid = this.effectiveTexteFilterId();
    if (!tid) return null;
    return this.store.textesById()[Number(tid)] ?? null;
  });

  readonly canEditScoped = computed<boolean>(() => {
    if (this.lockedSig()) return false;
    const t = this.activeFilteredTexte();
    if (this.scopedTexteIdSig() !== null) {
      return Boolean(t?.can_edit && !this.store.isTexteLocked(t));
    }
    return this.store.canWriteAny();
  });

  readonly filteredZones = computed<Zone[]>(() => {
    const tid = this.effectiveTexteFilterId();
    const list = this.store.zones();
    if (!tid) return list;
    const numericTid = Number(tid);
    return list.filter((z) => (z.texte_ids || []).includes(numericTid));
  });

  readonly selectedSite = computed<CicadaSite | null>(() => {
    const sid = this.selectedSiteId();
    if (sid === null) return null;
    return this.store.cicadaSitesById()[sid] ?? null;
  });

  readonly activeTexteSites = computed<CicadaSite[]>(() => {
    const t = this.activeFilteredTexte();
    return t ? this.store.getTexteSites(t) : [];
  });

  readonly uncoveredAssociatedSites = computed<CicadaSite[]>(() => {
    const sites = this.activeTexteSites();
    if (!sites.length) return [];
    const coveredIds = new Set(
      this.filteredZones()
        .map((z) => z.source_site_id)
        .filter((sid): sid is number => typeof sid === 'number'),
    );
    return sites.filter((s) => !coveredIds.has(s.id_site));
  });

  readonly highlightedZoneIds = computed<Set<number>>(() => {
    const site = this.selectedSite();
    const ids = new Set<number>();
    if (!site) return ids;

    const textesById = this.store.textesById();
    for (const z of this.filteredZones()) {
      if (z.geom_json && site.geom) {
        if (zoneInsideOrIntersectsSite(z.geom_json, site.geom)) {
          ids.add(z.id_zone);
        }
      } else {
        const linkedToSite = (z.texte_ids || []).some((tid) =>
          this.store.getTexteSiteIds(textesById[tid]).includes(site.id_site),
        );
        if (linkedToSite) {
          ids.add(z.id_zone);
        }
      }
    }
    return ids;
  });

  readonly zonesInSelectedSite = computed<Zone[]>(() => {
    const ids = this.highlightedZoneIds();
    return this.filteredZones().filter((z) => ids.has(z.id_zone));
  });

  readonly highlightedDispositionsCount = computed<number>(() =>
    this.zonesInSelectedSite().reduce((acc, z) => acc + (z.nb_dispositions || 0), 0),
  );

  // Zones du périmètre actif (filtrées par texte et éventuellement par site) avant recherche textuelle
  readonly scopedZones = computed<Zone[]>(() => {
    const base = this.filteredZones();
    const site = this.selectedSite();
    if (!site) return base;

    const inSite = this.highlightedZoneIds();
    if (this.filterListBySelectedSite()) {
      return base.filter((z) => inSite.has(z.id_zone));
    }
    // Remonte les zones situées dans le site sélectionné en tête de liste
    const inside: Zone[] = [];
    const outside: Zone[] = [];
    for (const z of base) {
      if (inSite.has(z.id_zone)) {
        inside.push(z);
      } else {
        outside.push(z);
      }
    }
    return [...inside, ...outside];
  });

  readonly scopedZonesSearchIndex = computed<SearchIndex<Zone>>(() => {
    const zones = this.scopedZones();
    return new SearchIndex(zones, (z) => [
      { text: `${z.nom_zone} #${z.id_zone}`, weight: 3.0 },
      { text: z.description || '', weight: 1.8 },
      { text: this.formatGeometryType(z), weight: 1.4 },
      { text: (z.textes || []).map((t) => t.nom_reglementation).join(' '), weight: 1.5 },
    ]);
  });

  // Zones affichées après recherche plein texte française (accents, ligatures, pluriels, fautes)
  readonly displayedZones = computed<Zone[]>(() => {
    const term = this.searchTerm().trim();
    if (!term) return this.scopedZones();
    return this.scopedZonesSearchIndex().filterPreservingOrder(term);
  });

  readonly paginatedZones = computed<Zone[]>(() => {
    const zones = this.displayedZones();
    const start = (this.currentPage() - 1) * this.pageSize;
    return zones.slice(start, start + this.pageSize);
  });

  readonly totalPages = computed<number>(
    () => Math.ceil(this.displayedZones().length / this.pageSize) || 1,
  );

  readonly paginationPages = computed<(number | string)[]>(() => {
    const total = this.totalPages();
    const current = this.currentPage();
    const pages: (number | string)[] = [];

    if (total <= 7) {
      for (let i = 1; i <= total; i++) pages.push(i);
    } else {
      pages.push(1);
      if (current > 3) pages.push('...');
      for (let i = Math.max(2, current - 1); i <= Math.min(total - 1, current + 1); i++) {
        pages.push(i);
      }
      if (current < total - 2) pages.push('...');
      pages.push(total);
    }

    return pages;
  });

  readonly hasMapFeatures = computed<boolean>(() => {
    const hasZoneGeom = this.filteredZones().some((z) => Boolean(z.geom_json));
    const hasSiteGeom = this.showCicadaSitesLayer() && this.store.cicadaSitesWithGeom().length > 0;
    return hasZoneGeom || hasSiteGeom;
  });

  readonly zoneColorById = computed<Record<number, string>>(() => {
    const map: Record<number, string> = {};
    this.filteredZones().forEach((z, idx) => {
      map[z.id_zone] = ZONE_COLORS[idx % ZONE_COLORS.length];
    });
    return map;
  });

  readonly cicadaSitesLayerLabel = computed<string>(() => {
    if (this.store.cicadaBridgeAvailable() && this.store.cicadaSites().length > 0) {
      return `${this.store.cicadaSitesWithGeom().length} périmètre(s) CICADA`;
    }
    if (this.store.cicadaBridgeAvailable()) {
      return '0 site CICADA';
    }
    return 'Pont CICADA inactif';
  });

  constructor() {
    let lastResetSeq = this.store.formResetSeq();

    effect(() => {
      const trigger = this.store.createTrigger();
      if (trigger && trigger.tab === 'zones') {
        untracked(() => {
          this.store.clearCreateTrigger();
          this.openZoneModal(null);
        });
      }
    });

    effect(() => {
      const seq = this.store.formResetSeq();
      if (seq !== lastResetSeq) {
        lastResetSeq = seq;
        untracked(() => this.closeZoneModalLocal());
      }
    });

    effect(() => {
      const restoreSeq = this.store.historyRestoreSeq();
      if (restoreSeq === 0) return;
      untracked(() => this.syncSubFormFromHistory());
    });

    // Maintient la page courante dans les bornes quand la liste filtrée change
    effect(() => {
      const total = this.totalPages();
      if (this.currentPage() > total) {
        this.currentPage.set(1);
      }
    });

    effect(() => {
      const pendingSeq = this.store.pendingZoneCreateSeq();
      const scoped = this.scopedTexteIdSig();
      const canEdit = this.canEditScoped();
      if (pendingSeq > 0 && scoped !== null && canEdit) {
        this.store.clearPendingZoneCreate();
        setTimeout(() => this.openZoneModal(null), 80);
      }
    });

    effect(() => {
      const isZonesVisible =
        (this.store.viewMode() === 'saisie' && this.store.activeTab() === 'zones') ||
        (this.store.viewMode() === 'texte-detail' && this.store.texteDetailSection() === 'zones');
      const _zones = this.filteredZones();
      const _sites = this.store.cicadaSites();
      const _showSites = this.showCicadaSitesLayer();
      const currentFilterTid = this.effectiveTexteFilterId();
      const focusedZid = this.store.focusedZoneId();
      void _zones;
      void _sites;
      void _showSites;

      if (isZonesVisible) {
        const shouldFit = !this.hasInitialFit || currentFilterTid !== this.lastFilterTexteId;
        this.lastFilterTexteId = currentFilterTid;
        setTimeout(() => {
          this.ensureZonesMap();
          this.zonesMap?.invalidateSize();
          this.renderMapLayers(shouldFit);
          if (focusedZid !== null) {
            const target = this.filteredZones().find((z) => z.id_zone === focusedZid);
            if (target) {
              this.selectZone(target);
            }
          }
        }, 60);
      }
    });

    // Réapplique les styles quand la sélection de site, de zone ou le mode d'affichage change
    effect(() => {
      const _selectedSiteId = this.selectedSiteId();
      const _selectedZoneId = this.selectedZoneId();
      const _highlighted = this.highlightedZoneIds();
      const _mode = this.sitesDisplayMode();
      void _selectedSiteId;
      void _selectedZoneId;
      void _highlighted;
      void _mode;

      this.refreshLayerStyles();
    });
  }

  ngOnDestroy(): void {
    if (this.zonesMap) {
      this.zonesMap.remove();
      this.zonesMap = null;
      this.zonesLayerGroup = null;
      this.cicadaSitesLayerGroup = null;
      this.zoneLayersById = {};
      this.siteLayersById = {};
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.modalOpen()) return;
    if (this.mapExpanded()) {
      this.toggleMapExpanded();
    } else if (this.selectedSiteId() !== null) {
      this.clearSiteSelection();
    }
  }

  onSearchChange(value: string): void {
    this.searchTerm.set(value);
    this.currentPage.set(1);
  }

  clearSearch(): void {
    this.searchTerm.set('');
    this.currentPage.set(1);
  }

  onTexteFilterChange(value: string): void {
    this.store.zoneFilterTexteId.set(value);
    this.currentPage.set(1);
  }

  toggleFilterListBySelectedSite(): void {
    this.filterListBySelectedSite.update((v) => !v);
    this.currentPage.set(1);
  }

  goToPage(page: number | string): void {
    if (typeof page === 'number' && page >= 1 && page <= this.totalPages()) {
      this.currentPage.set(page);
    }
  }

  previousPage(): void {
    if (this.currentPage() > 1) {
      this.currentPage.update((p) => p - 1);
    }
  }

  nextPage(): void {
    if (this.currentPage() < this.totalPages()) {
      this.currentPage.update((p) => p + 1);
    }
  }

  isPageNumber(page: number | string): page is number {
    return typeof page === 'number';
  }

  formatSurface(surface: number | null | undefined): string {
    if (surface === null || surface === undefined) return '-';
    return `${surface.toLocaleString('fr-FR')} ha`;
  }

  formatGeometryType(zone: Zone): string {
    if (!zone.geom_json?.type) return 'Sans géom.';
    return GEOMETRY_TYPE_LABELS[zone.geom_json.type] || zone.geom_json.type;
  }

  getOtherTextesNames(zone: Zone): string {
    const textes = zone.textes || [];
    if (textes.length <= 1) return '';
    return textes
      .slice(1)
      .map((t) => `#${t.id_texte} ${t.nom_reglementation}`)
      .join(', ');
  }

  zoneColorFor(zoneId: number): string {
    return this.zoneColorById()[zoneId] || ZONE_COLORS[0];
  }

  isZoneInSelectedSite(zoneId: number): boolean {
    return this.selectedSiteId() !== null && this.highlightedZoneIds().has(zoneId);
  }

  setSitesDisplayMode(mode: SitesDisplayMode): void {
    this.sitesDisplayMode.set(mode);
    if (!this.showCicadaSitesLayer()) {
      this.showCicadaSitesLayer.set(true);
    }
  }

  toggleMapExpanded(): void {
    this.mapExpanded.update((v) => !v);
    setTimeout(() => this.zonesMap?.invalidateSize(), 120);
  }

  fitGlobalView(): void {
    if (!this.zonesMap) return;
    const L = getLeaflet();
    const bounds = L.latLngBounds([]);

    if (this.zonesLayerGroup && this.zonesLayerGroup.getLayers().length) {
      bounds.extend(this.zonesLayerGroup.getBounds());
    }
    if (
      this.showCicadaSitesLayer() &&
      this.cicadaSitesLayerGroup &&
      this.cicadaSitesLayerGroup.getLayers().length
    ) {
      bounds.extend(this.cicadaSitesLayerGroup.getBounds());
    }

    if (bounds.isValid()) {
      this.suppressMoveTracking = true;
      this.zonesMap.fitBounds(bounds.pad(0.14));
      this.hasInitialFit = true;
      setTimeout(() => {
        this.suppressMoveTracking = false;
        this.userHasMoved.set(false);
      }, 150);
    }
  }

  selectSite(site: CicadaSite, zoomToSite = true): void {
    this.selectedSiteId.set(site.id_site);
    this.currentPage.set(1);
    const inSite = this.highlightedZoneIds();
    if (this.selectedZoneId() !== null && !inSite.has(this.selectedZoneId()!)) {
      this.selectedZoneId.set(null);
    }
    if (zoomToSite && this.zonesMap) {
      const layer = this.siteLayersById[site.id_site];
      if (layer && typeof layer.getBounds === 'function') {
        const b = layer.getBounds();
        if (b.isValid()) {
          this.zonesMap.fitBounds(b.pad(0.2));
          this.userHasMoved.set(true);
        }
      }
    }
  }

  clearSiteSelection(): void {
    this.selectedSiteId.set(null);
    this.filterListBySelectedSite.set(false);
    this.currentPage.set(1);
    this.zonesMap?.closePopup();
  }

  selectZone(zone: Zone): void {
    this.selectedZoneId.set(zone.id_zone);
    this.syncPageToZone(zone.id_zone);
    const entry = this.zoneLayersById[zone.id_zone];
    if (entry && this.zonesMap) {
      if (typeof entry.layer.getBounds === 'function') {
        const b = entry.layer.getBounds();
        if (b.isValid()) {
          this.zonesMap.fitBounds(b.pad(0.25));
          this.userHasMoved.set(true);
        }
      }
      entry.layer.openPopup();
    }
  }

  private syncSubFormFromHistory(): void {
    const sub = this.store.activeSubForm();
    if (sub?.kind === 'zone-create') {
      if (this.canEditScoped() && !this.lockedSig()) {
        const site = sub.prefillSiteId
          ? this.store.cicadaSitesById()[sub.prefillSiteId] ?? null
          : null;
        this.openZoneModal(null, site, true);
      } else {
        this.closeZoneModalLocal();
      }
      return;
    }
    if (sub?.kind === 'zone-edit') {
      const zone = this.store.zones().find((z) => z.id_zone === sub.zoneId) ?? null;
      if (zone && zone.can_edit && !zone.is_locked && !this.lockedSig()) {
        this.openZoneModal(zone, null, true);
      } else {
        this.closeZoneModalLocal();
      }
      return;
    }
    this.closeZoneModalLocal();
  }

  openZoneModal(
    zone: Zone | null,
    siteToPrefill: CicadaSite | null = null,
    fromHistory = false,
  ): void {
    if (this.lockedSig() || zone?.is_locked) {
      this.ui.showToast(
        "Ce texte est validé et verrouillé en lecture seule. Cliquez sur « Modifier ce texte » pour le déverrouiller.",
        true,
      );
      return;
    }
    if (zone && !zone.can_edit) {
      this.ui.showToast("Vous n'avez pas les droits de modification sur cette zone.", true);
      return;
    }
    if (!zone && !this.canEditScoped()) {
      this.ui.showToast(
        "Vous êtes en lecture seule. Demandez un rôle Référent OG ou site réglementaire pour créer une zone.",
        true,
      );
      return;
    }
    this.editingZone.set(zone);
    this.prefillSite.set(siteToPrefill);
    this.modalOpen.set(true);
    if (!fromHistory) {
      this.store.pushSubFormHistory(
        zone
          ? { kind: 'zone-edit', zoneId: zone.id_zone }
          : { kind: 'zone-create', prefillSiteId: siteToPrefill?.id_site ?? null },
      );
    }
  }

  private closeZoneModalLocal(): void {
    this.modalOpen.set(false);
    this.editingZone.set(null);
    this.prefillSite.set(null);
  }

  closeZoneModal(): void {
    this.closeZoneModalLocal();
    this.store.closeSubFormHistory();
  }

  async onZoneSaved(_ev: ZoneSavedEvent): Promise<void> {
    this.closeZoneModalLocal();
    this.store.closeSubFormHistory();
    await this.store.refreshAllData();
  }

  async coverAssociatedSites(): Promise<void> {
    const t = this.activeFilteredTexte();
    const missing = this.uncoveredAssociatedSites();
    if (!t || !missing.length || !this.canEditScoped()) return;

    const siteNames = missing.map((s) => `« ${s.nom_site} »`).join(', ');
    const ok = await this.ui.confirm({
      title: 'Couvrir le périmètre complet du site',
      message:
        missing.length === 1
          ? `Créer automatiquement une zone reprenant l'intégralité du périmètre du site ${siteNames} pour ce texte ?`
          : `Créer automatiquement ${missing.length} zones reprenant l'intégralité du périmètre des sites associés (${siteNames}) pour ce texte ?`,
      confirmLabel: 'Créer la / les zone(s)',
      cancelLabel: 'Annuler',
      danger: false,
    });
    if (!ok) return;

    this.coveringSites.set(true);
    try {
      const sids = missing.map((s) => s.id_site);
      const res = await this.api.coverTexteSites(t.id_texte, {
        site_ids: sids,
        site_geoms: this.store.buildSiteGeomsFallback(sids),
      });
      await this.store.refreshAllData();
      this.ui.showToast(
        res.created_zones_count > 1
          ? `${res.created_zones_count} zones de périmètre complet créées.`
          : 'Zone de périmètre complet créée.',
      );
    } catch (err) {
      this.ui.showToast(
        err instanceof Error ? err.message : 'Erreur lors de la création du périmètre complet.',
        true,
      );
    } finally {
      this.coveringSites.set(false);
    }
  }

  goToDispositions(texte: Texte): void {
    this.store.openDispositionsForTexte(texte.id_texte);
  }

  async deleteZone(zone: Zone, event: MouseEvent): Promise<void> {
    event.stopPropagation();
    const ok = await this.ui.confirm({
      title: 'Supprimer la zone géographique',
      message: 'Supprimer cette zone géographique ?',
      confirmLabel: 'Supprimer',
    });
    if (!ok) return;

    try {
      await this.api.deleteZone(zone.id_zone);
      if (this.selectedZoneId() === zone.id_zone) {
        this.selectedZoneId.set(null);
      }
      await this.store.refreshAllData();
      this.ui.showToast('Zone supprimée.');
    } catch (err) {
      this.ui.showToast(err instanceof Error ? err.message : 'Erreur lors de la suppression.', true);
    }
  }

  private syncPageToZone(zoneId: number): void {
    const idx = this.displayedZones().findIndex((z) => z.id_zone === zoneId);
    if (idx >= 0) {
      const targetPage = Math.floor(idx / this.pageSize) + 1;
      if (targetPage !== this.currentPage()) {
        this.currentPage.set(targetPage);
      }
    }
  }

  private ensureZonesMap(): void {
    const el = this.zonesMapContainer?.nativeElement;
    if (!el || this.zonesMap) return;

    const L = getLeaflet();
    this.zonesMap = L.map(el).setView([43.52, 4.58], 11);
    attachBaseLayers(this.zonesMap);
    this.cicadaSitesLayerGroup = L.featureGroup().addTo(this.zonesMap);
    this.zonesLayerGroup = L.featureGroup().addTo(this.zonesMap);

    this.zonesMap.on('movestart zoomstart', () => {
      if (this.suppressMoveTracking) return;
      this.ngZone.run(() => {
        this.userHasMoved.set(true);
      });
    });

    this.zonesMap.on('click', () => {
      this.ngZone.run(() => {
        if (this.selectedSiteId() !== null || this.selectedZoneId() !== null) {
          this.selectedSiteId.set(null);
          this.selectedZoneId.set(null);
          this.filterListBySelectedSite.set(false);
        }
      });
    });
  }

  private getSiteStyle(siteId: number): LeafletNS.PathOptions {
    const selectedId = this.selectedSiteId();
    const isZoneMode = this.sitesDisplayMode() === 'zone';
    const isSelected = selectedId === siteId;
    const isDimmed = selectedId !== null && !isSelected;

    if (isSelected) {
      return {
        color: '#025359',
        weight: 3.5,
        dashArray: isZoneMode ? undefined : '8 5',
        opacity: 1,
        fillColor: '#025359',
        fillOpacity: isZoneMode ? 0.2 : 0.12,
      };
    }
    if (isDimmed) {
      return {
        color: '#746F6E',
        weight: 1.5,
        dashArray: isZoneMode ? undefined : '6 5',
        opacity: 0.35,
        fillColor: '#025359',
        fillOpacity: 0.02,
      };
    }
    if (isZoneMode) {
      return {
        color: '#025359',
        weight: 2.5,
        dashArray: undefined,
        opacity: 0.92,
        fillColor: '#81C9D8',
        fillOpacity: 0.2,
      };
    }
    return {
      color: '#746F6E',
      weight: 2,
      dashArray: '6 5',
      opacity: 0.9,
      fillColor: '#025359',
      fillOpacity: 0.06,
    };
  }

  private getZoneStyle(zoneId: number, baseColor: string): LeafletNS.PathOptions {
    const selectedSite = this.selectedSiteId();
    const selectedZone = this.selectedZoneId();
    const inSite = this.highlightedZoneIds().has(zoneId);

    if (selectedZone === zoneId) {
      return {
        color: '#343433',
        weight: 4,
        opacity: 1,
        fillColor: baseColor,
        fillOpacity: 0.48,
      };
    }

    if (selectedSite !== null) {
      if (inSite) {
        return {
          color: baseColor,
          weight: 4,
          opacity: 1,
          fillColor: baseColor,
          fillOpacity: 0.42,
        };
      }
      return {
        color: baseColor,
        weight: 1.5,
        opacity: 0.24,
        fillColor: baseColor,
        fillOpacity: 0.05,
      };
    }

    return {
      color: baseColor,
      weight: 2.5,
      opacity: 0.95,
      fillColor: baseColor,
      fillOpacity: 0.22,
    };
  }

  private refreshLayerStyles(): void {
    if (!this.zonesMap) return;

    for (const [sidStr, layer] of Object.entries(this.siteLayersById)) {
      const sid = Number(sidStr);
      layer.setStyle(this.getSiteStyle(sid));
    }

    const selectedSite = this.selectedSiteId();
    const selectedZone = this.selectedZoneId();
    const highlighted = this.highlightedZoneIds();

    for (const [zidStr, entry] of Object.entries(this.zoneLayersById)) {
      const zid = Number(zidStr);
      entry.layer.setStyle(this.getZoneStyle(zid, entry.color));
      if (
        (selectedSite !== null && highlighted.has(zid)) ||
        selectedZone === zid
      ) {
        if (typeof entry.layer.bringToFront === 'function') {
          entry.layer.bringToFront();
        }
      }
    }
  }

  private renderCicadaSitesOnMap(): void {
    if (!this.zonesMap || !this.cicadaSitesLayerGroup) return;
    this.cicadaSitesLayerGroup.clearLayers();
    this.siteLayersById = {};
    if (!this.showCicadaSitesLayer() || !this.store.cicadaSites().length) return;

    const L = getLeaflet();
    for (const s of this.store.cicadaSites()) {
      if (!s.geom) continue;
      const layer = L.geoJSON(s.geom as GeoJSON.GeoJsonObject, {
        style: () => this.getSiteStyle(s.id_site),
      });

      const meta = [s.type_site, s.id_inpn].filter(Boolean).join(' · ');
      layer.bindTooltip(
        `<strong>${escapeHtml(s.nom_site)}</strong><br/>` +
          `<span style="font-size:11.5px; color:#746F6E;">Cliquer pour surligner le contenu</span>`,
        { sticky: true, direction: 'top' },
      );

      layer.bindPopup(
        `<div class="map-popup-box">` +
          `<strong>Site CICADA #${s.id_site}</strong><br/>` +
          `<span>${escapeHtml(s.nom_site)}</span>` +
          (meta ? `<br/><span style="font-size:12px; color:#746F6E;">${escapeHtml(meta)}</span>` : '') +
          `</div>`,
      );

      layer.on('click', (e: LeafletNS.LeafletMouseEvent) => {
        L.DomEvent.stopPropagation(e);
        this.ngZone.run(() => {
          this.selectSite(s, true);
        });
      });

      layer.on('mouseover', () => {
        if (this.selectedSiteId() !== s.id_site) {
          layer.setStyle({ weight: 3, fillOpacity: this.sitesDisplayMode() === 'zone' ? 0.28 : 0.12 });
        }
      });

      layer.on('mouseout', () => {
        layer.setStyle(this.getSiteStyle(s.id_site));
      });

      layer.addTo(this.cicadaSitesLayerGroup);
      this.siteLayersById[s.id_site] = layer;
    }
  }

  private renderMapLayers(shouldFit: boolean): void {
    if (!this.zonesMap || !this.zonesLayerGroup) return;
    this.renderCicadaSitesOnMap();
    this.zonesLayerGroup.clearLayers();
    this.zoneLayersById = {};

    const L = getLeaflet();
    const list = this.filteredZones();
    list.forEach((z, idx) => {
      if (!z.geom_json) return;
      const color = ZONE_COLORS[idx % ZONE_COLORS.length];
      const layer = L.geoJSON(z.geom_json as GeoJSON.GeoJsonObject, {
        style: () => this.getZoneStyle(z.id_zone, color),
      });
      layer.bindPopup(
        `<div class="map-popup-box">` +
          `<strong>#${z.id_zone} — ${escapeHtml(z.nom_zone)}</strong><br/>` +
          (z.description
            ? `<span style="font-size:12px;">${escapeHtml(z.description)}</span><br/>`
            : '') +
          `<span style="font-size:12px; color:#025359;"><b>${z.nb_dispositions}</b> disposition(s) · <b>${z.textes.length}</b> texte(s)` +
          (z.surface_ha ? ` · <b>${z.surface_ha}</b> ha` : '') +
          `</span>` +
          (z.can_edit && !this.lockedSig() && !z.is_locked
            ? `<div class="map-popup-actions">` +
              `<button type="button" class="map-popup-btn" data-zone-action="edit" data-zone-id="${z.id_zone}">Modifier</button>` +
              `</div>`
            : '') +
          `</div>`,
      );

      layer.on('popupopen', (ev: LeafletNS.PopupEvent) => {
        const container = ev.popup.getElement();
        if (!container) return;
        const editBtn = container.querySelector('[data-zone-action="edit"]');
        editBtn?.addEventListener('click', (clickEv) => {
          clickEv.stopPropagation();
          this.ngZone.run(() => {
            this.zonesMap?.closePopup();
            this.openZoneModal(z);
          });
        });
      });

      layer.on('click', (e: LeafletNS.LeafletMouseEvent) => {
        L.DomEvent.stopPropagation(e);
        this.ngZone.run(() => {
          this.selectedZoneId.set(z.id_zone);
          this.syncPageToZone(z.id_zone);
        });
      });

      layer.addTo(this.zonesLayerGroup!);
      this.zoneLayersById[z.id_zone] = { layer, color };
    });

    this.refreshLayerStyles();

    if (shouldFit) {
      if (this.store.zoneFilterTexteId() && this.zonesLayerGroup.getLayers().length) {
        this.suppressMoveTracking = true;
        this.zonesMap.fitBounds(this.zonesLayerGroup.getBounds().pad(0.18));
        this.hasInitialFit = true;
        setTimeout(() => {
          this.suppressMoveTracking = false;
          this.userHasMoved.set(false);
        }, 150);
      } else {
        this.fitGlobalView();
      }
    }
  }
}
