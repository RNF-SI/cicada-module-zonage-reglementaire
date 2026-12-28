import { Component, HostListener, inject } from '@angular/core';

import { UiService } from '../../../core/services/ui.service';

@Component({
  selector: 'app-confirm-dialog',
  standalone: true,
  templateUrl: './confirm-dialog.component.html',
})
export class ConfirmDialogComponent {
  readonly ui = inject(UiService);

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.ui.confirmState()) {
      this.ui.dismissConfirm();
    }
  }

  onBackdropClick(event: MouseEvent): void {
    if (event.target === event.currentTarget) {
      this.ui.dismissConfirm();
    }
  }
}
