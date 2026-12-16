"""
Contrôle d'accès en lecture publique et en écriture par rôle réglementaire,
adossé au circuit natif de validation CICADA (`ValidationRequest`).

Principe :
- Lecture publique : tous les utilisateurs connectés peuvent consulter tous les
  textes réglementaires, zones, dispositions, pièces jointes et exports.
- Écriture contrôlée (cohérente avec « Mes sites »), sans aucune table locale ni
  modification du noyau CICADA :
    • `super_admin` : édition globale (tous les textes, zones et dispositions).
    • Référent OG natif CICADA (`admin_og`) : édition sur tous les sites de son
      organisme (`referentiels.cor_ep_og`).
    • Référent site natif CICADA (« Mes sites », si exposé par `/bridge/sites/`) :
      édition sur le(s) site(s) dont l'utilisateur est référent.
    • Référent OG réglementaire (rôle propre au module, certifié via
      `/_cicada/resources/role_og:<id_organisme>` et validé dans CICADA) :
      édition sur tous les sites de cet organisme, uniquement dans ce module.
    • Référent site réglementaire (rôle propre au module, certifié via
      `/_cicada/resources/role_site:<id_site>` et validé dans CICADA) :
      édition sur ce site, uniquement dans ce module.
    • Autres utilisateurs : lecture seule.
- Les demandes de rôles réglementaires passent par le circuit natif CICADA
  (`postMessage` -> modale CICADA -> `POST /api/validations/request_module_access/`)
  et remontent dans « Mes demandes » et « Administration › Validations ».
"""
from __future__ import annotations

import json
import re
import threading
import time
from collections.abc import Mapping
from typing import Any

from apps.core import bridge
from apps.core.http_utils import clean_int_or_none, clean_str
from config import settings

ROLE_LABELS: dict[str, str] = {
    'super_admin': 'Super administrateur',
    'redacteur_principal': 'Rédacteur général',
    'admin_og': "Référent d'organisme gestionnaire",
    'utilisateur': 'Utilisateur',
    'redacteur': 'Rédacteur externe',
}

GLOBAL_WRITE_ROLES = frozenset({'super_admin'})
SITE_REFERENT_ROLE_VALUES = frozenset({'referent', 'referent_site', 'admin', 'admin_og', 'referent_og'})

RE_ROLE_OG_RESOURCE = re.compile(r'^role_og:(\d+)$')
RE_ROLE_SITE_RESOURCE = re.compile(r'^role_site:(\d+)$')

_ID_CACHE_LOCK = threading.Lock()
_ID_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_ID_CACHE_TTL_S = 30.0
_ID_CACHE_MAX = 64

# Micro-cache mémoire très court (5 s) pour absorber les rafales parallèles au chargement
# de la page sans relâcher la fraîcheur des révocations/validations de droits.
_ACCESS_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_ACCESS_CACHE_TTL_S = 5.0
_ACCESS_CACHE_MAX = 64


def clear_user_cache() -> None:
    """Vide les caches mémoire (identité/sites + micro-cache droits) résolus via le pont CICADA."""
    with _ID_CACHE_LOCK:
        _ID_CACHE.clear()
        _ACCESS_CACHE.clear()


def _header(headers: Mapping[str, Any], name: str) -> str:
    val = headers.get(name)
    if val is None:
        lower = name.lower()
        for k, v in headers.items():
            if str(k).lower() == lower:
                val = v
                break
    return str(val or '').strip()


def _parse_csv_ints(raw: str) -> set[int]:
    out: set[int] = set()
    for part in (raw or '').split(','):
        val = clean_int_or_none(part.strip())
        if val is not None:
            out.add(val)
    return out


def _parse_role_og_id(resource_id: str) -> int | None:
    m = RE_ROLE_OG_RESOURCE.match((resource_id or '').strip())
    return int(m.group(1)) if m else None


def _parse_role_site_id(resource_id: str) -> int | None:
    m = RE_ROLE_SITE_RESOURCE.match((resource_id or '').strip())
    return int(m.group(1)) if m else None


def _extract_referent_site_ids(me: dict[str, Any], site_items: list[dict[str, Any]]) -> set[int]:
    """
    Extrait les `id_site` sur lesquels l'utilisateur est référent dans « Mes sites »
    depuis la réponse de `/api/modules/bridge/me/` et `/api/modules/bridge/sites/`.
    """
    ref_ids: set[int] = set()

    for key in ('referent_site_ids', 'sites_referent'):
        raw_list = me.get(key)
        if isinstance(raw_list, list):
            for entry in raw_list:
                sid = (
                    clean_int_or_none(entry.get('id_site'))
                    if isinstance(entry, dict)
                    else clean_int_or_none(entry)
                )
                if sid is not None:
                    ref_ids.add(sid)

    for item in site_items:
        if not isinstance(item, dict):
            continue
        sid = clean_int_or_none(item.get('id_site'))
        if sid is None:
            continue
        role_val = str(
            item.get('user_role') or item.get('role') or item.get('site_role') or ''
        ).strip().lower()
        if (
            item.get('is_referent') is True
            or item.get('referent') is True
            or item.get('can_edit') is True
            or role_val in SITE_REFERENT_ROLE_VALUES
        ):
            ref_ids.add(sid)

    return ref_ids


def _fetch_bridge_identity_cached(token: str) -> dict[str, Any]:
    now = time.monotonic()
    with _ID_CACHE_LOCK:
        cached = _ID_CACHE.get(token)
        if cached and (now - cached[0]) < _ID_CACHE_TTL_S:
            return cached[1]

    me_res = bridge.fetch_cicada_bridge(token, 'me')
    if not (
        me_res.get('available')
        and isinstance(me_res.get('raw'), dict)
        and isinstance(me_res['raw'].get('user'), dict)
    ):
        return {}

    user_data = dict(me_res['raw']['user'])
    site_ids: set[int] = set()
    site_items: list[dict[str, Any]] = []
    if user_data.get('role_level') not in GLOBAL_WRITE_ROLES:
        sites_res = bridge.fetch_cicada_bridge(token, 'sites', 'geom=0')
        if sites_res.get('available'):
            site_items = [it for it in sites_res.get('items', []) if isinstance(it, dict)]
            for item in site_items:
                sid = clean_int_or_none(item.get('id_site'))
                if sid is not None:
                    site_ids.add(sid)

    referent_site_ids = _extract_referent_site_ids(user_data, site_items)

    bundle = {
        'user': user_data,
        'site_ids': frozenset(site_ids),
        'referent_site_ids': frozenset(referent_site_ids),
    }
    with _ID_CACHE_LOCK:
        if len(_ID_CACHE) >= _ID_CACHE_MAX:
            expired = [k for k, (ts, _) in _ID_CACHE.items() if (now - ts) >= _ID_CACHE_TTL_S]
            for k in expired:
                _ID_CACHE.pop(k, None)
            if len(_ID_CACHE) >= _ID_CACHE_MAX:
                _ID_CACHE.clear()
        _ID_CACHE[token] = (now, bundle)
    return bundle


