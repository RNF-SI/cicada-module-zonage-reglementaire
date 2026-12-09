"""
Contrôle d'accès par texte réglementaire adossé au circuit de validation CICADA.

Principe :
- Aucune gestion des accès n'est dupliquée dans le module (pas d'onglet admin,
  pas de table locale des demandes).
- Le module lit l'état d'accès en direct et en lecture seule via le pont CICADA
  `/api/modules/bridge/access/` :
    • Si `requires_access=False` (« Ouvert à tous » dans /administration/modules) :
      tous les utilisateurs connectés voient et manipulent toutes les données.
    • Si `requires_access=True` (« Accès sur demande ») :
      - `super_admin`, `redacteur_principal` ou accès global au module approuvé :
        accès à tous les textes.
      - `admin_og` : accès aux textes rattachés aux sites de son organisme + ses
        créations + les textes pour lesquels sa demande CICADA a été approuvée.
      - `utilisateur` / `redacteur` : accès aux textes qu'il a créés (`created_by_id`)
        et aux textes dont la `ValidationRequest` CICADA (`target_resource='texte:<id>'`)
        est approuvée.
- Les demandes d'accès à un texte sont créées côté CICADA (via `postMessage` vers
  `ModuleViewerComponent` -> modale native CICADA -> `POST /api/validations/request_module_access/`)
  et apparaissent dans « Mes demandes » et dans « Administration › Validations ».
"""
from __future__ import annotations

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
    'admin_og': "Administrateur d'organisme",
    'utilisateur': 'Utilisateur',
    'redacteur': 'Rédacteur externe',
}

GLOBAL_ACCESS_ROLES = frozenset({'super_admin', 'redacteur_principal'})
RE_TEXTE_RESOURCE = re.compile(r'^texte:(\d+)$')

_ID_CACHE_LOCK = threading.Lock()
_ID_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_ID_CACHE_TTL_S = 30.0
_ID_CACHE_MAX = 64


def clear_user_cache() -> None:
    """Vide le cache mémoire d'identité/sites résolus via le pont CICADA."""
    with _ID_CACHE_LOCK:
        _ID_CACHE.clear()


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


def _parse_texte_resource_id(resource_id: str) -> int | None:
    m = RE_TEXTE_RESOURCE.match((resource_id or '').strip())
    return int(m.group(1)) if m else None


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
    if user_data.get('role_level') not in GLOBAL_ACCESS_ROLES:
        sites_res = bridge.fetch_cicada_bridge(token, 'sites', 'geom=0')
        if sites_res.get('available'):
            for item in sites_res.get('items', []):
                sid = clean_int_or_none(item.get('id_site'))
                if sid is not None:
                    site_ids.add(sid)

    bundle = {'user': user_data, 'site_ids': frozenset(site_ids)}
    with _ID_CACHE_LOCK:
        if len(_ID_CACHE) >= _ID_CACHE_MAX:
            expired = [k for k, (ts, _) in _ID_CACHE.items() if (now - ts) >= _ID_CACHE_TTL_S]
            for k in expired:
                _ID_CACHE.pop(k, None)
            if len(_ID_CACHE) >= _ID_CACHE_MAX:
                _ID_CACHE.clear()
        _ID_CACHE[token] = (now, bundle)
    return bundle


def _index_cicada_requests(items: list[dict[str, Any]]) -> tuple[set[int], dict[int, dict[str, Any]]]:
    """
    Extrait depuis `/api/modules/bridge/access/` :
    - l'ensemble des `id_texte` ayant au moins une demande `approved`
    - la dernière demande par `id_texte` (les items arrivent triés du plus récent au plus ancien).
    """
    approved: set[int] = set()
    latest_by_texte: dict[int, dict[str, Any]] = {}
    for item in items:
        tid = _parse_texte_resource_id(str(item.get('resource_id') or ''))
        if tid is None:
            continue
        if item.get('status') == 'approved':
            approved.add(tid)
        if tid not in latest_by_texte:
            latest_by_texte[tid] = dict(item)
    return approved, latest_by_texte


