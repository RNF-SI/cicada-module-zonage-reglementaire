import { Injectable, computed, inject, signal } from '@angular/core';

import {
  ActiveRole,
  ActiviteZpf,
  CicadaPlan,
  CicadaSite,
  Disposition,
  ModuleAccess,
  ModuleContext,
  ModuleViewMode,
  PendingRoleRequestItem,
  ReferentielPayload,
  RequestableOrganismeItem,
  RequestableSiteItem,
  TabName,
  TagVariant,
  Texte,
  TypePortee,
  Zone,
} from '../models/zonages.models';
import { ApiService } from './api.service';
import { UiService } from './ui.service';
import { getCicadaHostOrigin, setCicadaHostOrigin } from '../utils/cicada-host';

export const ZONE_COLORS = ['#025359', '#B74D5D', '#04854B', '#C97B2B', '#4E6B8A', '#8A4F7D'] as const;

@Injectable({ providedIn: 'root' })
export class ZonagesStoreService {
  private readonly api = inject(ApiService);
  private readonly ui = inject(UiService);

  readonly loading = signal<boolean>(true);
  readonly context = signal<ModuleContext | null>(null);
  readonly maxUploadMb = computed<number>(() => this.context()?.max_upload_mb ?? 20);
  readonly access = signal<ModuleAccess>({
    requires_access: false,
    is_super_admin: false,
    has_global_access: true,
    has_global_write: false,
    can_write_any: false,
    editable_site_ids: [],
    active_roles: [],
  });
  readonly referentiel = signal<ReferentielPayload | null>(null);

  readonly textes = signal<Texte[]>([]);
  readonly zones = signal<Zone[]>([]);
  readonly dispositions = signal<Disposition[]>([]);

  readonly pendingRoleRequests = signal<PendingRoleRequestItem[]>([]);
  readonly requestableOrganismes = signal<RequestableOrganismeItem[]>([]);
  readonly requestableSites = signal<RequestableSiteItem[]>([]);

  readonly cicadaBridgeAvailable = signal<boolean>(false);
  readonly cicadaSites = signal<CicadaSite[]>([]);
  readonly cicadaPlans = signal<CicadaPlan[]>([]);

  readonly viewMode = signal<ModuleViewMode>('home');
  readonly activeTab = signal<TabName>('textes');
  readonly heroFormTitle = signal<string | null>(null);

  // Filtres partagés pour la navigation inter-onglets
  readonly zoneFilterTexteId = signal<string>('');
  readonly dispFilterTexteId = signal<string>('');
  readonly dispFilterZoneId = signal<string>('');

  // Signal pour ouvrir le formulaire de création depuis le bouton Hero
  readonly createTrigger = signal<{ tab: TabName; seq: number } | null>(null);
  private triggerSeq = 0;

  // Signal pour revenir à la liste de l'onglet actif depuis le fil d'Ariane ou la navigation
  readonly formResetSeq = signal<number>(0);

  // Signal pour faire défiler vers la section "Droits d'édition & rôles réglementaires"
  readonly scrollToAccessRequestSeq = signal<number>(0);

  // Modale de demande de rôle réglementaire (style « Mes sites »)
  readonly roleRequestModalOpen = signal<boolean>(false);

  // Texte en cours de validation d'intégration
  readonly validatingTexteId = signal<number | null>(null);

  readonly hasRequestableRoles = computed<boolean>(
    () => this.requestableSites().length > 0 || this.requestableOrganismes().length > 0,
  );

  readonly hasGlobalWrite = computed<boolean>(() => Boolean(this.access().has_global_write));
  readonly canWriteAny = computed<boolean>(() =>
    Boolean(this.access().has_global_write || this.access().can_write_any),
  );
  readonly activeRoles = computed<ActiveRole[]>(() => this.access().active_roles || []);

  readonly editableSiteIdSet = computed<Set<number>>(
    () => new Set<number>(this.access().editable_site_ids || []),
  );

  readonly editableCicadaSites = computed<CicadaSite[]>(() => {
    const sites = this.cicadaSites();
    if (this.hasGlobalWrite()) return sites;
    const allowed = this.editableSiteIdSet();
    if (!allowed.size) return [];
    const byId = new Map<number, CicadaSite>();
    for (const s of sites) {
      if (allowed.has(s.id_site)) {
        byId.set(s.id_site, s);
      }
    }
    // Ajoute d'éventuels sites éditables via rôle réglementaire non retournés par /bridge/sites
    for (const sid of allowed) {
      if (!byId.has(sid)) {
        const matchTexte = this.textes().find((t) => t.id_site === sid && t.nom_site);
        const matchRole = this.activeRoles().find((r) => r.id_site === sid && r.scope);
        byId.set(sid, {
          id_site: sid,
          nom_site: matchTexte?.nom_site || matchRole?.scope || `Site #${sid}`,
        });
      }
    }
    return [...byId.values()].sort((a, b) => a.nom_site.localeCompare(b.nom_site, 'fr'));
  });

  readonly editableTextes = computed<Texte[]>(() =>
    this.textes().filter((t) => Boolean(t.can_edit)),
  );

  readonly canCreateDisposition = computed<boolean>(() => this.editableTextes().length > 0);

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