def _fetch_bridge_access_cached(token: str) -> dict[str, Any]:
    """Interroge `/api/modules/bridge/access/` avec un micro-cache mémoire de 5 s (réponses valides uniquement)."""
    if not token:
        return {'available': False}
    now = time.monotonic()
    with _ID_CACHE_LOCK:
        cached = _ACCESS_CACHE.get(token)
        if cached and (now - cached[0]) < _ACCESS_CACHE_TTL_S:
            return cached[1]

    res = bridge.fetch_cicada_bridge(token, 'access')
    if not (res.get('available') and isinstance(res.get('raw'), dict)):
        return res

    with _ID_CACHE_LOCK:
        if len(_ACCESS_CACHE) >= _ACCESS_CACHE_MAX:
            expired = [k for k, (ts, _) in _ACCESS_CACHE.items() if (now - ts) >= _ACCESS_CACHE_TTL_S]
            for k in expired:
                _ACCESS_CACHE.pop(k, None)
            if len(_ACCESS_CACHE) >= _ACCESS_CACHE_MAX:
                _ACCESS_CACHE.clear()
        _ACCESS_CACHE[token] = (now, res)
    return res


def _index_cicada_role_requests(
    items: list[dict[str, Any]],
) -> tuple[set[int], set[int], dict[int, dict[str, Any]], dict[int, dict[str, Any]]]:
    """
    Extrait depuis `/api/modules/bridge/access/` :
    - les `id_organisme` ayant une demande `role_og:<id>` approuvée
    - les `id_site` ayant une demande `role_site:<id>` approuvée
    - la dernière demande par `id_organisme` et par `id_site` (items triés du plus récent au plus ancien).
    """
    approved_ogs: set[int] = set()
    approved_sites: set[int] = set()
    latest_by_og: dict[int, dict[str, Any]] = {}
    latest_by_site: dict[int, dict[str, Any]] = {}

    for item in items:
        if not isinstance(item, dict):
            continue
        res_id = str(item.get('resource_id') or '').strip()
        oid = _parse_role_og_id(res_id)
        if oid is not None:
            if item.get('status') == 'approved':
                approved_ogs.add(oid)
            if oid not in latest_by_og:
                latest_by_og[oid] = dict(item)
            continue

        sid = _parse_role_site_id(res_id)
        if sid is not None:
            if item.get('status') == 'approved':
                approved_sites.add(sid)
            if sid not in latest_by_site:
                latest_by_site[sid] = dict(item)

    return approved_ogs, approved_sites, latest_by_og, latest_by_site


def resolve_user(headers: Mapping[str, Any]) -> dict[str, Any]:
    """Résout l'identité, les rôles natifs CICADA et les rôles réglementaires validés en direct."""
    hdr_uid = clean_int_or_none(_header(headers, 'X-Cicada-User-Id'))
    hdr_name = clean_str(_header(headers, 'X-Cicada-User-Name'), 200)
    token = _header(headers, 'X-Cicada-Bridge-Token')

    if settings.CICADA_CORE_API_URL:
        bundle = _fetch_bridge_identity_cached(token) if token else {}
        access_res = _fetch_bridge_access_cached(token) if token else {'available': False}
        access_raw = (
            access_res.get('raw')
            if access_res.get('available') and isinstance(access_res.get('raw'), dict)
            else {}
        )

        if bundle and bundle.get('user') and access_res.get('available') and isinstance(access_raw, dict):
            me = bundle['user']
            id_role = clean_int_or_none(me.get('id_role'))
            full_name = clean_str(me.get('full_name'), 200) or hdr_name or f'Utilisateur #{id_role}'
            role_level = clean_str(me.get('role_level'), 60)
            id_org = clean_int_or_none(me.get('id_organisme'))
            nom_org = clean_str(me.get('nom_organisme'), 250)

            requires_access = bool(access_raw.get('requires_access', False))
            approved_ogs, approved_sites, reqs_by_og, reqs_by_site = _index_cicada_role_requests(
                access_res.get('items', []),
            )

            return {
                'id_role': id_role,
                'full_name': full_name,
                'role_level': role_level,
                'role_label': ROLE_LABELS.get(role_level, role_level or 'Utilisateur'),
                'id_organisme': id_org,
                'nom_organisme': nom_org,
                'is_super_admin': role_level == 'super_admin',
                'is_org_admin': role_level == 'admin_og',
                'requires_access': requires_access,
                'has_global_access': True,
                'has_global_write': role_level in GLOBAL_WRITE_ROLES,
                'accessible_site_ids': set(bundle.get('site_ids', ())),
                'referent_site_ids': set(bundle.get('referent_site_ids', ())),
                'approved_og_ids': approved_ogs,
                'approved_site_ids': approved_sites,
                'cicada_requests_by_og': reqs_by_og,
                'cicada_requests_by_site': reqs_by_site,
                'bridge_available': True,
                'standalone': False,
            }

        # Repli fermé en écriture si le pont CICADA est indisponible (la lecture reste publique)
        return {
            'id_role': hdr_uid,
            'full_name': hdr_name or 'Utilisateur CICADA',
            'role_level': '',
            'role_label': 'Utilisateur',
            'id_organisme': None,
            'nom_organisme': '',
            'is_super_admin': False,
            'is_org_admin': False,
            'requires_access': False,
            'has_global_access': True,
            'has_global_write': False,
            'accessible_site_ids': set(),
            'referent_site_ids': set(),
            'approved_og_ids': set(),
            'approved_site_ids': set(),
            'cicada_requests_by_og': {},
            'cicada_requests_by_site': {},
            'bridge_available': False,
            'standalone': False,
        }

    # Mode développement autonome / tests unitaires (hors noyau CICADA)
    if hdr_uid is not None:
        role_level = clean_str(_header(headers, 'X-Cicada-Role-Level'), 60) or 'utilisateur'
        requires_access = _header(headers, 'X-Cicada-Requires-Access').lower() in ('1', 'true', 'yes', 'oui')
        approved_ogs = _parse_csv_ints(_header(headers, 'X-Cicada-Approved-Role-Ogs'))
        pending_ogs = _parse_csv_ints(_header(headers, 'X-Cicada-Pending-Role-Ogs'))
        approved_sites = _parse_csv_ints(_header(headers, 'X-Cicada-Approved-Role-Sites'))
        pending_sites = _parse_csv_ints(_header(headers, 'X-Cicada-Pending-Role-Sites'))
        reqs_by_og: dict[int, dict[str, Any]] = {}
        for oid in pending_ogs:
            reqs_by_og[oid] = {
                'resource_id': f'role_og:{oid}',
                'status': 'pending',
                'justification': '',
                'comment': '',
                'created_at': '',
            }
        for oid in approved_ogs:
            reqs_by_og[oid] = {
                'resource_id': f'role_og:{oid}',
                'status': 'approved',
                'justification': '',
                'comment': '',
                'created_at': '',
            }
        reqs_by_site: dict[int, dict[str, Any]] = {}
        for sid in pending_sites:
            reqs_by_site[sid] = {
                'resource_id': f'role_site:{sid}',
                'status': 'pending',
                'justification': '',
                'comment': '',
                'created_at': '',
            }
        for sid in approved_sites:
            reqs_by_site[sid] = {
                'resource_id': f'role_site:{sid}',
                'status': 'approved',
                'justification': '',
                'comment': '',
                'created_at': '',
            }
        return {
            'id_role': hdr_uid,
            'full_name': hdr_name or f'Utilisateur #{hdr_uid}',
            'role_level': role_level,
            'role_label': ROLE_LABELS.get(role_level, role_level),
            'id_organisme': clean_int_or_none(_header(headers, 'X-Cicada-Organisme-Id')),
            'nom_organisme': clean_str(_header(headers, 'X-Cicada-Organisme-Name'), 250),
            'is_super_admin': role_level == 'super_admin',
            'is_org_admin': role_level == 'admin_og',
            'requires_access': requires_access,
            'has_global_access': True,
            'has_global_write': role_level in GLOBAL_WRITE_ROLES,
            'accessible_site_ids': _parse_csv_ints(_header(headers, 'X-Cicada-Site-Ids')),
            'referent_site_ids': _parse_csv_ints(_header(headers, 'X-Cicada-Referent-Site-Ids')),
            'approved_og_ids': approved_ogs,
            'approved_site_ids': approved_sites,
            'cicada_requests_by_og': reqs_by_og,
            'cicada_requests_by_site': reqs_by_site,
            'bridge_available': False,
            'standalone': True,
        }

    return {
        'id_role': 0,
        'full_name': hdr_name or 'Utilisateur local',
        'role_level': 'super_admin',
        'role_label': ROLE_LABELS['super_admin'],
        'id_organisme': None,
        'nom_organisme': '',
        'is_super_admin': True,
        'is_org_admin': False,
        'requires_access': False,
        'has_global_access': True,
        'has_global_write': True,
        'accessible_site_ids': set(),
        'referent_site_ids': set(),
        'approved_og_ids': set(),
        'approved_site_ids': set(),
        'cicada_requests_by_og': {},
        'cicada_requests_by_site': {},
        'bridge_available': False,
        'standalone': True,
    }


