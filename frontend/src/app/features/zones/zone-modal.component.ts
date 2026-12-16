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

export interface ZoneSavedEvent {
  zone: Zone;
  isEdit: boolean;
}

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
  @Input() scopedTexteId: number | null = null;
  @Output() closed = new EventEmitter<void>();
  @Output() saved = new EventEmitter<ZoneSavedEvent>();

  @ViewChild('editMapContainer') editMapContainer?: ElementRef<HTMLDivElement>;
  @ViewChild('geojsonFileInput') geojsonFileInput?: ElementRef<HTMLInputElement>;

  readonly saving = signal<boolean>(false);
  readonly editMapExpanded = signal<boolean>(false);
  readonly showAdvancedGeojson = signal<boolean>(false);
  readonly errorMessage = signal<string | null>(null);

  nomZone = '';
  description = '';
  geomText = '';
  selectedTexteIds = new Set<number>();
  checkedAssociatedSiteIds = new Set<number>();
  sourceSiteId: number | null = null;
  private lastAutoFilledName = '';

  private editMap: LeafletNS.Map | null = null;
  private refSitesLayerGroup: LeafletNS.FeatureGroup | null = null;
  private refZonesLayerGroup: LeafletNS.FeatureGroup | null = null;
  private editDrawnItems: LeafletNS.FeatureGroup | null = null;

  ngOnInit(): void {
    const z = this.zone;
    const site = !z ? this.prefillSite : null;
    const activeTid = this.scopedTexteId ?? (Number(this.defaultTexteId || 0) || null);

    const editableIds = new Set(this.store.editableTextes().map((t) => t.id_texte));

    if (z) {
      this.nomZone = z.nom_zone;
      this.description = z.description;
      this.geomText = z.geom || '';
      this.sourceSiteId = z.source_site_id ?? null;
      this.selectedTexteIds = new Set((z.texte_ids || []).filter((id) => editableIds.has(id)));
      if (z.source_site_id) {
        this.checkedAssociatedSiteIds = new Set([z.source_site_id]);
      }
    } else if (site) {
      this.nomZone = site.nom_site;
      this.lastAutoFilledName = site.nom_site;
      this.description = `Périmètre issu du site CICADA « ${site.nom_site} »`;
      this.geomText = site.geom ? JSON.stringify(site.geom) : '';
      this.sourceSiteId = site.id_site;
      this.checkedAssociatedSiteIds = new Set([site.id_site]);

      const linkedIds = this.store
        .editableTextes()
        .filter((t) => this.store.getTexteSiteIds(t).includes(site.id_site))
        .map((t) => t.id_texte);
      if (activeTid && editableIds.has(activeTid) && !linkedIds.includes(activeTid)) {
        linkedIds.push(activeTid);
      }
      this.selectedTexteIds = new Set(linkedIds);
    } else {
      this.nomZone = '';
      this.description = '';
      this.geomText = '';
      this.sourceSiteId = null;
      this.checkedAssociatedSiteIds = new Set();
      this.selectedTexteIds = new Set(
        activeTid && editableIds.has(activeTid) ? [activeTid] : [],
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
    return 'Nouvelle zone géographique';
  }

  /** Sites / réserves associés aux textes actuellement cochés (ou au texte courant). */
  get associatedSites(): CicadaSite[] {
    const tids = new Set<number>(this.selectedTexteIds);
    if (this.scopedTexteId !== null) {
      tids.add(this.scopedTexteId);
    }
    const byId = new Map<number, CicadaSite>();
    const textesById = this.store.textesById();
    for (const tid of tids) {
      const texte = textesById[tid];
      if (!texte) continue;
      for (const s of this.store.getTexteSites(texte)) {
        if (!byId.has(s.id_site)) {
          byId.set(s.id_site, s);
        }
      }
    }
    if (this.prefillSite && !byId.has(this.prefillSite.id_site)) {
      byId.set(this.prefillSite.id_site, this.prefillSite);
    }
    return [...byId.values()].sort((a, b) => a.nom_site.localeCompare(b.nom_site, 'fr'));
  }

  get associatedSitesWithGeom(): CicadaSite[] {
    return this.associatedSites.filter((s) => Boolean(s.geom));
  }

  get allAssociatedSitesChecked(): boolean {
    const withGeom = this.associatedSitesWithGeom;
    return withGeom.length > 0 && withGeom.every((s) => this.checkedAssociatedSiteIds.has(s.id_site));
  }

  get someAssociatedSitesChecked(): boolean {
    const withGeom = this.associatedSitesWithGeom;
    const count = withGeom.filter((s) => this.checkedAssociatedSiteIds.has(s.id_site)).length;
    return count > 0 && count < withGeom.length;
  }

  onBackdropClick(event: MouseEvent): void {
    if (event.target === event.currentTarget && !this.editMapExpanded()) {
      this.closed.emit();
    }
  }

  triggerGeometryImport(): void {
    this.geojsonFileInput?.nativeElement.click();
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
    this.renderReferenceLayers();
  }

  isAssociatedSiteChecked(idSite: number): boolean {
    return this.checkedAssociatedSiteIds.has(idSite);
  }

  toggleAssociatedSite(site: CicadaSite, checked: boolean): void {
    if (!site.geom) {
      this.ui.showToast(`Le site « ${site.nom_site} » ne possède pas encore de périmètre cartographié.`, true);
      return;
    }
    if (checked) {
      this.checkedAssociatedSiteIds.add(site.id_site);
    } else {
      this.checkedAssociatedSiteIds.delete(site.id_site);
    }
    this.applyCheckedAssociatedSitesToMap();
  }

  toggleAllAssociatedSites(checked: boolean): void {
    const withGeom = this.associatedSitesWithGeom;
    if (!withGeom.length) return;
    if (checked) {
      this.checkedAssociatedSiteIds = new Set(withGeom.map((s) => s.id_site));
    } else {
      this.checkedAssociatedSiteIds.clear();
    }
    this.applyCheckedAssociatedSitesToMap();
  }

  private applyCheckedAssociatedSitesToMap(): void {
    const selectedSites = this.associatedSitesWithGeom.filter((s) =>
      this.checkedAssociatedSiteIds.has(s.id_site),
    );

    if (selectedSites.length === 0) {
      this.geomText = '';
      this.sourceSiteId = null;
      if (this.nomZone.trim() === this.lastAutoFilledName) {
        this.nomZone = '';
        this.lastAutoFilledName = '';
      }
      this.editDrawnItems?.clearLayers();
      this.recenterEditMap();
      return;
    }

    const geoms = selectedSites
      .map((s) => s.geom)
      .filter((g): g is GeoJSONGeometry => Boolean(g));
    const merged = this.mergeGeometries(geoms);
    this.geomText = JSON.stringify(merged);
    this.sourceSiteId = selectedSites.length === 1 ? selectedSites[0].id_site : null;

    // Pré-remplit le nom si vide ou s'il provenait d'un pré-remplissage automatique précédent
    if (!this.nomZone.trim() || this.nomZone.trim() === this.lastAutoFilledName) {
      const autoName =
        selectedSites.length === 1
          ? `Périmètre complet — ${selectedSites[0].nom_site}`
          : `Périmètre complet — ${selectedSites.map((s) => s.nom_site).join(', ')}`;
      this.nomZone = autoName.slice(0, 250);
      this.lastAutoFilledName = this.nomZone;
    }

    this.syncTextareaToEditMap();
  }

  private mergeGeometries(geoms: GeoJSONGeometry[]): GeoJSONGeometry {
    if (geoms.length === 1) {
      return geoms[0];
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
      return { type: 'MultiPolygon', coordinates: allPolys };
    }
    return { type: 'GeometryCollection', geometries: geoms };
  }

  toggleEditMapExpanded(): void {
    this.editMapExpanded.update((v) => !v);
    setTimeout(() => this.editMap?.invalidateSize(), 120);
  }

  recenterEditMap(): void {
    if (!this.editMap) return;
    const L = getLeaflet();
    const b = L.latLngBounds([]);
    if (this.editDrawnItems && this.editDrawnItems.getLayers().length) {
      b.extend(this.editDrawnItems.getBounds());
    } else {
      // Priorité : recentrer sur les sites associés au texte s'ils ont une géométrie
      const assocGeoms = this.associatedSitesWithGeom;
      if (assocGeoms.length > 0) {
        for (const s of assocGeoms) {
          if (!s.geom) continue;
          const tmp = L.geoJSON(s.geom as GeoJSON.GeoJsonObject);
          const tb = tmp.getBounds();
          if (tb.isValid()) {
            b.extend(tb);
          }
        }
      }
      if (!b.isValid()) {
        if (this.refSitesLayerGroup && this.refSitesLayerGroup.getLayers().length) {
          b.extend(this.refSitesLayerGroup.getBounds());
        }
        if (this.refZonesLayerGroup && this.refZonesLayerGroup.getLayers().length) {
          b.extend(this.refZonesLayerGroup.getBounds());
        }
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
        this.checkedAssociatedSiteIds.clear();
        this.sourceSiteId = null;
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
        this.geomText = JSON.stringify(this.mergeGeometries(geoms));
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
    const assocIds = new Set(this.associatedSites.map((s) => s.id_site));

    for (const s of this.store.cicadaSites()) {
      if (!s.geom) continue;
      const isAssociated = assocIds.has(s.id_site);
      const layer = L.geoJSON(s.geom as GeoJSON.GeoJsonObject, {
        style: isAssociated
          ? {
              color: '#025359',
              weight: 2.5,
              dashArray: '6 5',
              fillColor: '#025359',
              fillOpacity: 0.08,
            }
          : {
              color: '#746F6E',
              weight: 1.5,
              dashArray: '5 5',
              opacity: 0.6,
              fillColor: '#746F6E',
              fillOpacity: 0.03,
            },
      });
      layer.bindTooltip(
        `<strong>${escapeHtml(s.nom_site)}</strong>` +
          (isAssociated ? `<br/><span style="font-size:11px; color:#025359;">Réserve associée au texte — cliquer pour reprendre</span>` : `<br/><span style="font-size:11px;">Cliquer pour reprendre ce périmètre</span>`),
        { sticky: true },
      );
      layer.on('click', (e: LeafletNS.LeafletMouseEvent) => {
        L.DomEvent.stopPropagation(e);
        this.ngZone.run(() => {
          if (isAssociated) {
            this.toggleAssociatedSite(s, !this.isAssociatedSiteChecked(s.id_site));
          } else {
            this.checkedAssociatedSiteIds.clear();
            this.sourceSiteId = s.id_site;
            this.geomText = JSON.stringify(s.geom);
            if (!this.nomZone.trim()) {
              this.nomZone = s.nom_site;
              this.lastAutoFilledName = s.nom_site;
            }
            this.syncTextareaToEditMap();
            this.ui.showToast(`Périmètre de « ${s.nom_site} » repris.`);
          }
        });
      });
      layer.addTo(this.refSitesLayerGroup);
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
        this.checkedAssociatedSiteIds.clear();
        this.sourceSiteId = null;
        this.geomText = JSON.stringify(geom);
        this.syncTextareaToEditMap();
        this.ui.showToast('Géométrie GeoJSON chargée sur la carte.');
      } catch {
        this.ui.showToast('Fichier GeoJSON invalide.', true);
      }
      input.value = '';
    };
    reader.readAsText(file);
  }

  async onSubmit(): Promise<void> {
    this.errorMessage.set(null);
    if (!this.nomZone.trim()) {
      this.errorMessage.set('Veuillez saisir un nom de zone géographique.');
      return;
    }

    const payload: ZonePayload = {
      nom_zone: this.nomZone.trim(),
      description: this.description.trim(),
      geom: this.geomText.trim(),
      texte_ids: [...this.selectedTexteIds],
      source_site_id: this.sourceSiteId,
    };

    this.saving.set(true);
    try {
      const isEdit = Boolean(this.zone);
      const savedZone = this.zone
        ? await this.api.updateZone(this.zone.id_zone, payload)
        : await this.api.createZone(payload);
      this.ui.showToast(
        isEdit ? 'Zone géographique mise à jour.' : 'Zone géographique enregistrée.',
      );
      this.saved.emit({ zone: savedZone, isEdit });
    } catch (err) {
      this.errorMessage.set(
        err instanceof Error ? err.message : 'Erreur lors de la sauvegarde.',
      );
    } finally {
      this.saving.set(false);
    }
  }
}
