import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import {
  AccessCatalogResponse,
  CicadaBridgeResponse,
  CicadaPlan,
  CicadaSite,
  Disposition,
  DispositionPayload,
  ExportFormat,
  ImportExecuteResult,
  ImportMode,
  ImportParsedData,
  ImportSchemaResponse,
  ImportValidationReport,
  ModuleContext,
  ReferentielPayload,
  Texte,
  TextePayload,
  Zone,
  ZonePayload,
} from '../models/zonages.models';
import { getCicadaHostOrigin } from '../utils/cicada-host';

@Injectable({ providedIn: 'root' })
export class ApiService {
  private readonly http = inject(HttpClient);

  private handleError(err: unknown): never {
    if (err instanceof HttpErrorResponse) {
      if (err.status === 401 && window.parent && window.parent !== window) {
        try {
          window.parent.postMessage(
            { type: 'cicada:module:session-expired' },
            getCicadaHostOrigin(),
          );
        } catch {
          // Ignore postMessage errors outside host origin
        }
      }
      const detail =
        typeof err.error === 'object' && err.error && 'detail' in err.error
          ? String((err.error as { detail?: unknown }).detail || '')
          : '';
      throw new Error(detail || `Erreur HTTP ${err.status}`);
    }
    if (err instanceof Error) {
      throw err;
    }
    throw new Error('Erreur réseau inattendue.');
  }

  private async get<T>(url: string): Promise<T> {
    try {
      return await firstValueFrom(
        this.http.get<T>(url, { withCredentials: true }),
      );
    } catch (err) {
      this.handleError(err);
    }
  }

  private async post<T>(url: string, body: unknown): Promise<T> {
    try {
      return await firstValueFrom(
        this.http.post<T>(url, body, { withCredentials: true }),
      );
    } catch (err) {
      this.handleError(err);
    }
  }

  private async put<T>(url: string, body: unknown): Promise<T> {
    try {
      return await firstValueFrom(
        this.http.put<T>(url, body, { withCredentials: true }),
      );
    } catch (err) {
      this.handleError(err);
    }
  }

  private async delete(url: string): Promise<void> {
    try {
      await firstValueFrom(
        this.http.delete(url, { withCredentials: true }),
      );
    } catch (err) {
      this.handleError(err);
    }
  }

  getContext(): Promise<ModuleContext> {
    return this.get<ModuleContext>('./api/context');
  }

  getReferentiel(): Promise<ReferentielPayload> {
    return this.get<ReferentielPayload>('./api/referentiel');
  }

  getCicadaSites(): Promise<CicadaBridgeResponse<CicadaSite>> {
    return this.get<CicadaBridgeResponse<CicadaSite>>('./api/cicada/sites');
  }

  getCicadaPlans(): Promise<CicadaBridgeResponse<CicadaPlan>> {
    return this.get<CicadaBridgeResponse<CicadaPlan>>('./api/cicada/plans');
  }

  getTextes(): Promise<{ items: Texte[] }> {
    return this.get<{ items: Texte[] }>('./api/textes');
  }

  createTexte(payload: TextePayload): Promise<Texte> {
    return this.post<Texte>('./api/textes', payload);
  }

  updateTexte(id: number, payload: TextePayload): Promise<Texte> {
    return this.put<Texte>(`./api/textes/${id}`, payload);
  }

  validateTexte(id: number): Promise<Texte> {
    return this.post<Texte>(`./api/textes/${id}/validate`, {});
  }

  unvalidateTexte(id: number): Promise<Texte> {
    return this.post<Texte>(`./api/textes/${id}/unvalidate`, {});
  }

  coverTexteSites(
    id: number,
    payload: {
      site_ids?: number[];
      site_geoms?: Record<number, { nom_site: string; geom: unknown }>;
    } = {},
  ): Promise<{ texte: Texte; created_zones_count: number }> {
    return this.post<{ texte: Texte; created_zones_count: number }>(
      `./api/textes/${id}/cover-sites`,
      payload,
    );
  }

  deleteTexte(id: number): Promise<void> {
    return this.delete(`./api/textes/${id}`);
  }

  async uploadTexteDocument(id: number, file: File): Promise<unknown> {
    try {
      const qs = `filename=${encodeURIComponent(file.name)}`;
      return await firstValueFrom(
        this.http.post(`./api/textes/${id}/document?${qs}`, file, {
          withCredentials: true,
          headers: { 'Content-Type': 'application/octet-stream' },
        }),
      );
    } catch (err) {
      this.handleError(err);
    }
  }

  getAccessCatalog(): Promise<AccessCatalogResponse> {
    return this.get<AccessCatalogResponse>('./api/access/catalog');
  }

  getZones(): Promise<{ items: Zone[] }> {
    return this.get<{ items: Zone[] }>('./api/zones');
  }

  createZone(payload: ZonePayload): Promise<Zone> {
    return this.post<Zone>('./api/zones', payload);
  }

  updateZone(id: number, payload: ZonePayload): Promise<Zone> {
    return this.put<Zone>(`./api/zones/${id}`, payload);
  }

  deleteZone(id: number): Promise<void> {
    return this.delete(`./api/zones/${id}`);
  }

  getDispositions(): Promise<{ items: Disposition[] }> {
    return this.get<{ items: Disposition[] }>('./api/dispositions');
  }

  createDisposition(payload: DispositionPayload): Promise<{ count: number; created: Disposition[] }> {
    return this.post<{ count: number; created: Disposition[] }>('./api/dispositions', payload);
  }

  updateDisposition(id: number, payload: DispositionPayload): Promise<Disposition> {
    return this.put<Disposition>(`./api/dispositions/${id}`, payload);
  }

