"""
Services d'export standard ZPF : JSON (5 tables MCD), CSV (dispositions & zones),
GeoJSON (QGIS), KML (Google Earth / SIG) et fiche de synthèse Word (.docx).
Miroir de `backend/apps/plans/services_export_*.py` dans le noyau CICADA.
Exports publics pour tous les utilisateurs connectés.
"""
from __future__ import annotations

import csv
import io
import re
import xml.etree.ElementTree as ET
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    import psycopg

from apps.core.db import now_iso
from apps.referentiel import ACTIVITES_BY_CODE, QUALIFICATIFS_BY_CODE
from apps.referentiel.nomenclatures import MATRICE_THEME_ZPF
from config import settings

from . import docx_writer, repository

GEOMETRY_TYPE_LABELS_FR = {
    'Polygon': 'Polygone',
    'MultiPolygon': 'Multi-polygone',
    'LineString': 'Ligne',
    'MultiLineString': 'Multi-ligne',
    'Point': 'Point',
    'MultiPoint': 'Multi-point',
    'GeometryCollection': 'Collection',
}

# Couleurs KML (format aabbggrr) cohérentes avec la palette de zones CICADA
KML_ZONE_COLORS = [
    ('ff595302', '4d595302'),  # #025359 (primary)
    ('ff5a72dd', '4d5a72dd'),  # #dd725a (terra-cotta)
    ('ff7f8ef2', '4d7f8ef2'),  # #f28e7f (salmon)
    ('ff3ab7e5', '4d3ab7e5'),  # #e5b73a (yellow)
    ('ff897730', '4d897730'),  # #307789
    ('ff549e6b', '4d549e6b'),  # #6b9e54
]


def _format_article_label(val: Any) -> str:
    raw = str(val or '').strip()
    if not raw:
        return ''
    if re.match(r'^art(\.|icle)?\b', raw, re.IGNORECASE):
        return raw
    return f'Article {raw}'


def _format_alinea_label(val: Any) -> str:
    raw = str(val or '').strip()
    if not raw:
        return ''
    if re.match(r'^al(\.|in[eé]a)?\b', raw, re.IGNORECASE):
        return raw
    return f'Alinéa {raw}'


def _format_article_alinea(d: dict[str, Any]) -> str:
    art = _format_article_label(d.get('article'))
    ali = _format_alinea_label(d.get('alinea'))
    if art and ali:
        return f'{art}, {ali}'
    return art or ali


def _portee_item_label(item: dict[str, Any]) -> str:
    tp = item.get('type_portee')
    cp = str(item.get('code_portee') or '')
    if tp == 'Texte':
        return 'Texte général'
    if tp == 'Activité' and cp in ACTIVITES_BY_CODE:
        return ACTIVITES_BY_CODE[cp]['libelle']
    if tp == 'Qualificatif' and cp in QUALIFICATIFS_BY_CODE:
        q = QUALIFICATIFS_BY_CODE[cp]
        parent_val = str(q.get('parent_valeur') or '')
        attr_lbl = f"{q['attribut']} — {parent_val}" if parent_val else str(q['attribut'])
        return f"{attr_lbl} : {q['valeur']}"
    return cp


def _disposition_portees(d: dict[str, Any]) -> list[dict[str, Any]]:
    return repository.normalize_portees(
        d.get('portees'),
        fallback_type=str(d.get('type_portee') or ''),
        fallback_code=str(d.get('code_portee') or ''),
    )


def _wrap_parens(text: str, item: dict[str, Any]) -> str:
    open_p = repository.normalize_paren_count(item.get('open_parens'))
    close_p = repository.normalize_paren_count(item.get('close_parens'))
    if not open_p and not close_p:
        return text
    return f"{'(' * open_p}{text}{')' * close_p}"


def _portee_label(d: dict[str, Any]) -> str:
    portees = _disposition_portees(d)
    if not portees:
        return _portee_item_label(d)
    parts: list[str] = []
    for idx, p in enumerate(portees):
        label = _wrap_parens(_portee_item_label(p), p)
        if idx > 0:
            conn = p.get('connecteur') or 'OU'
            parts.append(f'{conn} {label}')
        else:
            parts.append(label)
    return ' '.join(parts)


def _portees_types(d: dict[str, Any]) -> str:
    portees = _disposition_portees(d)
    if not portees:
        return str(d.get('type_portee') or '')
    unique_types: list[str] = []
    for p in portees:
        tp = str(p.get('type_portee') or '')
        if tp and tp not in unique_types:
            unique_types.append(tp)
    return ' / '.join(unique_types)


