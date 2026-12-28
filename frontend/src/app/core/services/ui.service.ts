import { Injectable, signal } from '@angular/core';

import {
  AccessStatus,
  ChoiceDialogOptions,
  ConfirmDialogOptions,
  TagBadgeConfig,
  ToastState,
} from '../models/zonages.models';

export type ConfirmDialogResolution = 'confirm' | 'cancel' | 'dismiss';

export interface ActiveConfirmDialog {
  title: string;
  message: string;
  detail?: string;
  confirmLabel: string;
  cancelLabel: string;
  danger: boolean;
  isChoiceMode?: boolean;
  resolve: (result: ConfirmDialogResolution) => void;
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
  approved: { variant: 'success', icon: 'fi-rr-check', label: 'Rôle accordé' },
  rejected: { variant: 'danger', icon: 'fi-rr-cross', label: 'Demande refusée' },
  cancelled: { variant: 'neutral', icon: 'fi-rr-cross', label: 'Demande annulée' },
  expired: { variant: 'neutral', icon: 'fi-rr-clock', label: 'Demande expirée' },
  none: { variant: 'info', icon: 'fi-rr-lock', label: 'Sur demande' },
};

const EDIT_SOURCE_MAP: Record<string, TagBadgeConfig> = {
  super_admin: { variant: 'warning', icon: 'fi-rr-star', label: 'Super administrateur' },
  referent_og: { variant: 'info', icon: 'fi-rr-building', label: 'Référent OG' },
  referent_og_reg: { variant: 'success', icon: 'fi-rr-shield-check', label: 'Référent OG régl.' },
  referent_site_cicada: { variant: 'info', icon: 'fi-rr-marker', label: 'Référent site' },
  referent_site_reg: { variant: 'success', icon: 'fi-rr-marker', label: 'Référent site régl.' },
  owner: { variant: 'warning', icon: 'fi-rr-star', label: 'Créateur du texte' },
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
        cancelLabel: options.cancelLabel ?? 'Annuler',
        danger: options.danger ?? true,
        isChoiceMode: false,
        resolve: (outcome) => resolve(outcome === 'confirm'),
      });
    });
  }

  confirmChoice(options: ChoiceDialogOptions): Promise<'confirm' | 'alternate' | 'dismiss'> {
    return new Promise<'confirm' | 'alternate' | 'dismiss'>((resolve) => {
      this.confirmState.set({
        title: options.title ?? 'Confirmation',
        message: options.message,
        detail: options.detail,
        confirmLabel: options.confirmLabel,
        cancelLabel: options.alternateLabel,
        danger: options.danger ?? false,
        isChoiceMode: true,
        resolve: (outcome) => {
          if (outcome === 'confirm') {
            resolve('confirm');
          } else if (outcome === 'cancel') {
            resolve('alternate');
          } else {
            resolve('dismiss');
          }
        },
      });
    });
  }

  resolveConfirm(result: boolean): void {
    const active = this.confirmState();
    if (!active) return;
    this.confirmState.set(null);
    active.resolve(result ? 'confirm' : 'cancel');
  }

  dismissConfirm(): void {
    const active = this.confirmState();
    if (!active) return;
    this.confirmState.set(null);
    active.resolve('dismiss');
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

  editSourceConfig(source?: string): TagBadgeConfig | null {
    if (source && source in EDIT_SOURCE_MAP) {
      return EDIT_SOURCE_MAP[source];
    }
    return null;
  }

  /**
   * Badge de statut « Référent » / « Accès » identique au module « Mes sites ».
   */
  referentStatusConfig(
    isReferent: boolean,
    editSource?: string,
    isCreator?: boolean,
  ): TagBadgeConfig & { title: string } {
    if (isReferent) {
      const detail = isCreator
        ? 'Référent (créateur du texte)'
        : editSource && editSource in EDIT_SOURCE_MAP
          ? `Référent (${EDIT_SOURCE_MAP[editSource].label})`
          : 'Référent (droits de modification)';
      return {
        variant: 'warning',
        icon: 'fi-rr-star',
        label: 'Référent',
        title: detail,
      };
    }
    return {
      variant: 'info',
      icon: 'fi-rr-user',
      label: 'Accès',
      title: 'Accès en lecture seule',
    };
  }

  formatDate(isoDate?: string): string {
    if (!isoDate) return '—';
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
    if (match) {
      return `${match[3]}/${match[2]}/${match[1]}`;
    }
    const d = new Date(isoDate);
    if (Number.isNaN(d.getTime())) return isoDate;
    return d.toLocaleDateString('fr-FR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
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
