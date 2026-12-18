import { Component, Input, inject } from '@angular/core';

import {
  Disposition,
  DispositionAttribut,
  DispositionPorteeSelection,
  LogicalConnector,
} from '../../../core/models/zonages.models';
import { ZonagesStoreService } from '../../../core/services/zonages-store.service';
import { parenRange } from '../../portees-logic';

@Component({
  selector: 'app-portees-display',
  standalone: true,
  template: `
    <span class="portees-expr">
      @if (resolvedPortees.length > 0) {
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
          @for (_o of openParens(p); track $index) {
            <span class="logic-paren" [class.logic-paren--sm]="compact">(</span>
          }
          <span class="portees-expr__item">
            {{ store.porteeLabel(p.type_portee, p.code_portee, disposition.attributs) }}
          </span>
          @for (_c of closeParens(p); track $index) {
            <span class="logic-paren" [class.logic-paren--sm]="compact">)</span>
          }
        }
      } @else if (fallbackAttributs.length > 0) {
        @for (a of fallbackAttributs; track a.code || $index; let idx = $index) {
          @if (idx > 0) {
            @let op = attrConnector(a);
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
      } @else {
        <span class="portees-expr__item muted">Sans portée</span>
      }
    </span>
  `,
})
export class PorteesDisplayComponent {
  readonly store = inject(ZonagesStoreService);

  @Input({ required: true }) disposition!: Pick<
    Disposition,
    'type_portee' | 'code_portee' | 'portees'
  > & { attributs?: DispositionAttribut[] };
  @Input() compact = false;

  get resolvedPortees(): DispositionPorteeSelection[] {
    return this.store.dispositionPortees(this.disposition);
  }

  get fallbackAttributs(): DispositionAttribut[] {
    return this.disposition.attributs || [];
  }

  openParens(p: DispositionPorteeSelection): number[] {
    return parenRange(p.open_parens);
  }

  closeParens(p: DispositionPorteeSelection): number[] {
    return parenRange(p.close_parens);
  }

  connector(p: DispositionPorteeSelection): LogicalConnector {
    const fallback: LogicalConnector = p.type_portee === 'Qualificatif' ? 'ET' : 'OU';
    return this.store.effectiveConnector(p.connecteur, fallback);
  }

  attrConnector(a: DispositionAttribut): LogicalConnector {
    return this.store.effectiveConnector(a.connecteur, 'ET');
  }
}
