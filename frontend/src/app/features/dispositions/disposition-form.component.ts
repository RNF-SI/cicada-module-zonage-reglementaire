import {
  Component,
  EventEmitter,
  Input,
  OnChanges,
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
  DispositionPorteeSelection,
  LogicalConnector,
  NomenclatureItem,
  TypePortee,
  Zone,
} from '../../core/models/zonages.models';
import { ApiService } from '../../core/services/api.service';
import { UiService } from '../../core/services/ui.service';
import { ZonagesStoreService } from '../../core/services/zonages-store.service';
import { PorteesDisplayComponent } from '../../shared/components/disposition-logic/portees-display.component';
import { TagBadgeComponent } from '../../shared/components/tag-badge/tag-badge.component';

export interface DispositionFormContext {
  disposition?: Disposition | null;
  parent?: Disposition | null;
  multiParents?: Disposition[] | null;
  defaultZoneIds?: number[] | null;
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
  selector: 'app-disposition-form',
  standalone: true,
  imports: [FormsModule, TagBadgeComponent, PorteesDisplayComponent],
  templateUrl: './disposition-form.component.html',
})
export class DispositionFormComponent implements OnChanges {
  readonly store = inject(ZonagesStoreService);
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);

  @Input() context: DispositionFormContext = {};
  @Input() defaultTexteId = '';
  @Input() scopedTexteId: number | null = null;
  @Output() cancelled = new EventEmitter<void>();
  @Output() saved = new EventEmitter<{ clearSelection: boolean; goToOverview: boolean }>();

  readonly saving = signal<boolean>(false);
  submitGoToOverview = false;

  idTexte = '';
  article = '';
  regime = 'Interdit strict';
  regimeTouched = false;
  idParent = '';
  selectedParentIds: number[] = [];
  parentSearch = '';
  showParentPicker = false;
  verbatim = '';
  activePorteeTab: TypePortee = 'Activité';
  activiteSearch = '';
  themeSearch = '';
  showAllPratiques = false;
  conditionTemporelle = '';
  conditionQuantitative = '';
  conditionAutre = '';

  selectedPortees: DispositionPorteeSelection[] = [];
  selectedAttrs: DispositionAttribut[] = [];
  selectedZoneIds = new Set<number>();

  ngOnChanges(): void {
    const { disposition, parent, multiParents, defaultZoneIds } = this.context || {};
    this.submitGoToOverview = false;
    const editableTextes = this.store.editableTextes();
    const defaultFilterTid = this.scopedTexteId ?? Number(this.defaultTexteId || 0);
    const defaultFilterEditable = editableTextes.some((t) => t.id_texte === defaultFilterTid);

    const defaultTid = disposition
      ? disposition.id_texte
      : parent
        ? parent.id_texte
        : multiParents?.length
          ? multiParents[0].id_texte
          : this.scopedTexteId
            ? this.scopedTexteId
            : defaultFilterEditable
              ? defaultFilterTid
              : (editableTextes[0]?.id_texte ?? 0);

    this.idTexte = defaultTid ? String(defaultTid) : '';
    this.idParent = disposition?.id_disposition_parente
      ? String(disposition.id_disposition_parente)
      : parent
        ? String(parent.id_disposition)
        : '';
    this.selectedParentIds = disposition
      ? disposition.id_disposition_parente
        ? [disposition.id_disposition_parente]
        : []
      : multiParents?.length
        ? [...new Set(multiParents.map((p) => p.id_disposition))]
        : parent
          ? [parent.id_disposition]
          : [];
    this.parentSearch = '';
    this.showParentPicker = this.selectedParentIds.length > 0;
    this.regimeTouched = false;
    this.article = disposition
      ? disposition.article
      : (parent?.article || multiParents?.[0]?.article || '');
    this.regime = disposition
      ? disposition.regime
      : this.selectedParentIds.length > 0
        ? 'Autorisé conformément au droit commun'
        : 'Interdit strict';
    this.verbatim = disposition ? disposition.verbatim : '';
    this.conditionTemporelle = disposition ? disposition.condition_temporelle : '';
    this.conditionQuantitative = disposition ? disposition.condition_quantitative : '';
    this.conditionAutre = disposition ? disposition.condition_autre : '';
    this.activePorteeTab = disposition ? disposition.type_portee : 'Activité';
    this.activiteSearch = '';
    this.themeSearch = '';
    this.showAllPratiques = false;
    this.selectedPortees = disposition
      ? this.store.dispositionPortees(disposition).map((p, idx) => ({
          type_portee: p.type_portee,
          code_portee: p.type_portee === 'Texte' ? '' : p.code_portee,
          connecteur: idx === 0 ? null : this.store.effectiveConnector(p.connecteur, 'OU'),
        }))
      : [];
    this.selectedAttrs = disposition
      ? (disposition.attributs || []).map((a, idx) => ({
          ...a,
          connecteur: idx === 0 ? null : this.store.effectiveConnector(a.connecteur, 'ET'),
        }))
      : [];

    const preZones = disposition
      ? disposition.zone_ids
      : parent
        ? parent.zone_ids
        : multiParents?.length
          ? multiParents.flatMap((p) => p.zone_ids || [])
          : defaultZoneIds?.length
            ? defaultZoneIds
            : [];
    this.selectedZoneIds = new Set(preZones || []);
    if (!this.selectedZoneIds.size && !disposition && this.scopedTexteId !== null) {
      const linkedZones = this.store
        .zones()
        .filter((z) => (z.texte_ids || []).includes(this.scopedTexteId!));
      if (linkedZones.length === 1) {
        this.selectedZoneIds.add(linkedZones[0].id_zone);
      }
    }

    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  get isEdit(): boolean {
    return Boolean(this.context.disposition);
  }

  get multiParents(): Disposition[] {
    return this.context.multiParents ?? [];
  }

  get selectableTextes() {
    if (this.texteDisabled) {
      return this.store.textes();
    }
    return this.store.editableTextes();
  }

  get texteDisabled(): boolean {
    return Boolean(
      this.scopedTexteId !== null ||
        this.context.disposition ||
        this.context.parent ||
        this.multiParents.length,
    );
  }

  get selectedParents(): Disposition[] {
    if (this.isEdit) {
      const pid = Number(this.idParent || 0);
      if (!pid) return [];
      const found = this.parentCandidates.find((d) => d.id_disposition === pid);
      return found ? [found] : [];
    }
    const byId = new Map(this.parentCandidates.map((d) => [d.id_disposition, d]));
    return this.selectedParentIds
      .map((id) => byId.get(id))
      .filter((d): d is Disposition => Boolean(d));
  }

  get filteredParentCandidates(): Disposition[] {
    const q = this.parentSearch.trim().toLowerCase();
    const candidates = this.parentCandidates;
    if (!q) return candidates;
    return candidates.filter((c) => {
      const porteesCodes = this.store
        .dispositionPortees(c)
        .map((p) => p.code_portee)
        .join(' ');
      const hay =
        `${c.article} ${porteesCodes} ${this.store.dispositionPorteeSummary(c)} ${c.regime} ${c.verbatim}`.toLowerCase();
      return hay.includes(q);
    });
  }

  get allFilteredParentsSelected(): boolean {
    const filtered = this.filteredParentCandidates;
    if (!filtered.length) return false;
    return filtered.every((c) => this.selectedParentIds.includes(c.id_disposition));
  }

  get pageTitle(): string {
    if (this.context.disposition) {
      return 'Modifier la disposition';
    }
    if (this.selectedParents.length > 1) {
      return `Nouvelle exception commune (${this.selectedParents.length} dispositions mères)`;
    }
    if (this.selectedParents.length === 1) {
      return 'Nouvelle exception';
    }
    return 'Nouvelle disposition réglementaire';
  }

  get matrixSuggestions(): Array<{ code: string; label: string }> {
    const parents = this.selectedParents;
    if (!parents.length) return [];

    const matrice = this.store.referentiel()?.matrice_theme_zpf || {};
    const codes = new Set<string>();
    for (const p of parents) {
      for (const portee of this.store.dispositionPortees(p)) {
        if (portee.type_portee === 'Thème' && matrice[portee.code_portee]) {
          for (const c of matrice[portee.code_portee]) {
            codes.add(c);
          }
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

  get porteeSearch(): string {
    return this.activePorteeTab === 'Thème' ? this.themeSearch : this.activiteSearch;
  }

  set porteeSearch(value: string) {
    if (this.activePorteeTab === 'Thème') {
      this.themeSearch = value;
    } else if (this.activePorteeTab === 'Activité') {
      this.activiteSearch = value;
    }
  }

  get selectedActiviteCodes(): string[] {
    return this.selectedPortees
      .filter((p) => p.type_portee === 'Activité')
      .map((p) => p.code_portee);
  }

  get isTexteGeneralSelected(): boolean {
    return this.selectedPortees.some((p) => p.type_portee === 'Texte');
  }

  get filteredThemes(): NomenclatureItem[] {
    const q = this.themeSearch.trim().toLowerCase();
    const themes = this.store.referentiel()?.nomenclatures?.THEME ?? [];
    if (!q) return themes;
    return themes.filter((t) => t.label.toLowerCase().includes(q));
  }

  get filteredActivites(): ActiviteZpf[] {
    const q = this.activiteSearch.trim().toLowerCase();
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

    const selectedActs = this.selectedActiviteCodes;
    const pratMap: Record<string, AttributOption[]> = {};
    for (const p of ref.pratiques_associees) {
      const matchBranch =
        this.showAllPratiques ||
        selectedActs.some(
          (c) =>
            c === p.branche ||
            c.startsWith(p.branche + '.') ||
            p.branche.startsWith(c + '.'),
        );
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
    const nbParents = this.selectedParents.length;
    if (nbParents > 1) {
      return `Créer ${nbParents} exceptions`;
    }
    if (nbParents === 1) {
      return "Enregistrer l'exception";
    }
    return 'Enregistrer la disposition';
  }

  onTexteChanged(): void {
    this.idParent = '';
    this.selectedParentIds = [];
    this.parentSearch = '';
    this.showParentPicker = false;
  }

  isParentSelected(id: number): boolean {
    return this.selectedParentIds.includes(id);
  }

  toggleParent(id: number, checked: boolean): void {
    const wasEmpty = this.selectedParentIds.length === 0;
    if (checked) {
      if (!this.selectedParentIds.includes(id)) {
        this.selectedParentIds = [...this.selectedParentIds, id];
      }
      if (wasEmpty && !this.regimeTouched && this.regime === 'Interdit strict') {
        this.regime = 'Autorisé conformément au droit commun';
      }
    } else {
      this.selectedParentIds = this.selectedParentIds.filter((pid) => pid !== id);
    }
  }

  removeParent(id: number): void {
    this.selectedParentIds = this.selectedParentIds.filter((pid) => pid !== id);
  }

  selectAllFilteredParents(): void {
    const wasEmpty = this.selectedParentIds.length === 0;
    const next = new Set(this.selectedParentIds);
    for (const c of this.filteredParentCandidates) {
      next.add(c.id_disposition);
    }
    this.selectedParentIds = [...next];
    if (
      wasEmpty &&
      this.selectedParentIds.length > 0 &&
      !this.regimeTouched &&
      this.regime === 'Interdit strict'
    ) {
      this.regime = 'Autorisé conformément au droit commun';
    }
  }

  clearSelectedParents(): void {
    this.selectedParentIds = [];
  }

  porteeKey(p: DispositionPorteeSelection): string {
    return `${p.type_portee}::${p.code_portee}`;
  }

  countForType(type: TypePortee): number {
    return this.selectedPortees.filter((p) => p.type_portee === type).length;
  }

  selectPorteeTab(value: TypePortee): void {
    this.activePorteeTab = value;
  }

  applyMatrixSuggestion(code: string): void {
    this.activePorteeTab = 'Activité';
    this.togglePortee('Activité', code, true);
  }

  isPorteeSelected(type: TypePortee, code: string): boolean {
    const normCode = type === 'Texte' ? '' : code;
    return this.selectedPortees.some((p) => p.type_portee === type && p.code_portee === normCode);
  }

  private normalizePorteesConnectors(
    list: DispositionPorteeSelection[],
  ): DispositionPorteeSelection[] {
    return list.map((p, idx) => ({
      ...p,
      connecteur: idx === 0 ? null : this.store.effectiveConnector(p.connecteur, 'OU'),
    }));
  }

  private normalizeAttrsConnectors(list: DispositionAttribut[]): DispositionAttribut[] {
    return list.map((a, idx) => ({
      ...a,
      connecteur: idx === 0 ? null : this.store.effectiveConnector(a.connecteur, 'ET'),
    }));
  }

  porteeConnector(p: DispositionPorteeSelection): LogicalConnector {
    return this.store.effectiveConnector(p.connecteur, 'OU');
  }

  attrConnector(a: DispositionAttribut): LogicalConnector {
    return this.store.effectiveConnector(a.connecteur, 'ET');
  }

  togglePortee(type: TypePortee, code: string, checked: boolean): void {
    const normCode = type === 'Texte' ? '' : code;
    if (checked) {
      if (!this.isPorteeSelected(type, normCode)) {
        this.selectedPortees = this.normalizePorteesConnectors([
          ...this.selectedPortees,
          {
            type_portee: type,
            code_portee: normCode,
            connecteur: this.selectedPortees.length === 0 ? null : 'OU',
          },
        ]);
      }
    } else {
      this.selectedPortees = this.normalizePorteesConnectors(
        this.selectedPortees.filter(
          (p) => !(p.type_portee === type && p.code_portee === normCode),
        ),
      );
    }
  }

  removePortee(type: TypePortee, code: string): void {
    const normCode = type === 'Texte' ? '' : code;
    this.selectedPortees = this.normalizePorteesConnectors(
      this.selectedPortees.filter(
        (p) => !(p.type_portee === type && p.code_portee === normCode),
      ),
    );
  }

  togglePorteeConnector(index: number): void {
    if (index <= 0 || index >= this.selectedPortees.length) return;
    const current = this.porteeConnector(this.selectedPortees[index]);
    const next: LogicalConnector = current === 'ET' ? 'OU' : 'ET';
    this.selectedPortees = this.selectedPortees.map((p, idx) =>
      idx === index ? { ...p, connecteur: next } : p,
    );
  }

  setAllPorteesConnector(conn: LogicalConnector): void {
    this.selectedPortees = this.selectedPortees.map((p, idx) => ({
      ...p,
      connecteur: idx === 0 ? null : conn,
    }));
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
      this.selectedAttrs = this.normalizeAttrsConnectors(
        this.selectedAttrs.filter((a) => a.code !== opt.code),
      );
    } else {
      const prev = this.selectedAttrs[this.selectedAttrs.length - 1];
      const defaultConn: LogicalConnector | null = !prev
        ? null
        : prev.attribut === opt.attribut
          ? 'OU'
          : 'ET';
      this.selectedAttrs = this.normalizeAttrsConnectors([
        ...this.selectedAttrs,
        {
          attribut: opt.attribut,
          code: opt.code,
          valeur: opt.valeur,
          type: opt.type,
          connecteur: defaultConn,
        },
      ]);
    }
  }

  removeAttr(code: string): void {
    this.selectedAttrs = this.normalizeAttrsConnectors(
      this.selectedAttrs.filter((a) => a.code !== code),
    );
  }

  toggleAttrConnector(index: number): void {
    if (index <= 0 || index >= this.selectedAttrs.length) return;
    const current = this.attrConnector(this.selectedAttrs[index]);
    const next: LogicalConnector = current === 'ET' ? 'OU' : 'ET';
    this.selectedAttrs = this.selectedAttrs.map((a, idx) =>
      idx === index ? { ...a, connecteur: next } : a,
    );
  }

  setAllAttrsConnector(conn: LogicalConnector): void {
    this.selectedAttrs = this.selectedAttrs.map((a, idx) => ({
      ...a,
      connecteur: idx === 0 ? null : conn,
    }));
  }

  async onSubmit(): Promise<void> {
    const trimmedVerbatim = this.verbatim.trim();
    if (!trimmedVerbatim) {
      this.ui.showToast('Veuillez renseigner le verbatim (phrase source du texte).', true);
      return;
    }

    if (!this.selectedPortees.length) {
      this.ui.showToast(
        'Sélectionnez au moins une portée (activité ZPF, thème transversal ou texte général).',
        true,
      );
      return;
    }

    const activeParentIds = this.isEdit
      ? []
      : this.selectedParents.map((p) => p.id_disposition);

    const normalizedPortees = this.normalizePorteesConnectors(this.selectedPortees).map((p) => ({
      type_portee: p.type_portee,
      code_portee: p.type_portee === 'Texte' ? '' : p.code_portee,
      connecteur: p.connecteur ?? null,
    }));
    const normalizedAttrs = this.normalizeAttrsConnectors(this.selectedAttrs);
    const first = normalizedPortees[0];
    const payload: DispositionPayload = {
      id_texte: Number(this.idTexte),
      type_portee: first.type_portee,
      code_portee: first.type_portee === 'Texte' ? '' : first.code_portee,
      codes_portee: normalizedPortees
        .filter((p) => p.type_portee === first.type_portee)
        .map((p) => (p.type_portee === 'Texte' ? '' : p.code_portee)),
      portees: normalizedPortees,
      regime: this.regime,
      attributs: normalizedAttrs,
      zone_ids: [...this.selectedZoneIds],
      condition_temporelle: this.conditionTemporelle.trim(),
      condition_quantitative: this.conditionQuantitative.trim(),
      condition_autre: this.conditionAutre.trim(),
      article: this.article.trim(),
      verbatim: trimmedVerbatim,
      id_disposition_parente: this.isEdit
        ? this.idParent || null
        : activeParentIds.length === 1
          ? activeParentIds[0]
          : null,
      parent_ids: activeParentIds.length > 0 ? activeParentIds : undefined,
    };

    this.saving.set(true);
    try {
      let clearSelection = false;
      if (this.context.disposition) {
        await this.api.updateDisposition(this.context.disposition.id_disposition, payload);
        this.ui.showToast('Disposition mise à jour.');
      } else {
        const res = await this.api.createDisposition(payload);
        clearSelection = true;
        if (activeParentIds.length > 1) {
          this.ui.showToast(
            `${res.count} exceptions créées (rattachées à ${activeParentIds.length} dispositions).`,
          );
        } else if (activeParentIds.length === 1) {
          this.ui.showToast(
            res.count > 1 ? `${res.count} exceptions créées.` : 'Exception enregistrée.',
          );
        } else {
          this.ui.showToast(
            res.count > 1 ? `${res.count} dispositions créées.` : 'Disposition enregistrée.',
          );
        }
      }

      let goToOverview = false;
      if (this.scopedTexteId !== null) {
        goToOverview = await this.ui.confirm({
          title: this.context.disposition
            ? 'Disposition mise à jour — Étape suivante'
            : 'Disposition enregistrée — Étape suivante',
          message:
            'La disposition a bien été enregistrée. Souhaitez-vous valider les dispositions et passer à la synthèse finale du texte ?',
          confirmLabel: 'Passer à la synthèse',
          cancelLabel: 'Continuer sur les dispositions',
          danger: false,
        });
      }
      this.saved.emit({ clearSelection, goToOverview });
    } catch (err) {
      this.ui.showToast(err instanceof Error ? err.message : 'Erreur lors de la sauvegarde.', true);
    } finally {
      this.saving.set(false);
    }
  }
}
