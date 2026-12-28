"""
Requêtes SQL et sérialisation des 5 tables du MCD Zonages réglementaires.
Lecture publique pour tous les utilisateurs ; métadonnées `can_edit` / `can_delete`
calculées selon les rôles réglementaires.
"""
from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    import psycopg

from apps.core import access
from apps.core.db import iso_dt
from apps.core.http_utils import clean_int_or_none, clean_str

from . import search_index

VALID_TYPES_PORTEE = frozenset({'Activité', 'Thème', 'Qualificatif'})
READ_TYPES_PORTEE = VALID_TYPES_PORTEE | frozenset({'Texte'})
VALID_CONNECTORS = frozenset({'ET', 'OU'})
MAX_PARENS_PER_ITEM = 10


def normalize_connector(raw: Any, default: str = 'OU') -> str:
    val = str(raw or '').strip().upper()
    if val in VALID_CONNECTORS:
        return val
    return default


def normalize_paren_count(raw: Any) -> int:
    if raw is None or isinstance(raw, bool):
        return 0
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return 0
    if val < 0:
        return 0
    return min(val, MAX_PARENS_PER_ITEM)


def validate_portees_parentheses(portees: list[dict[str, Any]]) -> str | None:
    depth = 0
    for item in portees:
        open_p = normalize_paren_count(item.get('open_parens'))
        close_p = normalize_paren_count(item.get('close_parens'))
        depth += open_p
        depth -= close_p
        if depth < 0:
            return "Parenthèses non équilibrées dans l'expression des portées (parenthèse fermante en trop)."
    if depth != 0:
        return "Parenthèses non équilibrées dans l'expression des portées (parenthèse ouvrante non fermée)."
    return None


def normalize_portees(
    raw_portees: Any,
    fallback_type: str = '',
    fallback_code: str = '',
) -> list[dict[str, Any]]:
    items_raw = raw_portees
    if isinstance(items_raw, str):
        try:
            items_raw = json.loads(items_raw)
        except json.JSONDecodeError:
            items_raw = []
    if not isinstance(items_raw, list):
        items_raw = []

    result: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for item in items_raw:
        if not isinstance(item, dict):
            continue
        tp = clean_str(item.get('type_portee'), 50)
        if tp not in READ_TYPES_PORTEE:
            continue
        cp = '' if tp == 'Texte' else clean_str(item.get('code_portee'), 250)
        if tp != 'Texte' and not cp:
            continue
        pair = (tp, cp)
        if pair in seen:
            continue
        seen.add(pair)
        default_conn = 'ET' if tp == 'Qualificatif' else 'OU'
        conn_val = None if len(result) == 0 else normalize_connector(item.get('connecteur'), default=default_conn)
        entry: dict[str, Any] = {
            'type_portee': tp,
            'code_portee': cp,
            'connecteur': conn_val,
        }
        open_p = normalize_paren_count(item.get('open_parens'))
        close_p = normalize_paren_count(item.get('close_parens'))
        if open_p > 0:
            entry['open_parens'] = open_p
        if close_p > 0:
            entry['close_parens'] = close_p
        result.append(entry)

    if not result:
        fb_tp = clean_str(fallback_type, 50)
        if fb_tp in READ_TYPES_PORTEE:
            fb_cp = '' if fb_tp == 'Texte' else clean_str(fallback_code, 250)
            if fb_tp == 'Texte' or fb_cp:
                result.append({
                    'type_portee': fb_tp,
                    'code_portee': fb_cp,
                    'connecteur': None,
                })
    return result


def normalize_portees_parentes(raw_items: Any) -> list[dict[str, str]]:
    items_raw = raw_items
    if isinstance(items_raw, str):
        try:
            items_raw = json.loads(items_raw)
        except json.JSONDecodeError:
            items_raw = []
    if not isinstance(items_raw, list):
        items_raw = []

    result: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for item in items_raw:
        if not isinstance(item, dict):
            continue
        tp = clean_str(item.get('type_portee'), 50)
        if tp not in VALID_TYPES_PORTEE:
            continue
        cp = clean_str(item.get('code_portee'), 250)
        if not cp:
            continue
        pair = (tp, cp)
        if pair in seen:
            continue
        seen.add(pair)
        result.append({'type_portee': tp, 'code_portee': cp})
    return result


