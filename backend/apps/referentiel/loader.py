"""
Chargement du référentiel des activités humaines ZPF depuis `data/activites_zpf.csv`.
"""
from __future__ import annotations

import csv
from pathlib import Path

from .nomenclatures import (
    ATTRIBUTS_TRANSVERSAUX,
    MATRICE_THEME_ZPF,
    NOMENCLATURES,
    PRATIQUES_ASSOCIEES,
)

ZPF_CSV_PATH = Path(__file__).resolve().parent / 'data' / 'activites_zpf.csv'


def _charger_activites_zpf(csv_path: Path = ZPF_CSV_PATH) -> list[dict]:
    items: list[dict] = []
    parents: list[str | None] = [None, None, None, None]
    with csv_path.open('r', encoding='utf-8', newline='') as fh:
        reader = csv.DictReader(fh)
        for row in reader:
            niveau = None
            code = ''
            libelle = ''
            for lvl in range(4):
                c = (row.get(f'CODE{lvl}') or '').strip()
                if c:
                    niveau = lvl
                    code = c
                    libelle = (row.get(f'Libellé {lvl}') or '').strip()
                    break
            if niveau is None:
                continue
            parent = parents[niveau - 1] if niveau > 0 else None
            parents[niveau] = code
            for deeper in range(niveau + 1, 4):
                parents[deeper] = None

            milieux = []
            for m in ('Terrestre', 'Aquatique', 'Marin', 'Aérien', 'Souterrain'):
                if (row.get(m) or '').strip().upper() == 'X':
                    milieux.append(m)

            items.append({
                'code': code,
                'libelle': libelle,
                'niveau': niveau,
                'parent': parent,
                'definition': (row.get('Définition') or '').strip(),
                'exemples': (row.get('Exemples') or '').strip(),
                'milieux': milieux,
            })
    return items


ACTIVITES_ZPF: list[dict] = _charger_activites_zpf()
ACTIVITES_BY_CODE: dict[str, dict] = {a['code']: a for a in ACTIVITES_ZPF}


def get_referentiel_payload() -> dict:
    return {
        'nomenclatures': NOMENCLATURES,
        'activites_zpf': ACTIVITES_ZPF,
        'attributs_transversaux': ATTRIBUTS_TRANSVERSAUX,
        'pratiques_associees': PRATIQUES_ASSOCIEES,
        'matrice_theme_zpf': MATRICE_THEME_ZPF,
    }
