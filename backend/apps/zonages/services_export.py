"""
Services d'export standard ZPF : JSON (5 tables MCD), CSV (Excel) et GeoJSON (QGIS).
Miroir de `backend/apps/plans/services_export_*.py` dans le noyau CICADA.
"""
from __future__ import annotations

import csv
import io
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    import psycopg

from apps.core.db import now_iso
from apps.referentiel import ACTIVITES_BY_CODE
from config import settings

from . import repository


def build_json_export(
    conn: psycopg.Connection,
    accessible_texte_ids: set[int] | None = None,
    user_id: int | None = None,
) -> dict[str, Any]:
    tables = repository.export_all_tables(
        conn,
        accessible_texte_ids=accessible_texte_ids,
        user_id=user_id,
    )
    return {
        'standard': 'zonages_reglementaires_zpf_2026',
        'schema': settings.DB_SCHEMA,
        'exported_at': now_iso(),
        'tables': tables,
    }


def build_csv_export_bytes(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    accessible_texte_ids: set[int] | None = None,
) -> bytes:
    textes = {
        t['id_texte']: t
        for t in repository.list_textes(conn, accessible_texte_ids=accessible_texte_ids)
    }
    disps = repository.list_dispositions(
        conn,
        id_texte=id_texte,
        accessible_texte_ids=accessible_texte_ids,
    )

    buf = io.StringIO()
    writer = csv.writer(buf, delimiter=';')
    writer.writerow([
        'ID_DISPOSITION', 'ID_DISPOSITION_PARENTE', 'ID_TEXTE', 'NOM_REGLEMENTATION',
        'TYPE_TEXTE', 'STATUT_TEXTE', 'ARTICLE', 'TYPE_PORTEE', 'CODE_PORTEE',
        'LIBELLE_PORTEE', 'REGIME', 'ATTRIBUTS', 'ZONES',
        'CONDITION_TEMPORELLE', 'CONDITION_QUANTITATIVE', 'CONDITION_AUTRE', 'VERBATIM',
    ])
    for d in disps:
        t = textes.get(d['id_texte'], {})
        lib = (
            ACTIVITES_BY_CODE[d['code_portee']]['libelle']
            if d['type_portee'] == 'Activité' and d['code_portee'] in ACTIVITES_BY_CODE
            else d['code_portee']
        )
        attrs_txt = ' | '.join(
            f"{a.get('attribut', '')}: {a.get('valeur', '')} ({a.get('code', '')})"
            for a in d.get('attributs', [])
        )
        zones_txt = ' | '.join(z['nom_zone'] for z in d.get('zones', []))
        writer.writerow([
            d['id_disposition'],
            d['id_disposition_parente'] or '',
            d['id_texte'],
            t.get('nom_reglementation', ''),
            t.get('type_texte', ''),
            t.get('statut_texte', ''),
            d['article'],
            d['type_portee'],
            d['code_portee'],
            lib,
            d['regime'],
            attrs_txt,
            zones_txt,
            d['condition_temporelle'],
            d['condition_quantitative'],
            d['condition_autre'],
            d['verbatim'],
        ])

    return ('\ufeff' + buf.getvalue()).encode('utf-8')


def build_geojson_export(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    accessible_texte_ids: set[int] | None = None,
    user_id: int | None = None,
) -> dict[str, Any]:
    zones = repository.list_zones(
        conn,
        id_texte=id_texte,
        accessible_texte_ids=accessible_texte_ids,
        user_id=user_id,
    )
    features = []
    for z in zones:
        if not z.get('geom_json'):
            continue
        disps = repository.list_dispositions(
            conn,
            id_texte=id_texte,
            id_zone=z['id_zone'],
            accessible_texte_ids=accessible_texte_ids,
        )
        features.append({
            'type': 'Feature',
            'id': z['id_zone'],
            'geometry': z['geom_json'],
            'properties': {
                'id_zone': z['id_zone'],
                'nom_zone': z['nom_zone'],
                'description': z['description'],
                'surface_ha': z.get('surface_ha'),
                'textes': z['textes'],
                'nb_dispositions': len(disps),
                'dispositions': [
                    {
                        'id_disposition': d['id_disposition'],
                        'id_disposition_parente': d['id_disposition_parente'],
                        'article': d['article'],
                        'type_portee': d['type_portee'],
                        'code_portee': d['code_portee'],
                        'regime': d['regime'],
                        'condition_temporelle': d['condition_temporelle'],
                        'condition_autre': d['condition_autre'],
                    }
                    for d in disps
                ],
            },
        })
    return {'type': 'FeatureCollection', 'features': features}
