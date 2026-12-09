import { Component, computed, effect, inject, signal } from '@angular/core';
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

  readonly filteredTextes = computed<Texte[]>(() => {
    const q = this.filterQuery().trim().toLowerCase();
    const st = this.filterStatut();
    const tp = this.filterType();

    return this.store.textes().filter((t) => {
      if (st && t.statut_texte !== st) return false;
      if (tp && t.type_texte !== tp) return false;
      if (q) {
        const hay =
          `${t.nom_reglementation} ${t.titre_texte} ${t.ref} ${t.autorite} ${t.type_reglementation}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  readonly emptyMessage = computed<string>(() => {
    if (!this.store.textes().length && !this.store.access().has_global_access) {
      return "Aucun texte réglementaire dans votre périmètre pour le moment. Enregistrez un texte ou demandez l'accès à un texte existant ci-dessous.";
    }
    return 'Aucun texte réglementaire trouvé.';
  });

  constructor() {
    effect(() => {
      const trigger = this.store.createTrigger();
      if (trigger && trigger.tab === 'textes') {
        this.openForm(null);
      }
    });

    effect(() => {
      const seq = this.store.textesListResetSeq();
      if (seq > 0) {
        this.closeForm();
      }
    });
  }

  openForm(texte: Texte | null): void {
    this.editingTexte.set(texte);
    this.formOpen.set(true);
    this.store.setHeroFormMode(
      texte ? texte.nom_reglementation : 'Enregistrer un texte réglementaire',
    );
  }

  closeForm(): void {
    this.formOpen.set(false);
    this.editingTexte.set(null);
    this.store.setHeroFormMode(null);
  }

  async onFormSaved(ev: { texte: Texte; openZones: boolean }): Promise<void> {
    this.closeForm();
    await this.store.refreshAllData();
    if (ev.openZones) {
      this.store.openZonesForTexte(ev.texte.id_texte);
    }
  }

  siteLabel(idSite: number): string {
    const site = this.store.cicadaSitesById()[idSite];
    return site ? site.nom_site : `#${idSite}`;
  }

  documentUrl(filename: string): string {
    return `./api/documents/${encodeURIComponent(filename)}`;
  }

  async deleteTexte(texte: Texte): Promise<void> {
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
