import {
  Component,
  ElementRef,
  HostListener,
  Input,
  OnDestroy,
  ViewChild,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import type * as LeafletNS from 'leaflet';

import { CicadaSite, Disposition, Texte, Zone } from '../../../core/models/zonages.models';
import { UiService } from '../../../core/services/ui.service';
import { ZONE_COLORS, ZonagesStoreService } from '../../../core/services/zonages-store.service';
import { PorteesDisplayComponent } from '../../../shared/components/disposition-logic/portees-display.component';
import { TagBadgeComponent } from '../../../shared/components/tag-badge/tag-badge.component';
import { TexteLifecycleTimelineComponent } from '../../../shared/components/texte-lifecycle-timeline/texte-lifecycle-timeline.component';
import { attachBaseLayers, escapeHtml, getLeaflet } from '../../../shared/map-layers';
import { DispositionsTabComponent } from '../../dispositions/dispositions-tab.component';
import { ZonesTabComponent } from '../../zones/zones-tab.component';
import { TexteFormComponent } from '../texte-form.component';
import { TexteArborescenceComponent } from './texte-arborescence.component';
import { TexteExportsComponent } from './texte-exports.component';
import { TexteSettingsComponent } from './texte-settings.component';
import { TexteSidebarComponent } from './texte-sidebar.component';

interface SyntheseDispositionGroup {
  root: Disposition;
  kids: Disposition[];
}

@Component({
  selector: 'app-texte-detail',
  standalone: true,
  imports: [
    TagBadgeComponent,
    PorteesDisplayComponent,
    TexteLifecycleTimelineComponent,
    TexteSidebarComponent,
    TexteArborescenceComponent,
    TexteExportsComponent,
    TexteSettingsComponent,
    TexteFormComponent,
    ZonesTabComponent,
    DispositionsTabComponent,
  ],
  templateUrl: './texte-detail.component.html',
})
export class TexteDetailComponent implements OnDestroy {
  readonly store = inject(ZonagesStoreService);
  readonly ui = inject(UiService);

  @Input() moduleTitle = 'Zonages réglementaires';

  @ViewChild('detailExportDropdown') detailExportDropdown?: ElementRef<HTMLElement>;
  @ViewChild('overviewMiniMap') overviewMiniMap?: ElementRef<HTMLDivElement>;

  readonly exportMenuOpen = signal<boolean>(false);
  readonly filiationAccordionOpen = signal<boolean>(true);
  readonly zonesAccordionOpen = signal<boolean>(true);
  readonly dispsAccordionOpen = signal<boolean>(true);
  readonly legalAccordionOpen = signal<boolean>(false);

  private miniMap: LeafletNS.Map | null = null;
  private miniMapLayers: LeafletNS.FeatureGroup | null = null;

  readonly texte = computed<Texte | null>(() => this.store.selectedTexte());

  readonly isLocked = computed<boolean>(() => this.store.isTexteLocked(this.texte()));

  readonly canValidate = computed<boolean>(() => this.store.canValidateTexte(this.texte()));

  readonly validationBlockerMessage = computed<string | null>(() =>
    this.store.getTexteValidationBlockerMessage(this.texte()),
  );

  readonly linkedSites = computed<CicadaSite[]>(() => {
    const t = this.texte();
    if (!t) return [];
    return this.store.getTexteSites(t);
  });

  readonly linkedSite = computed<CicadaSite | null>(() => this.linkedSites()[0] ?? null);

  readonly modifiedTexte = computed<Texte | null>(() => {
    const t = this.texte();
    if (!t?.id_texte_modifie) return null;
    return this.store.textesById()[t.id_texte_modifie] ?? null;
  });

  readonly succeedingTextes = computed<Texte[]>(() => {
    const t = this.texte();
    if (!t) return [];
    return this.store
      .textes()
      .filter((other) => other.id_texte_modifie === t.id_texte && other.id_texte !== t.id_texte);
  });

  readonly hasFiliationLinks = computed<boolean>(
    () => Boolean(this.modifiedTexte()) || this.succeedingTextes().length > 0,
  );

  readonly texteZones = computed<Zone[]>(() => {
    const t = this.texte();
    if (!t) return [];
    return this.store.zones().filter((z) => (z.texte_ids || []).includes(t.id_texte));
  });

  readonly texteDispositions = computed<Disposition[]>(() => {
    const t = this.texte();
    if (!t) return [];
    return this.store.dispositions().filter((d) => d.id_texte === t.id_texte);
  });

  readonly dispositionGroups = computed<SyntheseDispositionGroup[]>(() => {
    const list = this.texteDispositions();
    const byId: Record<number, Disposition> = {};
    for (const d of list) {
      byId[d.id_disposition] = d;
    }
    const childrenMap: Record<number, Disposition[]> = {};
    const roots: Disposition[] = [];
    for (const d of list) {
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
  });

  readonly exceptionsCount = computed<number>(
    () => this.texteDispositions().filter((d) => Boolean(d.id_disposition_parente)).length,
  );

  readonly totalSurfaceHa = computed<number | null>(() => {
    const zones = this.texteZones();
    const withSurf = zones.filter((z) => typeof z.surface_ha === 'number');
    if (!withSurf.length) return null;
    const sum = withSurf.reduce((acc, z) => acc + (z.surface_ha || 0), 0);
    return Math.round(sum * 100) / 100;
  });

  readonly hasMiniMapFeatures = computed<boolean>(() => {
    const hasZoneGeom = this.texteZones().some((z) => Boolean(z.geom_json));
    const hasSiteGeom = this.linkedSites().some((s) => Boolean(s.geom));
    return hasZoneGeom || hasSiteGeom;
  });

  readonly sectionBreadcrumbLabel = computed<string | null>(() => {
    switch (this.store.texteDetailSection()) {
      case 'zones':
        return 'Zones géographiques';
      case 'dispositions':
        return 'Dispositions & Exceptions';
      case 'arborescence':
        return "Tableau d'arborescence";
      case 'edit-texte':
        return 'Modification du texte';
      case 'exports':
        return 'Exports';
      case 'settings':
        return 'Paramètres';
      default:
        return null;
    }
  });

  constructor() {
    effect(() => {
      const section = this.store.texteDetailSection();
      const t = this.texte();
      const _zones = this.texteZones();
      const _sites = this.linkedSites();
      void _zones;
      void _sites;

      if (section === 'overview' && t) {
        setTimeout(() => this.renderMiniMap(), 80);
      } else {
        this.destroyMiniMap();
      }
    });
  }

  ngOnDestroy(): void {
    this.destroyMiniMap();
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    if (
      this.exportMenuOpen() &&
      this.detailExportDropdown &&
      !this.detailExportDropdown.nativeElement.contains(event.target as Node)
    ) {
      this.exportMenuOpen.set(false);
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.exportMenuOpen.set(false);
  }

  toggleExportMenu(event: MouseEvent): void {
    event.stopPropagation();
    this.exportMenuOpen.update((v) => !v);
  }

  zoneColorAt(index: number): string {
    return ZONE_COLORS[index % ZONE_COLORS.length];
  }

  formatSurface(surface: number | null | undefined): string {
    if (surface === null || surface === undefined) return '—';
    return `${surface.toLocaleString('fr-FR')} ha`;
  }

  documentUrl(filename: string): string {
    return `./api/documents/${encodeURIComponent(filename)}`;
  }

  exportUrl(format: 'xlsx' | 'csv' | 'geojson', idTexte: number): string {
    return `./api/export/${format}?id_texte=${idTexte}`;
  }

  openExportsSection(): void {
    this.exportMenuOpen.set(false);
    this.store.switchTexteSection('exports');
  }

  openAddZone(): void {
    const t = this.texte();
    if (!t || this.isLocked()) return;
    this.store.openTexteDetail(t.id_texte, 'zones', { autoCreateZone: true });
  }

  openAddDisposition(): void {
    const t = this.texte();
    if (!t || this.isLocked()) return;
    this.store.openTexteDetail(t.id_texte, 'dispositions', { autoCreateDispZoneId: null });
  }

  openZoneInDetail(zone: Zone): void {
    this.store.switchTexteSection('zones', zone.id_zone);
  }

  openDispositionInDetail(disposition: Disposition): void {
    this.store.switchTexteSection('dispositions', null, disposition.id_disposition);
  }

  openModifiedTexte(idTexte: number): void {
    this.store.openTexteDetail(idTexte, 'overview');
  }

  async onTexteUpdated(ev?: { texte: Texte; openZones: boolean }): Promise<void> {
    await this.store.refreshAllData();
    if (ev?.openZones) {
      this.store.switchTexteSection('zones');
    } else {
      this.store.switchTexteSection('overview');
    }
  }

  private destroyMiniMap(): void {
    if (this.miniMap) {
      this.miniMap.remove();
      this.miniMap = null;
      this.miniMapLayers = null;
    }
  }

  private renderMiniMap(): void {
    const el = this.overviewMiniMap?.nativeElement;
    if (!el) return;

    const L = getLeaflet();
    if (!this.miniMap) {
      this.miniMap = L.map(el, {
        zoomControl: true,
        attributionControl: false,
      }).setView([43.52, 4.58], 10);
      attachBaseLayers(this.miniMap, 'bottomleft');
      this.miniMapLayers = L.featureGroup().addTo(this.miniMap);
    }

    if (!this.miniMapLayers) return;
    this.miniMapLayers.clearLayers();

    for (const site of this.linkedSites()) {
      if (!site.geom) continue;
      L.geoJSON(site.geom as GeoJSON.GeoJsonObject, {
        style: {
          color: '#746F6E',
          weight: 2,
          dashArray: '6 5',
          fillColor: '#025359',
          fillOpacity: 0.06,
        },
      })
        .bindTooltip(escapeHtml(site.nom_site), { sticky: true })
        .addTo(this.miniMapLayers);
    }

    this.texteZones().forEach((z, idx) => {
      if (!z.geom_json) return;
      const color = this.zoneColorAt(idx);
      L.geoJSON(z.geom_json as GeoJSON.GeoJsonObject, {
        style: {
          color,
          weight: 2.5,
          opacity: 0.95,
          fillColor: color,
          fillOpacity: 0.25,
        },
      })
        .bindTooltip(`<strong>${escapeHtml(z.nom_zone)}</strong>`, { sticky: true })
        .addTo(this.miniMapLayers!);
    });

    this.miniMap.invalidateSize();
    if (this.miniMapLayers.getLayers().length > 0) {
      const b = this.miniMapLayers.getBounds();
      if (b.isValid()) {
        this.miniMap.fitBounds(b.pad(0.18));
      }
    }
  }
}
