import { Component, Input, inject, signal } from '@angular/core';

import { Texte, TexteDetailSection } from '../../../core/models/zonages.models';
import { UiService } from '../../../core/services/ui.service';
import { ZonagesStoreService } from '../../../core/services/zonages-store.service';

@Component({
  selector: 'app-texte-sidebar',
  standalone: true,
  imports: [],
  templateUrl: './texte-sidebar.component.html',
})
export class TexteSidebarComponent {
  readonly store = inject(ZonagesStoreService);
  private readonly ui = inject(UiService);

  @Input({ required: true }) texte!: Texte;

  readonly parametrageExpanded = signal<boolean>(true);
  readonly detailsExpanded = signal<boolean>(true);

  get isLocked(): boolean {
    return this.store.isTexteLocked(this.texte);
  }

  get activeSection(): TexteDetailSection {
    return this.store.texteDetailSection();
  }

  toggleParametrage(): void {
    this.parametrageExpanded.update((v) => !v);
  }

  toggleDetails(): void {
    this.detailsExpanded.update((v) => !v);
  }

  openEditTexte(): void {
    if (!this.texte.can_edit) {
      this.ui.showToast("Vous n'avez pas les droits de modification sur ce texte.", true);
      return;
    }
    if (this.isLocked) {
      this.ui.showToast(
        "Ce texte est validé et verrouillé. Cliquez sur « Modifier ce texte » dans la bannière pour le déverrouiller.",
        true,
      );
      return;
    }
    this.store.switchTexteSection('edit-texte');
  }

  openOverview(): void {
    this.store.switchTexteSection('overview');
  }

  openZones(): void {
    this.store.switchTexteSection('zones');
  }

  openDispositions(): void {
    this.store.switchTexteSection('dispositions');
  }

  openExports(): void {
    this.store.switchTexteSection('exports');
  }

  backToList(): void {
    this.store.backToTextesList();
  }
}
