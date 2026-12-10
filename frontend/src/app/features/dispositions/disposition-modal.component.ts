import {
  Component,
  EventEmitter,
  HostListener,
  Input,
  OnInit,
  Output,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import {
  ActiviteZpf,
  Disposition,
  DispositionAttribut,
  DispositionPayload,
  NomenclatureItem,
  TypePortee,
  Zone,
} from '../../core/models/zonages.models';
import { ApiService } from '../../core/services/api.service';
import { UiService } from '../../core/services/ui.service';
import { ZonagesStoreService } from '../../core/services/zonages-store.service';
import { TagBadgeComponent } from '../../shared/components/tag-badge/tag-badge.component';

export interface DispositionModalContext {
  disposition?: Disposition | null;
  parent?: Disposition | null;
  multiParents?: Disposition[] | null;
}

interface AttributOption {
  attribut: string;
  code: string;
  valeur: string;
  description?: string;
  type: 'transversal' | 'pratique';
}

interface AttributGroup {
  title: string;
  items: AttributOption[];
}

@Component({
  selector: 'app-disposition-modal',
  standalone: true,
  imports: [FormsModule, TagBadgeComponent],
  templateUrl: './disposition-modal.component.html',
})
export class DispositionModalComponent implements OnInit {
  readonly store = inject(ZonagesStoreService);
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);

  @Input() context: DispositionModalContext = {};
  @Input() defaultTexteId = '';
  @Output() closed = new EventEmitter<void>();
  @Output() saved = new EventEmitter<{ clearSelection: boolean }>();

  readonly saving = signal<boolean>(false);

  idTexte = '';
  article = '';
  regime = 'Interdit strict';
  idParent = '';
  verbatim = '';
  typePortee: TypePortee = 'Activité';
  porteeSearch = '';
  showAllPratiques = false;
  conditionTemporelle = '';
  conditionQuantitative = '';
  conditionAutre = '';

  selectedCodes: string[] = [];
  selectedAttrs: DispositionAttribut[] = [];
  selectedZoneIds = new Set<number>();

  ngOnInit(): void {
    const { disposition, parent, multiParents } = this.context;
    const editableTextes = this.store.editableTextes();
    const defaultFilterTid = Number(this.defaultTexteId || 0);
    const defaultFilterEditable = editableTextes.some((t) => t.id_texte === defaultFilterTid);

    const defaultTid = disposition
      ? disposition.id_texte
      : parent
        ? parent.id_texte
        : multiParents?.length
          ? multiParents[0].id_texte
          : defaultFilterEditable
            ? defaultFilterTid
            : (editableTextes[0]?.id_texte ?? 0);

    this.idTexte = defaultTid ? String(defaultTid) : '';
    this.idParent = disposition?.id_disposition_parente
      ? String(disposition.id_disposition_parente)
      : parent
        ? String(parent.id_disposition)
        : '';
    this.article = disposition
      ? disposition.article
      : (parent?.article || multiParents?.[0]?.article || '');
    this.regime = disposition
      ? disposition.regime
      : parent || multiParents?.length
        ? 'Autorisé conformément au droit commun'
        : 'Interdit strict';
    this.verbatim = disposition ? disposition.verbatim : '';
    this.conditionTemporelle = disposition ? disposition.condition_temporelle : '';
    this.conditionQuantitative = disposition ? disposition.condition_quantitative : '';
    this.conditionAutre = disposition ? disposition.condition_autre : '';
    this.typePortee = disposition ? disposition.type_portee : 'Activité';
    this.selectedCodes = disposition && disposition.code_portee ? [disposition.code_portee] : [];
    this.selectedAttrs = disposition
      ? (disposition.attributs || []).map((a) => ({ ...a }))
      : [];

    const preZones = disposition
      ? disposition.zone_ids
      : parent
        ? parent.zone_ids
        : multiParents?.length
          ? multiParents[0].zone_ids
          : [];
    this.selectedZoneIds = new Set(preZones || []);
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.closed.emit();
  }

  onBackdropClick(event: MouseEvent): void {
    if (event.target === event.currentTarget) {
      this.closed.emit();
    }
  }

  get isEdit(): boolean {
    return Boolean(this.context.disposition);
  }

  get multiParents(): Disposition[] {
    return this.context.multiParents ?? [];
  }

  get singleParent(): Disposition | null {
    return this.context.parent ?? null;
  }

  get selectableTextes() {
    if (this.texteDisabled) {
      return this.store.textes();
    }
    return this.store.editableTextes();
  }

  get texteDisabled(): boolean {
    return Boolean(this.context.disposition || this.context.parent || this.multiParents.length);
  }

  get parentDisabled(): boolean {
    return this.multiParents.length > 0;
  }

  get modalTitle(): string {
    if (this.context.disposition) {
      return `Modifier la disposition #${this.context.disposition.id_disposition}`;
    }
    if (this.multiParents.length) {
      return `Créer une exception commune (${this.multiParents.length} règles mères)`;
    }
    if (this.singleParent) {
      return `Nouvelle exception à la règle #${this.singleParent.id_disposition}`;
    }
    return 'Nouvelle disposition réglementaire (4_Disposition)';
  }

  get matrixSuggestions(): Array<{ code: string; label: string }> {
    const parents = this.multiParents.length
      ? this.multiParents
      : this.singleParent
        ? [this.singleParent]
        : [];
    if (!parents.length) return [];

    const matrice = this.store.referentiel()?.matrice_theme_zpf || {};
    const codes = new Set<string>();
    for (const p of parents) {
      if (p.type_portee === 'Thème' && matrice[p.code_portee]) {
        for (const c of matrice[p.code_portee]) {
          codes.add(c);
        }
      }
    }
    const byCode = this.store.zpfByCode();
    return [...codes].map((code) => {
      const act = byCode[code];
      return { code, label: act ? `${code} — ${act.libelle}` : code };
    });
  }

  get parentCandidates(): Disposition[] {
    const tid = Number(this.idTexte);
    const editId = this.context.disposition?.id_disposition ?? null;
    return this.store.dispositions().filter(
      (d) => d.id_texte === tid && !d.id_disposition_parente && d.id_disposition !== editId,
    );
  }

  get availableZones(): Zone[] {
    const tid = Number(this.idTexte);
    const allZones = this.store.zones();
    const linked = allZones.filter((z) => (z.texte_ids || []).includes(tid));
    return linked.length ? linked : allZones;
  }

  get filteredThemes(): NomenclatureItem[] {
    const q = this.porteeSearch.trim().toLowerCase();
    const themes = this.store.referentiel()?.nomenclatures?.THEME ?? [];
    if (!q) return themes;
    return themes.filter((t) => t.label.toLowerCase().includes(q));
  }

  get filteredActivites(): ActiviteZpf[] {
    const q = this.porteeSearch.trim().toLowerCase();
    const acts = this.store.referentiel()?.activites_zpf ?? [];
    if (!q) return acts;
    return acts.filter((a) =>
      `${a.code} ${a.libelle} ${a.definition} ${a.exemples}`.toLowerCase().includes(q),
    );
  }

  get visibleActivites(): ActiviteZpf[] {
    return this.filteredActivites.slice(0, 120);
  }

  get extraActivitesCount(): number {
    return Math.max(0, this.filteredActivites.length - 120);
  }

  get attributGroups(): AttributGroup[] {
    const ref = this.store.referentiel();
    if (!ref) return [];

    const groups: AttributGroup[] = [];
    const transMap: Record<string, AttributOption[]> = {};
    for (const a of ref.attributs_transversaux) {
      (transMap[a.attribut] ??= []).push({ ...a, type: 'transversal' });
    }
    for (const [k, items] of Object.entries(transMap)) {
      groups.push({ title: `Transversal · ${k}`, items });
    }

    const pratMap: Record<string, AttributOption[]> = {};
    for (const p of ref.pratiques_associees) {
      const matchBranch =
        this.showAllPratiques ||
        (this.typePortee === 'Activité' &&
          this.selectedCodes.some(
            (c) =>
              c === p.branche ||
              c.startsWith(p.branche + '.') ||
              p.branche.startsWith(c + '.'),
          ));
      if (matchBranch) {
        const key = `${p.branche_label} — ${p.attribut}`;
        (pratMap[key] ??= []).push({ ...p, type: 'pratique' });
      }
    }
    for (const [k, items] of Object.entries(pratMap)) {
      groups.push({ title: `Pratique · ${k}`, items });
    }

    return groups;
  }

  get submitButtonLabel(): string {
    if (this.isEdit) return 'Enregistrer les modifications';
    const nbCodes = this.typePortee === 'Texte' ? 1 : Math.max(1, this.selectedCodes.length);
    const nbParents = Math.max(1, this.multiParents.length);
    const total = nbCodes * nbParents;
    return total > 1 ? `Créer ${total} dispositions` : 'Enregistrer la disposition';
  }

  onTexteChanged(): void {
    this.idParent = '';
  }

  onTypePorteeChanged(value: TypePortee): void {
    this.typePortee = value;
    this.selectedCodes = [];
  }

  applyMatrixSuggestion(code: string): void {
    this.typePortee = 'Activité';
    if (!this.selectedCodes.includes(code)) {
      if (this.isEdit) {
        this.selectedCodes = [code];
      } else {
        this.selectedCodes = [...this.selectedCodes, code];
      }
    }
  }

  isCodeSelected(code: string): boolean {
    return this.selectedCodes.includes(code);
  }

  togglePorteeCode(code: string, checked: boolean): void {
    if (this.isEdit) {
      this.selectedCodes = [code];
    } else if (checked) {
      if (!this.selectedCodes.includes(code)) {
        this.selectedCodes = [...this.selectedCodes, code];
      }
    } else {
      this.selectedCodes = this.selectedCodes.filter((c) => c !== code);
    }
  }

  removePorteeCode(code: string): void {
    this.selectedCodes = this.selectedCodes.filter((c) => c !== code);
  }

  isZoneChecked(zoneId: number): boolean {
    return this.selectedZoneIds.has(zoneId);
  }

  toggleZone(zoneId: number, checked: boolean): void {
    if (checked) {
      this.selectedZoneIds.add(zoneId);
    } else {
      this.selectedZoneIds.delete(zoneId);
    }
  }

  isAttrSelected(code: string): boolean {
    return this.selectedAttrs.some((a) => a.code === code);
  }

  toggleAttr(opt: AttributOption): void {
    if (this.isAttrSelected(opt.code)) {
      this.selectedAttrs = this.selectedAttrs.filter((a) => a.code !== opt.code);
    } else {
      this.selectedAttrs = [
        ...this.selectedAttrs,
        {
          attribut: opt.attribut,
          code: opt.code,
          valeur: opt.valeur,
          type: opt.type,
        },
      ];
    }
  }

  removeAttr(code: string): void {
    this.selectedAttrs = this.selectedAttrs.filter((a) => a.code !== code);
  }

  async onSubmit(): Promise<void> {
    if (this.typePortee !== 'Texte' && !this.selectedCodes.length) {
      this.ui.showToast('Sélectionnez au moins un code de portée (activité ZPF ou thème).', true);
      return;
    }

    const payload: DispositionPayload = {
      id_texte: Number(this.idTexte),
      type_portee: this.typePortee,
      code_portee: this.typePortee === 'Texte' ? '' : this.selectedCodes[0],
      codes_portee: this.typePortee === 'Texte' ? [''] : [...this.selectedCodes],
      regime: this.regime,
      attributs: this.selectedAttrs,
      zone_ids: [...this.selectedZoneIds],
      condition_temporelle: this.conditionTemporelle.trim(),
      condition_quantitative: this.conditionQuantitative.trim(),
      condition_autre: this.conditionAutre.trim(),
      article: this.article.trim(),
      verbatim: this.verbatim.trim(),
      id_disposition_parente: this.idParent || null,
      parent_ids: this.multiParents.length
        ? this.multiParents.map((p) => p.id_disposition)
        : undefined,
    };

    this.saving.set(true);
    try {
      if (this.context.disposition) {
        await this.api.updateDisposition(this.context.disposition.id_disposition, payload);
        this.ui.showToast('Disposition mise à jour.');
        this.saved.emit({ clearSelection: false });
      } else {
        const res = await this.api.createDisposition(payload);
        this.ui.showToast(
          res.count > 1 ? `${res.count} dispositions créées.` : 'Disposition enregistrée.',
        );
        this.saved.emit({ clearSelection: true });
      }
    } catch (err) {
      this.ui.showToast(err instanceof Error ? err.message : 'Erreur lors de la sauvegarde.', true);
    } finally {
      this.saving.set(false);
    }
  }
}