def _portees_codes(d: dict[str, Any]) -> str:
    portees = _disposition_portees(d)
    if not portees:
        return str(d.get('code_portee') or '')
    if len(portees) == 1:
        code = str(d.get('code_portee') or '')
        return _wrap_parens(code, portees[0]) if code else ''
    parts: list[str] = []
    for idx, p in enumerate(portees):
        code = 'Texte' if p.get('type_portee') == 'Texte' else str(p.get('code_portee') or '')
        wrapped = _wrap_parens(code, p)
        if idx > 0:
            conn = p.get('connecteur') or 'OU'
            parts.append(f'{conn} {wrapped}')
        else:
            parts.append(wrapped)
    return ' '.join(parts)


def _composite_parent_options(parent: dict[str, Any]) -> list[dict[str, str]]:
    portees = [
        p for p in _disposition_portees(parent)
        if p.get('type_portee') in repository.VALID_TYPES_PORTEE and p.get('code_portee')
    ]
    principals: list[dict[str, str]] = []
    seen_p: set[tuple[str, str]] = set()
    for p in portees:
        if p['type_portee'] in ('Activité', 'Thème'):
            pair = (p['type_portee'], p['code_portee'])
            if pair not in seen_p:
                seen_p.add(pair)
                principals.append({'type_portee': p['type_portee'], 'code_portee': p['code_portee']})
    if len(principals) > 1:
        return principals
    if len(principals) == 0:
        qualifs: list[dict[str, str]] = []
        seen_q: set[tuple[str, str]] = set()
        for p in portees:
            if p['type_portee'] == 'Qualificatif':
                pair = (p['type_portee'], p['code_portee'])
                if pair not in seen_q:
                    seen_q.add(pair)
                    qualifs.append({'type_portee': p['type_portee'], 'code_portee': p['code_portee']})
        if len(qualifs) > 1:
            return qualifs
    return []


def _resolved_exception_parent_targets(
    exc: dict[str, Any],
    parent: dict[str, Any] | None,
) -> list[dict[str, str]]:
    if not parent or not exc.get('id_disposition_parente'):
        return []
    options = _composite_parent_options(parent)
    if len(options) <= 1:
        return []
    opt_set = {(o['type_portee'], o['code_portee']) for o in options}

    explicit = repository.normalize_portees_parentes(exc.get('portees_parentes'))
    if explicit:
        matched = [
            o for o in options
            if any(
                e['type_portee'] == o['type_portee'] and e['code_portee'] == o['code_portee']
                for e in explicit
            )
        ]
        if matched:
            return matched

    exc_portees = _disposition_portees(exc)
    direct = [
        o for o in options
        if any(
            ep.get('type_portee') == o['type_portee'] and ep.get('code_portee') == o['code_portee']
            for ep in exc_portees
        )
    ]
    if direct and len(direct) < len(options) and opt_set:
        return direct

    exc_acts = [
        str(ep.get('code_portee') or '')
        for ep in exc_portees
        if ep.get('type_portee') == 'Activité' and ep.get('code_portee')
    ]
    if exc_acts:
        via_matrix = []
        for o in options:
            if o['type_portee'] != 'Thème':
                continue
            m_codes = MATRICE_THEME_ZPF.get(o['code_portee'], [])
            if any(
                act == mc or act.startswith(f'{mc}.')
                for act in exc_acts
                for mc in m_codes
            ):
                via_matrix.append(o)
        if via_matrix:
            return via_matrix

    return options


def _format_parent_targets_summary(
    exc: dict[str, Any],
    parent: dict[str, Any] | None,
) -> str:
    targets = _resolved_exception_parent_targets(exc, parent)
    if not targets:
        return ''
    return ' · '.join(_portee_item_label(t) for t in targets)


def _format_attributs_text(attributs: list[dict[str, Any]], include_code: bool = True) -> str:
    if not attributs:
        return ''
    parts: list[str] = []
    for idx, a in enumerate(attributs):
        if include_code:
            chunk = f"{a.get('attribut', '')}: {a.get('valeur', '')} ({a.get('code', '')})"
        else:
            chunk = f"{a.get('attribut', '')} : {a.get('valeur', '')}"
        if idx > 0:
            conn = a.get('connecteur') or 'ET'
            parts.append(f'{conn} {chunk}')
        else:
            parts.append(chunk)
    return ' '.join(parts)


