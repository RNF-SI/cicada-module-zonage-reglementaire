import { Component, ElementRef, HostListener, ViewChild, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { AccessCatalogTexteItem } from '../../core/models/zonages.models';
import { UiService } from '../../core/services/ui.service';
import { ZonagesStoreService } from '../../core/services/zonages-store.service';
import { TagBadgeComponent } from '../../shared/components/tag-badge/tag-badge.component';

@Component({
  selector: 'app-texte-access-sections',
  standalone: true,
  imports: [FormsModule, TagBadgeComponent],
  templateUrl: './texte-access-sections.component.html',
})
export class TexteAccessSectionsComponent {
  readonly store = inject(ZonagesStoreService);
  readonly ui = inject(UiService);

  @ViewChild('otherTextesCard') otherTextesCard?: ElementRef<HTMLElement>;

  readonly filterOtherQuery = signal<string>('');

  readonly showAccessSections = computed(() => !this.store.access().has_global_access);

  readonly filteredOtherTextes = computed<AccessCatalogTexteItem[]>(() => {
    const q = this.filterOtherQuery().trim().toLowerCase();
    const list = this.store.otherTextes();
    if (!q) return list;
    return list.filter((t) => {
      const hay =
        `${t.nom_reglementation} ${t.nom_site || ''} ${t.type_texte} ${t.autorite} ${t.type_reglementation}`.toLowerCase();
      return hay.includes(q);
    });
  });

  constructor() {
    effect(() => {
      const seq = this.store.scrollToAccessRequestSeq();
      if (seq > 0) {
        setTimeout(() => {
          this.otherTextesCard?.nativeElement.scrollIntoView({
            behavior: 'smooth',
            block: 'start',
          });
        }, 60);
      }
    });
  }

  @HostListener('window:message', ['$event'])
  onWindowMessage(event: MessageEvent): void {
    if (event.origin !== window.location.origin) return;
    const data = event.data as { type?: string } | null;
    if (data && typeof data === 'object' && data.type === 'cicada:host:access-requested') {
      void this.store.refreshAllData();
    }
  }
}
