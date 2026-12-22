/**
 * Page « Paramètres » d'un texte réglementaire : import Excel (.xlsx, .xls) / CSV
 * en parcours guidé 3 étapes avec validation dry-run et grille de correction interactive,
 * plus gestion avancée (suppression).
 * Miroir de `PlanSettingsComponent` dans Plans de gestion (CICADA).
 */
import { Component, computed, inject, input, signal } from '@angular/core';

import {
  Disposition,
  ImportExecuteResult,
  ImportIssue,
  ImportMode,
  ImportSheetSpec,
  ImportValidationReport,
  Texte,
  Zone,
} from '../../../core/models/zonages.models';
import { ApiService } from '../../../core/services/api.service';
import { UiService } from '../../../core/services/ui.service';
import { ZonagesStoreService } from '../../../core/services/zonages-store.service';
import { TexteImportGridComponent } from './texte-import-grid.component';

@Component({
  selector: 'app-texte-settings',
  standalone: true,
  imports: [TexteImportGridComponent],
  templateUrl: './texte-settings.component.html',
})
export class TexteSettingsComponent {
  readonly store = inject(ZonagesStoreService);
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);

  readonly texte = input.required<Texte>();
  readonly zones = input<Zone[]>([]);
  readonly dispositions = input<Disposition[]>([]);

  readonly downloadingTemplateXlsx = signal<boolean>(false);
  readonly downloadingTemplateCsv = signal<boolean>(false);
  readonly downloadingExample = signal<boolean>(false);

  readonly importFile = signal<File | null>(null);
  readonly importReport = signal<ImportValidationReport | null>(null);
  readonly importValidating = signal<boolean>(false);
  readonly importing = signal<boolean>(false);

  readonly importSchema = signal<ImportSheetSpec[]>([]);
  readonly showGrid = signal<boolean>(false);

  readonly importMode = signal<'add' | 'replace'>('add');
  readonly deleting = signal<boolean>(false);

  readonly isLocked = computed<boolean>(() => this.store.isTexteLocked(this.texte()));

  readonly hasExistingContent = computed<boolean>(
    () => this.zones().length > 0 || this.dispositions().length > 0,
  );

  readonly effectiveMode = computed<ImportMode>(() =>
    this.hasExistingContent() ? this.importMode() : 'create',
  );

  readonly importErrors = computed<ImportIssue[]>(
    () => this.importReport()?.issues.filter((i) => i.level === 'error') ?? [],
  );

  readonly importWarnings = computed<ImportIssue[]>(
    () => this.importReport()?.issues.filter((i) => i.level === 'warning') ?? [],
  );

  async downloadExample(): Promise<void> {
    if (this.downloadingExample()) return;
    this.downloadingExample.set(true);
    try {
      const { blob, filename } = await this.api.downloadImportExample();
      this.saveBlob(blob, filename);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Le téléchargement de l'exemple a échoué.";
      this.ui.showToast(msg, true);
    } finally {
      this.downloadingExample.set(false);
    }
  }

  async downloadTemplateXlsx(): Promise<void> {
    if (this.downloadingTemplateXlsx()) return;
    this.downloadingTemplateXlsx.set(true);
    try {
      const { blob, filename } = await this.api.downloadImportTemplate('xlsx');
      this.saveBlob(blob, filename);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Le téléchargement du modèle Excel a échoué.';
      this.ui.showToast(msg, true);
    } finally {
      this.downloadingTemplateXlsx.set(false);
    }
  }

  async downloadTemplateCsv(): Promise<void> {
    if (this.downloadingTemplateCsv()) return;
    this.downloadingTemplateCsv.set(true);
    try {
      const { blob, filename } = await this.api.downloadImportTemplate('csv', 'dispositions');
      this.saveBlob(blob, filename);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Le téléchargement du modèle CSV a échoué.';
      this.ui.showToast(msg, true);
    } finally {
      this.downloadingTemplateCsv.set(false);
    }
  }

  onModeChange(mode: 'add' | 'replace'): void {
    this.importMode.set(mode);
    const file = this.importFile();
    if (file && !this.showGrid()) {
      void this.validateFile(file);
    }
  }

  onFileSelected(event: Event): void {
    const inputEl = event.target as HTMLInputElement;
    const file = inputEl.files?.[0] ?? null;
    inputEl.value = '';
    this.importReport.set(null);
    this.showGrid.set(false);
    this.importFile.set(file);
    if (file) {
      void this.validateFile(file);
    }
  }

  private async validateFile(file: File): Promise<void> {
    const t = this.texte();
    this.importValidating.set(true);
    try {
      const report = await this.api.validateTexteImport(
        t.id_texte,
        file,
        this.effectiveMode(),
      );
      this.importReport.set(report);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'La vérification du fichier a échoué.';
      this.ui.showToast(msg, true);
      this.importReport.set(null);
    } finally {
      this.importValidating.set(false);
    }
  }

  clearImport(): void {
    this.importFile.set(null);
    this.importReport.set(null);
    this.showGrid.set(false);
  }

  async runImport(): Promise<void> {
    const t = this.texte();
    const file = this.importFile();
    const report = this.importReport();
    if (!file || !report?.can_import || this.importing()) return;

    if (this.effectiveMode() === 'replace') {
      const ok = await this.ui.confirm({
        title: 'Remplacer tout le contenu du texte ?',
        message:
          `Cette opération va supprimer les ${this.dispositions().length} disposition(s) existante(s) ` +
          `et détacher/supprimer les ${this.zones().length} zone(s) propres à ce texte avant d'importer les nouvelles données.`,
        confirmLabel: 'Remplacer et importer',
        cancelLabel: 'Annuler',
        danger: true,
      });
      if (!ok) return;
    }

    this.importing.set(true);
    try {
      const result = await this.api.executeTexteImport(
        t.id_texte,
        file,
        this.effectiveMode(),
      );
      await this.onImportSuccess(result);
    } catch (err) {
      const maybeReport = (err as { report?: ImportValidationReport } | null)?.report;
      if (maybeReport) {
        this.importReport.set(maybeReport);
      }
      const msg = err instanceof Error ? err.message : "L'import a échoué.";
      this.ui.showToast(msg, true);
    } finally {
      this.importing.set(false);
    }
  }

  async openGrid(): Promise<void> {
    if (!this.importReport()?.data) return;
    if (this.importSchema().length > 0) {
      this.showGrid.set(true);
      return;
    }
    try {
      const schema = await this.api.getImportSchema();
      this.importSchema.set(schema.sheets);
      this.showGrid.set(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Impossible de charger le schéma de la grille.';
      this.ui.showToast(msg, true);
    }
  }

  async onGridImported(result: ImportExecuteResult): Promise<void> {
    this.showGrid.set(false);
    await this.onImportSuccess(result);
  }

  onGridCancelled(): void {
    this.showGrid.set(false);
  }

  private async onImportSuccess(result: ImportExecuteResult): Promise<void> {
    this.clearImport();
    await this.store.refreshAllData();
    const s = result.summary;
    this.ui.showToast(
      `Import terminé : ${s.zones} zone(s) et ${s.dispositions} disposition(s) importée(s).`,
    );
    this.store.switchTexteSection('overview');
  }

  async confirmDeleteTexte(): Promise<void> {
    const t = this.texte();
    if (!t.can_edit || this.isLocked() || this.deleting()) return;
    const ok = await this.ui.confirm({
      title: 'Supprimer définitivement ce texte réglementaire ?',
      message: `Le texte « ${t.nom_reglementation} » ainsi que ses ${this.dispositions().length} disposition(s) seront supprimés définitivement. Cette action est irréversible.`,
      confirmLabel: 'Supprimer ce texte',
      cancelLabel: 'Annuler',
      danger: true,
    });
    if (!ok) return;

    this.deleting.set(true);
    try {
      await this.api.deleteTexte(t.id_texte);
      await this.store.refreshAllData();
      this.ui.showToast(`Texte « ${t.nom_reglementation} » supprimé.`);
      this.store.backToTextesList();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'La suppression du texte a échoué.';
      this.ui.showToast(msg, true);
    } finally {
      this.deleting.set(false);
    }
  }

  private saveBlob(blob: Blob, filename: string): void {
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
