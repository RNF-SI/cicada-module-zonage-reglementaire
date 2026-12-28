"""
Vues et serveur HTTP du module Docker CICADA « Zonages réglementaires ».
Lecture publique pour tous les utilisateurs ; écriture contrôlée par rôle réglementaire.
"""
from __future__ import annotations

import base64
from datetime import date
import hmac
import html
import json
import mimetypes
import re
import socket
import threading
import uuid
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

from apps.core import access, bridge, db
from apps.core.http_utils import (
    clean_int_or_none,
    clean_str,
    guess_static_content_type,
    parse_int_list,
    sanitize_filename,
)
from apps.referentiel import (
    ACTIVITES_BY_CODE,
    QUALIFICATIFS_BY_CODE,
    export_cicada_referentiel_csv,
    get_referentiel_payload,
    list_cicada_referentiels,
)
from config import settings

from . import geo_utils, repository, seed, services_export, services_import

LOCK = threading.Lock()
VALID_THEMES = frozenset({'primary', 'terra-cotta', 'salmon', 'yellow'})
VALID_TYPES_PORTEE = repository.VALID_TYPES_PORTEE
VALID_CONNECTORS = repository.VALID_CONNECTORS
RE_SAFE_ICON = re.compile(r'^fi-rr-[a-z0-9-]+$')
RE_SAFE_ORIGIN_HOST = re.compile(r'^[a-z0-9.\[\]:-]+$')


def _normalize_origin(raw: str | None) -> str:
    """Valide et normalise une origine Web canonique `scheme://host[:port]` (RFC 6454)."""
    val = str(raw or '').strip()
    if not val:
        return ''
    parsed = urlparse(val)
    scheme = (parsed.scheme or '').lower()
    host = (parsed.hostname or '').lower()
    if (
        scheme not in ('http', 'https')
        or not host
        or not RE_SAFE_ORIGIN_HOST.match(host)
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in ('', '/')
        or parsed.params
        or parsed.query
        or parsed.fragment
    ):
        return ''
    try:
        port = parsed.port
    except ValueError:
        return ''
    if ':' in host and not host.startswith('['):
        host = f'[{host}]'
    default_port = 443 if scheme == 'https' else 80
    if port and port != default_port:
        return f'{scheme}://{host}:{port}'
    return f'{scheme}://{host}'


def _clean_http_url(val: Any, max_len: int = 500) -> str:
    cleaned = clean_str(val, max_len)
    if not cleaned:
        return ''
    parsed = urlparse(cleaned)
    if (parsed.scheme or '').lower() not in ('http', 'https') or not parsed.netloc:
        raise ValueError("L'URL du texte doit commencer par http:// ou https://.")
    return cleaned


class ZonagesHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt: str, *args: Any) -> None:
        print(f'[{settings.MODULE_CODE}] {self.address_string()} - {fmt % args}', flush=True)

    def _send_bytes(
        self,
        raw: bytes,
        content_type: str,
        code: int = 200,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(code)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(raw)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(raw)

    def _send_json(
        self,
        payload: Any,
        code: int = 200,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        headers = {'Cache-Control': 'no-store'}
        if extra_headers:
            headers.update(extra_headers)
        self._send_bytes(raw, 'application/json; charset=utf-8', code=code, extra_headers=headers)

    def _max_upload_mb(self) -> int:
        raw = (self.headers.get('X-Cicada-Max-Upload-MB') or '').strip()
        if raw.isdigit() and int(raw) >= 1:
            return min(int(raw), settings.MAX_UPLOAD_MB_CEILING)
        return settings.DEFAULT_MAX_UPLOAD_MB

    def _max_upload_bytes(self) -> int:
        return self._max_upload_mb() * 1024 * 1024

    def _read_raw_body(self) -> bytes:
        length = int(self.headers.get('Content-Length', '0') or '0')
        if length <= 0:
            return b''
        limit_mb = self._max_upload_mb()
        if length > limit_mb * 1024 * 1024:
            raise ValueError(f'Corps de requête trop volumineux (max {limit_mb} Mo).')
        return self.rfile.read(length)

    def _read_json_body(self) -> dict[str, Any]:
        raw = self._read_raw_body()
        if not raw:
            return {}
        data = json.loads(raw.decode('utf-8'))
        if not isinstance(data, dict):
            raise ValueError('Un objet JSON est attendu.')
        return data

    def _cicada_user_name(self) -> str:
        return (self.headers.get('X-Cicada-User-Name') or '').strip()

    def _cicada_host_origin(self) -> str:
        return _normalize_origin(self.headers.get('X-Cicada-Host-Origin'))

    def _require_internal_secret(self) -> bool:
        expected = getattr(settings, 'CICADA_INTERNAL_SECRET', '')
        if not expected:
            return True
        provided = (self.headers.get('X-Cicada-Internal-Secret') or '').strip()
        if not provided or not hmac.compare_digest(provided, expected):
            self.close_connection = True
            self._send_json(
                {'detail': 'Appel refusé : jeton interne du proxy CICADA absent ou invalide.'},
                code=403,
            )
            return False
        return True

    def _resolve_user(self) -> dict[str, Any]:
        return access.resolve_user(self.headers)

    def _require_super_admin(self) -> dict[str, Any] | None:
        user = self._resolve_user()
        if not user.get('is_super_admin'):
            self._send_json(
                {'detail': 'Action réservée aux super administrateurs CICADA.'},
                code=403,
            )
            return None
        return user

    def _check_texte_exists(self, conn: Any, tid: int) -> dict[str, Any] | None:
        row = conn.execute(
            'SELECT id_texte, id_site, created_by_id FROM t_texte WHERE id_texte = %s',
            (tid,),
        ).fetchone()
        if not row:
            self._send_json({'detail': 'Texte introuvable.'}, code=404)
            return None
        return row

    def _check_texte_write(
        self,
        conn: Any,
        user: dict[str, Any],
        tid: int,
        scope: dict[str, Any] | None = None,
    ) -> bool:
        row = self._check_texte_exists(conn, tid)
        if not row:
            return False
        sc = scope if scope is not None else access.compute_write_scope(conn, user)
        sids = access.get_texte_site_ids(conn, tid, row.get('id_site'))
        if not access.get_texte_edit_source(sc, user, row, site_ids=sids):
            self._send_json(
                {
                    'detail': (
                        "Vous n'avez pas les droits de modification sur ce texte réglementaire. "
                        "Seuls les référents OG, référents OG réglementaires, référents site "
                        "ou super administrateurs peuvent modifier les données de ce site."
                    )
                },
                code=403,
            )
            return False
        return True

    def _check_zone_write(
        self,
        conn: Any,
        user: dict[str, Any],
        zid: int,
        scope: dict[str, Any] | None = None,
        require_all_textes: bool = False,
    ) -> bool:
        exists = conn.execute('SELECT 1 FROM t_zone WHERE id_zone = %s', (zid,)).fetchone()
        if not exists:
            self._send_json({'detail': 'Zone introuvable.'}, code=404)
            return False
        sc = scope if scope is not None else access.compute_write_scope(conn, user)
        if not access.user_can_edit_zone(
            conn,
            user,
            zid,
            scope=sc,
            require_all_textes=require_all_textes,
        ):
            msg = (
                "Vous n'avez pas les droits de suppression sur cette zone géographique "
                "(elle est rattachée à un texte hors de votre périmètre d'édition)."
                if require_all_textes
                else "Vous n'avez pas les droits de modification sur cette zone géographique."
            )
            self._send_json({'detail': msg}, code=403)
            return False
        return True

    def _check_texte_not_locked(self, conn: Any, tid: int) -> bool:
        row = conn.execute(
            'SELECT nom_reglementation, date_validation FROM t_texte WHERE id_texte = %s',
            (tid,),
        ).fetchone()
        if row and (row.get('date_validation') or '').strip():
            self._send_json(
                {
                    'detail': (
                        "Ce texte réglementaire est validé et verrouillé en lecture seule. "
                        "Cliquez sur « Modifier ce texte » pour le repasser en cours d'intégration."
                    )
                },
                code=409,
            )
            return False
        return True

    def _check_zone_not_locked(
        self,
        conn: Any,
        zid: int,
        extra_texte_ids: list[int] | None = None,
    ) -> bool:
        locked_rows = conn.execute(
            "SELECT t.id_texte, t.nom_reglementation "
            "FROM t_texte t "
            "JOIN cor_texte_zone tz ON tz.id_texte = t.id_texte "
            "WHERE tz.id_zone = %s AND COALESCE(TRIM(t.date_validation), '') <> '' "
            "ORDER BY t.id_texte",
            (zid,),
        ).fetchall()
        locked_names = [str(r.get('nom_reglementation') or f"#{r['id_texte']}") for r in locked_rows]
        if extra_texte_ids:
            for tid in extra_texte_ids:
                trow = conn.execute(
                    'SELECT nom_reglementation, date_validation FROM t_texte WHERE id_texte = %s',
                    (tid,),
                ).fetchone()
                if trow and (trow.get('date_validation') or '').strip():
                    name = str(trow.get('nom_reglementation') or f'#{tid}')
                    if name not in locked_names:
                        locked_names.append(name)
        if locked_names:
            joined = ', '.join(f'« {n} »' for n in locked_names)
            self._send_json(
                {
                    'detail': (
                        f"Cette zone est rattachée à un texte validé verrouillé en lecture seule ({joined}). "
                        "Repassez ce texte en cours d'intégration avant de modifier ou supprimer la zone."
                    )
                },
                code=409,
            )
            return False
        return True

    def _serve_index(self, qs: dict[str, list[str]]) -> None:
        target = (settings.FRONTEND_DIR / 'index.html').resolve()
        if not target.is_file():
            self._send_json({'detail': 'Fichier statique introuvable.'}, code=404)
            return
        content = target.read_text(encoding='utf-8')
        color = ((qs.get('color') or [''])[0] or '').strip()
        if color in VALID_THEMES:
            content = content.replace('data-theme="primary"', f'data-theme="{color}"', 1)
        name = ((qs.get('name') or [''])[0] or '').strip()[:100]
        if name:
            safe_name = html.escape(name, quote=True)
            content = re.sub(
                r'<title>[^<]*</title>',
                lambda _: f'<title>{safe_name} · CICADA</title>',
                content,
                count=1,
            ).replace(
                'id="breadcrumb-root-label">Zonages réglementaires</span>',
                f'id="breadcrumb-root-label">{safe_name}</span>',
                1,
            ).replace(
                'id="hero-title">Zonages réglementaires</h1>',
                f'id="hero-title">{safe_name}</h1>',
                1,
            )
        icon = ((qs.get('icon') or [''])[0] or '').strip()
        if RE_SAFE_ICON.match(icon):
            content = content.replace(
                'class="fi fi-rr-layers" id="hero-subtitle-icon"',
                f'class="fi {icon}" id="hero-subtitle-icon"',
                1,
            )
        host_origin = self._cicada_host_origin()
        safe_origin = html.escape(host_origin, quote=True) if host_origin else ''
        meta_tag = f'<meta name="cicada-host-origin" content="{safe_origin}" />'
        content, replaced = re.subn(
            r'<meta\s+name="cicada-host-origin"\s+content="[^"]*"\s*/?>',
            meta_tag,
            content,
            count=1,
        )
        if not replaced and '</head>' in content:
            content = content.replace('</head>', f'  {meta_tag}\n</head>', 1)
        self._send_bytes(
            content.encode('utf-8'),
            'text/html; charset=utf-8',
            code=200,
            extra_headers={'Cache-Control': 'no-store'},
        )

    def _serve_static(self, rel_path: str) -> None:
        clean = unquote(rel_path).lstrip('/')
        target = (settings.FRONTEND_DIR / clean).resolve()
        try:
            target.relative_to(settings.FRONTEND_DIR.resolve())
        except ValueError:
            self._send_json({'detail': 'Chemin non autorisé.'}, code=403)
            return
        if not target.is_file():
            self._send_json({'detail': 'Fichier statique introuvable.'}, code=404)
            return
        ctype = guess_static_content_type(target)
        self._send_bytes(target.read_bytes(), ctype, code=200)

    def _serve_document(self, filename: str) -> None:
        clean = Path(unquote(filename)).name
        with LOCK, db.get_conn() as conn:
            if not access.user_can_access_document(conn, clean):
                self._send_json({'detail': 'Document introuvable.'}, code=404)
                return
        target = (settings.DOCS_DIR / clean).resolve()
        try:
            target.relative_to(settings.DOCS_DIR.resolve())
        except ValueError:
            self._send_json({'detail': 'Chemin non autorisé.'}, code=403)
            return
        if not target.is_file():
            self._send_json({'detail': 'Document introuvable.'}, code=404)
            return
        ctype, _ = mimetypes.guess_type(str(target))
        self._send_bytes(
            target.read_bytes(),
            ctype or 'application/octet-stream',
            code=200,
            extra_headers={
                'Content-Disposition': f'attachment; filename="{clean}"',
                'X-Content-Type-Options': 'nosniff',
                'Cache-Control': 'no-store',
            },
        )

    def do_HEAD(self) -> None:
        self.do_GET()

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path.rstrip('/') or '/'
        qs = parse_qs(parsed.query)

        if path == '/health':
            try:
                with db.get_conn() as conn:
                    conn.execute('SELECT 1')
                self._send_json({
                    'status': 'ok',
                    'module': settings.MODULE_CODE,
                    'schema': settings.DB_SCHEMA,
                })
            except Exception as exc:
                self._send_json({'status': 'error', 'detail': str(exc)}, code=503)
            return

        if not self._require_internal_secret():
            return

        if path.startswith('/_cicada/resources/'):
            if self.headers.get('X-Cicada-Internal-Call') != '1':
                self._send_json(
                    {'detail': 'Endpoint interne réservé au noyau CICADA.'},
                    code=403,
                )
                return
            resource_id = unquote(path[len('/_cicada/resources/'):]).strip()
            with LOCK, db.get_conn() as conn:
                meta = access.get_resource_metadata(conn, resource_id)
            if not meta:
                self._send_json({'detail': 'Ressource introuvable.'}, code=404)
                return
            self._send_json(meta, code=200)
            return

        if path in ('/_cicada/referentiels', '/_cicada/referentiels/'):
            if self.headers.get('X-Cicada-Internal-Call') != '1':
                self._send_json(
                    {'detail': 'Endpoint interne réservé au noyau CICADA.'},
                    code=403,
                )
                return
            self._send_json({'referentiels': list_cicada_referentiels()}, code=200)
            return

        if path.startswith('/_cicada/referentiels/') and (
            path.endswith('/csv') or path.endswith('/csv/')
        ):
            if self.headers.get('X-Cicada-Internal-Call') != '1':
                self._send_json(
                    {'detail': 'Endpoint interne réservé au noyau CICADA.'},
                    code=403,
                )
                return
            trimmed = path[len('/_cicada/referentiels/'):].rstrip('/')
            ref_code = unquote(trimmed[:-len('/csv')]).strip()
            exported = export_cicada_referentiel_csv(ref_code)
            if exported is None:
                self._send_json({'detail': 'Référentiel introuvable.'}, code=404)
                return
            raw_csv, filename = exported
            self._send_bytes(
                raw_csv,
                'text/csv; charset=utf-8',
                code=200,
                extra_headers={
                    'Cache-Control': 'no-store',
                    'Content-Disposition': f'attachment; filename="{filename}"',
                },
            )
            return

        if path == '/':
            self._serve_index(qs)
            return

        if path.startswith('/static/'):
            self._serve_static(path[len('/static/'):])
            return

        if path.startswith('/api/documents/'):
            self._serve_document(path[len('/api/documents/'):])
            return

        if path == '/api/referentiel':
            self._send_json(get_referentiel_payload())
            return

        if path == '/api/cicada/sites':
            include_geom = ((qs.get('geom') or ['1'])[0] or '1').strip() != '0'
            with LOCK, db.get_conn() as conn:
                sql_sites = access.list_public_cicada_sites_ro(conn, include_geom=include_geom)
            if sql_sites is not None:
                self._send_json({
                    'available': True,
                    'read_only': True,
                    'count': len(sql_sites),
                    'items': sql_sites,
                })
                return
            token = self.headers.get('X-Cicada-Bridge-Token') or ''
            self._send_json(bridge.fetch_cicada_bridge(token, 'sites', parsed.query))
            return

        if path in ('/api/cicada/plans', '/api/cicada/organismes', '/api/cicada/me'):
            resource = path.rsplit('/', 1)[-1]
            token = self.headers.get('X-Cicada-Bridge-Token') or ''
            self._send_json(bridge.fetch_cicada_bridge(token, resource, parsed.query))
            return

        if path == '/api/context':
            user = self._resolve_user()
            with LOCK, db.get_conn() as conn:
                scope = access.compute_write_scope(conn, user)
                stats = repository.get_stats(conn, len(ACTIVITES_BY_CODE))
                db_info = db.get_db_status(conn)
            bridge_active = bool(settings.CICADA_CORE_API_URL and self.headers.get('X-Cicada-Bridge-Token'))
            self._send_json({
                'module_code': self.headers.get('X-Cicada-Module-Code', settings.MODULE_CODE),
                'base_path': self.headers.get('X-Cicada-Base-Path', settings.BASE_PATH),
                'host_origin': self._cicada_host_origin(),
                'max_upload_mb': self._max_upload_mb(),
                'user_id': str(user['id_role']) if user.get('id_role') is not None else '',
                'user_name': user.get('full_name') or self._cicada_user_name() or 'Utilisateur local',
                'role_level': user.get('role_level') or '',
                'role_label': user.get('role_label') or 'Utilisateur',
                'id_organisme': user.get('id_organisme'),
                'nom_organisme': user.get('nom_organisme') or '',
                'hostname': socket.gethostname(),
                'bridge_active': bridge_active,
                'db': db_info,
                'isolation_notice': (
                    f"PostgreSQL / PostGIS · schéma dédié {db_info['schema']} "
                    f"(rôle {db_info['role']} — noyau CICADA en lecture seule)"
                ),
                'stats': stats,
                'access': {
                    'requires_access': bool(user.get('requires_access')),
                    'is_super_admin': bool(user.get('is_super_admin')),
                    'has_global_access': True,
                    'has_global_write': bool(scope['has_global_write']),
                    'can_write_any': bool(scope['can_write_any']),
                    'is_org_admin': bool(user.get('is_org_admin')),
                    'accessible_site_ids': sorted(user.get('accessible_site_ids') or set()),
                    'editable_site_ids': sorted(scope['editable_site_ids']),
                    'editable_og_ids': sorted(scope['editable_og_ids']),
                    'referent_site_ids': sorted(scope['referent_site_ids']),
                    'approved_og_ids': sorted(scope['approved_og_ids']),
                    'approved_site_ids': sorted(scope['approved_site_ids']),
                    'active_roles': scope['active_roles'],
                },
            })
            return

        if path == '/api/access/catalog':
            user = self._resolve_user()
            with LOCK, db.get_conn() as conn:
                catalog = access.list_access_catalog(conn, user)
            self._send_json(catalog)
            return

        if path == '/api/textes':
            user = self._resolve_user()
            with LOCK, db.get_conn() as conn:
                scope = access.compute_write_scope(conn, user)
                edit_sources = (
                    None
                    if scope['has_global_write']
                    else access.get_editable_texte_sources(conn, user, scope=scope)
                )
                items = repository.list_textes(
                    conn,
                    edit_sources=edit_sources,
                    has_global_write=scope['has_global_write'],
                    user=user,
                )
            self._send_json({'items': items})
            return

        m_texte = re.fullmatch(r'/api/textes/(\d+)', path)
        if m_texte:
            user = self._resolve_user()
            tid = int(m_texte.group(1))
            with LOCK, db.get_conn() as conn:
                row = self._check_texte_exists(conn, tid)
                if not row:
                    return
                scope = access.compute_write_scope(conn, user)
                sids = access.get_texte_site_ids(conn, tid, row.get('id_site'))
                edit_src = access.get_texte_edit_source(scope, user, row, site_ids=sids)
                item = repository.get_texte(conn, tid, edit_source=edit_src, user=user)
            if not item:
                self._send_json({'detail': 'Texte introuvable.'}, code=404)
                return
            self._send_json(item)
            return

        if path == '/api/zones':
            user = self._resolve_user()
            id_texte = clean_int_or_none((qs.get('id_texte') or [None])[0])
            with LOCK, db.get_conn() as conn:
                scope = access.compute_write_scope(conn, user)
                editable_tids = (
                    None
                    if scope['has_global_write']
                    else set(access.get_editable_texte_sources(conn, user, scope=scope).keys())
                )
                items = repository.list_zones(
                    conn,
                    id_texte=id_texte,
                    user=user,
                    scope=scope,
                    editable_texte_ids=editable_tids,
                )
            self._send_json({'items': items})
            return

        if path == '/api/dispositions':
            user = self._resolve_user()
            id_texte = clean_int_or_none((qs.get('id_texte') or [None])[0])
            id_zone = clean_int_or_none((qs.get('id_zone') or [None])[0])
            type_portee = (qs.get('type_portee') or [''])[0].strip()
            regime = (qs.get('regime') or [''])[0].strip()
            q = (qs.get('q') or [''])[0].strip()
            with LOCK, db.get_conn() as conn:
                scope = access.compute_write_scope(conn, user)
                editable_tids = (
                    None
                    if scope['has_global_write']
                    else set(access.get_editable_texte_sources(conn, user, scope=scope).keys())
                )
                items = repository.list_dispositions(
                    conn,
                    id_texte=id_texte,
                    id_zone=id_zone,
                    type_portee=type_portee,
                    regime=regime,
                    query=q,
                    editable_texte_ids=editable_tids,
                    has_global_write=scope['has_global_write'],
                )
            self._send_json({'items': items})
            return

        if path == '/api/import/schema':
            self._send_json(services_import.get_import_schema())
            return

        if path == '/api/import/template':
            fmt = ((qs.get('format') or ['xlsx'])[0] or 'xlsx').strip().lower()
            id_texte = clean_int_or_none((qs.get('id_texte') or [None])[0])
            if fmt == 'csv':
                raw_csv = services_import.build_template_csv_bytes()
                self._send_bytes(
                    raw_csv,
                    'text/csv; charset=utf-8',
                    extra_headers={
                        'Content-Disposition': 'attachment; filename="modele_import_dispositions.csv"',
                        'Cache-Control': 'no-store',
                        'X-Content-Type-Options': 'nosniff',
                    },
                )
                return
            zone_names: list[str] = []
            if id_texte is not None:
                with LOCK, db.get_conn() as conn:
                    zone_names = [
                        str(z.get('nom_zone') or '').strip()
                        for z in repository.list_zones(conn, id_texte=id_texte)
                        if str(z.get('nom_zone') or '').strip()
                    ]
            raw_xlsx = services_import.build_template_xlsx_bytes(zone_names=zone_names)
            self._send_bytes(
                raw_xlsx,
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                extra_headers={
                    'Content-Disposition': 'attachment; filename="modele_import_dispositions.xlsx"',
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                },
            )
            return

        if path == '/api/import/example':
            raw_xlsx = services_import.build_example_xlsx_bytes()
            self._send_bytes(
                raw_xlsx,
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                extra_headers={
                    'Content-Disposition': 'attachment; filename="exemple_zonages_reglementaires.xlsx"',
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                },
            )
            return

        if path in (
            '/api/export/xlsx',
            '/api/export/json',
            '/api/export/csv',
            '/api/export/zones-csv',
            '/api/export/geojson',
            '/api/export/kml',
            '/api/export/docx',
        ):
            id_texte = clean_int_or_none((qs.get('id_texte') or [None])[0])
            id_zone = clean_int_or_none((qs.get('id_zone') or [None])[0])
            scope_suffix = ''
            if id_texte is not None:
                scope_suffix += f'_texte_{id_texte}'
            if id_zone is not None:
                scope_suffix += f'_zone_{id_zone}'

            if path == '/api/export/xlsx':
                with LOCK, db.get_conn() as conn:
                    raw = services_import.build_raw_xlsx_export_bytes(
                        conn, id_texte=id_texte, id_zone=id_zone,
                    )
                filename = (
                    f'zonage{scope_suffix}_donnees_brutes.xlsx'
                    if scope_suffix
                    else 'zonages_reglementaires_donnees_brutes.xlsx'
                )
                self._send_bytes(
                    raw,
                    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    extra_headers={
                        'Content-Disposition': f'attachment; filename="{filename}"',
                        'Cache-Control': 'no-store',
                        'X-Content-Type-Options': 'nosniff',
                    },
                )
                return

            if path == '/api/export/json':
                with LOCK, db.get_conn() as conn:
                    payload = services_export.build_json_export(
                        conn, id_texte=id_texte, id_zone=id_zone,
                    )
                filename = (
                    f'zonage{scope_suffix}_standard.json'
                    if scope_suffix
                    else 'zonages_reglementaires_standard.json'
                )
                self._send_json(
                    payload,
                    extra_headers={
                        'Content-Disposition': f'attachment; filename="{filename}"',
                        'X-Content-Type-Options': 'nosniff',
                    },
                )
                return

            if path == '/api/export/csv':
                with LOCK, db.get_conn() as conn:
                    raw = services_export.build_csv_export_bytes(
                        conn, id_texte=id_texte, id_zone=id_zone,
                    )
                filename = f'dispositions_reglementaires{scope_suffix}.csv'
                self._send_bytes(
                    raw,
                    'text/csv; charset=utf-8',
                    extra_headers={
                        'Content-Disposition': f'attachment; filename="{filename}"',
                        'Cache-Control': 'no-store',
                        'X-Content-Type-Options': 'nosniff',
                    },
                )
                return

            if path == '/api/export/zones-csv':
                with LOCK, db.get_conn() as conn:
                    raw = services_export.build_zones_csv_export_bytes(
                        conn, id_texte=id_texte, id_zone=id_zone,
                    )
                filename = f'zones_reglementaires{scope_suffix}.csv'
                self._send_bytes(
                    raw,
                    'text/csv; charset=utf-8',
                    extra_headers={
                        'Content-Disposition': f'attachment; filename="{filename}"',
                        'Cache-Control': 'no-store',
                        'X-Content-Type-Options': 'nosniff',
                    },
                )
                return

            if path == '/api/export/geojson':
                with LOCK, db.get_conn() as conn:
                    fc = services_export.build_geojson_export(
                        conn, id_texte=id_texte, id_zone=id_zone,
                    )
                filename = f'zones_reglementaires{scope_suffix}.geojson'
                self._send_json(
                    fc,
                    extra_headers={
                        'Content-Disposition': f'attachment; filename="{filename}"',
                        'X-Content-Type-Options': 'nosniff',
                    },
                )
                return

            if path == '/api/export/kml':
                with LOCK, db.get_conn() as conn:
                    raw = services_export.build_kml_export_bytes(
                        conn, id_texte=id_texte, id_zone=id_zone,
                    )
                filename = f'zones_reglementaires{scope_suffix}.kml'
                self._send_bytes(
                    raw,
                    'application/vnd.google-earth.kml+xml; charset=utf-8',
                    extra_headers={
                        'Content-Disposition': f'attachment; filename="{filename}"',
                        'Cache-Control': 'no-store',
                        'X-Content-Type-Options': 'nosniff',
                    },
                )
                return

            if path == '/api/export/docx':
                with LOCK, db.get_conn() as conn:
                    raw = services_export.build_fiche_docx_export_bytes(
                        conn, id_texte=id_texte, id_zone=id_zone,
                    )
                filename = f'fiche_zonage{scope_suffix}.docx'
                self._send_bytes(
                    raw,
                    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                    extra_headers={
                        'Content-Disposition': f'attachment; filename="{filename}"',
                        'Cache-Control': 'no-store',
                        'X-Content-Type-Options': 'nosniff',
                    },
                )
                return

        if not path.startswith('/api/') and not path.startswith('/_cicada/'):
            rel = unquote(path).lstrip('/')
            if rel:
                candidate = (settings.FRONTEND_DIR / rel).resolve()
                try:
                    candidate.relative_to(settings.FRONTEND_DIR.resolve())
                except ValueError:
                    self._send_json({'detail': 'Chemin non autorisé.'}, code=403)
                    return
                if candidate.is_file():
                    self._serve_static(rel)
                    return

        self._send_json({'detail': 'Ressource introuvable.'}, code=404)

    def do_POST(self) -> None:
        if not self._require_internal_secret():
            return
        parsed = urlparse(self.path)
        path = parsed.path.rstrip('/')
        content_type = (self.headers.get('Content-Type') or '').split(';')[0].strip().lower()

        m_doc = re.fullmatch(r'/api/textes/(\d+)/document', path)
        if m_doc and content_type != 'application/json':
            user = self._resolve_user()
            qs = parse_qs(parsed.query)
            filename = clean_str((qs.get('filename') or [''])[0], 180)
            try:
                raw = self._read_raw_body()
            except ValueError as exc:
                self.close_connection = True
                self._send_json({'detail': str(exc)}, code=413)
                return
            self._save_texte_document_bytes(int(m_doc.group(1)), filename, raw, user)
            return

        m_imp_val = re.fullmatch(r'/api/textes/(\d+)/import/validate', path)
        m_imp_exec = re.fullmatch(r'/api/textes/(\d+)/import/execute', path)
        if (m_imp_val or m_imp_exec) and content_type != 'application/json':
            user = self._resolve_user()
            qs = parse_qs(parsed.query)
            filename = clean_str((qs.get('filename') or [''])[0], 180)
            mode = clean_str((qs.get('mode') or ['create'])[0], 20) or 'create'
            try:
                raw = self._read_raw_body()
            except ValueError as exc:
                self.close_connection = True
                self._send_json({'detail': str(exc)}, code=413)
                return
            tid = int((m_imp_val or m_imp_exec).group(1))
            self._handle_texte_import_file(
                tid, filename, raw, mode, user, execute=bool(m_imp_exec),
            )
            return

        try:
            data = self._read_json_body()
        except ValueError as exc:
            self._send_json({'detail': str(exc)}, code=400)
            return

        if path == '/api/demo/reset':
            admin_user = self._require_super_admin()
            if not admin_user:
                return
            with LOCK:
                seed.reset_demo_data()
            self._send_json({'status': 'ok', 'detail': 'Données de démonstration réinitialisées.'})
            return

        user = self._resolve_user()

        if path == '/api/textes':
            self._create_texte(data, user)
            return

        if m_doc:
            self._upload_texte_document(int(m_doc.group(1)), data, user)
            return

        if m_imp_val or m_imp_exec:
            tid = int((m_imp_val or m_imp_exec).group(1))
            filename = clean_str(data.get('filename'), 180)
            mode = clean_str(data.get('mode'), 20) or 'create'
            content_b64 = data.get('content_base64') or ''
            if not content_b64:
                self._send_json({'detail': 'Contenu de fichier obligatoire.'}, code=400)
                return
            try:
                raw = base64.b64decode(content_b64)
            except Exception:
                self._send_json({'detail': 'Contenu base64 invalide.'}, code=400)
                return
            self._handle_texte_import_file(
                tid, filename, raw, mode, user, execute=bool(m_imp_exec),
            )
            return

        m_imp_val_data = re.fullmatch(r'/api/textes/(\d+)/import/validate-data', path)
        if m_imp_val_data:
            self._handle_texte_import_data(
                int(m_imp_val_data.group(1)), data, user, execute=False,
            )
            return

        m_imp_exec_data = re.fullmatch(r'/api/textes/(\d+)/import/execute-data', path)
        if m_imp_exec_data:
            self._handle_texte_import_data(
                int(m_imp_exec_data.group(1)), data, user, execute=True,
            )
            return

        m_val = re.fullmatch(r'/api/textes/(\d+)/validate', path)
        if m_val:
            self._validate_texte(int(m_val.group(1)), user)
            return

        m_unval = re.fullmatch(r'/api/textes/(\d+)/unvalidate', path)
        if m_unval:
            self._unvalidate_texte(int(m_unval.group(1)), user)
            return

        m_cover = re.fullmatch(r'/api/textes/(\d+)/cover-sites', path)
        if m_cover:
            self._cover_texte_sites(int(m_cover.group(1)), data, user)
            return

        m_tz = re.fullmatch(r'/api/textes/(\d+)/zones', path)
        if m_tz:
            self._link_texte_zone(int(m_tz.group(1)), data, user)
            return

        if path == '/api/zones':
            self._create_zone(data, user)
            return

        if path == '/api/dispositions':
            self._create_dispositions(data, user)
            return

        self._send_json({'detail': 'Ressource introuvable.'}, code=404)

    def do_PUT(self) -> None:
        if not self._require_internal_secret():
            return
        path = urlparse(self.path).path.rstrip('/')
        try:
            data = self._read_json_body()
        except ValueError as exc:
            self._send_json({'detail': str(exc)}, code=400)
            return

        user = self._resolve_user()

        m_texte = re.fullmatch(r'/api/textes/(\d+)', path)
        if m_texte:
            self._update_texte(int(m_texte.group(1)), data, user)
            return

        m_zone = re.fullmatch(r'/api/zones/(\d+)', path)
        if m_zone:
            self._update_zone(int(m_zone.group(1)), data, user)
            return

        m_disp = re.fullmatch(r'/api/dispositions/(\d+)', path)
        if m_disp:
            self._update_disposition(int(m_disp.group(1)), data, user)
            return

        self._send_json({'detail': 'Ressource introuvable.'}, code=404)

    def do_DELETE(self) -> None:
        if not self._require_internal_secret():
            return
        path = urlparse(self.path).path.rstrip('/')
        user = self._resolve_user()

        m_tz = re.fullmatch(r'/api/textes/(\d+)/zones/(\d+)', path)
        if m_tz:
            tid, zid = int(m_tz.group(1)), int(m_tz.group(2))
            with LOCK, db.get_conn() as conn:
                scope = access.compute_write_scope(conn, user)
                if not self._check_texte_write(conn, user, tid, scope=scope):
                    return
                if not self._check_texte_not_locked(conn, tid):
                    return
                conn.execute('DELETE FROM cor_texte_zone WHERE id_texte = %s AND id_zone = %s', (tid, zid))
            self._send_bytes(b'', 'text/plain', code=204)
            return

        m_texte = re.fullmatch(r'/api/textes/(\d+)', path)
        if m_texte:
            tid = int(m_texte.group(1))
            with LOCK, db.get_conn() as conn:
                scope = access.compute_write_scope(conn, user)
                if not self._check_texte_write(conn, user, tid, scope=scope):
                    return
                if not self._check_texte_not_locked(conn, tid):
                    return
                conn.execute('DELETE FROM t_texte WHERE id_texte = %s', (tid,))
            self._send_bytes(b'', 'text/plain', code=204)
            return

        m_zone = re.fullmatch(r'/api/zones/(\d+)', path)
        if m_zone:
            zid = int(m_zone.group(1))
            with LOCK, db.get_conn() as conn:
                scope = access.compute_write_scope(conn, user)
                if not self._check_zone_write(conn, user, zid, scope=scope, require_all_textes=True):
                    return
                if not self._check_zone_not_locked(conn, zid):
                    return
                conn.execute('DELETE FROM t_zone WHERE id_zone = %s', (zid,))
            self._send_bytes(b'', 'text/plain', code=204)
            return

        m_disp = re.fullmatch(r'/api/dispositions/(\d+)', path)
        if m_disp:
            did = int(m_disp.group(1))
            with LOCK, db.get_conn() as conn:
                disp = conn.execute('SELECT id_texte FROM t_disposition WHERE id_disposition = %s', (did,)).fetchone()
                if not disp:
                    self._send_json({'detail': 'Disposition introuvable.'}, code=404)
                    return
                scope = access.compute_write_scope(conn, user)
                if not self._check_texte_write(conn, user, int(disp['id_texte']), scope=scope):
                    return
                if not self._check_texte_not_locked(conn, int(disp['id_texte'])):
                    return
                conn.execute('DELETE FROM t_disposition WHERE id_disposition = %s', (did,))
            self._send_bytes(b'', 'text/plain', code=204)
            return

        self._send_json({'detail': 'Ressource introuvable.'}, code=404)

    # --- Handlers métier ---

    @staticmethod
    def _extract_texte_site_ids(data: dict[str, Any]) -> list[int]:
        if 'site_ids' in data and isinstance(data['site_ids'], list):
            return parse_int_list(data['site_ids'])
        single_sid = clean_int_or_none(data.get('id_site'))
        return [single_sid] if single_sid is not None else []

    @staticmethod
    def _ensure_full_site_zones(
        conn: Any,
        tid: int,
        site_ids: list[int],
        user: dict[str, Any],
        fallback_site_geoms: Any = None,
    ) -> int:
        """
        Crée et associe automatiquement une zone par site rattaché si le texte couvre
        l'intégralité du périmètre du/des site(s), sans dupliquer une zone déjà présente.
        """
        if not site_ids:
            return 0
        existing_rows = conn.execute(
            'SELECT z.source_site_id FROM t_zone z '
            'JOIN cor_texte_zone tz ON tz.id_zone = z.id_zone '
            'WHERE tz.id_texte = %s AND z.source_site_id IS NOT NULL',
            (tid,),
        ).fetchall()
        covered_sids = {
            int(r['source_site_id'])
            for r in existing_rows
            if clean_int_or_none(r.get('source_site_id')) is not None
        }
        missing_sids = [sid for sid in site_ids if sid not in covered_sids]
        if not missing_sids:
            return 0

        sql_sites = access.get_cicada_sites_by_ids_ro(conn, missing_sids, include_geom=True)
        site_names = access.get_site_names_map(conn, set(missing_sids))
        fb_map = fallback_site_geoms if isinstance(fallback_site_geoms, dict) else {}

        created_count = 0
        for sid in missing_sids:
            info = sql_sites.get(sid) or {}
            fb = fb_map.get(str(sid)) or fb_map.get(sid) or {}
            if not isinstance(fb, dict):
                fb = {}
            site_name = (
                clean_str(info.get('nom_site'), 200)
                or clean_str(site_names.get(sid), 200)
                or clean_str(fb.get('nom_site'), 200)
                or f'Site #{sid}'
            )
            raw_geom = info.get('geom') if info.get('geom') is not None else fb.get('geom')
            geom_str: str | None = None
            if raw_geom:
                try:
                    geom_str = geo_utils.validate_wgs84_geojson(raw_geom)
                except ValueError:
                    geom_str = None

            nom_zone = clean_str(f'Périmètre complet — {site_name}', 250)
            desc = clean_str(f'Périmètre intégral du site « {site_name} »', 3000)
            if geom_str:
                zid = conn.execute(
                    'INSERT INTO t_zone (nom_zone, description, geom, source_site_id, created_by_id) '
                    'VALUES (%s, %s, ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326), %s, %s) RETURNING id_zone',
                    (nom_zone, desc, geom_str, sid, user.get('id_role')),
                ).fetchone()['id_zone']
            else:
                zid = conn.execute(
                    'INSERT INTO t_zone (nom_zone, description, geom, source_site_id, created_by_id) '
                    'VALUES (%s, %s, NULL, %s, %s) RETURNING id_zone',
                    (nom_zone, desc, sid, user.get('id_role')),
                ).fetchone()['id_zone']
            conn.execute(
                'INSERT INTO cor_texte_zone (id_texte, id_zone) VALUES (%s, %s) ON CONFLICT DO NOTHING',
                (tid, zid),
            )
            created_count += 1
        return created_count

    def _create_texte(self, data: dict[str, Any], user: dict[str, Any]) -> None:
        nom = clean_str(data.get('nom_reglementation'), 300)
        titre = clean_str(data.get('titre_texte'), 600)
        if not nom or not titre:
            self._send_json(
                {'detail': 'Le nom usuel de la réglementation et le titre complet du texte sont obligatoires.'},
                code=400,
            )
            return

        site_ids = self._extract_texte_site_ids(data)
        id_site = site_ids[0] if site_ids else None
        couvre_site_entier = bool(data.get('couvre_site_entier', False))
        permanent = bool(data.get('permanent_temporaire', True))
        date_fin = '' if permanent else clean_str(data.get('date_fin'), 30)
        auteur = clean_str(data.get('auteur_saisie'), 200) or user.get('full_name') or self._cicada_user_name() or 'Utilisateur CICADA'
        try:
            url_texte = _clean_http_url(data.get('url'), 500)
        except ValueError as exc:
            self._send_json({'detail': str(exc)}, code=400)
            return

        with LOCK, db.get_conn() as conn:
            scope = access.compute_write_scope(conn, user)
            if not scope['can_write_any']:
                self._send_json(
                    {
                        'detail': (
                            "Vous êtes en lecture seule sur les zonages réglementaires. "
                            "Demandez un rôle Référent OG réglementaire ou Référent site réglementaire."
                        )
                    },
                    code=403,
                )
                return
            if not scope['has_global_write']:
                if not site_ids:
                    self._send_json(
                        {'detail': "Vous devez rattacher le texte à au moins un site CICADA sur lequel vous disposez d'un droit d'édition."},
                        code=403,
                    )
                    return
                for sid in site_ids:
                    if not access.user_can_create_texte_for_site(scope, sid):
                        self._send_json(
                            {'detail': "Vous ne disposez pas des droits d'édition sur un ou plusieurs sites CICADA sélectionnés."},
                            code=403,
                        )
                        return

            id_modifie = clean_int_or_none(data.get('id_texte_modifie'))
            abroger_precedent = bool(data.get('abroger_texte_precedent', False))
            if id_modifie is not None:
                if not self._check_texte_exists(conn, id_modifie):
                    return
                if abroger_precedent and not access.user_can_edit_texte(
                    conn, user, id_modifie, scope=scope,
                ):
                    self._send_json(
                        {
                            'detail': (
                                "Vous n'avez pas les droits de modification nécessaires "
                                "pour abroger le texte antérieur sélectionné."
                            )
                        },
                        code=403,
                    )
                    return

            zone_ids = parse_int_list(data.get('zone_ids'))
            for zid in zone_ids:
                if not self._check_zone_write(conn, user, zid, scope=scope):
                    return

            tid = conn.execute(
                """
                INSERT INTO t_texte (
                    id_site, type_reglementation, nom_reglementation, type_texte, titre_texte,
                    ref, url, document, autorite, statut_texte, permanent_temporaire,
                    date_signature, date_publication, date_entree_vigueur, date_fin, periode,
                    id_texte_modifie, auteur_saisie, date_validation, validateur,
                    couvre_site_entier, created_by_id
                ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                RETURNING id_texte
                """,
                (
                    id_site,
                    clean_str(data.get('type_reglementation'), 200),
                    nom,
                    clean_str(data.get('type_texte'), 200),
                    titre,
                    clean_str(data.get('ref'), 150),
                    url_texte,
                    clean_str(data.get('document'), 300),
                    clean_str(data.get('autorite'), 300),
                    clean_str(data.get('statut_texte'), 100) or 'En vigueur',
                    permanent,
                    clean_str(data.get('date_signature'), 30),
                    clean_str(data.get('date_publication'), 30),
                    clean_str(data.get('date_entree_vigueur'), 30),
                    date_fin,
                    clean_str(data.get('periode'), 400),
                    id_modifie,
                    auteur,
                    '',
                    '',
                    couvre_site_entier,
                    user.get('id_role'),
                ),
            ).fetchone()['id_texte']
            for sid in site_ids:
                conn.execute(
                    'INSERT INTO cor_texte_site (id_texte, id_site) VALUES (%s, %s) ON CONFLICT DO NOTHING',
                    (tid, sid),
                )
            for zid in zone_ids:
                conn.execute(
                    'INSERT INTO cor_texte_zone (id_texte, id_zone) VALUES (%s, %s) ON CONFLICT DO NOTHING',
                    (tid, zid),
                )
            if id_modifie is not None and abroger_precedent:
                conn.execute(
                    'UPDATE t_texte SET statut_texte = %s, updated_at = NOW() WHERE id_texte = %s',
                    ('Abrogé', id_modifie),
                )
            if couvre_site_entier and site_ids:
                self._ensure_full_site_zones(
                    conn,
                    tid,
                    site_ids,
                    user,
                    fallback_site_geoms=data.get('site_geoms'),
                )
            edit_src = access.get_texte_edit_source(
                scope,
                user,
                {'id_site': id_site, 'created_by_id': user.get('id_role')},
                site_ids=site_ids,
            ) or 'owner'
            created = repository.get_texte(conn, tid, edit_source=edit_src, user=user)

        self._send_json(created, code=201)

    def _update_texte(self, tid: int, data: dict[str, Any], user: dict[str, Any]) -> None:
        nom = clean_str(data.get('nom_reglementation'), 300)
        titre = clean_str(data.get('titre_texte'), 600)
        if not nom or not titre:
            self._send_json(
                {'detail': 'Le nom usuel de la réglementation et le titre complet du texte sont obligatoires.'},
                code=400,
            )
            return

        permanent = bool(data.get('permanent_temporaire', True))
        date_fin = '' if permanent else clean_str(data.get('date_fin'), 30)
        id_modifie = clean_int_or_none(data.get('id_texte_modifie'))
        if id_modifie == tid:
            self._send_json({'detail': 'Un texte ne peut pas se modifier lui-même.'}, code=400)
            return
        try:
            url_texte = _clean_http_url(data.get('url'), 500)
        except ValueError as exc:
            self._send_json({'detail': str(exc)}, code=400)
            return

        with LOCK, db.get_conn() as conn:
            scope = access.compute_write_scope(conn, user)
            if not self._check_texte_write(conn, user, tid, scope=scope):
                return
            if not self._check_texte_not_locked(conn, tid):
                return
            existing = conn.execute(
                'SELECT document, id_site, created_by_id, couvre_site_entier FROM t_texte WHERE id_texte = %s',
                (tid,),
            ).fetchone()
            if not existing:
                self._send_json({'detail': 'Texte introuvable.'}, code=404)
                return

            existing_site_ids = access.get_texte_site_ids(conn, tid, existing.get('id_site'))
            if 'site_ids' in data or 'id_site' in data:
                new_site_ids = self._extract_texte_site_ids(data)
            else:
                new_site_ids = existing_site_ids

            if set(new_site_ids) != set(existing_site_ids) and not scope['has_global_write']:
                if not new_site_ids:
                    self._send_json(
                        {'detail': "Vous ne pouvez pas détacher ce texte de tous les sites CICADA."},
                        code=403,
                    )
                    return
                added_sids = set(new_site_ids) - set(existing_site_ids)
                for sid in added_sids:
                    if not access.user_can_create_texte_for_site(scope, sid):
                        self._send_json(
                            {'detail': "Vous ne pouvez rattacher un texte qu'à des sites CICADA sur lesquels vous avez les droits d'édition."},
                            code=403,
                        )
                        return

            new_site = new_site_ids[0] if new_site_ids else None
            couvre_site_entier = (
                bool(data.get('couvre_site_entier'))
                if 'couvre_site_entier' in data
                else bool(existing.get('couvre_site_entier', False))
            )

            abroger_precedent = bool(data.get('abroger_texte_precedent', False))
            if id_modifie is not None:
                if not self._check_texte_exists(conn, id_modifie):
                    return
                if abroger_precedent and not access.user_can_edit_texte(
                    conn, user, id_modifie, scope=scope,
                ):
                    self._send_json(
                        {
                            'detail': (
                                "Vous n'avez pas les droits de modification nécessaires "
                                "pour abroger le texte antérieur sélectionné."
                            )
                        },
                        code=403,
                    )
                    return

            document = clean_str(data.get('document'), 300) if 'document' in data else existing['document']
            conn.execute(
                """
                UPDATE t_texte SET
                    id_site = %s, type_reglementation = %s, nom_reglementation = %s, type_texte = %s,
                    titre_texte = %s, ref = %s, url = %s, document = %s, autorite = %s, statut_texte = %s,
                    permanent_temporaire = %s, date_signature = %s, date_publication = %s,
                    date_entree_vigueur = %s, date_fin = %s, periode = %s, id_texte_modifie = %s,
                    auteur_saisie = %s, couvre_site_entier = %s, updated_at = NOW()
                WHERE id_texte = %s
                """,
                (
                    new_site,
                    clean_str(data.get('type_reglementation'), 200),
                    nom,
                    clean_str(data.get('type_texte'), 200),
                    titre,
                    clean_str(data.get('ref'), 150),
                    url_texte,
                    document,
                    clean_str(data.get('autorite'), 300),
                    clean_str(data.get('statut_texte'), 100) or 'En vigueur',
                    permanent,
                    clean_str(data.get('date_signature'), 30),
                    clean_str(data.get('date_publication'), 30),
                    clean_str(data.get('date_entree_vigueur'), 30),
                    date_fin,
                    clean_str(data.get('periode'), 400),
                    id_modifie,
                    clean_str(data.get('auteur_saisie'), 200),
                    couvre_site_entier,
                    tid,
                ),
            )
            conn.execute('DELETE FROM cor_texte_site WHERE id_texte = %s', (tid,))
            for sid in new_site_ids:
                conn.execute(
                    'INSERT INTO cor_texte_site (id_texte, id_site) VALUES (%s, %s) ON CONFLICT DO NOTHING',
                    (tid, sid),
                )
            if 'zone_ids' in data and isinstance(data['zone_ids'], list):
                zids = parse_int_list(data['zone_ids'])
                for zid in zids:
                    if not conn.execute('SELECT 1 FROM t_zone WHERE id_zone = %s', (zid,)).fetchone():
                        self._send_json({'detail': 'Zone introuvable.'}, code=404)
                        return
                conn.execute('DELETE FROM cor_texte_zone WHERE id_texte = %s', (tid,))
                for zid in zids:
                    conn.execute(
                        'INSERT INTO cor_texte_zone (id_texte, id_zone) VALUES (%s, %s) ON CONFLICT DO NOTHING',
                        (tid, zid),
                    )
            if id_modifie is not None and abroger_precedent:
                conn.execute(
                    'UPDATE t_texte SET statut_texte = %s, updated_at = NOW() WHERE id_texte = %s',
                    ('Abrogé', id_modifie),
                )
            if couvre_site_entier and new_site_ids:
                self._ensure_full_site_zones(
                    conn,
                    tid,
                    new_site_ids,
                    user,
                    fallback_site_geoms=data.get('site_geoms'),
                )
            edit_src = access.get_texte_edit_source(
                scope,
                user,
                {'id_site': new_site, 'created_by_id': existing.get('created_by_id')},
                site_ids=new_site_ids,
            )
            updated = repository.get_texte(conn, tid, edit_source=edit_src, user=user)

        self._send_json(updated)

    def _cover_texte_sites(self, tid: int, data: dict[str, Any], user: dict[str, Any]) -> None:
        with LOCK, db.get_conn() as conn:
            scope = access.compute_write_scope(conn, user)
            if not self._check_texte_write(conn, user, tid, scope=scope):
                return
            if not self._check_texte_not_locked(conn, tid):
                return
            existing = conn.execute(
                'SELECT id_site, created_by_id FROM t_texte WHERE id_texte = %s',
                (tid,),
            ).fetchone()
            if not existing:
                self._send_json({'detail': 'Texte introuvable.'}, code=404)
                return
            site_ids = access.get_texte_site_ids(conn, tid, existing.get('id_site'))
            if not site_ids:
                self._send_json(
                    {'detail': "Aucun site CICADA n'est rattaché à ce texte."},
                    code=400,
                )
                return
            requested_sids = parse_int_list(data.get('site_ids'))
            target_sids = [sid for sid in requested_sids if sid in site_ids] if requested_sids else site_ids
            if not target_sids:
                target_sids = site_ids
            conn.execute(
                'UPDATE t_texte SET couvre_site_entier = TRUE, updated_at = NOW() WHERE id_texte = %s',
                (tid,),
            )
            created_zones_count = self._ensure_full_site_zones(
                conn,
                tid,
                target_sids,
                user,
                fallback_site_geoms=data.get('site_geoms'),
            )
            edit_src = access.get_texte_edit_source(scope, user, existing, site_ids=site_ids)
            updated = repository.get_texte(conn, tid, edit_source=edit_src, user=user)
        if not updated:
            self._send_json({'detail': 'Texte introuvable.'}, code=404)
            return
        self._send_json({'texte': updated, 'created_zones_count': created_zones_count})

    def _get_texte_validation_missing(
        self,
        conn: Any,
        existing: dict[str, Any],
        tid: int,
    ) -> list[str]:
        missing: list[str] = []
        has_texte = bool((existing.get('nom_reglementation') or '').strip()) and bool(
            (existing.get('titre_texte') or '').strip()
        )
        if not has_texte:
            missing.append('le texte (nom et titre)')

        nb_zones = conn.execute(
            'SELECT COUNT(*) AS n FROM cor_texte_zone tz '
            'JOIN t_zone z ON z.id_zone = tz.id_zone '
            'WHERE tz.id_texte = %s',
            (tid,),
        ).fetchone()['n']
        if nb_zones < 1:
            missing.append('au moins une zone géographique')

        nb_dispositions = conn.execute(
            'SELECT COUNT(*) AS n FROM t_disposition WHERE id_texte = %s',
            (tid,),
        ).fetchone()['n']
        if nb_dispositions < 1:
            missing.append('au moins une disposition réglementaire')

        return missing

    def _validate_texte(self, tid: int, user: dict[str, Any]) -> None:
        validateur = clean_str(
            user.get('full_name') or self._cicada_user_name() or 'Utilisateur CICADA',
            200,
        )
        today_iso = date.today().isoformat()
        with LOCK, db.get_conn() as conn:
            scope = access.compute_write_scope(conn, user)
            if not self._check_texte_write(conn, user, tid, scope=scope):
                return
            existing = conn.execute(
                'SELECT * FROM t_texte WHERE id_texte = %s',
                (tid,),
            ).fetchone()
            if not existing:
                self._send_json({'detail': 'Texte introuvable.'}, code=404)
                return
            missing = self._get_texte_validation_missing(conn, existing, tid)
            if missing:
                if len(missing) == 1:
                    missing_str = missing[0]
                else:
                    missing_str = f"{', '.join(missing[:-1])} et {missing[-1]}"
                self._send_json(
                    {
                        'detail': (
                            f'Impossible de valider ce zonage réglementaire : il manque {missing_str}.'
                        ),
                        'missing': missing,
                    },
                    code=400,
                )
                return
            conn.execute(
                'UPDATE t_texte SET date_validation = %s, validateur = %s, updated_at = NOW() WHERE id_texte = %s',
                (today_iso, validateur, tid),
            )
            sids = access.get_texte_site_ids(conn, tid, existing.get('id_site'))
            edit_src = access.get_texte_edit_source(scope, user, existing, site_ids=sids)
            updated = repository.get_texte(conn, tid, edit_source=edit_src, user=user)
        self._send_json(updated)

    def _unvalidate_texte(self, tid: int, user: dict[str, Any]) -> None:
        with LOCK, db.get_conn() as conn:
            scope = access.compute_write_scope(conn, user)
            if not self._check_texte_write(conn, user, tid, scope=scope):
                return
            existing = conn.execute(
                'SELECT id_site, created_by_id FROM t_texte WHERE id_texte = %s',
                (tid,),
            ).fetchone()
            if not existing:
                self._send_json({'detail': 'Texte introuvable.'}, code=404)
                return
            conn.execute(
                'UPDATE t_texte SET date_validation = %s, validateur = %s, updated_at = NOW() WHERE id_texte = %s',
                ('', '', tid),
            )
            sids = access.get_texte_site_ids(conn, tid, existing.get('id_site'))
            edit_src = access.get_texte_edit_source(scope, user, existing, site_ids=sids)
            updated = repository.get_texte(conn, tid, edit_source=edit_src, user=user)
        self._send_json(updated)

    def _save_texte_document_bytes(self, tid: int, filename: str, raw: bytes, user: dict[str, Any]) -> None:
        if not filename or not raw:
            self._send_json({'detail': 'Nom de fichier et contenu obligatoires.'}, code=400)
            return
        limit_mb = self._max_upload_mb()
        if len(raw) > limit_mb * 1024 * 1024:
            self._send_json({'detail': f'Fichier trop volumineux (max {limit_mb} Mo).'}, code=413)
            return

        safe_name = f'texte_{tid}_{sanitize_filename(filename)}'
        with LOCK, db.get_conn() as conn:
            scope = access.compute_write_scope(conn, user)
            if not self._check_texte_write(conn, user, tid, scope=scope):
                return
            if not self._check_texte_not_locked(conn, tid):
                return
            settings.DOCS_DIR.mkdir(parents=True, exist_ok=True)
            (settings.DOCS_DIR / safe_name).write_bytes(raw)
            conn.execute(
                'UPDATE t_texte SET document = %s, updated_at = NOW() WHERE id_texte = %s',
                (safe_name, tid),
            )
            row = conn.execute('SELECT id_site, created_by_id FROM t_texte WHERE id_texte = %s', (tid,)).fetchone()
            sids = access.get_texte_site_ids(conn, tid, (row or {}).get('id_site'))
            edit_src = access.get_texte_edit_source(scope, user, row or {}, site_ids=sids)
            updated = repository.get_texte(conn, tid, edit_source=edit_src, user=user)
        self._send_json(updated)

    def _upload_texte_document(self, tid: int, data: dict[str, Any], user: dict[str, Any]) -> None:
        filename = clean_str(data.get('filename'), 180)
        content_b64 = data.get('content_base64') or ''
        if not filename or not content_b64:
            self._send_json({'detail': 'Nom de fichier et contenu base64 obligatoires.'}, code=400)
            return
        try:
            raw = base64.b64decode(content_b64)
        except Exception:
            self._send_json({'detail': 'Contenu base64 invalide.'}, code=400)
            return
        self._save_texte_document_bytes(tid, filename, raw, user)

    def _link_texte_zone(self, tid: int, data: dict[str, Any], user: dict[str, Any]) -> None:
        zid = clean_int_or_none(data.get('id_zone'))
        if zid is None:
            self._send_json({'detail': 'id_zone obligatoire.'}, code=400)
            return
        with LOCK, db.get_conn() as conn:
            scope = access.compute_write_scope(conn, user)
            if not self._check_texte_write(conn, user, tid, scope=scope):
                return
            if not self._check_texte_not_locked(conn, tid):
                return
            if not conn.execute('SELECT 1 FROM t_zone WHERE id_zone = %s', (zid,)).fetchone():
                self._send_json({'detail': 'Zone introuvable.'}, code=404)
                return
            conn.execute(
                'INSERT INTO cor_texte_zone (id_texte, id_zone) VALUES (%s, %s) ON CONFLICT DO NOTHING',
                (tid, zid),
            )
            row = conn.execute('SELECT id_site, created_by_id FROM t_texte WHERE id_texte = %s', (tid,)).fetchone()
            sids = access.get_texte_site_ids(conn, tid, (row or {}).get('id_site'))
            edit_src = access.get_texte_edit_source(scope, user, row or {}, site_ids=sids)
            updated = repository.get_texte(conn, tid, edit_source=edit_src, user=user)
        if not updated:
            self._send_json({'detail': 'Texte introuvable.'}, code=404)
            return
        self._send_json(updated)

    def _create_zone(self, data: dict[str, Any], user: dict[str, Any]) -> None:
        nom = clean_str(data.get('nom_zone'), 250)
        if not nom:
            self._send_json({'detail': 'Le nom de la zone géographique est obligatoire.'}, code=400)
            return
        try:
            geom_str = geo_utils.validate_wgs84_geojson(data.get('geom'))
        except ValueError as exc:
            self._send_json({'detail': str(exc)}, code=400)
            return

        texte_ids = parse_int_list(data.get('texte_ids'))
        single_tid = clean_int_or_none(data.get('id_texte'))
        if single_tid is not None and single_tid not in texte_ids:
            texte_ids.append(single_tid)

        with LOCK, db.get_conn() as conn:
            scope = access.compute_write_scope(conn, user)
            if not scope['can_write_any']:
                self._send_json(
                    {
                        'detail': (
                            "Vous êtes en lecture seule sur les zonages réglementaires. "
                            "Demandez un rôle Référent OG réglementaire ou Référent site réglementaire."
                        )
                    },
                    code=403,
                )
                return
            for tid in texte_ids:
                if not self._check_texte_write(conn, user, tid, scope=scope):
                    return
                if not self._check_texte_not_locked(conn, tid):
                    return

            source_site_id = clean_int_or_none(data.get('source_site_id'))
            if geom_str:
                zid = conn.execute(
                    'INSERT INTO t_zone (nom_zone, description, geom, source_site_id, created_by_id) '
                    'VALUES (%s, %s, ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326), %s, %s) RETURNING id_zone',
                    (nom, clean_str(data.get('description'), 3000), geom_str, source_site_id, user.get('id_role')),
                ).fetchone()['id_zone']
            else:
                zid = conn.execute(
                    'INSERT INTO t_zone (nom_zone, description, geom, source_site_id, created_by_id) '
                    'VALUES (%s, %s, NULL, %s, %s) RETURNING id_zone',
                    (nom, clean_str(data.get('description'), 3000), source_site_id, user.get('id_role')),
                ).fetchone()['id_zone']

            for tid in texte_ids:
                conn.execute(
                    'INSERT INTO cor_texte_zone (id_texte, id_zone) VALUES (%s, %s) ON CONFLICT DO NOTHING',
                    (tid, zid),
                )
            editable_tids = (
                None
                if scope['has_global_write']
                else set(access.get_editable_texte_sources(conn, user, scope=scope).keys())
            )
            created = repository.get_zone(
                conn,
                zid,
                user=user,
                scope=scope,
                editable_texte_ids=editable_tids,
            )
        self._send_json(created, code=201)

    def _update_zone(self, zid: int, data: dict[str, Any], user: dict[str, Any]) -> None:
        nom = clean_str(data.get('nom_zone'), 250)
        if not nom:
            self._send_json({'detail': 'Le nom de la zone géographique est obligatoire.'}, code=400)
            return
        try:
            geom_str = geo_utils.validate_wgs84_geojson(data.get('geom'))
        except ValueError as exc:
            self._send_json({'detail': str(exc)}, code=400)
            return

        with LOCK, db.get_conn() as conn:
            scope = access.compute_write_scope(conn, user)
            if not self._check_zone_write(conn, user, zid, scope=scope, require_all_textes=False):
                return
            new_tids = None
            if 'texte_ids' in data and isinstance(data['texte_ids'], list):
                new_tids = parse_int_list(data['texte_ids'])
                for tid in new_tids:
                    if not self._check_texte_write(conn, user, tid, scope=scope):
                        return
            if not self._check_zone_not_locked(conn, zid, extra_texte_ids=new_tids):
                return
            editable_tids = (
                None
                if scope['has_global_write']
                else set(access.get_editable_texte_sources(conn, user, scope=scope).keys())
            )

            source_site_id = clean_int_or_none(data.get('source_site_id')) if 'source_site_id' in data else None
            update_source_sql = ', source_site_id = %s' if 'source_site_id' in data else ''
            if geom_str:
                params = (
                    (nom, clean_str(data.get('description'), 3000), geom_str, source_site_id, zid)
                    if 'source_site_id' in data
                    else (nom, clean_str(data.get('description'), 3000), geom_str, zid)
                )
                conn.execute(
                    f'UPDATE t_zone SET nom_zone = %s, description = %s, '
                    f'geom = ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326){update_source_sql}, updated_at = NOW() WHERE id_zone = %s',
                    params,
                )
            else:
                params = (
                    (nom, clean_str(data.get('description'), 3000), source_site_id, zid)
                    if 'source_site_id' in data
                    else (nom, clean_str(data.get('description'), 3000), zid)
                )
                conn.execute(
                    f'UPDATE t_zone SET nom_zone = %s, description = %s, geom = NULL{update_source_sql}, updated_at = NOW() WHERE id_zone = %s',
                    params,
                )
            if new_tids is not None:
                if editable_tids is None:
                    conn.execute('DELETE FROM cor_texte_zone WHERE id_zone = %s', (zid,))
                elif editable_tids:
                    conn.execute(
                        'DELETE FROM cor_texte_zone WHERE id_zone = %s AND id_texte = ANY(%s)',
                        (zid, sorted(editable_tids)),
                    )
                for tid in new_tids:
                    conn.execute(
                        'INSERT INTO cor_texte_zone (id_texte, id_zone) VALUES (%s, %s) ON CONFLICT DO NOTHING',
                        (tid, zid),
                    )
            updated = repository.get_zone(
                conn,
                zid,
                user=user,
                scope=scope,
                editable_texte_ids=editable_tids,
            )
        self._send_json(updated)

    @staticmethod
    def _parse_paren_count(raw: Any, field_name: str) -> tuple[int, str | None]:
        if raw is None or raw == '':
            return 0, None
        if isinstance(raw, bool):
            return 0, f'Valeur de parenthèse invalide ({field_name}).'
        try:
            val = int(raw)
        except (TypeError, ValueError):
            return 0, f'Valeur de parenthèse invalide ({field_name}).'
        if isinstance(raw, float) and not raw.is_integer():
            return 0, f'Valeur de parenthèse invalide ({field_name}).'
        if val < 0 or val > repository.MAX_PARENS_PER_ITEM:
            return 0, f'Nombre de parenthèses invalide ({field_name} : attendu entre 0 et {repository.MAX_PARENS_PER_ITEM}).'
        return val, None

    @staticmethod
    def _parse_disposition_portees(
        data: dict[str, Any],
    ) -> tuple[list[dict[str, Any]], str | None]:
        portees: list[dict[str, Any]] = []
        seen_portees: set[tuple[str, str]] = set()
        portees_raw = data.get('portees')
        if isinstance(portees_raw, list):
            for item in portees_raw:
                if not isinstance(item, dict):
                    return [], 'Format de portée invalide.'
                tp = clean_str(item.get('type_portee'), 50)
                if tp not in VALID_TYPES_PORTEE:
                    return [], f'Type de portée invalide : {tp or "(vide)"}.'
                cp = clean_str(item.get('code_portee'), 250)
                if not cp:
                    continue
                raw_conn = item.get('connecteur')
                norm_conn: str | None = None
                if raw_conn is not None and str(raw_conn).strip() != '':
                    up = str(raw_conn).strip().upper()
                    if up not in VALID_CONNECTORS:
                        return [], f'Connecteur logique invalide : {raw_conn} (attendu : ET ou OU).'
                    norm_conn = up
                open_p, open_err = ZonagesHandler._parse_paren_count(item.get('open_parens'), 'open_parens')
                if open_err:
                    return [], open_err
                close_p, close_err = ZonagesHandler._parse_paren_count(item.get('close_parens'), 'close_parens')
                if close_err:
                    return [], close_err
                pair = (tp, cp)
                if pair not in seen_portees:
                    seen_portees.add(pair)
                    default_conn = 'ET' if tp == 'Qualificatif' else 'OU'
                    entry: dict[str, Any] = {
                        'type_portee': tp,
                        'code_portee': cp,
                        'connecteur': None if len(portees) == 0 else (norm_conn or default_conn),
                    }
                    if open_p > 0:
                        entry['open_parens'] = open_p
                    if close_p > 0:
                        entry['close_parens'] = close_p
                    portees.append(entry)
        else:
            type_portee = clean_str(data.get('type_portee'), 50)
            if type_portee:
                if type_portee not in VALID_TYPES_PORTEE:
                    return [], f'Type de portée invalide : {type_portee}.'
                codes_portee_raw = data.get('codes_portee')
                if isinstance(codes_portee_raw, list) and codes_portee_raw:
                    raw_codes = [clean_str(c, 250) for c in codes_portee_raw if clean_str(c, 250)]
                else:
                    single = clean_str(data.get('code_portee'), 250)
                    raw_codes = [single] if single else []
                default_conn = 'ET' if type_portee == 'Qualificatif' else 'OU'
                for cp in raw_codes:
                    pair = (type_portee, cp)
                    if pair not in seen_portees:
                        seen_portees.add(pair)
                        portees.append({
                            'type_portee': type_portee,
                            'code_portee': cp,
                            'connecteur': None if len(portees) == 0 else default_conn,
                        })

        paren_err = repository.validate_portees_parentheses(portees)
        if paren_err:
            return [], paren_err

        return portees, None

    @staticmethod
    def _parse_portees_parentes(
        raw: Any,
    ) -> tuple[list[dict[str, str]], str | None]:
        if raw is None:
            return [], None
        if not isinstance(raw, list):
            return [], 'Format de portees_parentes invalide.'
        result: list[dict[str, str]] = []
        seen: set[tuple[str, str]] = set()
        for item in raw:
            if not isinstance(item, dict):
                return [], 'Format de portees_parentes invalide.'
            tp = clean_str(item.get('type_portee'), 50)
            if tp not in VALID_TYPES_PORTEE:
                return [], f'Type de portée parente invalide : {tp or "(vide)"}.'
            cp = clean_str(item.get('code_portee'), 250)
            if not cp:
                continue
            pair = (tp, cp)
            if pair not in seen:
                seen.add(pair)
                result.append({'type_portee': tp, 'code_portee': cp})
        return result, None

    @staticmethod
    def _parse_disposition_attributs(
        data: dict[str, Any],
    ) -> tuple[list[dict[str, Any]], str | None]:
        raw = data.get('attributs')
        if raw is None:
            return [], None
        if not isinstance(raw, list):
            return [], 'Format des attributs invalide.'

        attributs: list[dict[str, Any]] = []
        seen_codes: set[str] = set()
        for item in raw:
            if not isinstance(item, dict):
                return [], 'Format des attributs invalide.'
            raw_conn = item.get('connecteur')
            norm_conn: str | None = None
            if raw_conn is not None and str(raw_conn).strip() != '':
                up = str(raw_conn).strip().upper()
                if up not in VALID_CONNECTORS:
                    return [], f'Connecteur logique invalide sur un attribut : {raw_conn} (attendu : ET ou OU).'
                norm_conn = up
            code = clean_str(item.get('code'), 100)
            if code and code in seen_codes:
                continue
            if code:
                seen_codes.add(code)
            attributs.append({
                'attribut': clean_str(item.get('attribut'), 150),
                'code': code,
                'valeur': clean_str(item.get('valeur'), 250),
                'type': clean_str(item.get('type'), 50) or 'transversal',
                'connecteur': None if len(attributs) == 0 else (norm_conn or 'ET'),
            })
        return attributs, None

    @staticmethod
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
                synced.append({
                    'attribut': existing['attribut'],
                    'code': code,
                    'valeur': existing['valeur'],
                    'type': existing['type'],
                    'connecteur': conn,
                })
            elif ref:
                parent_val = str(ref.get('parent_valeur') or '')
                attr_lbl = f"{ref['attribut']} — {parent_val}" if parent_val else str(ref['attribut'])
                synced.append({
                    'attribut': attr_lbl,
                    'code': code,
                    'valeur': ref['valeur'],
                    'type': ref['type'],
                    'connecteur': conn,
                })
            else:
                synced.append({
                    'attribut': 'Qualificatif',
                    'code': code,
                    'valeur': code,
                    'type': 'transversal',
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

    def _create_dispositions(self, data: dict[str, Any], user: dict[str, Any]) -> None:
        id_texte = clean_int_or_none(data.get('id_texte'))
        regime = clean_str(data.get('regime'), 150)
        verbatim = clean_str(data.get('verbatim'), 5000)
        if id_texte is None or not regime:
            self._send_json(
                {'detail': 'Les champs texte et régime réglementaire sont obligatoires.'},
                code=400,
            )
            return
        if not verbatim:
            self._send_json(
                {'detail': 'Le verbatim (phrase source du texte) est obligatoire.'},
                code=400,
            )
            return

        portees, portees_err = self._parse_disposition_portees(data)
        if portees_err:
            self._send_json({'detail': portees_err}, code=400)
            return

        base_attributs, attrs_err = self._parse_disposition_attributs(data)
        if attrs_err:
            self._send_json({'detail': attrs_err}, code=400)
            return

        parent_ids_raw = data.get('parent_ids')
        if isinstance(parent_ids_raw, list) and parent_ids_raw:
            parent_ids: list[int | None] = parse_int_list(parent_ids_raw)
        else:
            parent_ids = [clean_int_or_none(data.get('id_disposition_parente'))]

        base_portees_parentes, pp_err = self._parse_portees_parentes(data.get('portees_parentes'))
        if pp_err:
            self._send_json({'detail': pp_err}, code=400)
            return

        per_parent_targets_raw = data.get('per_parent_portees_parentes')
        if per_parent_targets_raw is not None and not isinstance(per_parent_targets_raw, dict):
            self._send_json({'detail': 'Format de per_parent_portees_parentes invalide.'}, code=400)
            return

        per_parent_raw = data.get('per_parent_portees')
        resolved_entries: list[
            tuple[int | None, list[dict[str, Any]], list[dict[str, Any]], list[dict[str, str]]]
        ] = []
        if per_parent_raw is not None:
            if not isinstance(per_parent_raw, dict):
                self._send_json({'detail': 'Format de per_parent_portees invalide.'}, code=400)
                return
            for pid in parent_ids:
                custom_raw = per_parent_raw.get(str(pid)) if pid is not None else None
                if custom_raw is not None:
                    p_portees, p_err = self._parse_disposition_portees({'portees': custom_raw})
                    if p_err:
                        self._send_json({'detail': p_err}, code=400)
                        return
                    qualif_codes = {
                        p['code_portee'] for p in p_portees if p.get('type_portee') == 'Qualificatif'
                    }
                    filtered_attrs = [a for a in base_attributs if a.get('code') in qualif_codes]
                    p_attrs = self._sync_qualificatif_attributs(p_portees, filtered_attrs)
                else:
                    p_portees = portees
                    p_attrs = self._sync_qualificatif_attributs(portees, base_attributs)
                if not p_portees and not p_attrs:
                    self._send_json(
                        {
                            'detail': (
                                'Sélectionnez au moins une portée (activité ZPF, thème transversal ou qualificatif).'
                            )
                        },
                        code=400,
                    )
                    return
                if pid is None:
                    p_targets: list[dict[str, str]] = []
                elif isinstance(per_parent_targets_raw, dict) and str(pid) in per_parent_targets_raw:
                    p_targets, t_err = self._parse_portees_parentes(per_parent_targets_raw[str(pid)])
                    if t_err:
                        self._send_json({'detail': t_err}, code=400)
                        return
                else:
                    p_targets = base_portees_parentes
                resolved_entries.append((pid, p_portees, p_attrs, p_targets))
        else:
            synced_attributs = self._sync_qualificatif_attributs(portees, base_attributs)
            if not portees and not synced_attributs:
                self._send_json(
                    {
                        'detail': (
                            'Sélectionnez au moins une portée (activité ZPF, thème transversal ou qualificatif).'
                        )
                    },
                    code=400,
                )
                return
            for pid in parent_ids:
                if pid is None:
                    p_targets = []
                elif isinstance(per_parent_targets_raw, dict) and str(pid) in per_parent_targets_raw:
                    p_targets, t_err = self._parse_portees_parentes(per_parent_targets_raw[str(pid)])
                    if t_err:
                        self._send_json({'detail': t_err}, code=400)
                        return
                else:
                    p_targets = base_portees_parentes
                resolved_entries.append((pid, portees, synced_attributs, p_targets))

        zone_ids = parse_int_list(data.get('zone_ids'))
        non_null_parents = [pid for pid, _, _, _ in resolved_entries if pid is not None]
        groupe_exception_uid = str(uuid.uuid4()) if len(non_null_parents) > 1 else None

        created_items: list[dict[str, Any]] = []
        with LOCK, db.get_conn() as conn:
            scope = access.compute_write_scope(conn, user)
            if not self._check_texte_write(conn, user, id_texte, scope=scope):
                return
            if not self._check_texte_not_locked(conn, id_texte):
                return

            for parent_id, entry_portees, entry_attributs, entry_targets in resolved_entries:
                primary_tp = entry_portees[0]['type_portee'] if entry_portees else ''
                primary_cp = entry_portees[0]['code_portee'] if entry_portees else ''
                portees_json = json.dumps(entry_portees, ensure_ascii=False)
                attributs_json = json.dumps(entry_attributs, ensure_ascii=False)
                targets_json = json.dumps(
                    entry_targets if parent_id is not None else [],
                    ensure_ascii=False,
                )
                row = conn.execute(
                    """
                    INSERT INTO t_disposition (
                        id_texte, type_portee, code_portee, portees, regime, attributs,
                        condition_temporelle, condition_quantitative, condition_autre,
                        article, alinea, verbatim, id_disposition_parente, id_groupe_exception,
                        portees_parentes
                    ) VALUES (%s,%s,%s,%s::jsonb,%s,%s::jsonb,%s,%s,%s,%s,%s,%s,%s,%s,%s::jsonb)
                    RETURNING *
                    """,
                    (
                        id_texte,
                        primary_tp,
                        primary_cp,
                        portees_json,
                        regime,
                        attributs_json,
                        clean_str(data.get('condition_temporelle'), 500),
                        clean_str(data.get('condition_quantitative'), 500),
                        clean_str(data.get('condition_autre'), 2000),
                        clean_str(data.get('article'), 150),
                        clean_str(data.get('alinea'), 150),
                        verbatim,
                        parent_id,
                        groupe_exception_uid if parent_id is not None else None,
                        targets_json,
                    ),
                ).fetchone()
                did = row['id_disposition']
                for zid in zone_ids:
                    conn.execute(
                        'INSERT INTO cor_disposition_zone (id_disposition, id_zone) VALUES (%s, %s) ON CONFLICT DO NOTHING',
                        (did, zid),
                    )
                created_items.append(
                    repository.serialize_disposition(conn, row, has_global_write=True)
                )

        self._send_json({'created': created_items, 'count': len(created_items)}, code=201)

    def _update_disposition(self, did: int, data: dict[str, Any], user: dict[str, Any]) -> None:
        regime = clean_str(data.get('regime'), 150)
        verbatim = clean_str(data.get('verbatim'), 5000)
        if not regime:
            self._send_json({'detail': 'Le régime réglementaire est obligatoire.'}, code=400)
            return
        if not verbatim:
            self._send_json(
                {'detail': 'Le verbatim (phrase source du texte) est obligatoire.'},
                code=400,
            )
            return

        portees, portees_err = self._parse_disposition_portees(data)
        if portees_err:
            self._send_json({'detail': portees_err}, code=400)
            return

        attributs, attrs_err = self._parse_disposition_attributs(data)
        if attrs_err:
            self._send_json({'detail': attrs_err}, code=400)
            return

        attributs = self._sync_qualificatif_attributs(portees, attributs)

        if not portees and not attributs:
            self._send_json(
                {
                    'detail': (
                        'Sélectionnez au moins une portée (activité ZPF, thème transversal ou qualificatif).'
                    )
                },
                code=400,
            )
            return

        parent_id = clean_int_or_none(data.get('id_disposition_parente'))
        if parent_id == did:
            self._send_json({'detail': 'Une disposition ne peut pas être sa propre parente.'}, code=400)
            return

        portees_parentes_json: str | None = None
        if parent_id is None:
            portees_parentes_json = '[]'
        elif 'portees_parentes' in data:
            parsed_pp, pp_err = self._parse_portees_parentes(data.get('portees_parentes'))
            if pp_err:
                self._send_json({'detail': pp_err}, code=400)
                return
            portees_parentes_json = json.dumps(parsed_pp, ensure_ascii=False)

        primary_tp = portees[0]['type_portee'] if portees else ''
        primary_cp = portees[0]['code_portee'] if portees else ''
        portees_json = json.dumps(portees, ensure_ascii=False)
        attributs_json = json.dumps(attributs, ensure_ascii=False)

        with LOCK, db.get_conn() as conn:
            existing = conn.execute(
                'SELECT id_texte FROM t_disposition WHERE id_disposition = %s',
                (did,),
            ).fetchone()
            if not existing:
                self._send_json({'detail': 'Disposition introuvable.'}, code=404)
                return
            scope = access.compute_write_scope(conn, user)
            if not self._check_texte_write(conn, user, int(existing['id_texte']), scope=scope):
                return
            if not self._check_texte_not_locked(conn, int(existing['id_texte'])):
                return

            row = conn.execute(
                """
                UPDATE t_disposition SET
                    type_portee = %s, code_portee = %s, portees = %s::jsonb, regime = %s, attributs = %s::jsonb,
                    condition_temporelle = %s, condition_quantitative = %s, condition_autre = %s,
                    article = %s, alinea = %s, verbatim = %s, id_disposition_parente = %s,
                    portees_parentes = COALESCE(%s::jsonb, portees_parentes), updated_at = NOW()
                WHERE id_disposition = %s
                RETURNING *
                """,
                (
                    primary_tp,
                    primary_cp,
                    portees_json,
                    regime,
                    attributs_json,
                    clean_str(data.get('condition_temporelle'), 500),
                    clean_str(data.get('condition_quantitative'), 500),
                    clean_str(data.get('condition_autre'), 2000),
                    clean_str(data.get('article'), 150),
                    clean_str(data.get('alinea'), 150),
                    verbatim,
                    parent_id,
                    portees_parentes_json,
                    did,
                ),
            ).fetchone()
            if 'zone_ids' in data and isinstance(data['zone_ids'], list):
                conn.execute('DELETE FROM cor_disposition_zone WHERE id_disposition = %s', (did,))
                for zid in parse_int_list(data['zone_ids']):
                    conn.execute(
                        'INSERT INTO cor_disposition_zone (id_disposition, id_zone) VALUES (%s, %s) ON CONFLICT DO NOTHING',
                        (did, zid),
                    )
            updated = repository.serialize_disposition(conn, row, has_global_write=True)
        self._send_json(updated)

    def _handle_texte_import_file(
        self,
        tid: int,
        filename: str,
        raw: bytes,
        mode: str,
        user: dict[str, Any],
        *,
        execute: bool,
    ) -> None:
        if not raw:
            self._send_json({'detail': 'Le fichier importé est vide.'}, code=400)
            return
        limit_mb = self._max_upload_mb()
        if len(raw) > limit_mb * 1024 * 1024:
            self._send_json({'detail': f'Fichier trop volumineux (max {limit_mb} Mo).'}, code=413)
            return

        with LOCK, db.get_conn() as conn:
            scope = access.compute_write_scope(conn, user)
            if not self._check_texte_write(conn, user, tid, scope=scope):
                return
            if not self._check_texte_not_locked(conn, tid):
                return

            try:
                detected_format, parsed_data = services_import.parse_upload_to_data(raw, filename)
            except ValueError as exc:
                self._send_json({'detail': str(exc)}, code=400)
                return

            if not execute:
                report, _ = services_import.validate_import_data(
                    conn, tid, parsed_data, mode=mode,
                )
                report['detected_format'] = detected_format
                self._send_json(report, code=200)
                return

            try:
                result = services_import.execute_import_data(
                    conn, tid, parsed_data, user, mode=mode,
                )
            except services_import.ImportValidationError as exc:
                payload = dict(exc.report)
                payload['detected_format'] = detected_format
                payload['detail'] = str(exc)
                self._send_json(payload, code=400)
                return

            row = conn.execute(
                'SELECT id_site, created_by_id FROM t_texte WHERE id_texte = %s',
                (tid,),
            ).fetchone()
            sids = access.get_texte_site_ids(conn, tid, (row or {}).get('id_site'))
            edit_src = access.get_texte_edit_source(scope, user, row or {}, site_ids=sids)
            updated_texte = repository.get_texte(conn, tid, edit_source=edit_src, user=user)

        result['detected_format'] = detected_format
        result['texte'] = updated_texte
        self._send_json(result, code=201)

    def _handle_texte_import_data(
        self,
        tid: int,
        payload: dict[str, Any],
        user: dict[str, Any],
        *,
        execute: bool,
    ) -> None:
        raw_data = payload.get('data')
        if not isinstance(raw_data, dict):
            self._send_json({'detail': 'Le champ data (objet zones/dispositions) est obligatoire.'}, code=400)
            return
        mode = clean_str(payload.get('mode'), 20) or 'create'

        with LOCK, db.get_conn() as conn:
            scope = access.compute_write_scope(conn, user)
            if not self._check_texte_write(conn, user, tid, scope=scope):
                return
            if not self._check_texte_not_locked(conn, tid):
                return

            if not execute:
                report, _ = services_import.validate_import_data(
                    conn, tid, raw_data, mode=mode,
                )
                self._send_json(report, code=200)
                return

            try:
                result = services_import.execute_import_data(
                    conn, tid, raw_data, user, mode=mode,
                )
            except services_import.ImportValidationError as exc:
                err_payload = dict(exc.report)
                err_payload['detail'] = str(exc)
                self._send_json(err_payload, code=400)
                return

            row = conn.execute(
                'SELECT id_site, created_by_id FROM t_texte WHERE id_texte = %s',
                (tid,),
            ).fetchone()
            sids = access.get_texte_site_ids(conn, tid, (row or {}).get('id_site'))
            edit_src = access.get_texte_edit_source(scope, user, row or {}, site_ids=sids)
            updated_texte = repository.get_texte(conn, tid, edit_source=edit_src, user=user)

        result['texte'] = updated_texte
        self._send_json(result, code=201)
