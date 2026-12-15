import { Component, ElementRef, HostListener, OnInit, ViewChild, inject, signal } from '@angular/core';

import { ThemeColor } from './core/models/zonages.models';
import { ApiService } from './core/services/api.service';
import { UiService } from './core/services/ui.service';
import { ZonagesStoreService } from './core/services/zonages-store.service';
import { isTrustedCicadaHostMessage } from './core/utils/cicada-host';
import { RoleRequestModalComponent } from './features/access/role-request-modal.component';
import { DispositionsTabComponent } from './features/dispositions/dispositions-tab.component';
import { ExplorerMapComponent } from './features/explorer/explorer-map.component';
import { ModuleHomeComponent } from './features/home/module-home.component';
import { ReferentielTabComponent } from './features/referentiel/referentiel-tab.component';
import { TextesTabComponent } from './features/textes/textes-tab.component';
import { ZonesTabComponent } from './features/zones/zones-tab.component';
import { ConfirmDialogComponent } from './shared/components/confirm-dialog/confirm-dialog.component';
import { ToastComponent } from './shared/components/toast/toast.component';

const VALID_THEMES = new Set<ThemeColor>(['primary', 'terra-cotta', 'salmon', 'yellow']);

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [
    ModuleHomeComponent,
    ExplorerMapComponent,
    TextesTabComponent,
    ZonesTabComponent,
    DispositionsTabComponent,
    ReferentielTabComponent,
    RoleRequestModalComponent,
    ConfirmDialogComponent,
    ToastComponent,
  ],
  templateUrl: './app.component.html',
})
export class AppComponent implements OnInit {
  readonly store = inject(ZonagesStoreService);
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);

  @ViewChild('exportDropdown') exportDropdown?: ElementRef<HTMLElement>;

  readonly moduleTitle = signal<string>('Zonages réglementaires');
  readonly heroSubtitleIcon = signal<string>('fi-rr-layers');
  readonly exportMenuOpen = signal<boolean>(false);

  ngOnInit(): void {
    this.applyHostThemeFromQuery();
    void this.store.init();
  }

  private applyHostThemeFromQuery(): void {
    const params = new URLSearchParams(window.location.search);
    const color = (params.get('color') || '').trim() as ThemeColor;
    if (VALID_THEMES.has(color)) {
      document.documentElement.dataset['theme'] = color;
      document.body.dataset['theme'] = color;
    }

    const name = (params.get('name') || '').trim();
    if (name) {
      this.moduleTitle.set(name);
      document.title = `${name} — CICADA`;
    }

    const icon = (params.get('icon') || '').trim();
    if (/^fi-rr-[a-z0-9-]+$/.test(icon)) {
      this.heroSubtitleIcon.set(icon);
    }
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    if (
      this.exportMenuOpen() &&
      this.exportDropdown &&
      !this.exportDropdown.nativeElement.contains(event.target as Node)
    ) {
      this.exportMenuOpen.set(false);
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.exportMenuOpen.set(false);
  }

  @HostListener('window:message', ['$event'])
  onHostMessage(event: MessageEvent): void {
    if (!isTrustedCicadaHostMessage(event)) return;
    const data = event.data as { type?: string } | null;
    if (data && typeof data === 'object' && data.type === 'cicada:host:session-refreshed') {
      void this.store.refreshAllData();
    }
  }

  toggleExportMenu(event: MouseEvent): void {
    event.stopPropagation();
    this.exportMenuOpen.update((v) => !v);
  }

  heroTitle(): string {
    if (this.store.viewMode() === 'explorer') {
      return 'Explorer sur la carte';
    }
    if (this.store.viewMode() === 'saisie') {
      return this.store.heroFormTitle() || this.moduleTitle();
    }
    return this.moduleTitle();
  }

  onBreadcrumbRootClick(): void {
    if (this.store.viewMode() !== 'home') {
      this.store.goToModuleHome();
    }
  }

  onBreadcrumbRootKeydown(event: KeyboardEvent): void {
    if (this.store.viewMode() !== 'home' && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      this.store.goToModuleHome();
    }
  }

  onBreadcrumbSaisieClick(): void {
    if (this.store.heroFormTitle()) {
      this.store.backToTextesList();
    }
  }

  onBreadcrumbSaisieKeydown(event: KeyboardEvent): void {
    if (this.store.heroFormTitle() && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      this.store.backToTextesList();
    }
  }

  async resetDemo(): Promise<void> {
    const ok = await this.ui.confirm({
      title: 'Réinitialiser le jeu de démonstration',
      message: 'Réinitialiser la base du module avec les données de démonstration ?',
      confirmLabel: 'Réinitialiser',
    });
    if (!ok) return;

    try {
      await this.api.resetDemo();
      await this.store.refreshAllData();
      this.ui.showToast('Jeu de démonstration réinitialisé.');
    } catch (err) {
      this.ui.showToast(
        err instanceof Error ? err.message : 'Erreur lors de la réinitialisation.',
        true,
      );
    }
  }
}
