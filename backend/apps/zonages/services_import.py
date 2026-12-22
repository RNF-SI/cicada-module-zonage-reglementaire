"""
Import / export Excel (.xlsx, .xls) et CSV des zones et dispositions
d'un texte réglementaire (standard ZPF / CICADA).

Miroir de `backend/apps/plans/services_import.py` dans le noyau CICADA :
- Construction du classeur modèle vierge (.xlsx et .csv), d'un exemple complet
  fictif (.xlsx) et de l'export des données brutes réimportables (.xlsx).
- Parsing multi-formats : `.xlsx`, `.xls` et `.csv`.
- Validation à blanc (dry-run) avec rapport structuré par onglet/ligne/colonne
  et normalisation pour la grille de correction interactive.
- Exécution transactionnelle en modes `create`, `add` ou `replace`.
"""
from __future__ import annotations

import csv
import io
import json
import re
import unicodedata
import uuid
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    import psycopg

from apps.core.db import now_iso
from apps.core.http_utils import clean_str
from apps.referentiel import (
    ACTIVITES_BY_CODE,
    ACTIVITES_ZPF,
    QUALIFICATIFS_BY_CODE,
)
from apps.referentiel.nomenclatures import NOMENCLATURES

from . import geo_utils, repository, services_export, xlsx_io

FORMAT_VERSION = '1.0'
VALID_IMPORT_MODES = frozenset({'create', 'add', 'replace'})
MAX_EXCEL_GEOM_LEN = 32000

# ---------------------------------------------------------------------------
# Définition déclarative du schéma d'import (utilisé aussi par la grille UI)
# ---------------------------------------------------------------------------

ZONE_COLUMNS: list[dict[str, Any]] = [
    {
        'key': 'code',
        'header': 'Code',
        'required': True,
        'width': 12,
        'help': "Code logique unique de la zone (ex. Z1, Z2…), utilisé dans l'onglet Dispositions.",
    },
    {
        'key': 'nom_zone',
        'header': 'Nom de la zone',
        'required': True,
        'width': 32,
        'help': 'Nom de la zone géographique (obligatoire).',
    },
    {
        'key': 'description',
        'header': 'Description',
        'required': False,
        'width': 40,
        'help': 'Description libre de la délimitation ou des enjeux de la zone.',
    },
    {
        'key': 'geom',
        'header': 'Géométrie (GeoJSON)',
        'required': False,
        'width': 36,
        'help': 'Géométrie optionnelle au format GeoJSON WGS84 (EPSG:4326). Laisser vide pour dessiner sur la carte.',
    },
]

DISPOSITION_COLUMNS: list[dict[str, Any]] = [
    {
        'key': 'code',
        'header': 'Code',
        'required': True,
        'width': 12,
        'help': "Code logique unique de la disposition (ex. D1, D2…), utilisé par la colonne Parent pour les exceptions.",
    },
    {
        'key': 'parent',
        'header': 'Code parent (exception)',
        'required': False,
        'width': 20,
        'help': 'Laisser vide pour une règle principale. Code(s) de règle(s) parente(s) séparés par des virgules (ex. D1 ou D1, D2).',
    },
    {
        'key': 'article',
        'header': 'Article',
        'required': False,
        'width': 14,
        'help': "Référence d'article (ex. 5, Art. 12).",
    },
    {
        'key': 'alinea',
        'header': 'Alinéa',
        'required': False,
        'width': 12,
        'help': "Référence d'alinéa (ex. 2, II).",
    },
    {
        'key': 'type_portee',
        'header': 'Type de portée',
        'required': False,
        'width': 18,
        'help': 'Activité, Thème ou Qualificatif (optionnel si le code suffit à identifier la portée).',
        'options': [item['code'] for item in NOMENCLATURES['TYPE_PORTEE']],
    },
    {
        'key': 'code_portee',
        'header': 'Code(s) portée',
        'required': True,
        'width': 30,
        'help': 'Code activité ZPF (ex. L.1.11.1), libellé de Thème (ex. Feu), code Qualificatif (ex. ATCHIEN.1) ou expression (ex. L.1.11.1 OU L.1.11.2).',
    },
    {
        'key': 'regime',
        'header': 'Régime',
        'required': True,
        'width': 30,
        'help': 'Régime réglementaire issu de la nomenclature ZPF (obligatoire).',
        'options': [item['code'] for item in NOMENCLATURES['REGIME']],
    },
    {
        'key': 'attributs',
        'header': 'Attributs / Qualificatifs',
        'required': False,
        'width': 28,
        'help': 'Codes qualificatifs séparés par ET / OU ou virgules (ex. ATMOD.1 ET ATCAD.2).',
    },
    {
        'key': 'zones',
        'header': 'Zones',
        'required': False,
        'width': 24,
        'help': 'Codes ou noms des zones séparés par des virgules ou « | » (ex. Z1, Z2).',
    },
    {
        'key': 'condition_temporelle',
        'header': 'Condition temporelle',
        'required': False,
        'width': 24,
        'help': "Période d'application (ex. Du 1er avril au 31 août).",
    },
    {
        'key': 'condition_quantitative',
        'header': 'Condition quantitative',
        'required': False,
        'width': 24,
        'help': 'Seuil ou limitation chiffrée (ex. Groupe limité à 15 personnes).',
    },
    {
        'key': 'condition_autre',
        'header': 'Autre condition',
        'required': False,
        'width': 28,
        'help': 'Autres modalités, renvois ou précisions réglementaires.',
    },
    {
        'key': 'verbatim',
        'header': 'Verbatim',
        'required': True,
        'width': 48,
        'help': 'Phrase ou extrait source du texte réglementaire (obligatoire).',
    },
]

IMPORT_SHEETS_SPEC: list[dict[str, Any]] = [
    {
        'key': 'zones',
        'name': 'Zones',
        'description': 'Zones géographiques rattachées au texte réglementaire.',
        'columns': ZONE_COLUMNS,
    },
    {
        'key': 'dispositions',
        'name': 'Dispositions',
        'description': 'Dispositions réglementaires et exceptions rattachées au texte et aux zones.',
        'columns': DISPOSITION_COLUMNS,
    },
]

# ---------------------------------------------------------------------------
# Normalisation et tables de correspondance référentiel
# ---------------------------------------------------------------------------


def _norm_key(text: Any) -> str:
    raw = str(text or '').strip().lower()
    raw = unicodedata.normalize('NFKD', raw)
    raw = ''.join(ch for ch in raw if not unicodedata.combining(ch))
    raw = re.sub(r'[^a-z0-9]+', '_', raw).strip('_')
    return raw


def _norm_text(text: Any) -> str:
    raw = str(text or '').strip().lower()
    raw = unicodedata.normalize('NFKD', raw)
    raw = ''.join(ch for ch in raw if not unicodedata.combining(ch))
    return re.sub(r'\s+', ' ', raw).strip()


_REGIME_BY_NORM: dict[str, str] = {
    _norm_text(item['code']): item['code'] for item in NOMENCLATURES['REGIME']
}
_TYPE_PORTEE_BY_NORM: dict[str, str] = {
    _norm_text(item['code']): item['code'] for item in NOMENCLATURES['TYPE_PORTEE']
}
_TYPE_PORTEE_BY_NORM['activite'] = 'Activité'
_TYPE_PORTEE_BY_NORM['theme'] = 'Thème'
_TYPE_PORTEE_BY_NORM['qualificatif'] = 'Qualificatif'
_TYPE_PORTEE_BY_NORM['attribut'] = 'Qualificatif'

_THEME_BY_NORM: dict[str, str] = {
    _norm_text(item['code']): item['code'] for item in NOMENCLATURES['THEME']
}
_ACTIVITE_CODE_UPPER: dict[str, str] = {
    code.upper(): code for code in ACTIVITES_BY_CODE
}
_ACTIVITE_BY_LABEL_NORM: dict[str, str] = {}
for _act in ACTIVITES_ZPF:
    _lbl_n = _norm_text(_act['libelle'])
    if _lbl_n and _lbl_n not in _ACTIVITE_BY_LABEL_NORM:
        _ACTIVITE_BY_LABEL_NORM[_lbl_n] = _act['code']

_QUALIF_CODE_UPPER: dict[str, str] = {
    code.upper(): code for code in QUALIFICATIFS_BY_CODE
}

