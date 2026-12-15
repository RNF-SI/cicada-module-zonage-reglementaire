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

  readonly filteredSites = computed<RequestableSiteItem[]>(() => {
    const q = this.normalize(this.searchTerm().trim());
    const list = this.store.requestableSites();
    if (!q) return list;
    return list.filter((s) =>
      this.normalize(`${s.nom_site} ${s.nom_organisme} #${s.id_site}`).includes(q),
    );
  });

  readonly filteredOrganismes = computed<RequestableOrganismeItem[]>(() => {
    const q = this.normalize(this.searchTerm().trim());
    const list = this.store.requestableOrganismes();
    if (!q) return list;
    return list.filter((o) =>
      this.normalize(`${o.nom_organisme} #${o.id_organisme}`).includes(q),
    );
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

  private normalize(text: string): string {
    return text
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }
}
