import { Injectable, computed, inject, signal } from '@angular/core';

import {
  ActiveRole,
  ActiviteZpf,
  AttributTransversal,
  CicadaPlan,
  CicadaSite,
  Disposition,
  DispositionAttribut,
  DispositionParentTargetOption,
  DispositionPorteeSelection,
  ExceptionParentTargetInfo,
  IntegrationStatusFilter,
  LogicalConnector,
  ModuleAccess,
  ModuleContext,
  ModuleViewMode,
  NomenclatureItem,
  PendingRoleRequestItem,
  PratiqueAssociee,
  QualificatifRef,
  ReferentielPayload,
  RequestableOrganismeItem,
  RequestableSiteItem,
  TabName,
  TagVariant,
  Texte,
  TexteDetailSection,
  TypePortee,
  Zone,
} from '../models/zonages.models';
import { ApiService } from './api.service';
import { UiService } from './ui.service';
import { getCicadaHostOrigin, setCicadaHostOrigin } from '../utils/cicada-host';
import { normalizeParenCount } from '../../shared/portees-logic';
import { SearchIndex } from '../../shared/search-index';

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
  readonly integrationStatusFilter = signal<IntegrationStatusFilter>('all');
  readonly selectedTexteId = signal<number | null>(null);
  readonly texteDetailSection = signal<TexteDetailSection>('overview');
  readonly heroFormTitle = signal<string | null>(null);

  // Filtres partagés pour la navigation
  readonly zoneFilterTexteId = signal<string>('');
  readonly dispFilterTexteId = signal<string>('');
  readonly dispFilterZoneId = signal<string>('');

  // Signaux pour la chaîne de saisie guidée (Texte -> Zones -> Dispositions -> Synthèse)
  readonly pendingZoneCreateSeq = signal<number>(0);
  readonly pendingDispCreate = signal<{
    texteId: number;
    zoneId: number | null;
    seq: number;
  } | null>(null);
  readonly focusedZoneId = signal<number | null>(null);
  readonly focusedDispositionId = signal<number | null>(null);
  private pipelineSeq = 0;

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
        const matchSiteRef = this.textes()
          .flatMap((t) => t.sites || [])
          .find((s) => s.id_site === sid && s.nom_site);
        const matchTexte = this.textes().find((t) => t.id_site === sid && t.nom_site);
        const matchRole = this.activeRoles().find((r) => r.id_site === sid && r.scope);
        byId.set(sid, {
          id_site: sid,
          nom_site: matchSiteRef?.nom_site || matchTexte?.nom_site || matchRole?.scope || `Site #${sid}`,
        });
      }
    }
    return [...byId.values()].sort((a, b) => a.nom_site.localeCompare(b.nom_site, 'fr'));
  });

  readonly editableTextes = computed<Texte[]>(() =>
    this.textes().filter((t) => Boolean(t.can_edit) && !this.isTexteLocked(t)),
  );

  readonly selectedTexte = computed<Texte | null>(() => {
    const id = this.selectedTexteId();
    if (id === null) return null;
    return this.textesById()[id] ?? null;
  });

  readonly textesCountByIntegrationStatus = computed(() => {
    const all = this.textes();
    const validated = all.filter((t) => this.isTexteLocked(t)).length;
    return {
      all: all.length,
      in_progress: all.length - validated,
      validated,
    };
  });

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

  readonly qualificatifsByCode = computed<Record<string, QualificatifRef>>(() => {
    const ref = this.referentiel();
    if (!ref) return {};
    const map: Record<string, QualificatifRef> = {};
    for (const a of ref.attributs_transversaux || []) {
      map[a.code] = { ...a, type: 'transversal' };
    }
    for (const p of ref.pratiques_associees || []) {
      map[p.code] = { ...p, type: 'pratique' };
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

  // Index de recherche français pré-calculés en mémoire (accents, pluriels, synonymes ZPF, fautes)
  readonly activitesSearchIndex = computed<SearchIndex<ActiviteZpf>>(() => {
    const acts = this.referentiel()?.activites_zpf ?? [];
    return new SearchIndex(acts, (a) => [
      { text: a.code, weight: 3.5 },
      { text: a.libelle, weight: 3.0 },
      { text: a.exemples, weight: 1.8 },
      { text: a.definition, weight: 1.0 },
      { text: (a.milieux || []).join(' '), weight: 1.1 },
    ]);
  });

  readonly themesSearchIndex = computed<SearchIndex<NomenclatureItem>>(() => {
    const themes = this.referentiel()?.nomenclatures?.THEME ?? [];
    return new SearchIndex(themes, (t) => [
      { text: t.label, weight: 3.0 },
      { text: t.detail || '', weight: 1.2 },
    ]);
  });

  readonly attributsTransversauxSearchIndex = computed<SearchIndex<AttributTransversal>>(() => {
    const attrs = this.referentiel()?.attributs_transversaux ?? [];
    return new SearchIndex(attrs, (a) => [
      { text: `${a.code} ${a.valeur}`, weight: 3.0 },
      { text: `${a.attribut} ${a.parent_valeur || ''} ${a.parent_code || ''}`, weight: 2.4 },
      { text: a.description, weight: 1.3 },
      { text: 'transversal', weight: 0.6 },
    ]);
  });

  readonly pratiquesAssocieesSearchIndex = computed<SearchIndex<PratiqueAssociee>>(() => {
    const pratiques = this.referentiel()?.pratiques_associees ?? [];
    return new SearchIndex(pratiques, (p) => [
      { text: `${p.code} ${p.valeur}`, weight: 3.0 },
      { text: `${p.attribut} ${p.branche_label}`, weight: 2.2 },
      { text: `${p.branche} pratique`, weight: 0.8 },
    ]);
  });

  readonly textesSearchIndex = computed<SearchIndex<Texte>>(() => {
    const textes = this.textes();
    return new SearchIndex(textes, (t) => {
      const siteNames =
        this.getTexteSites(t)
          .map((s) => s.nom_site)
          .join(' ') ||
        t.nom_site ||
        '';
      return [
        { text: `${t.nom_reglementation} ${t.ref} #${t.id_texte}`, weight: 3.0 },
        { text: t.titre_texte, weight: 2.4 },
        { text: siteNames, weight: 2.0 },
        { text: `${t.autorite} ${t.type_texte} ${t.type_reglementation} ${t.statut_texte}`, weight: 1.4 },
      ];
    });
  });

  readonly dispositionsSearchIndex = computed<SearchIndex<Disposition>>(() => {
    const disps = this.dispositions();
    const textesById = this.textesById();
    // Lecture réactive du référentiel pour ré-indexer dès que les libellés ZPF sont chargés
    void this.referentiel();
    return new SearchIndex(disps, (d) => {
      const portees = this.dispositionPortees(d);
      const porteeCodes = portees.map((p) => p.code_portee).join(' ');
      const zpfDetails = portees
        .map((p) => {
          if (p.type_portee === 'Activité') {
            const act = this.zpfByCode()[p.code_portee];
            return act ? `${act.libelle} ${act.exemples || ''}` : '';
          }
          if (p.type_portee === 'Qualificatif') {
            const q = this.qualificatifsByCode()[p.code_portee];
            return q ? `${q.attribut} ${q.parent_valeur || ''} ${q.valeur} ${q.description || ''}` : '';
          }
          return '';
        })
        .join(' ');
      const attrsStr = (d.attributs || [])
        .map((a) => `${a.attribut} ${a.valeur} ${a.code}`)
        .join(' ');
      const zoneNames = (d.zones || []).map((z) => z.nom_zone).join(' ');
      const tName = textesById[d.id_texte]?.nom_reglementation || '';
      return [
        { text: this.dispositionPorteeSummary(d), weight: 3.0 },
        { text: `${d.article} ${d.alinea || ''} ${this.formatArticleAlinea(d)} ${porteeCodes}`, weight: 2.6 },
        { text: d.verbatim, weight: 2.2 },
        { text: `${attrsStr} ${zpfDetails}`, weight: 1.8 },
        { text: `${d.condition_temporelle} ${d.condition_quantitative} ${d.condition_autre}`, weight: 1.5 },
        { text: `${d.regime} ${tName} ${zoneNames}`, weight: 1.2 },
      ];
    });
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

  isTexteLocked(texte: Pick<Texte, 'is_locked' | 'is_validated' | 'date_validation'> | null | undefined): boolean {
    if (!texte) return false;
    return Boolean(texte.is_locked ?? texte.is_validated ?? (texte.date_validation || '').trim());
  }

  getTexteSiteIds(texte: Pick<Texte, 'site_ids' | 'id_site'> | null | undefined): number[] {
    if (!texte) return [];
    const ids: number[] = [];
    if (Array.isArray(texte.site_ids)) {
      for (const sid of texte.site_ids) {
        if (typeof sid === 'number' && !Number.isNaN(sid) && !ids.includes(sid)) {
          ids.push(sid);
        }
      }
    }
    if (typeof texte.id_site === 'number' && !Number.isNaN(texte.id_site) && !ids.includes(texte.id_site)) {
      ids.unshift(texte.id_site);
    }
    return ids;
  }

  getTexteSites(texte: Texte | null | undefined): CicadaSite[] {
    if (!texte) return [];
    const byId = this.cicadaSitesById();
    const refById = new Map<number, string>();
    for (const ref of texte.sites || []) {
      refById.set(ref.id_site, ref.nom_site);
    }
    return this.getTexteSiteIds(texte).map((sid) => {
      const full = byId[sid];
      if (full) return full;
      return {
        id_site: sid,
        nom_site: refById.get(sid) || (texte.id_site === sid ? texte.nom_site : '') || `Site #${sid}`,
      };
    });
  }

  buildSiteGeomsFallback(siteIds: number[]): Record<number, { nom_site: string; geom: unknown }> {
    const byId = this.cicadaSitesById();
    const map: Record<number, { nom_site: string; geom: unknown }> = {};
    for (const sid of siteIds) {
      const site = byId[sid];
      if (site) {
        map[sid] = { nom_site: site.nom_site, geom: site.geom ?? null };
      }
    }
    return map;
  }

  goToModuleHome(): void {
    this.viewMode.set('home');
    this.selectedTexteId.set(null);
    this.focusedZoneId.set(null);
    this.focusedDispositionId.set(null);
    this.heroFormTitle.set(null);
    this.formResetSeq.update((v) => v + 1);
  }

  enterExplorer(): void {
    this.viewMode.set('explorer');
    this.selectedTexteId.set(null);
    this.focusedZoneId.set(null);
    this.focusedDispositionId.set(null);
    this.heroFormTitle.set(null);
    this.formResetSeq.update((v) => v + 1);
  }

  enterSaisie(_tab?: TabName): void {
    this.viewMode.set('saisie');
    this.selectedTexteId.set(null);
    this.focusedZoneId.set(null);
    this.focusedDispositionId.set(null);
    this.heroFormTitle.set(null);
    this.activeTab.set('textes');
    this.formResetSeq.update((v) => v + 1);
  }

  backToTextesList(): void {
    this.enterSaisie('textes');
  }

  openTexteDetail(
    texteId: number,
    section: TexteDetailSection = 'overview',
    opts?: {
      autoCreateZone?: boolean;
      autoCreateDispZoneId?: number | null;
      focusZoneId?: number | null;
      focusDispositionId?: number | null;
      filterZoneId?: number | null;
    },
  ): void {
    this.selectedTexteId.set(texteId);
    this.texteDetailSection.set(section);
    this.viewMode.set('texte-detail');
    this.heroFormTitle.set(null);
    this.zoneFilterTexteId.set(String(texteId));
    this.dispFilterTexteId.set(String(texteId));
    this.dispFilterZoneId.set(opts?.filterZoneId ? String(opts.filterZoneId) : '');
    this.focusedZoneId.set(opts?.focusZoneId ?? null);
    this.focusedDispositionId.set(opts?.focusDispositionId ?? null);

    if (opts?.autoCreateZone) {
      this.pipelineSeq += 1;
      this.pendingZoneCreateSeq.set(this.pipelineSeq);
    }
    if (opts && 'autoCreateDispZoneId' in opts) {
      this.pipelineSeq += 1;
      this.pendingDispCreate.set({
        texteId,
        zoneId: opts.autoCreateDispZoneId ?? null,
        seq: this.pipelineSeq,
      });
    }
    if (!(section === 'dispositions' && opts?.focusDispositionId != null)) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  switchTexteSection(
    section: TexteDetailSection,
    focusZoneId: number | null = null,
    focusDispositionId: number | null = null,
  ): void {
    const tid = this.selectedTexteId();
    if (tid === null) {
      this.backToTextesList();
      return;
    }
    this.texteDetailSection.set(section);
    this.focusedZoneId.set(focusZoneId);
    this.focusedDispositionId.set(section === 'dispositions' ? focusDispositionId : null);
    if (section === 'zones') {
      this.zoneFilterTexteId.set(String(tid));
    } else if (section === 'dispositions') {
      this.dispFilterTexteId.set(String(tid));
      this.dispFilterZoneId.set('');
    }
    this.formResetSeq.update((v) => v + 1);
    if (!(section === 'dispositions' && focusDispositionId !== null)) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  clearFocusedDisposition(): void {
    this.focusedDispositionId.set(null);
  }

  clearPendingZoneCreate(): void {
    this.pendingZoneCreateSeq.set(0);
  }

  clearPendingDispCreate(): void {
    this.pendingDispCreate.set(null);
  }

  switchTab(tabName: TabName): void {
    if (tabName === 'textes') {
      this.enterSaisie('textes');
      return;
    }
    const tid = this.selectedTexteId();
    if (tid !== null) {
      this.switchTexteSection(tabName);
      return;
    }
    this.enterSaisie('textes');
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
    this.openTexteDetail(Number(texteId), 'zones');
  }

  openDispositionsForTexte(texteId: number | string): void {
    this.openTexteDetail(Number(texteId), 'dispositions');
  }

  getTexteValidationMissing(texte: Texte | null | undefined): string[] {
    if (!texte) {
      return [
        'le texte (nom et titre)',
        'au moins une zone géographique',
        'au moins une disposition réglementaire',
      ];
    }
    const missing: string[] = [];
    const hasTexte =
      Boolean((texte.nom_reglementation || '').trim()) &&
      Boolean((texte.titre_texte || '').trim());
    if (!hasTexte) {
      missing.push('le texte (nom et titre)');
    }
    const nbZones = Number(texte.nb_zones ?? 0);
    if (nbZones < 1) {
      missing.push('au moins une zone géographique');
    }
    const nbDispositions = Number(texte.nb_dispositions ?? 0);
    if (nbDispositions < 1) {
      missing.push('au moins une disposition réglementaire');
    }
    return missing;
  }

  canValidateTexte(texte: Texte | null | undefined): boolean {
    return Boolean(texte && texte.can_edit && this.getTexteValidationMissing(texte).length === 0);
  }

  getTexteValidationBlockerMessage(texte: Texte | null | undefined): string | null {
    const missing = this.getTexteValidationMissing(texte);
    if (!missing.length) return null;
    const missingStr =
      missing.length === 1
        ? missing[0]
        : `${missing.slice(0, -1).join(', ')} et ${missing[missing.length - 1]}`;
    return `Impossible de valider ce zonage réglementaire : il manque ${missingStr}.`;
  }

  async validateTexteIntegration(texte: Texte): Promise<boolean> {
    if (!texte.can_edit) {
      this.ui.showToast("Vous n'avez pas les droits de validation sur ce texte.", true);
      return false;
    }

    const blocker = this.getTexteValidationBlockerMessage(texte);
    if (blocker) {
      this.ui.showToast(blocker, true);
      return false;
    }

    const message =
      `Confirmez-vous la validation de l'intégration complète du texte « ${texte.nom_reglementation} » ` +
      `(${texte.nb_zones} zone(s), ${texte.nb_dispositions} disposition(s)) ? ` +
      `Une fois validé, le texte, ses zones et ses dispositions seront verrouillés en lecture seule (vous pourrez le repasser en cours d'intégration via « Modifier ce texte »).`;

    const ok = await this.ui.confirm({
      title: "Valider l'intégration du texte",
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
        `Texte validé le ${this.ui.formatDate(validated.date_validation)} et verrouillé en lecture seule.`,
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

  async unvalidateTexteIntegration(texte: Texte): Promise<boolean> {
    if (!texte.can_edit) {
      this.ui.showToast("Vous n'avez pas les droits pour modifier ce texte.", true);
      return false;
    }

    const dateTxt = texte.date_validation ? ` du ${this.ui.formatDate(texte.date_validation)}` : '';
    const ok = await this.ui.confirm({
      title: 'Modifier ce texte réglementaire',
      message:
        `Repasser le texte « ${texte.nom_reglementation} » en cours d'intégration ? ` +
        `Il sera de nouveau modifiable (métadonnées, zones et dispositions) et la validation${dateTxt} devra être renouvelée après vos modifications.`,
      confirmLabel: "Repasser en cours d'intégration",
      danger: false,
    });
    if (!ok) return false;

    this.validatingTexteId.set(texte.id_texte);
    try {
      await this.api.unvalidateTexte(texte.id_texte);
      await this.refreshAllData();
      this.ui.showToast(
        "Texte déverrouillé : vous pouvez de nouveau modifier ses informations, zones et dispositions.",
      );
      return true;
    } catch (err) {
      this.ui.showToast(
        err instanceof Error ? err.message : 'Erreur lors du déverrouillage du texte.',
        true,
      );
      return false;
    } finally {
      this.validatingTexteId.set(null);
    }
  }

  openDispositionsForZone(zoneId: number | string): void {
    const zid = Number(zoneId);
    const currentTid = this.selectedTexteId();
    if (currentTid !== null) {
      this.openTexteDetail(currentTid, 'dispositions', { filterZoneId: zid });
      return;
    }
    const zone = this.zones().find((z) => z.id_zone === zid);
    const linkedTid = zone?.texte_ids?.[0];
    if (linkedTid) {
      this.openTexteDetail(linkedTid, 'dispositions', { filterZoneId: zid });
      return;
    }
    this.enterSaisie('textes');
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

  porteeLabel(
    typePortee: TypePortee | string,
    codePortee: string,
    attributs?: DispositionAttribut[],
  ): string {
    if (typePortee === 'Texte') return 'Texte général';
    if (typePortee === 'Activité') {
      const act = this.zpfByCode()[codePortee];
      return act ? act.libelle : codePortee;
    }
    if (typePortee === 'Qualificatif') {
      const q = this.qualificatifsByCode()[codePortee];
      if (q) {
        const attrLabel = q.parent_valeur ? `${q.attribut} — ${q.parent_valeur}` : q.attribut;
        return attrLabel ? `${attrLabel} : ${q.valeur}` : q.valeur;
      }
      const attr = (attributs || []).find((a) => a.code === codePortee);
      if (attr) {
        return attr.attribut ? `${attr.attribut} : ${attr.valeur}` : attr.valeur;
      }
      return codePortee;
    }
    return codePortee;
  }

  effectiveConnector(
    conn: LogicalConnector | string | null | undefined,
    fallback: LogicalConnector = 'OU',
  ): LogicalConnector {
    const up = (conn || '').toUpperCase();
    if (up === 'ET' || up === 'OU') return up;
    return fallback;
  }

  dispositionPortees(
    d: Pick<Disposition, 'type_portee' | 'code_portee' | 'portees'>,
  ): DispositionPorteeSelection[] {
    if (Array.isArray(d.portees) && d.portees.length > 0) {
      return d.portees.map((p, idx) => {
        const openP = normalizeParenCount(p.open_parens);
        const closeP = normalizeParenCount(p.close_parens);
        const item: DispositionPorteeSelection = {
          type_portee: p.type_portee,
          code_portee: (p.type_portee as string) === 'Texte' ? '' : p.code_portee,
          connecteur:
            idx === 0
              ? null
              : this.effectiveConnector(
                  p.connecteur,
                  p.type_portee === 'Qualificatif' ? 'ET' : 'OU',
                ),
        };
        if (openP > 0) item.open_parens = openP;
        if (closeP > 0) item.close_parens = closeP;
        return item;
      });
    }
    if (!d.type_portee) return [];
    return [
      {
        type_portee: d.type_portee,
        code_portee: (d.type_portee as string) === 'Texte' ? '' : d.code_portee,
        connecteur: null,
      },
    ];
  }

  unlistedAttributs(
    d: Pick<Disposition, 'type_portee' | 'code_portee' | 'portees'> & {
      attributs?: DispositionAttribut[];
    },
  ): DispositionAttribut[] {
    const attrs = d.attributs || [];
    if (!attrs.length) return [];
    const listedCodes = new Set(
      this.dispositionPortees(d)
        .filter((p) => p.type_portee === 'Qualificatif')
        .map((p) => p.code_portee),
    );
    if (!listedCodes.size) return attrs;
    return attrs.filter((a) => !listedCodes.has(a.code));
  }

  dispositionPorteeSummary(
    d: Pick<Disposition, 'type_portee' | 'code_portee' | 'portees'> & {
      attributs?: DispositionAttribut[];
    },
  ): string {
    const portees = this.dispositionPortees(d);
    if (!portees.length) {
      const attrs = d.attributs || [];
      if (attrs.length > 0) {
        return attrs
          .map((a, idx) => {
            const lbl = a.attribut ? `${a.attribut} : ${a.valeur}` : a.valeur;
            if (idx === 0) return lbl;
            return `${this.effectiveConnector(a.connecteur, 'ET')} ${lbl}`;
          })
          .join(' ');
      }
      return this.porteeLabel(d.type_portee, d.code_portee, d.attributs) || 'Sans portée';
    }
    return portees
      .map((p, idx) => {
        const openStr = '('.repeat(normalizeParenCount(p.open_parens));
        const closeStr = ')'.repeat(normalizeParenCount(p.close_parens));
        const lbl = `${openStr}${this.porteeLabel(p.type_portee, p.code_portee, d.attributs)}${closeStr}`;
        if (idx === 0) return lbl;
        const fallback: LogicalConnector = p.type_portee === 'Qualificatif' ? 'ET' : 'OU';
        return `${this.effectiveConnector(p.connecteur, fallback)} ${lbl}`;
      })
      .join(' ');
  }

  compositeParentOptions(
    parent:
      | (Pick<Disposition, 'type_portee' | 'code_portee' | 'portees'> & {
          attributs?: DispositionAttribut[];
        })
      | null
      | undefined,
  ): DispositionParentTargetOption[] {
    if (!parent) return [];
    const rawPortees = this.dispositionPortees(parent).filter(
      (p) => (p.type_portee as string) !== 'Texte' && Boolean(p.code_portee),
    );
    const fullPortees: Array<{ type_portee: TypePortee; code_portee: string }> = [
      ...rawPortees.map((p) => ({ type_portee: p.type_portee, code_portee: p.code_portee })),
    ];
    for (const a of parent.attributs || []) {
      if (!a.code) continue;
      if (!fullPortees.some((p) => p.type_portee === 'Qualificatif' && p.code_portee === a.code)) {
        fullPortees.push({ type_portee: 'Qualificatif', code_portee: a.code });
      }
    }

    const principals: DispositionParentTargetOption[] = [];
    const seenP = new Set<string>();
    for (const p of fullPortees) {
      if (p.type_portee === 'Activité' || p.type_portee === 'Thème') {
        const key = `${p.type_portee}::${p.code_portee}`;
        if (!seenP.has(key)) {
          seenP.add(key);
          principals.push({
            key,
            type_portee: p.type_portee,
            code_portee: p.code_portee,
            label: this.porteeLabel(p.type_portee, p.code_portee, parent.attributs),
          });
        }
      }
    }
    if (principals.length > 1) {
      return principals;
    }
    if (principals.length === 0) {
      const qualifs: DispositionParentTargetOption[] = [];
      const seenQ = new Set<string>();
      for (const p of fullPortees) {
        if (p.type_portee === 'Qualificatif') {
          const key = `${p.type_portee}::${p.code_portee}`;
          if (!seenQ.has(key)) {
            seenQ.add(key);
            qualifs.push({
              key,
              type_portee: 'Qualificatif',
              code_portee: p.code_portee,
              label: this.porteeLabel('Qualificatif', p.code_portee, parent.attributs),
            });
          }
        }
      }
      if (qualifs.length > 1) {
        return qualifs;
      }
    }
    return [];
  }

  isCompositeDisposition(
    d:
      | (Pick<Disposition, 'type_portee' | 'code_portee' | 'portees'> & {
          attributs?: DispositionAttribut[];
        })
      | null
      | undefined,
  ): boolean {
    return this.compositeParentOptions(d).length > 1;
  }

  resolvedExceptionParentTargets(
    exc: Pick<Disposition, 'id_disposition_parente' | 'type_portee' | 'code_portee' | 'portees' | 'portees_parentes'> & {
      attributs?: DispositionAttribut[];
    },
    parent:
      | (Pick<Disposition, 'type_portee' | 'code_portee' | 'portees'> & {
          attributs?: DispositionAttribut[];
        })
      | null
      | undefined,
  ): DispositionParentTargetOption[] {
    if (!parent || !exc.id_disposition_parente) return [];
    const options = this.compositeParentOptions(parent);
    if (options.length <= 1) return [];

    if (Array.isArray(exc.portees_parentes) && exc.portees_parentes.length > 0) {
      const explicitKeys = new Set(
        exc.portees_parentes.map((p) => `${p.type_portee}::${p.code_portee}`),
      );
      const matched = options.filter((o) => explicitKeys.has(o.key));
      if (matched.length > 0) {
        return matched;
      }
    }

    const excPortees = this.dispositionPortees(exc);
    const excKeys = new Set(excPortees.map((p) => `${p.type_portee}::${p.code_portee}`));
    const direct = options.filter((o) => excKeys.has(o.key));
    if (direct.length > 0 && direct.length < options.length) {
      return direct;
    }

    const excActCodes = excPortees
      .filter((p) => p.type_portee === 'Activité' && Boolean(p.code_portee))
      .map((p) => p.code_portee);
    if (excActCodes.length > 0) {
      const matrice = this.referentiel()?.matrice_theme_zpf || {};
      const viaMatrix = options.filter((o) => {
        if (o.type_portee !== 'Thème') return false;
        const mCodes = matrice[o.code_portee] || [];
        return excActCodes.some((act) =>
          mCodes.some((mc) => act === mc || act.startsWith(`${mc}.`)),
        );
      });
      if (viaMatrix.length > 0) {
        return viaMatrix;
      }
    }

    return options;
  }

  exceptionParentTargetInfo(
    exc: Pick<Disposition, 'id_disposition_parente' | 'type_portee' | 'code_portee' | 'portees' | 'portees_parentes'> & {
      attributs?: DispositionAttribut[];
    },
    parent:
      | (Pick<Disposition, 'type_portee' | 'code_portee' | 'portees'> & {
          attributs?: DispositionAttribut[];
        })
      | null
      | undefined,
  ): ExceptionParentTargetInfo | null {
    if (!parent || !exc.id_disposition_parente) return null;
    const options = this.compositeParentOptions(parent);
    if (options.length <= 1) return null;
    const targets = this.resolvedExceptionParentTargets(exc, parent);
    const isSubset = targets.length > 0 && targets.length < options.length;
    const fullLabel = targets.map((t) => t.label).join(' · ');
    const badgeLabel = isSubset
      ? `Rattachée à : ${fullLabel}`
      : options.length === 2
        ? 'Rattachée aux 2 portées'
        : `Rattachée aux ${options.length} portées`;
    return {
      isComposite: true,
      isSubset,
      totalCount: options.length,
      targets,
      badgeLabel,
      fullLabel,
    };
  }

  regimeVariant(regime: string): TagVariant {
    return this.regimeVariants()[regime] || 'neutral';
  }

  formatArticle(article: string | null | undefined): string {
    const raw = (article || '').trim();
    if (!raw) return '';
    if (/^art(\.|icle)?\b/i.test(raw)) return raw;
    return `Article ${raw}`;
  }

  formatAlinea(alinea: string | null | undefined): string {
    const raw = (alinea || '').trim();
    if (!raw) return '';
    if (/^al(\.|in[eé]a)?\b/i.test(raw)) return raw;
    return `Alinéa ${raw}`;
  }

  formatArticleAlinea(
    d: Pick<Disposition, 'article' | 'alinea'> | null | undefined,
  ): string {
    const art = this.formatArticle(d?.article);
    const ali = this.formatAlinea(d?.alinea);
    if (art && ali) return `${art}, ${ali}`;
    return art || ali;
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
