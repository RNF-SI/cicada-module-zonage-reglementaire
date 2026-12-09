import { Component, Input } from '@angular/core';

import { TagVariant } from '../../../core/models/zonages.models';

@Component({
  selector: 'app-tag-badge',
  standalone: true,
  templateUrl: './tag-badge.component.html',
})
export class TagBadgeComponent {
  @Input() variant: TagVariant | '' = 'neutral';
  @Input() icon = '';
  @Input() label = '';
  @Input() title = '';
}
