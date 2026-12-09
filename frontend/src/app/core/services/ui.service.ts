import { Injectable, signal } from '@angular/core';

import {
  AccessStatus,
  ConfirmDialogOptions,
  TagBadgeConfig,
  ToastState,
} from '../models/zonages.models';

export interface ActiveConfirmDialog {
  title: string;
  message: string;
  confirmLabel: string;
  danger: boolean;
  resolve: (result: boolean) => void;
}

const STATUT_MAP: Record<string, { variant: TagBadgeConfig['variant']; icon: string }> = {
  'En vigueur': { variant: 'success', icon: 'fi-rr-check' },
  'Modifié': { variant: 'info', icon: 'fi-rr-file-check' },
  'Non en vigueur': { variant: 'warning', icon: 'fi-rr-edit' },
  'Suspendu': { variant: 'warning', icon: 'fi-rr-edit' },
  'Codifié': { variant: 'info', icon: 'fi-rr-file-check' },
  'Annulé en partie': { variant: 'salmon', icon: 'fi-rr-exclamation' },
  'Annulé': { variant: 'danger', icon: 'fi-rr-cross' },
  'Abrogé': { variant: 'neutral', icon: 'fi-rr-box' },
};

const ACCESS_STATUS_MAP: Record<AccessStatus, TagBadgeConfig> = {
  pending: { variant: 'warning', icon: 'fi-rr-edit', label: 'En attente de validation' },
  approved: { variant: 'success', icon: 'fi-rr-check', label: 'Accès accordé' },
  rejected: { variant: 'danger', icon: 'fi-rr-cross', label: 'Demande refusée' },
  cancelled: { variant: 'neutral', icon: 'fi-rr-cross', label: 'Demande annulée' },
  expired: { variant: 'neutral', icon: 'fi-rr-clock', label: 'Demande expirée' },
  none: { variant: 'info', icon: 'fi-rr-lock', label: 'Accès sur demande' },
};

@Injectable({ providedIn: 'root' })
export class UiService {
  readonly toast = signal<ToastState>({ message: '', isError: false, visible: false });
  readonly confirmState = signal<ActiveConfirmDialog | null>(null);

  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  showToast(message: string, isError = false): void {
    this.toast.set({ message, isError, visible: true });
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
    }
    this.toastTimer = setTimeout(() => {
      this.toast.update((cur) => ({ ...cur, visible: false }));
    }, 3400);
  }

  confirm(options: ConfirmDialogOptions): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      this.confirmState.set({
        title: options.title ?? 'Confirmation',
        message: options.message,
        confirmLabel: options.confirmLabel ?? 'Confirmer',
        danger: options.danger ?? true,
        resolve,
      });
    });
  }

  resolveConfirm(result: boolean): void {
    const active = this.confirmState();
    if (!active) return;
    this.confirmState.set(null);
    active.resolve(result);
  }

  statutConfig(statut: string): TagBadgeConfig {
    const cfg = STATUT_MAP[statut] ?? { variant: 'neutral' as const, icon: '' };
    return { ...cfg, label: statut };
  }

  accessStatusConfig(status?: AccessStatus | string): TagBadgeConfig {
    if (status && status in ACCESS_STATUS_MAP) {
      return ACCESS_STATUS_MAP[status as AccessStatus];
    }
    return { variant: 'neutral', icon: '', label: status || 'Inconnu' };
  }

  formatDateTime(iso?: string): string {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('fr-FR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
}