# Alias de colonnes acceptés (modèle Excel, clés internes, exports CSV existants)
_ZONE_HEADER_ALIASES: dict[str, str] = {
    'code': 'code',
    'code_zone': 'code',
    'id_zone': 'code',
    'nom_zone': 'nom_zone',
    'nom_de_la_zone': 'nom_zone',
    'nom': 'nom_zone',
    'zone': 'nom_zone',
    'libelle': 'nom_zone',
    'description': 'description',
    'desc': 'description',
    'geom': 'geom',
    'geometrie': 'geom',
    'geometrie_geojson': 'geom',
    'geometrie_geojson_wgs84': 'geom',
    'geojson': 'geom',
    'geom_geojson': 'geom',
}

_DISP_HEADER_ALIASES: dict[str, str] = {
    'code': 'code',
    'code_disposition': 'code',
    'id_disposition': 'code',
    'parent': 'parent',
    'code_parent': 'parent',
    'code_parent_exception': 'parent',
    'id_disposition_parente': 'parent',
    'disposition_parente': 'parent',
    'parente': 'parent',
    'article': 'article',
    'art': 'article',
    'alinea': 'alinea',
    'al': 'alinea',
    'type_portee': 'type_portee',
    'type_de_portee': 'type_portee',
    'code_portee': 'code_portee',
    'code_s_portee': 'code_portee',
    'codes_portee': 'code_portee',
    'portee': 'code_portee',
    'portees': 'code_portee',
    'activite': 'code_portee',
    'code_activite': 'code_portee',
    'code_zpf': 'code_portee',
    'regime': 'regime',
    'regime_reglementaire': 'regime',
    'attributs': 'attributs',
    'attributs_qualificatifs': 'attributs',
    'qualificatifs': 'attributs',
    'zones': 'zones',
    'zone': 'zones',
    'codes_zones': 'zones',
    'condition_temporelle': 'condition_temporelle',
    'periode': 'condition_temporelle',
    'condition_quantitative': 'condition_quantitative',
    'seuil': 'condition_quantitative',
    'condition_autre': 'condition_autre',
    'autre_condition': 'condition_autre',
    'conditions': 'condition_autre',
    'verbatim': 'verbatim',
    'extrait': 'verbatim',
    'texte_source': 'verbatim',
}


class ImportValidationError(Exception):
    """Levée lorsque l'import échoue à la validation."""

    def __init__(self, report: dict[str, Any]) -> None:
        super().__init__(f"{report.get('n_errors', 0)} erreur(s) de validation.")
        self.report = report


def get_import_schema() -> dict[str, Any]:
    return {
        'format_version': FORMAT_VERSION,
        'sheets': IMPORT_SHEETS_SPEC,
    }


# ---------------------------------------------------------------------------
# Construction des classeurs Excel (modèle, exemple, export données brutes)
# ---------------------------------------------------------------------------


def _listes_ranges() -> dict[str, str]:
    types_portee = [item['code'] for item in NOMENCLATURES['TYPE_PORTEE']]
    regimes = [item['code'] for item in NOMENCLATURES['REGIME']]
    themes = [item['code'] for item in NOMENCLATURES['THEME']]
    return {
        'TYPE_PORTEE': f"'Listes'!$A$2:$A${len(types_portee) + 1}",
        'REGIME': f"'Listes'!$B$2:$B${len(regimes) + 1}",
        'THEME': f"'Listes'!$C$2:$C${len(themes) + 1}",
    }


def _populate_listes_sheet(wb: xlsx_io.SimpleXlsxBuilder) -> dict[str, str]:
    """Ajoute l'onglet masqué `Listes` et renvoie les plages Excel pour les dropdowns."""
    sh = wb.add_sheet('Listes', hidden=True, freeze_header=False, col_widths=[24, 42, 46])
    types_portee = [item['code'] for item in NOMENCLATURES['TYPE_PORTEE']]
    regimes = [item['code'] for item in NOMENCLATURES['REGIME']]
    themes = [item['code'] for item in NOMENCLATURES['THEME']]

    wb.append_row(sh, ['TYPE_PORTEE', 'REGIME', 'THEME'], style=xlsx_io.STYLE_HEADER_OPTIONAL)
    max_len = max(len(types_portee), len(regimes), len(themes))
    for i in range(max_len):
        wb.append_row(
            sh,
            [
                types_portee[i] if i < len(types_portee) else '',
                regimes[i] if i < len(regimes) else '',
                themes[i] if i < len(themes) else '',
            ],
            style=xlsx_io.STYLE_DATA,
        )
    return _listes_ranges()


def _add_lisez_moi_sheet(
    wb: xlsx_io.SimpleXlsxBuilder,
    *,
    title: str,
    subtitle: str,
    lines: list[tuple[str, str]],
) -> None:
    sh = wb.add_sheet('Lisez-moi', hidden=False, freeze_header=False, col_widths=[28, 92])
    wb.append_row(sh, [title, ''], style=xlsx_io.STYLE_TITLE, height=30)
    wb.append_row(sh, [subtitle, ''], style=xlsx_io.STYLE_HINT, height=22)
    wb.append_row(sh, ['', ''], style=xlsx_io.STYLE_DEFAULT)
    for label, text in lines:
        if label.startswith('##'):
            wb.append_row(sh, [label.lstrip('#').strip(), ''], style=xlsx_io.STYLE_HEADING, height=24)
        else:
            wb.append_row(
                sh,
                [label, text],
                styles=[xlsx_io.STYLE_BOLD, xlsx_io.STYLE_DEFAULT],
                height=24 if len(text) < 110 else 40,
            )


def _add_zones_sheet(
    wb: xlsx_io.SimpleXlsxBuilder,
    rows: list[list[Any]],
    *,
    include_example: bool = False,
    extra_headers: list[tuple[str, float]] | None = None,
) -> Any:
    extra = extra_headers or []
    headers = [c['header'] for c in ZONE_COLUMNS] + [h for h, _ in extra]
    widths = [c['width'] for c in ZONE_COLUMNS] + [w for _, w in extra]
    hdr_styles = [
        xlsx_io.STYLE_HEADER_REQUIRED if c['required'] else xlsx_io.STYLE_HEADER_OPTIONAL
        for c in ZONE_COLUMNS
    ] + [xlsx_io.STYLE_HEADER_OPTIONAL for _ in extra]

    sh = wb.add_sheet('Zones', freeze_header=True, col_widths=widths)
    wb.append_row(sh, headers, styles=hdr_styles, height=26)

    if include_example:
        ex_row = [
            '(exemple) Z1',
            'Zone cœur de protection',
            'Secteur sensible de nidification (cette ligne exemple ne sera jamais importée)',
            '',
        ] + ['' for _ in extra]
        wb.append_row(sh, ex_row, style=xlsx_io.STYLE_EXAMPLE, height=24)

    for idx, r in enumerate(rows):
        st = xlsx_io.STYLE_DATA_ALT if idx % 2 == 1 else xlsx_io.STYLE_DATA
        wb.append_row(sh, r, style=st)

    last_col = xlsx_io.col_index_to_letter(len(headers))
    sh.auto_filter_ref = f'A1:{last_col}{max(len(sh.rows), 2)}'
    return sh


def _add_dispositions_sheet(
    wb: xlsx_io.SimpleXlsxBuilder,
    rows: list[list[Any]],
    listes_ranges: dict[str, str],
    *,
    include_example: bool = False,
    extra_headers: list[tuple[str, float]] | None = None,
) -> Any:
    extra = extra_headers or []
    headers = [c['header'] for c in DISPOSITION_COLUMNS] + [h for h, _ in extra]
    widths = [c['width'] for c in DISPOSITION_COLUMNS] + [w for _, w in extra]
    hdr_styles = [
        xlsx_io.STYLE_HEADER_REQUIRED if c['required'] else xlsx_io.STYLE_HEADER_OPTIONAL
        for c in DISPOSITION_COLUMNS
    ] + [xlsx_io.STYLE_HEADER_OPTIONAL for _ in extra]

    sh = wb.add_sheet('Dispositions', freeze_header=True, col_widths=widths)
    wb.append_row(sh, headers, styles=hdr_styles, height=26)

    if include_example:
        ex_row = [
            '(exemple) D1',
            '',
            'Art. 5',
            'Al. 1',
            'Activité',
            'L.1.11.1',
            'Interdit strict',
            'ATFEU.1',
            'Z1',
            "Toute l'année",
            '',
            'Sauf dérogation préfectorale',
            "Le bivouac est interdit sur l'ensemble de la zone cœur.",
        ] + ['' for _ in extra]
        wb.append_row(sh, ex_row, style=xlsx_io.STYLE_EXAMPLE, height=28)

    for idx, r in enumerate(rows):
        st = xlsx_io.STYLE_DATA_ALT if idx % 2 == 1 else xlsx_io.STYLE_DATA
        wb.append_row(sh, r, style=st)

    start_val_row = 3 if include_example else 2
    end_val_row = max(len(sh.rows) + 200, 500)
    # Colonne 5 = Type de portée, Colonne 7 = Régime
    wb.add_list_validation(
        sh,
        col_idx_1based=5,
        start_row=start_val_row,
        end_row=end_val_row,
        formula1=listes_ranges['TYPE_PORTEE'],
        prompt_title='Type de portée',
        prompt='Activité, Thème ou Qualificatif (optionnel si le code est reconnu automatiquement).',
    )
    wb.add_list_validation(
        sh,
        col_idx_1based=7,
        start_row=start_val_row,
        end_row=end_val_row,
        formula1=listes_ranges['REGIME'],
        prompt_title='Régime réglementaire',
        prompt='Choisissez un régime issu de la nomenclature ZPF.',
        error_style='stop',
    )
    last_col = xlsx_io.col_index_to_letter(len(headers))
    sh.auto_filter_ref = f'A1:{last_col}{max(len(sh.rows), 2)}'
    return sh


