import {
  Component,
  ElementRef,
  EventEmitter,
  Input,
  OnChanges,
  Output,
  ViewChild,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import { CicadaSite, Texte, TextePayload } from '../../core/models/zonages.models';
import { ApiService } from '../../core/services/api.service';
import { UiService } from '../../core/services/ui.service';
import { ZonagesStoreService } from '../../core/services/zonages-store.service';
import { TagBadgeComponent } from '../../shared/components/tag-badge/tag-badge.component';

@Component({
  selector: 'app-texte-form',
  standalone: true,
  imports: [FormsModule, TagBadgeComponent],
  templateUrl: './texte-form.component.html',
})
export class TexteFormComponent implements OnChanges {
  readonly store = inject(ZonagesStoreService);
  readonly ui = inject(UiService);
  private readonly api = inject(ApiService);

  @Input() texte: Texte | null = null;
  @Input() embeddedInDetail = false;
  @Output() cancelled = new EventEmitter<void>();
  @Output() saved = new EventEmitter<{ texte: Texte; openZones: boolean }>();

  @ViewChild('nomInput') nomInput?: ElementRef<HTMLInputElement>;
  @ViewChild('fileInput') fileInput?: ElementRef<HTMLInputElement>;

  readonly dragOver = signal<boolean>(false);
  readonly saving = signal<boolean>(false);
  readonly siteTextesPanelOpen = signal<boolean>(true);
  readonly expandedTexteDetailIds = signal<Record<number, boolean>>({});
  readonly externalPreviousDetailOpen = signal<boolean>(true);
  readonly previousTexteDecision = signal<'' | 'abrogate' | 'keep'>('');
  readonly confirmedAbrogationForId = signal<number | null>(null);
  selectedFile: File | null = null;
  siteSearch = '';
  selectedSiteIds: number[] = [];
  manualSiteIdsText = '';

  form = {
    nom_reglementation: '',
    titre_texte: '',
    couvre_site_entier: false,
    type_reglementation: '',
    id_texte_modifie: '',
    type_texte: '',
    autorite: '',
    statut_texte: 'En vigueur',
    permanent_temporaire: '1',
    periode: '',
    date_signature: '',
    date_publication: '',
    date_entree_vigueur: '',
    date_fin: '',
    ref: '',
    url: '',
    auteur_saisie: '',
  };

  ngOnChanges(): void {
    const t = this.texte;
    this.selectedFile = null;
    this.siteSearch = '';
    if (this.fileInput?.nativeElement) {
      this.fileInput.nativeElement.value = '';
    }
    const editableSites = this.store.editableCicadaSites();
    const initialSiteIds = t
      ? this.store.getTexteSiteIds(t)
      : !this.store.hasGlobalWrite() && editableSites.length === 1
        ? [editableSites[0].id_site]
        : [];
    this.selectedSiteIds = [...initialSiteIds];
    this.manualSiteIdsText = initialSiteIds.join(', ');
    this.siteTextesPanelOpen.set(true);
    this.expandedTexteDetailIds.set({});
    this.externalPreviousDetailOpen.set(true);

    const existingModifiedId = t && t.id_texte_modifie ? t.id_texte_modifie : null;
    const existingPrev =
      existingModifiedId !== null ? (this.store.textesById()[existingModifiedId] ?? null) : null;
    if (existingPrev) {
      if (existingPrev.statut_texte === 'Abrogé') {
        this.previousTexteDecision.set('abrogate');
        this.confirmedAbrogationForId.set(existingPrev.id_texte);
      } else {
        this.previousTexteDecision.set('keep');
        this.confirmedAbrogationForId.set(null);
      }
    } else {
      this.previousTexteDecision.set('');
      this.confirmedAbrogationForId.set(null);
    }

    this.form = {
      nom_reglementation: t ? t.nom_reglementation : '',
      titre_texte: t ? t.titre_texte : '',
      couvre_site_entier: Boolean(t?.couvre_site_entier),
      type_reglementation: t ? t.type_reglementation : '',
      id_texte_modifie: t && t.id_texte_modifie ? String(t.id_texte_modifie) : '',
      type_texte: t ? t.type_texte : '',
      autorite: t ? t.autorite : '',
      statut_texte: t ? t.statut_texte : 'En vigueur',
      permanent_temporaire: t ? (t.permanent_temporaire ? '1' : '0') : '1',
      periode: t ? t.periode : '',
      date_signature: t ? t.date_signature : '',
      date_publication: t ? t.date_publication : '',
      date_entree_vigueur: t ? t.date_entree_vigueur : '',
      date_fin: t ? t.date_fin : '',
      ref: t ? t.ref : '',
      url: t ? t.url : '',
      auteur_saisie: t ? t.auteur_saisie : (this.store.context()?.user_name || ''),
    };

    window.scrollTo({ top: 0, behavior: 'smooth' });
    setTimeout(() => this.nomInput?.nativeElement.focus(), 80);
  }

  get pageTitle(): string {
    return this.texte
      ? `Modifier le texte #${this.texte.id_texte} — ${this.texte.nom_reglementation}`
      : 'Enregistrer un texte réglementaire';
  }

  get siteRequired(): boolean {
    return !this.store.hasGlobalWrite();
  }

  get selectableSites(): CicadaSite[] {
    const base = this.store.hasGlobalWrite()
      ? this.store.cicadaSites()
      : this.store.editableCicadaSites();
    const byId = new Map<number, CicadaSite>();
    for (const s of base) {
      byId.set(s.id_site, s);
    }
    // Conserve visibles les sites déjà rattachés au texte en édition
    if (this.texte) {
      for (const s of this.store.getTexteSites(this.texte)) {
        if (!byId.has(s.id_site)) {
          byId.set(s.id_site, s);
        }
      }
    }
    return [...byId.values()].sort((a, b) => a.nom_site.localeCompare(b.nom_site, 'fr'));
  }

  get filteredSelectableSites(): CicadaSite[] {
    const q = this.normalizeText(this.siteSearch.trim());
    const list = this.selectableSites;
    if (!q) return list;
    return list.filter((s) =>
      this.normalizeText(`${s.id_site} ${s.nom_site} ${s.type_site || ''} ${s.id_inpn || ''}`).includes(q),
    );
  }

  get selectedSitesObjects(): CicadaSite[] {
    const byId = new Map<number, CicadaSite>();
    for (const s of this.selectableSites) {
      byId.set(s.id_site, s);
    }
    return this.selectedSiteIds.map(
      (sid) => byId.get(sid) || this.store.cicadaSitesById()[sid] || { id_site: sid, nom_site: `Site #${sid}` },
    );
  }

  get useCicadaSiteSelect(): boolean {
    return this.selectableSites.length > 0;
  }

  get effectiveSelectedSiteIds(): number[] {
    if (this.useCicadaSiteSelect) {
      return this.selectedSiteIds;
    }
    return this.parseManualSiteIds(this.manualSiteIdsText);
  }

  get siteHint(): string {
    if (!this.store.hasGlobalWrite()) {
      const n = this.selectableSites.length;
      return `Sélectionnez un ou plusieurs sites CICADA de votre périmètre d'édition (${n} disponible${n > 1 ? 's' : ''}).`;
    }
    if (this.useCicadaSiteSelect) {
      return `Sélection multiple autorisée — liste lue en direct depuis CICADA (${this.selectableSites.length} sites).`;
    }
    if (this.store.cicadaBridgeAvailable()) {
      return "Connecté à CICADA (lecture seule) — aucun site actif n'existe encore dans votre instance.";
    }
    return 'Identifiants numériques séparés par des virgules (ex. 101, 202).';
  }

  get pickedDocLabel(): string {
    if (!this.selectedFile) return 'Aucun nouveau fichier sélectionné';
    const kb = Math.max(1, Math.round(this.selectedFile.size / 1024));
    return `Fichier prêt : ${this.selectedFile.name} (${kb} Ko)`;
  }

  get documentDownloadUrl(): string {
    return this.texte?.document
      ? `./api/documents/${encodeURIComponent(this.texte.document)}`
      : '';
  }

  documentUrlFor(filename: string): string {
    return filename ? `./api/documents/${encodeURIComponent(filename)}` : '';
  }

  get candidatePreviousTextes(): Texte[] {
    const currentId = this.texte?.id_texte ?? null;
    return this.store.textes().filter((t) => currentId === null || t.id_texte !== currentId);
  }

  get siteRelatedTextes(): Texte[] {
    const sids = this.effectiveSelectedSiteIds;
    if (sids.length === 0) return [];
    const sidSet = new Set<number>(sids);
    const linkedIdStr = this.form.id_texte_modifie;

    return this.candidatePreviousTextes
      .filter((t) => this.store.getTexteSiteIds(t).some((sid) => sidSet.has(sid)))
      .sort((a, b) => {
        const aLinked = String(a.id_texte) === linkedIdStr ? 1 : 0;
        const bLinked = String(b.id_texte) === linkedIdStr ? 1 : 0;
        if (bLinked !== aLinked) return bLinked - aLinked;

        const aActive = a.statut_texte !== 'Abrogé' && a.statut_texte !== 'Annulé' ? 1 : 0;
        const bActive = b.statut_texte !== 'Abrogé' && b.statut_texte !== 'Annulé' ? 1 : 0;
        if (bActive !== aActive) return bActive - aActive;

        const dateA = a.date_entree_vigueur || a.date_publication || a.date_signature || '';
        const dateB = b.date_entree_vigueur || b.date_publication || b.date_signature || '';
        if (dateB !== dateA) return dateB.localeCompare(dateA);
        return b.id_texte - a.id_texte;
      });
  }

  get otherCandidateTextes(): Texte[] {
    const siteRelatedIds = new Set<number>(this.siteRelatedTextes.map((t) => t.id_texte));
    if (siteRelatedIds.size === 0) return this.candidatePreviousTextes;
    return this.candidatePreviousTextes.filter((t) => !siteRelatedIds.has(t.id_texte));
  }

  get selectedModifiedTexte(): Texte | null {
    const raw = (this.form.id_texte_modifie || '').trim();
    if (!raw) return null;
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) return null;
    return this.store.textesById()[id] ?? null;
  }

  get isSelectedModifiedInSiteList(): boolean {
    const mod = this.selectedModifiedTexte;
    if (!mod) return false;
    return this.siteRelatedTextes.some((t) => t.id_texte === mod.id_texte);
  }

  get isPreviousAlreadyAbrogated(): boolean {
    return this.selectedModifiedTexte?.statut_texte === 'Abrogé';
  }

  get canAbrogatePreviousTexte(): boolean {
    const prev = this.selectedModifiedTexte;
    return Boolean(prev && prev.statut_texte !== 'Abrogé' && prev.can_edit !== false);
  }

  sharedSitesForTexte(t: Texte): string[] {
    const selectedSet = new Set<number>(this.effectiveSelectedSiteIds);
    const sites = this.store.getTexteSites(t).filter((s) => selectedSet.has(s.id_site));
    return sites.map((s) => s.nom_site);
  }

  isLinkedAsPrevious(t: Texte): boolean {
    return this.form.id_texte_modifie === String(t.id_texte);
  }

  isTexteDetailExpanded(t: Texte): boolean {
    const map = this.expandedTexteDetailIds();
    if (Object.prototype.hasOwnProperty.call(map, t.id_texte)) {
      return Boolean(map[t.id_texte]);
    }
    return this.siteRelatedTextes.length === 1 || this.isLinkedAsPrevious(t);
  }

  toggleSiteTextesPanel(): void {
    this.siteTextesPanelOpen.update((v) => !v);
  }

  toggleTexteDetail(idTexte: number, currentExpanded: boolean): void {
    this.expandedTexteDetailIds.update((m) => ({
      ...m,
      [idTexte]: !currentExpanded,
    }));
  }

  toggleExternalPreviousDetail(): void {
    this.externalPreviousDetailOpen.update((v) => !v);
  }

  linkPreviousTexte(idTexte: number): void {
    this.expandedTexteDetailIds.update((m) => ({ ...m, [idTexte]: true }));
    void this.onModifiedTexteChange(String(idTexte));
  }

  unlinkPreviousTexte(): void {
    void this.onModifiedTexteChange('');
  }

  setPreviousTexteDecision(decision: 'abrogate' | 'keep'): void {
    this.previousTexteDecision.set(decision);
    if (decision === 'keep') {
      this.confirmedAbrogationForId.set(null);
    }
  }

  async onModifiedTexteChange(rawValue: string): Promise<void> {
    const val = (rawValue || '').trim();
    this.form.id_texte_modifie = val;
    this.confirmedAbrogationForId.set(null);

    if (!val) {
      this.previousTexteDecision.set('');
      return;
    }

    const prev = this.selectedModifiedTexte;
    if (!prev) {
      this.previousTexteDecision.set('');
      return;
    }

    if (prev.statut_texte === 'Abrogé') {
      this.previousTexteDecision.set('abrogate');
      this.confirmedAbrogationForId.set(prev.id_texte);
      return;
    }

    if (prev.can_edit === false) {
      this.previousTexteDecision.set('keep');
      return;
    }

    this.previousTexteDecision.set('');
    await this.promptPreviousTexteAbrogation(prev);
  }

  private async promptPreviousTexteAbrogation(
    prev: Texte,
  ): Promise<'confirm' | 'alternate' | 'dismiss'> {
    const detailParts: string[] = [];
    if (prev.type_texte) detailParts.push(prev.type_texte);
    if (prev.titre_texte) detailParts.push(prev.titre_texte);
    if (prev.ref) detailParts.push(`Réf. ${prev.ref}`);

    const choice = await this.ui.confirmChoice({
      title: 'Abrogation du texte précédent ?',
      message:
        `Vous rattachez ce texte au texte antérieur #${prev.id_texte} « ${prev.nom_reglementation} » ` +
        `(statut actuel : « ${prev.statut_texte} »). Confirmez-vous si ce texte précédent est abrogé ou non :`,
      detail: detailParts.length > 0 ? detailParts.join(' — ') : undefined,
      confirmLabel: 'Le texte précédent est abrogé',
      alternateLabel: "Le texte précédent n'est pas abrogé",
      danger: false,
    });

    if (this.form.id_texte_modifie !== String(prev.id_texte)) {
      return 'dismiss';
    }

    if (choice === 'confirm') {
      this.previousTexteDecision.set('abrogate');
      this.confirmedAbrogationForId.set(prev.id_texte);
    } else if (choice === 'alternate') {
      this.previousTexteDecision.set('keep');
      this.confirmedAbrogationForId.set(null);
    }
    return choice;
  }

  isSiteSelected(idSite: number): boolean {
    return this.selectedSiteIds.includes(idSite);
  }

  toggleSiteSelection(idSite: number, checked: boolean): void {
    if (checked) {
      if (!this.selectedSiteIds.includes(idSite)) {
        this.selectedSiteIds = [...this.selectedSiteIds, idSite];
      }
    } else {
      this.selectedSiteIds = this.selectedSiteIds.filter((id) => id !== idSite);
      if (this.selectedSiteIds.length === 0) {
        this.form.couvre_site_entier = false;
      }
    }
  }

  removeSiteSelection(idSite: number): void {
    this.toggleSiteSelection(idSite, false);
  }

  clearSiteSelections(): void {
    this.selectedSiteIds = [];
    this.form.couvre_site_entier = false;
  }

  private parseManualSiteIds(raw: string): number[] {
    const out: number[] = [];
    for (const part of (raw || '').split(/[\s,;]+/)) {
      const num = Number(part.trim());
      if (Number.isInteger(num) && num > 0 && !out.includes(num)) {
        out.push(num);
      }
    }
    return out;
  }

  private normalizeText(text: string): string {
    return text
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
  }

  private applySelectedFile(file: File | null): void {
    if (!file) {
      this.selectedFile = null;
      return;
    }
    const maxMb = this.store.maxUploadMb();
    if (file.size > maxMb * 1024 * 1024) {
      this.selectedFile = null;
      this.ui.showToast(`Fichier trop volumineux (max ${maxMb} Mo).`, true);
      return;
    }
    this.selectedFile = file;
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.applySelectedFile(input.files?.[0] ?? null);
    if (!this.selectedFile) {
      input.value = '';
    }
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    this.dragOver.set(true);
  }

  onDragLeave(event: DragEvent): void {
    event.preventDefault();
    this.dragOver.set(false);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragOver.set(false);
    const file = event.dataTransfer?.files?.[0] ?? null;
    if (file) {
      this.applySelectedFile(file);
    }
  }

  async onSubmit(): Promise<void> {
    if (!this.form.nom_reglementation.trim() || !this.form.titre_texte.trim()) {
      this.ui.showToast('Veuillez renseigner le nom et le titre complet du texte.', true);
      return;
    }

    const siteIds = this.effectiveSelectedSiteIds;
    if (this.siteRequired && siteIds.length === 0) {
      this.ui.showToast(
        "Veuillez sélectionner au moins un site CICADA de votre périmètre d'édition.",
        true,
      );
      return;
    }

    const prev = this.selectedModifiedTexte;
    if (prev && this.canAbrogatePreviousTexte) {
      const needsChoice = this.previousTexteDecision() === '';
      const needsAbrogationConfirm =
        this.previousTexteDecision() === 'abrogate' &&
        this.confirmedAbrogationForId() !== prev.id_texte;

      if (needsChoice || needsAbrogationConfirm) {
        const outcome = await this.promptPreviousTexteAbrogation(prev);
        if (outcome === 'dismiss') {
          return;
        }
      }
    }

    const abrogerPrecedent = Boolean(
      prev && this.canAbrogatePreviousTexte && this.previousTexteDecision() === 'abrogate',
    );
    const couvreSiteEntier = Boolean(this.form.couvre_site_entier && siteIds.length > 0);
    const payload: TextePayload = {
      nom_reglementation: this.form.nom_reglementation.trim(),
      titre_texte: this.form.titre_texte.trim(),
      type_reglementation: this.form.type_reglementation,
      type_texte: this.form.type_texte,
      autorite: this.form.autorite,
      statut_texte: this.form.statut_texte,
      id_site: siteIds.length > 0 ? siteIds[0] : null,
      site_ids: siteIds,
      couvre_site_entier: couvreSiteEntier,
      site_geoms: couvreSiteEntier
        ? (this.store.buildSiteGeomsFallback(siteIds) as TextePayload['site_geoms'])
        : undefined,
      ref: this.form.ref.trim(),
      url: this.form.url.trim(),
      permanent_temporaire: this.form.permanent_temporaire === '1',
      date_fin: this.form.date_fin,
      periode: this.form.periode.trim(),
      date_signature: this.form.date_signature,
      date_publication: this.form.date_publication,
      date_entree_vigueur: this.form.date_entree_vigueur,
      id_texte_modifie: this.form.id_texte_modifie || null,
      abroger_texte_precedent: abrogerPrecedent,
      auteur_saisie: this.form.auteur_saisie.trim(),
    };

    this.saving.set(true);
    try {
      const isEdit = Boolean(this.texte);
      const savedTexte = this.texte
        ? await this.api.updateTexte(this.texte.id_texte, payload)
        : await this.api.createTexte(payload);

      if (this.selectedFile) {
        await this.api.uploadTexteDocument(savedTexte.id_texte, this.selectedFile);
      }

      const abrogationNote =
        abrogerPrecedent && prev
          ? ` Le texte antérieur #${prev.id_texte} (« ${prev.nom_reglementation} ») est désormais marqué « Abrogé ».`
          : '';

      this.ui.showToast(
        (isEdit
          ? 'Modifications du texte enregistrées.'
          : 'Texte réglementaire enregistré. Vous êtes désormais référent de ce texte.') +
          abrogationNote,
      );

      const fullSiteNote = couvreSiteEntier
        ? ` Le périmètre complet du / des site(s) sélectionné(s) a été associé en tant que zone.`
        : '';

      const goToZones = await this.ui.confirm({
        title: "Passer à l'étape suivante — Zones",
        message: isEdit
          ? `Les modifications du texte « ${savedTexte.nom_reglementation} » ont été enregistrées.${abrogationNote}${fullSiteNote} Souhaitez-vous passer à l'étape suivante pour vérifier ou définir les zones géographiques ?`
          : `Le texte « ${savedTexte.nom_reglementation} » a bien été enregistré.${abrogationNote}${fullSiteNote} Souhaitez-vous passer à l'étape suivante pour définir les zones géographiques ?`,
        confirmLabel: 'Passer aux zones',
        cancelLabel: "Voir la vue d'ensemble",
        danger: false,
      });

      this.saved.emit({ texte: savedTexte, openZones: goToZones });
    } catch (err) {
      this.ui.showToast(err instanceof Error ? err.message : 'Erreur lors de la sauvegarde.', true);
    } finally {
      this.saving.set(false);
    }
  }
}