def resolve_user(headers: Mapping[str, Any]) -> dict[str, Any]:
    """Résout l'identité, le rôle, les sites accessibles et les droits CICADA en direct."""
    hdr_uid = clean_int_or_none(_header(headers, 'X-Cicada-User-Id'))
    hdr_name = clean_str(_header(headers, 'X-Cicada-User-Name'), 200)
    token = _header(headers, 'X-Cicada-Bridge-Token')

    if settings.CICADA_CORE_API_URL:
        bundle = _fetch_bridge_identity_cached(token) if token else {}
        access_res = bridge.fetch_cicada_bridge(token, 'access') if token else {'available': False}
        access_raw = access_res.get('raw') if access_res.get('available') and isinstance(access_res.get('raw'), dict) else {}

        if bundle and bundle.get('user') and access_res.get('available') and isinstance(access_raw, dict):
            me = bundle['user']
            id_role = clean_int_or_none(me.get('id_role'))
            full_name = clean_str(me.get('full_name'), 200) or hdr_name or f'Utilisateur #{id_role}'
            role_level = clean_str(me.get('role_level'), 60)
            id_org = clean_int_or_none(me.get('id_organisme'))
            nom_org = clean_str(me.get('nom_organisme'), 250)

            requires_access = bool(access_raw.get('requires_access', True))
            has_wide = bool(access_raw.get('has_module_wide_access', False))
            approved_tids, reqs_by_texte = _index_cicada_requests(access_res.get('items', []))

            has_global = (not requires_access) or (role_level in GLOBAL_ACCESS_ROLES) or has_wide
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
                'has_global_access': has_global,
                'accessible_site_ids': set(bundle.get('site_ids', ())),
                'approved_texte_ids': approved_tids,
                'cicada_requests_by_texte': reqs_by_texte,
                'bridge_available': True,
                'standalone': False,
            }

        # Repli fermé : si le pont est temporairement indisponible, ne rien exposer
        return {
            'id_role': hdr_uid,
            'full_name': hdr_name or 'Utilisateur CICADA',
            'role_level': '',
            'role_label': 'Utilisateur',
            'id_organisme': None,
            'nom_organisme': '',
            'is_super_admin': False,
            'is_org_admin': False,
            'requires_access': True,
            'has_global_access': False,
            'accessible_site_ids': set(),
            'approved_texte_ids': set(),
            'cicada_requests_by_texte': {},
            'bridge_available': False,
            'standalone': False,
        }

    # Mode développement autonome / tests unitaires (hors noyau CICADA)
    if hdr_uid is not None:
        role_level = clean_str(_header(headers, 'X-Cicada-Role-Level'), 60) or 'utilisateur'
        requires_access = _header(headers, 'X-Cicada-Requires-Access').lower() in ('1', 'true', 'yes', 'oui')
        approved_tids = _parse_csv_ints(_header(headers, 'X-Cicada-Approved-Textes'))
        pending_tids = _parse_csv_ints(_header(headers, 'X-Cicada-Pending-Textes'))
        reqs_by_texte: dict[int, dict[str, Any]] = {}
        for tid in pending_tids:
            reqs_by_texte[tid] = {'resource_id': f'texte:{tid}', 'status': 'pending', 'justification': '', 'comment': '', 'created_at': ''}
        for tid in approved_tids:
            reqs_by_texte[tid] = {'resource_id': f'texte:{tid}', 'status': 'approved', 'justification': '', 'comment': '', 'created_at': ''}
        has_global = (not requires_access) or (role_level in GLOBAL_ACCESS_ROLES)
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
            'has_global_access': has_global,
            'accessible_site_ids': _parse_csv_ints(_header(headers, 'X-Cicada-Site-Ids')),
            'approved_texte_ids': approved_tids,
            'cicada_requests_by_texte': reqs_by_texte,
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
        'accessible_site_ids': set(),
        'approved_texte_ids': set(),
        'cicada_requests_by_texte': {},
        'bridge_available': False,
        'standalone': True,
    }


def _site_names_map(conn: Any, site_ids: set[int]) -> dict[int, str]:
    """Lit les noms des sites CICADA (en lecture seule) pour enrichir le catalogue."""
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


def _user_org_site_ids(conn: Any, user: dict[str, Any]) -> set[int]:
    """Retourne les `id_site` gérés par l'organisme de l'utilisateur (lecture seule)."""
    site_ids = set(user.get('accessible_site_ids') or set())
    id_org = user.get('id_organisme')
    if id_org is None:
        return site_ids
    try:
        conn.execute('SAVEPOINT sp_org_sites')
        rows = conn.execute(
            'SELECT id_site FROM referentiels.cor_og_site WHERE uuid_og_id = %s',
            (id_org,),
        ).fetchall()
        conn.execute('RELEASE SAVEPOINT sp_org_sites')
        for r in rows:
            sid = clean_int_or_none(r.get('id_site'))
            if sid is not None:
                site_ids.add(sid)
    except Exception:
        try:
            conn.execute('ROLLBACK TO SAVEPOINT sp_org_sites')
        except Exception:
            pass
    return site_ids


