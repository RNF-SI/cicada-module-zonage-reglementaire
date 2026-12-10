import { Component, computed, inject } from '@angular/core';

import { ZonagesStoreService } from '../../core/services/zonages-store.service';

@Component({
  selector: 'app-module-home',
  standalone: true,
  imports: [],
  templateUrl: './module-home.component.html',
})
export class ModuleHomeComponent {
  readonly store = inject(ZonagesStoreService);

  readonly mappedZonesCount = computed<number>(
    () => this.store.zones().filter((z) => Boolean(z.geom_json)).length,
  );

  readonly nbTextes = computed<number>(
    () => this.store.context()?.stats?.nb_textes ?? this.store.textes().length,
  );

  readonly nbZones = computed<number>(
    () => this.store.context()?.stats?.nb_zones ?? this.store.zones().length,
  );

  readonly nbDispositions = computed<number>(
    () => this.store.context()?.stats?.nb_dispositions ?? this.store.dispositions().length,
  );

  readonly nbExceptions = computed<number>(
    () => this.store.context()?.stats?.nb_exceptions ?? 0,
  );

  onCardKeydown(event: KeyboardEvent, target: 'explorer' | 'saisie'): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (target === 'explorer') {
        this.store.enterExplorer();
      } else {
        this.store.enterSaisie('textes');
      }
    }
  }
}