def normalize_attributs(raw_attributs: Any) -> list[dict[str, Any]]:
    items_raw = raw_attributs
    if isinstance(items_raw, str):
        try:
            items_raw = json.loads(items_raw)
        except json.JSONDecodeError:
            items_raw = []
    if not isinstance(items_raw, list):
        items_raw = []

    result: list[dict[str, Any]] = []
    seen_codes: set[str] = set()
    for item in items_raw:
        if not isinstance(item, dict):
            continue
        code = clean_str(item.get('code'), 100)
        if code and code in seen_codes:
            continue
        if code:
            seen_codes.add(code)
        conn_val = None if len(result) == 0 else normalize_connector(item.get('connecteur'), default='ET')
        entry = {
            'attribut': clean_str(item.get('attribut'), 150),
            'code': code,
            'valeur': clean_str(item.get('valeur'), 250),
            'type': clean_str(item.get('type'), 50) or 'transversal',
            'connecteur': conn_val,
        }
        result.append(entry)
    return result

ZONE_SELECT_SQL = """
    SELECT z.id_zone, z.nom_zone, z.description,
           ST_AsGeoJSON(z.geom) AS geom,
           CASE WHEN z.geom IS NOT NULL
                THEN ROUND((ST_Area(z.geom::geography) / 10000.0)::numeric, 2)::float
                ELSE NULL END AS surface_ha,
           z.source_site_id, z.created_by_id, z.created_at, z.updated_at
    FROM t_zone z
"""


def get_stats(
    conn: psycopg.Connection,
    nb_activites_zpf: int,
) -> dict[str, int]:
    return {
        'nb_textes': conn.execute('SELECT COUNT(*) AS n FROM t_texte').fetchone()['n'],
        'nb_zones': conn.execute('SELECT COUNT(*) AS n FROM t_zone').fetchone()['n'],
        'nb_dispositions': conn.execute('SELECT COUNT(*) AS n FROM t_disposition').fetchone()['n'],
        'nb_exceptions': conn.execute(
            'SELECT COUNT(*) AS n FROM t_disposition WHERE id_disposition_parente IS NOT NULL'
        ).fetchone()['n'],
        'nb_activites_zpf': nb_activites_zpf,
    }


def get_locked_texte_ids(conn: psycopg.Connection) -> set[int]:
    rows = conn.execute(
        "SELECT id_texte FROM t_texte WHERE COALESCE(TRIM(date_validation), '') <> ''"
    ).fetchall()
    return {int(r['id_texte']) for r in rows if clean_int_or_none(r.get('id_texte')) is not None}


def _format_texte_row(
    conn: psycopg.Connection,
    row: dict[str, Any],
    full_zones: bool = False,
    site_names: dict[int, str] | None = None,
    edit_source: str | None = None,
    user: dict[str, Any] | None = None,
    site_ids: list[int] | None = None,
) -> dict[str, Any]:
    d = dict(row)
    d['permanent_temporaire'] = bool(d['permanent_temporaire'])
    d['couvre_site_entier'] = bool(d.get('couvre_site_entier', False))
    is_validated = bool((d.get('date_validation') or '').strip())
    d['is_validated'] = is_validated
    d['is_locked'] = is_validated
    d['created_at'] = iso_dt(d.get('created_at'))
    d['updated_at'] = iso_dt(d.get('updated_at'))

    resolved_sids: list[int] = []
    if site_ids is not None:
        for s in site_ids:
            cs = clean_int_or_none(s)
            if cs is not None and cs not in resolved_sids:
                resolved_sids.append(cs)
    sid = clean_int_or_none(d.get('id_site'))
    if sid is not None and sid not in resolved_sids:
        resolved_sids.insert(0, sid)
    d['site_ids'] = resolved_sids
    d['id_site'] = resolved_sids[0] if resolved_sids else None
    names_map = site_names or {}
    d['sites'] = [
        {'id_site': s, 'nom_site': names_map.get(s) or f'Site #{s}'}
        for s in resolved_sids
    ]
    d['nom_site'] = (
        ', '.join(names_map.get(s, '') for s in resolved_sids if names_map.get(s))
        if resolved_sids
        else ''
    )

    is_creator = access.is_texte_creator(user, d) if user is not None else False
    if edit_source is not None:
        can_edit = bool(edit_source) or is_creator
        d['can_edit'] = can_edit
        d['edit_source'] = edit_source or ('owner' if is_creator else '')
        d['is_referent'] = can_edit
        d['is_creator'] = is_creator
    if full_zones:
        z_rows = conn.execute(
            """
            SELECT z.id_zone, z.nom_zone, z.description,
                   ST_AsGeoJSON(z.geom) AS geom,
                   CASE WHEN z.geom IS NOT NULL
                        THEN ROUND((ST_Area(z.geom::geography) / 10000.0)::numeric, 2)::float
                        ELSE NULL END AS surface_ha,
                   z.source_site_id, z.created_by_id, z.created_at, z.updated_at
            FROM t_zone z
            JOIN cor_texte_zone tz ON tz.id_zone = z.id_zone
            WHERE tz.id_texte = %s
            ORDER BY z.nom_zone
            """,
            (d['id_texte'],),
        ).fetchall()
        d['zones'] = [serialize_zone(conn, z) for z in z_rows]
    else:
        z_rows = conn.execute(
            """
            SELECT z.id_zone, z.nom_zone
            FROM t_zone z
            JOIN cor_texte_zone tz ON tz.id_zone = z.id_zone
            WHERE tz.id_texte = %s
            ORDER BY z.nom_zone
            """,
            (d['id_texte'],),
        ).fetchall()
        d['zones'] = [dict(z) for z in z_rows]
    d['zone_ids'] = [z['id_zone'] for z in z_rows]
    d['nb_zones'] = len(z_rows)
    d['nb_dispositions'] = conn.execute(
        'SELECT COUNT(*) AS n FROM t_disposition WHERE id_texte = %s',
        (d['id_texte'],),
    ).fetchone()['n']
    return d


