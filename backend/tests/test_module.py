"""
Tests unitaires du module CICADA « Zonages réglementaires » (sans dépendance PostgreSQL).
Exécution : python3 -m unittest discover -s backend/tests -v
"""
from __future__ import annotations

import http.client
import json
import sys
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from apps.core import access, db  # noqa: E402
from apps.core.http_utils import (  # noqa: E402
    clean_int_or_none,
    clean_str,
    guess_static_content_type,
    parse_int_list,
    sanitize_filename,
)
from apps.referentiel import ACTIVITES_BY_CODE, ACTIVITES_ZPF, get_referentiel_payload  # noqa: E402
from apps.zonages import views  # noqa: E402
from apps.zonages.geo_utils import validate_wgs84_geojson  # noqa: E402
from config import settings  # noqa: E402


class ReferentielTests(unittest.TestCase):
    def test_zpf_activities_loaded_from_csv(self) -> None:
        self.assertGreaterEqual(len(ACTIVITES_ZPF), 400)
        self.assertIn('A', ACTIVITES_BY_CODE)
        self.assertIn('A.1.1.1', ACTIVITES_BY_CODE)
        self.assertEqual(ACTIVITES_BY_CODE['A.1.1.1']['niveau'], 3)
        self.assertEqual(ACTIVITES_BY_CODE['A.1.1.1']['parent'], 'A.1.1')

    def test_payload_contains_all_sections(self) -> None:
        payload = get_referentiel_payload()
        self.assertEqual(
            set(payload.keys()),
            {
                'nomenclatures',
                'activites_zpf',
                'attributs_transversaux',
                'pratiques_associees',
                'matrice_theme_zpf',
            },
        )
        self.assertIn('REGIME', payload['nomenclatures'])
        self.assertIn('THEME', payload['nomenclatures'])


class GeoUtilsTests(unittest.TestCase):
    def test_valid_polygon_and_feature(self) -> None:
        poly = {
            'type': 'Polygon',
            'coordinates': [[[4.5, 43.5], [4.6, 43.5], [4.6, 43.6], [4.5, 43.5]]],
        }
        out = validate_wgs84_geojson(poly)
        self.assertIsNotNone(out)
        parsed = json.loads(out)
        self.assertEqual(parsed['type'], 'Polygon')

        feat = {'type': 'Feature', 'properties': {}, 'geometry': poly}
        self.assertEqual(json.loads(validate_wgs84_geojson(feat))['type'], 'Polygon')

    def test_rejects_out_of_range_wgs84(self) -> None:
        bad = {'type': 'Point', 'coordinates': [825000.0, 6280000.0]}
        with self.assertRaises(ValueError):
            validate_wgs84_geojson(bad)

    def test_empty_returns_none(self) -> None:
        self.assertIsNone(validate_wgs84_geojson(''))
        self.assertIsNone(validate_wgs84_geojson(None))


class HttpUtilsTests(unittest.TestCase):
    def test_clean_helpers(self) -> None:
        self.assertEqual(clean_str('  abc  ', 2), 'ab')
        self.assertEqual(clean_int_or_none('42'), 42)
        self.assertIsNone(clean_int_or_none(''))
        self.assertIsNone(clean_int_or_none('abc'))
        self.assertEqual(parse_int_list([1, '2', 1, 'bad', None]), [1, 2])
        self.assertEqual(sanitize_filename('../arrêté N°1.pdf'), 'arr_t_N_1.pdf')

    def test_static_mime_types(self) -> None:
        self.assertEqual(guess_static_content_type(Path('main.js')), 'application/javascript; charset=utf-8')
        self.assertEqual(guess_static_content_type(Path('styles.css')), 'text/css; charset=utf-8')
        self.assertEqual(guess_static_content_type(Path('index.html')), 'text/html; charset=utf-8')


class LayoutAndSqlTests(unittest.TestCase):
    def test_schema_sql_renders_cleanly_without_local_access_table(self) -> None:
        sql_path = BACKEND_DIR / 'apps' / 'core' / 'sql' / 'schema.sql'
        self.assertTrue(sql_path.is_file())
        rendered = sql_path.read_text(encoding='utf-8').replace('{{SCHEMA}}', settings.DB_SCHEMA)
        self.assertNotIn('{{SCHEMA}}', rendered)
        self.assertIn(f'"{settings.DB_SCHEMA}".t_texte', rendered)
        self.assertIn(f'"{settings.DB_SCHEMA}".t_zone', rendered)
        self.assertIn(f'"{settings.DB_SCHEMA}".t_disposition', rendered)
        self.assertNotIn('t_texte_access', rendered)

    def test_dockerfile_requires_access_and_hardening_contract(self) -> None:
        dockerfile = (settings.PROJECT_DIR / 'Dockerfile').read_text(encoding='utf-8')
        self.assertIn('LABEL org.cicada.module.requires_access="true"', dockerfile)
        self.assertIn('LABEL org.cicada.module.storage="volume"', dockerfile)
        self.assertIn('USER moduleuser', dockerfile)

    def test_frontend_assets_exist(self) -> None:
        src = settings.FRONTEND_SRC_DIR
        expected = [
            settings.PROJECT_DIR / 'frontend' / 'package.json',
            settings.PROJECT_DIR / 'frontend' / 'angular.json',
            settings.PROJECT_DIR / 'frontend' / 'tsconfig.json',
            src / 'index.html',
            src / 'main.ts',
            src / 'styles.css',
            src / 'app' / 'app.config.ts',
            src / 'app' / 'app.component.ts',
            src / 'app' / 'app.component.html',
            src / 'app' / 'core' / 'models' / 'zonages.models.ts',
            src / 'app' / 'core' / 'services' / 'api.service.ts',
            src / 'app' / 'core' / 'services' / 'ui.service.ts',
            src / 'app' / 'core' / 'services' / 'zonages-store.service.ts',
            src / 'app' / 'shared' / 'map-layers.ts',
            src / 'app' / 'shared' / 'components' / 'confirm-dialog' / 'confirm-dialog.component.ts',
            src / 'app' / 'shared' / 'components' / 'confirm-dialog' / 'confirm-dialog.component.html',
            src / 'app' / 'shared' / 'components' / 'toast' / 'toast.component.ts',
            src / 'app' / 'shared' / 'components' / 'toast' / 'toast.component.html',
            src / 'app' / 'shared' / 'components' / 'tag-badge' / 'tag-badge.component.ts',
            src / 'app' / 'shared' / 'components' / 'tag-badge' / 'tag-badge.component.html',
            src / 'app' / 'features' / 'access' / 'role-request-modal.component.ts',
            src / 'app' / 'features' / 'access' / 'role-request-modal.component.html',
            src / 'app' / 'features' / 'access' / 'texte-access-sections.component.ts',
            src / 'app' / 'features' / 'access' / 'texte-access-sections.component.html',
            src / 'app' / 'features' / 'home' / 'module-home.component.ts',
            src / 'app' / 'features' / 'home' / 'module-home.component.html',
            src / 'app' / 'features' / 'explorer' / 'explorer-map.component.ts',
            src / 'app' / 'features' / 'explorer' / 'explorer-map.component.html',
            src / 'app' / 'features' / 'textes' / 'textes-tab.component.ts',
            src / 'app' / 'features' / 'textes' / 'textes-tab.component.html',
            src / 'app' / 'features' / 'textes' / 'texte-form.component.ts',
            src / 'app' / 'features' / 'textes' / 'texte-form.component.html',
            src / 'app' / 'features' / 'zones' / 'zones-tab.component.ts',
            src / 'app' / 'features' / 'zones' / 'zones-tab.component.html',
            src / 'app' / 'features' / 'zones' / 'zone-modal.component.ts',
            src / 'app' / 'features' / 'zones' / 'zone-modal.component.html',
            src / 'app' / 'features' / 'dispositions' / 'dispositions-tab.component.ts',
            src / 'app' / 'features' / 'dispositions' / 'dispositions-tab.component.html',
            src / 'app' / 'features' / 'dispositions' / 'disposition-form.component.ts',
            src / 'app' / 'features' / 'dispositions' / 'disposition-form.component.html',
            src / 'app' / 'features' / 'referentiel' / 'referentiel-tab.component.ts',
            src / 'app' / 'features' / 'referentiel' / 'referentiel-tab.component.html',
            src / 'assets' / 'images' / 'banner-waves.png',
            src / 'assets' / 'vendor' / 'leaflet' / 'leaflet.js',
            src / 'assets' / 'vendor' / 'leaflet-draw' / 'leaflet.draw.js',
        ]
        for path in expected:
            self.assertTrue(path.is_file(), f'Fichier frontend manquant : {path}')


