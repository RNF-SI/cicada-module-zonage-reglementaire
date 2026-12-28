import {
  Component,
  ElementRef,
  Input,
  OnDestroy,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import { Disposition, Texte, Zone } from '../../core/models/zonages.models';
import { ApiService } from '../../core/services/api.service';
import { UiService } from '../../core/services/ui.service';
import { ZonagesStoreService } from '../../core/services/zonages-store.service';
import { AttributsDisplayComponent } from '../../shared/components/disposition-logic/attributs-display.component';
import { PorteesDisplayComponent } from '../../shared/components/disposition-logic/portees-display.component';
import { TagBadgeComponent } from '../../shared/components/tag-badge/tag-badge.component';
import {
  DispositionFormComponent,
  DispositionFormContext,
} from './disposition-form.component';

interface DispositionGroup {
  root: Disposition;
  kids: Disposition[];
}

@Component({
  selector: 'app-dispositions-tab',
  standalone: true,
  imports: [
    FormsModule,
    TagBadgeComponent,
    PorteesDisplayComponent,
    AttributsDisplayComponent,
    DispositionFormComponent,
  ],
  templateUrl: './dispositions-tab.component.html',
})
export class DispositionsTabComponent implements OnDestroy {
  readonly store = inject(ZonagesStoreService);
  readonly ui = inject(UiService);
  private readonly api = inject(ApiService);
  private readonly hostRef: ElementRef<HTMLElement> = inject(ElementRef);

  readonly scopedTexteIdSig = signal<number | null>(null);
  readonly lockedSig = signal<boolean>(false);

  @Input() set scopedTexteId(val: number | null) {
    this.scopedTexteIdSig.set(val);
    if (val !== null) {
      this.store.dispFilterTexteId.set(String(val));
    }
  }

  @Input() set locked(val: boolean) {
    this.lockedSig.set(Boolean(val));
  }

  readonly filterQuery = signal<string>('');
  readonly filterPortee = signal<string>('');
  readonly filterRegime = signal<string>('');

  readonly selectedParentIds = signal<number[]>([]);
  readonly formContext = signal<DispositionFormContext | null>(null);
  readonly highlightedDispositionId = signal<number | null>(null);

  private scrollTimer: ReturnType<typeof setTimeout> | null = null;
  private highlightTimer: ReturnType<typeof setTimeout> | null = null;

  readonly effectiveTexteFilterId = computed<string>(() => {
    const scoped = this.scopedTexteIdSig();
    return scoped !== null ? String(scoped) : this.store.dispFilterTexteId();
  });

  readonly activeTexte = computed<Texte | null>(() => {
    const tid = this.effectiveTexteFilterId();
    if (tid) {
      return this.store.textesById()[Number(tid)] ?? null;
    }
    const zid = this.store.dispFilterZoneId();
    if (zid) {
      const zone = this.store.zones().find((z) => z.id_zone === Number(zid));
      if (zone && zone.texte_ids.length === 1) {
        return this.store.textesById()[zone.texte_ids[0]] ?? null;
      }
    }
    return null;
  });

  readonly canEditScoped = computed<boolean>(() => {
    if (this.lockedSig()) return false;
    const t = this.activeTexte();
    if (this.scopedTexteIdSig() !== null) {
      return Boolean(t?.can_edit && !this.store.isTexteLocked(t));
    }
    return this.store.canCreateDisposition();
  });

  readonly selectableZones = computed<Zone[]>(() => {
    const scoped = this.scopedTexteIdSig();
    const all = this.store.zones();
    if (scoped === null) return all;
    return all.filter((z) => (z.texte_ids || []).includes(scoped));
  });

  readonly dispositionsById = computed<Record<number, Disposition>>(() => {
    const map: Record<number, Disposition> = {};
    for (const d of this.store.dispositions()) {
      map[d.id_disposition] = d;
    }
    return map;
  });

  readonly validSelectedParentIds = computed<number[]>(() => {
    const byId = this.dispositionsById();
    return this.selectedParentIds().filter(
      (id) => byId[id] && !byId[id].id_disposition_parente,
    );
  });

  readonly visibleGroups = computed<DispositionGroup[]>(() => {
    const tid = this.effectiveTexteFilterId();
    const zid = this.store.dispFilterZoneId();
    const tp = this.filterPortee();
    const reg = this.filterRegime();
    const q = this.filterQuery().trim();
    const matchingDispsSet = q ? this.store.dispositionsSearchIndex().matchingSet(q) : null;

    const matches = (d: Disposition): boolean => {
      if (tid && d.id_texte !== Number(tid)) return false;
      if (zid && !(d.zone_ids || []).includes(Number(zid))) return false;
      if (tp) {
        const matchPortee = this.store.dispositionPortees(d).some((p) => p.type_portee === tp);
        const matchLegacyQualif = tp === 'Qualificatif' && (d.attributs || []).length > 0;
        if (!matchPortee && !matchLegacyQualif) return false;
      }
      if (reg && d.regime !== reg) return false;
      if (matchingDispsSet && !matchingDispsSet.has(d)) return false;
      return true;
    };

    const byId = this.dispositionsById();
    const childrenMap: Record<number, Disposition[]> = {};
    const roots: Disposition[] = [];

    for (const d of this.store.dispositions()) {
      if (d.id_disposition_parente && byId[d.id_disposition_parente]) {
        (childrenMap[d.id_disposition_parente] ??= []).push(d);
      } else {
        roots.push(d);
      }
    }

    const groups: DispositionGroup[] = [];
    for (const root of roots) {
      const kids = childrenMap[root.id_disposition] || [];
      const rootMatch = matches(root);
      const kidsMatch = kids.filter(matches);
      if (!rootMatch && !kidsMatch.length) continue;
      groups.push({ root, kids: rootMatch ? kids : kidsMatch });
    }
    return groups;
  });

  constructor() {
    let lastResetSeq = this.store.formResetSeq();

    effect(() => {
      const trigger = this.store.createTrigger();
      if (trigger && trigger.tab === 'dispositions') {
        untracked(() => {
          this.store.clearCreateTrigger();
          this.openForm({});
        });
      }
    });

    effect(() => {
      const pending = this.store.pendingDispCreate();
      const scoped = this.scopedTexteIdSig();
      const canEdit = this.canEditScoped();
      if (pending && scoped !== null && pending.texteId === scoped && canEdit) {
        this.store.clearPendingDispCreate();
        setTimeout(
          () =>
            this.openForm({
              defaultZoneIds: pending.zoneId ? [pending.zoneId] : [],
            }),
          60,
        );
      }
    });

    effect(() => {
      const seq = this.store.formResetSeq();
      if (seq !== lastResetSeq) {
        lastResetSeq = seq;
        untracked(() => this.closeFormLocal());
      }
    });

    effect(() => {
      const restoreSeq = this.store.historyRestoreSeq();
      if (restoreSeq === 0) return;
      untracked(() => this.syncSubFormFromHistory());
    });

    effect(() => {
      const targetId = this.store.focusedDispositionId();
      const groups = this.visibleGroups();
      const isFormOpen = Boolean(this.formContext());
      if (targetId === null || isFormOpen) return;

      const existsInStore = Boolean(this.dispositionsById()[targetId]);
      if (!existsInStore) {
        if (this.store.dispositions().length > 0) {
          this.scheduleClearFocus();
        }
        return;
      }

      const isVisible = groups.some(
        (g) =>
          g.root.id_disposition === targetId ||
          g.kids.some((k) => k.id_disposition === targetId),
      );
      if (!isVisible) {
        const hasActiveFilters = Boolean(
          this.filterQuery().trim() ||
            this.filterPortee() ||
            this.filterRegime() ||
            this.store.dispFilterZoneId(),
        );
        if (hasActiveFilters) {
          setTimeout(() => {
            this.filterQuery.set('');
            this.filterPortee.set('');
            this.filterRegime.set('');
            this.store.dispFilterZoneId.set('');
          }, 0);
        } else {
          this.scheduleClearFocus();
        }
        return;
      }

      this.scheduleScrollToDisposition(targetId);
    });
  }

  ngOnDestroy(): void {
    if (this.scrollTimer !== null) {
      clearTimeout(this.scrollTimer);
    }
    if (this.highlightTimer !== null) {
      clearTimeout(this.highlightTimer);
    }
  }

  private scheduleClearFocus(): void {
    setTimeout(() => this.store.clearFocusedDisposition(), 0);
  }

  private scheduleScrollToDisposition(targetId: number): void {
    if (this.scrollTimer !== null) {
      clearTimeout(this.scrollTimer);
    }
    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = null;
      const el = this.hostRef.nativeElement.querySelector<HTMLElement>(
        `[data-disposition-id="${targetId}"]`,
      );
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      this.highlightedDispositionId.set(targetId);
      if (this.highlightTimer !== null) {
        clearTimeout(this.highlightTimer);
      }
      this.highlightTimer = setTimeout(() => {
        if (this.highlightedDispositionId() === targetId) {
          this.highlightedDispositionId.set(null);
        }
        this.highlightTimer = null;
      }, 3000);
      this.store.clearFocusedDisposition();
    }, 60);
  }

  isParentSelected(id: number): boolean {
    return this.validSelectedParentIds().includes(id);
  }

  toggleParentSelection(id: number, checked: boolean): void {
    const current = this.validSelectedParentIds();
    if (checked) {
      if (!current.includes(id)) {
        this.selectedParentIds.set([...current, id]);
      }
    } else {
      this.selectedParentIds.set(current.filter((x) => x !== id));
    }
  }

  clearSelection(): void {
    this.selectedParentIds.set([]);
  }

  private syncSubFormFromHistory(): void {
    const sub = this.store.activeSubForm();
    const byId = this.dispositionsById();

    if (sub?.kind === 'disp-edit') {
      const disp = byId[sub.dispositionId];
      if (disp && disp.can_edit && !disp.is_locked && !this.lockedSig()) {
        this.openForm({ disposition: disp }, true);
      } else {
        this.closeFormLocal();
      }
      return;
    }

    if (sub?.kind === 'disp-create') {
      if (!this.canEditScoped() || this.lockedSig()) {
        this.closeFormLocal();
        return;
      }
      if (sub.multiParentIds?.length) {
        const parents = sub.multiParentIds
          .map((id) => byId[id])
          .filter((p): p is Disposition => Boolean(p && p.can_edit && !p.is_locked));
        if (parents.length > 0) {
          this.openForm(
            { multiParents: parents, defaultZoneIds: sub.defaultZoneIds ?? undefined },
            true,
          );
        } else {
          this.closeFormLocal();
        }
        return;
      }
      if (sub.parentId) {
        const parent = byId[sub.parentId];
        if (parent && parent.can_edit && !parent.is_locked) {
          this.openForm(
            { parent, defaultZoneIds: sub.defaultZoneIds ?? undefined },
            true,
          );
        } else {
          this.closeFormLocal();
        }
        return;
      }
      this.openForm({ defaultZoneIds: sub.defaultZoneIds ?? undefined }, true);
      return;
    }

    this.closeFormLocal();
  }

  openForm(ctx: DispositionFormContext, fromHistory = false): void {
    if (this.lockedSig() || ctx.disposition?.is_locked || ctx.parent?.is_locked) {
      this.ui.showToast(
        "Ce texte est validé et verrouillé en lecture seule. Cliquez sur « Modifier ce texte » pour le déverrouiller.",
        true,
      );
      return;
    }
    if (ctx.disposition && !ctx.disposition.can_edit) {
      this.ui.showToast("Vous n'avez pas les droits de modification sur cette disposition.", true);
      return;
    }
    if (ctx.parent && !ctx.parent.can_edit) {
      this.ui.showToast("Vous n'avez pas les droits de modification sur ce texte.", true);
      return;
    }
    if (!ctx.disposition && !ctx.parent && !ctx.multiParents?.length && !this.canEditScoped()) {
      this.ui.showToast(
        "Aucun texte modifiable dans votre périmètre. Demandez un rôle Référent OG ou site réglementaire.",
        true,
      );
      return;
    }
    this.formContext.set(ctx);
    if (this.scopedTexteIdSig() === null) {
      this.store.setHeroFormMode(this.heroTitleForContext(ctx));
    }
    if (!fromHistory) {
      if (ctx.disposition) {
        this.store.pushSubFormHistory({
          kind: 'disp-edit',
          dispositionId: ctx.disposition.id_disposition,
        });
      } else {
        this.store.pushSubFormHistory({
          kind: 'disp-create',
          parentId: ctx.parent?.id_disposition ?? null,
          multiParentIds: ctx.multiParents?.length
            ? ctx.multiParents.map((p) => p.id_disposition)
            : null,
          defaultZoneIds: ctx.defaultZoneIds?.length ? [...ctx.defaultZoneIds] : null,
        });
      }
    }
  }

  private heroTitleForContext(ctx: DispositionFormContext): string {
    if (ctx.disposition) {
      return 'Modifier la disposition';
    }
    if (ctx.multiParents?.length) {
      return ctx.multiParents.length > 1
        ? `Nouvelle exception commune (${ctx.multiParents.length} dispositions mères)`
        : 'Nouvelle exception';
    }
    if (ctx.parent) {
      return 'Nouvelle exception';
    }
    return 'Nouvelle disposition réglementaire';
  }

  openMultiParentExceptionForm(): void {
    const byId = this.dispositionsById();
    const parents = this.validSelectedParentIds()
      .map((id) => byId[id])
      .filter((p): p is Disposition => Boolean(p));
    if (!parents.length) return;

    const textesIds = new Set(parents.map((p) => p.id_texte));
    if (textesIds.size > 1) {
      this.ui.showToast('Sélectionnez des règles mères appartenant au même texte.', true);
      return;
    }
    this.openForm({ multiParents: parents });
  }

  private closeFormLocal(): void {
    this.formContext.set(null);
    if (this.store.activeTab() === 'dispositions') {
      this.store.setHeroFormMode(null);
    }
  }

  closeForm(): void {
    this.closeFormLocal();
    this.store.closeSubFormHistory();
  }

  async onFormSaved(ev: { clearSelection: boolean }): Promise<void> {
    if (ev.clearSelection) {
      this.selectedParentIds.set([]);
    }
    this.closeFormLocal();
    this.store.closeSubFormHistory();
    await this.store.refreshAllData();
  }

  async deleteDisposition(disp: Disposition): Promise<void> {
    const ok = await this.ui.confirm({
      title: 'Supprimer la disposition',
      message: 'Supprimer cette disposition (et ses éventuelles exceptions rattachées) ?',
      confirmLabel: 'Supprimer',
    });
    if (!ok) return;

    try {
      await this.api.deleteDisposition(disp.id_disposition);
      await this.store.refreshAllData();
      this.ui.showToast('Disposition supprimée.');
    } catch (err) {
      this.ui.showToast(err instanceof Error ? err.message : 'Erreur lors de la suppression.', true);
    }
  }
}
