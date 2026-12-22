/**
 * Grille de correction interactive pour l'import de zones et dispositions.
 * Miroir de `ImportGridComponent` dans Plans de gestion (CICADA).
 */
import { Component, OnInit, computed, inject, input, output, signal } from '@angular/core';

import {
  ImportExecuteResult,
  ImportMode,
  ImportParsedData,
  ImportParsedRow,
  ImportSheetSpec,
  ImportValidationReport,
} from '../../../core/models/zonages.models';
import { ApiService } from '../../../core/services/api.service';
import { UiService } from '../../../core/services/ui.service';

@Component({
  selector: 'app-texte-import-grid',
  standalone: true,
  imports: [],
  templateUrl: './texte-import-grid.component.html',
})
export class TexteImportGridComponent implements OnInit {
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);

  readonly texteId = input.required<number>();
  readonly sheets = input.required<ImportSheetSpec[]>();
  readonly initialData = input.required<ImportParsedData>();
  readonly initialReport = input.required<ImportValidationReport>();
  readonly mode = input<ImportMode>('create');
  readonly existingZonesCount = input<number>(0);
  readonly existingDispositionsCount = input<number>(0);

  readonly imported = output<ImportExecuteResult>();
  readonly cancelled = output<void>();

  readonly data = signal<ImportParsedData>({ zones: [], dispositions: [] });
  readonly report = signal<ImportValidationReport | null>(null);
  readonly validating = signal<boolean>(false);
  readonly importing = signal<boolean>(false);

  ngOnInit(): void {
    const src = this.initialData();
    this.data.set({
      zones: (src.zones || []).map((r) => ({ ...r })),
      dispositions: (src.dispositions || []).map((r) => ({ ...r })),
    });
    this.report.set(this.initialReport());
  }

  readonly visibleSheets = computed<ImportSheetSpec[]>(() => {
    const d = this.data();
    return this.sheets().filter((s) => (d[s.key]?.length ?? 0) > 0);
  });

  private readonly errorIndex = computed<Map<string, string>>(() => {
    const map = new Map<string, string>();
    for (const issue of this.report()?.issues ?? []) {
      if (issue.level !== 'error') continue;
      map.set(`${issue.sheet}|${issue.row}|${issue.column}`, issue.message);
    }
    return map;
  });

  readonly generalErrors = computed(() =>
    (this.report()?.issues ?? []).filter(
      (i) => i.level === 'error' && (!i.sheet || i.row === null || !i.column),
    ),
  );

  readonly canImport = computed<boolean>(() => this.report()?.can_import === true);
  readonly errorCount = computed<number>(() => this.report()?.n_errors ?? 0);
  readonly warningCount = computed<number>(() => this.report()?.n_warnings ?? 0);

  rowsOf(sheetKey: 'zones' | 'dispositions'): ImportParsedRow[] {
    return this.data()[sheetKey] ?? [];
  }

  cellError(sheetName: string, row: ImportParsedRow, colKey: string): string | null {
    return this.errorIndex().get(`${sheetName}|${row['_row']}|${colKey}`) ?? null;
  }

  cellValue(row: ImportParsedRow, colKey: string): string {
    const v = row[colKey];
    return v === null || v === undefined ? '' : String(v);
  }

  onCellInput(row: ImportParsedRow, colKey: string, value: string): void {
    row[colKey] = value;
  }

  removeRow(sheetKey: 'zones' | 'dispositions', index: number): void {
    this.data.update((cur) => ({
      ...cur,
      [sheetKey]: (cur[sheetKey] ?? []).filter((_, i) => i !== index),
    }));
  }

  addRow(sheet: ImportSheetSpec): void {
    const current = this.data()[sheet.key] ?? [];
    const nextRowNum =
      current.reduce((max, r) => Math.max(max, Number(r['_row'] ?? 1)), 1) + 1;
    const prefix = sheet.key === 'zones' ? 'Z' : 'D';
    const nextCode = `${prefix}${current.length + 1}`;
    const newRow: ImportParsedRow = { _row: nextRowNum };
    for (const col of sheet.columns) {
      newRow[col.key] = col.key === 'code' ? nextCode : '';
    }
    this.data.update((cur) => ({
      ...cur,
      [sheet.key]: [...(cur[sheet.key] ?? []), newRow],
    }));
  }

  async revalidate(): Promise<void> {
    this.validating.set(true);
    try {
      const rep = await this.api.validateTexteImportData(
        this.texteId(),
        this.data(),
        this.mode(),
      );
      this.report.set(rep);
      if (rep.data) {
        this.data.set({
          zones: (rep.data.zones || []).map((r) => ({ ...r })),
          dispositions: (rep.data.dispositions || []).map((r) => ({ ...r })),
        });
      }
      if (rep.can_import) {
        this.ui.showToast('Validation OK : aucune erreur, vous pouvez importer.');
      } else {
        this.ui.showToast(`${rep.n_errors} erreur(s) restante(s) à corriger.`, true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'La vérification a échoué.';
      this.ui.showToast(msg, true);
    } finally {
      this.validating.set(false);
    }
  }

  async runImport(): Promise<void> {
    if (!this.canImport() || this.importing()) return;
    if (this.mode() === 'replace') {
      const ok = await this.ui.confirm({
        title: 'Remplacer tout le contenu du texte ?',
        message:
          `Cette opération va supprimer les ${this.existingDispositionsCount()} disposition(s) existante(s) ` +
          `et détacher/supprimer les ${this.existingZonesCount()} zone(s) propres à ce texte avant d'importer les nouvelles données.`,
        confirmLabel: 'Remplacer et importer',
        cancelLabel: 'Annuler',
        danger: true,
      });
      if (!ok) return;
    }

    this.importing.set(true);
    try {
      const result = await this.api.executeTexteImportData(
        this.texteId(),
        this.data(),
        this.mode(),
      );
      this.imported.emit(result);
    } catch (err) {
      const maybeReport = (err as { report?: ImportValidationReport } | null)?.report;
      if (maybeReport) {
        this.report.set(maybeReport);
        if (maybeReport.data) {
          this.data.set({
            zones: (maybeReport.data.zones || []).map((r) => ({ ...r })),
            dispositions: (maybeReport.data.dispositions || []).map((r) => ({ ...r })),
          });
        }
      }
      const msg = err instanceof Error ? err.message : "L'import a échoué.";
      this.ui.showToast(msg, true);
    } finally {
      this.importing.set(false);
    }
  }

  cancel(): void {
    this.cancelled.emit();
  }
}
