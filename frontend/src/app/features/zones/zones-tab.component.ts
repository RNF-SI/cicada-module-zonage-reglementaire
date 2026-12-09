import {
  Component,
  ElementRef,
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

import { Zone } from '../../core/models/zonages.models';
import { ApiService } from '../../core/services/api.service';
import { UiService } from '../../core/services/ui.service';
import { ZONE_COLORS, ZonagesStoreService } from '../../core/services/zonages-store.service';
import { attachBaseLayers, escapeHtml, getLeaflet } from '../../shared/map-layers';
import { ZoneModalComponent } from './zone-modal.component';

@Component({
  selector: 'app-zones-tab',
  standalone: true,
  imports: [FormsModule, ZoneModalComponent],
  templateUrl: './zones-tab.component.html',
})
export class ZonesTabComponent implements OnDestroy {
  readonly store = inject(ZonagesStoreService);
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);
  private readonly ngZone = inject(NgZone);

  @ViewChild('zonesMapContainer') zonesMapContainer?: ElementRef<HTMLDivElement>;

  readonly showCicadaSitesLayer = signal<boolean>(true);
  readonly selectedZoneId = signal<number | null>(null);
  readonly modalOpen = signal<boolean>(false);
  readonly editingZone = signal<Zone | null>(null);

  private zonesMap: LeafletNS.Map | null = null;
  private zonesLayerGroup: LeafletNS.FeatureGroup | null = null;
  private cicadaSitesLayerGroup: LeafletNS.FeatureGroup | null = null;
  private zoneLayersById: Record<number, LeafletNS.GeoJSON> = {};

  readonly filteredZones = computed<Zone[]>(() => {
    const tid = this.store.zoneFilterTexteId();
    const list = this.store.zones();
    if (!tid) return list;
    const numericTid = Number(tid);
    return list.filter((z) => (z.texte_ids || []).includes(numericTid));
  });

  readonly cicadaSitesLayerLabel = computed<string>(() => {
    if (this.store.cicadaBridgeAvailable() && this.store.cicadaSites().length > 0) {
      return `${this.store.cicadaSitesWithGeom().length} périmètre(s) CICADA disponibles`;
    }
    if (this.store.cicadaBridgeAvailable()) {
      return "Connecté à CICADA (0 site dans l'instance)";
    }
    return 'Connectez le module via CICADA pour superposer les sites.';
  });

  readonly showLockedNotice = computed<boolean>(() => {
    if (this.store.access().has_global_access) return false;
    return (
      this.store.lockedZonesCount() > 0 &&
      (this.store.otherTextes().length > 0 || this.store.pendingTexteRequests().length > 0)
    );
  });

  constructor() {
    effect(() => {
      const trigger = this.store.createTrigger();
      if (trigger && trigger.tab === 'zones') {
        this.openZoneModal(null);
      }
    });

    effect(() => {
      const isZonesTab = this.store.activeTab() === 'zones';
      // Lire les signaux réactifs pour déclencher le re-rendu cartographique
      const _zones = this.filteredZones();
      const _sites = this.store.cicadaSites();
      const _showSites = this.showCicadaSitesLayer();
      void _zones;
      void _sites;
      void _showSites;

      if (isZonesTab) {
        setTimeout(() => {
          this.ensureZonesMap();
          this.zonesMap?.invalidateSize();
          this.renderZonesOnMap();
        }, 60);
      }
    });
  }

  ngOnDestroy(): void {
    if (this.zonesMap) {
      this.zonesMap.remove();
      this.zonesMap = null;
      this.zonesLayerGroup = null;
      this.cicadaSitesLayerGroup = null;
      this.zoneLayersById = {};
    }
  }

  zoneColor(index: number): string {
    return ZONE_COLORS[index % ZONE_COLORS.length];
  }

  selectZone(zone: Zone): void {
    this.selectedZoneId.set(zone.id_zone);
    const layer = this.zoneLayersById[zone.id_zone];
    if (layer && this.zonesMap) {
      if (typeof layer.getBounds === 'function') {
        this.zonesMap.fitBounds(layer.getBounds().pad(0.25));
      }
      layer.openPopup();
    }
  }

  openZoneModal(zone: Zone | null): void {
    this.editingZone.set(zone);
    this.modalOpen.set(true);
  }

  closeZoneModal(): void {
    this.modalOpen.set(false);
    this.editingZone.set(null);
  }

  async onZoneSaved(): Promise<void> {
    this.closeZoneModal();
    await this.store.refreshAllData();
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
      await this.store.refreshAllData();
      this.ui.showToast('Zone supprimée.');
    } catch (err) {
      this.ui.showToast(err instanceof Error ? err.message : 'Erreur lors de la suppression.', true);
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
  }

  private renderCicadaSitesOnMap(): void {
    if (!this.zonesMap || !this.cicadaSitesLayerGroup) return;
    this.cicadaSitesLayerGroup.clearLayers();
    if (!this.showCicadaSitesLayer() || !this.store.cicadaSites().length) return;

    const L = getLeaflet();
    for (const s of this.store.cicadaSites()) {
      if (!s.geom) continue;
      const layer = L.geoJSON(s.geom as GeoJSON.GeoJsonObject, {
        style: {
          color: '#746F6E',
          weight: 2,
          dashArray: '6 5',
          fillColor: '#025359',
          fillOpacity: 0.06,
        },
      });
      layer.bindPopup(
        `<strong>Site CICADA #${s.id_site} (lecture seule)</strong><br/>` +
          `${escapeHtml(s.nom_site)}<br/>` +
          `<span style="font-size:12px; color:#746F6E;">${escapeHtml([s.type_site, s.id_inpn].filter(Boolean).join(' · '))}</span>`,
      );
      layer.addTo(this.cicadaSitesLayerGroup);
    }
  }

  private renderZonesOnMap(): void {
    if (!this.zonesMap || !this.zonesLayerGroup) return;
    this.renderCicadaSitesOnMap();
    this.zonesLayerGroup.clearLayers();
    this.zoneLayersById = {};

    const L = getLeaflet();
    const list = this.filteredZones();
    list.forEach((z, idx) => {
      if (!z.geom_json) return;
      const color = this.zoneColor(idx);
      const layer = L.geoJSON(z.geom_json as GeoJSON.GeoJsonObject, {
        style: { color, weight: 2.5, fillColor: color, fillOpacity: 0.22 },
      });
      layer.bindPopup(
        `<strong>#${z.id_zone} — ${escapeHtml(z.nom_zone)}</strong><br/>` +
          `<span style="font-size:12px;">${escapeHtml(z.description || '')}</span><br/>` +
          `<span style="font-size:12px; color:#025359;"><b>${z.nb_dispositions}</b> disposition(s) · <b>${z.textes.length}</b> texte(s)</span>`,
      );
      layer.on('click', () => {
        this.ngZone.run(() => {
          this.selectedZoneId.set(z.id_zone);
        });
      });
      layer.addTo(this.zonesLayerGroup!);
      this.zoneLayersById[z.id_zone] = layer;
    });

    if (this.zonesLayerGroup.getLayers().length) {
      this.zonesMap.fitBounds(this.zonesLayerGroup.getBounds().pad(0.18));
    }
  }
}