def _site_names_map(conn: Any, site_ids: set[int]) -> dict[int, str]:
    """Lit les noms des sites CICADA (en lecture seule) pour enrichir les listes et libellés."""
    if not site_ids:
        return {}
    try:
        conn.execute('SAVEPOINT sp_site_names')
        rows = conn.execute(
            'SELECT id_site, nom_site FROM referentiels.t_espace_protege WHERE id_site = ANY(%s)',
            (sorted(site_ids),),
        ).fetchall()
        conn.execute('RELEASE SAVEPOINT sp_site_names')
        return {int(r['id_site']): str(r['nom_site'] or '') for r in rows}
    except Exception:
        try:
            conn.execute('ROLLBACK TO SAVEPOINT sp_site_names')
        except Exception:
            pass
        return {}


def _organisme_names_map(conn: Any, og_ids: set[int]) -> dict[int, str]:
    """Lit les noms d'organismes CICADA (en lecture seule via utilisateurs.bib_organismes)."""
    if not og_ids:
        return {}
    try:
        conn.execute('SAVEPOINT sp_og_names')
        rows = conn.execute(
            'SELECT id_organisme, nom_organisme FROM utilisateurs.bib_organismes WHERE id_organisme = ANY(%s)',
            (sorted(og_ids),),
        ).fetchall()
        conn.execute('RELEASE SAVEPOINT sp_og_names')
        return {int(r['id_organisme']): str(r['nom_organisme'] or '') for r in rows}
    except Exception:
        try:
            conn.execute('ROLLBACK TO SAVEPOINT sp_og_names')
        except Exception:
            pass
        return {}


def _all_cicada_sites_ro(conn: Any) -> list[dict[str, Any]]:
    """Liste tous les sites actifs CICADA (lecture seule)."""
    try:
        conn.execute('SAVEPOINT sp_all_sites')
        rows = conn.execute(
            'SELECT id_site, nom_site FROM referentiels.t_espace_protege '
            'WHERE COALESCE(active, TRUE) = TRUE ORDER BY nom_site',
        ).fetchall()
        conn.execute('RELEASE SAVEPOINT sp_all_sites')
        return [
            {'id_site': int(r['id_site']), 'nom_site': str(r['nom_site'] or f"Site #{r['id_site']}")}
            for r in rows
            if clean_int_or_none(r.get('id_site')) is not None
        ]
    except Exception:
        try:
            conn.execute('ROLLBACK TO SAVEPOINT sp_all_sites')
        except Exception:
            pass
        return []


def _all_cicada_organismes_ro(conn: Any) -> list[dict[str, Any]]:
    """Liste tous les organismes CICADA (lecture seule via utilisateurs.bib_organismes)."""
    try:
        conn.execute('SAVEPOINT sp_all_orgs')
        rows = conn.execute(
            'SELECT id_organisme, nom_organisme FROM utilisateurs.bib_organismes ORDER BY nom_organisme',
        ).fetchall()
        conn.execute('RELEASE SAVEPOINT sp_all_orgs')
        return [
            {
                'id_organisme': int(r['id_organisme']),
                'nom_organisme': str(r['nom_organisme'] or f"Organisme #{r['id_organisme']}"),
            }
            for r in rows
            if clean_int_or_none(r.get('id_organisme')) is not None
        ]
    except Exception:
        try:
            conn.execute('ROLLBACK TO SAVEPOINT sp_all_orgs')
        except Exception:
            pass
        return []