class _FakeCursor:
    def __init__(self, rows: list[dict] | None = None) -> None:
        self._rows = rows or []

    def fetchone(self) -> dict | None:
        return self._rows[0] if self._rows else None

    def fetchall(self) -> list[dict]:
        return list(self._rows)


class _FakeConn:
    def __init__(self, state: dict) -> None:
        self.state = state

    def __enter__(self) -> _FakeConn:
        return self

    def __exit__(self, exc_type, exc, tb) -> bool:
        return False

    def execute(self, sql: str, params: tuple = ()) -> _FakeCursor:
        norm = ' '.join(sql.split())
        textes: dict[int, dict] = self.state['textes']
        site_names: dict[int, str] = self.state.get('site_names', {})
        org_names: dict[int, str] = self.state.get('org_names', {})
        org_sites: dict[int, list[int]] = self.state.get('org_sites', {})

        if norm == 'SELECT 1':
            return _FakeCursor([{'ok': 1}])

        if norm.startswith('SAVEPOINT') or norm.startswith('RELEASE SAVEPOINT') or norm.startswith('ROLLBACK TO SAVEPOINT'):
            return _FakeCursor([])

        if 'referentiels.cor_ep_og' in norm:
            if 'WHERE o.id_organisme = ANY(%s)' in norm:
                ids = set(params[0]) if params else set()
                return _FakeCursor([{'id_site': sid} for oid, sids in org_sites.items() if oid in ids for sid in sids])
            if 'WHERE c.id_site = %s' in norm:
                target_sid = int(params[0])
                for oid, sids in org_sites.items():
                    if target_sid in sids:
                        return _FakeCursor([{'id_organisme': oid}])
                return _FakeCursor([])
            return _FakeCursor(
                [{'id_organisme': oid, 'id_site': sid} for oid, sids in org_sites.items() for sid in sids]
            )

        if 'referentiels.t_espace_protege' in norm:
            if 'WHERE id_site = ANY(%s)' in norm:
                ids = set(params[0]) if params else set()
                return _FakeCursor([{'id_site': sid, 'nom_site': name} for sid, name in site_names.items() if sid in ids])
            if 'ST_AsGeoJSON' in norm:
                site_geoms: dict[int, dict] = self.state.get('site_geoms', {})
                return _FakeCursor([
                    {
                        'id_site': sid,
                        'slug': f'site-{sid}',
                        'id_inpn': f'FR{sid}',
                        'id_local': '',
                        'nom_site': name,
                        'type_site': 'RNN',
                        'surf_off': 100.0,
                        'marin': False,
                        'outre_mer': False,
                        'geom_json': json.dumps(site_geoms[sid]) if sid in site_geoms else None,
                        'geom_pt_json': None,
                    }
                    for sid, name in sorted(site_names.items(), key=lambda kv: kv[1])
                ])
            return _FakeCursor(
                [{'id_site': sid, 'nom_site': name} for sid, name in sorted(site_names.items(), key=lambda kv: kv[1])]
            )

        if 'utilisateurs.bib_organismes' in norm:
            if 'WHERE id_organisme = ANY(%s)' in norm:
                ids = set(params[0]) if params else set()
                return _FakeCursor([{'id_organisme': oid, 'nom_organisme': name} for oid, name in org_names.items() if oid in ids])
            return _FakeCursor(
                [{'id_organisme': oid, 'nom_organisme': name} for oid, name in sorted(org_names.items(), key=lambda kv: kv[1])]
            )

        if norm.startswith('SELECT id_site, COUNT(*) AS n FROM t_texte WHERE id_site IS NOT NULL GROUP BY id_site'):
            counts: dict[int, int] = {}
            for t in textes.values():
                if t.get('id_site') is not None:
                    sid = int(t['id_site'])
                    counts[sid] = counts.get(sid, 0) + 1
            return _FakeCursor([{'id_site': sid, 'n': n} for sid, n in counts.items()])

        if norm.startswith('SELECT id_texte FROM t_texte WHERE created_by_id = %s'):
            uid = int(params[0])
            return _FakeCursor(
                [{'id_texte': t['id_texte']} for t in textes.values() if t.get('created_by_id') == uid]
            )

        if norm.startswith('SELECT id_texte, id_site, created_by_id FROM t_texte WHERE id_texte = %s'):
            tid = int(params[0])
            return _FakeCursor([dict(textes[tid])] if tid in textes else [])

        if norm.startswith('SELECT id_texte, id_site, created_by_id FROM t_texte'):
            return _FakeCursor([dict(t) for t in textes.values()])

        if norm.startswith('SELECT document, id_site, created_by_id FROM t_texte WHERE id_texte = %s'):
            tid = int(params[0])
            return _FakeCursor([dict(textes[tid])] if tid in textes else [])

        if norm.startswith('SELECT * FROM t_texte WHERE id_texte = %s'):
            tid = int(params[0])
            return _FakeCursor([dict(textes[tid])] if tid in textes else [])

        if norm.startswith('SELECT * FROM t_texte ORDER BY id_texte'):
            reverse = 'DESC' in norm
            return _FakeCursor(sorted((dict(t) for t in textes.values()), key=lambda x: x['id_texte'], reverse=reverse))

        if norm.startswith('INSERT INTO t_texte'):
            new_id = max(textes.keys(), default=0) + 1
            textes[new_id] = {
                'id_texte': new_id,
                'id_site': params[0],
                'type_reglementation': params[1],
                'nom_reglementation': params[2],
                'type_texte': params[3],
                'titre_texte': params[4],
                'ref': params[5],
                'url': params[6],
                'document': params[7],
                'autorite': params[8],
                'statut_texte': params[9],
                'permanent_temporaire': params[10],
                'date_signature': params[11],
                'date_publication': params[12],
                'date_entree_vigueur': params[13],
                'date_fin': params[14],
                'periode': params[15],
                'id_texte_modifie': params[16],
                'auteur_saisie': params[17],
                'date_validation': params[18],
                'validateur': params[19],
                'created_by_id': params[20],
                'created_at': '2026-12-10T12:00:00Z',
                'updated_at': '2026-12-10T12:00:00Z',
            }
            return _FakeCursor([{'id_texte': new_id}])

        if norm.startswith('UPDATE t_texte SET date_validation = %s, validateur = %s'):
            tid = int(params[2])
            if tid in textes:
                textes[tid]['date_validation'] = params[0]
                textes[tid]['validateur'] = params[1]
            return _FakeCursor([])

        if norm.startswith('UPDATE t_texte SET document = %s'):
            tid = int(params[1])
            if tid in textes:
                textes[tid]['document'] = params[0]
            return _FakeCursor([])

        if norm.startswith('UPDATE t_texte SET'):
            tid = int(params[-1])
            if tid in textes:
                textes[tid]['id_site'] = params[0]
                textes[tid]['nom_reglementation'] = params[2]
                textes[tid]['titre_texte'] = params[4]
            return _FakeCursor([])

        if norm.startswith('SELECT id_site, created_by_id FROM t_texte WHERE id_texte = %s'):
            t = textes.get(int(params[0]))
            return _FakeCursor([{'id_site': t['id_site'], 'created_by_id': t.get('created_by_id')}] if t else [])

        if norm.startswith('DELETE FROM t_texte WHERE id_texte = %s'):
            textes.pop(int(params[0]), None)
            return _FakeCursor([])

        if norm.startswith('SELECT z.id_zone, z.nom_zone') or norm.startswith('SELECT z.id_zone, z.nom_zone, z.description'):
            return _FakeCursor([])
        if norm.startswith('SELECT * FROM cor_texte_zone') or norm.startswith('SELECT * FROM cor_disposition_zone'):
            return _FakeCursor([])
        if norm.startswith('SELECT * FROM t_disposition') or norm.startswith('SELECT d.* FROM t_disposition'):
            return _FakeCursor([])
        if norm.startswith('SELECT COUNT('):
            return _FakeCursor([{'n': len(textes) if 'FROM t_texte' in norm else 0}])

        raise AssertionError(f'Requête SQL inattendue dans le test : {norm}')


