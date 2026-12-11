import {
  AfterViewInit,
  Component,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  NgZone,
  OnDestroy,
  OnInit,
  Output,
  ViewChild,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type * as LeafletNS from 'leaflet';

import {
  CicadaSite,
  GeoJSONGeometry,
  Zone,
  ZonePayload,
} from '../../core/models/zonages.models';
import { ApiService } from '../../core/services/api.service';
import { UiService } from '../../core/services/ui.service';
import { ZonagesStoreService } from '../../core/services/zonages-store.service';
import { attachBaseLayers, escapeHtml, getLeaflet } from '../../shared/map-layers';

@Component({
  selector: 'app-zone-modal',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './zone-modal.component.html',
})
export class ZoneModalComponent implements OnInit, AfterViewInit, OnDestroy {
  readonly store = inject(ZonagesStoreService);
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);
  private readonly ngZone = inject(NgZone);

  @Input() zone: Zone | null = null;
  @Input() prefillSite: CicadaSite | null = null;
  @Input() defaultTexteId = '';
  @Output() closed = new EventEmitter<void>();
  @Output() saved = new EventEmitter<void>();

  @ViewChild('editMapContainer') editMapContainer?: ElementRef<HTMLDivElement>;

  readonly saving = signal<boolean>(false);
  readonly editMapExpanded = signal<boolean>(false);
  readonly showSitesRef = signal<boolean>(true);

  nomZone = '';
  description = '';
  geomText = '';
  selectedCicadaSiteId = '';
  selectedTexteIds = new Set<number>();

  private editMap: LeafletNS.Map | null = null;
  private refSitesLayerGroup: LeafletNS.FeatureGroup | null = null;
  private refZonesLayerGroup: LeafletNS.FeatureGroup | null = null;
  private editDrawnItems: LeafletNS.FeatureGroup | null = null;

  ngOnInit(): void {
    const z = this.zone;
    const site = !z ? this.prefillSite : null;

    const editableIds = new Set(this.store.editableTextes().map((t) => t.id_texte));

    if (z) {
      this.nomZone = z.nom_zone;
      this.description = z.description;
      this.geomText = z.geom || '';
      this.selectedCicadaSiteId = '';
      this.selectedTexteIds = new Set((z.texte_ids || []).filter((id) => editableIds.has(id)));
    } else if (site) {
      this.nomZone = site.nom_site;
      this.description = `Périmètre issu du site CICADA « ${site.nom_site} »`;
      this.geomText = site.geom ? JSON.stringify(site.geom) : '';
      this.selectedCicadaSiteId = String(site.id_site);

      const linkedIds = this.store
        .editableTextes()
        .filter((t) => t.id_site === site.id_site)
        .map((t) => t.id_texte);
      const activeFilterTid = Number(this.defaultTexteId || 0);
      if (activeFilterTid && editableIds.has(activeFilterTid) && !linkedIds.includes(activeFilterTid)) {
        linkedIds.push(activeFilterTid);
      }
      this.selectedTexteIds = new Set(linkedIds);
    } else {
      this.nomZone = '';
      this.description = '';
      this.geomText = '';
      this.selectedCicadaSiteId = '';
      const activeFilterTid = Number(this.defaultTexteId || 0);
      this.selectedTexteIds = new Set(
        activeFilterTid && editableIds.has(activeFilterTid) ? [activeFilterTid] : [],
      );
    }
  }

  ngAfterViewInit(): void {
    setTimeout(() => this.initEditMap(), 60);
  }

  ngOnDestroy(): void {
    if (this.editMap) {
      this.editMap.remove();
      this.editMap = null;
      this.editDrawnItems = null;
      this.refSitesLayerGroup = null;
      this.refZonesLayerGroup = null;
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.editMapExpanded()) {
      this.toggleEditMapExpanded();
      return;
    }
    this.closed.emit();
  }

  get modalTitle(): string {
    if (this.zone) return `Modifier la zone #${this.zone.id_zone}`;
    if (this.prefillSite) return `Nouvelle zone — ${this.prefillSite.nom_site}`;
    return 'Nouvelle zone géographique (2_Zone)';
  }

  onBackdropClick(event: MouseEvent): void {
    if (event.target === event.currentTarget && !this.editMapExpanded()) {
      this.closed.emit();
    }
  }

  isTexteChecked(idTexte: number): boolean {
    return this.selectedTexteIds.has(idTexte);
  }

  toggleTexte(idTexte: number, checked: boolean): void {
    if (checked) {
      this.selectedTexteIds.add(idTexte);
    } else {
      this.selectedTexteIds.delete(idTexte);
    }
  }

  toggleEditMapExpanded(): void {
    this.editMapExpanded.update((v) => !v);
    setTimeout(() => this.editMap?.invalidateSize(), 120);
  }

  toggleSitesRef(show: boolean): void {
    this.showSitesRef.set(show);
    this.renderReferenceLayers();
  }

  recenterEditMap(): void {
    if (!this.editMap) return;
    const L = getLeaflet();
    const b = L.latLngBounds([]);
    if (this.editDrawnItems && this.editDrawnItems.getLayers().length) {
      b.extend(this.editDrawnItems.getBounds());
    } else {
      if (this.refSitesLayerGroup && this.refSitesLayerGroup.getLayers().length) {
        b.extend(this.refSitesLayerGroup.getBounds());
      }
      if (this.refZonesLayerGroup && this.refZonesLayerGroup.getLayers().length) {
        b.extend(this.refZonesLayerGroup.getBounds());
      }
    }
    if (b.isValid()) {
      this.editMap.fitBounds(b.pad(0.2));
    }
  }

  private initEditMap(): void {
    const el = this.editMapContainer?.nativeElement;
    if (!el || this.editMap) return;

    const L = getLeaflet();
    this.editMap = L.map(el).setView([43.52, 4.58], 10);
    attachBaseLayers(this.editMap, 'bottomleft');

    this.refSitesLayerGroup = L.featureGroup().addTo(this.editMap);
    this.refZonesLayerGroup = L.featureGroup().addTo(this.editMap);
    this.editDrawnItems = new L.FeatureGroup();
    this.editMap.addLayer(this.editDrawnItems);

    const drawControl = new L.Control.Draw({
      edit: { featureGroup: this.editDrawnItems },
      draw: {
        polygon: { allowIntersection: false },
        rectangle: true,
        polyline: true,
        marker: true,
        circle: false,
        circlemarker: false,
      },
    });
    this.editMap.addControl(drawControl);

    const syncFromDrawn = (): void => {
      this.ngZone.run(() => {
        const layers = this.editDrawnItems?.getLayers() ?? [];
        if (!layers.length) {
          this.geomText = '';
          return;
        }
        const geoms = layers.map(
          (l) =>
            (l as LeafletNS.Layer & { toGeoJSON: () => { geometry: GeoJSONGeometry } }).toGeoJSON()
              .geometry,
        );
        if (geoms.length === 1) {
          this.geomText = JSON.stringify(geoms[0]);
          return;
        }
        if (geoms.every((g) => g.type === 'Polygon' || g.type === 'MultiPolygon')) {
          const allPolys: unknown[] = [];
          for (const g of geoms) {
            if (g.type === 'Polygon') {
              allPolys.push(g.coordinates);
            } else if (g.type === 'MultiPolygon' && Array.isArray(g.coordinates)) {
              allPolys.push(...g.coordinates);
            }
          }
          this.geomText = JSON.stringify({ type: 'MultiPolygon', coordinates: allPolys });
        } else {
          this.geomText = JSON.stringify(geoms[0]);
        }
      });
    };

    this.editMap.on(L.Draw.Event.CREATED, (ev: unknown) => {
      const drawEv = ev as { layer: LeafletNS.Layer };
      this.editDrawnItems?.clearLayers();
      this.editDrawnItems?.addLayer(drawEv.layer);
      syncFromDrawn();
    });
    this.editMap.on(L.Draw.Event.EDITED, syncFromDrawn);
    this.editMap.on(L.Draw.Event.DELETED, syncFromDrawn);

    this.renderReferenceLayers();
    this.editMap.invalidateSize();
    if (this.geomText.trim()) {
      this.syncTextareaToEditMap();
    } else {
      this.recenterEditMap();
    }
  }

  private renderReferenceLayers(): void {
    if (!this.editMap || !this.refSitesLayerGroup || !this.refZonesLayerGroup) return;
    this.refSitesLayerGroup.clearLayers();
    this.refZonesLayerGroup.clearLayers();

    const L = getLeaflet();

    if (this.showSitesRef()) {
      for (const s of this.store.cicadaSites()) {
        if (!s.geom) continue;
        const layer = L.geoJSON(s.geom as GeoJSON.GeoJsonObject, {
          style: {
            color: '#025359',
            weight: 2,
            dashArray: '6 5',
            fillColor: '#025359',
            fillOpacity: 0.05,
          },
        });
        layer.bindTooltip(
          `<strong>${escapeHtml(s.nom_site)}</strong><br/>` +
            `<span style="font-size:11px;">Cliquer pour reprendre ce périmètre</span>`,
          { sticky: true },
        );
        layer.on('click', (e: LeafletNS.LeafletMouseEvent) => {
          L.DomEvent.stopPropagation(e);
          this.ngZone.run(() => {
            this.selectedCicadaSiteId = String(s.id_site);
            this.importCicadaSiteGeometry();
          });
        });
        layer.addTo(this.refSitesLayerGroup);
      }
    }

    const currentZoneId = this.zone?.id_zone ?? null;
    for (const z of this.store.zones()) {
      if (!z.geom_json || z.id_zone === currentZoneId) continue;
      L.geoJSON(z.geom_json as GeoJSON.GeoJsonObject, {
        interactive: false,
        style: {
          color: '#746F6E',
          weight: 1.5,
          dashArray: '3 4',
          fillColor: '#746F6E',
          fillOpacity: 0.08,
        },
      }).addTo(this.refZonesLayerGroup);
    }
  }

  syncTextareaToEditMap(): void {
    if (!this.editMap) {
      this.initEditMap();
    }
    if (!this.editMap || !this.editDrawnItems) return;

    this.editDrawnItems.clearLayers();
    const raw = this.geomText.trim();
    if (!raw) return;

    try {
      const L = getLeaflet();
      let obj = JSON.parse(raw) as {
        type?: string;
        geometry?: unknown;
        features?: Array<{ geometry?: unknown }>;
      };
      if (obj.type === 'Feature' && obj.geometry) {
        obj = obj.geometry as typeof obj;
      } else if (obj.type === 'FeatureCollection' && obj.features?.[0]?.geometry) {
        obj = obj.features[0].geometry as typeof obj;
      }
      const layer = L.geoJSON(obj as GeoJSON.GeoJsonObject, {
        style: {
          color: '#025359',
          weight: 2.5,
          fillColor: '#025359',
          fillOpacity: 0.25,
        },
      });
      layer.eachLayer((l) => this.editDrawnItems?.addLayer(l));
      if (this.editDrawnItems.getLayers().length) {
        const b = this.editDrawnItems.getBounds();
        if (b.isValid()) {
          this.editMap.fitBounds(b.pad(0.25));
        }
      }
    } catch {
      this.ui.showToast('GeoJSON invalide : vérifiez la syntaxe JSON.', true);
    }
  }

  importCicadaSiteGeometry(): void {
    const sid = Number(this.selectedCicadaSiteId || 0);
    if (!sid) {
      this.ui.showToast('Choisissez un site CICADA dans la liste.', true);
      return;
    }
    const site = this.store.cicadaSitesById()[sid];
    if (!site || !site.geom) {
      this.ui.showToast('Ce site CICADA ne possède pas de géométrie.', true);
      return;
    }
    this.geomText = JSON.stringify(site.geom);
    if (!this.nomZone.trim()) {
      this.nomZone = site.nom_site;
    }
    this.syncTextareaToEditMap();
    this.ui.showToast(`Périmètre de « ${site.nom_site} » copié.`);
  }

  onGeojsonFileUpload(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      try {
        const obj = JSON.parse(String(reader.result || '')) as {
          type?: string;
          geometry?: unknown;
          features?: Array<{ geometry?: unknown }>;
        };
        let geom: unknown = obj;
        if (obj.type === 'Feature' && obj.geometry) {
          geom = obj.geometry;
        } else if (obj.type === 'FeatureCollection' && obj.features?.[0]?.geometry) {
          geom = obj.features[0].geometry;
        }
        this.geomText = JSON.stringify(geom);
        this.syncTextareaToEditMap();
        this.ui.showToast('Géométrie GeoJSON chargée sur la carte.');
      } catch {
        this.ui.showToast('Fichier GeoJSON invalide.', true);
      }
    };
    reader.readAsText(file);
  }

  async onSubmit(): Promise<void> {
    if (!this.nomZone.trim()) {
      this.ui.showToast('Veuillez saisir un nom de zone.', true);
      return;
    }

    const payload: ZonePayload = {
      nom_zone: this.nomZone.trim(),
      description: this.description.trim(),
      geom: this.geomText.trim(),
      texte_ids: [...this.selectedTexteIds],
    };

    this.saving.set(true);
    try {
      if (this.zone) {
        await this.api.updateZone(this.zone.id_zone, payload);
      } else {
        await this.api.createZone(payload);
      }
      this.ui.showToast(
        this.zone ? 'Zone géographique mise à jour.' : 'Zone géographique enregistrée.',
      );
      this.saved.emit();
    } catch (err) {
      this.ui.showToast(err instanceof Error ? err.message : 'Erreur lors de la sauvegarde.', true);
    } finally {
      this.saving.set(false);
    }
  }
}
