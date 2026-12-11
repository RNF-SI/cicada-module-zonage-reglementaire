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

import { Texte, TextePayload } from '../../core/models/zonages.models';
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
  @Output() cancelled = new EventEmitter<void>();
  @Output() saved = new EventEmitter<{ texte: Texte; openZones: boolean }>();

  @ViewChild('nomInput') nomInput?: ElementRef<HTMLInputElement>;
  @ViewChild('fileInput') fileInput?: ElementRef<HTMLInputElement>;

  readonly dragOver = signal<boolean>(false);
  readonly saving = signal<boolean>(false);
  selectedFile: File | null = null;
  submitMode: 'list' | 'zones' = 'list';

  form = {
    nom_reglementation: '',
    titre_texte: '',
    id_site: '',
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
    validateur: '',
    date_validation: '',
  };

  ngOnChanges(): void {
    const t = this.texte;
    this.selectedFile = null;
    if (this.fileInput?.nativeElement) {
      this.fileInput.nativeElement.value = '';
    }
    const editableSites = this.store.editableCicadaSites();
    const defaultSiteId =
      !t && !this.store.hasGlobalWrite() && editableSites.length === 1
        ? String(editableSites[0].id_site)
        : '';

    this.form = {
      nom_reglementation: t ? t.nom_reglementation : '',
      titre_texte: t ? t.titre_texte : '',
      id_site: t && t.id_site ? String(t.id_site) : defaultSiteId,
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
      validateur: t ? t.validateur : '',
      date_validation: t ? t.date_validation : '',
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

  get selectableSites() {
    return this.store.hasGlobalWrite()
      ? this.store.cicadaSites()
      : this.store.editableCicadaSites();
  }

  get useCicadaSiteSelect(): boolean {
    return this.selectableSites.length > 0;
  }

  get siteHint(): string {
    if (!this.store.hasGlobalWrite()) {
      const n = this.selectableSites.length;
      return `Sites CICADA sur lesquels vous disposez d'un rôle d'édition (${n} site${n > 1 ? 's' : ''}).`;
    }
    if (this.useCicadaSiteSelect) {
      return `Liste lue en direct depuis CICADA en lecture seule (${this.selectableSites.length} sites).`;
    }
    if (this.store.cicadaBridgeAvailable()) {
      return "Connecté à CICADA (lecture seule) — aucun site actif n'existe encore dans votre instance.";
    }
    return 'Référence en lecture seule vers CICADA (aucune modification du noyau).';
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

  formatSiteOption(site: { id_site: number; nom_site: string; type_site?: string; id_inpn?: string }): string {
    const extra = [site.type_site, site.id_inpn].filter(Boolean).join(' · ');
    return `#${site.id_site} — ${site.nom_site}${extra ? ` (${extra})` : ''}`;
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.selectedFile = input.files?.[0] ?? null;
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
    const file = event.dataTransfer?.files?.[0];
    if (file) {
      this.selectedFile = file;
    }
  }

  private fileToBase64(file: File): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(new Error('Impossible de lire le fichier.'));
      reader.readAsDataURL(file);
    });
  }

  async onSubmit(): Promise<void> {
    if (!this.form.nom_reglementation.trim() || !this.form.titre_texte.trim()) {
      this.ui.showToast('Veuillez renseigner le nom et le titre complet du texte.', true);
      return;
    }
    if (this.siteRequired && !this.form.id_site) {
      this.ui.showToast("Veuillez sélectionner un site CICADA de votre périmètre d'édition.", true);
      return;
    }

    const payload: TextePayload = {
      nom_reglementation: this.form.nom_reglementation.trim(),
      titre_texte: this.form.titre_texte.trim(),
      type_reglementation: this.form.type_reglementation,
      type_texte: this.form.type_texte,
      autorite: this.form.autorite,
      statut_texte: this.form.statut_texte,
      id_site: this.form.id_site ? String(this.form.id_site) : null,
      ref: this.form.ref.trim(),
      url: this.form.url.trim(),
      permanent_temporaire: this.form.permanent_temporaire === '1',
      date_fin: this.form.date_fin,
      periode: this.form.periode.trim(),
      date_signature: this.form.date_signature,
      date_publication: this.form.date_publication,
      date_entree_vigueur: this.form.date_entree_vigueur,
      id_texte_modifie: this.form.id_texte_modifie || null,
      auteur_saisie: this.form.auteur_saisie.trim(),
      validateur: this.form.validateur.trim(),
      date_validation: this.form.date_validation,
    };

    this.saving.set(true);
    try {
      const savedTexte = this.texte
        ? await this.api.updateTexte(this.texte.id_texte, payload)
        : await this.api.createTexte(payload);

      if (this.selectedFile) {
        const b64 = await this.fileToBase64(this.selectedFile);
        await this.api.uploadTexteDocument(savedTexte.id_texte, this.selectedFile.name, b64);
      }

      const isEdit = Boolean(this.texte);
      const openZones = this.submitMode === 'zones';
      this.submitMode = 'list';

      this.saved.emit({ texte: savedTexte, openZones });
      this.ui.showToast(
        isEdit
          ? 'Texte mis à jour.'
          : 'Texte réglementaire enregistré. Vous êtes désormais référent de ce texte.',
      );
    } catch (err) {
      this.ui.showToast(err instanceof Error ? err.message : 'Erreur lors de la sauvegarde.', true);
    } finally {
      this.saving.set(false);
    }
  }
}