def _sample_state() -> dict:
    return {
        'site_names': {101: 'RNN de Camargue', 202: 'RNN des Aiguilles Rouges'},
        'site_geoms': {
            101: {'type': 'Polygon', 'coordinates': [[[4.5, 43.5], [4.6, 43.5], [4.6, 43.6], [4.5, 43.5]]]},
            202: {'type': 'Polygon', 'coordinates': [[[6.8, 45.9], [6.9, 45.9], [6.9, 46.0], [6.8, 45.9]]]},
        },
        'org_names': {3: 'SNPN', 7: 'ASTERS'},
        'org_sites': {3: [101], 7: [202]},
        'texte_zones': {1: [11, 12], 2: [21]},
        'textes': {
            1: {
                'id_texte': 1,
                'id_site': 101,
                'type_reglementation': "Création de l'aire protégée",
                'nom_reglementation': 'Décret RNN Camargue',
                'type_texte': 'Décret',
                'titre_texte': 'Décret portant création de la RNN Camargue',
                'ref': 'DEVL1',
                'url': '',
                'document': '',
                'autorite': 'État',
                'statut_texte': 'En vigueur',
                'permanent_temporaire': True,
                'date_signature': '',
                'date_publication': '',
                'date_entree_vigueur': '',
                'date_fin': '',
                'periode': '',
                'id_texte_modifie': None,
                'auteur_saisie': 'Admin',
                'date_validation': '',
                'validateur': '',
                'created_by_id': 1,
                'created_at': '2026-12-01T10:00:00Z',
                'updated_at': '2026-12-01T10:00:00Z',
            },
            2: {
                'id_texte': 2,
                'id_site': 202,
                'type_reglementation': "Règlementation de l'accès à la nature",
                'nom_reglementation': 'Arrêté RNN Aiguilles Rouges',
                'type_texte': 'Arrêté préfectoral',
                'titre_texte': 'Arrêté fréquentation Aiguilles Rouges',
                'ref': 'AP-74-1',
                'url': '',
                'document': '',
                'autorite': 'Préfet',
                'statut_texte': 'En vigueur',
                'permanent_temporaire': True,
                'date_signature': '',
                'date_publication': '',
                'date_entree_vigueur': '',
                'date_fin': '',
                'periode': '',
                'id_texte_modifie': None,
                'auteur_saisie': 'Admin',
                'date_validation': '',
                'validateur': '',
                'created_by_id': 1,
                'created_at': '2026-12-02T10:00:00Z',
                'updated_at': '2026-12-02T10:00:00Z',
            },
        },
    }


