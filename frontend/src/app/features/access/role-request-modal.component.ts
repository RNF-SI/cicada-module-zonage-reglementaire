import { Component, ElementRef, HostListener, ViewChild, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import {
  RequestableOrganismeItem,
  RequestableSiteItem,
} from '../../core/models/zonages.models';
import { UiService } from '../../core/services/ui.service';
import { ZonagesStoreService } from '../../core/services/zonages-store.service';
import { isTrustedCicadaHostMessage } from '../../core/utils/cicada-host';
import { TagBadgeComponent } from '../../shared/components/tag-badge/tag-badge.component';
import { SearchIndex } from '../../shared/search-index';

export type RoleModalFilter = 'all' | 'site' | 'og';

@Component({
  selector: 'app-role-request-modal',
  standalone: true,
  imports: [FormsModule, TagBadgeComponent],
  templateUrl: './role-request-modal.component.html',
})
export class RoleRequestModalComponent {
  readonly store = inject(ZonagesStoreService);
  readonly ui = inject(UiService);

  @ViewChild('searchInput') searchInput?: ElementRef<HTMLInputElement>;

  readonly searchTerm = signal<string>('');
  readonly activeFilter = signal<RoleModalFilter>('all');

  private readonly sitesSearchIndex = computed<SearchIndex<RequestableSiteItem>>(
    () =>
      new SearchIndex(this.store.requestableSites(), (s) => [
        { text: `${s.nom_site} #${s.id_site}`, weight: 3.0 },
        { text: s.nom_organisme, weight: 1.8 },
      ]),
  );

  private readonly organismesSearchIndex = computed<SearchIndex<RequestableOrganismeItem>>(
    () =>
      new SearchIndex(this.store.requestableOrganismes(), (o) => [
        { text: `${o.nom_organisme} #${o.id_organisme}`, weight: 3.0 },
      ]),
  );

  readonly filteredSites = computed<RequestableSiteItem[]>(() => {
    const q = this.searchTerm().trim();
    if (!q) return this.store.requestableSites();
    return this.sitesSearchIndex().filterRanked(q);
  });

  readonly filteredOrganismes = computed<RequestableOrganismeItem[]>(() => {
    const q = this.searchTerm().trim();
    if (!q) return this.store.requestableOrganismes();
    return this.organismesSearchIndex().filterRanked(q);
  });

  readonly showSitesSection = computed<boolean>(
    () => (this.activeFilter() === 'all' || this.activeFilter() === 'site') && this.filteredSites().length > 0,
  );

  readonly showOrganismesSection = computed<boolean>(
    () => (this.activeFilter() === 'all' || this.activeFilter() === 'og') && this.filteredOrganismes().length > 0,
  );

  readonly hasAnyResults = computed<boolean>(
    () => this.showSitesSection() || this.showOrganismesSection(),
  );

  constructor() {
    effect(() => {
      if (this.store.roleRequestModalOpen()) {
        this.searchTerm.set('');
        this.activeFilter.set('all');
        setTimeout(() => this.searchInput?.nativeElement.focus(), 60);
      }
    });
  }

  close(): void {
    this.store.closeRoleRequestModal();
  }

  onBackdropClick(event: MouseEvent): void {
    if (event.target === event.currentTarget) {
      this.close();
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.store.roleRequestModalOpen()) {
      this.close();
    }
  }

  @HostListener('window:message', ['$event'])
  onWindowMessage(event: MessageEvent): void {
    if (!isTrustedCicadaHostMessage(event)) return;
    const data = event.data as { type?: string } | null;
    if (data && typeof data === 'object' && data.type === 'cicada:host:access-requested') {
      void this.store.refreshAllData();
    }
  }
}