def get_accessible_texte_ids(conn: Any, user: dict[str, Any]) -> set[int] | None:
    """
    Retourne l'ensemble des `id_texte` accessibles à l'utilisateur,
    ou `None` si tous les textes sont accessibles (module « Ouvert à tous »,
    `super_admin`, `redacteur_principal` ou accès global approuvé).
    """
    if user.get('has_global_access'):
        return None

    id_role = user.get('id_role')
    is_org_admin = bool(user.get('is_org_admin'))
    org_site_ids = set(user.get('accessible_site_ids') or set()) if is_org_admin else set()
    accessible: set[int] = set(user.get('approved_texte_ids') or set())

    rows = conn.execute('SELECT id_texte, id_site, created_by_id FROM t_texte').fetchall()
    for r in rows:
        tid = int(r['id_texte'])
        if is_org_admin and r.get('id_site') is not None and int(r['id_site']) in org_site_ids:
            accessible.add(tid)
        elif id_role is not None and r.get('created_by_id') is not None and int(r['created_by_id']) == int(id_role):
            accessible.add(tid)

    return accessible


def get_texte_access_sources(conn: Any, user: dict[str, Any]) -> dict[int, str]:
    """Indique l'origine de l'accès ('organisme', 'owner', 'granted') par texte."""
    if user.get('has_global_access'):
        return {}
    id_role = user.get('id_role')
    is_org_admin = bool(user.get('is_org_admin'))
    org_site_ids = set(user.get('accessible_site_ids') or set()) if is_org_admin else set()
    sources: dict[int, str] = {tid: 'granted' for tid in (user.get('approved_texte_ids') or set())}

    rows = conn.execute('SELECT id_texte, id_site, created_by_id FROM t_texte').fetchall()
    for r in rows:
        tid = int(r['id_texte'])
        if is_org_admin and r.get('id_site') is not None and int(r['id_site']) in org_site_ids:
            sources[tid] = 'organisme'
        elif id_role is not None and r.get('created_by_id') is not None and int(r['created_by_id']) == int(id_role):
            sources.setdefault(tid, 'owner')
    return sources


def user_can_access_texte(conn: Any, user: dict[str, Any], id_texte: int) -> bool:
    accessible = get_accessible_texte_ids(conn, user)
    if accessible is None:
        return True
    return int(id_texte) in accessible


def user_can_access_zone(conn: Any, user: dict[str, Any], id_zone: int) -> bool:
    accessible = get_accessible_texte_ids(conn, user)
    if accessible is None:
        return True
    linked = conn.execute(
        'SELECT id_texte FROM cor_texte_zone WHERE id_zone = %s',
        (id_zone,),
    ).fetchall()
    linked_ids = [int(r['id_texte']) for r in linked]
    if any(tid in accessible for tid in linked_ids):
        return True
    if not linked_ids and user.get('id_role') is not None:
        z_row = conn.execute(
            'SELECT created_by_id FROM t_zone WHERE id_zone = %s',
            (id_zone,),
        ).fetchone()
        if z_row and z_row.get('created_by_id') is not None and int(z_row['created_by_id']) == int(user['id_role']):
            return True
    return False


def user_can_access_document(conn: Any, user: dict[str, Any], filename: str) -> bool:
    accessible = get_accessible_texte_ids(conn, user)
    if accessible is None:
        return True
    rows = conn.execute(
        'SELECT id_texte FROM t_texte WHERE document = %s',
        (filename,),
    ).fetchall()
    if not rows:
        return False
    return any(int(r['id_texte']) in accessible for r in rows)


