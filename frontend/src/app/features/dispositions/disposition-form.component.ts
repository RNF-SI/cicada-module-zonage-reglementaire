import {
  Component,
  EventEmitter,
  HostListener,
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
  DispositionParentPorteeRef,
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
import {
  ParenAnalysis,
  ParenSide,
  addParenthesisPair,
  analyzeParentheses,
  clearAllParentheses,
  combinePorteesWithAnd,
  filterPorteesByKeys,
  moveParen,
  normalizeParenCount,
  parenKey,
  parenRange,
  removeParenAt,
  removePorteeAt,
  reorderConnectorSlot,
  reorderPorteeItem,
} from '../../shared/portees-logic';
import { normalizeSearchText } from '../../shared/search-index';

type DragPayload =
  | { kind: 'portee'; index: number }
  | { kind: 'connector'; index: number }
  | { kind: 'paren'; side: ParenSide; itemIndex: number; parenIndex: number };

type DropHint =
  | { kind: 'portee'; targetIndex: number; placement: 'before' | 'after' }
  | { kind: 'connector'; targetIndex: number }
  | { kind: 'paren'; side: ParenSide; targetIndex: number };

export interface DispositionFormContext {
  disposition?: Disposition | null;
  parent?: Disposition | null;
  multiParents?: Disposition[] | null;
  defaultZoneIds?: number[] | null;
}

interface QualificatifOption {
  attribut: string;
  code: string;
  valeur: string;
  description?: string;
  niveau?: number;
  parent_code?: string;
  parent_valeur?: string;
  branche?: string;
  branche_label?: string;
  type: 'transversal' | 'pratique';
}

interface QualificatifGroup {
  title: string;
  items: QualificatifOption[];
}

interface RefSuggestion {
  value: string;
  label: string;
  count: number;
  alineaCount?: number;
}

interface ParentPorteeSuggestion {
  key: string;
  type_portee: TypePortee;
  code_portee: string;
  label: string;
  legacyAttr?: DispositionAttribut;
}

interface MultiParentPreviewItem {
  parent: Disposition;
  parentRef: string;
  options: ParentPorteeSuggestion[];
  targetedCount: number;
  allTargeted: boolean;
  resolvedPortees: DispositionPorteeSelection[];
  previewDisp: Pick<Disposition, 'type_portee' | 'code_portee' | 'portees'> & {
    attributs?: DispositionAttribut[];
  };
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
  @Output() saved = new EventEmitter<{ clearSelection: boolean }>();

  readonly saving = signal<boolean>(false);

  idTexte = '';
  article = '';
  alinea = '';
  articleDropdownOpen = false;
  articleFilterDirty = false;
  articleActiveIndex = -1;
  alineaDropdownOpen = false;
  alineaFilterDirty = false;
  alineaActiveIndex = -1;
  regime = 'Interdit strict';
  regimeTouched = false;
  idParent = '';
  selectedParentIds: number[] = [];
  parentTargetKeysByParentId: Record<number, string[]> = {};
  parentSearch = '';
  showParentPicker = false;
  verbatim = '';
  activePorteeTab: TypePortee = 'Activité';
  activiteSearch = '';
  themeSearch = '';
  qualificatifSearch = '';
  showAllPratiques = false;
  conditionTemporelle = '';
  conditionQuantitative = '';
  conditionAutre = '';

  selectedPortees: DispositionPorteeSelection[] = [];
  legacyAttrByCode: Record<string, DispositionAttribut> = {};
  selectedZoneIds = new Set<number>();
  dragState: DragPayload | null = null;
  dropHint: DropHint | null = null;
  hoveredParenKey: string | null = null;

  private activitesMemo: { indexRef: unknown; query: string; result: ActiviteZpf[] } | null = null;
  private themesMemo: { indexRef: unknown; query: string; result: NomenclatureItem[] } | null =
    null;
  private qualifsMemo: {
    key: string;
    attrsRef: unknown;
    pratsRef: unknown;
    result: QualificatifGroup[];
  } | null = null;
  private parentsMemo: {
    indexRef: unknown;
    idTexte: string;
    editId: number | null;
    query: string;
    result: Disposition[];
  } | null = null;

  ngOnChanges(): void {
    const { disposition, parent, multiParents, defaultZoneIds } = this.context || {};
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
    this.parentTargetKeysByParentId = {};
    if (disposition?.id_disposition_parente) {
      const editParent = this.parentCandidates.find(
        (c) => c.id_disposition === disposition.id_disposition_parente,
      );
      if (editParent) {
        const compOpts = this.compositeOptionsForParent(editParent);
        if (compOpts.length > 1) {
          const resolvedTargets = this.store.resolvedExceptionParentTargets(
            disposition,
            editParent,
          );
          if (resolvedTargets.length > 0) {
            this.parentTargetKeysByParentId = {
              [editParent.id_disposition]: resolvedTargets.map((t) => t.key),
            };
          }
        }
      }
    }
    this.parentSearch = '';
    this.showParentPicker = this.selectedParentIds.length > 0;
    this.regimeTouched = false;
    this.article = disposition
      ? disposition.article || ''
      : (parent?.article || multiParents?.[0]?.article || '');
    const sharedMultiAlinea =
      multiParents && multiParents.length > 0
        ? multiParents.every((p) => (p.alinea || '') === (multiParents[0].alinea || ''))
          ? multiParents[0].alinea || ''
          : ''
        : '';
    this.alinea = disposition
      ? disposition.alinea || ''
      : parent
        ? parent.alinea || ''
        : sharedMultiAlinea;
    this.articleDropdownOpen = false;
    this.articleFilterDirty = false;
    this.articleActiveIndex = -1;
    this.alineaDropdownOpen = false;
    this.alineaFilterDirty = false;
    this.alineaActiveIndex = -1;
    this.regime = disposition
      ? disposition.regime
      : this.selectedParentIds.length > 0
        ? 'Autorisé conformément au droit commun'
        : 'Interdit strict';
    this.verbatim = disposition ? disposition.verbatim : '';
    this.conditionTemporelle = disposition ? disposition.condition_temporelle : '';
    this.conditionQuantitative = disposition ? disposition.condition_quantitative : '';
    this.conditionAutre = disposition ? disposition.condition_autre : '';
    this.activiteSearch = '';
    this.themeSearch = '';
    this.qualificatifSearch = '';
    this.showAllPratiques = false;
    this.legacyAttrByCode = {};
    for (const a of disposition?.attributs || []) {
      if (a.code) {
        this.legacyAttrByCode[a.code] = a;
      }
    }

    const initialPortees: DispositionPorteeSelection[] = disposition
      ? this.store
          .dispositionPortees(disposition)
          .filter((p) => (p.type_portee as string) !== 'Texte')
          .map((p, idx) => ({
            type_portee: p.type_portee,
            code_portee: p.code_portee,
            connecteur:
              idx === 0
                ? null
                : this.store.effectiveConnector(
                    p.connecteur,
                    p.type_portee === 'Qualificatif' ? 'ET' : 'OU',
                  ),
            open_parens: normalizeParenCount(p.open_parens),
            close_parens: normalizeParenCount(p.close_parens),
          }))
      : [];

    for (const a of disposition?.attributs || []) {
      if (!a.code) continue;
      if (
        !initialPortees.some(
          (p) => p.type_portee === 'Qualificatif' && p.code_portee === a.code,
        )
      ) {
        initialPortees.push({
          type_portee: 'Qualificatif',
          code_portee: a.code,
          connecteur:
            initialPortees.length === 0
              ? null
              : this.store.effectiveConnector(a.connecteur, 'ET'),
          open_parens: 0,
          close_parens: 0,
        });
      }
    }

    this.selectedPortees = this.normalizePorteesConnectors(initialPortees);
    this.dragState = null;
    this.dropHint = null;
    this.hoveredParenKey = null;
    this.activePorteeTab = this.isMultiParentMode
      ? 'Qualificatif'
      : (this.selectedPortees[0]?.type_portee ?? 'Activité');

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
    const q = this.parentSearch.trim();
    const candidates = this.parentCandidates;
    if (!q) return candidates;

    const dispIndex = this.store.dispositionsSearchIndex();
    const editId = this.context.disposition?.id_disposition ?? null;
    if (
      this.parentsMemo &&
      this.parentsMemo.indexRef === dispIndex &&
      this.parentsMemo.idTexte === this.idTexte &&
      this.parentsMemo.editId === editId &&
      this.parentsMemo.query === q
    ) {
      return this.parentsMemo.result;
    }

    const candidateSet = new Set<Disposition>(candidates);
    const result = dispIndex
      .search(q)
      .map((h) => h.item)
      .filter((d) => candidateSet.has(d));

    this.parentsMemo = {
      indexRef: dispIndex,
      idTexte: this.idTexte,
      editId,
      query: q,
      result,
    };
    return result;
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

  get isMultiParentMode(): boolean {
    return !this.isEdit && this.selectedParents.length > 1;
  }

  private extractParentFullPortees(parent: Disposition): DispositionPorteeSelection[] {
    const items: DispositionPorteeSelection[] = this.store
      .dispositionPortees(parent)
      .filter((p) => (p.type_portee as string) !== 'Texte')
      .map((p, idx) => ({
        type_portee: p.type_portee,
        code_portee: p.code_portee,
        connecteur:
          idx === 0
            ? null
            : this.store.effectiveConnector(
                p.connecteur,
                p.type_portee === 'Qualificatif' ? 'ET' : 'OU',
              ),
        open_parens: normalizeParenCount(p.open_parens),
        close_parens: normalizeParenCount(p.close_parens),
      }));

    for (const a of parent.attributs || []) {
      if (!a.code) continue;
      if (!items.some((p) => p.type_portee === 'Qualificatif' && p.code_portee === a.code)) {
        items.push({
          type_portee: 'Qualificatif',
          code_portee: a.code,
          connecteur: items.length === 0 ? null : this.store.effectiveConnector(a.connecteur, 'ET'),
          open_parens: 0,
          close_parens: 0,
        });
      }
    }

    return this.normalizePorteesConnectors(items);
  }

  parentPorteeOptionsFor(parent: Disposition): ParentPorteeSuggestion[] {
    const seen = new Set<string>();
    const items: ParentPorteeSuggestion[] = [];
    for (const portee of this.extractParentFullPortees(parent)) {
      const key = `${portee.type_portee}::${portee.code_portee}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const legacyAttr =
        portee.type_portee === 'Qualificatif'
          ? (parent.attributs || []).find((a) => a.code === portee.code_portee)
          : undefined;
      items.push({
        key,
        type_portee: portee.type_portee,
        code_portee: portee.code_portee,
        label: this.store.porteeLabel(portee.type_portee, portee.code_portee, parent.attributs),
        legacyAttr,
      });
    }
    return items;
  }

  compositeOptionsForParent(parent: Disposition): ParentPorteeSuggestion[] {
    const all = this.parentPorteeOptionsFor(parent);
    const principals = all.filter(
      (o) => o.type_portee === 'Activité' || o.type_portee === 'Thème',
    );
    if (principals.length > 1) {
      return principals;
    }
    if (principals.length === 0) {
      const qualifs = all.filter((o) => o.type_portee === 'Qualificatif');
      if (qualifs.length > 1) {
        return qualifs;
      }
    }
    return [];
  }

  targetableOptionsForParent(parent: Disposition): ParentPorteeSuggestion[] {
    const comp = this.compositeOptionsForParent(parent);
    if (comp.length > 1) return comp;
    return this.parentPorteeOptionsFor(parent);
  }

  getTargetedKeysForParent(parent: Disposition): Set<string> {
    const allOpts = this.targetableOptionsForParent(parent);
    const validKeys = allOpts.map((o) => o.key);
    const validSet = new Set(validKeys);
    const stored = this.parentTargetKeysByParentId[parent.id_disposition];
    if (!stored) {
      return new Set(validKeys);
    }
    const filtered = stored.filter((k) => validSet.has(k));
    return new Set(filtered.length > 0 ? filtered : validKeys);
  }

  isParentPorteeTargeted(parent: Disposition, sug: ParentPorteeSuggestion): boolean {
    return this.getTargetedKeysForParent(parent).has(sug.key);
  }

  isExclusiveParentPorteeTargeted(parent: Disposition, sug: ParentPorteeSuggestion): boolean {
    const current = this.getTargetedKeysForParent(parent);
    return current.size === 1 && current.has(sug.key);
  }

  areAllParentPorteesTargeted(parent: Disposition): boolean {
    const opts = this.compositeOptionsForParent(parent);
    if (opts.length <= 1) return true;
    return this.getTargetedKeysForParent(parent).size === opts.length;
  }

  private syncSelectedPorteesOnCompositeTargetChange(
    parent: Disposition,
    orderedKeys: string[],
  ): void {
    if (this.isMultiParentMode || this.selectedParents.length !== 1) return;
    if (this.selectedParents[0].id_disposition !== parent.id_disposition) return;
    const compOpts = this.compositeOptionsForParent(parent);
    if (compOpts.length <= 1 || this.selectedPortees.length === 0) return;

    const compKeySet = new Set(compOpts.map((o) => o.key));
    const hasAnyCompositeInSelected = this.selectedPortees.some((p) =>
      compKeySet.has(this.porteeKey(p)),
    );
    if (!hasAnyCompositeInSelected) return;

    for (const opt of compOpts) {
      if (opt.legacyAttr && !this.legacyAttrByCode[opt.code_portee]) {
        this.legacyAttrByCode[opt.code_portee] = opt.legacyAttr;
      }
    }

    let extraItems = [...this.selectedPortees];
    for (let i = extraItems.length - 1; i >= 0; i--) {
      if (compKeySet.has(this.porteeKey(extraItems[i]))) {
        extraItems = removePorteeAt(extraItems, i);
      }
    }

    const fullParent = this.extractParentFullPortees(parent);
    const filteredParent = filterPorteesByKeys(fullParent, new Set(orderedKeys));
    this.selectedPortees = this.normalizePorteesConnectors(
      combinePorteesWithAnd(filteredParent, this.normalizePorteesConnectors(extraItems)),
    );
  }

  setExclusiveTargetedPorteeForParent(parent: Disposition, sug: ParentPorteeSuggestion): void {
    const orderedKeys = [sug.key];
    this.parentTargetKeysByParentId = {
      ...this.parentTargetKeysByParentId,
      [parent.id_disposition]: orderedKeys,
    };
    this.syncSelectedPorteesOnCompositeTargetChange(parent, orderedKeys);
  }

  toggleTargetedPorteeForParent(parent: Disposition, sug: ParentPorteeSuggestion): void {
    const current = this.getTargetedKeysForParent(parent);
    if (current.has(sug.key)) {
      if (current.size <= 1) {
        this.ui.showToast(
          'Conservez au moins un élément ciblé sur cette disposition mère (ou retirez la disposition mère).',
          true,
        );
        return;
      }
      current.delete(sug.key);
    } else {
      current.add(sug.key);
    }
    const orderedKeys = this.targetableOptionsForParent(parent)
      .map((o) => o.key)
      .filter((k) => current.has(k));
    this.parentTargetKeysByParentId = {
      ...this.parentTargetKeysByParentId,
      [parent.id_disposition]: orderedKeys,
    };
    this.syncSelectedPorteesOnCompositeTargetChange(parent, orderedKeys);
  }

  selectAllTargetedPorteesForParent(parent: Disposition): void {
    const allKeys = this.targetableOptionsForParent(parent).map((o) => o.key);
    this.parentTargetKeysByParentId = {
      ...this.parentTargetKeysByParentId,
      [parent.id_disposition]: allKeys,
    };
    this.syncSelectedPorteesOnCompositeTargetChange(parent, allKeys);
  }

  onEditParentChanged(): void {
    const editParent = this.selectedParents[0];
    if (!editParent) return;
    const compOpts = this.compositeOptionsForParent(editParent);
    if (compOpts.length > 1 && !this.parentTargetKeysByParentId[editParent.id_disposition]) {
      this.parentTargetKeysByParentId = {
        ...this.parentTargetKeysByParentId,
        [editParent.id_disposition]: compOpts.map((o) => o.key),
      };
    }
  }

  buildPorteesParentesFor(parent: Disposition): DispositionParentPorteeRef[] {
    const compOpts = this.compositeOptionsForParent(parent);
    if (compOpts.length <= 1) return [];
    const targeted = this.getTargetedKeysForParent(parent);
    return compOpts
      .filter((o) => targeted.has(o.key))
      .map((o) => ({
        type_portee: o.type_portee,
        code_portee: o.code_portee,
      }));
  }

  private computeFilteredParentBasePortees(parent: Disposition): DispositionPorteeSelection[] {
    const fullParent = this.extractParentFullPortees(parent);
    const compOpts = this.compositeOptionsForParent(parent);
    if (compOpts.length > 1) {
      const targetedKeys = this.getTargetedKeysForParent(parent);
      return filterPorteesByKeys(fullParent, targetedKeys);
    }
    const principals = fullParent.filter(
      (p) => p.type_portee === 'Activité' || p.type_portee === 'Thème',
    );
    if (principals.length > 0) {
      const pKeys = new Set(principals.map((p) => this.porteeKey(p)));
      return filterPorteesByKeys(fullParent, pKeys);
    }
    return fullParent;
  }

  computeResolvedPorteesForParent(parent: Disposition): DispositionPorteeSelection[] {
    const filteredParent = this.computeFilteredParentBasePortees(parent);
    const commonExtra = this.normalizePorteesConnectors(this.selectedPortees);
    const extraHasPrincipal = commonExtra.some(
      (p) => p.type_portee === 'Activité' || p.type_portee === 'Thème',
    );
    const combined = extraHasPrincipal
      ? commonExtra
      : combinePorteesWithAnd(filteredParent, commonExtra);
    return combined.map((p) => {
      const entry: DispositionPorteeSelection = {
        type_portee: p.type_portee,
        code_portee: p.code_portee,
        connecteur: p.connecteur ?? null,
      };
      const openP = normalizeParenCount(p.open_parens);
      const closeP = normalizeParenCount(p.close_parens);
      if (openP > 0) entry.open_parens = openP;
      if (closeP > 0) entry.close_parens = closeP;
      return entry;
    });
  }

  get singleParentPreview(): MultiParentPreviewItem | null {
    if (this.isMultiParentMode || this.selectedParents.length !== 1) return null;
    const parent = this.selectedParents[0];
    const options = this.compositeOptionsForParent(parent);
    const targetedKeys = this.getTargetedKeysForParent(parent);
    const resolvedPortees = this.isEdit
      ? this.selectedPortees.length > 0
        ? this.normalizePorteesConnectors(this.selectedPortees)
        : this.computeResolvedPorteesForParent(parent)
      : this.computeResolvedPorteesForParent(parent);
    const first = resolvedPortees[0];
    const mergedAttrs = [
      ...(parent.attributs || []),
      ...Object.values(this.legacyAttrByCode),
    ];
    return {
      parent,
      parentRef:
        this.store.formatArticleAlinea(parent) || `Disposition #${parent.id_disposition}`,
      options,
      targetedCount: options.length > 1 ? targetedKeys.size : 1,
      allTargeted: options.length <= 1 || targetedKeys.size === options.length,
      resolvedPortees,
      previewDisp: {
        type_portee: first ? first.type_portee : '',
        code_portee: first ? first.code_portee : '',
        portees: resolvedPortees,
        attributs: mergedAttrs,
      },
    };
  }

  targetedParentSummaryFor(parent: Disposition): string {
    const compOpts = this.compositeOptionsForParent(parent);
    if (compOpts.length <= 1) {
      return this.store.dispositionPorteeSummary(parent);
    }
    const targeted = this.getTargetedKeysForParent(parent);
    return compOpts
      .filter((o) => targeted.has(o.key))
      .map((o) => o.label)
      .join(' · ');
  }

  get multiParentPreviews(): MultiParentPreviewItem[] {
    if (!this.isMultiParentMode) return [];
    return this.selectedParents.map((parent) => {
      const options = this.compositeOptionsForParent(parent);
      const targetedKeys = this.getTargetedKeysForParent(parent);
      const resolvedPortees = this.computeResolvedPorteesForParent(parent);
      const first = resolvedPortees[0];
      const mergedAttrs = [
        ...(parent.attributs || []),
        ...Object.values(this.legacyAttrByCode),
      ];
      return {
        parent,
        parentRef:
          this.store.formatArticleAlinea(parent) || `Disposition #${parent.id_disposition}`,
        options,
        targetedCount: options.length > 1 ? targetedKeys.size : 1,
        allTargeted: options.length <= 1 || targetedKeys.size === options.length,
        resolvedPortees,
        previewDisp: {
          type_portee: first ? first.type_portee : '',
          code_portee: first ? first.code_portee : '',
          portees: resolvedPortees,
          attributs: mergedAttrs,
        },
      };
    });
  }

  get parentPorteeSuggestions(): ParentPorteeSuggestion[] {
    const parents = this.selectedParents;
    if (!parents.length || this.isMultiParentMode) return [];
    return this.parentPorteeOptionsFor(parents[0]);
  }

  get selectedParentPorteesCount(): number {
    return this.parentPorteeSuggestions.filter((s) =>
      this.isPorteeSelected(s.type_portee, s.code_portee),
    ).length;
  }

  get allParentPorteesSelected(): boolean {
    const sugs = this.parentPorteeSuggestions;
    return sugs.length > 0 && this.selectedParentPorteesCount === sugs.length;
  }

  get matrixSuggestions(): Array<{ code: string; label: string }> {
    const parents = this.selectedParents;
    if (!parents.length) return [];

    const matrice = this.store.referentiel()?.matrice_theme_zpf || {};
    const codes = new Set<string>();
    for (const p of parents) {
      const compOpts = this.compositeOptionsForParent(p);
      if (compOpts.length > 1) {
        const targeted = this.getTargetedKeysForParent(p);
        for (const opt of compOpts) {
          if (opt.type_portee === 'Thème' && targeted.has(opt.key) && matrice[opt.code_portee]) {
            for (const c of matrice[opt.code_portee]) {
              codes.add(c);
            }
          }
        }
      } else {
        for (const portee of this.store.dispositionPortees(p)) {
          if (portee.type_portee === 'Thème' && matrice[portee.code_portee]) {
            for (const c of matrice[portee.code_portee]) {
              codes.add(c);
            }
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

  private get texteDispositions(): Disposition[] {
    const tid = Number(this.idTexte);
    if (!tid) return [];
    return this.store.dispositions().filter((d) => d.id_texte === tid);
  }

  private normalizeSearchText(raw: string | null | undefined): string {
    return normalizeSearchText(raw);
  }

  private normalizeArticleKey(raw: string | null | undefined): string {
    return this.normalizeSearchText(this.store.formatArticle(raw));
  }

  private normalizeAlineaKey(raw: string | null | undefined): string {
    return this.normalizeSearchText(this.store.formatAlinea(raw));
  }

  get existingArticleOptions(): RefSuggestion[] {
    const map = new Map<
      string,
      { value: string; label: string; count: number; alineas: Set<string> }
    >();
    for (const d of this.texteDispositions) {
      const raw = (d.article || '').trim();
      if (!raw) continue;
      const label = this.store.formatArticle(raw);
      const key = this.normalizeArticleKey(raw);
      let entry = map.get(key);
      if (!entry) {
        entry = { value: raw, label, count: 0, alineas: new Set<string>() };
        map.set(key, entry);
      } else if (
        raw.toLowerCase() === label.toLowerCase() &&
        entry.value.toLowerCase() !== entry.label.toLowerCase()
      ) {
        entry.value = raw;
        entry.label = label;
      }
      entry.count += 1;
      const aliKey = this.normalizeAlineaKey(d.alinea);
      if (aliKey) {
        entry.alineas.add(aliKey);
      }
    }
    return [...map.values()]
      .sort((a, b) => a.label.localeCompare(b.label, 'fr', { numeric: true, sensitivity: 'base' }))
      .map((entry) => ({
        value: entry.value,
        label: entry.label,
        count: entry.count,
        alineaCount: entry.alineas.size,
      }));
  }

  get filteredArticleOptions(): RefSuggestion[] {
    const all = this.existingArticleOptions;
    if (!this.articleFilterDirty) return all;
    const q = this.normalizeSearchText(this.article);
    if (!q) return all;
    return all.filter(
      (opt) =>
        this.normalizeSearchText(opt.value).includes(q) ||
        this.normalizeSearchText(opt.label).includes(q),
    );
  }

  get articleExactMatchExists(): boolean {
    const key = this.normalizeArticleKey(this.article);
    if (!key) return true;
    return this.existingArticleOptions.some((opt) => this.normalizeArticleKey(opt.value) === key);
  }

  get showArticleDropdown(): boolean {
    return this.articleDropdownOpen && this.existingArticleOptions.length > 0;
  }

  get existingAlineaGroups(): { forArticle: RefSuggestion[]; others: RefSuggestion[] } {
    const currentArtKey = this.normalizeArticleKey(this.article);

    const forArticleMap = new Map<string, { value: string; label: string; count: number }>();
    const allMap = new Map<string, { value: string; label: string; count: number }>();

    for (const d of this.texteDispositions) {
      const aliRaw = (d.alinea || '').trim();
      if (!aliRaw) continue;
      const aliLabel = this.store.formatAlinea(aliRaw);
      const aliKey = this.normalizeAlineaKey(aliRaw);

      let allEntry = allMap.get(aliKey);
      if (!allEntry) {
        allEntry = { value: aliRaw, label: aliLabel, count: 0 };
        allMap.set(aliKey, allEntry);
      } else if (
        aliRaw.toLowerCase() === aliLabel.toLowerCase() &&
        allEntry.value.toLowerCase() !== allEntry.label.toLowerCase()
      ) {
        allEntry.value = aliRaw;
        allEntry.label = aliLabel;
      }
      allEntry.count += 1;

      if (currentArtKey) {
        const dArtKey = this.normalizeArticleKey(d.article);
        if (dArtKey && dArtKey === currentArtKey) {
          let artEntry = forArticleMap.get(aliKey);
          if (!artEntry) {
            artEntry = { value: aliRaw, label: aliLabel, count: 0 };
            forArticleMap.set(aliKey, artEntry);
          } else if (
            aliRaw.toLowerCase() === aliLabel.toLowerCase() &&
            artEntry.value.toLowerCase() !== artEntry.label.toLowerCase()
          ) {
            artEntry.value = aliRaw;
            artEntry.label = aliLabel;
          }
          artEntry.count += 1;
        }
      }
    }

    const sortFn = (a: { label: string }, b: { label: string }) =>
      a.label.localeCompare(b.label, 'fr', { numeric: true, sensitivity: 'base' });

    const forArticle: RefSuggestion[] = [...forArticleMap.values()]
      .sort(sortFn)
      .map((entry) => ({
        value: entry.value,
        label: entry.label,
        count: entry.count,
      }));
    const forArticleKeys = new Set(forArticleMap.keys());

    const others: RefSuggestion[] = [...allMap.entries()]
      .filter(([key]) => !forArticleKeys.has(key))
      .map(([, entry]) => entry)
      .sort(sortFn)
      .map((entry) => ({
        value: entry.value,
        label: entry.label,
        count: entry.count,
      }));

    return { forArticle, others };
  }

  get totalExistingAlineasCount(): number {
    const groups = this.existingAlineaGroups;
    return groups.forArticle.length + groups.others.length;
  }

  get filteredAlineaGroups(): { forArticle: RefSuggestion[]; others: RefSuggestion[] } {
    const groups = this.existingAlineaGroups;
    if (!this.alineaFilterDirty) return groups;
    const q = this.normalizeSearchText(this.alinea);
    if (!q) return groups;
    const pred = (opt: RefSuggestion) =>
      this.normalizeSearchText(opt.value).includes(q) ||
      this.normalizeSearchText(opt.label).includes(q);
    return {
      forArticle: groups.forArticle.filter(pred),
      others: groups.others.filter(pred),
    };
  }

  get flatFilteredAlineaOptions(): RefSuggestion[] {
    const g = this.filteredAlineaGroups;
    return [...g.forArticle, ...g.others];
  }

  get alineaExactMatchExists(): boolean {
    const key = this.normalizeAlineaKey(this.alinea);
    if (!key) return true;
    const g = this.existingAlineaGroups;
    return [...g.forArticle, ...g.others].some(
      (opt) => this.normalizeAlineaKey(opt.value) === key,
    );
  }

  get showAlineaDropdown(): boolean {
    return this.alineaDropdownOpen && this.totalExistingAlineasCount > 0;
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (!target?.closest('.field-combobox--article')) {
      this.articleDropdownOpen = false;
      this.articleActiveIndex = -1;
    }
    if (!target?.closest('.field-combobox--alinea')) {
      this.alineaDropdownOpen = false;
      this.alineaActiveIndex = -1;
    }
  }

  onArticleFocus(): void {
    this.alineaDropdownOpen = false;
    this.alineaActiveIndex = -1;
    this.articleFilterDirty = false;
    this.articleActiveIndex = -1;
    if (this.existingArticleOptions.length > 0) {
      this.articleDropdownOpen = true;
    }
  }

  onArticleInput(val: string): void {
    this.article = val;
    this.articleFilterDirty = true;
    this.articleActiveIndex = -1;
    if (this.existingArticleOptions.length > 0) {
      this.articleDropdownOpen = true;
    }
  }

  toggleArticleDropdown(inputEl?: HTMLInputElement): void {
    this.alineaDropdownOpen = false;
    this.articleDropdownOpen = !this.articleDropdownOpen;
    this.articleFilterDirty = false;
    this.articleActiveIndex = -1;
    if (this.articleDropdownOpen) {
      inputEl?.focus();
    }
  }

  selectArticle(value: string): void {
    this.article = value;
    this.articleDropdownOpen = false;
    this.articleFilterDirty = false;
    this.articleActiveIndex = -1;
  }

  clearArticle(inputEl?: HTMLInputElement): void {
    this.article = '';
    this.articleFilterDirty = false;
    this.articleActiveIndex = -1;
    if (this.existingArticleOptions.length > 0) {
      this.articleDropdownOpen = true;
    }
    inputEl?.focus();
  }

  isArticleSelected(opt: RefSuggestion): boolean {
    const key = this.normalizeArticleKey(this.article);
    if (!key) return false;
    return this.normalizeArticleKey(opt.value) === key;
  }

  onArticleKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      this.articleDropdownOpen = false;
      this.articleActiveIndex = -1;
      return;
    }
    const opts = this.filteredArticleOptions;
    if (event.key === 'ArrowDown') {
      if (this.existingArticleOptions.length > 0) {
        event.preventDefault();
        if (!this.articleDropdownOpen) {
          this.articleDropdownOpen = true;
          this.articleActiveIndex = opts.length > 0 ? 0 : -1;
        } else if (opts.length > 0) {
          this.articleActiveIndex = (this.articleActiveIndex + 1) % opts.length;
        }
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      if (this.articleDropdownOpen && opts.length > 0) {
        event.preventDefault();
        this.articleActiveIndex =
          this.articleActiveIndex <= 0 ? opts.length - 1 : this.articleActiveIndex - 1;
      }
      return;
    }
    if (event.key === 'Enter' && this.articleDropdownOpen) {
      event.preventDefault();
      if (this.articleActiveIndex >= 0 && this.articleActiveIndex < opts.length) {
        this.selectArticle(opts[this.articleActiveIndex].value);
      } else {
        this.articleDropdownOpen = false;
        this.articleActiveIndex = -1;
      }
    }
  }

  onAlineaFocus(): void {
    this.articleDropdownOpen = false;
    this.articleActiveIndex = -1;
    this.alineaFilterDirty = false;
    this.alineaActiveIndex = -1;
    if (this.totalExistingAlineasCount > 0) {
      this.alineaDropdownOpen = true;
    }
  }

  onAlineaInput(val: string): void {
    this.alinea = val;
    this.alineaFilterDirty = true;
    this.alineaActiveIndex = -1;
    if (this.totalExistingAlineasCount > 0) {
      this.alineaDropdownOpen = true;
    }
  }

  toggleAlineaDropdown(inputEl?: HTMLInputElement): void {
    this.articleDropdownOpen = false;
    this.alineaDropdownOpen = !this.alineaDropdownOpen;
    this.alineaFilterDirty = false;
    this.alineaActiveIndex = -1;
    if (this.alineaDropdownOpen) {
      inputEl?.focus();
    }
  }

  selectAlinea(value: string): void {
    this.alinea = value;
    this.alineaDropdownOpen = false;
    this.alineaFilterDirty = false;
    this.alineaActiveIndex = -1;
  }

  clearAlinea(inputEl?: HTMLInputElement): void {
    this.alinea = '';
    this.alineaFilterDirty = false;
    this.alineaActiveIndex = -1;
    if (this.totalExistingAlineasCount > 0) {
      this.alineaDropdownOpen = true;
    }
    inputEl?.focus();
  }

  isAlineaSelected(opt: RefSuggestion): boolean {
    const key = this.normalizeAlineaKey(this.alinea);
    if (!key) return false;
    return this.normalizeAlineaKey(opt.value) === key;
  }

  onAlineaKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      this.alineaDropdownOpen = false;
      this.alineaActiveIndex = -1;
      return;
    }
    const opts = this.flatFilteredAlineaOptions;
    if (event.key === 'ArrowDown') {
      if (this.totalExistingAlineasCount > 0) {
        event.preventDefault();
        if (!this.alineaDropdownOpen) {
          this.alineaDropdownOpen = true;
          this.alineaActiveIndex = opts.length > 0 ? 0 : -1;
        } else if (opts.length > 0) {
          this.alineaActiveIndex = (this.alineaActiveIndex + 1) % opts.length;
        }
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      if (this.alineaDropdownOpen && opts.length > 0) {
        event.preventDefault();
        this.alineaActiveIndex =
          this.alineaActiveIndex <= 0 ? opts.length - 1 : this.alineaActiveIndex - 1;
      }
      return;
    }
    if (event.key === 'Enter' && this.alineaDropdownOpen) {
      event.preventDefault();
      if (this.alineaActiveIndex >= 0 && this.alineaActiveIndex < opts.length) {
        this.selectAlinea(opts[this.alineaActiveIndex].value);
      } else {
        this.alineaDropdownOpen = false;
        this.alineaActiveIndex = -1;
      }
    }
  }

  get availableZones(): Zone[] {
    const tid = Number(this.idTexte);
    const allZones = this.store.zones();
    const linked = allZones.filter((z) => (z.texte_ids || []).includes(tid));
    return linked.length ? linked : allZones;
  }

  get porteeSearch(): string {
    if (this.activePorteeTab === 'Qualificatif') {
      return this.qualificatifSearch;
    }
    if (this.activePorteeTab === 'Thème') return this.themeSearch;
    return this.activiteSearch;
  }

  set porteeSearch(value: string) {
    if (this.activePorteeTab === 'Qualificatif') {
      this.qualificatifSearch = value;
    } else if (this.activePorteeTab === 'Thème') {
      this.themeSearch = value;
    } else {
      this.activiteSearch = value;
    }
  }

  get selectedActiviteCodes(): string[] {
    const codes = new Set<string>(
      this.selectedPortees
        .filter((p) => p.type_portee === 'Activité')
        .map((p) => p.code_portee),
    );
    if (this.selectedParents.length > 0) {
      for (const p of this.selectedParents) {
        const targeted = this.getTargetedKeysForParent(p);
        for (const opt of this.targetableOptionsForParent(p)) {
          if (opt.type_portee === 'Activité' && targeted.has(opt.key)) {
            codes.add(opt.code_portee);
          }
        }
      }
    }
    return [...codes];
  }

  get filteredThemes(): NomenclatureItem[] {
    const q = this.themeSearch.trim();
    const themes = this.store.referentiel()?.nomenclatures?.THEME ?? [];
    if (!q) return themes;

    const idx = this.store.themesSearchIndex();
    if (this.themesMemo && this.themesMemo.indexRef === idx && this.themesMemo.query === q) {
      return this.themesMemo.result;
    }
    const result = idx.filterRanked(q);
    this.themesMemo = { indexRef: idx, query: q, result };
    return result;
  }

  get filteredActivites(): ActiviteZpf[] {
    const q = this.activiteSearch.trim();
    const acts = this.store.referentiel()?.activites_zpf ?? [];
    if (!q) return acts;

    const idx = this.store.activitesSearchIndex();
    if (
      this.activitesMemo &&
      this.activitesMemo.indexRef === idx &&
      this.activitesMemo.query === q
    ) {
      return this.activitesMemo.result;
    }
    const result = idx.filterRanked(q);
    this.activitesMemo = { indexRef: idx, query: q, result };
    return result;
  }

  get visibleActivites(): ActiviteZpf[] {
    return this.filteredActivites.slice(0, 120);
  }

  get extraActivitesCount(): number {
    return Math.max(0, this.filteredActivites.length - 120);
  }

  get filteredQualificatifGroups(): QualificatifGroup[] {
    const ref = this.store.referentiel();
    if (!ref) return [];

    const q = this.qualificatifSearch.trim();
    const selectedActs = this.selectedActiviteCodes;
    const selectedQualifsKey = this.selectedPortees
      .filter((p) => p.type_portee === 'Qualificatif')
      .map((p) => p.code_portee)
      .join(',');
    const attrsIdx = this.store.attributsTransversauxSearchIndex();
    const pratsIdx = this.store.pratiquesAssocieesSearchIndex();
    const memoKey = `${q}|${this.showAllPratiques ? '1' : '0'}|${selectedActs.join(',')}|${selectedQualifsKey}`;

    if (
      this.qualifsMemo &&
      this.qualifsMemo.key === memoKey &&
      this.qualifsMemo.attrsRef === attrsIdx &&
      this.qualifsMemo.pratsRef === pratsIdx
    ) {
      return this.qualifsMemo.result;
    }

    if (!q) {
      const groups: QualificatifGroup[] = [];
      const transMap: Record<string, QualificatifOption[]> = {};
      for (const a of ref.attributs_transversaux || []) {
        (transMap[a.attribut] ??= []).push({ ...a, type: 'transversal' });
      }
      for (const [k, items] of Object.entries(transMap)) {
        groups.push({ title: `Transversal · ${k}`, items });
      }

      const pratMap: Record<string, QualificatifOption[]> = {};
      for (const p of ref.pratiques_associees || []) {
        const matchBranch =
          this.showAllPratiques ||
          this.isPorteeSelected('Qualificatif', p.code) ||
          selectedActs.some(
            (c) =>
              c === p.branche ||
              c.startsWith(p.branche + '.') ||
              p.branche.startsWith(c + '.'),
          );
        if (!matchBranch) continue;
        const key = `${p.branche_label} — ${p.attribut}`;
        (pratMap[key] ??= []).push({ ...p, type: 'pratique' });
      }
      for (const [k, items] of Object.entries(pratMap)) {
        groups.push({ title: `Pratique · ${k}`, items });
      }

      this.qualifsMemo = { key: memoKey, attrsRef: attrsIdx, pratsRef: pratsIdx, result: groups };
      return groups;
    }

    const scoredGroups: Array<{ title: string; maxScore: number; order: number; items: QualificatifOption[] }> = [];
    let groupOrder = 0;

    const transHitsByGroup = new Map<string, { maxScore: number; order: number; items: QualificatifOption[] }>();
    for (const hit of attrsIdx.search(q)) {
      const a = hit.item;
      const title = `Transversal · ${a.attribut}`;
      let entry = transHitsByGroup.get(title);
      if (!entry) {
        entry = { maxScore: hit.score, order: groupOrder++, items: [] };
        transHitsByGroup.set(title, entry);
      } else if (hit.score > entry.maxScore) {
        entry.maxScore = hit.score;
      }
      entry.items.push({ ...a, type: 'transversal' });
    }
    for (const [title, entry] of transHitsByGroup.entries()) {
      scoredGroups.push({ title, ...entry });
    }

    const pratHitsByGroup = new Map<string, { maxScore: number; order: number; items: QualificatifOption[] }>();
    for (const hit of pratsIdx.search(q)) {
      const p = hit.item;
      const title = `Pratique · ${p.branche_label} — ${p.attribut}`;
      let entry = pratHitsByGroup.get(title);
      if (!entry) {
        entry = { maxScore: hit.score, order: groupOrder++, items: [] };
        pratHitsByGroup.set(title, entry);
      } else if (hit.score > entry.maxScore) {
        entry.maxScore = hit.score;
      }
      entry.items.push({ ...p, type: 'pratique' });
    }
    for (const [title, entry] of pratHitsByGroup.entries()) {
      scoredGroups.push({ title, ...entry });
    }

    scoredGroups.sort((a, b) => b.maxScore - a.maxScore || a.order - b.order);
    const result = scoredGroups.map(({ title, items }) => ({ title, items }));
    this.qualifsMemo = { key: memoKey, attrsRef: attrsIdx, pratsRef: pratsIdx, result };
    return result;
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
    this.parentTargetKeysByParentId = {};
    this.parentSearch = '';
    this.showParentPicker = false;
    this.articleDropdownOpen = false;
    this.alineaDropdownOpen = false;
  }

  private enterMultiParentMode(prevParent?: Disposition): void {
    if (prevParent && !this.parentTargetKeysByParentId[prevParent.id_disposition]) {
      const prevOpts = this.compositeOptionsForParent(prevParent);
      if (prevOpts.length > 1) {
        const prevKeys = new Set(prevOpts.map((o) => o.key));
        const chosenOnPrev = this.selectedPortees
          .map((p) => this.porteeKey(p))
          .filter((k) => prevKeys.has(k));

        if (chosenOnPrev.length > 0) {
          this.parentTargetKeysByParentId = {
            ...this.parentTargetKeysByParentId,
            [prevParent.id_disposition]: chosenOnPrev,
          };
        }
      }
    }
  }

  private transitionFromMultiToSingleParent(remainingParent: Disposition): void {
    for (const opt of this.parentPorteeOptionsFor(remainingParent)) {
      if (opt.legacyAttr && !this.legacyAttrByCode[opt.code_portee]) {
        this.legacyAttrByCode[opt.code_portee] = opt.legacyAttr;
      }
    }
  }

  isParentSelected(id: number): boolean {
    return this.selectedParentIds.includes(id);
  }

  toggleParent(id: number, checked: boolean): void {
    const prevParents = this.selectedParents;
    const wasEmpty = prevParents.length === 0;
    if (checked) {
      if (!this.selectedParentIds.includes(id)) {
        this.selectedParentIds = [...this.selectedParentIds, id];
      }
      if (prevParents.length <= 1 && this.selectedParents.length > 1) {
        this.enterMultiParentMode(prevParents.length === 1 ? prevParents[0] : undefined);
      }
      if (wasEmpty && !this.regimeTouched && this.regime === 'Interdit strict') {
        this.regime = 'Autorisé conformément au droit commun';
      }
    } else {
      this.removeParent(id);
    }
  }

  removeParent(id: number): void {
    const prevParents = this.selectedParents;
    this.selectedParentIds = this.selectedParentIds.filter((pid) => pid !== id);
    const nextTargets = { ...this.parentTargetKeysByParentId };
    const nextParents = this.selectedParents;
    if (prevParents.length > 1 && nextParents.length === 1) {
      this.transitionFromMultiToSingleParent(nextParents[0]);
    }
    delete nextTargets[id];
    this.parentTargetKeysByParentId = nextTargets;
  }

  selectAllFilteredParents(): void {
    const prevParents = this.selectedParents;
    const wasEmpty = prevParents.length === 0;
    const next = new Set(this.selectedParentIds);
    for (const c of this.filteredParentCandidates) {
      next.add(c.id_disposition);
    }
    this.selectedParentIds = [...next];
    if (prevParents.length <= 1 && this.selectedParents.length > 1) {
      this.enterMultiParentMode(prevParents.length === 1 ? prevParents[0] : undefined);
    }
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
    this.parentTargetKeysByParentId = {};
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

  toggleParentPorteeSuggestion(sug: ParentPorteeSuggestion): void {
    if (sug.legacyAttr && !this.legacyAttrByCode[sug.code_portee]) {
      this.legacyAttrByCode[sug.code_portee] = sug.legacyAttr;
    }
    const alreadySelected = this.isPorteeSelected(sug.type_portee, sug.code_portee);
    this.togglePortee(sug.type_portee, sug.code_portee, !alreadySelected);
  }

  applyAllParentPortees(): void {
    const parents = this.selectedParents;
    if (!parents.length) return;

    for (const sug of this.parentPorteeSuggestions) {
      if (sug.legacyAttr && !this.legacyAttrByCode[sug.code_portee]) {
        this.legacyAttrByCode[sug.code_portee] = sug.legacyAttr;
      }
    }

    // Si 1 seule disposition parente et aucune portée encore choisie, on préserve aussi connecteurs et parenthèses
    if (parents.length === 1 && this.selectedPortees.length === 0) {
      const parent = parents[0];
      const copied: DispositionPorteeSelection[] = this.store
        .dispositionPortees(parent)
        .filter((p) => (p.type_portee as string) !== 'Texte')
        .map((p, idx) => ({
          type_portee: p.type_portee,
          code_portee: p.code_portee,
          connecteur:
            idx === 0
              ? null
              : this.store.effectiveConnector(
                  p.connecteur,
                  p.type_portee === 'Qualificatif' ? 'ET' : 'OU',
                ),
          open_parens: normalizeParenCount(p.open_parens),
          close_parens: normalizeParenCount(p.close_parens),
        }));

      for (const a of parent.attributs || []) {
        if (!a.code) continue;
        if (!copied.some((p) => p.type_portee === 'Qualificatif' && p.code_portee === a.code)) {
          copied.push({
            type_portee: 'Qualificatif',
            code_portee: a.code,
            connecteur:
              copied.length === 0 ? null : this.store.effectiveConnector(a.connecteur, 'ET'),
            open_parens: 0,
            close_parens: 0,
          });
        }
      }

      this.selectedPortees = this.normalizePorteesConnectors(copied);
      return;
    }

    for (const sug of this.parentPorteeSuggestions) {
      if (!this.isPorteeSelected(sug.type_portee, sug.code_portee)) {
        this.togglePortee(sug.type_portee, sug.code_portee, true);
      }
    }
  }

  clearParentPortees(): void {
    for (const sug of this.parentPorteeSuggestions) {
      if (this.isPorteeSelected(sug.type_portee, sug.code_portee)) {
        this.togglePortee(sug.type_portee, sug.code_portee, false);
      }
    }
  }

  applyMatrixSuggestion(code: string): void {
    this.activePorteeTab = 'Activité';
    const alreadySelected = this.isPorteeSelected('Activité', code);
    this.togglePortee('Activité', code, !alreadySelected);
  }

  isPorteeSelected(type: TypePortee, code: string): boolean {
    return this.selectedPortees.some((p) => p.type_portee === type && p.code_portee === code);
  }

  private qualificatifAttributName(code: string): string {
    const ref = this.store.qualificatifsByCode()[code];
    if (ref?.attribut) return ref.attribut;
    return this.legacyAttrByCode[code]?.attribut || '';
  }

  private normalizePorteesConnectors(
    list: DispositionPorteeSelection[],
  ): DispositionPorteeSelection[] {
    return list.map((p, idx) => ({
      ...p,
      connecteur:
        idx === 0
          ? null
          : this.store.effectiveConnector(
              p.connecteur,
              p.type_portee === 'Qualificatif' ? 'ET' : 'OU',
            ),
      open_parens: normalizeParenCount(p.open_parens),
      close_parens: normalizeParenCount(p.close_parens),
    }));
  }

  get parenAnalysis(): ParenAnalysis {
    return analyzeParentheses(this.selectedPortees);
  }

  openParensRange(p: DispositionPorteeSelection): number[] {
    return parenRange(p.open_parens);
  }

  closeParensRange(p: DispositionPorteeSelection): number[] {
    return parenRange(p.close_parens);
  }

  isParenUnmatched(side: ParenSide, itemIndex: number, parenIndex: number): boolean {
    const key = parenKey(side, itemIndex, parenIndex);
    const analysis = this.parenAnalysis;
    return side === 'open'
      ? analysis.unmatchedOpenKeys.has(key)
      : analysis.unmatchedCloseKeys.has(key);
  }

  isParenHighlighted(side: ParenSide, itemIndex: number, parenIndex: number): boolean {
    if (!this.hoveredParenKey) return false;
    const key = parenKey(side, itemIndex, parenIndex);
    if (this.hoveredParenKey === key) return true;
    return this.parenAnalysis.pairPartnerMap.get(this.hoveredParenKey) === key;
  }

  setHoveredParen(side: ParenSide, itemIndex: number, parenIndex: number): void {
    this.hoveredParenKey = parenKey(side, itemIndex, parenIndex);
  }

  clearHoveredParen(): void {
    this.hoveredParenKey = null;
  }

  porteeConnector(p: DispositionPorteeSelection): LogicalConnector {
    return this.store.effectiveConnector(
      p.connecteur,
      p.type_portee === 'Qualificatif' ? 'ET' : 'OU',
    );
  }

  porteeDisplayLabel(p: DispositionPorteeSelection): string {
    return this.store.porteeLabel(
      p.type_portee,
      p.code_portee,
      Object.values(this.legacyAttrByCode),
    );
  }

  togglePortee(type: TypePortee, code: string, checked: boolean): void {
    if (checked) {
      if (!this.isPorteeSelected(type, code)) {
        const prev = this.selectedPortees[this.selectedPortees.length - 1];
        let defaultConn: LogicalConnector | null = null;
        if (prev) {
          if (type === 'Qualificatif') {
            if (prev.type_portee === 'Qualificatif') {
              const prevAttr = this.qualificatifAttributName(prev.code_portee);
              const curAttr = this.qualificatifAttributName(code);
              defaultConn = prevAttr && curAttr && prevAttr === curAttr ? 'OU' : 'ET';
            } else {
              defaultConn = 'ET';
            }
          } else {
            defaultConn = 'OU';
          }
        }
        this.selectedPortees = this.normalizePorteesConnectors([
          ...this.selectedPortees,
          {
            type_portee: type,
            code_portee: code,
            connecteur: defaultConn,
            open_parens: 0,
            close_parens: 0,
          },
        ]);
      }
    } else {
      const idx = this.selectedPortees.findIndex(
        (p) => p.type_portee === type && p.code_portee === code,
      );
      if (idx >= 0) {
        this.selectedPortees = this.normalizePorteesConnectors(
          removePorteeAt(this.selectedPortees, idx),
        );
      }
    }
  }

  removePortee(type: TypePortee, code: string): void {
    const idx = this.selectedPortees.findIndex(
      (p) => p.type_portee === type && p.code_portee === code,
    );
    if (idx < 0) return;
    this.selectedPortees = this.normalizePorteesConnectors(
      removePorteeAt(this.selectedPortees, idx),
    );
  }

  movePorteeBy(index: number, delta: -1 | 1): void {
    const target = index + delta;
    if (target < 0 || target >= this.selectedPortees.length) return;
    this.selectedPortees = this.normalizePorteesConnectors(
      reorderPorteeItem(this.selectedPortees, index, target),
    );
  }

  movePorteeTo(fromIdx: number, toIdx: number): void {
    this.selectedPortees = this.normalizePorteesConnectors(
      reorderPorteeItem(this.selectedPortees, fromIdx, toIdx),
    );
  }

  addParentheses(): void {
    if (this.selectedPortees.length < 2) return;
    this.selectedPortees = this.normalizePorteesConnectors(
      addParenthesisPair(this.selectedPortees),
    );
  }

  clearParentheses(): void {
    this.selectedPortees = this.normalizePorteesConnectors(
      clearAllParentheses(this.selectedPortees),
    );
    this.hoveredParenKey = null;
  }

  moveParenBy(side: ParenSide, itemIndex: number, delta: -1 | 1): void {
    const target = itemIndex + delta;
    if (target < 0 || target >= this.selectedPortees.length) return;
    this.selectedPortees = this.normalizePorteesConnectors(
      moveParen(this.selectedPortees, side, itemIndex, target),
    );
    this.hoveredParenKey = null;
  }

  moveParenTo(side: ParenSide, fromIdx: number, toIdx: number): void {
    this.selectedPortees = this.normalizePorteesConnectors(
      moveParen(this.selectedPortees, side, fromIdx, toIdx),
    );
    this.hoveredParenKey = null;
  }

  removeParen(side: ParenSide, itemIndex: number, parenIndex: number): void {
    this.selectedPortees = this.normalizePorteesConnectors(
      removeParenAt(this.selectedPortees, side, itemIndex, parenIndex),
    );
    this.hoveredParenKey = null;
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

  // ---- Drag & drop (portées, connecteurs & parenthèses) ----

  onPorteeDragStart(event: DragEvent, index: number): void {
    this.dragState = { kind: 'portee', index };
    this.dropHint = null;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', `portee:${index}`);
    }
  }

  onConnectorDragStart(event: DragEvent, index: number): void {
    this.dragState = { kind: 'connector', index };
    this.dropHint = null;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', `connector:${index}`);
    }
  }

  onParenDragStart(event: DragEvent, side: ParenSide, itemIndex: number, parenIndex: number): void {
    this.dragState = { kind: 'paren', side, itemIndex, parenIndex };
    this.dropHint = null;
    this.hoveredParenKey = null;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', `paren:${side}:${itemIndex}:${parenIndex}`);
    }
  }

  onPorteeDragOver(event: DragEvent, targetIndex: number): void {
    if (!this.dragState) return;
    if (this.dragState.kind === 'connector') return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    const targetEl = event.currentTarget as HTMLElement | null;
    const rect = targetEl?.getBoundingClientRect();
    const isLeftHalf = rect ? event.clientX < rect.left + rect.width / 2 : true;

    if (this.dragState.kind === 'portee') {
      this.dropHint = {
        kind: 'portee',
        targetIndex,
        placement: isLeftHalf ? 'before' : 'after',
      };
    } else if (this.dragState.kind === 'paren') {
      const n = this.selectedPortees.length;
      const computedTarget =
        this.dragState.side === 'open'
          ? isLeftHalf
            ? targetIndex
            : Math.min(targetIndex + 1, n - 1)
          : isLeftHalf
            ? Math.max(targetIndex - 1, 0)
            : targetIndex;
      this.dropHint = {
        kind: 'paren',
        side: this.dragState.side,
        targetIndex: computedTarget,
      };
    }
  }

  onPorteeDrop(event: DragEvent, targetIndex: number): void {
    if (!this.dragState) return;
    event.preventDefault();
    if (this.dragState.kind === 'portee') {
      const placement =
        this.dropHint?.kind === 'portee' && this.dropHint.targetIndex === targetIndex
          ? this.dropHint.placement
          : 'before';
      const insertSlot = placement === 'before' ? targetIndex : targetIndex + 1;
      const toIdx = this.dragState.index < insertSlot ? insertSlot - 1 : insertSlot;
      this.movePorteeTo(this.dragState.index, toIdx);
    } else if (this.dragState.kind === 'paren') {
      const finalTarget =
        this.dropHint?.kind === 'paren' ? this.dropHint.targetIndex : targetIndex;
      this.moveParenTo(this.dragState.side, this.dragState.itemIndex, finalTarget);
    }
    this.onDragEnd();
  }

  onConnectorDragOver(event: DragEvent, targetIndex: number): void {
    if (!this.dragState) return;
    if (this.dragState.kind === 'portee') return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    if (this.dragState.kind === 'connector') {
      this.dropHint = { kind: 'connector', targetIndex };
    } else if (this.dragState.kind === 'paren') {
      const target = this.dragState.side === 'open' ? targetIndex : Math.max(targetIndex - 1, 0);
      this.dropHint = { kind: 'paren', side: this.dragState.side, targetIndex: target };
    }
  }

  onConnectorDrop(event: DragEvent, targetIndex: number): void {
    if (!this.dragState) return;
    event.preventDefault();
    if (this.dragState.kind === 'connector') {
      this.selectedPortees = this.normalizePorteesConnectors(
        reorderConnectorSlot(this.selectedPortees, this.dragState.index, targetIndex, (p) =>
          this.porteeConnector(p),
        ),
      );
    } else if (this.dragState.kind === 'paren') {
      const target = this.dragState.side === 'open' ? targetIndex : Math.max(targetIndex - 1, 0);
      this.moveParenTo(this.dragState.side, this.dragState.itemIndex, target);
    }
    this.onDragEnd();
  }

  onParenDragOver(event: DragEvent, targetSide: ParenSide, targetItemIndex: number): void {
    if (!this.dragState) return;
    if (this.dragState.kind === 'connector') return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    if (this.dragState.kind === 'paren') {
      this.dropHint = {
        kind: 'paren',
        side: this.dragState.side,
        targetIndex: targetItemIndex,
      };
    } else if (this.dragState.kind === 'portee') {
      this.dropHint = {
        kind: 'portee',
        targetIndex: targetItemIndex,
        placement: targetSide === 'open' ? 'before' : 'after',
      };
    }
  }

  onParenDrop(event: DragEvent, targetSide: ParenSide, targetItemIndex: number): void {
    if (!this.dragState) return;
    event.preventDefault();
    if (this.dragState.kind === 'paren') {
      this.moveParenTo(this.dragState.side, this.dragState.itemIndex, targetItemIndex);
    } else if (this.dragState.kind === 'portee') {
      const insertSlot = targetSide === 'open' ? targetItemIndex : targetItemIndex + 1;
      const toIdx = this.dragState.index < insertSlot ? insertSlot - 1 : insertSlot;
      this.movePorteeTo(this.dragState.index, toIdx);
    }
    this.onDragEnd();
  }

  onDragEnd(): void {
    this.dragState = null;
    this.dropHint = null;
  }

  isPorteeDragging(index: number): boolean {
    return this.dragState?.kind === 'portee' && this.dragState.index === index;
  }

  isPorteeDropBefore(index: number): boolean {
    return (
      (this.dropHint?.kind === 'portee' &&
        this.dropHint.targetIndex === index &&
        this.dropHint.placement === 'before') ||
      (this.dropHint?.kind === 'paren' &&
        this.dropHint.side === 'open' &&
        this.dropHint.targetIndex === index)
    );
  }

  isPorteeDropAfter(index: number): boolean {
    return (
      (this.dropHint?.kind === 'portee' &&
        this.dropHint.targetIndex === index &&
        this.dropHint.placement === 'after') ||
      (this.dropHint?.kind === 'paren' &&
        this.dropHint.side === 'close' &&
        this.dropHint.targetIndex === index)
    );
  }

  isConnectorDragging(index: number): boolean {
    return this.dragState?.kind === 'connector' && this.dragState.index === index;
  }

  isConnectorDropTarget(index: number): boolean {
    return (
      this.dropHint?.kind === 'connector' &&
      this.dropHint.targetIndex === index &&
      this.dragState?.kind === 'connector' &&
      this.dragState.index !== index
    );
  }

  isParenDragging(side: ParenSide, itemIndex: number, parenIndex: number): boolean {
    return (
      this.dragState?.kind === 'paren' &&
      this.dragState.side === side &&
      this.dragState.itemIndex === itemIndex &&
      this.dragState.parenIndex === parenIndex
    );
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

  private buildAttributsFromPortees(
    portees: DispositionPorteeSelection[],
  ): DispositionAttribut[] {
    const byCode = this.store.qualificatifsByCode();
    const qualifs = portees.filter((p) => p.type_portee === 'Qualificatif');
    return qualifs.map((p, idx) => {
      const ref = byCode[p.code_portee];
      const legacy = this.legacyAttrByCode[p.code_portee];
      const attrLabel = ref
        ? ref.parent_valeur
          ? `${ref.attribut} — ${ref.parent_valeur}`
          : ref.attribut
        : legacy?.attribut || 'Qualificatif';
      return {
        attribut: attrLabel,
        code: p.code_portee,
        valeur: ref?.valeur || legacy?.valeur || p.code_portee,
        type: ref?.type || legacy?.type || 'transversal',
        connecteur: idx === 0 ? null : this.porteeConnector(p),
      };
    });
  }

  async onSubmit(): Promise<void> {
    const trimmedVerbatim = this.verbatim.trim();
    if (!trimmedVerbatim) {
      this.ui.showToast('Veuillez renseigner le verbatim (phrase source du texte).', true);
      return;
    }

    const analysis = this.parenAnalysis;
    if (!analysis.balanced) {
      this.ui.showToast(
        analysis.error || 'Les parenthèses doivent être équilibrées avant enregistrement.',
        true,
      );
      return;
    }

    const activeParentIds = this.isEdit
      ? []
      : this.selectedParents.map((p) => p.id_disposition);
    const singleCreateMode = !this.isEdit && activeParentIds.length === 1;
    const multiMode = !this.isEdit && activeParentIds.length > 1;

    if (!singleCreateMode && !multiMode && !this.selectedPortees.length) {
      this.ui.showToast(
        'Sélectionnez au moins une portée (activité ZPF, thème transversal ou qualificatif).',
        true,
      );
      return;
    }

    const serializePorteesList = (
      list: DispositionPorteeSelection[],
    ): DispositionPorteeSelection[] =>
      this.normalizePorteesConnectors(list).map((p) => {
        const entry: DispositionPorteeSelection = {
          type_portee: p.type_portee,
          code_portee: p.code_portee,
          connecteur: p.connecteur ?? null,
        };
        const openP = normalizeParenCount(p.open_parens);
        const closeP = normalizeParenCount(p.close_parens);
        if (openP > 0) entry.open_parens = openP;
        if (closeP > 0) entry.close_parens = closeP;
        return entry;
      });

    let normalizedPortees = serializePorteesList(this.selectedPortees);
    let porteesParentes: DispositionParentPorteeRef[] | undefined;
    let perParentPortees: Record<string, DispositionPorteeSelection[]> | undefined;
    let perParentPorteesParentes: Record<string, DispositionParentPorteeRef[]> | undefined;
    let normalizedAttrs = this.buildAttributsFromPortees(normalizedPortees);

    if (this.isEdit) {
      const editParent = this.selectedParents[0] ?? null;
      porteesParentes = editParent ? this.buildPorteesParentesFor(editParent) : [];
    } else if (singleCreateMode) {
      const singleParent = this.selectedParents[0];
      for (const a of singleParent.attributs || []) {
        if (a.code && !this.legacyAttrByCode[a.code]) {
          this.legacyAttrByCode[a.code] = a;
        }
      }
      const resolved = this.computeResolvedPorteesForParent(singleParent);
      if (!resolved.length) {
        this.ui.showToast(
          'Sélectionnez au moins une portée (activité ZPF, thème transversal ou qualificatif).',
          true,
        );
        return;
      }
      const pAnalysis = analyzeParentheses(resolved);
      if (!pAnalysis.balanced) {
        this.ui.showToast(
          pAnalysis.error || 'Parenthèses non équilibrées dans l\'expression de la portée.',
          true,
        );
        return;
      }
      normalizedPortees = serializePorteesList(resolved);
      normalizedAttrs = this.buildAttributsFromPortees(normalizedPortees);
      porteesParentes = this.buildPorteesParentesFor(singleParent);
    } else if (multiMode) {
      perParentPortees = {};
      perParentPorteesParentes = {};
      const attrMap = new Map<string, DispositionAttribut>();
      for (const parent of this.selectedParents) {
        for (const a of parent.attributs || []) {
          if (a.code && !this.legacyAttrByCode[a.code]) {
            this.legacyAttrByCode[a.code] = a;
          }
        }
        const resolved = this.computeResolvedPorteesForParent(parent);
        if (!resolved.length) {
          const ref =
            this.store.formatArticleAlinea(parent) || `Disposition #${parent.id_disposition}`;
          this.ui.showToast(
            `Sélectionnez au moins une portée ou un qualificatif en section 2 (aucune portée sur ${ref}).`,
            true,
          );
          return;
        }
        const pAnalysis = analyzeParentheses(resolved);
        if (!pAnalysis.balanced) {
          this.ui.showToast(
            pAnalysis.error || 'Parenthèses non équilibrées dans une des exceptions générées.',
            true,
          );
          return;
        }
        perParentPortees[String(parent.id_disposition)] = resolved;
        perParentPorteesParentes[String(parent.id_disposition)] =
          this.buildPorteesParentesFor(parent);
        for (const a of this.buildAttributsFromPortees(resolved)) {
          if (a.code && !attrMap.has(a.code)) {
            attrMap.set(a.code, a);
          }
        }
      }
      if (!normalizedPortees.length) {
        normalizedPortees = perParentPortees[String(this.selectedParents[0].id_disposition)] || [];
      }
      normalizedAttrs = [...attrMap.values()].map((a, idx) => ({
        ...a,
        connecteur: idx === 0 ? null : a.connecteur || 'ET',
      }));
    }

    const first = normalizedPortees[0];
    const payload: DispositionPayload = {
      id_texte: Number(this.idTexte),
      type_portee: first ? first.type_portee : '',
      code_portee: first ? first.code_portee : '',
      codes_portee: first
        ? normalizedPortees
            .filter((p) => p.type_portee === first.type_portee)
            .map((p) => p.code_portee)
        : [],
      portees: normalizedPortees,
      regime: this.regime,
      attributs: normalizedAttrs,
      zone_ids: [...this.selectedZoneIds],
      condition_temporelle: this.conditionTemporelle.trim(),
      condition_quantitative: this.conditionQuantitative.trim(),
      condition_autre: this.conditionAutre.trim(),
      article: this.article.trim(),
      alinea: this.alinea.trim(),
      verbatim: trimmedVerbatim,
      id_disposition_parente: this.isEdit
        ? this.idParent || null
        : activeParentIds.length === 1
          ? activeParentIds[0]
          : null,
      portees_parentes: porteesParentes,
      parent_ids: activeParentIds.length > 0 ? activeParentIds : undefined,
      per_parent_portees: perParentPortees,
      per_parent_portees_parentes: perParentPorteesParentes,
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

      this.saved.emit({ clearSelection });
    } catch (err) {
      this.ui.showToast(err instanceof Error ? err.message : 'Erreur lors de la sauvegarde.', true);
    } finally {
      this.saving.set(false);
    }
  }
}