def build_template_xlsx_bytes() -> bytes:
    """Classeur modèle vierge (.xlsx) prêt à compléter puis importer."""
    wb = xlsx_io.SimpleXlsxBuilder(
        title="Modèle d'import — Zonages réglementaires (CICADA)",
        created_iso=now_iso(),
    )
    _add_lisez_moi_sheet(
        wb,
        title="CICADA · Modèle d'import — Zonages réglementaires (Standard ZPF)",
        subtitle=f'Format v{FORMAT_VERSION} · Modèle vierge à compléter puis importer depuis Paramètres > Import',
        lines=[
            ('## Mode d\'emploi', ''),
            ('1. Onglet Zones', "Déclarez les zones géographiques du texte avec un code logique unique (Z1, Z2…). La géométrie GeoJSON WGS84 est optionnelle : vous pourrez aussi la dessiner sur la carte après l'import."),
            ('2. Onglet Dispositions', "Saisissez les dispositions réglementaires avec un code logique unique (D1, D2…). Rattachez les zones via leurs codes (ex. Z1, Z2) et créez des exceptions en indiquant le code de la règle parente dans « Code parent (exception) »."),
            ('3. Lignes exemples', "Les lignes grisées commençant par « (exemple) » servent uniquement d'illustration : elles sont automatiquement ignorées à l'import."),
            ('4. Portées ZPF', "Indiquez un code d'activité ZPF (ex. L.1.11.1), un Thème (ex. Feu), un code Qualificatif (ex. ATCHIEN.1) ou une expression combinée (ex. L.1.11.1 OU L.1.11.2, (L.1.11.1 ET ATCAD.2) OU L.1.11.4)."),
            ('5. Formats acceptés', "L'import accepte ce classeur Excel (.xlsx), un ancien fichier Excel (.xls) ou un fichier CSV (.csv) séparé par points-virgules ou virgules."),
            ('6. Validation', "À l'import, toutes les lignes sont vérifiées avant écriture. Les éventuelles anomalies peuvent être corrigées directement dans le tableau interactif."),
        ],
    )
    listes = _listes_ranges()
    _add_zones_sheet(wb, [], include_example=True)
    _add_dispositions_sheet(wb, [], listes, include_example=True)
    _populate_listes_sheet(wb)
    return wb.to_bytes()


def build_template_csv_bytes(sheet: str = 'dispositions') -> bytes:
    """Modèle CSV UTF-8 BOM (séparateur `;`) pour les dispositions ou les zones."""
    buf = io.StringIO()
    writer = csv.writer(buf, delimiter=';')
    if sheet == 'zones':
        writer.writerow([c['header'] for c in ZONE_COLUMNS])
        writer.writerow([
            '(exemple) Z1',
            'Zone cœur de protection',
            'Secteur sensible de nidification (ligne exemple non importée)',
            '',
        ])
    else:
        writer.writerow([c['header'] for c in DISPOSITION_COLUMNS])
        writer.writerow([
            '(exemple) D1',
            '',
            'Art. 5',
            'Al. 1',
            'Activité',
            'L.1.11.1',
            'Interdit strict',
            'ATFEU.1',
            'Z1',
            "Toute l'année",
            '',
            'Sauf dérogation préfectorale',
            "Le bivouac est interdit sur l'ensemble de la zone cœur.",
        ])
    return ('\ufeff' + buf.getvalue()).encode('utf-8')


def build_example_xlsx_bytes() -> bytes:
    """Classeur d'exemple fictif complet (.xlsx) illustrant zones, règles et exceptions."""
    wb = xlsx_io.SimpleXlsxBuilder(
        title='Exemple complet — Zonages réglementaires (CICADA)',
        created_iso=now_iso(),
    )
    _add_lisez_moi_sheet(
        wb,
        title='CICADA · Exemple complet — Zonages réglementaires (Standard ZPF)',
        subtitle=f'Format v{FORMAT_VERSION} · Jeu de données fictif pour illustrer les onglets, codes, exceptions et géométries',
        lines=[
            ('## À propos de cet exemple', ''),
            ('Contenu', 'Cet exemple fictif illustre 2 zones géographiques (Z1 et Z2 avec géométries WGS84), 3 règles principales (D1, D3, D4) et 1 exception (D2 rattachée à D1).'),
            ('Utilisation', "Consultez les onglets Zones et Dispositions pour voir comment remplir vos propres données. Vous pouvez aussi tester l'import de cet exemple sur un texte de test."),
        ],
    )
    listes = _listes_ranges()

    poly_z1 = json.dumps({
        'type': 'Polygon',
        'coordinates': [[[4.52, 43.51], [4.56, 43.51], [4.56, 43.54], [4.52, 43.54], [4.52, 43.51]]],
    })
    poly_z2 = json.dumps({
        'type': 'Polygon',
        'coordinates': [[[4.56, 43.51], [4.60, 43.51], [4.60, 43.54], [4.56, 43.54], [4.56, 43.51]]],
    })

    _add_zones_sheet(
        wb,
        [
            ['Z1', 'Zone de quiétude — Cœur nord', 'Secteur de nidification sensible à accès restreint', poly_z1],
            ['Z2', 'Zone de découverte — Sentier littoral', 'Secteur ouvert au public sous conditions de balisage', poly_z2],
        ],
        include_example=False,
    )
    _add_dispositions_sheet(
        wb,
        [
            [
                'D1', '', 'Art. 4', 'Al. 1', 'Activité', 'L.1.11.1', 'Interdit strict',
                'ATFEU.1', 'Z1', "Toute l'année", '', '',
                "Le bivouac et l'usage du feu sont strictement interdits dans la zone de quiétude.",
            ],
            [
                'D2', 'D1', 'Art. 4', 'Al. 2', 'Activité', 'L.1.11.1', 'Autorisé sous conditions',
                'ATCAD.1', 'Z1', 'Du 15 juin au 15 septembre', 'Maximum 2 tentes',
                'Sur autorisation préalable du gestionnaire pour les missions scientifiques',
                'Par dérogation, le bivouac des équipes scientifiques peut être autorisé par le gestionnaire.',
            ],
            [
                'D3', '', 'Art. 7', '', 'Thème', 'Feu', 'Interdit strict',
                '', 'Z1, Z2', "Toute l'année", '', '',
                "Il est interdit d'allumer tout feu sur l'ensemble du périmètre réglementé.",
            ],
            [
                'D4', '', 'Art. 9', 'Al. 1', 'Activité', 'L.1.1.1 OU L.1.1.2', 'Réglementé',
                'ATCHIEN.1', 'Z2', '', 'Groupe limité à 20 personnes',
                'Circulation uniquement sur les sentiers balisés, chiens tenus en laisse',
                'La randonnée pédestre est réglementée sur les sentiers balisés avec chiens tenus en laisse.',
            ],
        ],
        listes,
        include_example=False,
    )
    _populate_listes_sheet(wb)
    return wb.to_bytes()