class CicadaBridgeRoleAccessTests(unittest.TestCase):
    def setUp(self) -> None:
        access.clear_user_cache()

    def test_resolve_user_reads_cicada_bridge_roles_live(self) -> None:
        def fake_bridge(token: str, resource: str, query_string: str = '') -> dict:
            if resource == 'me':
                return {
                    'available': True,
                    'raw': {
                        'user': {
                            'id_role': 42,
                            'full_name': 'Alice',
                            'role_level': 'utilisateur',
                            'id_organisme': 3,
                            'nom_organisme': 'SNPN',
                        }
                    },
                }
            if resource == 'sites':
                return {
                    'available': True,
                    'items': [
                        {'id_site': 101, 'is_referent': True},
                        {'id_site': 202, 'is_referent': False},
                    ],
                }
            if resource == 'access':
                return {
                    'available': True,
                    'raw': {'requires_access': False, 'has_module_wide_access': True},
                    'items': [
                        {'id': 5, 'resource_id': 'role_og:3', 'status': 'approved', 'created_at': '2026-12-08T10:00:00Z'},
                        {'id': 6, 'resource_id': 'role_site:202', 'status': 'pending', 'justification': 'Besoin', 'created_at': '2026-12-08T11:00:00Z'},
                    ],
                }
            return {'available': False, 'items': []}

        with patch.object(settings, 'CICADA_CORE_API_URL', 'http://web:8000/api/modules/bridge'):
            with patch('apps.core.bridge.fetch_cicada_bridge', side_effect=fake_bridge):
                user = access.resolve_user({'X-Cicada-Bridge-Token': 'tok-1'})
                self.assertTrue(user['has_global_access'])
                self.assertFalse(user['has_global_write'])
                self.assertEqual(user['referent_site_ids'], {101})
                self.assertEqual(user['approved_og_ids'], {3})
                self.assertEqual(user['approved_site_ids'], set())

                conn = _FakeConn(_sample_state())
                scope = access.compute_write_scope(conn, user)
                self.assertTrue(scope['can_write_any'])
                self.assertEqual(scope['editable_site_ids'], {101})
                self.assertEqual(access.get_site_edit_source(scope, 101), 'referent_og_reg')
                self.assertEqual(access.get_site_edit_source(scope, 202), '')

                cat = access.list_access_catalog(conn, user, scope=scope)
                self.assertEqual([r['resource_id'] for r in cat['pending_requests']], ['role_site:202'])
                self.assertEqual([o['id_organisme'] for o in cat['requestable_organismes']], [7])
                self.assertEqual(cat['requestable_sites'], [])

    def test_bridge_access_outage_fails_closed_for_writes_with_public_read(self) -> None:
        def broken_bridge(token: str, resource: str, query: str = '') -> dict:
            if resource == 'me':
                return {'available': True, 'raw': {'user': {'id_role': 1, 'role_level': 'super_admin'}}}
            return {'available': False, 'items': []}

        with patch.object(settings, 'CICADA_CORE_API_URL', 'http://web:8000/api/modules/bridge'):
            with patch('apps.core.bridge.fetch_cicada_bridge', side_effect=broken_bridge):
                user = access.resolve_user({'X-Cicada-Bridge-Token': 'tok-broken'})
                self.assertFalse(user['bridge_available'])
                self.assertTrue(user['has_global_access'])
                self.assertFalse(user['has_global_write'])
                self.assertEqual(user['approved_og_ids'], set())
                self.assertEqual(user['approved_site_ids'], set())


