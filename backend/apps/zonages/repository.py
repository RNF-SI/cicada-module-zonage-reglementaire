"""
Requêtes SQL et sérialisation des 5 tables du MCD Zonages réglementaires.
"""
from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    import psycopg

from apps.core.db import iso_dt

ZONE_SELECT_SQL = """
    SELECT z.id_zone, z.nom_zone, z.description,
           ST_AsGeoJSON(z.geom) AS geom,
           CASE WHEN z.geom IS NOT NULL
                THEN ROUND((ST_Area(z.geom::geography) / 10000.0)::numeric, 2)::float
                ELSE NULL END AS surface_ha,
           z.created_by_id, z.created_at, z.updated_at
    FROM t_zone z
"""


def get_stats(
    conn: psycopg.Connection,
    nb_activites_zpf: int,
    accessible_texte_ids: set[int] | None = None,
    user_id: int | None = None,
) -> dict[str, int]:
    if accessible_texte_ids is None:
        return {
            'nb_textes': conn.execute('SELECT COUNT(*) AS n FROM t_texte').fetchone()['n'],
            'nb_zones': conn.execute('SELECT COUNT(*) AS n FROM t_zone').fetchone()['n'],
            'nb_dispositions': conn.execute('SELECT COUNT(*) AS n FROM t_disposition').fetchone()['n'],
            'nb_exceptions': conn.execute(
                'SELECT COUNT(*) AS n FROM t_disposition WHERE id_disposition_parente IS NOT NULL'
            ).fetchone()['n'],
            'nb_activites_zpf': nb_activites_zpf,
        }

    tids = sorted(accessible_texte_ids)
    nb_textes = len(tids)
    if tids:
        nb_dispositions = conn.execute(
            'SELECT COUNT(*) AS n FROM t_disposition WHERE id_texte = ANY(%s)',
            (tids,),
        ).fetchone()['n']
        nb_exceptions = conn.execute(
            'SELECT COUNT(*) AS n FROM t_disposition '
            'WHERE id_texte = ANY(%s) AND id_disposition_parente IS NOT NULL',
            (tids,),
        ).fetchone()['n']
        if user_id is not None:
            nb_zones = conn.execute(
                """
                SELECT COUNT(DISTINCT z.id_zone) AS n
                FROM t_zone z
                WHERE EXISTS (
                    SELECT 1 FROM cor_texte_zone tz
                    WHERE tz.id_zone = z.id_zone AND tz.id_texte = ANY(%s)
                ) OR (
                    z.created_by_id = %s
                    AND NOT EXISTS (SELECT 1 FROM cor_texte_zone tz2 WHERE tz2.id_zone = z.id_zone)
                )
                """,
                (tids, user_id),
            ).fetchone()['n']
        else:
            nb_zones = conn.execute(
                'SELECT COUNT(DISTINCT id_zone) AS n FROM cor_texte_zone WHERE id_texte = ANY(%s)',
                (tids,),
            ).fetchone()['n']
    else:
        nb_dispositions = 0
        nb_exceptions = 0
        if user_id is not None:
            nb_zones = conn.execute(
                """
                SELECT COUNT(*) AS n FROM t_zone z
                WHERE z.created_by_id = %s
                  AND NOT EXISTS (SELECT 1 FROM cor_texte_zone tz WHERE tz.id_zone = z.id_zone)
                """,
                (user_id,),
            ).fetchone()['n']
        else:
            nb_zones = 0

    return {
        'nb_textes': nb_textes,
        'nb_zones': nb_zones,
        'nb_dispositions': nb_dispositions,
        'nb_exceptions': nb_exceptions,
        'nb_activites_zpf': nb_activites_zpf,
    }


