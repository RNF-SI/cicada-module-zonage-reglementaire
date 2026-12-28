"""
Chargement du référentiel des activités humaines ZPF depuis `data/activites_zpf.csv`
et export CSV des référentiels pour la page CICADA « Référentiels de données ».
"""
from __future__ import annotations

import csv
import io
from pathlib import Path

from .nomenclatures import (
    ATTRIBUTS_TRANSVERSAUX,
    MATRICE_THEME_ZPF,
    NOMENCLATURES,
    PRATIQUES_ASSOCIEES,
)

ZPF_CSV_PATH = Path(__file__).resolve().parent / 'data' / 'activites_zpf.csv'
ZPF_VERSION_LIBELLE = "Standard ZPF (LIFE Biodiv'France)"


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
QUALIFICATIFS_BY_CODE: dict[str, dict[str, str | int]] = {
    **{
        str(a['code']): {
            'attribut': str(a['attribut']),
            'code': str(a['code']),
            'valeur': str(a['valeur']),
            'description': str(a.get('description', '')),
            'niveau': int(a.get('niveau', 1)),
            'parent_code': str(a.get('parent_code', '')),
            'parent_valeur': str(a.get('parent_valeur', '')),
            'type': 'transversal',
        }
        for a in ATTRIBUTS_TRANSVERSAUX
    },
    **{
        p['code']: {
            'attribut': p['attribut'],
            'code': p['code'],
            'valeur': p['valeur'],
            'branche': p.get('branche', ''),
            'branche_label': p.get('branche_label', ''),
            'type': 'pratique',
        }
        for p in PRATIQUES_ASSOCIEES
    },
}


def get_referentiel_payload() -> dict:
    return {
        'nomenclatures': NOMENCLATURES,
        'activites_zpf': ACTIVITES_ZPF,
        'attributs_transversaux': ATTRIBUTS_TRANSVERSAUX,
        'pratiques_associees': PRATIQUES_ASSOCIEES,
        'matrice_theme_zpf': MATRICE_THEME_ZPF,
    }


def list_cicada_referentiels() -> list[dict]:
    """Catalogue des 4 jeux de données ZPF exposés à la page /referentiels de CICADA."""
    nb_nomenclatures = sum(len(items) for items in NOMENCLATURES.values())
    return [
        {
            'code': 'ZPF_ACTIVITES',
            'libelle': 'Activités humaines (ZPF)',
            'version': {'code': 'ZPF_ACTIVITES_V1', 'libelle': ZPF_VERSION_LIBELLE},
            'nombre': len(ACTIVITES_ZPF),
            'source_url': None,
        },
        {
            'code': 'ZPF_ATTRIBUTS_PRATIQUES',
            'libelle': 'Attributs transversaux & Pratiques associées (ZPF)',
            'version': {'code': 'ZPF_ATTRIBUTS_PRATIQUES_V1', 'libelle': ZPF_VERSION_LIBELLE},
            'nombre': len(ATTRIBUTS_TRANSVERSAUX) + len(PRATIQUES_ASSOCIEES),
            'source_url': None,
        },
        {
            'code': 'ZPF_NOMENCLATURES',
            'libelle': 'Nomenclatures & Thèmes réglementaires (ZPF)',
            'version': {'code': 'ZPF_NOMENCLATURES_V1', 'libelle': ZPF_VERSION_LIBELLE},
            'nombre': nb_nomenclatures,
            'source_url': None,
        },
        {
            'code': 'ZPF_MATRICE_THEME',
            'libelle': 'Matrice Thème ↔ Activités ZPF',
            'version': {'code': 'ZPF_MATRICE_THEME_V1', 'libelle': ZPF_VERSION_LIBELLE},
            'nombre': len(MATRICE_THEME_ZPF),
            'source_url': None,
        },
    ]


def _render_csv(headers: list[str], rows: list[list[str | int]]) -> bytes:
    buf = io.StringIO()
    writer = csv.writer(buf, delimiter=';')
    writer.writerow(headers)
    for row in rows:
        writer.writerow(['' if v is None else v for v in row])
    return ('\ufeff' + buf.getvalue()).encode('utf-8')


def export_cicada_referentiel_csv(ref_code: str) -> tuple[bytes, str] | None:
    """Génère le CSV (séparateur « ; », UTF-8 BOM) d'un référentiel ZPF."""
    code = (ref_code or '').strip().upper()

    if code == 'ZPF_ACTIVITES':
        rows = [
            [
                a['code'],
                a['niveau'],
                a['parent'] or '',
                a['libelle'],
                a['definition'],
                a['exemples'],
                ' | '.join(a['milieux']),
            ]
            for a in ACTIVITES_ZPF
        ]
        return (
            _render_csv(
                ['code', 'niveau', 'code_parent', 'libelle', 'definition', 'exemples', 'milieux'],
                rows,
            ),
            'zpf_activites_v1.csv',
        )

    if code == 'ZPF_ATTRIBUTS_PRATIQUES':
        rows: list[list[str | int]] = [
            [
                'Attribut transversal',
                '',
                '',
                str(a['attribut']),
                int(a.get('niveau', 1)),
                str(a.get('parent_code', '')),
                str(a.get('parent_valeur', '')),
                str(a['code']),
                str(a['valeur']),
                str(a.get('description', '')),
            ]
            for a in ATTRIBUTS_TRANSVERSAUX
        ]
        rows.extend(
            [
                [
                    'Pratique associée',
                    p['branche'],
                    p['branche_label'],
                    p['attribut'],
                    1,
                    '',
                    '',
                    p['code'],
                    p['valeur'],
                    '',
                ]
                for p in PRATIQUES_ASSOCIEES
            ]
        )
        return (
            _render_csv(
                [
                    'type',
                    'branche_code',
                    'branche_libelle',
                    'attribut',
                    'niveau',
                    'code_parent',
                    'valeur_parente',
                    'code',
                    'valeur',
                    'description',
                ],
                rows,
            ),
            'zpf_attributs_pratiques_v1.csv',
        )

    if code == 'ZPF_NOMENCLATURES':
        rows = [
            [nom_key, it['code'], it['label'], it.get('detail', '')]
            for nom_key, items in NOMENCLATURES.items()
            for it in items
        ]
        return (
            _render_csv(['nomenclature', 'code', 'libelle', 'detail'], rows),
            'zpf_nomenclatures_v1.csv',
        )

    if code == 'ZPF_MATRICE_THEME':
        rows = [
            [
                theme,
                ' | '.join(codes),
                ' | '.join(
                    f"{c} — {ACTIVITES_BY_CODE[c]['libelle']}" if c in ACTIVITES_BY_CODE else c
                    for c in codes
                ),
            ]
            for theme, codes in MATRICE_THEME_ZPF.items()
        ]
        return (
            _render_csv(['theme', 'codes_zpf', 'activites_zpf'], rows),
            'zpf_matrice_theme_v1.csv',
        )

    return None