def _all_cor_og_site_ro(conn: Any) -> list[tuple[int, int]]:
    """
    Retourne les paires `(id_organisme, id_site)` de `referentiels.cor_ep_og`
    jointe à `utilisateurs.bib_organismes` (lecture seule, sites actifs, gestionnaire principal en premier).
    """
    try:
        conn.execute('SAVEPOINT sp_all_cor_ep_og')
        rows = conn.execute(
            'SELECT o.id_organisme, c.id_site '
            'FROM referentiels.cor_ep_og c '
            'JOIN utilisateurs.bib_organismes o ON o.uuid_organisme = c.uuid_organisme '
            'JOIN referentiels.t_espace_protege s ON s.id_site = c.id_site '
            'WHERE COALESCE(s.active, TRUE) = TRUE '
            'ORDER BY c.principal DESC, o.id_organisme ASC',
        ).fetchall()
        conn.execute('RELEASE SAVEPOINT sp_all_cor_ep_og')
        out: list[tuple[int, int]] = []
        for r in rows:
            oid = clean_int_or_none(r.get('id_organisme'))
            sid = clean_int_or_none(r.get('id_site'))
            if oid is not None and sid is not None:
                out.append((oid, sid))
        return out
    except Exception:
        try:
            conn.execute('ROLLBACK TO SAVEPOINT sp_all_cor_ep_og')
        except Exception:
            pass
        return []


def _og_sites_for_ids(conn: Any, og_ids: set[int]) -> set[int]:
    """Retourne tous les `id_site` gérés par les organismes donnés (lecture seule via `cor_ep_og`)."""
    if not og_ids:
        return set()
    try:
        conn.execute('SAVEPOINT sp_ogs_sites')
        rows = conn.execute(
            'SELECT c.id_site '
            'FROM referentiels.cor_ep_og c '
            'JOIN utilisateurs.bib_organismes o ON o.uuid_organisme = c.uuid_organisme '
            'WHERE o.id_organisme = ANY(%s)',
            (sorted(og_ids),),
        ).fetchall()
        conn.execute('RELEASE SAVEPOINT sp_ogs_sites')
        out: set[int] = set()
        for r in rows:
            sid = clean_int_or_none(r.get('id_site'))
            if sid is not None:
                out.add(sid)
        return out
    except Exception:
        try:
            conn.execute('ROLLBACK TO SAVEPOINT sp_ogs_sites')
        except Exception:
            pass
        return set()


def list_public_cicada_sites_ro(
    conn: Any,
    include_geom: bool = True,
) -> list[dict[str, Any]] | None:
    """
    Lit en lecture seule tous les sites actifs CICADA (`referentiels.t_espace_protege`)
    et leurs contours PostGIS (EPSG:4326) afin que tous les utilisateurs connectés
    voient les périmètres des réserves sur la carte, même sans lien « Mes sites ».
    Retourne `None` si la table de référence CICADA n'est pas disponible (mode autonome).
    """
    geom_cols = (
        ', ST_AsGeoJSON(s.geom) AS geom_json, ST_AsGeoJSON(s.geom_pt) AS geom_pt_json'
        if include_geom
        else ''
    )
    sql_with_type = (
        f'SELECT s.id_site, s.slug, s.id_inpn, s.id_local, s.nom_site, '
        f"COALESCE(n.label, '') AS type_site, s.surf_off, s.marin, s.outre_mer"
        f'{geom_cols} '
        f'FROM referentiels.t_espace_protege s '
        f'LEFT JOIN ref_nomenclatures.t_nomenclatures n ON n.id_nomenclature = s.id_type_site_id '
        f'WHERE COALESCE(s.active, TRUE) = TRUE '
        f'ORDER BY s.nom_site'
    )
    sql_basic = (
        f'SELECT s.id_site, s.nom_site, s.id_inpn{geom_cols} '
        f'FROM referentiels.t_espace_protege s '
        f'WHERE COALESCE(s.active, TRUE) = TRUE '
        f'ORDER BY s.nom_site'
    )

    rows = None
    for idx, sql in enumerate((sql_with_type, sql_basic)):
        sp = f'sp_public_sites_{idx}'
        try:
            conn.execute(f'SAVEPOINT {sp}')
            rows = conn.execute(sql).fetchall()
            conn.execute(f'RELEASE SAVEPOINT {sp}')
            break
        except Exception:
            try:
                conn.execute(f'ROLLBACK TO SAVEPOINT {sp}')
            except Exception:
                pass
            rows = None

    if rows is None:
        return None

    items: list[dict[str, Any]] = []
    for r in rows:
        sid = clean_int_or_none(r.get('id_site'))
        if sid is None:
            continue
        item: dict[str, Any] = {
            'id_site': sid,
            'slug': str(r.get('slug') or ''),
            'id_inpn': str(r.get('id_inpn') or ''),
            'id_local': str(r.get('id_local') or ''),
            'nom_site': str(r.get('nom_site') or f'Site #{sid}'),
            'type_site': str(r.get('type_site') or ''),
            'surf_off': r.get('surf_off'),
            'marin': bool(r.get('marin', False)),
            'outre_mer': bool(r.get('outre_mer', False)),
        }
        if include_geom:
            raw_geom = r.get('geom_json')
            raw_pt = r.get('geom_pt_json')
            if isinstance(raw_geom, dict):
                item['geom'] = raw_geom
            elif isinstance(raw_geom, str) and raw_geom:
                try:
                    item['geom'] = json.loads(raw_geom)
                except ValueError:
                    item['geom'] = None
            else:
                item['geom'] = None
            if isinstance(raw_pt, dict):
                item['geom_pt'] = raw_pt
            elif isinstance(raw_pt, str) and raw_pt:
                try:
                    item['geom_pt'] = json.loads(raw_pt)
                except ValueError:
                    item['geom_pt'] = None
            else:
                item['geom_pt'] = None
        items.append(item)
    return items


def get_cicada_sites_by_ids_ro(
    conn: Any,
    site_ids: list[int] | set[int],
    include_geom: bool = True,
) -> dict[int, dict[str, Any]]:
    """Lit en lecture seule une sélection de sites CICADA (nom et géométrie PostGIS WGS84)."""
    clean_ids = sorted({int(sid) for sid in site_ids if clean_int_or_none(sid) is not None})
    if not clean_ids:
        return {}
    all_sites = list_public_cicada_sites_ro(conn, include_geom=include_geom)
    if all_sites is None:
        return {}
    id_set = set(clean_ids)
    return {int(s['id_site']): s for s in all_sites if int(s['id_site']) in id_set}


