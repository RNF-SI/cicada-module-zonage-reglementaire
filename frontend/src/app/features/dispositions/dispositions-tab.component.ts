import { Component, Input, computed, effect, inject, signal } from '@angular/core';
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
export class DispositionsTabComponent {
  readonly store = inject(ZonagesStoreService);
  readonly ui = inject(UiService);
  private readonly api = inject(ApiService);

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
  readonly showSiblingExceptions = signal<boolean>(false);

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

  readonly pendingValidationTextes = computed<Texte[]>(() =>
    this.store.editableTextes().filter((t) => !t.date_validation),
  );

  readonly dispositionsById = computed<Record<number, Disposition>>(() => {
    const map: Record<number, Disposition> = {};
    for (const d of this.store.dispositions()) {
      map[d.id_disposition] = d;
    }
    return map;
  });

  readonly totalScopedDispositionsCount = computed<number>(() => {
    const tid = this.effectiveTexteFilterId();
    const all = this.store.dispositions();
    if (!tid) return all.length;
    const numericTid = Number(tid);
    return all.filter((d) => d.id_texte === numericTid).length;
  });

  readonly focusedDisposition = computed<Disposition | null>(() => {
    const id = this.store.focusedDispositionId();
    if (id === null) return null;
    const d = this.dispositionsById()[id] ?? null;
    if (!d) return null;
    const tid = this.effectiveTexteFilterId();
    if (tid && d.id_texte !== Number(tid)) return null;
    return d;
  });

  readonly focusedParent = computed<Disposition | null>(() => {
    const focused = this.focusedDisposition();
    if (!focused?.id_disposition_parente) return null;
    return this.dispositionsById()[focused.id_disposition_parente] ?? null;
  });

  readonly focusedRelatedExceptions = computed<Disposition[]>(() => {
    const focused = this.focusedDisposition();
    if (!focused) return [];
    const parent = this.focusedParent();
    const all = this.store.dispositions();
    if (parent) {
      return all.filter(
        (d) =>
          d.id_disposition_parente === parent.id_disposition &&
          d.id_disposition !== focused.id_disposition,
      );
    }
    return all.filter((d) => d.id_disposition_parente === focused.id_disposition);
  });

  readonly otherDispositionsCount = computed<number>(() => {
    const total = this.totalScopedDispositionsCount();
    const focused = this.focusedDisposition();
    if (!focused) return 0;
    return Math.max(0, total - 1);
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
    const q = this.filterQuery().trim().toLowerCase();

    const matches = (d: Disposition): boolean => {
      if (tid && d.id_texte !== Number(tid)) return false;
      if (zid && !(d.zone_ids || []).includes(Number(zid))) return false;
      if (tp && !this.store.dispositionPortees(d).some((p) => p.type_portee === tp)) return false;
      if (reg && d.regime !== reg) return false;
      if (q) {
        const porteesCodes = this.store
          .dispositionPortees(d)
          .map((p) => p.code_portee)
          .join(' ');
        const attrsStr = (d.attributs || []).map((a) => `${a.attribut} ${a.valeur} ${a.code}`).join(' ');
        const hay =
          `${d.article} ${d.verbatim} ${porteesCodes} ${this.store.dispositionPorteeSummary(d)} ${attrsStr} ${d.condition_temporelle} ${d.condition_quantitative} ${d.condition_autre}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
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
    effect(() => {
      const trigger = this.store.createTrigger();
      if (trigger && trigger.tab === 'dispositions') {
        this.openForm({});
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
      if (seq > 0) {
        this.closeForm();
      }
    });

    effect(() => {
      this.store.focusedDispositionId();
      this.showSiblingExceptions.set(false);
    });
  }

  focusDisposition(disp: Disposition): void {
    this.store.setFocusedDisposition(disp.id_disposition);
  }

  clearFocus(): void {
    this.store.clearFocusedDisposition();
  }

  toggleSiblingExceptions(): void {
    this.showSiblingExceptions.update((v) => !v);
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

  openForm(ctx: DispositionFormContext): void {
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

  closeForm(): void {
    this.formContext.set(null);
    if (this.store.activeTab() === 'dispositions') {
      this.store.setHeroFormMode(null);
    }
  }

  async onFormSaved(ev: { clearSelection: boolean; goToOverview?: boolean }): Promise<void> {
    const ctx = this.formContext();
    if (ev.clearSelection) {
      this.selectedParentIds.set([]);
    }
    if (ctx && !ctx.disposition && !ctx.parent) {
      this.store.clearFocusedDisposition();
    } else if (ctx?.parent && this.focusedParent()?.id_disposition === ctx.parent.id_disposition) {
      this.showSiblingExceptions.set(true);
    }
    this.closeForm();
    await this.store.refreshAllData();
    if (ev.goToOverview && this.scopedTexteIdSig() !== null) {
      this.store.switchTexteSection('overview');
    }
  }

  async validateDispositionsAndContinue(): Promise<void> {
    const t = this.activeTexte();
    const nbDisps = this.totalScopedDispositionsCount();
    const warning =
      nbDisps === 0
        ? " Attention : aucune disposition n'est encore saisie pour ce texte."
        : ` (${nbDisps} disposition${nbDisps > 1 ? 's' : ''} saisie${nbDisps > 1 ? 's' : ''}).`;
    const ok = await this.ui.confirm({
      title: 'Valider les dispositions réglementaires',
      message:
        `Confirmez-vous la validation des dispositions${t ? ` du texte « ${t.nom_reglementation} »` : ''}${warning} pour passer à la synthèse et validation finale ?`,
      confirmLabel: 'Valider et passer à la synthèse',
      cancelLabel: 'Rester sur les dispositions',
      danger: false,
    });
    if (!ok) return;
    this.store.switchTexteSection('overview');
  }

  async deleteDisposition(disp: Disposition): Promise<void> {
    const ok = await this.ui.confirm({
      title: 'Supprimer la disposition',
      message: 'Supprimer cette disposition (et ses éventuelles exceptions rattachées) ?',
      confirmLabel: 'Supprimer',
    });
    if (!ok) return;

    try {
      const wasFocused = this.store.focusedDispositionId() === disp.id_disposition;
      const wasFocusedParent = this.focusedParent()?.id_disposition === disp.id_disposition;
      await this.api.deleteDisposition(disp.id_disposition);
      if (wasFocused) {
        if (disp.id_disposition_parente) {
          this.store.setFocusedDisposition(disp.id_disposition_parente);
        } else {
          this.store.clearFocusedDisposition();
        }
      } else if (wasFocusedParent) {
        this.store.clearFocusedDisposition();
      }
      await this.store.refreshAllData();
      this.ui.showToast('Disposition supprimée.');
    } catch (err) {
      this.ui.showToast(err instanceof Error ? err.message : 'Erreur lors de la suppression.', true);
    }
  }
}