def build_raw_xlsx_export_bytes(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    id_zone: int | None = None,
) -> bytes:
    """
    Export Excel (.xlsx) des données brutes au format standard ZPF réimportable
    (remplace l'export JSON pour l'export de données brutes, sur le modèle de
    Plans de gestion).
    """
    exported_at = now_iso()
    all_textes = repository.list_textes(conn)
    textes_by_id = {int(t['id_texte']): t for t in all_textes}

    if id_texte is not None:
        scoped_textes = [t for t in all_textes if int(t['id_texte']) == id_texte]
    else:
        scoped_textes = list(all_textes)

    zones = services_export._filter_zones(conn, id_texte=id_texte, id_zone=id_zone)
    disps = repository.list_dispositions(conn, id_texte=id_texte, id_zone=id_zone)

    if id_zone is not None and id_texte is None:
        linked_tids = {
            int(t['id_texte'])
            for z in zones
            for t in (z.get('textes') or [])
            if t.get('id_texte') is not None
        }
        scoped_textes = [t for t in scoped_textes if int(t['id_texte']) in linked_tids]

    texte_main = textes_by_id.get(id_texte) if id_texte is not None else None
    title = (
        f"Données brutes — {texte_main['nom_reglementation']}"
        if texte_main
        else 'Données brutes — Zonages réglementaires (Standard ZPF)'
    )

    wb = xlsx_io.SimpleXlsxBuilder(title=title, created_iso=exported_at)

    # Allocation de codes logiques stables (Z1..Zn, D1..Dn) pour rendre le classeur
    # directement réimportable dans un autre texte réglementaire.
    zone_code_by_id: dict[int, str] = {}
    for idx, z in enumerate(zones, start=1):
        zone_code_by_id[int(z['id_zone'])] = f'Z{idx}'

    disp_code_by_id: dict[int, str] = {}
    for idx, d in enumerate(disps, start=1):
        disp_code_by_id[int(d['id_disposition'])] = f'D{idx}'

    oversized_geoms = 0
    zone_rows: list[list[Any]] = []
    for z in zones:
        zid = int(z['id_zone'])
        geom_str = str(z.get('geom') or '')
        if len(geom_str) > MAX_EXCEL_GEOM_LEN:
            oversized_geoms += 1
            geom_cell = ''
        else:
            geom_cell = geom_str
        geom_obj = z.get('geom_json')
        gtype = geom_obj.get('type', '') if isinstance(geom_obj, dict) else ''
        gtype_lbl = services_export.GEOMETRY_TYPE_LABELS_FR.get(gtype, gtype) if gtype else 'Sans géométrie'
        textes_txt = ' | '.join(t.get('nom_reglementation', '') for t in (z.get('textes') or []))
        zone_rows.append([
            zone_code_by_id[zid],
            z.get('nom_zone', ''),
            z.get('description', ''),
            geom_cell,
            zid,
            '' if z.get('surface_ha') is None else z['surface_ha'],
            gtype_lbl,
            textes_txt,
            z.get('nb_dispositions', 0),
        ])

    disp_rows: list[list[Any]] = []
    for d in disps:
        did = int(d['id_disposition'])
        parent_id = d.get('id_disposition_parente')
        parent_code = disp_code_by_id.get(int(parent_id), '') if parent_id is not None else ''
        t = textes_by_id.get(int(d['id_texte']), {})
        zones_codes = ', '.join(
            zone_code_by_id.get(int(z['id_zone']), z.get('nom_zone', ''))
            for z in (d.get('zones') or [])
        )
        attrs_txt = services_export._format_attributs_text(d.get('attributs', []), include_code=True)
        disp_rows.append([
            disp_code_by_id[did],
            parent_code,
            d.get('article', ''),
            d.get('alinea', ''),
            services_export._portees_types(d),
            services_export._portees_codes(d),
            d.get('regime', ''),
            attrs_txt,
            zones_codes,
            d.get('condition_temporelle', ''),
            d.get('condition_quantitative', ''),
            d.get('condition_autre', ''),
            d.get('verbatim', ''),
            services_export._portee_label(d),
            did,
            d.get('id_texte', ''),
            t.get('nom_reglementation', ''),
            d.get('id_groupe_exception') or '',
        ])

    readme_lines: list[tuple[str, str]] = [
        ('## Informations générales', ''),
        ('Standard', 'zonages_reglementaires_zpf_2026 (CICADA)'),
        ('Format', f'v{FORMAT_VERSION} — Classeur Excel multi-onglets réimportable'),
        ('Date d\'export', exported_at[:19].replace('T', ' ')),
        ('Périmètre', texte_main['nom_reglementation'] if texte_main else f'Tous les textes ({len(scoped_textes)})'),
        ('Volume exporté', f'{len(scoped_textes)} texte(s) · {len(zones)} zone(s) · {len(disps)} disposition(s)'),
        ('## Réimportation dans CICADA', ''),
        (
            'Compatibilité',
            "Les onglets « Zones » et « Dispositions » suivent exactement le format du modèle d'import : "
            "vous pouvez réimporter ce fichier directement depuis Paramètres > Import sur un texte en cours d'intégration.",
        ),
        (
            'Colonnes informatives',
            "Les colonnes complémentaires situées à droite (ID, Surface, Libellé portée, Nom réglementation…) "
            "facilitent la lecture et sont automatiquement ignorées à l'import.",
        ),
    ]
    if oversized_geoms > 0:
        readme_lines.append((
            'Géométries volumineuses',
            f'{oversized_geoms} zone(s) dépassent la limite Excel de 32 767 caractères par cellule : '
            'leur géométrie a été omise dans cet onglet (utilisez l\'export GeoJSON pour les géométries très détaillées).',
        ))

    _add_lisez_moi_sheet(
        wb,
        title=f'CICADA · {title}',
        subtitle='Export complet des données brutes (Standard ZPF) au format Excel (.xlsx)',
        lines=readme_lines,
    )

    # Onglet Textes (table 1_Texte)
    texte_headers = [
        ('ID texte', 10),
        ('Nom réglementation', 34),
        ('Titre officiel', 46),
        ('Type réglementation', 30),
        ('Forme juridique', 24),
        ('Autorité', 24),
        ('Référence / NOR', 18),
        ('Statut', 16),
        ('Permanent', 12),
        ('Date signature', 15),
        ('Date publication', 16),
        ('Entrée en vigueur', 17),
        ('Date fin', 14),
        ('Période', 24),
        ('URL officielle', 32),
        ('Pièce jointe', 24),
        ('Sites CICADA', 28),
        ('Couvre site entier', 16),
        ('Auteur saisie', 20),
        ('Date validation', 15),
        ('Validateur', 20),
        ('Nb zones', 10),
        ('Nb dispositions', 14),
    ]
    sh_textes = wb.add_sheet(
        'Textes',
        freeze_header=True,
        col_widths=[w for _, w in texte_headers],
    )
    wb.append_row(
        sh_textes,
        [h for h, _ in texte_headers],
        style=xlsx_io.STYLE_HEADER_REQUIRED,
        height=26,
    )
    for idx, t in enumerate(scoped_textes):
        st = xlsx_io.STYLE_DATA_ALT if idx % 2 == 1 else xlsx_io.STYLE_DATA
        wb.append_row(
            sh_textes,
            [
                t.get('id_texte', ''),
                t.get('nom_reglementation', ''),
                t.get('titre_texte', ''),
                t.get('type_reglementation', ''),
                t.get('type_texte', ''),
                t.get('autorite', ''),
                t.get('ref', ''),
                t.get('statut_texte', ''),
                'Oui' if t.get('permanent_temporaire') else 'Non',
                t.get('date_signature', ''),
                t.get('date_publication', ''),
                t.get('date_entree_vigueur', ''),
                t.get('date_fin', ''),
                t.get('periode', ''),
                t.get('url', ''),
                t.get('document', ''),
                t.get('nom_site', ''),
                'Oui' if t.get('couvre_site_entier') else 'Non',
                t.get('auteur_saisie', ''),
                t.get('date_validation', ''),
                t.get('validateur', ''),
                t.get('nb_zones', 0),
                t.get('nb_dispositions', 0),
            ],
            style=st,
        )
    sh_textes.auto_filter_ref = f'A1:{xlsx_io.col_index_to_letter(len(texte_headers))}{max(len(sh_textes.rows), 2)}'

    listes = _listes_ranges()
    _add_zones_sheet(
        wb,
        zone_rows,
        include_example=False,
        extra_headers=[
            ('ID zone', 10),
            ('Surface (ha)', 14),
            ('Type géométrie', 18),
            ('Textes associés', 30),
            ('Nb dispositions', 14),
        ],
    )
    _add_dispositions_sheet(
        wb,
        disp_rows,
        listes,
        include_example=False,
        extra_headers=[
            ('Libellé portée', 36),
            ('ID disposition', 14),
            ('ID texte', 10),
            ('Nom réglementation', 30),
            ('Groupe exception', 22),
        ],
    )
    _populate_listes_sheet(wb)

    return wb.to_bytes()


# ---------------------------------------------------------------------------
# Parsing d'un fichier téléversé (.xlsx, .xls, .csv) -> ParsedData
# ---------------------------------------------------------------------------


def _is_example_row(code_val: Any) -> bool:
    return str(code_val or '').strip().lower().startswith('(exemple')


