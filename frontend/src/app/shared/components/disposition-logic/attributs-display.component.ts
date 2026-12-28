import { Component, Input, inject } from '@angular/core';

import { DispositionAttribut, LogicalConnector } from '../../../core/models/zonages.models';
import { ZonagesStoreService } from '../../../core/services/zonages-store.service';

@Component({
  selector: 'app-attributs-display',
  standalone: true,
  template: `
    <span class="portees-expr">
      @for (a of attributs; track a.code + '::' + $index; let idx = $index) {
        @if (idx > 0) {
          @let op = connector(a);
          <span
            class="logic-badge"
            [class.logic-badge--et]="op === 'ET'"
            [class.logic-badge--ou]="op === 'OU'"
            [class.logic-badge--sm]="compact"
          >
            {{ op }}
          </span>
        }
        <span class="portees-expr__item">
          {{ a.attribut ? a.attribut + ' : ' + a.valeur : a.valeur }}
        </span>
      }
    </span>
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