def get_texte_site_ids_map(
    conn: Any,
    texte_ids: list[int] | set[int] | None = None,
) -> dict[int, list[int]]:
    """Lit la table de liaison `cor_texte_site` et retourne `{id_texte: [id_site, ...]}`."""
    result: dict[int, list[int]] = {}
    try:
        conn.execute('SAVEPOINT sp_texte_sites_map')
        if texte_ids is not None:
            clean_tids = sorted({int(t) for t in texte_ids if clean_int_or_none(t) is not None})
            if not clean_tids:
                conn.execute('RELEASE SAVEPOINT sp_texte_sites_map')
                return {}
            rows = conn.execute(
                'SELECT id_texte, id_site FROM cor_texte_site '
                'WHERE id_texte = ANY(%s) ORDER BY id_texte, id_site',
                (clean_tids,),
            ).fetchall()
        else:
            rows = conn.execute(
                'SELECT id_texte, id_site FROM cor_texte_site ORDER BY id_texte, id_site',
            ).fetchall()
        conn.execute('RELEASE SAVEPOINT sp_texte_sites_map')
        for r in rows:
            tid = clean_int_or_none(r.get('id_texte'))
            sid = clean_int_or_none(r.get('id_site'))
            if tid is not None and sid is not None:
                lst = result.setdefault(tid, [])
                if sid not in lst:
                    lst.append(sid)
    except Exception:
        try:
            conn.execute('ROLLBACK TO SAVEPOINT sp_texte_sites_map')
        except Exception:
            pass
    return result


def get_texte_site_ids(
    conn: Any,
    id_texte: int,
    fallback_id_site: Any = None,
) -> list[int]:
    """Retourne les `id_site` rattachés au texte (table `cor_texte_site` + repli `t_texte.id_site`)."""
    mapping = get_texte_site_ids_map(conn, {int(id_texte)})
    sids = list(mapping.get(int(id_texte), []))
    fb = clean_int_or_none(fallback_id_site)
    if fb is not None and fb not in sids:
        sids.insert(0, fb)
    return sids


def get_site_names_map(conn: Any, site_ids: set[int]) -> dict[int, str]:
    """Expose la lecture des noms de sites CICADA pour enrichir les textes publics."""
    return _site_names_map(conn, site_ids)


def _owned_texte_ids(conn: Any, user: Mapping[str, Any]) -> set[int]:
    """Retourne les `id_texte` créés par l'utilisateur (référent automatique du texte)."""
    id_role = clean_int_or_none(user.get('id_role'))
    if id_role is None:
        return set()
    try:
        conn.execute('SAVEPOINT sp_owned_textes')
        rows = conn.execute(
            'SELECT id_texte FROM t_texte WHERE created_by_id = %s',
            (id_role,),
        ).fetchall()
        conn.execute('RELEASE SAVEPOINT sp_owned_textes')
        out: set[int] = set()
        for r in rows:
            tid = clean_int_or_none(r.get('id_texte'))
            if tid is not None:
                out.add(tid)
        return out
    except Exception:
        try:
            conn.execute('ROLLBACK TO SAVEPOINT sp_owned_textes')
        except Exception:
            pass
        return set()


def is_texte_creator(user: Mapping[str, Any], texte_row: Mapping[str, Any]) -> bool:
    """Indique si l'utilisateur est le créateur (donc référent) du texte réglementaire."""
    id_role = clean_int_or_none(user.get('id_role'))
    created_by = clean_int_or_none(texte_row.get('created_by_id'))
    return id_role is not None and created_by is not None and id_role == created_by


def compute_write_scope(conn: Any, user: dict[str, Any]) -> dict[str, Any]:
    """
    Calcule le périmètre complet d'écriture de l'utilisateur dans le module :
    - `super_admin` -> écriture globale
    - `admin_og` (Référent OG CICADA) -> tous les sites de son organisme
    - `role_og:<id>` approuvé dans CICADA (Référent OG réglementaire) -> tous les sites de cet organisme
    - Référent site CICADA (« Mes sites ») -> les sites où il est référent
    - `role_site:<id>` approuvé dans CICADA (Référent site réglementaire) -> ce(s) site(s)
    - Créateur d'un texte (`created_by_id`) -> référent automatique de ses propres textes.
    """
    has_global_write = bool(user.get('has_global_write'))
    id_org = clean_int_or_none(user.get('id_organisme'))
    is_org_admin = bool(user.get('is_org_admin'))

    native_og_ids: set[int] = {id_org} if (is_org_admin and id_org is not None) else set()
    approved_og_ids: set[int] = set(user.get('approved_og_ids') or set())
    referent_site_ids: set[int] = set(user.get('referent_site_ids') or set())
    approved_site_ids: set[int] = set(user.get('approved_site_ids') or set())

    native_og_site_ids: set[int] = _og_sites_for_ids(conn, native_og_ids)
    if is_org_admin and not native_og_site_ids and user.get('accessible_site_ids'):
        # Repli utile si cor_ep_og n'est pas peuplée (mode autonome)
        native_og_site_ids = set(user.get('accessible_site_ids') or set())

    approved_og_site_ids: set[int] = _og_sites_for_ids(conn, approved_og_ids)
    owned_texte_ids: set[int] = set() if has_global_write else _owned_texte_ids(conn, user)

    editable_og_ids = native_og_ids | approved_og_ids
    editable_site_ids = (
        native_og_site_ids
        | approved_og_site_ids
        | referent_site_ids
        | approved_site_ids
    )
    can_write_any = has_global_write or bool(editable_site_ids) or bool(owned_texte_ids)

    # Construction des badges de rôles actifs pour l'UI
    og_names = _organisme_names_map(conn, editable_og_ids)
    if id_org is not None and user.get('nom_organisme'):
        og_names.setdefault(id_org, str(user['nom_organisme']))
    site_names = _site_names_map(conn, referent_site_ids | approved_site_ids)

    active_roles: list[dict[str, Any]] = []
    if has_global_write:
        active_roles.append({
            'type': 'super_admin',
            'label': 'Super administrateur',
            'scope': 'Tous les textes, zones et dispositions',
            'id_organisme': None,
            'id_site': None,
        })
    else:
        for oid in sorted(native_og_ids):
            active_roles.append({
                'type': 'referent_og',
                'label': 'Référent OG',
                'scope': og_names.get(oid) or f'Organisme #{oid}',
                'id_organisme': oid,
                'id_site': None,
            })
        for oid in sorted(approved_og_ids - native_og_ids):
            active_roles.append({
                'type': 'referent_og_reg',
                'label': 'Référent OG réglementaire',
                'scope': og_names.get(oid) or f'Organisme #{oid}',
                'id_organisme': oid,
                'id_site': None,
            })
        for sid in sorted(referent_site_ids):
            active_roles.append({
                'type': 'referent_site_cicada',
                'label': 'Référent site (Mes sites)',
                'scope': site_names.get(sid) or f'Site #{sid}',
                'id_organisme': None,
                'id_site': sid,
            })
        for sid in sorted(approved_site_ids - referent_site_ids):
            active_roles.append({
                'type': 'referent_site_reg',
                'label': 'Référent site réglementaire',
                'scope': site_names.get(sid) or f'Site #{sid}',
                'id_organisme': None,
                'id_site': sid,
            })
        if owned_texte_ids:
            n_owned = len(owned_texte_ids)
            active_roles.append({
                'type': 'owner',
                'label': 'Référent texte',
                'scope': f'{n_owned} texte{"s" if n_owned > 1 else ""} créé{"s" if n_owned > 1 else ""}',
                'id_organisme': None,
                'id_site': None,
            })

    return {
        'has_global_write': has_global_write,
        'can_write_any': can_write_any,
        'native_og_ids': native_og_ids,
        'approved_og_ids': approved_og_ids,
        'editable_og_ids': editable_og_ids,
        'native_og_site_ids': native_og_site_ids,
        'approved_og_site_ids': approved_og_site_ids,
        'referent_site_ids': referent_site_ids,
        'approved_site_ids': approved_site_ids,
        'editable_site_ids': editable_site_ids,
        'owned_texte_ids': owned_texte_ids,
        'active_roles': active_roles,
    }