def _classify_sheet(sheet_name: str, headers: list[str]) -> str | None:
    sn = _norm_key(sheet_name)
    if sn in ('lisez_moi', 'readme', 'listes', 'liste', 'textes', 'texte', 'referentiel', 'nomenclatures'):
        return None
    if 'zone' in sn and 'disposition' not in sn:
        return 'zones'
    if 'disposition' in sn or 'regle' in sn or 'prescription' in sn:
        return 'dispositions'

    # Auto-détection par les colonnes (indispensable pour les CSV ou feuilles nommées Feuil1 / Sheet1)
    norm_headers = {_norm_key(h) for h in headers if str(h or '').strip()}
    disp_hits = sum(
        1 for h in norm_headers
        if h in (
            'regime', 'verbatim', 'code_portee', 'code_s_portee', 'codes_portee',
            'type_portee', 'type_de_portee', 'article', 'id_disposition',
            'id_disposition_parente', 'condition_temporelle',
        )
    )
    zone_hits = sum(
        1 for h in norm_headers
        if h in (
            'nom_zone', 'nom_de_la_zone', 'id_zone', 'geom', 'geometrie',
            'geometrie_geojson', 'geojson', 'surface_ha',
        )
    )
    if disp_hits > 0 and disp_hits >= zone_hits:
        return 'dispositions'
    if zone_hits > 0:
        return 'zones'
    return None


def _parse_sheet_rows(
    matrix: list[list[str]],
    aliases: dict[str, str],
    valid_keys: list[str],
    prefix: str,
) -> list[dict[str, Any]]:
    if not matrix:
        return []
    # Trouver la première ligne non vide comme en-tête
    header_row_idx = -1
    for idx, row in enumerate(matrix):
        if any(str(c or '').strip() for c in row):
            header_row_idx = idx
            break
    if header_row_idx < 0:
        return []

    headers = matrix[header_row_idx]
    col_map: dict[int, str] = {}
    used_keys: set[str] = set()
    for c_idx, h in enumerate(headers):
        nk = _norm_key(h)
        target_key = aliases.get(nk)
        if target_key and target_key not in used_keys:
            col_map[c_idx] = target_key
            used_keys.add(target_key)

    # Cas particulier : un CSV exporté de dispositions a `ID_DISPOSITION` (numérique)
    # et `ID_DISPOSITION_PARENTE` (numérique) -> on garde leurs valeurs comme codes logiques.
    parsed: list[dict[str, Any]] = []
    auto_seq = 0
    for r_offset, row in enumerate(matrix[header_row_idx + 1:], start=header_row_idx + 2):
        if not any(str(c or '').strip() for c in row):
            continue
        item: dict[str, Any] = {'_row': r_offset}
        for key in valid_keys:
            item[key] = ''
        for c_idx, target_key in col_map.items():
            if c_idx < len(row):
                item[target_key] = str(row[c_idx] or '').strip()
        if _is_example_row(item.get('code')):
            continue
        # Ignorer une ligne dont aucune colonne reconnue n'est remplie
        if not any(str(item.get(k) or '').strip() for k in valid_keys):
            continue
        if not item.get('code'):
            auto_seq += 1
            item['code'] = f'{prefix}{auto_seq}'
        parsed.append(item)

    return parsed


def parse_upload_to_data(raw: bytes, filename: str = '') -> tuple[str, dict[str, list[dict[str, Any]]]]:
    """Lit un fichier `.xlsx`, `.xls` ou `.csv` et extrait `{zones, dispositions}`."""
    detected_format, sheets = xlsx_io.read_spreadsheet(raw, filename)
    data: dict[str, list[dict[str, Any]]] = {'zones': [], 'dispositions': []}
    matched_any = False

    zone_keys = [c['key'] for c in ZONE_COLUMNS]
    disp_keys = [c['key'] for c in DISPOSITION_COLUMNS]

    for sheet_name, matrix in sheets:
        headers = next((r for r in matrix if any(str(c or '').strip() for c in r)), [])
        kind = _classify_sheet(sheet_name, headers)
        if kind == 'zones':
            matched_any = True
            data['zones'].extend(_parse_sheet_rows(matrix, _ZONE_HEADER_ALIASES, zone_keys, prefix='Z'))
        elif kind == 'dispositions':
            matched_any = True
            data['dispositions'].extend(_parse_sheet_rows(matrix, _DISP_HEADER_ALIASES, disp_keys, prefix='D'))

    if not matched_any:
        raise ValueError(
            "Impossible d'identifier un onglet « Zones » ou « Dispositions » dans ce fichier. "
            "Utilisez le modèle Excel (.xlsx) ou un CSV contenant les colonnes attendues (ex. Nom de la zone ou Régime / Code(s) portée / Verbatim)."
        )

    return detected_format, data


# ---------------------------------------------------------------------------
# Parsing et validation des expressions de portées et d'attributs ZPF
# ---------------------------------------------------------------------------

_RE_CONNECTOR_SPLIT = re.compile(r'\s+(ET|OU|AND|OR)\s+', re.IGNORECASE)
_RE_PAREN_CODE = re.compile(r'\(([A-Za-z0-9._-]+)\)\s*$')


def _resolve_single_portee_token(
    raw_token: str,
    default_type: str = '',
) -> tuple[dict[str, Any] | None, str | None]:
    """Résout un atome de portée (avec parenthèses éventuelles et préfixe optionnel)."""
    tok = raw_token.strip()
    open_p = 0
    close_p = 0
    while tok.startswith('('):
        open_p += 1
        tok = tok[1:].strip()
    while tok.endswith(')'):
        close_p += 1
        tok = tok[:-1].strip()

    if not tok:
        return None, 'Portée vide dans une expression.'

    explicit_type = ''
    if ':' in tok:
        maybe_prefix, rest = tok.split(':', 1)
        norm_p = _TYPE_PORTEE_BY_NORM.get(_norm_text(maybe_prefix))
        if norm_p:
            explicit_type = norm_p
            tok = rest.strip()

    # Si un format "CODE — Libellé" ou "CODE - Libellé" a été saisi
    candidate_code = tok
    if ' — ' in tok:
        left = tok.split(' — ', 1)[0].strip()
        if left.upper() in _ACTIVITE_CODE_UPPER or left.upper() in _QUALIF_CODE_UPPER:
            candidate_code = left
    elif ' - ' in tok:
        left = tok.split(' - ', 1)[0].strip()
        if left.upper() in _ACTIVITE_CODE_UPPER or left.upper() in _QUALIF_CODE_UPPER:
            candidate_code = left

    chosen_type = explicit_type or default_type

    # Tentative de résolution selon le type demandé ou auto-détection
    up = candidate_code.upper()
    norm_lbl = _norm_text(tok)

    if chosen_type == 'Activité':
        if up in _ACTIVITE_CODE_UPPER:
            resolved_code = _ACTIVITE_CODE_UPPER[up]
            return _make_portee_entry('Activité', resolved_code, open_p, close_p), None
        if norm_lbl in _ACTIVITE_BY_LABEL_NORM:
            resolved_code = _ACTIVITE_BY_LABEL_NORM[norm_lbl]
            return _make_portee_entry('Activité', resolved_code, open_p, close_p), None
        # Auto-détection si l'utilisateur a mis un qualificatif ou thème dans une expression mixte
        if not explicit_type:
            if up in _QUALIF_CODE_UPPER:
                return _make_portee_entry('Qualificatif', _QUALIF_CODE_UPPER[up], open_p, close_p), None
            if norm_lbl in _THEME_BY_NORM:
                return _make_portee_entry('Thème', _THEME_BY_NORM[norm_lbl], open_p, close_p), None
        return None, f"Activité ZPF inconnue : « {tok} »."

    if chosen_type == 'Thème':
        if norm_lbl in _THEME_BY_NORM:
            return _make_portee_entry('Thème', _THEME_BY_NORM[norm_lbl], open_p, close_p), None
        if not explicit_type:
            if up in _ACTIVITE_CODE_UPPER:
                return _make_portee_entry('Activité', _ACTIVITE_CODE_UPPER[up], open_p, close_p), None
            if up in _QUALIF_CODE_UPPER:
                return _make_portee_entry('Qualificatif', _QUALIF_CODE_UPPER[up], open_p, close_p), None
        return None, f"Thème inconnu dans la nomenclature ZPF : « {tok} »."

    if chosen_type == 'Qualificatif':
        if up in _QUALIF_CODE_UPPER:
            return _make_portee_entry('Qualificatif', _QUALIF_CODE_UPPER[up], open_p, close_p), None
        if not explicit_type:
            if up in _ACTIVITE_CODE_UPPER:
                return _make_portee_entry('Activité', _ACTIVITE_CODE_UPPER[up], open_p, close_p), None
            if norm_lbl in _THEME_BY_NORM:
                return _make_portee_entry('Thème', _THEME_BY_NORM[norm_lbl], open_p, close_p), None
        return None, f"Qualificatif / attribut inconnu : « {tok} »."

    # Auto-détection complète (type_portee non renseigné ou mixte)
    if up in _ACTIVITE_CODE_UPPER:
        return _make_portee_entry('Activité', _ACTIVITE_CODE_UPPER[up], open_p, close_p), None
    if up in _QUALIF_CODE_UPPER:
        return _make_portee_entry('Qualificatif', _QUALIF_CODE_UPPER[up], open_p, close_p), None
    if norm_lbl in _THEME_BY_NORM:
        return _make_portee_entry('Thème', _THEME_BY_NORM[norm_lbl], open_p, close_p), None
    if norm_lbl in _ACTIVITE_BY_LABEL_NORM:
        return _make_portee_entry('Activité', _ACTIVITE_BY_LABEL_NORM[norm_lbl], open_p, close_p), None

    return None, (
        f"Code ou libellé de portée non reconnu dans le référentiel ZPF : « {tok} »."
    )


