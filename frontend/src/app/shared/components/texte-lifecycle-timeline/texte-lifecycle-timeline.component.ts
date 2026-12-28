import { Component, EventEmitter, Input, Output, computed, inject, signal } from '@angular/core';

import { TagVariant, Texte } from '../../../core/models/zonages.models';
import { UiService } from '../../../core/services/ui.service';
import { ZonagesStoreService } from '../../../core/services/zonages-store.service';
import { TagBadgeComponent } from '../tag-badge/tag-badge.component';

export interface TexteFiliationItem {
  texte: Texte;
  isCurrent: boolean;
  isLocked: boolean;
  isExpired: boolean;
  isInitial: boolean;
  depth: number;
  yearLabel: string;
  relationLabel: string;
}

export type MilestoneState = 'done' | 'current' | 'upcoming' | 'pending' | 'expired' | 'missing';

export interface TexteLifecycleMilestone {
  key: string;
  label: string;
  value: string;
  detail: string;
  state: MilestoneState;
  icon: string;
  badgeLabel?: string;
  badgeVariant?: TagVariant;
}

const INACTIVE_STATUTS = new Set<string>(['Abrogé', 'Annulé', 'Suspendu']);

/**
 * Cycle de vie d'un texte réglementaire — remaniement du composant
 * « Cycle de vie » de Plans de gestion pour le module Zonages réglementaires.
 *
 * Deux sections dépliables :
 * 1. Filiation réglementaire (chaîne ascendante/descendante via `id_texte_modifie`,
 *    du texte le plus récent au texte initial, avec pastille œil + carte cerclée sur
 *    le texte consulté et flèche de navigation vers les textes liés).
 * 2. Jalons du texte (chronologie juridique & intégration CICADA du texte consulté :
 *    signature, publication, entrée en vigueur, validité/échéance et validation).
 */
@Component({
  selector: 'app-texte-lifecycle-timeline',
  standalone: true,
  imports: [TagBadgeComponent],
  templateUrl: './texte-lifecycle-timeline.component.html',
})
export class TexteLifecycleTimelineComponent {
  readonly ui = inject(UiService);
  private readonly store = inject(ZonagesStoreService);

  private readonly _currentTexte = signal<Texte | null>(null);
  private readonly _allTextes = signal<Texte[]>([]);
  private readonly _canValidate = signal<boolean>(false);

  @Input({ required: true })
  set currentTexte(value: Texte | null) {
    this._currentTexte.set(value);
  }
  get currentTexte(): Texte | null {
    return this._currentTexte();
  }

  @Input()
  set allTextes(value: Texte[]) {
    this._allTextes.set(value || []);
  }
  get allTextes(): Texte[] {
    return this._allTextes();
  }

  @Input()
  set canValidate(value: boolean) {
    this._canValidate.set(Boolean(value));
  }
  get canValidate(): boolean {
    return this._canValidate();
  }

  @Output() readonly selectTexte = new EventEmitter<number>();

  readonly filiationExpanded = signal<boolean>(true);
  readonly milestonesExpanded = signal<boolean>(true);