def _format_texte_row(
    conn: psycopg.Connection,
    row: dict[str, Any],
    full_zones: bool = False,
) -> dict[str, Any]:
    d = dict(row)
    d['permanent_temporaire'] = bool(d['permanent_temporaire'])
    d['created_at'] = iso_dt(d.get('created_at'))
    d['updated_at'] = iso_dt(d.get('updated_at'))
    if full_zones:
        z_rows = conn.execute(
            """
            SELECT z.id_zone, z.nom_zone, z.description,
                   ST_AsGeoJSON(z.geom) AS geom,
                   CASE WHEN z.geom IS NOT NULL
                        THEN ROUND((ST_Area(z.geom::geography) / 10000.0)::numeric, 2)::float
                        ELSE NULL END AS surface_ha,
                   z.created_at, z.updated_at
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
    accessible_texte_ids: set[int] | None = None,
    access_sources: dict[int, str] | None = None,
) -> list[dict[str, Any]]:
    if accessible_texte_ids is None:
        rows = conn.execute('SELECT * FROM t_texte ORDER BY id_texte DESC').fetchall()
    else:
        if not accessible_texte_ids:
            return []
        rows = conn.execute(
            'SELECT * FROM t_texte WHERE id_texte = ANY(%s) ORDER BY id_texte DESC',
            (sorted(accessible_texte_ids),),
        ).fetchall()
    items = []
    for r in rows:
        item = _format_texte_row(conn, r)
        if accessible_texte_ids is None:
            item['access_source'] = 'admin'
        elif access_sources:
            item['access_source'] = access_sources.get(int(item['id_texte']), 'granted')
        items.append(item)
    return items


def get_texte(conn: psycopg.Connection, id_texte: int) -> dict[str, Any] | None:
    row = conn.execute('SELECT * FROM t_texte WHERE id_texte = %s', (id_texte,)).fetchone()
    if not row:
        return None
    return _format_texte_row(conn, row, full_zones=True)


def serialize_zone(
    conn: psycopg.Connection,
    row: dict[str, Any],
    accessible_texte_ids: set[int] | None = None,
) -> dict[str, Any]:
    d = dict(row)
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
        SELECT t.id_texte, t.nom_reglementation, t.statut_texte
        FROM t_texte t
        JOIN cor_texte_zone tz ON tz.id_texte = t.id_texte
        WHERE tz.id_zone = %s
        ORDER BY t.id_texte
        """,
        (d['id_zone'],),
    ).fetchall()
    if accessible_texte_ids is not None:
        t_rows = [t for t in t_rows if int(t['id_texte']) in accessible_texte_ids]
    d['texte_ids'] = [t['id_texte'] for t in t_rows]
    d['textes'] = [dict(t) for t in t_rows]
    if accessible_texte_ids is None:
        d['nb_dispositions'] = conn.execute(
            'SELECT COUNT(*) AS n FROM cor_disposition_zone WHERE id_zone = %s',
            (d['id_zone'],),
        ).fetchone()['n']
    elif accessible_texte_ids:
        d['nb_dispositions'] = conn.execute(
            """
            SELECT COUNT(*) AS n
            FROM cor_disposition_zone dz
            JOIN t_disposition disp ON disp.id_disposition = dz.id_disposition
            WHERE dz.id_zone = %s AND disp.id_texte = ANY(%s)
            """,
            (d['id_zone'], sorted(accessible_texte_ids)),
        ).fetchone()['n']
    else:
        d['nb_dispositions'] = 0
    return d


def list_zones(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    accessible_texte_ids: set[int] | None = None,
    user_id: int | None = None,
) -> list[dict[str, Any]]:
    if id_texte is not None:
        if accessible_texte_ids is not None and int(id_texte) not in accessible_texte_ids:
            return []
        rows = conn.execute(
            ZONE_SELECT_SQL
            + ' JOIN cor_texte_zone tz ON tz.id_zone = z.id_zone WHERE tz.id_texte = %s ORDER BY z.id_zone ASC',
            (id_texte,),
        ).fetchall()
    elif accessible_texte_ids is None:
        rows = conn.execute(ZONE_SELECT_SQL + ' ORDER BY z.id_zone ASC').fetchall()
    else:
        tids = sorted(accessible_texte_ids)
        if tids and user_id is not None:
            rows = conn.execute(
                ZONE_SELECT_SQL
                + """
                WHERE EXISTS (
                    SELECT 1 FROM cor_texte_zone tz
                    WHERE tz.id_zone = z.id_zone AND tz.id_texte = ANY(%s)
                ) OR (
                    z.created_by_id = %s
                    AND NOT EXISTS (SELECT 1 FROM cor_texte_zone tz2 WHERE tz2.id_zone = z.id_zone)
                )
                ORDER BY z.id_zone ASC
                """,
                (tids, user_id),
            ).fetchall()
        elif tids:
            rows = conn.execute(
                ZONE_SELECT_SQL
                + """
                WHERE EXISTS (
                    SELECT 1 FROM cor_texte_zone tz
                    WHERE tz.id_zone = z.id_zone AND tz.id_texte = ANY(%s)
                )
                ORDER BY z.id_zone ASC
                """,
                (tids,),
            ).fetchall()
        elif user_id is not None:
            rows = conn.execute(
                ZONE_SELECT_SQL
                + """
                WHERE z.created_by_id = %s
                  AND NOT EXISTS (SELECT 1 FROM cor_texte_zone tz2 WHERE tz2.id_zone = z.id_zone)
                ORDER BY z.id_zone ASC
                """,
                (user_id,),
            ).fetchall()
        else:
            rows = []
    return [serialize_zone(conn, r, accessible_texte_ids=accessible_texte_ids) for r in rows]


def get_zone(
    conn: psycopg.Connection,
    id_zone: int,
    accessible_texte_ids: set[int] | None = None,
) -> dict[str, Any] | None:
    row = conn.execute(ZONE_SELECT_SQL + ' WHERE z.id_zone = %s', (id_zone,)).fetchone()
    return serialize_zone(conn, row, accessible_texte_ids=accessible_texte_ids) if row else None


