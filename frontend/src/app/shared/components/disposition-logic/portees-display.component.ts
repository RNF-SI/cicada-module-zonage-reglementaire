import { Component, Input, inject } from '@angular/core';

import {
  Disposition,
  DispositionPorteeSelection,
  LogicalConnector,
} from '../../../core/models/zonages.models';
import { ZonagesStoreService } from '../../../core/services/zonages-store.service';

@Component({
  selector: 'app-portees-display',
  standalone: true,
  template: `
    <span class="portees-expr">
      @for (p of resolvedPortees; track p.type_portee + '::' + p.code_portee; let idx = $index) {
        @if (idx > 0) {
          @let op = connector(p);
          <span
            class="logic-badge"
            [class.logic-badge--et]="op === 'ET'"
            [class.logic-badge--ou]="op === 'OU'"
            [class.logic-badge--sm]="compact"
          >
            {{ op }}
          </span>
        }
        <span class="portees-expr__item">{{ store.porteeLabel(p.type_portee, p.code_portee) }}</span>
      }
    </span>
  `,
})
export class PorteesDisplayComponent {
  readonly store = inject(ZonagesStoreService);

  @Input({ required: true }) disposition!: Pick<Disposition, 'type_portee' | 'code_portee' | 'portees'>;
  @Input() compact = false;

  get resolvedPortees(): DispositionPorteeSelection[] {
    return this.store.dispositionPortees(this.disposition);
  }

  connector(p: DispositionPorteeSelection): LogicalConnector {
    return this.store.effectiveConnector(p.connecteur, 'OU');
  }
}