def list_textes(
    conn: psycopg.Connection,
    edit_sources: dict[int, str] | None = None,
    has_global_write: bool = False,
    user: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    rows = conn.execute('SELECT * FROM t_texte ORDER BY id_texte DESC').fetchall()
    site_ids_map = access.get_texte_site_ids_map(conn)
    all_site_ids: set[int] = set()
    for r in rows:
        tid = int(r['id_texte'])
        for s in site_ids_map.get(tid, []):
            all_site_ids.add(s)
        sid = clean_int_or_none(r.get('id_site'))
        if sid is not None:
            all_site_ids.add(sid)
    site_names = access.get_site_names_map(conn, all_site_ids)
    items = []
    for r in rows:
        tid = int(r['id_texte'])
        if has_global_write:
            src = 'super_admin'
        elif edit_sources is not None:
            src = edit_sources.get(tid, '')
        else:
            src = None
        item = _format_texte_row(
            conn,
            r,
            site_names=site_names,
            edit_source=src,
            user=user,
            site_ids=site_ids_map.get(tid, []),
        )
        items.append(item)
    return items


def get_texte(
    conn: psycopg.Connection,
    id_texte: int,
    edit_source: str | None = None,
    user: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    row = conn.execute('SELECT * FROM t_texte WHERE id_texte = %s', (id_texte,)).fetchone()
    if not row:
        return None
    sids = access.get_texte_site_ids(conn, id_texte, row.get('id_site'))
    site_names = access.get_site_names_map(conn, set(sids)) if sids else {}
    return _format_texte_row(
        conn,
        row,
        full_zones=True,
        site_names=site_names,
        edit_source=edit_source,
        user=user,
        site_ids=sids,
    )


def serialize_zone(
    conn: psycopg.Connection,
    row: dict[str, Any],
    user: dict[str, Any] | None = None,
    scope: dict[str, Any] | None = None,
    editable_texte_ids: set[int] | None = None,
) -> dict[str, Any]:
    d = dict(row)
    d['article'] = d.get('article') or ''
    d['alinea'] = d.get('alinea') or ''
    d['id_groupe_exception'] = d.get('id_groupe_exception') or None
    d['created_at'] = iso_dt(d.get('created_at'))
    d['updated_at'] = iso_dt(d.get('updated_at'))
    geom_str = d.get('geom') or ''
    try:
        d['geom_json'] = json.loads(geom_str) if geom_str else None
    except json.JSONDecodeError:
        d['geom_json'] = None
    d['geom'] = geom_str
    t_rows = conn.execute(
        """
        SELECT t.id_texte, t.nom_reglementation, t.statut_texte, t.date_validation
        FROM t_texte t
        JOIN cor_texte_zone tz ON tz.id_texte = t.id_texte
        WHERE tz.id_zone = %s
        ORDER BY t.id_texte
        """,
        (d['id_zone'],),
    ).fetchall()
    d['texte_ids'] = [t['id_texte'] for t in t_rows]
    d['textes'] = [
        {
            'id_texte': t['id_texte'],
            'nom_reglementation': t['nom_reglementation'],
            'statut_texte': t.get('statut_texte', ''),
        }
        for t in t_rows
    ]
    d['is_locked'] = any(bool((t.get('date_validation') or '').strip()) for t in t_rows)
    d['nb_dispositions'] = conn.execute(
        'SELECT COUNT(*) AS n FROM cor_disposition_zone WHERE id_zone = %s',
        (d['id_zone'],),
    ).fetchone()['n']
    if scope is not None and user is not None:
        can_edit, can_delete = access.get_zone_edit_flags(
            conn, user, d, editable_texte_ids, scope,
        )
        d['can_edit'] = can_edit
        d['can_delete'] = can_delete
        d['is_referent'] = bool(can_edit)
    return d


def list_zones(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    user: dict[str, Any] | None = None,
    scope: dict[str, Any] | None = None,
    editable_texte_ids: set[int] | None = None,
) -> list[dict[str, Any]]:
    if id_texte is not None:
        rows = conn.execute(
            ZONE_SELECT_SQL
            + ' JOIN cor_texte_zone tz ON tz.id_zone = z.id_zone WHERE tz.id_texte = %s ORDER BY z.id_zone ASC',
            (id_texte,),
        ).fetchall()
    else:
        rows = conn.execute(ZONE_SELECT_SQL + ' ORDER BY z.id_zone ASC').fetchall()
    return [
        serialize_zone(
            conn,
            r,
            user=user,
            scope=scope,
            editable_texte_ids=editable_texte_ids,
        )
        for r in rows
    ]


def get_zone(
    conn: psycopg.Connection,
    id_zone: int,
    user: dict[str, Any] | None = None,
    scope: dict[str, Any] | None = None,
    editable_texte_ids: set[int] | None = None,
) -> dict[str, Any] | None:
    row = conn.execute(ZONE_SELECT_SQL + ' WHERE z.id_zone = %s', (id_zone,)).fetchone()
    if not row:
        return None
    return serialize_zone(
        conn,
        row,
        user=user,
        scope=scope,
        editable_texte_ids=editable_texte_ids,
    )


def serialize_disposition(
    conn: psycopg.Connection,
    row: dict[str, Any],
    editable_texte_ids: set[int] | None = None,
    has_global_write: bool | None = None,
    locked_texte_ids: set[int] | None = None,
) -> dict[str, Any]:
    d = dict(row)
    d['article'] = d.get('article') or ''
    d['alinea'] = d.get('alinea') or ''
    d['id_groupe_exception'] = d.get('id_groupe_exception') or None
    d['portees_parentes'] = (
        normalize_portees_parentes(d.get('portees_parentes'))
        if d.get('id_disposition_parente') is not None
        else []
    )
    d['created_at'] = iso_dt(d.get('created_at'))
    d['updated_at'] = iso_dt(d.get('updated_at'))
    d['portees'] = normalize_portees(
        d.get('portees'),
        fallback_type=str(d.get('type_portee') or ''),
        fallback_code=str(d.get('code_portee') or ''),
    )
    if d['portees']:
        d['type_portee'] = d['portees'][0]['type_portee']
        d['code_portee'] = d['portees'][0]['code_portee']
    else:
        d['type_portee'] = ''
        d['code_portee'] = ''
    d['attributs'] = normalize_attributs(d.get('attributs'))
    z_rows = conn.execute(
        """
        SELECT z.id_zone, z.nom_zone
        FROM t_zone z
        JOIN cor_disposition_zone dz ON dz.id_zone = z.id_zone
        WHERE dz.id_disposition = %s
        ORDER BY z.nom_zone
        """,
        (d['id_disposition'],),
    ).fetchall()
    d['zone_ids'] = [z['id_zone'] for z in z_rows]
    d['zones'] = [dict(z) for z in z_rows]
    d['id_zone'] = z_rows[0]['id_zone'] if len(z_rows) == 1 else None
    if has_global_write is True:
        d['can_edit'] = True
    elif editable_texte_ids is not None:
        d['can_edit'] = int(d['id_texte']) in editable_texte_ids
    if locked_texte_ids is not None:
        d['is_locked'] = int(d['id_texte']) in locked_texte_ids
    else:
        t_row = conn.execute(
            'SELECT date_validation FROM t_texte WHERE id_texte = %s',
            (int(d['id_texte']),),
        ).fetchone()
        d['is_locked'] = bool(t_row and (t_row.get('date_validation') or '').strip())
    return d


def list_dispositions(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    id_zone: int | None = None,
    type_portee: str = '',
    regime: str = '',
    query: str = '',
    editable_texte_ids: set[int] | None = None,
    has_global_write: bool | None = None,
) -> list[dict[str, Any]]:
    sql = 'SELECT d.* FROM t_disposition d'
    params: list[Any] = []
    wheres: list[str] = []

    if id_zone is not None:
        wheres.append(
            'EXISTS (SELECT 1 FROM cor_disposition_zone dz '
            'WHERE dz.id_disposition = d.id_disposition AND dz.id_zone = %s)'
        )
        params.append(id_zone)
    if id_texte is not None:
        wheres.append('d.id_texte = %s')
        params.append(id_texte)
    if type_portee:
        if type_portee == 'Qualificatif':
            wheres.append(
                "(d.type_portee = %s OR EXISTS ("
                "SELECT 1 FROM jsonb_array_elements(COALESCE(d.portees, '[]'::jsonb)) elem "
                "WHERE elem->>'type_portee' = %s) "
                "OR jsonb_array_length(COALESCE(d.attributs, '[]'::jsonb)) > 0)"
            )
            params.extend([type_portee, type_portee])
        else:
            wheres.append(
                "(d.type_portee = %s OR EXISTS ("
                "SELECT 1 FROM jsonb_array_elements(COALESCE(d.portees, '[]'::jsonb)) elem "
                "WHERE elem->>'type_portee' = %s))"
            )
            params.extend([type_portee, type_portee])
    if regime:
        wheres.append('d.regime = %s')
        params.append(regime)
    if query:
        norm_q = search_index.normalize_search_text(query)
        tsquery_expr = search_index.build_pg_tsquery_expr(query)
        matched_codes = search_index.find_matching_referentiel_codes(query)

        q_clauses: list[str] = []
        if tsquery_expr:
            q_clauses.append(
                'f_disposition_search_vector('
                'd.code_portee, d.portees, d.attributs, d.verbatim, '
                'd.article, d.alinea, d.condition_temporelle, '
                'd.condition_quantitative, d.condition_autre'
                ") @@ to_tsquery('pg_catalog.french'::regconfig, %s)"
            )
            params.append(tsquery_expr)

        like_val = f'%{norm_q or query.lower()}%'
        q_clauses.append(
            'f_unaccent_text('
            "COALESCE(d.code_portee, '') || ' ' || COALESCE(d.portees::text, '') || ' ' || "
            "COALESCE(d.attributs::text, '') || ' ' || COALESCE(d.verbatim, '') || ' ' || "
            "COALESCE(d.article, '') || ' ' || COALESCE(d.alinea, '') || ' ' || "
            "COALESCE(d.condition_temporelle, '') || ' ' || COALESCE(d.condition_quantitative, '') || ' ' || "
            "COALESCE(d.condition_autre, '')"
            ') LIKE %s'
        )
        params.append(like_val)

        if matched_codes:
            q_clauses.append(
                '(d.code_portee = ANY(%s) '
                "OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(d.portees, '[]'::jsonb)) elem "
                "WHERE elem->>'code_portee' = ANY(%s)) "
                "OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(d.attributs, '[]'::jsonb)) attr "
                "WHERE attr->>'code' = ANY(%s)))"
            )
            params.extend([matched_codes, matched_codes, matched_codes])

        wheres.append('(' + ' OR '.join(q_clauses) + ')')

    if wheres:
        sql += ' WHERE ' + ' AND '.join(wheres)
    sql += (
        ' ORDER BY COALESCE(d.id_disposition_parente, d.id_disposition) ASC, '
        '(d.id_disposition_parente IS NOT NULL) ASC, d.id_disposition ASC'
    )

    rows = conn.execute(sql, params).fetchall()
    locked_tids = get_locked_texte_ids(conn)
    return [
        serialize_disposition(
            conn,
            r,
            editable_texte_ids=editable_texte_ids,
            has_global_write=has_global_write,
            locked_texte_ids=locked_tids,
        )
        for r in rows
    ]


def export_all_tables(conn: psycopg.Connection, id_texte: int | None = None) -> dict[str, Any]:
    if id_texte is not None:
        texte_rows = conn.execute(
            'SELECT * FROM t_texte WHERE id_texte = %s ORDER BY id_texte',
            (id_texte,),
        ).fetchall()
        zone_rows = conn.execute(
            ZONE_SELECT_SQL
            + ' JOIN cor_texte_zone tz ON tz.id_zone = z.id_zone WHERE tz.id_texte = %s ORDER BY z.id_zone',
            (id_texte,),
        ).fetchall()
        cor_tz = conn.execute(
            'SELECT * FROM cor_texte_zone WHERE id_texte = %s ORDER BY id_texte, id_zone',
            (id_texte,),
        ).fetchall()
        disp_rows = conn.execute(
            'SELECT * FROM t_disposition WHERE id_texte = %s ORDER BY id_disposition',
            (id_texte,),
        ).fetchall()
        cor_dz = conn.execute(
            'SELECT dz.* FROM cor_disposition_zone dz '
            'JOIN t_disposition d ON d.id_disposition = dz.id_disposition '
            'WHERE d.id_texte = %s ORDER BY dz.id_disposition, dz.id_zone',
            (id_texte,),
        ).fetchall()
    else:
        texte_rows = conn.execute('SELECT * FROM t_texte ORDER BY id_texte').fetchall()
        zone_rows = conn.execute(ZONE_SELECT_SQL + ' ORDER BY z.id_zone').fetchall()
        cor_tz = conn.execute('SELECT * FROM cor_texte_zone ORDER BY id_texte, id_zone').fetchall()
        disp_rows = conn.execute('SELECT * FROM t_disposition ORDER BY id_disposition').fetchall()
        cor_dz = conn.execute('SELECT * FROM cor_disposition_zone ORDER BY id_disposition, id_zone').fetchall()

    site_ids_map = access.get_texte_site_ids_map(conn, [int(r['id_texte']) for r in texte_rows])
    textes = []
    for r in texte_rows:
        d = dict(r)
        tid = int(d['id_texte'])
        sids = list(site_ids_map.get(tid, []))
        sid = clean_int_or_none(d.get('id_site'))
        if sid is not None and sid not in sids:
            sids.insert(0, sid)
        d['site_ids'] = sids
        d['couvre_site_entier'] = bool(d.get('couvre_site_entier', False))
        d['created_at'] = iso_dt(d.get('created_at'))
        d['updated_at'] = iso_dt(d.get('updated_at'))
        textes.append(d)

    zones = []
    for r in zone_rows:
        d = dict(r)
        d['created_at'] = iso_dt(d.get('created_at'))
        d['updated_at'] = iso_dt(d.get('updated_at'))
        zones.append(d)

    disps = []
    for r in disp_rows:
        d = dict(r)
        d['article'] = d.get('article') or ''
        d['alinea'] = d.get('alinea') or ''
        d['id_groupe_exception'] = d.get('id_groupe_exception') or None
        d['portees_parentes'] = (
            normalize_portees_parentes(d.get('portees_parentes'))
            if d.get('id_disposition_parente') is not None
            else []
        )
        d['portees'] = normalize_portees(
            d.get('portees'),
            fallback_type=str(d.get('type_portee') or ''),
            fallback_code=str(d.get('code_portee') or ''),
        )
        if d['portees']:
            d['type_portee'] = d['portees'][0]['type_portee']
            d['code_portee'] = d['portees'][0]['code_portee']
        else:
            d['type_portee'] = ''
            d['code_portee'] = ''
        d['attributs'] = normalize_attributs(d.get('attributs'))
        d['created_at'] = iso_dt(d.get('created_at'))
        d['updated_at'] = iso_dt(d.get('updated_at'))
        disps.append(d)

    return {
        '1_Texte': textes,
        '2_Zone': zones,
        '3_Cor_Zone_Texte': [dict(r) for r in cor_tz],
        '4_Dispositions': disps,
        '5_Cor_Zone_Disposition': [dict(r) for r in cor_dz],
    }
