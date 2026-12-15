import { Component, ElementRef, HostListener, ViewChild, computed, effect, inject } from '@angular/core';

import { UiService } from '../../core/services/ui.service';
import { ZonagesStoreService } from '../../core/services/zonages-store.service';
import { isTrustedCicadaHostMessage } from '../../core/utils/cicada-host';
import { TagBadgeComponent } from '../../shared/components/tag-badge/tag-badge.component';

@Component({
  selector: 'app-texte-access-sections',
  standalone: true,
  imports: [TagBadgeComponent],
  templateUrl: './texte-access-sections.component.html',
})
export class TexteAccessSectionsComponent {
  readonly store = inject(ZonagesStoreService);
  readonly ui = inject(UiService);

  @ViewChild('roleRequestSection') roleRequestSection?: ElementRef<HTMLElement>;

  readonly showRoleSections = computed(() => !this.store.hasGlobalWrite());

  constructor() {
    effect(() => {
      const seq = this.store.scrollToAccessRequestSeq();
      if (seq > 0) {
        setTimeout(() => {
          this.roleRequestSection?.nativeElement.scrollIntoView({
            behavior: 'smooth',
            block: 'start',
          });
        }, 60);
      }
    });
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