def get_site_edit_source(scope: dict[str, Any], id_site: int | None) -> str:
    """Retourne la source du droit d'édition sur un site donné, ou `''` si lecture seule."""
    if scope.get('has_global_write'):
        return 'super_admin'
    if id_site is None:
        return ''
    sid = int(id_site)
    if sid in (scope.get('native_og_site_ids') or set()):
        return 'referent_og'
    if sid in (scope.get('approved_og_site_ids') or set()):
        return 'referent_og_reg'
    if sid in (scope.get('referent_site_ids') or set()):
        return 'referent_site_cicada'
    if sid in (scope.get('approved_site_ids') or set()):
        return 'referent_site_reg'
    return ''


_EDIT_SOURCE_PRIORITY = {
    'super_admin': 5,
    'owner': 4,
    'referent_og': 3,
    'referent_og_reg': 2,
    'referent_site_cicada': 1,
    'referent_site_reg': 1,
}


def get_texte_edit_source(
    scope: dict[str, Any],
    user: dict[str, Any],
    texte_row: Mapping[str, Any],
    site_ids: list[int] | set[int] | None = None,
) -> str:
    """
    Retourne la source du droit d'édition (statut référent) sur un texte réglementaire,
    ou `''` si lecture seule.
    Le créateur d'un texte (`created_by_id`) en est automatiquement référent,
    comme dans le module « Mes sites ».
    Pour un texte multisite, l'utilisateur peut éditer s'il dispose d'un droit
    d'édition sur au moins un des sites rattachés.
    """
    if scope.get('has_global_write'):
        return 'super_admin'
    if is_texte_creator(user, texte_row):
        return 'owner'

    candidate_sids: list[int] = []
    if site_ids is not None:
        for s in site_ids:
            cs = clean_int_or_none(s)
            if cs is not None and cs not in candidate_sids:
                candidate_sids.append(cs)
    row_sids = texte_row.get('site_ids')
    if isinstance(row_sids, (list, tuple, set)):
        for s in row_sids:
            cs = clean_int_or_none(s)
            if cs is not None and cs not in candidate_sids:
                candidate_sids.append(cs)
    sid = clean_int_or_none(texte_row.get('id_site'))
    if sid is not None and sid not in candidate_sids:
        candidate_sids.append(sid)

    best_src = ''
    best_prio = -1
    for csid in candidate_sids:
        src = get_site_edit_source(scope, csid)
        if src:
            prio = _EDIT_SOURCE_PRIORITY.get(src, 0)
            if prio > best_prio:
                best_src = src
                best_prio = prio
    return best_src


def user_can_create_texte_for_site(scope: dict[str, Any], id_site: int | None) -> bool:
    """Indique si l'utilisateur peut créer un texte rattaché au site `id_site`."""
    if scope.get('has_global_write'):
        return True
    if id_site is None:
        return False
    return int(id_site) in (scope.get('editable_site_ids') or set())


def get_editable_texte_sources(
    conn: Any,
    user: dict[str, Any],
    scope: dict[str, Any] | None = None,
) -> dict[int, str]:
    """Retourne `{id_texte: edit_source}` pour tous les textes modifiables par l'utilisateur."""
    sc = scope if scope is not None else compute_write_scope(conn, user)
    rows = conn.execute('SELECT id_texte, id_site, created_by_id FROM t_texte').fetchall()
    site_ids_map = get_texte_site_ids_map(conn)
    sources: dict[int, str] = {}
    for r in rows:
        tid = int(r['id_texte'])
        src = get_texte_edit_source(sc, user, r, site_ids=site_ids_map.get(tid))
        if src:
            sources[tid] = src
    return sources


def user_can_edit_texte(
    conn: Any,
    user: dict[str, Any],
    id_texte: int,
    scope: dict[str, Any] | None = None,
) -> bool:
    sc = scope if scope is not None else compute_write_scope(conn, user)
    if sc.get('has_global_write'):
        return True
    row = conn.execute(
        'SELECT id_texte, id_site, created_by_id FROM t_texte WHERE id_texte = %s',
        (id_texte,),
    ).fetchone()
    if not row:
        return False
    sids = get_texte_site_ids(conn, id_texte, row.get('id_site'))
    return bool(get_texte_edit_source(sc, user, row, site_ids=sids))