  /**
   * Chaîne complète de filiation réglementaire connectée au texte consulté
   * via `id_texte_modifie` (ancêtres + descendants), triée du plus récent
   * au texte initial.
   */
  readonly filiationChain = computed<TexteFiliationItem[]>(() => {
    const current = this._currentTexte();
    if (!current) return [];

    const byId = new Map<number, Texte>();
    for (const t of this._allTextes()) {
      byId.set(t.id_texte, t);
    }
    byId.set(current.id_texte, current);

    // Index des enfants (textes qui modifient / abrogent un texte donné)
    const childrenByParent = new Map<number, number[]>();
    for (const t of byId.values()) {
      const parentId = t.id_texte_modifie;
      if (parentId !== null && parentId !== undefined && byId.has(parentId) && parentId !== t.id_texte) {
        const list = childrenByParent.get(parentId) ?? [];
        list.push(t.id_texte);
        childrenByParent.set(parentId, list);
      }
    }

    // Parcours BFS bidirectionnel pour récupérer toute la composante connexe
    const componentIds = new Set<number>();
    const queue: number[] = [current.id_texte];
    componentIds.add(current.id_texte);

    while (queue.length > 0) {
      const id = queue.shift()!;
      const node = byId.get(id);
      if (!node) continue;

      const parentId = node.id_texte_modifie;
      if (parentId !== null && parentId !== undefined && byId.has(parentId) && !componentIds.has(parentId)) {
        componentIds.add(parentId);
        queue.push(parentId);
      }

      for (const childId of childrenByParent.get(id) ?? []) {
        if (!componentIds.has(childId)) {
          componentIds.add(childId);
          queue.push(childId);
        }
      }
    }

    // Calcul de la profondeur depuis les textes initiaux (sans parent dans la composante)
    const depthById = new Map<number, number>();
    const computeDepth = (id: number, stack: Set<number>): number => {
      if (depthById.has(id)) return depthById.get(id)!;
      if (stack.has(id)) return 0; // protection anti-cycle
      const node = byId.get(id);
      const parentId = node?.id_texte_modifie;
      if (!node || parentId === null || parentId === undefined || !componentIds.has(parentId) || parentId === id) {
        depthById.set(id, 0);
        return 0;
      }
      stack.add(id);
      const d = computeDepth(parentId, stack) + 1;
      stack.delete(id);
      depthById.set(id, d);
      return d;
    };

    for (const id of componentIds) {
      computeDepth(id, new Set<number>());
    }

    const today = this.todayIsoDate();
    const isMulti = componentIds.size > 1;

    const items: TexteFiliationItem[] = [...componentIds]
      .map((id) => byId.get(id)!)
      .filter(Boolean)
      .map((t) => {
        const depth = depthById.get(t.id_texte) ?? 0;
        const parentId = t.id_texte_modifie;
        const hasKnownParent = parentId !== null && parentId !== undefined && parentId !== t.id_texte;
        const isInitial = !hasKnownParent;

        let relationLabel = '';
        if (hasKnownParent) {
          const parent = byId.get(parentId);
          const parentSuffix = parent?.nom_reglementation
            ? `#${parentId} — ${parent.nom_reglementation}`
            : `#${parentId}`;
          if (parent?.statut_texte === 'Abrogé') {
            relationLabel = `Remplace / abroge ${parentSuffix}`;
          } else {
            relationLabel = `Modifie ${parentSuffix}`;
          }
        } else if (isMulti) {
          relationLabel = 'Texte initial';
        }

        return {
          texte: t,
          isCurrent: t.id_texte === current.id_texte,
          isLocked: this.store.isTexteLocked(t),
          isExpired: this.isTemporaireExpire(t, today),
          isInitial,
          depth,
          yearLabel: this.extractYear(t),
          relationLabel,
        };
      });

    // Du plus récent (profondeur la plus élevée / date la plus récente) au texte initial
    items.sort((a, b) => {
      if (b.depth !== a.depth) return b.depth - a.depth;
      const dateA = this.chronologicalKey(a.texte);
      const dateB = this.chronologicalKey(b.texte);
      if (dateB !== dateA) return dateB.localeCompare(dateA);
      return b.texte.id_texte - a.texte.id_texte;
    });

    return items;
  });