def list_access_catalog(conn: Any, user: dict[str, Any]) -> dict[str, Any]:
    """
    Retourne pour l'utilisateur courant :
    - `requires_access` : True si le module est en mode « Accès sur demande » dans CICADA
    - `pending` : textes ayant une demande CICADA `pending` (issue de `/bridge/access/`)
    - `other` : autres textes hors périmètre (métadonnées publiques + nb zones/dispositions)
    - `locked_zones_count` : nombre de zones rattachées aux textes non accessibles.
    """
    if user.get('has_global_access'):
        return {
            'requires_access': bool(user.get('requires_access')),
            'pending': [],
            'other': [],
            'locked_zones_count': 0,
        }

    accessible = get_accessible_texte_ids(conn, user) or set()
    req_by_texte = user.get('cicada_requests_by_texte') or {}
    org_site_ids = _user_org_site_ids(conn, user)

    all_textes = conn.execute(
        """
        SELECT t.id_texte, t.id_site, t.type_reglementation, t.nom_reglementation,
               t.type_texte, t.autorite, t.statut_texte, t.permanent_temporaire, t.date_fin,
               (SELECT COUNT(*) FROM cor_texte_zone tz WHERE tz.id_texte = t.id_texte) AS nb_zones,
               (SELECT COUNT(*) FROM t_disposition d WHERE d.id_texte = t.id_texte) AS nb_dispositions
        FROM t_texte t
        ORDER BY t.id_texte DESC
        """
    ).fetchall()

    site_ids = {int(t['id_site']) for t in all_textes if t.get('id_site') is not None}
    site_names = _site_names_map(conn, site_ids)

    pending: list[dict[str, Any]] = []
    other: list[dict[str, Any]] = []
    locked_texte_ids: list[int] = []

    for t in all_textes:
        tid = int(t['id_texte'])
        if tid in accessible:
            continue
        locked_texte_ids.append(tid)
        sid = clean_int_or_none(t.get('id_site'))
        req = req_by_texte.get(tid)
        in_user_org = sid is not None and sid in org_site_ids
        base = {
            'id_texte': tid,
            'resource_id': f'texte:{tid}',
            'id_site': sid,
            'nom_site': site_names.get(sid, '') if sid is not None else '',
            'in_user_organisme': in_user_org,
            'type_reglementation': t.get('type_reglementation') or '',
            'nom_reglementation': t.get('nom_reglementation') or '',
            'type_texte': t.get('type_texte') or '',
            'autorite': t.get('autorite') or '',
            'statut_texte': t.get('statut_texte') or '',
            'permanent_temporaire': bool(t.get('permanent_temporaire', True)),
            'date_fin': t.get('date_fin') or '',
            'nb_zones': int(t.get('nb_zones') or 0),
            'nb_dispositions': int(t.get('nb_dispositions') or 0),
        }
        if req and req.get('status') == 'pending':
            pending.append({
                **base,
                'request_id': req.get('id'),
                'access_status': 'pending',
                'justification': req.get('justification') or '',
                'requested_at': req.get('created_at') or '',
            })
        else:
            other.append({
                **base,
                'access_status': req.get('status', 'none') if req else 'none',
                'decided_at': (req.get('validated_at') or '') if req else '',
                'decision_comment': (req.get('comment') or '') if req else '',
            })

    other.sort(key=lambda item: (0 if item['in_user_organisme'] else 1, -item['id_texte']))

    locked_zones_count = 0
    if locked_texte_ids:
        row_z = conn.execute(
            'SELECT COUNT(DISTINCT id_zone) AS n FROM cor_texte_zone WHERE id_texte = ANY(%s)',
            (locked_texte_ids,),
        ).fetchone()
        locked_zones_count = int(row_z['n']) if row_z else 0

    return {
        'requires_access': True,
        'pending': pending,
        'other': other,
        'locked_zones_count': locked_zones_count,
    }


def get_resource_metadata(conn: Any, resource_id: str) -> dict[str, Any] | None:
    """
    Certifie l'existence d'une ressource (`texte:<id>`) et retourne son libellé
    officiel pour le contrôle serveur-à-serveur du noyau CICADA (`/_cicada/resources/<id>`).
    """
    tid = _parse_texte_resource_id(resource_id)
    if tid is None:
        return None
    row = conn.execute(
        'SELECT id_texte, nom_reglementation, titre_texte, id_site FROM t_texte WHERE id_texte = %s',
        (tid,),
    ).fetchone()
    if not row:
        return None
    label = (
        clean_str(row.get('nom_reglementation'), 255)
        or clean_str(row.get('titre_texte'), 255)
        or f'Texte #{tid}'
    )
    return {
        'resource_id': f'texte:{tid}',
        'label': label,
        'requestable': True,
        'id_site': clean_int_or_none(row.get('id_site')),
    }