def user_can_edit_zone(
    conn: Any,
    user: dict[str, Any],
    id_zone: int,
    scope: dict[str, Any] | None = None,
    require_all_textes: bool = False,
) -> bool:
    """
    Vérifie si l'utilisateur peut modifier (ou supprimer si `require_all_textes=True`) une zone :
    - `super_admin` : toujours autorisé.
    - Zone liée à un ou plusieurs textes :
        • modification : au moins un texte lié modifiable ;
        • suppression : tous les textes liés modifiables.
    - Zone non liée à un texte : créateur disposant d'un droit d'écriture.
    """
    sc = scope if scope is not None else compute_write_scope(conn, user)
    if sc.get('has_global_write'):
        return True
    if not sc.get('can_write_any'):
        return False

    linked = conn.execute(
        """
        SELECT t.id_texte, t.id_site, t.created_by_id
        FROM t_texte t
        JOIN cor_texte_zone tz ON tz.id_texte = t.id_texte
        WHERE tz.id_zone = %s
        """,
        (id_zone,),
    ).fetchall()
    if linked:
        linked_tids = [int(row['id_texte']) for row in linked]
        site_ids_map = get_texte_site_ids_map(conn, linked_tids)
        checks = [
            bool(get_texte_edit_source(sc, user, row, site_ids=site_ids_map.get(int(row['id_texte']))))
            for row in linked
        ]
        return all(checks) if require_all_textes else any(checks)

    id_role = clean_int_or_none(user.get('id_role'))
    if id_role is not None:
        z_row = conn.execute(
            'SELECT created_by_id FROM t_zone WHERE id_zone = %s',
            (id_zone,),
        ).fetchone()
        if z_row and clean_int_or_none(z_row.get('created_by_id')) == id_role:
            return True
    return False


def get_zone_edit_flags(
    conn: Any,
    user: dict[str, Any],
    zone_row: Mapping[str, Any],
    editable_texte_ids: set[int] | None,
    scope: dict[str, Any],
) -> tuple[bool, bool]:
    """Calcule `(can_edit, can_delete)` pour une zone déjà chargée avec ses `texte_ids`."""
    if scope.get('has_global_write') or editable_texte_ids is None:
        return True, True
    if not scope.get('can_write_any'):
        return False, False

    linked_ids = [int(tid) for tid in (zone_row.get('texte_ids') or [])]
    if linked_ids:
        can_edit = any(tid in editable_texte_ids for tid in linked_ids)
        can_delete = all(tid in editable_texte_ids for tid in linked_ids)
        return can_edit, can_delete

    id_role = clean_int_or_none(user.get('id_role'))
    created_by = clean_int_or_none(zone_row.get('created_by_id'))
    is_creator = id_role is not None and created_by is not None and id_role == created_by
    return is_creator, is_creator


def user_can_access_document(conn: Any, filename: str) -> bool:
    """La lecture des pièces jointes des textes réglementaires est publique."""
    row = conn.execute(
        'SELECT 1 FROM t_texte WHERE document = %s LIMIT 1',
        (filename,),
    ).fetchone()
    return bool(row)