def serialize_disposition(conn: psycopg.Connection, row: dict[str, Any]) -> dict[str, Any]:
    d = dict(row)
    d['created_at'] = iso_dt(d.get('created_at'))
    d['updated_at'] = iso_dt(d.get('updated_at'))
    if isinstance(d.get('attributs'), str):
        try:
            d['attributs'] = json.loads(d['attributs'])
        except json.JSONDecodeError:
            d['attributs'] = []
    elif d.get('attributs') is None:
        d['attributs'] = []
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
    return d


def list_dispositions(
    conn: psycopg.Connection,
    id_texte: int | None = None,
    id_zone: int | None = None,
    type_portee: str = '',
    regime: str = '',
    query: str = '',
    accessible_texte_ids: set[int] | None = None,
) -> list[dict[str, Any]]:
    if accessible_texte_ids is not None:
        if not accessible_texte_ids:
            return []
        if id_texte is not None and int(id_texte) not in accessible_texte_ids:
            return []

    sql = 'SELECT d.* FROM t_disposition d'
    params: list[Any] = []
    wheres: list[str] = []

    if accessible_texte_ids is not None:
        wheres.append('d.id_texte = ANY(%s)')
        params.append(sorted(accessible_texte_ids))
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
        wheres.append('d.type_portee = %s')
        params.append(type_portee)
    if regime:
        wheres.append('d.regime = %s')
        params.append(regime)
    if query:
        like = f'%{query}%'
        wheres.append(
            '(d.code_portee ILIKE %s OR d.verbatim ILIKE %s '
            'OR d.article ILIKE %s OR d.condition_autre ILIKE %s '
            'OR d.condition_temporelle ILIKE %s)'
        )
        params.extend([like, like, like, like, like])

    if wheres:
        sql += ' WHERE ' + ' AND '.join(wheres)
    sql += (
        ' ORDER BY COALESCE(d.id_disposition_parente, d.id_disposition) ASC, '
        '(d.id_disposition_parente IS NOT NULL) ASC, d.id_disposition ASC'
    )

    rows = conn.execute(sql, params).fetchall()
    return [serialize_disposition(conn, r) for r in rows]


def export_all_tables(
    conn: psycopg.Connection,
    accessible_texte_ids: set[int] | None = None,
    user_id: int | None = None,
) -> dict[str, Any]:
    if accessible_texte_ids is None:
        texte_rows = conn.execute('SELECT * FROM t_texte ORDER BY id_texte').fetchall()
        zone_rows = conn.execute(ZONE_SELECT_SQL + ' ORDER BY z.id_zone').fetchall()
        cor_tz = conn.execute('SELECT * FROM cor_texte_zone ORDER BY id_texte, id_zone').fetchall()
        disp_rows = conn.execute('SELECT * FROM t_disposition ORDER BY id_disposition').fetchall()
        cor_dz = conn.execute('SELECT * FROM cor_disposition_zone ORDER BY id_disposition, id_zone').fetchall()
    else:
        tids = sorted(accessible_texte_ids)
        if tids:
            texte_rows = conn.execute(
                'SELECT * FROM t_texte WHERE id_texte = ANY(%s) ORDER BY id_texte',
                (tids,),
            ).fetchall()
            cor_tz = conn.execute(
                'SELECT * FROM cor_texte_zone WHERE id_texte = ANY(%s) ORDER BY id_texte, id_zone',
                (tids,),
            ).fetchall()
            disp_rows = conn.execute(
                'SELECT * FROM t_disposition WHERE id_texte = ANY(%s) ORDER BY id_disposition',
                (tids,),
            ).fetchall()
        else:
            texte_rows = []
            cor_tz = []
            disp_rows = []

        zone_ids = {int(r['id_zone']) for r in cor_tz}
        if zone_ids or user_id is not None:
            all_z = list_zones(conn, accessible_texte_ids=accessible_texte_ids, user_id=user_id)
            allowed_zids = sorted({int(z['id_zone']) for z in all_z} | zone_ids)
            zone_rows = (
                conn.execute(
                    ZONE_SELECT_SQL + ' WHERE z.id_zone = ANY(%s) ORDER BY z.id_zone',
                    (allowed_zids,),
                ).fetchall()
                if allowed_zids
                else []
            )
        else:
            zone_rows = []

        disp_ids = sorted({int(d['id_disposition']) for d in disp_rows})
        cor_dz = (
            conn.execute(
                'SELECT * FROM cor_disposition_zone WHERE id_disposition = ANY(%s) ORDER BY id_disposition, id_zone',
                (disp_ids,),
            ).fetchall()
            if disp_ids
            else []
        )

    textes = []
    for r in texte_rows:
        d = dict(r)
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
        d['created_at'] = iso_dt(d.get('created_at'))
        d['updated_at'] = iso_dt(d.get('updated_at'))
        disps.append(d)

    return {
        '1_Texte': textes,
        '2_Zone': zones,
        '3_Texte_Zone': [dict(r) for r in cor_tz],
        '4_Disposition': disps,
        '5_Disposition_Zone': [dict(r) for r in cor_dz],
    }