  deleteDisposition(id: number): Promise<void> {
    return this.delete(`./api/dispositions/${id}`);
  }

  async downloadExport(
    format: ExportFormat,
    params: { id_texte?: number | null; id_zone?: number | null } = {},
  ): Promise<{ blob: Blob; filename: string }> {
    const qs = new URLSearchParams();
    if (params.id_texte !== null && params.id_texte !== undefined) {
      qs.set('id_texte', String(params.id_texte));
    }
    if (params.id_zone !== null && params.id_zone !== undefined) {
      qs.set('id_zone', String(params.id_zone));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const url = `./api/export/${format}${suffix}`;
    try {
      const response = await firstValueFrom(
        this.http.get(url, {
          withCredentials: true,
          responseType: 'blob',
          observe: 'response',
        }),
      );
      const blob = response.body;
      if (!blob) {
        throw new Error('Réponse de téléchargement vide.');
      }
      const disposition = response.headers.get('Content-Disposition') || '';
      const match = /filename="([^"]+)"/i.exec(disposition);
      const fallbackExt: Record<ExportFormat, string> = {
        geojson: 'zones_reglementaires.geojson',
        kml: 'zones_reglementaires.kml',
        'zones-csv': 'zones_reglementaires.csv',
        docx: 'fiche_zonage.docx',
        csv: 'dispositions_reglementaires.csv',
        xlsx: 'zonages_reglementaires_donnees_brutes.xlsx',
      };
      return {
        blob,
        filename: match?.[1] || fallbackExt[format],
      };
    } catch (err) {
      this.handleError(err);
    }
  }

  getImportSchema(): Promise<ImportSchemaResponse> {
    return this.get<ImportSchemaResponse>('./api/import/schema');
  }

  async downloadImportTemplate(
    format: 'xlsx' | 'csv' = 'xlsx',
    sheet: 'dispositions' | 'zones' = 'dispositions',
  ): Promise<{ blob: Blob; filename: string }> {
    const qs = new URLSearchParams({ format });
    if (format === 'csv') {
      qs.set('sheet', sheet);
    }
    return this.downloadBinaryUrl(
      `./api/import/template?${qs.toString()}`,
      format === 'csv'
        ? sheet === 'zones'
          ? 'modele_import_zones.csv'
          : 'modele_import_dispositions.csv'
        : 'modele_import_zonages.xlsx',
    );
  }

  async downloadImportExample(): Promise<{ blob: Blob; filename: string }> {
    return this.downloadBinaryUrl(
      './api/import/example',
      'exemple_zonages_reglementaires.xlsx',
    );
  }

  async validateTexteImport(
    idTexte: number,
    file: File,
    mode: ImportMode,
  ): Promise<ImportValidationReport> {
    const qs = new URLSearchParams({ filename: file.name, mode });
    try {
      return await firstValueFrom(
        this.http.post<ImportValidationReport>(
          `./api/textes/${idTexte}/import/validate?${qs.toString()}`,
          file,
          {
            withCredentials: true,
            headers: { 'Content-Type': 'application/octet-stream' },
          },
        ),
      );
    } catch (err) {
      this.handleError(err);
    }
  }

  async executeTexteImport(
    idTexte: number,
    file: File,
    mode: ImportMode,
  ): Promise<ImportExecuteResult> {
    const qs = new URLSearchParams({ filename: file.name, mode });
    try {
      return await firstValueFrom(
        this.http.post<ImportExecuteResult>(
          `./api/textes/${idTexte}/import/execute?${qs.toString()}`,
          file,
          {
            withCredentials: true,
            headers: { 'Content-Type': 'application/octet-stream' },
          },
        ),
      );
    } catch (err) {
      this.handleImportError(err);
    }
  }

  async validateTexteImportData(
    idTexte: number,
    data: ImportParsedData,
    mode: ImportMode,
  ): Promise<ImportValidationReport> {
    return this.post<ImportValidationReport>(
      `./api/textes/${idTexte}/import/validate-data`,
      { data, mode },
    );
  }

  async executeTexteImportData(
    idTexte: number,
    data: ImportParsedData,
    mode: ImportMode,
  ): Promise<ImportExecuteResult> {
    try {
      return await firstValueFrom(
        this.http.post<ImportExecuteResult>(
          `./api/textes/${idTexte}/import/execute-data`,
          { data, mode },
          { withCredentials: true },
        ),
      );
    } catch (err) {
      this.handleImportError(err);
    }
  }

  private handleImportError(err: unknown): never {
    if (err instanceof HttpErrorResponse && err.status === 400 && err.error && typeof err.error === 'object' && 'issues' in err.error) {
      const report = err.error as ImportValidationReport;
      const wrapped = new Error(report.detail || `${report.n_errors} anomalie(s) bloquante(s).`) as Error & {
        report?: ImportValidationReport;
      };
      wrapped.report = report;
      throw wrapped;
    }
    this.handleError(err);
  }

  private async downloadBinaryUrl(
    url: string,
    fallbackFilename: string,
  ): Promise<{ blob: Blob; filename: string }> {
    try {
      const response = await firstValueFrom(
        this.http.get(url, {
          withCredentials: true,
          responseType: 'blob',
          observe: 'response',
        }),
      );
      const blob = response.body;
      if (!blob) {
        throw new Error('Réponse de téléchargement vide.');
      }
      const disposition = response.headers.get('Content-Disposition') || '';
      const match = /filename="([^"]+)"/i.exec(disposition);
      return {
        blob,
        filename: match?.[1] || fallbackFilename,
      };
    } catch (err) {
      this.handleError(err);
    }
  }

  resetDemo(): Promise<unknown> {
    return this.post('./api/demo/reset', {});
  }
}
