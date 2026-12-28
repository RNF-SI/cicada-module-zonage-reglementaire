/**
 * Page « Exports » d'un texte réglementaire et de ses zones géographiques.
 * Miroir de `PlanExportsComponent` dans Plans de gestion (CICADA).
 */
import { Component, computed, inject, input, signal } from '@angular/core';

import { Disposition, ExportFormat, Texte, Zone } from '../../../core/models/zonages.models';
import { ApiService } from '../../../core/services/api.service';
import { UiService } from '../../../core/services/ui.service';
import { ZonagesStoreService } from '../../../core/services/zonages-store.service';

export interface ZoneExportItem {
  key: ExportFormat;
  testId: string;
  icon: string;
  label: string;
  hint: string;
  requiresGeometry?: boolean;
}

export interface ZoneExportGroup {
  id: string;
  title: string;
  items: ZoneExportItem[];
}

const ZONE_EXPORT_GROUPS: ZoneExportGroup[] = [
  {
    id: 'carto',
    title: 'Cartographie et zones géographiques',
    items: [
      {
        key: 'geojson',
        testId: 'zonages-export-geojson',
        icon: 'fi-rr-map-marker',
        label: 'Exporter les zones (GeoJSON — QGIS)',
        hint: 'Couche vectorielle en WGS84 (EPSG:4326) avec les géométries des zones et leurs dispositions réglementaires. Prêt à ouvrir dans QGIS.',
        requiresGeometry: true,
      },
      {
        key: 'kml',
        testId: 'zonages-export-kml',
        icon: 'fi-rr-globe',
        label: 'Exporter les zones (KML — Google Earth / SIG)',
        hint: 'Fichier KML 2.2 géoréférencé (polygones, lignes et points) avec infobulles détaillant les dispositions de chaque zone. Compatible Google Earth, QGIS et uMap.',
        requiresGeometry: true,
      },
      {
        key: 'zones-csv',
        testId: 'zonages-export-zones-csv',
        icon: 'fi-rr-table',
        label: 'Exporter le tableau des zones (CSV / Excel)',
        hint: 'Tableau récapitulatif des zones (nom, description, surface en ha, type géométrique, nombre et résumé des dispositions). Séparateur point-virgule UTF-8, lisible dans Excel.',
      },
    ],
  },
  {
    id: 'documents',
    title: 'Documents et dispositions',
    items: [
      {
        key: 'docx',
        testId: 'zonages-export-docx',
        icon: 'fi-rr-file-word',
        label: 'Exporter la fiche de synthèse (Word)',
        hint: 'Document rédigé (Word .docx) : informations du texte, tableau récapitulatif des zones géographiques et détail par zone de toutes les dispositions et exceptions.',
      },
      {
        key: 'csv',
        testId: 'zonages-export-dispositions-csv',
        icon: 'fi-rr-file-spreadsheet',
        label: 'Exporter les dispositions et exceptions (CSV / Excel)',
        hint: 'Tableau complet des dispositions et exceptions (articles, alinéas, activités ZPF, régimes, attributs transversaux, conditions temporelles/quantitatives, zones et verbatims).',
      },
    ],
  },
  {
    id: 'data',
    title: 'Données brutes (Standard ZPF)',
    items: [
      {
        key: 'xlsx',
        testId: 'zonages-export-xlsx',
        icon: 'fi-rr-file-spreadsheet',
        label: 'Exporter les données brutes (Excel)',
        hint: "Classeur Excel (.xlsx) multi-onglets (Lisez-moi, Textes, Zones, Dispositions) contenant l'ensemble des données brutes au format du modèle d'import : directement réimportable dans un autre texte en cours d'intégration.",
      },
    ],
  },
];

@Component({
  selector: 'app-texte-exports',
  standalone: true,
  imports: [],
  templateUrl: './texte-exports.component.html',
})
export class TexteExportsComponent {
  readonly store = inject(ZonagesStoreService);
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);

  readonly texte = input.required<Texte>();
  readonly zones = input<Zone[]>([]);
  readonly dispositions = input<Disposition[]>([]);

  readonly groups: ZoneExportGroup[] = ZONE_EXPORT_GROUPS;

  /** Identifiant de la zone ciblée (null = toutes les zones du texte). */
  readonly selectedZoneId = signal<number | null>(null);

  /** Clés des exports en cours de téléchargement. */
  readonly downloading = signal<ReadonlySet<ExportFormat>>(new Set<ExportFormat>());

  readonly activeSelectedZoneId = computed<number | null>(() => {
    const chosen = this.selectedZoneId();
    if (chosen === null) return null;
    return this.zones().some((z) => z.id_zone === chosen) ? chosen : null;
  });

  readonly selectedZone = computed<Zone | null>(() => {
    const id = this.activeSelectedZoneId();
    if (id === null) return null;
    return this.zones().find((z) => z.id_zone === id) ?? null;
  });

  readonly scopedZones = computed<Zone[]>(() => {
    const sel = this.selectedZone();
    return sel ? [sel] : this.zones();
  });

  readonly hasGeometryInScope = computed<boolean>(() =>
    this.scopedZones().some((z) => Boolean(z.geom_json)),
  );

  readonly scopedDispositionsCount = computed<number>(() => {
    const sel = this.selectedZone();
    if (!sel) return this.dispositions().length;
    return this.dispositions().filter((d) => (d.zone_ids || []).includes(sel.id_zone)).length;
  });

  setSelectedZone(rawValue: string): void {
    const trimmed = (rawValue || '').trim();
    if (!trimmed) {
      this.selectedZoneId.set(null);
      return;
    }
    const parsed = Number(trimmed);
    this.selectedZoneId.set(Number.isFinite(parsed) && parsed > 0 ? parsed : null);
  }

  isDownloading(key: ExportFormat): boolean {
    return this.downloading().has(key);
  }

  isDisabled(item: ZoneExportItem): boolean {
    if (this.isDownloading(item.key)) return true;
    if (item.requiresGeometry && !this.hasGeometryInScope()) return true;
    return false;
  }

  formatSurface(surface: number | null | undefined): string {
    if (surface === null || surface === undefined) return '';
    return `${surface.toLocaleString('fr-FR')} ha`;
  }

  async download(item: ZoneExportItem): Promise<void> {
    if (this.isDisabled(item)) return;
    const t = this.texte();
    const idZone = this.activeSelectedZoneId();
    this.setDownloading(item.key, true);
    try {
      const { blob, filename } = await this.api.downloadExport(item.key, {
        id_texte: t.id_texte,
        id_zone: idZone,
      });
      this.enregistrerFichier(blob, filename);
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : "Le téléchargement de l'export a échoué.";
      this.ui.showToast(msg, true);
    } finally {
      this.setDownloading(item.key, false);
    }
  }

  private setDownloading(key: ExportFormat, active: boolean): void {
    this.downloading.update((current) => {
      const next = new Set(current);
      if (active) {
        next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
  }

  private enregistrerFichier(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
