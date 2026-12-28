import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { Texte } from '../../core/models/zonages.models';
import { ApiService } from '../../core/services/api.service';
import { UiService } from '../../core/services/ui.service';
import { ZonagesStoreService } from '../../core/services/zonages-store.service';
import { TagBadgeComponent } from '../../shared/components/tag-badge/tag-badge.component';
import { TexteAccessSectionsComponent } from '../access/texte-access-sections.component';
import { TexteFormComponent } from './texte-form.component';

@Component({
  selector: 'app-textes-tab',
  standalone: true,
  imports: [FormsModule, TagBadgeComponent, TexteAccessSectionsComponent, TexteFormComponent],
  templateUrl: './textes-tab.component.html',
})
export class TextesTabComponent {
  readonly store = inject(ZonagesStoreService);
  readonly ui = inject(UiService);
  private readonly api = inject(ApiService);

  readonly filterQuery = signal<string>('');
  readonly filterStatut = signal<string>('');
  readonly filterType = signal<string>('');

  readonly formOpen = signal<boolean>(false);
  readonly editingTexte = signal<Texte | null>(null);
  readonly expandedLinkedPreviewKeys = signal<Record<string, boolean>>({});

  readonly succeedingTextesMap = computed<Record<number, Texte[]>>(() => {
    const map: Record<number, Texte[]> = {};
    for (const t of this.store.textes()) {
      if (t.id_texte_modifie) {
        (map[t.id_texte_modifie] ??= []).push(t);
      }
    }
    return map;
  });

  readonly filteredTextes = computed<Texte[]>(() => {
    const q = this.filterQuery().trim();
    const st = this.filterStatut();
    const tp = this.filterType();
    const intFilter = this.store.integrationStatusFilter();
    const matchingTextesSet = q ? this.store.textesSearchIndex().matchingSet(q) : null;

    return this.store.textes().filter((t) => {
      const locked = this.store.isTexteLocked(t);
      if (intFilter === 'validated' && !locked) return false;
      if (intFilter === 'in_progress' && locked) return false;
      if (st && t.statut_texte !== st) return false;
      if (tp && t.type_texte !== tp) return false;
      if (matchingTextesSet && !matchingTextesSet.has(t)) return false;
      return true;
    });
  });

  readonly emptyMessage = computed<string>(() => 'Aucun texte réglementaire trouvé.');

  constructor() {
    let lastResetSeq = this.store.formResetSeq();

    effect(() => {
      const trigger = this.store.createTrigger();
      if (trigger && trigger.tab === 'textes') {
        untracked(() => {
          this.store.clearCreateTrigger();
          this.openForm(null);
        });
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
  }

  private syncSubFormFromHistory(): void {
    const sub = this.store.activeSubForm();
    if (sub?.kind === 'texte-create') {
      if (this.store.canWriteAny()) {
        this.openForm(null, true);
      } else {
        this.closeFormLocal();
      }
      return;
    }
    if (sub?.kind === 'texte-edit') {
      const texte = this.store.textesById()[sub.texteId] ?? null;
      if (texte && texte.can_edit && !this.store.isTexteLocked(texte)) {
        this.openForm(texte, true);
      } else {
        this.closeFormLocal();
      }
      return;
    }
    this.closeFormLocal();
  }

  openForm(texte: Texte | null, fromHistory = false): void {
    if (texte && !texte.can_edit) {
      this.ui.showToast("Vous n'avez pas les droits de modification sur ce texte.", true);
      return;
    }
    if (!texte && !this.store.canWriteAny()) {
      this.ui.showToast(
        "Vous êtes en lecture seule. Demandez un rôle Référent OG ou site réglementaire pour saisir un texte.",
        true,
      );
      return;
    }
    this.editingTexte.set(texte);
    this.formOpen.set(true);
    this.store.setHeroFormMode(
      texte ? texte.nom_reglementation : 'Enregistrer un texte réglementaire',
    );
    if (!fromHistory) {
      this.store.pushSubFormHistory(
        texte ? { kind: 'texte-edit', texteId: texte.id_texte } : { kind: 'texte-create' },
      );
    }
  }

  private closeFormLocal(): void {
    this.formOpen.set(false);
    this.editingTexte.set(null);
    this.store.setHeroFormMode(null);
  }

  closeForm(): void {
    this.closeFormLocal();
    this.store.closeSubFormHistory();
  }

  async onFormSaved(ev: { texte: Texte; openZones: boolean }): Promise<void> {
    this.closeFormLocal();
    await this.store.refreshAllData();
    if (ev.openZones) {
      const shouldAutoCreate = !ev.texte.couvre_site_entier && (ev.texte.nb_zones || 0) === 0;
      this.store.openTexteDetail(ev.texte.id_texte, 'zones', { autoCreateZone: shouldAutoCreate });
    } else {
      this.store.openTexteDetail(ev.texte.id_texte, 'overview');
    }
  }

  openTexte(texte: Texte, event?: Event): void {
    event?.stopPropagation();
    this.store.openTexteDetail(texte.id_texte, 'overview');
  }

  parentTexte(texte: Texte): Texte | null {
    if (!texte.id_texte_modifie) return null;
    return this.store.textesById()[texte.id_texte_modifie] ?? null;
  }

  succeedingTextes(texte: Texte): Texte[] {
    return this.succeedingTextesMap()[texte.id_texte] ?? [];
  }

  isLinkedPreviewExpanded(rowId: number, linkedId: number): boolean {
    return Boolean(this.expandedLinkedPreviewKeys()[`${rowId}:${linkedId}`]);
  }

  toggleLinkedPreview(rowId: number, linkedId: number, event: Event): void {
    event.stopPropagation();
    const key = `${rowId}:${linkedId}`;
    this.expandedLinkedPreviewKeys.update((m) => ({
      ...m,
      [key]: !m[key],
    }));
  }

  siteLabel(texte: Texte): string {
    const sites = this.store.getTexteSites(texte);
    if (sites.length > 0) {
      return sites.map((s) => s.nom_site).join(', ');
    }
    return texte.nom_site || '';
  }

  siteCount(texte: Texte): number {
    return this.store.getTexteSiteIds(texte).length;
  }

  documentUrl(filename: string): string {
    return `./api/documents/${encodeURIComponent(filename)}`;
  }

  async deleteTexte(texte: Texte, event?: MouseEvent): Promise<void> {
    event?.stopPropagation();
    if (this.store.isTexteLocked(texte)) {
      this.ui.showToast(
        "Ce texte est validé et verrouillé. Ouvrez sa fiche puis cliquez sur « Modifier ce texte » avant de le supprimer.",
        true,
      );
      return;
    }
    const ok = await this.ui.confirm({
      title: 'Supprimer le texte réglementaire',
      message: 'Supprimer ce texte et toutes ses dispositions associées ?',
      confirmLabel: 'Supprimer',
    });
    if (!ok) return;

    try {
      await this.api.deleteTexte(texte.id_texte);
      await this.store.refreshAllData();
      this.ui.showToast('Texte supprimé.');
    } catch (err) {
      this.ui.showToast(err instanceof Error ? err.message : 'Erreur lors de la suppression.', true);
    }
  }
}