def list_access_catalog(
    conn: Any,
    user: dict[str, Any],
    scope: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """
    Retourne le catalogue des rôles d'édition réglementaires pour l'utilisateur courant :
    - `active_roles` : rôles d'édition actifs (CICADA + rôles réglementaires validés)
    - `pending_requests` : demandes `role_og:<id>` / `role_site:<id>` en attente dans CICADA
    - `requestable_organismes` : organismes demandables en « Référent OG réglementaire »
    - `requestable_sites` : sites CICADA demandables en « Référent site réglementaire ».
    """
    sc = scope if scope is not None else compute_write_scope(conn, user)

    if sc.get('has_global_write'):
        return {
            'requires_access': bool(user.get('requires_access')),
            'has_global_write': True,
            'can_write_any': True,
            'active_roles': sc['active_roles'],
            'pending_requests': [],
            'requestable_organismes': [],
            'requestable_sites': [],
        }

    user_org_id = clean_int_or_none(user.get('id_organisme'))
    req_by_og = user.get('cicada_requests_by_og') or {}
    req_by_site = user.get('cicada_requests_by_site') or {}

    cor_pairs = _all_cor_og_site_ro(conn)
    sites_by_og: dict[int, set[int]] = {}
    ogs_by_site: dict[int, list[int]] = {}
    for oid, sid in cor_pairs:
        sites_by_og.setdefault(oid, set()).add(sid)
        ogs_by_site.setdefault(sid, []).append(oid)

    user_org_site_ids = set(sites_by_og.get(user_org_id, set())) if user_org_id is not None else set()
    user_org_site_ids |= set(user.get('accessible_site_ids') or set())

    # Comptage des textes par site (multisite `cor_texte_site` + colonne `id_site`)
    texte_counts_rows = conn.execute(
        'SELECT id_site, COUNT(*) AS n FROM t_texte WHERE id_site IS NOT NULL GROUP BY id_site',
    ).fetchall()
    textes_by_site_sets: dict[int, set[int]] = {}
    cor_map = get_texte_site_ids_map(conn)
    for tid, sids in cor_map.items():
        for sid in sids:
            textes_by_site_sets.setdefault(sid, set()).add(tid)
    textes_by_site: dict[int, int] = {sid: len(tids) for sid, tids in textes_by_site_sets.items()}
    for r in texte_counts_rows:
        sid = int(r['id_site'])
        textes_by_site[sid] = max(textes_by_site.get(sid, 0), int(r['n']))

    all_orgs = _all_cicada_organismes_ro(conn)
    org_name_by_id = {o['id_organisme']: o['nom_organisme'] for o in all_orgs}
    if user_org_id is not None and user_org_id not in org_name_by_id:
        fallback_name = str(user.get('nom_organisme') or f'Organisme #{user_org_id}')
        org_name_by_id[user_org_id] = fallback_name
        all_orgs.append({'id_organisme': user_org_id, 'nom_organisme': fallback_name})
    for oid in set(sites_by_og.keys()) | set(req_by_og.keys()):
        if oid not in org_name_by_id:
            fallback_name = f'Organisme #{oid}'
            org_name_by_id[oid] = fallback_name
            all_orgs.append({'id_organisme': oid, 'nom_organisme': fallback_name})

    all_sites = _all_cicada_sites_ro(conn)
    site_name_by_id = {s['id_site']: s['nom_site'] for s in all_sites}
    extra_site_ids = (
        set(textes_by_site.keys())
        | set(user.get('accessible_site_ids') or set())
        | set(req_by_site.keys())
    ) - set(site_name_by_id.keys())
    if extra_site_ids:
        for sid in sorted(extra_site_ids):
            name = f'Site #{sid}'
            site_name_by_id[sid] = name
            all_sites.append({'id_site': sid, 'nom_site': name})

    pending_requests: list[dict[str, Any]] = []
    requestable_organismes: list[dict[str, Any]] = []
    requestable_sites: list[dict[str, Any]] = []

    editable_og_ids = set(sc.get('editable_og_ids') or set())
    editable_site_ids = set(sc.get('editable_site_ids') or set())

    # 1. Organismes -> Référent OG réglementaire
    for org in all_orgs:
        oid = int(org['id_organisme'])
        nom_org = str(org['nom_organisme'] or f'Organisme #{oid}')
        if oid in editable_og_ids:
            continue
        req = req_by_og.get(oid)
        is_user_org = user_org_id is not None and oid == user_org_id
        res_id = f'role_og:{oid}'
        res_label = f'Référent OG réglementaire — {nom_org}'
        if req and req.get('status') == 'pending':
            pending_requests.append({
                'request_id': req.get('id'),
                'role_type': 'referent_og_reg',
                'role_label': 'Référent OG réglementaire',
                'resource_id': res_id,
                'resource_label': res_label,
                'id_organisme': oid,
                'nom_organisme': nom_org,
                'id_site': None,
                'nom_site': '',
                'in_user_organisme': is_user_org,
                'access_status': 'pending',
                'justification': req.get('justification') or '',
                'requested_at': req.get('created_at') or '',
            })
        else:
            requestable_organismes.append({
                'id_organisme': oid,
                'nom_organisme': nom_org,
                'resource_id': res_id,
                'resource_label': res_label,
                'is_user_organisme': is_user_org,
                'nb_sites': len(sites_by_og.get(oid, set())),
                'access_status': req.get('status', 'none') if req else 'none',
                'decided_at': (req.get('validated_at') or '') if req else '',
                'decision_comment': (req.get('comment') or '') if req else '',
            })

    requestable_organismes.sort(
        key=lambda item: (0 if item['is_user_organisme'] else 1, item['nom_organisme'].lower()),
    )

    # 2. Sites -> Référent site réglementaire
    for site in all_sites:
        sid = int(site['id_site'])
        nom_site = str(site['nom_site'] or f'Site #{sid}')
        if sid in editable_site_ids:
            continue
        req = req_by_site.get(sid)
        site_og_ids = ogs_by_site.get(sid, [])
        primary_og_id = site_og_ids[0] if site_og_ids else None
        primary_og_name = org_name_by_id.get(primary_og_id, '') if primary_og_id is not None else ''
        in_user_org = (
            (user_org_id is not None and user_org_id in site_og_ids)
            or (sid in user_org_site_ids)
        )
        res_id = f'role_site:{sid}'
        res_label = f'Référent site réglementaire — {nom_site}'
        if req and req.get('status') == 'pending':
            pending_requests.append({
                'request_id': req.get('id'),
                'role_type': 'referent_site_reg',
                'role_label': 'Référent site réglementaire',
                'resource_id': res_id,
                'resource_label': res_label,
                'id_organisme': primary_og_id,
                'nom_organisme': primary_og_name,
                'id_site': sid,
                'nom_site': nom_site,
                'in_user_organisme': in_user_org,
                'access_status': 'pending',
                'justification': req.get('justification') or '',
                'requested_at': req.get('created_at') or '',
            })
        else:
            requestable_sites.append({
                'id_site': sid,
                'nom_site': nom_site,
                'id_organisme': primary_og_id,
                'nom_organisme': primary_og_name,
                'in_user_organisme': in_user_org,
                'nb_textes': textes_by_site.get(sid, 0),
                'resource_id': res_id,
                'resource_label': res_label,
                'access_status': req.get('status', 'none') if req else 'none',
                'decided_at': (req.get('validated_at') or '') if req else '',
                'decision_comment': (req.get('comment') or '') if req else '',
            })

    requestable_sites.sort(
        key=lambda item: (0 if item['in_user_organisme'] else 1, item['nom_site'].lower()),
    )

    return {
        'requires_access': bool(user.get('requires_access')),
        'has_global_write': False,
        'can_write_any': bool(sc.get('can_write_any')),
        'active_roles': sc['active_roles'],
        'pending_requests': pending_requests,
        'requestable_organismes': requestable_organismes,
        'requestable_sites': requestable_sites,
    }


def get_resource_metadata(conn: Any, resource_id: str) -> dict[str, Any] | None:
    """
    Certifie l'existence d'une ressource de rôle réglementaire (`role_og:<id>` ou
    `role_site:<id>`) et retourne son libellé officiel pour le contrôle serveur-à-serveur
    du noyau CICADA (`/_cicada/resources/<id>`).
    """
    oid = _parse_role_og_id(resource_id)
    if oid is not None:
        og_names = _organisme_names_map(conn, {oid})
        nom_org = clean_str(og_names.get(oid), 255)
        if not nom_org:
            # Vérifie si l'OG existe au moins dans cor_ep_og
            if not _og_sites_for_ids(conn, {oid}):
                return None
            nom_org = f'Organisme #{oid}'
        return {
            'resource_id': f'role_og:{oid}',
            'label': f'Référent OG réglementaire — {nom_org}',
            'requestable': True,
            'id_organisme': oid,
            'id_site': None,
        }

    sid = _parse_role_site_id(resource_id)
    if sid is not None:
        site_names = _site_names_map(conn, {sid})
        nom_site = clean_str(site_names.get(sid), 255)
        if not nom_site:
            return None
        id_org: int | None = None
        try:
            conn.execute('SAVEPOINT sp_site_og')
            row_og = conn.execute(
                'SELECT o.id_organisme '
                'FROM referentiels.cor_ep_og c '
                'JOIN utilisateurs.bib_organismes o ON o.uuid_organisme = c.uuid_organisme '
                'WHERE c.id_site = %s '
                'ORDER BY c.principal DESC '
                'LIMIT 1',
                (sid,),
            ).fetchone()
            conn.execute('RELEASE SAVEPOINT sp_site_og')
            if row_og:
                id_org = clean_int_or_none(row_og.get('id_organisme'))
        except Exception:
            try:
                conn.execute('ROLLBACK TO SAVEPOINT sp_site_og')
            except Exception:
                pass
        return {
            'resource_id': f'role_site:{sid}',
            'label': f'Référent site réglementaire — {nom_site}',
            'requestable': True,
            'id_site': sid,
            'id_organisme': id_org,
        }

    return None