def _filter_zones(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    id_zone: int | None = None,
) -> list[dict[str, Any]]:
    zones = repository.list_zones(conn, id_texte=id_texte)
    if id_zone is not None:
        zones = [z for z in zones if int(z['id_zone']) == id_zone]
    return zones


def build_json_export(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    id_zone: int | None = None,
) -> dict[str, Any]:
    tables = repository.export_all_tables(conn, id_texte=id_texte)
    if id_zone is not None:
        zones = [z for z in tables.get('2_Zone', []) if int(z['id_zone']) == id_zone]
        cor_tz = [r for r in tables.get('3_Cor_Zone_Texte', []) if int(r['id_zone']) == id_zone]
        linked_tids = {int(r['id_texte']) for r in cor_tz}
        if id_texte is not None:
            linked_tids.add(id_texte)
        textes = [t for t in tables.get('1_Texte', []) if int(t['id_texte']) in linked_tids]
        cor_dz = [r for r in tables.get('5_Cor_Zone_Disposition', []) if int(r['id_zone']) == id_zone]
        linked_dids = {int(r['id_disposition']) for r in cor_dz}
        disps = [d for d in tables.get('4_Dispositions', []) if int(d['id_disposition']) in linked_dids]
        tables = {
            '1_Texte': textes,
            '2_Zone': zones,
            '3_Cor_Zone_Texte': cor_tz,
            '4_Dispositions': disps,
            '5_Cor_Zone_Disposition': cor_dz,
        }
    return {
        'standard': 'zonages_reglementaires_zpf_2026',
        'schema': settings.DB_SCHEMA,
        'exported_at': now_iso(),
        'tables': tables,
    }


def build_csv_export_bytes(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    id_zone: int | None = None,
) -> bytes:
    textes = {t['id_texte']: t for t in repository.list_textes(conn)}
    disps = repository.list_dispositions(conn, id_texte=id_texte, id_zone=id_zone)

    buf = io.StringIO()
    writer = csv.writer(buf, delimiter=';')
    writer.writerow([
        'ID_DISPOSITION', 'ID_DISPOSITION_PARENTE', 'ID_TEXTE', 'NOM_REGLEMENTATION',
        'TYPE_TEXTE', 'STATUT_TEXTE', 'ARTICLE', 'ALINEA', 'TYPE_PORTEE', 'CODE_PORTEE',
        'LIBELLE_PORTEE', 'REGIME', 'ATTRIBUTS', 'ZONES',
        'CONDITION_TEMPORELLE', 'CONDITION_QUANTITATIVE', 'CONDITION_AUTRE', 'VERBATIM',
    ])
    for d in disps:
        t = textes.get(d['id_texte'], {})
        lib = _portee_label(d)
        attrs_txt = _format_attributs_text(d.get('attributs', []), include_code=True)
        zones_txt = ' | '.join(z['nom_zone'] for z in d.get('zones', []))
        writer.writerow([
            d['id_disposition'],
            d['id_disposition_parente'] or '',
            d['id_texte'],
            t.get('nom_reglementation', ''),
            t.get('type_texte', ''),
            t.get('statut_texte', ''),
            d.get('article', ''),
            d.get('alinea', ''),
            _portees_types(d),
            _portees_codes(d),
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


def build_zones_csv_export_bytes(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    id_zone: int | None = None,
) -> bytes:
    zones = _filter_zones(conn, id_texte=id_texte, id_zone=id_zone)

    buf = io.StringIO()
    writer = csv.writer(buf, delimiter=';')
    writer.writerow([
        'ID_ZONE', 'NOM_ZONE', 'DESCRIPTION', 'SURFACE_HA', 'TYPE_GEOMETRIE',
        'TEXTES', 'NB_DISPOSITIONS', 'REGIMES', 'DISPOSITIONS',
    ])
    for z in zones:
        disps = repository.list_dispositions(conn, id_texte=id_texte, id_zone=z['id_zone'])
        geom = z.get('geom_json')
        geom_type = geom.get('type', '') if isinstance(geom, dict) else ''
        textes_txt = ' | '.join(t.get('nom_reglementation', '') for t in z.get('textes', []))
        regimes = sorted({str(d.get('regime') or '').strip() for d in disps if d.get('regime')})
        disps_resume = ' | '.join(
            (f"{_format_article_alinea(d)} — " if _format_article_alinea(d) else '')
            + f"{_portee_label(d)} ({d.get('regime', '')})"
            for d in disps
        )
        writer.writerow([
            z['id_zone'],
            z.get('nom_zone', ''),
            z.get('description', ''),
            '' if z.get('surface_ha') is None else z['surface_ha'],
            GEOMETRY_TYPE_LABELS_FR.get(geom_type, geom_type) if geom_type else 'Sans géométrie',
            textes_txt,
            len(disps),
            ' | '.join(regimes),
            disps_resume,
        ])

    return ('\ufeff' + buf.getvalue()).encode('utf-8')


def build_geojson_export(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    id_zone: int | None = None,
) -> dict[str, Any]:
    zones = _filter_zones(conn, id_texte=id_texte, id_zone=id_zone)
    features = []
    for z in zones:
        if not z.get('geom_json'):
            continue
        disps = repository.list_dispositions(conn, id_texte=id_texte, id_zone=z['id_zone'])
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
                        'portees_parentes': repository.normalize_portees_parentes(
                            d.get('portees_parentes')
                        ),
                        'article': d.get('article', ''),
                        'alinea': d.get('alinea', ''),
                        'type_portee': d['type_portee'],
                        'code_portee': d['code_portee'],
                        'portees': _disposition_portees(d),
                        'libelle_portee': _portee_label(d),
                        'regime': d['regime'],
                        'attributs': d.get('attributs', []),
                        'condition_temporelle': d['condition_temporelle'],
                        'condition_autre': d['condition_autre'],
                    }
                    for d in disps
                ],
            },
        })
    return {'type': 'FeatureCollection', 'features': features}


