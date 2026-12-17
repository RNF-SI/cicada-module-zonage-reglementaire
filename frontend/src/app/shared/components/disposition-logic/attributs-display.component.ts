import { Component, Input, inject } from '@angular/core';

import { DispositionAttribut, LogicalConnector } from '../../../core/models/zonages.models';
import { ZonagesStoreService } from '../../../core/services/zonages-store.service';

@Component({
  selector: 'app-attributs-display',
  standalone: true,
  template: `
    @for (a of attributs; track a.code + '::' + $index; let idx = $index) {
      @if (idx > 0) {
        @let op = connector(a);
        <span
          class="logic-badge logic-badge--sm"
          [class.logic-badge--et]="op === 'ET'"
          [class.logic-badge--ou]="op === 'OU'"
        >
          {{ op }}
        </span>
      }
      <span class="tag tag--salmon" [class.tag--xs]="compact">{{ a.attribut }} : {{ a.valeur }}</span>
    }
  `,
})
export class AttributsDisplayComponent {
  private readonly store = inject(ZonagesStoreService);

  @Input() attributs: DispositionAttribut[] = [];
  @Input() compact = false;

  connector(a: DispositionAttribut): LogicalConnector {
    return this.store.effectiveConnector(a.connecteur, 'ET');
  }
}
