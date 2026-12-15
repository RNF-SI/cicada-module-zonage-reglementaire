import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { Disposition, Texte } from '../../core/models/zonages.models';
import { ApiService } from '../../core/services/api.service';
import { UiService } from '../../core/services/ui.service';
import { ZonagesStoreService } from '../../core/services/zonages-store.service';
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
  imports: [FormsModule, TagBadgeComponent, DispositionFormComponent],
  templateUrl: './dispositions-tab.component.html',
})
export class DispositionsTabComponent {
  readonly store = inject(ZonagesStoreService);
  readonly ui = inject(UiService);
  private readonly api = inject(ApiService);

  readonly filterQuery = signal<string>('');
  readonly filterPortee = signal<string>('');
  readonly filterRegime = signal<string>('');

  readonly selectedParentIds = signal<number[]>([]);
  readonly formContext = signal<DispositionFormContext | null>(null);

  readonly activeTexte = computed<Texte | null>(() => {
    const tid = this.store.dispFilterTexteId();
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

  readonly validSelectedParentIds = computed<number[]>(() => {
    const byId = this.dispositionsById();
    return this.selectedParentIds().filter(
      (id) => byId[id] && !byId[id].id_disposition_parente,
    );
  });

  readonly visibleGroups = computed<DispositionGroup[]>(() => {
    const tid = this.store.dispFilterTexteId();
    const zid = this.store.dispFilterZoneId();
    const tp = this.filterPortee();
    const reg = this.filterRegime();
    const q = this.filterQuery().trim().toLowerCase();

    const matches = (d: Disposition): boolean => {
      if (tid && d.id_texte !== Number(tid)) return false;
      if (zid && !(d.zone_ids || []).includes(Number(zid))) return false;
      if (tp && d.type_portee !== tp) return false;
      if (reg && d.regime !== reg) return false;
      if (q) {
        const hay =
          `${d.article} ${d.verbatim} ${d.code_portee} ${this.store.porteeLabel(d.type_portee, d.code_portee)} ${d.condition_temporelle} ${d.condition_quantitative} ${d.condition_autre}`.toLowerCase();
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
      const seq = this.store.formResetSeq();
      if (seq > 0) {
        this.closeForm();
      }
    });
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

  texteName(idTexte: number): string | null {
    return this.store.textesById()[idTexte]?.nom_reglementation ?? null;
  }

  openForm(ctx: DispositionFormContext): void {
    if (ctx.disposition && !ctx.disposition.can_edit) {
      this.ui.showToast("Vous n'avez pas les droits de modification sur cette disposition.", true);
      return;
    }
    if (ctx.parent && !ctx.parent.can_edit) {
      this.ui.showToast("Vous n'avez pas les droits de modification sur ce texte.", true);
      return;
    }
    if (!ctx.disposition && !ctx.parent && !ctx.multiParents?.length && !this.store.canCreateDisposition()) {
      this.ui.showToast(
        "Aucun texte modifiable dans votre périmètre. Demandez un rôle Référent OG ou site réglementaire.",
        true,
      );
      return;
    }
    this.formContext.set(ctx);
    this.store.setHeroFormMode(this.heroTitleForContext(ctx));
  }

  private heroTitleForContext(ctx: DispositionFormContext): string {
    if (ctx.disposition) {
      return `Modifier la disposition #${ctx.disposition.id_disposition}`;
    }
    if (ctx.multiParents?.length) {
      return `Créer une exception commune (${ctx.multiParents.length} règles mères)`;
    }
    if (ctx.parent) {
      return `Nouvelle exception à la règle #${ctx.parent.id_disposition}`;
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

  async onFormSaved(ev: { clearSelection: boolean }): Promise<void> {
    if (ev.clearSelection) {
      this.selectedParentIds.set([]);
    }
    this.closeForm();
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