def _coords_to_kml_str(coords: list[Any]) -> str:
    parts = []
    for pt in coords:
        if isinstance(pt, (list, tuple)) and len(pt) >= 2:
            parts.append(f'{pt[0]},{pt[1]},0')
    return ' '.join(parts)


def _append_kml_geometry(parent: ET.Element, geom: dict[str, Any]) -> bool:
    gtype = geom.get('type')
    coords = geom.get('coordinates')

    if gtype == 'Point' and isinstance(coords, (list, tuple)) and len(coords) >= 2:
        el = ET.SubElement(parent, 'Point')
        ET.SubElement(el, 'coordinates').text = f'{coords[0]},{coords[1]},0'
        return True

    if gtype == 'MultiPoint' and isinstance(coords, list):
        mg = ET.SubElement(parent, 'MultiGeometry')
        added = False
        for pt in coords:
            if _append_kml_geometry(mg, {'type': 'Point', 'coordinates': pt}):
                added = True
        return added

    if gtype == 'LineString' and isinstance(coords, list):
        el = ET.SubElement(parent, 'LineString')
        ET.SubElement(el, 'tessellate').text = '1'
        ET.SubElement(el, 'coordinates').text = _coords_to_kml_str(coords)
        return True

    if gtype == 'MultiLineString' and isinstance(coords, list):
        mg = ET.SubElement(parent, 'MultiGeometry')
        added = False
        for line in coords:
            if _append_kml_geometry(mg, {'type': 'LineString', 'coordinates': line}):
                added = True
        return added

    if gtype == 'Polygon' and isinstance(coords, list) and coords:
        poly = ET.SubElement(parent, 'Polygon')
        ET.SubElement(poly, 'tessellate').text = '1'
        outer = ET.SubElement(poly, 'outerBoundaryIs')
        outer_ring = ET.SubElement(outer, 'LinearRing')
        ET.SubElement(outer_ring, 'coordinates').text = _coords_to_kml_str(coords[0])
        for hole in coords[1:]:
            inner = ET.SubElement(poly, 'innerBoundaryIs')
            inner_ring = ET.SubElement(inner, 'LinearRing')
            ET.SubElement(inner_ring, 'coordinates').text = _coords_to_kml_str(hole)
        return True

    if gtype == 'MultiPolygon' and isinstance(coords, list):
        mg = ET.SubElement(parent, 'MultiGeometry')
        added = False
        for poly_coords in coords:
            if _append_kml_geometry(mg, {'type': 'Polygon', 'coordinates': poly_coords}):
                added = True
        return added

    if gtype == 'GeometryCollection' and isinstance(geom.get('geometries'), list):
        mg = ET.SubElement(parent, 'MultiGeometry')
        added = False
        for sub in geom['geometries']:
            if isinstance(sub, dict) and _append_kml_geometry(mg, sub):
                added = True
        return added

    return False


