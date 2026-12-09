import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import {
  ActiviteZpf,
  NomenclatureItem,
  ReferentielSubtab,
} from '../../core/models/zonages.models';
import { ZonagesStoreService } from '../../core/services/zonages-store.service';

@Component({
  selector: 'app-referentiel-tab',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './referentiel-tab.component.html',
})
export class ReferentielTabComponent {
  readonly store = inject(ZonagesStoreService);

  readonly activeSubtab = signal<ReferentielSubtab>('zpf');
  readonly zpfQuery = signal<string>('');
  readonly zpfLevel = signal<string>('');
  readonly zpfMilieu = signal<string>('');

  readonly filteredActivites = computed<ActiviteZpf[]>(() => {
    const ref = this.store.referentiel();
    if (!ref) return [];
    const q = this.zpfQuery().trim().toLowerCase();
    const lvl = this.zpfLevel();
    const mil = this.zpfMilieu();

    return ref.activites_zpf.filter((a) => {
      if (lvl !== '' && a.niveau !== Number(lvl)) return false;
      if (mil && !a.milieux.includes(mil)) return false;
      if (q) {
        const hay = `${a.code} ${a.libelle} ${a.definition} ${a.exemples}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  readonly nomenclatureEntries = computed<Array<{ key: string; items: NomenclatureItem[] }>>(() => {
    const ref = this.store.referentiel();
    if (!ref) return [];
    return Object.entries(ref.nomenclatures).map(([key, items]) => ({ key, items }));
  });

  readonly matriceEntries = computed<Array<{ theme: string; codes: string[] }>>(() => {
    const ref = this.store.referentiel();
    if (!ref) return [];
    return Object.entries(ref.matrice_theme_zpf).map(([theme, codes]) => ({ theme, codes }));
  });

  zpfActivityLabel(code: string): string {
    const act = this.store.zpfByCode()[code];
    return act ? `${code} — ${act.libelle}` : code;
  }
}
