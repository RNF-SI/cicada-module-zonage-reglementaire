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

import { Zone, ZonePayload } from '../../core/models/zonages.models';
import { ApiService } from '../../core/services/api.service';
import { UiService } from '../../core/services/ui.service';
import { ZonagesStoreService } from '../../core/services/zonages-store.service';
import { attachBaseLayers, getLeaflet } from '../../shared/map-layers';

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
  @Input() defaultTexteId = '';
  @Output() closed = new EventEmitter<void>();
  @Output() saved = new EventEmitter<void>();

  @ViewChild('editMapContainer') editMapContainer?: ElementRef<HTMLDivElement>;

  readonly saving = signal<boolean>(false);

  nomZone = '';
  description = '';
  geomText = '';
  selectedCicadaSiteId = '';
  selectedTexteIds = new Set<number>();

  private editMap: LeafletNS.Map | null = null;
  private editDrawnItems: LeafletNS.FeatureGroup | null = null;

  ngOnInit(): void {
    const z = this.zone;
    this.nomZone = z ? z.nom_zone : '';
    this.description = z ? z.description : '';
    this.geomText = z?.geom ? z.geom : '';
    this.selectedCicadaSiteId = '';

    const activeFilterTid = Number(this.defaultTexteId || 0);
    const linked = z ? z.texte_ids : activeFilterTid ? [activeFilterTid] : [];
    this.selectedTexteIds = new Set(linked);
  }

  ngAfterViewInit(): void {
    setTimeout(() => this.initEditMap(), 60);
  }

  ngOnDestroy(): void {
    if (this.editMap) {
      this.editMap.remove();
      this.editMap = null;
      this.editDrawnItems = null;
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.closed.emit();
  }

  get modalTitle(): string {
    return this.zone
      ? `Modifier la zone #${this.zone.id_zone}`
      : 'Nouvelle zone géographique (2_Zone)';
  }

  onBackdropClick(event: MouseEvent): void {
    if (event.target === event.currentTarget) {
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

  private initEditMap(): void {
    const el = this.editMapContainer?.nativeElement;
    if (!el || this.editMap) return;

    const L = getLeaflet();
    this.editMap = L.map(el).setView([43.52, 4.58], 10);
    attachBaseLayers(this.editMap);

    this.editDrawnItems = new L.FeatureGroup();
    this.editMap.addLayer(this.editDrawnItems);

    const drawControl = new L.Control.Draw({
      edit: { featureGroup: this.editDrawnItems },
      draw: {
        polygon: true,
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
        const first = layers[0] as LeafletNS.Layer & { toGeoJSON: () => { geometry: unknown } };
        const gj = first.toGeoJSON();
        this.geomText = JSON.stringify(gj.geometry);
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

    this.editMap.invalidateSize();
    if (this.geomText.trim()) {
      this.syncTextareaToEditMap();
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
      const layer = L.geoJSON(obj as GeoJSON.GeoJsonObject);
      layer.eachLayer((l) => this.editDrawnItems?.addLayer(l));
      if (this.editDrawnItems.getLayers().length) {
        this.editMap.fitBounds(this.editDrawnItems.getBounds().pad(0.25));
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
      this.nomZone = `Périmètre — ${site.nom_site}`;
    }
    this.syncTextareaToEditMap();
    this.ui.showToast(`Géométrie du site CICADA « ${site.nom_site} » copiée dans le formulaire.`);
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
