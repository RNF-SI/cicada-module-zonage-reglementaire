import { Component, Input, inject, signal } from '@angular/core';

import { Texte, TexteDetailSection } from '../../../core/models/zonages.models';
import { ZonagesStoreService } from '../../../core/services/zonages-store.service';

@Component({
  selector: 'app-texte-sidebar',
  standalone: true,
  imports: [],
  templateUrl: './texte-sidebar.component.html',
})
export class TexteSidebarComponent {
  readonly store = inject(ZonagesStoreService);

  @Input({ required: true }) texte!: Texte;

  readonly parametrageExpanded = signal<boolean>(true);
  readonly detailsExpanded = signal<boolean>(true);

  get activeSection(): TexteDetailSection {
    return this.store.texteDetailSection();
  }

  toggleParametrage(): void {
    this.parametrageExpanded.update((v) => !v);
  }

  openSettings(): void {
    this.store.switchTexteSection('settings');
  }

  toggleDetails(): void {
    this.detailsExpanded.update((v) => !v);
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

  openArborescence(): void {
    this.store.switchTexteSection('arborescence');
  }

  openExports(): void {
    this.store.switchTexteSection('exports');
  }

  backToList(): void {
    this.store.backToTextesList();
  }
}