  /**
   * Jalons chronologiques du texte consulté : étapes juridiques + validation CICADA.
   */
  readonly milestones = computed<TexteLifecycleMilestone[]>(() => {
    const t = this._currentTexte();
    if (!t) return [];

    const today = this.todayIsoDate();
    const isLocked = this.store.isTexteLocked(t);
    const list: TexteLifecycleMilestone[] = [];

    // 1. Signature
    const sigIso = this.extractIsoDate(t.date_signature);
    list.push({
      key: 'signature',
      label: 'Signature',
      value: sigIso ? this.ui.formatDate(sigIso) : 'Non renseignée',
      detail: t.autorite || '',
      state: sigIso ? 'done' : 'missing',
      icon: sigIso ? 'fi-rr-check' : '',
    });

    // 2. Publication
    const pubIso = this.extractIsoDate(t.date_publication);
    list.push({
      key: 'publication',
      label: 'Publication',
      value: pubIso ? this.ui.formatDate(pubIso) : 'Non renseignée',
      detail: t.ref ? `Réf. ${t.ref}` : '',
      state: pubIso ? 'done' : 'missing',
      icon: pubIso ? 'fi-rr-check' : '',
    });

    // 3. Entrée en vigueur
    const vigIso = this.extractIsoDate(t.date_entree_vigueur);
    const vigFuture = Boolean(vigIso && vigIso > today);
    list.push({
      key: 'vigueur',
      label: 'Entrée en vigueur',
      value: vigIso ? this.ui.formatDate(vigIso) : 'Non renseignée',
      detail: vigFuture ? 'Application à venir' : '',
      state: !vigIso ? 'missing' : vigFuture ? 'upcoming' : 'done',
      icon: !vigIso ? '' : vigFuture ? 'fi-rr-calendar' : 'fi-rr-check',
      badgeLabel: vigFuture ? 'À venir' : undefined,
      badgeVariant: vigFuture ? 'info' : undefined,
    });

    // 4. Validité / Échéance
    if (t.permanent_temporaire) {
      const inactive = INACTIVE_STATUTS.has(t.statut_texte);
      list.push({
        key: 'echeance',
        label: 'Durée d\'application',
        value: 'Permanent',
        detail: t.periode ? `Période : ${t.periode}` : 'Sans date de fin',
        state: inactive ? 'pending' : 'done',
        icon: inactive ? 'fi-rr-clock' : 'fi-rr-check',
      });
    } else {
      const finIso = this.extractIsoDate(t.date_fin);
      const expired = Boolean(finIso && finIso < today);
      list.push({
        key: 'echeance',
        label: 'Fin de validité',
        value: finIso ? this.ui.formatDate(finIso) : 'Date non renseignée',
        detail: t.periode ? `Période : ${t.periode}` : 'Texte temporaire',
        state: !finIso ? 'missing' : expired ? 'expired' : 'upcoming',
        icon: !finIso ? '' : expired ? 'fi-rr-exclamation' : 'fi-rr-calendar',
        badgeLabel: expired ? 'Expiré' : finIso ? 'Temporaire' : undefined,
        badgeVariant: expired ? 'danger' : finIso ? 'neutral' : undefined,
      });
    }

    // 5. Validation de l'intégration CICADA
    if (isLocked) {
      list.push({
        key: 'validation',
        label: 'Intégration CICADA',
        value: `Validé le ${this.ui.formatDate(t.date_validation)}`,
        detail: t.validateur ? `Par ${t.validateur}` : 'Texte verrouillé en lecture seule',
        state: 'done',
        icon: 'fi-rr-check',
      });
    } else {
      const ready = this._canValidate();
      const nbZ = t.nb_zones ?? 0;
      const nbD = t.nb_dispositions ?? 0;
      list.push({
        key: 'validation',
        label: 'Intégration CICADA',
        value: ready ? 'Prêt pour validation' : 'En cours d\'intégration',
        detail: `${nbZ} zone${nbZ > 1 ? 's' : ''} · ${nbD} disposition${nbD > 1 ? 's' : ''}`,
        state: ready ? 'current' : 'pending',
        icon: 'fi-rr-clock',
      });
    }

    return list;
  });

  readonly completedMilestonesCount = computed<number>(
    () =>
      this.milestones().filter((m) => m.state === 'done' || m.state === 'upcoming' || m.state === 'expired')
        .length,
  );

  toggleFiliation(): void {
    this.filiationExpanded.update((v) => !v);
  }

  toggleMilestones(): void {
    this.milestonesExpanded.update((v) => !v);
  }

  onSelectTexte(idTexte: number): void {
    this.selectTexte.emit(idTexte);
  }

  private extractIsoDate(raw?: string): string {
    if (!raw) return '';
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
    return match ? match[1] : '';
  }

  private extractYear(t: Texte): string {
    const iso =
      this.extractIsoDate(t.date_entree_vigueur) ||
      this.extractIsoDate(t.date_publication) ||
      this.extractIsoDate(t.date_signature);
    return iso ? iso.slice(0, 4) : '';
  }

  private chronologicalKey(t: Texte): string {
    return (
      this.extractIsoDate(t.date_entree_vigueur) ||
      this.extractIsoDate(t.date_publication) ||
      this.extractIsoDate(t.date_signature) ||
      ''
    );
  }

  private isTemporaireExpire(t: Texte, todayIso: string): boolean {
    if (t.permanent_temporaire) return false;
    const fin = this.extractIsoDate(t.date_fin);
    return Boolean(fin && fin < todayIso);
  }

  private todayIsoDate(): string {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
}