def build_kml_export_bytes(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    id_zone: int | None = None,
) -> bytes:
    zones = _filter_zones(conn, id_texte=id_texte, id_zone=id_zone)
    texte = (
        next((t for t in repository.list_textes(conn) if int(t['id_texte']) == id_texte), None)
        if id_texte is not None
        else None
    )

    kml = ET.Element('kml', xmlns='http://www.opengis.net/kml/2.2')
    doc = ET.SubElement(kml, 'Document')
    doc_name = (
        f"Zones réglementaires — {texte['nom_reglementation']}"
        if texte
        else 'Zones réglementaires · CICADA'
    )
    ET.SubElement(doc, 'name').text = doc_name

    for idx, (stroke, fill) in enumerate(KML_ZONE_COLORS):
        style = ET.SubElement(doc, 'Style', id=f'zoneStyle{idx}')
        line_style = ET.SubElement(style, 'LineStyle')
        ET.SubElement(line_style, 'color').text = stroke
        ET.SubElement(line_style, 'width').text = '2.5'
        poly_style = ET.SubElement(style, 'PolyStyle')
        ET.SubElement(poly_style, 'color').text = fill

    for idx, z in enumerate(zones):
        geom = z.get('geom_json')
        if not isinstance(geom, dict):
            continue
        disps = repository.list_dispositions(conn, id_texte=id_texte, id_zone=z['id_zone'])
        pm = ET.SubElement(doc, 'Placemark')
        ET.SubElement(pm, 'name').text = str(z.get('nom_zone') or f"Zone #{z['id_zone']}")
        ET.SubElement(pm, 'styleUrl').text = f'#zoneStyle{idx % len(KML_ZONE_COLORS)}'

        desc_lines: list[str] = []
        if z.get('description'):
            desc_lines.append(str(z['description']))
        if z.get('surface_ha') is not None:
            desc_lines.append(f"Surface : {z['surface_ha']} ha")
        if z.get('textes'):
            desc_lines.append(
                'Textes : ' + ', '.join(t.get('nom_reglementation', '') for t in z['textes'])
            )
        if disps:
            desc_lines.append(f'Dispositions ({len(disps)}) :')
            for d in disps:
                art_ref = _format_article_alinea(d)
                prefix = f"{art_ref} — " if art_ref else ''
                desc_lines.append(f"• {prefix}{_portee_label(d)} : {d.get('regime', '')}")
        ET.SubElement(pm, 'description').text = '\n'.join(desc_lines)

        ext = ET.SubElement(pm, 'ExtendedData')
        for k, v in (
            ('id_zone', str(z['id_zone'])),
            ('surface_ha', '' if z.get('surface_ha') is None else str(z['surface_ha'])),
            ('nb_dispositions', str(len(disps))),
        ):
            data_el = ET.SubElement(ext, 'Data', name=k)
            ET.SubElement(data_el, 'value').text = v

        _append_kml_geometry(pm, geom)

    xml_bytes = ET.tostring(kml, encoding='utf-8', xml_declaration=True)
    return xml_bytes


def _regime_color_hex(regime: str) -> str:
    low = (regime or '').lower()
    if 'interdit' in low:
        return docx_writer.TERRA_HEX
    if 'autoris' in low or 'réglement' in low or 'reglement' in low:
        return docx_writer.PRIMARY_HEX
    return docx_writer.TEXT_HEX