def _make_portee_entry(tp: str, cp: str, open_p: int, close_p: int) -> dict[str, Any]:
    entry: dict[str, Any] = {
        'type_portee': tp,
        'code_portee': cp,
        'connecteur': None,
    }
    if open_p > 0:
        entry['open_parens'] = open_p
    if close_p > 0:
        entry['close_parens'] = close_p
    return entry


def _parse_portees_expression(
    raw_type: str,
    raw_code: str,
) -> tuple[list[dict[str, Any]], str | None]:
    code_expr = clean_str(raw_code, 2000)
    type_str = clean_str(raw_type, 200)

    default_type = ''
    if type_str:
        # Peut contenir un type mixte exporté du type "Activité / Qualificatif"
        if '/' in type_str:
            parts = [p.strip() for p in type_str.split('/') if p.strip()]
            for p in parts:
                if _norm_text(p) not in _TYPE_PORTEE_BY_NORM:
                    return [], f"Type de portée invalide : « {p} » (attendu : Activité, Thème ou Qualificatif)."
            default_type = ''
        else:
            resolved_tp = _TYPE_PORTEE_BY_NORM.get(_norm_text(type_str))
            if not resolved_tp:
                return [], f"Type de portée invalide : « {type_str} » (attendu : Activité, Thème ou Qualificatif)."
            default_type = resolved_tp

    if not code_expr:
        return [], None

    # Si l'expression correspond directement à un Thème complet (pouvant contenir des virgules ou « et »),
    # on la reconnaît en un seul bloc avant de découper.
    if _norm_text(code_expr) in _THEME_BY_NORM and default_type in ('', 'Thème'):
        return [_make_portee_entry('Thème', _THEME_BY_NORM[_norm_text(code_expr)], 0, 0)], None

    # Découpage sur les connecteurs ET / OU (en conservant les connecteurs)
    tokens = _RE_CONNECTOR_SPLIT.split(code_expr)
    # S'il n'y a pas de connecteur ET/OU mais des séparateurs `;` ou `|` ou `,` (hors thèmes avec virgules)
    if len(tokens) == 1 and default_type != 'Thème' and any(sep in code_expr for sep in ('|', ';', ',')):
        raw_parts = [p.strip() for p in re.split(r'[|;,]', code_expr) if p.strip()]
        tokens = []
        for idx, p in enumerate(raw_parts):
            if idx > 0:
                tokens.append('OU')
            tokens.append(p)

    portees: list[dict[str, Any]] = []
    seen_pairs: set[tuple[str, str]] = set()
    pending_conn: str | None = None

    for idx, part in enumerate(tokens):
        if idx % 2 == 1:
            up_c = part.strip().upper()
            pending_conn = 'ET' if up_c in ('ET', 'AND') else 'OU'
            continue
        entry, err = _resolve_single_portee_token(part, default_type=default_type)
        if err or entry is None:
            return [], err or 'Portée invalide.'
        pair = (entry['type_portee'], entry['code_portee'])
        if pair in seen_pairs:
            continue
        seen_pairs.add(pair)
        if len(portees) == 0:
            entry['connecteur'] = None
        else:
            default_c = 'ET' if entry['type_portee'] == 'Qualificatif' else 'OU'
            entry['connecteur'] = pending_conn or default_c
        portees.append(entry)

    paren_err = repository.validate_portees_parentheses(portees)
    if paren_err:
        return [], paren_err

    return portees, None


def _parse_attributs_expression(raw_attrs: str) -> tuple[list[dict[str, Any]], str | None]:
    text = clean_str(raw_attrs, 2000)
    if not text:
        return [], None

    tokens = _RE_CONNECTOR_SPLIT.split(text)
    if len(tokens) == 1 and any(sep in text for sep in ('|', ';', ',')):
        raw_parts = [p.strip() for p in re.split(r'[|;,]', text) if p.strip()]
        tokens = []
        for idx, p in enumerate(raw_parts):
            if idx > 0:
                tokens.append('ET')
            tokens.append(p)

    attributs: list[dict[str, Any]] = []
    seen_codes: set[str] = set()
    pending_conn: str | None = None

    for idx, part in enumerate(tokens):
        if idx % 2 == 1:
            up_c = part.strip().upper()
            pending_conn = 'ET' if up_c in ('ET', 'AND') else 'OU'
            continue
        chunk = part.strip()
        if not chunk:
            continue
        # Accepte "Mode: Motorisé (ATMOD.1)" (format d'export) ou "ATMOD.1"
        m_paren = _RE_PAREN_CODE.search(chunk)
        code_cand = m_paren.group(1) if m_paren else chunk
        resolved_code = _QUALIF_CODE_UPPER.get(code_cand.upper())
        if not resolved_code:
            return [], f"Attribut / qualificatif inconnu dans le référentiel ZPF : « {chunk} »."
        if resolved_code in seen_codes:
            continue
        seen_codes.add(resolved_code)
        ref = QUALIFICATIFS_BY_CODE[resolved_code]
        parent_val = str(ref.get('parent_valeur') or '')
        attr_lbl = f"{ref['attribut']} — {parent_val}" if parent_val else str(ref['attribut'])
        attributs.append({
            'attribut': attr_lbl,
            'code': resolved_code,
            'valeur': str(ref['valeur']),
            'type': str(ref.get('type') or 'transversal'),
            'connecteur': None if len(attributs) == 0 else (pending_conn or 'ET'),
        })

    return attributs, None