class HttpPublicReadAndRoleWriteTests(unittest.TestCase):
    def setUp(self) -> None:
        access.clear_user_cache()
        self.state = _sample_state()
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), views.ZonagesHandler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def _req(
        self,
        method: str,
        path: str,
        headers: dict[str, str] | None = None,
        body: dict | None = None,
    ) -> tuple[int, dict]:
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        req_headers = {'Accept': 'application/json', **(headers or {})}
        raw_body = None
        if body is not None:
            raw_body = json.dumps(body).encode('utf-8')
            req_headers['Content-Type'] = 'application/json'
        conn.request(method, path, body=raw_body, headers=req_headers)
        resp = conn.getresponse()
        raw = resp.read().decode('utf-8')
        conn.close()
        return resp.status, (json.loads(raw) if raw else {})

    def test_public_read_and_role_based_write_matrix(self) -> None:
        sample_payload_101 = {
            'nom_reglementation': 'Arrêté test Camargue',
            'titre_texte': 'Arrêté préfectoral test Camargue',
            'id_site': 101,
        }
        sample_payload_202 = {
            'nom_reglementation': 'Arrêté test Aiguilles Rouges',
            'titre_texte': 'Arrêté préfectoral test Aiguilles Rouges',
            'id_site': 202,
        }
        sample_payload_nosite = {
            'nom_reglementation': 'Arrêté national sans site',
            'titre_texte': 'Arrêté ministériel général',
            'id_site': None,
        }

        with (
            patch.object(settings, 'CICADA_CORE_API_URL', ''),
            patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)),
            patch.object(db, 'get_db_status', return_value={
                'engine': 'PostgreSQL / PostGIS',
                'database': 'cicada',
                'role': 'cicada_mod_zonages_reglementaires',
                'schema': 'mod_zonages_reglementaires',
                'postgis': '3.5',
                'cicada_sites_sql_ro': 2,
            }),
        ):
            # 1. Utilisateur standard : lecture publique totale, aucune écriture autorisée
            viewer_hdrs = {
                'X-Cicada-User-Id': '25',
                'X-Cicada-User-Name': 'Alice',
                'X-Cicada-Role-Level': 'utilisateur',
                'X-Cicada-Organisme-Id': '3',
                'X-Cicada-Organisme-Name': 'SNPN',
            }
            code, data = self._req('GET', '/api/textes', headers=viewer_hdrs)
            self.assertEqual(code, 200)
            self.assertEqual(sorted(t['id_texte'] for t in data['items']), [1, 2])
            self.assertTrue(all(t['can_edit'] is False for t in data['items']))
            self.assertEqual(self._req('GET', '/api/textes/2', headers=viewer_hdrs)[0], 200)
            self.assertEqual(self._req('GET', '/api/export/json', headers=viewer_hdrs)[0], 200)
            self.assertEqual(self._req('PUT', '/api/textes/1', headers=viewer_hdrs, body=sample_payload_101)[0], 403)
            self.assertEqual(self._req('POST', '/api/textes', headers=viewer_hdrs, body=sample_payload_101)[0], 403)

            # 2. Référent OG CICADA (admin_og, OG 3 -> site 101) : modifie #1, pas #2
            og_hdrs = {**viewer_hdrs, 'X-Cicada-Role-Level': 'admin_og'}
            code, data = self._req('GET', '/api/textes', headers=og_hdrs)
            by_id = {t['id_texte']: t for t in data['items']}
            self.assertTrue(by_id[1]['can_edit'])
            self.assertEqual(by_id[1]['edit_source'], 'referent_og')
            self.assertFalse(by_id[2]['can_edit'])
            self.assertEqual(self._req('PUT', '/api/textes/1', headers=og_hdrs, body=sample_payload_101)[0], 200)
            self.assertEqual(self._req('PUT', '/api/textes/2', headers=og_hdrs, body=sample_payload_202)[0], 403)
            self.assertEqual(self._req('POST', '/api/textes', headers=og_hdrs, body=sample_payload_202)[0], 403)
            self.assertEqual(self._req('POST', '/api/textes', headers=og_hdrs, body=sample_payload_nosite)[0], 403)

            # 3. Référent OG réglementaire (utilisateur + role_og:3 approuvé) : modifie site 101 uniquement
            og_reg_hdrs = {**viewer_hdrs, 'X-Cicada-Approved-Role-Ogs': '3'}
            code, data = self._req('GET', '/api/textes', headers=og_reg_hdrs)
            by_id = {t['id_texte']: t for t in data['items']}
            self.assertTrue(by_id[1]['can_edit'])
            self.assertEqual(by_id[1]['edit_source'], 'referent_og_reg')
            self.assertFalse(by_id[2]['can_edit'])
            self.assertEqual(self._req('PUT', '/api/textes/1', headers=og_reg_hdrs, body=sample_payload_101)[0], 200)
            self.assertEqual(self._req('PUT', '/api/textes/2', headers=og_reg_hdrs, body=sample_payload_202)[0], 403)

            # 4. Référent site réglementaire (utilisateur + role_site:202 approuvé) : modifie site 202 uniquement
            site_reg_hdrs = {**viewer_hdrs, 'X-Cicada-Approved-Role-Sites': '202'}
            code, data = self._req('GET', '/api/textes', headers=site_reg_hdrs)
            by_id = {t['id_texte']: t for t in data['items']}
            self.assertFalse(by_id[1]['can_edit'])
            self.assertTrue(by_id[2]['can_edit'])
            self.assertEqual(by_id[2]['edit_source'], 'referent_site_reg')
            self.assertEqual(self._req('PUT', '/api/textes/1', headers=site_reg_hdrs, body=sample_payload_101)[0], 403)
            self.assertEqual(self._req('PUT', '/api/textes/2', headers=site_reg_hdrs, body=sample_payload_202)[0], 200)

            # 5. Référent site CICADA (« Mes sites », site 202) : modifie site 202 uniquement
            site_cicada_hdrs = {**viewer_hdrs, 'X-Cicada-Referent-Site-Ids': '202'}
            code, data = self._req('GET', '/api/textes', headers=site_cicada_hdrs)
            by_id = {t['id_texte']: t for t in data['items']}
            self.assertFalse(by_id[1]['can_edit'])
            self.assertTrue(by_id[2]['can_edit'])
            self.assertEqual(by_id[2]['edit_source'], 'referent_site_cicada')
            self.assertEqual(self._req('PUT', '/api/textes/2', headers=site_cicada_hdrs, body=sample_payload_202)[0], 200)
            self.assertEqual(self._req('PUT', '/api/textes/1', headers=site_cicada_hdrs, body=sample_payload_101)[0], 403)

            # 6. Super admin : édition globale y compris sans site, is_referent=True partout
            admin_hdrs = {**viewer_hdrs, 'X-Cicada-Role-Level': 'super_admin'}
            code, created_admin = self._req('POST', '/api/textes', headers=admin_hdrs, body=sample_payload_nosite)
            self.assertEqual(code, 201)
            self.assertTrue(created_admin['is_referent'])
            self.assertTrue(created_admin['is_creator'])

            # 7. Création d'un texte par un utilisateur éditeur -> devient automatiquement référent de ce texte
            #    et le reste même s'il perd ensuite son rôle sur le site (comme dans « Mes sites »)
            creator_hdrs = {
                'X-Cicada-User-Id': '88',
                'X-Cicada-User-Name': 'Camille',
                'X-Cicada-Role-Level': 'utilisateur',
                'X-Cicada-Organisme-Id': '3',
                'X-Cicada-Organisme-Name': 'SNPN',
                'X-Cicada-Approved-Role-Sites': '101',
            }
            code, created_txt = self._req('POST', '/api/textes', headers=creator_hdrs, body=sample_payload_101)
            self.assertEqual(code, 201)
            created_tid = created_txt['id_texte']
            self.assertTrue(created_txt['is_referent'])
            self.assertTrue(created_txt['is_creator'])
            self.assertTrue(created_txt['can_edit'])
            self.assertEqual(created_txt['edit_source'], 'owner')

            # Même sans rôle site/OG par la suite, le créateur reste référent de son texte uniquement
            creator_without_site_role = {
                'X-Cicada-User-Id': '88',
                'X-Cicada-User-Name': 'Camille',
                'X-Cicada-Role-Level': 'utilisateur',
                'X-Cicada-Organisme-Id': '3',
                'X-Cicada-Organisme-Name': 'SNPN',
            }
            code, data = self._req('GET', '/api/textes', headers=creator_without_site_role)
            self.assertEqual(code, 200)
            by_id = {t['id_texte']: t for t in data['items']}
            self.assertTrue(by_id[created_tid]['is_referent'])
            self.assertTrue(by_id[created_tid]['is_creator'])
            self.assertTrue(by_id[created_tid]['can_edit'])
            self.assertEqual(by_id[created_tid]['edit_source'], 'owner')
            self.assertFalse(by_id[1]['is_referent'])
            self.assertFalse(by_id[2]['is_referent'])
            self.assertEqual(
                self._req('PUT', f'/api/textes/{created_tid}', headers=creator_without_site_role, body=sample_payload_101)[0],
                200,
            )
            self.assertEqual(
                self._req('PUT', '/api/textes/1', headers=creator_without_site_role, body=sample_payload_101)[0],
                403,
            )

            # Un autre utilisateur standard voit is_referent=False sur ce texte
            code, data = self._req('GET', '/api/textes', headers=viewer_hdrs)
            by_id = {t['id_texte']: t for t in data['items']}
            self.assertFalse(by_id[created_tid]['is_referent'])
            self.assertFalse(by_id[created_tid]['can_edit'])

            # 8. Un utilisateur standard (sans aucun site dans « Mes sites ») reçoit bien
            #    tous les contours des réserves en lecture publique sur /api/cicada/sites
            code, sites_data = self._req('GET', '/api/cicada/sites', headers=viewer_hdrs)
            self.assertEqual(code, 200)
            self.assertTrue(sites_data['available'])
            self.assertEqual(sorted(s['id_site'] for s in sites_data['items']), [101, 202])
            self.assertTrue(all(s.get('geom') and s['geom']['type'] == 'Polygon' for s in sites_data['items']))

    def test_internal_resource_certification_endpoint(self) -> None:
        with patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)):
            # Sans en-tête interne CICADA -> 403
            code, _ = self._req('GET', '/_cicada/resources/role_site:101')
            self.assertEqual(code, 403)

            # Rôle Référent OG réglementaire -> 200
            code, meta = self._req(
                'GET',
                '/_cicada/resources/role_og:3',
                headers={'X-Cicada-Internal-Call': '1'},
            )
            self.assertEqual(code, 200)
            self.assertEqual(meta['resource_id'], 'role_og:3')
            self.assertEqual(meta['label'], 'Référent OG réglementaire — SNPN')
            self.assertEqual(meta['id_organisme'], 3)
            self.assertIsNone(meta['id_site'])
            self.assertTrue(meta['requestable'])

            # Rôle Référent site réglementaire -> 200
            code, meta = self._req(
                'GET',
                '/_cicada/resources/role_site:101',
                headers={'X-Cicada-Internal-Call': '1'},
            )
            self.assertEqual(code, 200)
            self.assertEqual(meta['resource_id'], 'role_site:101')
            self.assertEqual(meta['label'], 'Référent site réglementaire — RNN de Camargue')
            self.assertEqual(meta['id_site'], 101)
            self.assertEqual(meta['id_organisme'], 3)
            self.assertTrue(meta['requestable'])

            # Ressource inexistante ou format obsolète -> 404
            for bad_res in ('role_og:999', 'role_site:999', 'texte:1', 'autre:1'):
                self.assertEqual(
                    self._req('GET', f'/_cicada/resources/{bad_res}', headers={'X-Cicada-Internal-Call': '1'})[0],
                    404,
                )

    def test_index_renders_theme_and_certified_host_origin(self) -> None:
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        conn.request(
            'GET',
            '/?color=salmon&name=Zonages+test&icon=fi-rr-map',
            headers={'X-Cicada-Host-Origin': 'https://cicada.example.org'},
        )
        resp = conn.getresponse()
        body = resp.read().decode('utf-8')
        conn.close()
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.getheader('Cache-Control'), 'no-store')
        self.assertIn('data-theme="salmon"', body)
        self.assertNotIn('data-theme="primary"', body)
        self.assertIn('<title>Zonages test — CICADA</title>', body)
        self.assertIn('<meta name="cicada-host-origin" content="https://cicada.example.org" />', body)
        self.assertIn('<app-root></app-root>', body)

        # Valeur de couleur ou origine hôte non autorisée (avec chemin ou schéma invalide) -> repli sûr
        for bad_origin in ('javascript:alert(1)', 'https://cicada.example.org/not-an-origin'):
            conn2 = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
            conn2.request(
                'GET',
                '/?color=invalid%22onload=1',
                headers={'X-Cicada-Host-Origin': bad_origin},
            )
            resp2 = conn2.getresponse()
            body2 = resp2.read().decode('utf-8')
            conn2.close()
            self.assertEqual(resp2.status, 200)
            self.assertIn('data-theme="primary"', body2)
            self.assertIn('<meta name="cicada-host-origin" content="" />', body2)

    def test_context_exposes_certified_host_origin_and_validates_texte_url(self) -> None:
        with (
            patch.object(settings, 'CICADA_CORE_API_URL', ''),
            patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)),
            patch.object(db, 'get_db_status', return_value={
                'engine': 'PostgreSQL / PostGIS',
                'database': 'cicada',
                'role': 'cicada_mod_zonages_reglementaires',
                'schema': 'mod_zonages_reglementaires',
                'postgis': '3.5',
                'cicada_sites_sql_ro': 2,
            }),
        ):
            admin_hdrs = {
                'X-Cicada-User-Id': '1',
                'X-Cicada-User-Name': 'Admin',
                'X-Cicada-Role-Level': 'super_admin',
                'X-Cicada-Host-Origin': 'https://cicada.example.org:8443',
            }
            code, ctx = self._req('GET', '/api/context', headers=admin_hdrs)
            self.assertEqual(code, 200)
            self.assertEqual(ctx['host_origin'], 'https://cicada.example.org:8443')

            # Origine malveillante rejetée -> chaîne vide
            code, bad_ctx = self._req(
                'GET',
                '/api/context',
                headers={**admin_hdrs, 'X-Cicada-Host-Origin': 'https://evil.org"onclick=1'},
            )
            self.assertEqual(code, 200)
            self.assertEqual(bad_ctx['host_origin'], '')

            # URL non http(s) rejetée à la création d'un texte
            code, err = self._req(
                'POST',
                '/api/textes',
                headers=admin_hdrs,
                body={
                    'nom_reglementation': 'Arrêté test URL',
                    'titre_texte': 'Arrêté test URL',
                    'url': 'javascript:alert(1)',
                },
            )
            self.assertEqual(code, 400)
            self.assertIn('http://', err.get('detail', ''))

            # URL https valide acceptée
            code, ok = self._req(
                'POST',
                '/api/textes',
                headers=admin_hdrs,
                body={
                    'nom_reglementation': 'Arrêté test URL valide',
                    'titre_texte': 'Arrêté test URL valide',
                    'url': 'https://www.legifrance.gouv.fr/jorf/id/JORFTEXT000000000001',
                },
            )
            self.assertEqual(code, 201)
            self.assertEqual(ok['url'], 'https://www.legifrance.gouv.fr/jorf/id/JORFTEXT000000000001')

    def test_root_static_assets_and_traversal_protection(self) -> None:
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        conn.request('GET', '/assets/images/banner-waves.png')
        resp = conn.getresponse()
        data = resp.read()
        conn.close()
        self.assertEqual(resp.status, 200)
        self.assertEqual(resp.getheader('Content-Type'), 'image/png')
        self.assertGreater(len(data), 0)

        conn2 = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        conn2.request('GET', '/../../backend/manage.py')
        resp2 = conn2.getresponse()
        resp2.read()
        conn2.close()
        self.assertEqual(resp2.status, 403)

    def test_internal_secret_enforced_except_health(self) -> None:
        with (
            patch.object(settings, 'CICADA_INTERNAL_SECRET', 'secret-hmac-test-256'),
            patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)),
        ):
            # /health reste accessible localement pour le HEALTHCHECK Docker
            self.assertEqual(self._req('GET', '/health')[0], 200)
            # Toute route métier ou interne sans X-Cicada-Internal-Secret -> 403 (GET/HEAD/POST/PUT/DELETE)
            self.assertEqual(self._req('GET', '/api/referentiel')[0], 403)
            self.assertEqual(self._req('HEAD', '/api/referentiel')[0], 403)
            self.assertEqual(self._req('POST', '/api/textes', body={'titre_texte': 'x'})[0], 403)
            self.assertEqual(self._req('PUT', '/api/textes/1', body={'titre_texte': 'x'})[0], 403)
            self.assertEqual(self._req('DELETE', '/api/textes/1')[0], 403)
            self.assertEqual(
                self._req('GET', '/_cicada/resources/role_og:3', headers={'X-Cicada-Internal-Call': '1'})[0],
                403,
            )
            # Mauvais secret -> 403
            self.assertEqual(
                self._req('GET', '/api/referentiel', headers={'X-Cicada-Internal-Secret': 'faux'})[0],
                403,
            )
            # Bon secret -> 200
            self.assertEqual(
                self._req(
                    'GET',
                    '/api/referentiel',
                    headers={'X-Cicada-Internal-Secret': 'secret-hmac-test-256'},
                )[0],
                200,
            )

    def test_index_injects_certified_host_origin_meta_and_rejects_malformed(self) -> None:
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        conn.request('GET', '/', headers={'X-Cicada-Host-Origin': 'https://cicada.example.org'})
        resp = conn.getresponse()
        body = resp.read().decode('utf-8')
        cache_ctl = resp.getheader('Cache-Control') or ''
        conn.close()
        self.assertEqual(resp.status, 200)
        self.assertIn('no-store', cache_ctl)
        self.assertIn('<meta name="cicada-host-origin" content="https://cicada.example.org" />', body)

        # Valeur malformée ou injection HTML -> ignorée (meta vide)
        conn2 = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        conn2.request(
            'GET',
            '/',
            headers={'X-Cicada-Host-Origin': 'javascript:alert(1)" /><script>x</script>'},
        )
        resp2 = conn2.getresponse()
        body2 = resp2.read().decode('utf-8')
        conn2.close()
        self.assertEqual(resp2.status, 200)
        self.assertIn('<meta name="cicada-host-origin" content="" />', body2)
        self.assertNotIn('javascript:alert', body2)

    def test_bridge_access_micro_cache_deduplicates_burst_and_never_caches_failures(self) -> None:
        access.clear_user_cache()
        calls: list[str] = []

        def fake_bridge(token: str, resource: str, query_string: str = '') -> dict:
            calls.append(f'{token}:{resource}')
            if resource == 'me':
                return {
                    'available': True,
                    'raw': {'user': {'id_role': 42, 'full_name': 'Alice', 'role_level': 'utilisateur'}},
                }
            if resource == 'sites':
                return {'available': True, 'items': []}
            if resource == 'access':
                if token == 'tok-fail':
                    return {'available': False, 'items': []}
                return {
                    'available': True,
                    'raw': {'requires_access': False, 'has_module_wide_access': True},
                    'items': [],
                }
            return {'available': False, 'items': []}

        with (
            patch.object(settings, 'CICADA_CORE_API_URL', 'http://web:8000/api/modules/bridge'),
            patch('apps.core.bridge.fetch_cicada_bridge', side_effect=fake_bridge),
        ):
            # 3 résolutions rapprochées avec le même jeton -> 1 seul appel /bridge/access/
            for _ in range(3):
                u = access.resolve_user({'X-Cicada-Bridge-Token': 'tok-ok'})
                self.assertTrue(u['bridge_available'])
            self.assertEqual(calls.count('tok-ok:access'), 1)

            # Échec /bridge/access/ jamais mis en cache (fail-closed systématique)
            u_fail1 = access.resolve_user({'X-Cicada-Bridge-Token': 'tok-fail'})
            u_fail2 = access.resolve_user({'X-Cicada-Bridge-Token': 'tok-fail'})
            self.assertFalse(u_fail1['bridge_available'])
            self.assertFalse(u_fail2['bridge_available'])
            self.assertEqual(calls.count('tok-fail:access'), 2)
        access.clear_user_cache()

    def test_max_upload_mb_header_and_binary_document_upload(self) -> None:
        import tempfile

        admin_hdrs = {
            'X-Cicada-User-Id': '1',
            'X-Cicada-User-Name': 'Admin',
            'X-Cicada-Role-Level': 'super_admin',
        }
        with (
            patch.object(settings, 'CICADA_CORE_API_URL', ''),
            patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)),
            patch('apps.zonages.repository.get_stats', return_value={
                'nb_textes': 0, 'nb_zones': 0, 'nb_dispositions': 0,
                'nb_exceptions': 0, 'nb_activites_zpf': 0,
            }),
            patch.object(db, 'get_db_status', return_value={
                'engine': 'PostgreSQL / PostGIS', 'database': 'cicada',
                'role': 'cicada_mod_zonages_reglementaires', 'schema': 'mod_zonages_reglementaires',
                'postgis': '3.5', 'cicada_sites_sql_ro': 0,
            }),
        ):
            # 1. Défaut 20 Mo sans en-tête, puis alignement sur X-Cicada-Max-Upload-MB
            code, ctx_default = self._req('GET', '/api/context', headers=admin_hdrs)
            self.assertEqual(code, 200)
            self.assertEqual(ctx_default['max_upload_mb'], 20)

            code, ctx_custom = self._req(
                'GET',
                '/api/context',
                headers={**admin_hdrs, 'X-Cicada-Max-Upload-MB': '50'},
            )
            self.assertEqual(code, 200)
            self.assertEqual(ctx_custom['max_upload_mb'], 50)

            # 2. Upload binaire direct respectant X-Cicada-Max-Upload-MB (rejet 413 > 1 Mo, accepté <= 1 Mo)
            with tempfile.TemporaryDirectory() as tmpdir, \
                 patch.object(settings, 'DOCS_DIR', Path(tmpdir)), \
                 patch('apps.zonages.views.ZonagesHandler._check_texte_write', return_value=True), \
                 patch('apps.zonages.repository.get_texte', return_value={'id_texte': 7, 'document': 'texte_7_arrete.pdf'}):
                conn_big = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
                try:
                    conn_big.request(
                        'POST',
                        '/api/textes/7/document?filename=arrete.pdf',
                        body=b'x' * (1024 * 1024 + 1),
                        headers={
                            **admin_hdrs,
                            'Content-Type': 'application/octet-stream',
                            'X-Cicada-Max-Upload-MB': '1',
                        },
                    )
                except (BrokenPipeError, ConnectionResetError):
                    pass
                resp_big = conn_big.getresponse()
                data_big = json.loads(resp_big.read().decode('utf-8'))
                conn_big.close()
                self.assertEqual(resp_big.status, 413)
                self.assertIn('1 Mo', data_big.get('detail', ''))

                conn_ok = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
                payload = b'%PDF-1.4\ncontenu-test'
                conn_ok.request(
                    'POST',
                    '/api/textes/7/document?filename=arrete.pdf',
                    body=payload,
                    headers={
                        **admin_hdrs,
                        'Content-Type': 'application/octet-stream',
                        'X-Cicada-Max-Upload-MB': '1',
                    },
                )
                resp_ok = conn_ok.getresponse()
                data_ok = json.loads(resp_ok.read().decode('utf-8'))
                conn_ok.close()
                self.assertEqual(resp_ok.status, 200)
                self.assertEqual(data_ok['document'], 'texte_7_arrete.pdf')
                self.assertEqual((Path(tmpdir) / 'texte_7_arrete.pdf').read_bytes(), payload)

    def test_texte_integration_validation_workflow(self) -> None:
        from datetime import date as _date

        admin_hdrs = {
            'X-Cicada-User-Id': '1',
            'X-Cicada-User-Name': 'Sophie Lefebvre',
            'X-Cicada-Role-Level': 'super_admin',
        }
        readonly_hdrs = {
            'X-Cicada-User-Id': '99',
            'X-Cicada-User-Name': 'Lecteur Externe',
            'X-Cicada-Role-Level': 'utilisateur',
        }
        site_ref_hdrs = {
            'X-Cicada-User-Id': '55',
            'X-Cicada-User-Name': 'Gestionnaire Camargue',
            'X-Cicada-Role-Level': 'utilisateur',
            'X-Cicada-Approved-Role-Sites': '101',
        }

        with (
            patch.object(settings, 'CICADA_CORE_API_URL', ''),
            patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)),
        ):
            # 1. Création d'un texte : date_validation et validateur ignorés au début
            code, created = self._req(
                'POST',
                '/api/textes',
                body={
                    'nom_reglementation': 'Arrêté test validation',
                    'titre_texte': 'Arrêté portant test de validation',
                    'id_site': 101,
                    'date_validation': '2020-01-01',
                    'validateur': 'Forged',
                },
                headers=site_ref_hdrs,
            )
            self.assertEqual(code, 201)
            self.assertEqual(created['date_validation'], '')
            self.assertEqual(created['validateur'], '')
            tid = created['id_texte']

            # 2. Un utilisateur lecture seule ne peut pas valider
            code, _ = self._req('POST', f'/api/textes/{tid}/validate', body={}, headers=readonly_hdrs)
            self.assertEqual(code, 403)

            # 3. Validation d'un texte inexistant -> 404
            code, _ = self._req('POST', '/api/textes/9999/validate', body={}, headers=admin_hdrs)
            self.assertEqual(code, 404)

            # 4. Le gestionnaire valide l'intégration du texte -> date du jour + nom du validateur
            code, validated = self._req('POST', f'/api/textes/{tid}/validate', body={}, headers=site_ref_hdrs)
            self.assertEqual(code, 200)
            self.assertEqual(validated['date_validation'], _date.today().isoformat())
            self.assertEqual(validated['validateur'], 'Gestionnaire Camargue')

            # 5. Une modification ultérieure du texte conserve date_validation et validateur
            code, updated = self._req(
                'PUT',
                f'/api/textes/{tid}',
                body={
                    'nom_reglementation': 'Arrêté test validation (corrigé)',
                    'titre_texte': 'Arrêté portant test de validation',
                    'id_site': 101,
                    'date_validation': '',
                    'validateur': '',
                },
                headers=site_ref_hdrs,
            )
            self.assertEqual(code, 200)
            self.assertEqual(updated['date_validation'], _date.today().isoformat())
            self.assertEqual(updated['validateur'], 'Gestionnaire Camargue')


if __name__ == '__main__':
    unittest.main()
