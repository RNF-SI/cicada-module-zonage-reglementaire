import { Injectable, computed, inject, signal } from '@angular/core';

import {
  AccessCatalogTexteItem,
  ActiviteZpf,
  CicadaPlan,
  CicadaSite,
  Disposition,
  ModuleAccess,
  ModuleContext,
  ReferentielPayload,
  TabName,
  TagVariant,
  Texte,
  TypePortee,
  Zone,
} from '../models/zonages.models';
import { ApiService } from './api.service';
import { UiService } from './ui.service';

export const ZONE_COLORS = ['#025359', '#B74D5D', '#04854B', '#C97B2B', '#4E6B8A', '#8A4F7D'] as const;

@Injectable({ providedIn: 'root' })
export class ZonagesStoreService {
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);

  readonly loading = signal<boolean>(true);
  readonly context = signal<ModuleContext | null>(null);
  readonly access = signal<ModuleAccess>({
    requires_access: false,
    is_super_admin: false,
    has_global_access: true,
  });
  readonly referentiel = signal<ReferentielPayload | null>(null);

  readonly textes = signal<Texte[]>([]);
  readonly zones = signal<Zone[]>([]);
  readonly dispositions = signal<Disposition[]>([]);

  readonly pendingTexteRequests = signal<AccessCatalogTexteItem[]>([]);
  readonly otherTextes = signal<AccessCatalogTexteItem[]>([]);
  readonly lockedZonesCount = signal<number>(0);

  readonly cicadaBridgeAvailable = signal<boolean>(false);
  readonly cicadaSites = signal<CicadaSite[]>([]);
  readonly cicadaPlans = signal<CicadaPlan[]>([]);

  readonly activeTab = signal<TabName>('textes');
  readonly heroFormTitle = signal<string | null>(null);

  // Filtres partagés pour la navigation inter-onglets
  readonly zoneFilterTexteId = signal<string>('');
  readonly dispFilterTexteId = signal<string>('');
  readonly dispFilterZoneId = signal<string>('');

  // Signal pour ouvrir le formulaire de création depuis le bouton Hero
  readonly createTrigger = signal<{ tab: TabName; seq: number } | null>(null);
  private triggerSeq = 0;

  // Signal pour revenir à la liste des textes depuis le fil d'Ariane
  readonly textesListResetSeq = signal<number>(0);

  // Signal pour faire défiler vers la section "Demander l'accès"
  readonly scrollToAccessRequestSeq = signal<number>(0);

  readonly zpfByCode = computed<Record<string, ActiviteZpf>>(() => {
    const ref = this.referentiel();
    if (!ref) return {};
    const map: Record<string, ActiviteZpf> = {};
    for (const a of ref.activites_zpf) {
      map[a.code] = a;
    }
    return map;
  });

  readonly regimeVariants = computed<Record<string, TagVariant>>(() => {
    const ref = this.referentiel();
    if (!ref) return {};
    const map: Record<string, TagVariant> = {};
    for (const r of ref.nomenclatures.REGIME) {
      map[r.code] = r.variant || 'neutral';
    }
    return map;
  });

  readonly cicadaSitesById = computed<Record<number, CicadaSite>>(() => {
    const map: Record<number, CicadaSite> = {};
    for (const s of this.cicadaSites()) {
      map[s.id_site] = s;
    }
    return map;
  });

  readonly cicadaSitesWithGeom = computed<CicadaSite[]>(() =>
    this.cicadaSites().filter((s) => Boolean(s.geom)),
  );

  readonly textesById = computed<Record<number, Texte>>(() => {
    const map: Record<number, Texte> = {};
    for (const t of this.textes()) {
      map[t.id_texte] = t;
    }
    return map;
  });

  isEmbeddedInCicada(): boolean {
    return Boolean(window.parent && window.parent !== window);
  }

  async init(): Promise<void> {
    this.loading.set(true);
    try {
      const [ctx, ref, cicadaSitesRes, cicadaPlansRes] = await Promise.all([
        this.api.getContext(),
        this.api.getReferentiel(),
        this.api.getCicadaSites().catch(() => ({ available: false, items: [] as CicadaSite[] })),
        this.api.getCicadaPlans().catch(() => ({ available: false, items: [] as CicadaPlan[] })),
      ]);

      this.context.set(ctx);
      this.access.set(
        ctx.access || { requires_access: false, is_super_admin: false, has_global_access: true },
      );
      this.referentiel.set(ref);
      this.cicadaBridgeAvailable.set(Boolean(cicadaSitesRes?.available));
      this.cicadaSites.set(cicadaSitesRes?.items || []);
      this.cicadaPlans.set(cicadaPlansRes?.items || []);

      await this.refreshAllData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erreur de chargement initial';
      this.ui.showToast(msg, true);
    } finally {
      this.loading.set(false);
    }
  }

  async refreshAllData(): Promise<void> {
    const [ctx, textesRes, zonesRes, dispsRes, catalogRes] = await Promise.all([
      this.api.getContext(),
      this.api.getTextes(),
      this.api.getZones(),
      this.api.getDispositions(),
      this.api.getAccessCatalog().catch(() => ({
        pending: [] as AccessCatalogTexteItem[],
        other: [] as AccessCatalogTexteItem[],
        locked_zones_count: 0,
      })),
    ]);

    this.context.set(ctx);
    if (ctx.access) {
      this.access.set(ctx.access);
    }
    this.textes.set(textesRes.items || []);
    this.zones.set(zonesRes.items || []);
    this.dispositions.set(dispsRes.items || []);
    this.pendingTexteRequests.set(catalogRes?.pending || []);
    this.otherTextes.set(catalogRes?.other || []);
    this.lockedZonesCount.set(catalogRes?.locked_zones_count || 0);
  }

  switchTab(tabName: TabName): void {
    this.activeTab.set(tabName);
    this.heroFormTitle.set(null);
    if (tabName === 'textes') {
      this.textesListResetSeq.update((v) => v + 1);
    }
  }

  setHeroFormMode(title: string | null): void {
    this.heroFormTitle.set(title);
  }

  triggerCreateForTab(tab: TabName): void {
    this.triggerSeq += 1;
    this.createTrigger.set({ tab, seq: this.triggerSeq });
  }

  backToTextesList(): void {
    this.heroFormTitle.set(null);
    this.textesListResetSeq.update((v) => v + 1);
  }

  openZonesForTexte(texteId: number | string): void {
    this.zoneFilterTexteId.set(String(texteId));
    this.switchTab('zones');
  }

  openDispositionsForTexte(texteId: number | string): void {
    this.dispFilterTexteId.set(String(texteId));
    this.switchTab('dispositions');
  }

  openDispositionsForZone(zoneId: number | string): void {
    this.dispFilterZoneId.set(String(zoneId));
    this.switchTab('dispositions');
  }

  goToAccessRequests(): void {
    this.switchTab('textes');
    this.scrollToAccessRequestSeq.update((v) => v + 1);
  }

  porteeLabel(typePortee: TypePortee | string, codePortee: string): string {
    if (typePortee === 'Texte') return 'Texte général';
    if (typePortee === 'Activité') {
      const act = this.zpfByCode()[codePortee];
      return act ? `${act.code} — ${act.libelle}` : codePortee;
    }
    return codePortee;
  }

  regimeVariant(regime: string): TagVariant {
    return this.regimeVariants()[regime] || 'neutral';
  }

  navigateHome(): void {
    if (this.isEmbeddedInCicada()) {
      window.parent.postMessage({ type: 'cicada:module:navigate-home' }, window.location.origin);
    } else {
      this.switchTab('textes');
    }
  }

  navigateAdminModules(): void {
    if (this.isEmbeddedInCicada()) {
      window.parent.postMessage(
        { type: 'cicada:module:navigate-admin-modules' },
        window.location.origin,
      );
    }
  }

  navigateMyRequests(): void {
    if (this.isEmbeddedInCicada()) {
      window.parent.postMessage({ type: 'cicada:module:navigate-requests' }, window.location.origin);
    }
  }

  requestTexteAccess(texte: AccessCatalogTexteItem): void {
    if (!this.isEmbeddedInCicada()) {
      this.ui.showToast(
        "Ouvrez ce module depuis l'interface CICADA pour soumettre une demande d'accès.",
        true,
      );
      return;
    }
    window.parent.postMessage(
      {
        type: 'cicada:module:request-access',
        resourceId: texte.resource_id || `texte:${texte.id_texte}`,
        resourceLabel: texte.nom_reglementation || `Texte #${texte.id_texte}`,
      },
      window.location.origin,
    );
  }
}