def build_fiche_docx_export_bytes(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    id_zone: int | None = None,
) -> bytes:
    all_textes = repository.list_textes(conn)
    textes_by_id = {int(t['id_texte']): t for t in all_textes}
    texte = textes_by_id.get(id_texte) if id_texte is not None else None
    zones = _filter_zones(conn, id_texte=id_texte, id_zone=id_zone)
    all_disps = repository.list_dispositions(conn, id_texte=id_texte, id_zone=id_zone)

    exported_at = now_iso()
    page_title = (
        f"Fiche réglementaire — {texte['nom_reglementation']}"
        if texte
        else 'Fiche de synthèse — Zonages réglementaires'
    )
    if id_zone is not None and zones:
        page_title = f"{page_title} ({zones[0]['nom_zone']})"

    doc = docx_writer.SimpleDocxBuilder(title=page_title, created_iso=exported_at)
    doc.add_banner(
        kicker='CICADA · Zonages réglementaires (Standard ZPF)',
        title=page_title,
        summary=(
            f"{len(zones)} zone(s) géographique(s) · {len(all_disps)} disposition(s) · "
            f"Exporté le {exported_at[:10]}"
        ),
    )

    if texte:
        meta_rows: list[tuple[str, str]] = []
        for label, val in (
            ('Titre officiel', texte.get('titre_texte')),
            ('Type de réglementation', texte.get('type_reglementation')),
            ('Forme juridique', texte.get('type_texte')),
            ('Autorité émettrice', texte.get('autorite')),
            ('Référence / NOR', texte.get('ref')),
            ('Statut', texte.get('statut_texte')),
            ('Entrée en vigueur', texte.get('date_entree_vigueur')),
            (
                'Application',
                'Permanent'
                if texte.get('permanent_temporaire')
                else f"Temporaire (fin : {texte.get('date_fin') or '—'})",
            ),
            ('Sites associés', texte.get('nom_site')),
        ):
            if val:
                meta_rows.append((label, str(val)))
        if meta_rows:
            doc.add_heading('Informations du texte', level=1)
            doc.add_kv_table(meta_rows)

    doc.add_heading(f'Zones géographiques ({len(zones)})', level=1)
    if zones:
        zones_summary_rows = []
        zone_disps_cache: list[tuple[dict[str, Any], list[dict[str, Any]], str]] = []
        for idx, z in enumerate(zones):
            z_disps = repository.list_dispositions(conn, id_texte=id_texte, id_zone=z['id_zone'])
            geom = z.get('geom_json')
            gtype = geom.get('type', '') if isinstance(geom, dict) else ''
            gtype_label = GEOMETRY_TYPE_LABELS_FR.get(gtype, gtype) if gtype else 'Sans géométrie'
            surf_txt = f"{z['surface_ha']} ha" if z.get('surface_ha') is not None else '—'
            zone_disps_cache.append((z, z_disps, surf_txt))
            fill = docx_writer.ROW_ALT_BG_HEX if idx % 2 == 1 else None
            zones_summary_rows.append((
                [
                    [(str(z.get('nom_zone') or ''), True, False, 9.0, docx_writer.PRIMARY_HEX)],
                    [(gtype_label, False, False, 8.5, docx_writer.TEXT_HEX)],
                    [(surf_txt, False, False, 8.5, docx_writer.TEXT_HEX)],
                    [(str(len(z_disps)), True, False, 8.5, docx_writer.TEXT_HEX)],
                    [(str(z.get('description') or '—'), False, False, 8.5, docx_writer.GRAY_HEX)],
                ],
                fill,
            ))

        # Total = CONTENT_WIDTH_TWIPS (9866)
        doc.add_data_table(
            headers=['Zone', 'Géométrie', 'Surface', 'Disp.', 'Description'],
            col_widths=[2500, 1400, 1100, 766, 4100],
            rows=zones_summary_rows,
        )

        doc.add_heading('Détail des dispositions par zone', level=1)
        for z, z_disps, surf_txt in zone_disps_cache:
            doc.add_heading(
                str(z.get('nom_zone') or f"Zone #{z['id_zone']}"),
                level=2,
                subtitle=f'{surf_txt} · {len(z_disps)} disposition(s)',
            )
            if z.get('description'):
                doc.add_paragraph(
                    str(z['description']),
                    italic=True,
                    size_pt=9.0,
                    color_hex=docx_writer.GRAY_HEX,
                    space_after=80,
                )
            if not z_disps:
                doc.add_paragraph(
                    'Aucune disposition rattachée à cette zone.',
                    italic=True,
                    size_pt=9.0,
                    color_hex=docx_writer.GRAY_HEX,
                )
                continue

            disp_rows = []
            z_disps_by_id = {int(item['id_disposition']): item for item in all_disps}
            for item in z_disps:
                z_disps_by_id.setdefault(int(item['id_disposition']), item)
            for d in z_disps:
                is_exc = bool(d.get('id_disposition_parente'))
                parent_disp = (
                    z_disps_by_id.get(int(d['id_disposition_parente']))
                    if d.get('id_disposition_parente') is not None
                    else None
                )
                attrs_txt = _format_attributs_text(d.get('attributs', []), include_code=False)
                conds = [
                    c
                    for c in (
                        f"Condition temporelle de la disposition : {d['condition_temporelle']}" if d.get('condition_temporelle') else '',
                        f"Condition quantitative de la disposition : {d['condition_quantitative']}" if d.get('condition_quantitative') else '',
                        d.get('condition_autre') or '',
                    )
                    if c
                ]
                portee_txt = _portee_label(d) or '—'
                portee_runs = [
                    (
                        ('↳ ' if is_exc else '') + portee_txt,
                        True,
                        False,
                        8.5,
                        docx_writer.TEXT_HEX,
                    ),
                ]
                if is_exc and parent_disp is not None:
                    targets_txt = _format_parent_targets_summary(d, parent_disp)
                    if targets_txt:
                        portee_runs.append(
                            (f"\nRattachée à : {targets_txt}", False, True, 7.5, docx_writer.PRIMARY_HEX)
                        )
                ptypes = _portees_types(d)
                if ptypes:
                    portee_runs.append(
                        (f"\n{ptypes}", False, True, 7.5, docx_writer.GRAY_HEX)
                    )
                regime = str(d.get('regime') or '—')
                art_lbl = _format_article_label(d.get('article'))
                ali_lbl = _format_alinea_label(d.get('alinea'))
                art_runs: list[tuple[str, bool, bool, float, str]] = []
                if art_lbl:
                    art_runs.append((art_lbl, False, False, 8.5, docx_writer.TEXT_HEX))
                if ali_lbl:
                    art_runs.append((
                        ('\n' if art_lbl else '') + ali_lbl,
                        False,
                        True,
                        8.0,
                        docx_writer.GRAY_HEX,
                    ))
                if not art_runs:
                    art_runs.append(('—', False, False, 8.5, docx_writer.TEXT_HEX))
                disp_rows.append((
                    [
                        art_runs,
                        portee_runs,
                        [(regime, True, False, 8.5, _regime_color_hex(regime))],
                        [(attrs_txt or '—', False, False, 8.0, docx_writer.TEXT_HEX)],
                        [(' · '.join(conds) or '—', False, False, 8.0, docx_writer.TEXT_HEX)],
                        [(str(d.get('verbatim') or '—'), False, False, 8.0, docx_writer.GRAY_HEX)],
                    ],
                    docx_writer.ROW_ALT_BG_HEX if is_exc else None,
                ))

            # Total = CONTENT_WIDTH_TWIPS (9866)
            doc.add_data_table(
                headers=['Article / Alinéa', 'Portée / Activité ZPF', 'Régime', 'Attributs', 'Conditions', 'Verbatim'],
                col_widths=[1050, 2050, 1250, 1450, 1650, 2416],
                rows=disp_rows,
            )
    else:
        doc.add_paragraph(
            'Aucune zone géographique rattachée.',
            italic=True,
            size_pt=9.5,
            color_hex=docx_writer.GRAY_HEX,
        )

    unlinked_disps = [d for d in all_disps if not d.get('zone_ids')] if id_zone is None else []
    if unlinked_disps:
        doc.add_heading(
            f'Dispositions générales sans zone dédiée ({len(unlinked_disps)})',
            level=1,
        )
        unlinked_rows = []
        for idx, d in enumerate(unlinked_disps):
            regime = str(d.get('regime') or '—')
            portee_txt = _portee_label(d) or _format_attributs_text(d.get('attributs', []), include_code=False) or '—'
            unlinked_rows.append((
                [
                    [(_format_article_alinea(d) or '—', False, False, 8.5, docx_writer.TEXT_HEX)],
                    [(portee_txt, True, False, 8.5, docx_writer.TEXT_HEX)],
                    [(regime, True, False, 8.5, _regime_color_hex(regime))],
                    [(str(d.get('verbatim') or '—'), False, False, 8.0, docx_writer.GRAY_HEX)],
                ],
                docx_writer.ROW_ALT_BG_HEX if idx % 2 == 1 else None,
            ))
        doc.add_data_table(
            headers=['Article / Alinéa', 'Portée / Activité ZPF', 'Régime', 'Verbatim'],
            col_widths=[1400, 2700, 1600, 4166],
            rows=unlinked_rows,
        )

    doc.add_paragraph(
        'Fiche générée depuis le module Zonages réglementaires · CICADA',
        italic=True,
        size_pt=8.5,
        color_hex=docx_writer.GRAY_HEX,
        space_before=120,
        space_after=0,
        align='right',
    )
    return doc.to_bytes()