      setCicadaHostOrigin(ctx.host_origin);
      this.context.set(ctx);
      this.access.set(
        ctx.access || {
          requires_access: false,
          is_super_admin: false,
          has_global_access: true,
          has_global_write: false,
          can_write_any: false,
          editable_site_ids: [],
          active_roles: [],
        },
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
        requires_access: false,
        has_global_write: false,
        can_write_any: false,
        active_roles: [] as ActiveRole[],
        pending_requests: [] as PendingRoleRequestItem[],
        requestable_organismes: [] as RequestableOrganismeItem[],
        requestable_sites: [] as RequestableSiteItem[],
      })),
    ]);

    setCicadaHostOrigin(ctx.host_origin);
    this.context.set(ctx);
    if (ctx.access) {
      this.access.set(ctx.access);
    }
    this.textes.set(textesRes.items || []);
    this.zones.set(zonesRes.items || []);
    this.dispositions.set(dispsRes.items || []);
    this.pendingRoleRequests.set(catalogRes?.pending_requests || []);
    this.requestableOrganismes.set(catalogRes?.requestable_organismes || []);
    this.requestableSites.set(catalogRes?.requestable_sites || []);
  }

  goToModuleHome(): void {
    this.viewMode.set('home');
    this.heroFormTitle.set(null);
    this.formResetSeq.update((v) => v + 1);
  }

  enterExplorer(): void {
    this.viewMode.set('explorer');
    this.heroFormTitle.set(null);
    this.formResetSeq.update((v) => v + 1);
  }

  enterSaisie(tab?: TabName): void {
    this.viewMode.set('saisie');
    this.heroFormTitle.set(null);
    if (tab) {
      this.activeTab.set(tab);
    }
    this.formResetSeq.update((v) => v + 1);
  }

  switchTab(tabName: TabName): void {
    this.viewMode.set('saisie');
    this.activeTab.set(tabName);
    this.heroFormTitle.set(null);
    this.formResetSeq.update((v) => v + 1);
  }

  setHeroFormMode(title: string | null): void {
    this.heroFormTitle.set(title);
  }

  triggerCreateForTab(tab: TabName): void {
    this.triggerSeq += 1;
    this.createTrigger.set({ tab, seq: this.triggerSeq });
  }

  backToList(): void {
    this.heroFormTitle.set(null);
    this.formResetSeq.update((v) => v + 1);
  }

  openZonesForTexte(texteId: number | string): void {
    this.zoneFilterTexteId.set(String(texteId));
    this.switchTab('zones');
  }

  openDispositionsForTexte(texteId: number | string): void {
    this.dispFilterZoneId.set('');
    this.dispFilterTexteId.set(String(texteId));
    this.switchTab('dispositions');
  }

  async validateTexteIntegration(texte: Texte): Promise<boolean> {
    if (!texte.can_edit) {
      this.ui.showToast("Vous n'avez pas les droits de validation sur ce texte.", true);
      return false;
    }

    const isRevalidation = Boolean(texte.date_validation);
    const completenessNote =
      texte.nb_zones === 0 || texte.nb_dispositions === 0
        ? ` Attention : ce texte comporte actuellement ${texte.nb_zones} zone(s) et ${texte.nb_dispositions} disposition(s).`
        : ` (${texte.nb_zones} zone(s), ${texte.nb_dispositions} disposition(s)).`;

    const message = isRevalidation
      ? `Mettre à jour la date de validation de l'intégration du texte « ${texte.nom_reglementation} » ? La date du jour et votre nom remplaceront la validation du ${this.ui.formatDate(texte.date_validation)}.`
      : `Confirmez-vous la validation de l'intégration complète du texte « ${texte.nom_reglementation} » ?${completenessNote} La date du jour et votre nom seront enregistrés comme validation dans CICADA.`;

    const ok = await this.ui.confirm({
      title: isRevalidation
        ? "Mettre à jour la validation du texte"
        : "Valider l'intégration du texte",
      message,
      confirmLabel: "Valider l'intégration du texte",
      danger: false,
    });
    if (!ok) return false;

    this.validatingTexteId.set(texte.id_texte);
    try {
      const validated = await this.api.validateTexte(texte.id_texte);
      await this.refreshAllData();
      this.ui.showToast(
        `Intégration du texte validée le ${this.ui.formatDate(validated.date_validation)}.`,
      );
      return true;
    } catch (err) {
      this.ui.showToast(
        err instanceof Error ? err.message : "Erreur lors de la validation de l'intégration.",
        true,
      );
      return false;
    } finally {
      this.validatingTexteId.set(null);
    }
  }

  openDispositionsForZone(zoneId: number | string): void {
    this.dispFilterZoneId.set(String(zoneId));
    this.switchTab('dispositions');
  }

  openRoleRequestModal(): void {
    this.roleRequestModalOpen.set(true);
  }

  closeRoleRequestModal(): void {
    this.roleRequestModalOpen.set(false);
  }

  goToAccessRequests(): void {
    this.openRoleRequestModal();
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
      window.parent.postMessage({ type: 'cicada:module:navigate-home' }, getCicadaHostOrigin());
    } else {
      this.goToModuleHome();
    }
  }

  navigateAdminModules(): void {
    if (this.isEmbeddedInCicada()) {
      window.parent.postMessage(
        { type: 'cicada:module:navigate-admin-modules' },
        getCicadaHostOrigin(),
      );
    }
  }

  navigateMyRequests(): void {
    if (this.isEmbeddedInCicada()) {
      window.parent.postMessage({ type: 'cicada:module:navigate-requests' }, getCicadaHostOrigin());
    }
  }

  requestRoleAccess(resourceId: string, resourceLabel: string): void {
    if (!this.isEmbeddedInCicada()) {
      this.ui.showToast(
        "Ouvrez ce module depuis l'interface CICADA pour soumettre une demande de rôle réglementaire.",
        true,
      );
      return;
    }
    window.parent.postMessage(
      {
        type: 'cicada:module:request-access',
        resourceId,
        resourceLabel,
      },
      getCicadaHostOrigin(),
    );
  }
}