def _sync_qualificatif_attributs(
    portees: list[dict[str, Any]],
    attributs: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    qualif_portees = [p for p in portees if p.get('type_portee') == 'Qualificatif']
    if not qualif_portees:
        return attributs

    attrs_by_code = {a['code']: a for a in attributs if a.get('code')}
    synced: list[dict[str, Any]] = []
    seen_codes: set[str] = set()
    for qp in qualif_portees:
        code = qp['code_portee']
        if code in seen_codes:
            continue
        seen_codes.add(code)
        existing = attrs_by_code.get(code)
        ref = QUALIFICATIFS_BY_CODE.get(code)
        conn = None if len(synced) == 0 else (
            (existing.get('connecteur') if existing else None)
            or qp.get('connecteur')
            or 'ET'
        )
        if existing:
            synced.append({**existing, 'connecteur': conn})
        elif ref:
            parent_val = str(ref.get('parent_valeur') or '')
            attr_lbl = f"{ref['attribut']} — {parent_val}" if parent_val else str(ref['attribut'])
            synced.append({
                'attribut': attr_lbl,
                'code': code,
                'valeur': str(ref['valeur']),
                'type': str(ref.get('type') or 'transversal'),
                'connecteur': conn,
            })

    for a in attributs:
        code = a.get('code', '')
        if code and code in seen_codes:
            continue
        if code:
            seen_codes.add(code)
        synced.append({
            **a,
            'connecteur': None if len(synced) == 0 else (a.get('connecteur') or 'ET'),
        })
    return synced


# ---------------------------------------------------------------------------
# Validation (dry-run) et exécution transactionnelle
# ---------------------------------------------------------------------------


def _normalize_input_data(raw_data: Any) -> dict[str, list[dict[str, Any]]]:
    if not isinstance(raw_data, dict):
        return {'zones': [], 'dispositions': []}
    out: dict[str, list[dict[str, Any]]] = {'zones': [], 'dispositions': []}
    for key, cols in (('zones', ZONE_COLUMNS), ('dispositions', DISPOSITION_COLUMNS)):
        rows = raw_data.get(key)
        if not isinstance(rows, list):
            continue
        col_keys = [c['key'] for c in cols]
        for idx, row in enumerate(rows, start=2):
            if not isinstance(row, dict):
                continue
            code_val = str(row.get('code') or '').strip()
            if _is_example_row(code_val):
                continue
            cleaned: dict[str, Any] = {'_row': row.get('_row', idx)}
            has_any = False
            for ck in col_keys:
                val = str(row.get(ck) or '').strip()
                cleaned[ck] = val
                if val:
                    has_any = True
            if has_any:
                out[key].append(cleaned)
    return out


def validate_import_data(
    conn: psycopg.Connection,
    id_texte: int,
    raw_data: Any,
    *,
    mode: str = 'create',
) -> tuple[dict[str, Any], dict[str, Any]]:
    """
    Valide `{zones, dispositions}` sans modifier la base.
    Renvoie `(report_json, compiled_plan)` où `compiled_plan` est prêt pour
    `execute_import_data` si `report['can_import']` est True.
    """
    data = _normalize_input_data(raw_data)
    issues: list[dict[str, Any]] = []

    def _add_issue(level: str, sheet: str, row_num: int | None, column: str, message: str) -> None:
        issues.append({
            'level': level,
            'sheet': sheet,
            'row': row_num,
            'column': column,
            'message': message,
        })

    if mode not in VALID_IMPORT_MODES:
        _add_issue('error', '', None, '', f"Mode d'import invalide : {mode}.")

    existing_zones = repository.list_zones(conn, id_texte=id_texte)
    existing_disps = repository.list_dispositions(conn, id_texte=id_texte)
    if mode == 'create' and (existing_zones or existing_disps):
        _add_issue(
            'error',
            '',
            None,
            '',
            "Ce texte contient déjà des zones ou des dispositions. Choisissez le mode « Ajouter » ou « Remplacer ».",
        )

    if not data['zones'] and not data['dispositions']:
        _add_issue(
            'error',
            '',
            None,
            '',
            'Aucune zone ni disposition à importer dans le fichier.',
        )

    # Index des zones existantes (disponibles en mode `add` / `create`)
    existing_zone_by_name: dict[str, int] = {}
    existing_zone_by_id: dict[str, int] = {}
    if mode != 'replace':
        for ez in existing_zones:
            nm = _norm_text(ez.get('nom_zone'))
            if nm and nm not in existing_zone_by_name:
                existing_zone_by_name[nm] = int(ez['id_zone'])
            existing_zone_by_id[str(ez['id_zone'])] = int(ez['id_zone'])
            existing_zone_by_id[f"#{ez['id_zone']}"] = int(ez['id_zone'])

    # --- 1. Validation des Zones ---
    compiled_zones: list[dict[str, Any]] = []
    zone_codes_seen: dict[str, int] = {}
    zone_names_in_import: dict[str, str] = {}

    for zrow in data['zones']:
        rnum = zrow.get('_row')
        code = clean_str(zrow.get('code'), 80)
        nom = clean_str(zrow.get('nom_zone'), 250)
        desc = clean_str(zrow.get('description'), 3000)
        raw_geom = str(zrow.get('geom') or '').strip()

        if not code:
            _add_issue('error', 'Zones', rnum, 'code', 'Le code de zone est obligatoire.')
        else:
            cu = code.upper()
            if cu in zone_codes_seen:
                _add_issue('error', 'Zones', rnum, 'code', f"Code de zone en doublon : « {code} » (déjà utilisé ligne {zone_codes_seen[cu]}).")
            else:
                zone_codes_seen[cu] = rnum or 0

        if not nom:
            _add_issue('error', 'Zones', rnum, 'nom_zone', 'Le nom de la zone géographique est obligatoire.')
        elif code:
            nm = _norm_text(nom)
            if nm and nm not in zone_names_in_import:
                zone_names_in_import[nm] = code.upper()

        geom_str: str | None = None
        if raw_geom:
            try:
                geom_str = geo_utils.validate_wgs84_geojson(raw_geom)
            except ValueError as exc:
                _add_issue('error', 'Zones', rnum, 'geom', f'Géométrie GeoJSON invalide : {exc}')
        else:
            _add_issue(
                'warning',
                'Zones',
                rnum,
                'geom',
                f"La zone « {nom or code} » sera importée sans géométrie (vous pourrez la dessiner sur la carte).",
            )

        compiled_zones.append({
            'code_upper': code.upper(),
            'code': code,
            'nom_zone': nom,
            'description': desc,
            'geom_str': geom_str,
        })

    # --- 2. Validation des Dispositions ---
    compiled_disps: list[dict[str, Any]] = []
    disp_codes_seen: dict[str, int] = {}
    for drow in data['dispositions']:
        rnum = drow.get('_row')
        code = clean_str(drow.get('code'), 80)
        if not code:
            _add_issue('error', 'Dispositions', rnum, 'code', 'Le code de disposition est obligatoire.')
        else:
            cu = code.upper()
            if cu in disp_codes_seen:
                _add_issue('error', 'Dispositions', rnum, 'code', f"Code de disposition en doublon : « {code} » (déjà utilisé ligne {disp_codes_seen[cu]}).")
            else:
                disp_codes_seen[cu] = rnum or 0

    parent_graph: dict[str, list[str]] = {}
    exceptions_count = 0

    for drow in data['dispositions']:
        rnum = drow.get('_row')
        code = clean_str(drow.get('code'), 80)
        cu = code.upper()

        # Parents (exceptions)
        raw_parent = clean_str(drow.get('parent'), 300)
        parent_codes: list[str] = []
        if raw_parent:
            for tok in re.split(r'[,;|]', raw_parent):
                pt = tok.strip()
                if not pt:
                    continue
                pu = pt.upper()
                if pu == cu:
                    _add_issue('error', 'Dispositions', rnum, 'parent', 'Une disposition ne peut pas être sa propre parente.')
                elif pu not in disp_codes_seen:
                    _add_issue('error', 'Dispositions', rnum, 'parent', f"Code parent introuvable dans l'onglet Dispositions : « {pt} ».")
                elif pu not in parent_codes:
                    parent_codes.append(pu)
            if parent_codes:
                exceptions_count += len(parent_codes)
        parent_graph[cu] = parent_codes

        # Régime
        raw_regime = clean_str(drow.get('regime'), 150)
        resolved_regime = _REGIME_BY_NORM.get(_norm_text(raw_regime), '') if raw_regime else ''
        if not raw_regime:
            _add_issue('error', 'Dispositions', rnum, 'regime', 'Le régime réglementaire est obligatoire.')
        elif not resolved_regime:
            valid_list = ', '.join(item['code'] for item in NOMENCLATURES['REGIME'])
            _add_issue('error', 'Dispositions', rnum, 'regime', f"Régime non reconnu : « {raw_regime} ». Valeurs attendues : {valid_list}.")
        else:
            drow['regime'] = resolved_regime

        # Portées
        portees, portees_err = _parse_portees_expression(
            str(drow.get('type_portee') or ''),
            str(drow.get('code_portee') or ''),
        )
        if portees_err:
            _add_issue('error', 'Dispositions', rnum, 'code_portee', portees_err)

        # Attributs / Qualificatifs
        attributs, attrs_err = _parse_attributs_expression(str(drow.get('attributs') or ''))
        if attrs_err:
            _add_issue('error', 'Dispositions', rnum, 'attributs', attrs_err)

        if not portees_err and not attrs_err:
            attributs = _sync_qualificatif_attributs(portees, attributs)
            if not portees and not attributs:
                _add_issue(
                    'error',
                    'Dispositions',
                    rnum,
                    'code_portee',
                    'Indiquez au moins une portée (activité ZPF, thème ou qualificatif).',
                )

        # Zones rattachées
        raw_zones = clean_str(drow.get('zones'), 1000)
        zone_refs: list[tuple[str, Any]] = []  # ('import', code_upper) | ('existing', id_zone)
        if raw_zones:
            for tok in re.split(r'[,;|]', raw_zones):
                zt = tok.strip()
                if not zt:
                    continue
                zu = zt.upper()
                zn = _norm_text(zt)
                if zu in zone_codes_seen:
                    ref = ('import', zu)
                elif zn in zone_names_in_import:
                    ref = ('import', zone_names_in_import[zn])
                elif zn in existing_zone_by_name:
                    ref = ('existing', existing_zone_by_name[zn])
                elif zt in existing_zone_by_id:
                    ref = ('existing', existing_zone_by_id[zt])
                else:
                    _add_issue(
                        'error',
                        'Dispositions',
                        rnum,
                        'zones',
                        f"Zone introuvable : « {zt} » (déclarez-la dans l'onglet Zones ou utilisez le nom exact d'une zone existante).",
                    )
                    continue
                if ref not in zone_refs:
                    zone_refs.append(ref)

        # Verbatim (obligatoire)
        verbatim = clean_str(drow.get('verbatim'), 5000)
        if not verbatim:
            _add_issue(
                'error',
                'Dispositions',
                rnum,
                'verbatim',
                'Le verbatim (phrase source du texte réglementaire) est obligatoire.',
            )

        compiled_disps.append({
            'code_upper': cu,
            'code': code,
            'row_num': rnum,
            'parent_codes': parent_codes,
            'article': clean_str(drow.get('article'), 150),
            'alinea': clean_str(drow.get('alinea'), 150),
            'portees': portees,
            'regime': resolved_regime,
            'attributs': attributs,
            'zone_refs': zone_refs,
            'condition_temporelle': clean_str(drow.get('condition_temporelle'), 500),
            'condition_quantitative': clean_str(drow.get('condition_quantitative'), 500),
            'condition_autre': clean_str(drow.get('condition_autre'), 2000),
            'verbatim': verbatim,
        })

    # Détection de cycles dans les relations parent -> exception
    visiting: set[str] = set()
    visited: set[str] = set()
    cycle_reported: set[str] = set()

    def _dfs_cycle(node: str) -> None:
        if node in visited:
            return
        visiting.add(node)
        for p in parent_graph.get(node, []):
            if p in visiting:
                if node not in cycle_reported:
                    cycle_reported.add(node)
                    row_num = disp_codes_seen.get(node)
                    _add_issue(
                        'error',
                        'Dispositions',
                        row_num,
                        'parent',
                        f'Dépendance circulaire détectée sur la disposition « {node} ».',
                    )
            elif p in parent_graph:
                _dfs_cycle(p)
        visiting.discard(node)
        visited.add(node)

    for node in parent_graph:
        _dfs_cycle(node)

    n_errors = sum(1 for i in issues if i['level'] == 'error')
    n_warnings = sum(1 for i in issues if i['level'] == 'warning')

    report = {
        'can_import': n_errors == 0,
        'n_errors': n_errors,
        'n_warnings': n_warnings,
        'issues': issues,
        'summary': {
            'zones': len(compiled_zones),
            'dispositions': len(compiled_disps),
            'exceptions': exceptions_count,
        },
        'data': data,
    }
    compiled = {
        'zones': compiled_zones,
        'dispositions': compiled_disps,
    }
    return report, compiled


def _topological_sort_dispositions(disps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_code = {d['code_upper']: d for d in disps}
    ordered: list[dict[str, Any]] = []
    done: set[str] = set()

    def _visit(code: str) -> None:
        if code in done or code not in by_code:
            return
        for p in by_code[code]['parent_codes']:
            _visit(p)
        done.add(code)
        ordered.append(by_code[code])

    for d in disps:
        _visit(d['code_upper'])
    return ordered


def execute_import_data(
    conn: psycopg.Connection,
    id_texte: int,
    raw_data: Any,
    user: dict[str, Any],
    *,
    mode: str = 'create',
) -> dict[str, Any]:
    """Valide puis exécute l'import de façon atomique (SAVEPOINT) dans le texte cible."""
    report, compiled = validate_import_data(conn, id_texte, raw_data, mode=mode)
    if not report['can_import']:
        raise ImportValidationError(report)

    conn.execute('SAVEPOINT sp_zonages_import')
    try:
        if mode == 'replace':
            # 1. Supprimer toutes les dispositions du texte (cascade sur cor_disposition_zone)
            conn.execute('DELETE FROM t_disposition WHERE id_texte = %s', (id_texte,))
            # 2. Détacher les zones de ce texte et supprimer celles devenues orphelines
            linked_rows = conn.execute(
                'SELECT id_zone FROM cor_texte_zone WHERE id_texte = %s',
                (id_texte,),
            ).fetchall()
            linked_zids = [int(r['id_zone']) for r in linked_rows]
            conn.execute('DELETE FROM cor_texte_zone WHERE id_texte = %s', (id_texte,))
            for zid in linked_zids:
                other = conn.execute(
                    'SELECT 1 FROM cor_texte_zone WHERE id_zone = %s LIMIT 1',
                    (zid,),
                ).fetchone()
                if not other:
                    conn.execute('DELETE FROM t_zone WHERE id_zone = %s', (zid,))

        # 3. Créer les nouvelles zones
        imported_zone_id_by_code: dict[str, int] = {}
        created_zones = 0
        for z in compiled['zones']:
            if z['geom_str']:
                zid = conn.execute(
                    'INSERT INTO t_zone (nom_zone, description, geom, source_site_id, created_by_id) '
                    'VALUES (%s, %s, ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326), %s, %s) RETURNING id_zone',
                    (z['nom_zone'], z['description'], z['geom_str'], None, user.get('id_role')),
                ).fetchone()['id_zone']
            else:
                zid = conn.execute(
                    'INSERT INTO t_zone (nom_zone, description, geom, source_site_id, created_by_id) '
                    'VALUES (%s, %s, NULL, %s, %s) RETURNING id_zone',
                    (z['nom_zone'], z['description'], None, user.get('id_role')),
                ).fetchone()['id_zone']
            conn.execute(
                'INSERT INTO cor_texte_zone (id_texte, id_zone) VALUES (%s, %s) ON CONFLICT DO NOTHING',
                (id_texte, zid),
            )
            imported_zone_id_by_code[z['code_upper']] = int(zid)
            created_zones += 1

        # 4. Créer les dispositions (parents avant enfants)
        created_disp_ids_by_code: dict[str, list[int]] = {}
        created_disps = 0
        created_exceptions = 0

        for d in _topological_sort_dispositions(compiled['dispositions']):
            resolved_zids: list[int] = []
            for kind, ref_val in d['zone_refs']:
                zid = imported_zone_id_by_code.get(ref_val) if kind == 'import' else int(ref_val)
                if zid is not None and zid not in resolved_zids:
                    resolved_zids.append(zid)

            portees = d['portees']
            attributs = d['attributs']
            primary_tp = portees[0]['type_portee'] if portees else ''
            primary_cp = portees[0]['code_portee'] if portees else ''
            portees_json = json.dumps(portees, ensure_ascii=False)
            attributs_json = json.dumps(attributs, ensure_ascii=False)

            parent_db_ids: list[int | None] = []
            if d['parent_codes']:
                for pcode in d['parent_codes']:
                    for pid in created_disp_ids_by_code.get(pcode, []):
                        if pid not in parent_db_ids:
                            parent_db_ids.append(pid)
            if not parent_db_ids:
                parent_db_ids = [None]

            groupe_uid = str(uuid.uuid4()) if len([p for p in parent_db_ids if p is not None]) > 1 else None
            inserted_ids: list[int] = []

            for pid in parent_db_ids:
                row = conn.execute(
                    """
                    INSERT INTO t_disposition (
                        id_texte, type_portee, code_portee, portees, regime, attributs,
                        condition_temporelle, condition_quantitative, condition_autre,
                        article, alinea, verbatim, id_disposition_parente, id_groupe_exception
                    ) VALUES (%s,%s,%s,%s::jsonb,%s,%s::jsonb,%s,%s,%s,%s,%s,%s,%s,%s)
                    RETURNING *
                    """,
                    (
                        id_texte,
                        primary_tp,
                        primary_cp,
                        portees_json,
                        d['regime'],
                        attributs_json,
                        d['condition_temporelle'],
                        d['condition_quantitative'],
                        d['condition_autre'],
                        d['article'],
                        d['alinea'],
                        d['verbatim'],
                        pid,
                        groupe_uid if pid is not None else None,
                    ),
                ).fetchone()
                did = int(row['id_disposition'])
                inserted_ids.append(did)
                created_disps += 1
                if pid is not None:
                    created_exceptions += 1
                for zid in resolved_zids:
                    conn.execute(
                        'INSERT INTO cor_disposition_zone (id_disposition, id_zone) VALUES (%s, %s) ON CONFLICT DO NOTHING',
                        (did, zid),
                    )

            created_disp_ids_by_code[d['code_upper']] = inserted_ids

        conn.execute('RELEASE SAVEPOINT sp_zonages_import')
    except Exception:
        conn.execute('ROLLBACK TO SAVEPOINT sp_zonages_import')
        raise

    return {
        'status': 'ok',
        'summary': {
            'zones': created_zones,
            'dispositions': created_disps,
            'exceptions': created_exceptions,
        },
        'total': created_zones + created_disps,
    }
