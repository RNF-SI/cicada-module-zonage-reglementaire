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

    def test_dockerfile_requires_access_true(self) -> None:
        dockerfile = (settings.PROJECT_DIR / 'Dockerfile').read_text(encoding='utf-8')
        self.assertIn('LABEL org.cicada.module.requires_access="true"', dockerfile)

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
            src / 'app' / 'features' / 'access' / 'texte-access-sections.component.ts',
            src / 'app' / 'features' / 'access' / 'texte-access-sections.component.html',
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
            src / 'app' / 'features' / 'dispositions' / 'disposition-modal.component.ts',
            src / 'app' / 'features' / 'dispositions' / 'disposition-modal.component.html',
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

        if norm.startswith('SAVEPOINT') or norm.startswith('RELEASE SAVEPOINT') or norm.startswith('ROLLBACK TO SAVEPOINT'):
            return _FakeCursor([])
        if 'referentiels.t_espace_protege' in norm:
            site_names = self.state.get('site_names', {})
            ids = set(params[0]) if params else set()
            return _FakeCursor([{'id_site': sid, 'nom_site': name} for sid, name in site_names.items() if sid in ids])
        if 'referentiels.cor_og_site' in norm:
            org_sites = self.state.get('org_sites', {})
            return _FakeCursor([{'id_site': sid} for sid in org_sites.get(int(params[0]), [])])
        if norm.startswith('SELECT COUNT(DISTINCT id_zone) AS n FROM cor_texte_zone WHERE id_texte = ANY(%s)'):
            tids = set(params[0])
            zones = {zid for tid, zids in self.state.get('texte_zones', {}).items() if tid in tids for zid in zids}
            return _FakeCursor([{'n': len(zones)}])
        if norm.startswith('SELECT id_texte, id_site, created_by_id FROM t_texte'):
            return _FakeCursor([dict(t) for t in textes.values()])
        if norm.startswith('SELECT t.id_texte, t.id_site, t.type_reglementation, t.nom_reglementation'):
            tz = self.state.get('texte_zones', {})
            return _FakeCursor([
                {**t, 'nb_zones': len(tz.get(t['id_texte'], [])), 'nb_dispositions': 2}
                for t in sorted(textes.values(), key=lambda x: -x['id_texte'])
            ])
        if norm.startswith('SELECT id_texte, nom_reglementation, titre_texte, id_site FROM t_texte WHERE id_texte = %s'):
            tid = int(params[0])
            return _FakeCursor([dict(textes[tid])] if tid in textes else [])
        if norm.startswith('SELECT 1 FROM t_texte WHERE id_texte = %s'):
            return _FakeCursor([{'?column?': 1}] if int(params[0]) in textes else [])
        if norm.startswith('SELECT * FROM t_texte WHERE id_texte = %s'):
            tid = int(params[0])
            return _FakeCursor([dict(textes[tid])] if tid in textes else [])
        if norm.startswith('SELECT * FROM t_texte WHERE id_texte = ANY(%s) ORDER BY id_texte DESC'):
            ids = set(params[0])
            return _FakeCursor(sorted((dict(t) for tid, t in textes.items() if tid in ids), key=lambda x: -x['id_texte']))
        if norm.startswith('SELECT * FROM t_texte ORDER BY id_texte DESC'):
            return _FakeCursor(sorted((dict(t) for t in textes.values()), key=lambda x: -x['id_texte']))
        if norm.startswith('SELECT z.id_zone, z.nom_zone') or norm.startswith('SELECT z.id_zone, z.nom_zone, z.description'):
            return _FakeCursor([])
        if norm.startswith('SELECT COUNT('):
            return _FakeCursor([{'n': len(textes) if 'FROM t_texte' in norm else 0}])
        if norm.startswith('SELECT d.* FROM t_disposition'):
            return _FakeCursor([])
        raise AssertionError(f'Requête SQL inattendue dans le test : {norm}')


def _sample_state() -> dict:
    return {
        'site_names': {101: 'RNN de Camargue', 202: 'RNN des Aiguilles Rouges'},
        'org_sites': {3: [101]},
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


class CicadaBridgeAccessTests(unittest.TestCase):
    def setUp(self) -> None:
        access.clear_user_cache()

    def test_resolve_user_reads_cicada_bridge_access_live(self) -> None:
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
                return {'available': True, 'items': [{'id_site': 101}]}
            if resource == 'access':
                return {
                    'available': True,
                    'raw': {'requires_access': True, 'has_module_wide_access': False},
                    'items': [
                        {'id': 5, 'resource_id': 'texte:1', 'status': 'approved', 'created_at': '2026-12-08T10:00:00Z'},
                        {'id': 6, 'resource_id': 'texte:2', 'status': 'pending', 'justification': 'Besoin', 'created_at': '2026-12-08T11:00:00Z'},
                    ],
                }
            return {'available': False, 'items': []}

        with patch.object(settings, 'CICADA_CORE_API_URL', 'http://web:8000/api/modules/bridge'):
            with patch('apps.core.bridge.fetch_cicada_bridge', side_effect=fake_bridge):
                user = access.resolve_user({'X-Cicada-Bridge-Token': 'tok-1'})
                self.assertTrue(user['requires_access'])
                self.assertFalse(user['has_global_access'])
                self.assertEqual(user['approved_texte_ids'], {1})

                conn = _FakeConn(_sample_state())
                self.assertEqual(access.get_accessible_texte_ids(conn, user), {1})
                cat = access.list_access_catalog(conn, user)
                self.assertEqual([t['id_texte'] for t in cat['pending']], [2])
                self.assertEqual(cat['other'], [])

    def test_bridge_access_outage_is_fail_closed(self) -> None:
        def broken_bridge(token: str, resource: str, query: str = '') -> dict:
            if resource == 'me':
                return {'available': True, 'raw': {'user': {'id_role': 1, 'role_level': 'super_admin'}}}
            return {'available': False, 'items': []}

        with patch.object(settings, 'CICADA_CORE_API_URL', 'http://web:8000/api/modules/bridge'):
            with patch('apps.core.bridge.fetch_cicada_bridge', side_effect=broken_bridge):
                user = access.resolve_user({'X-Cicada-Bridge-Token': 'tok-broken'})
                self.assertFalse(user['bridge_available'])
                self.assertTrue(user['requires_access'])
                self.assertFalse(user['has_global_access'])
                self.assertEqual(user['approved_texte_ids'], set())


class HttpPerTexteEnforcementTests(unittest.TestCase):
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

    def _req(self, method: str, path: str, headers: dict[str, str] | None = None) -> tuple[int, dict]:
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        conn.request(method, path, headers={'Accept': 'application/json', **(headers or {})})
        resp = conn.getresponse()
        payload = json.loads(resp.read().decode('utf-8'))
        conn.close()
        return resp.status, payload

    def test_open_to_all_vs_requires_access_modes(self) -> None:
        base_hdrs = {
            'X-Cicada-User-Id': '25',
            'X-Cicada-User-Name': 'Alice',
            'X-Cicada-Role-Level': 'utilisateur',
            'X-Cicada-Organisme-Id': '3',
            'X-Cicada-Site-Ids': '101',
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
            # 1. Mode « Ouvert à tous » (requires_access=false) : tout est visible sans demande
            open_hdrs = {**base_hdrs, 'X-Cicada-Requires-Access': 'false'}
            code, data = self._req('GET', '/api/textes', headers=open_hdrs)
            self.assertEqual(code, 200)
            self.assertEqual(sorted(t['id_texte'] for t in data['items']), [1, 2])
            self.assertEqual(self._req('GET', '/api/textes/2', headers=open_hdrs)[0], 200)

            # 2. Mode « Accès sur demande » (requires_access=true) : 0 texte tant que non approuvé
            restricted_hdrs = {**base_hdrs, 'X-Cicada-Requires-Access': 'true'}
            code, data = self._req('GET', '/api/textes', headers=restricted_hdrs)
            self.assertEqual(code, 200)
            self.assertEqual(data['items'], [])
            self.assertEqual(self._req('GET', '/api/textes/1', headers=restricted_hdrs)[0], 403)

            code, cat = self._req('GET', '/api/access/catalog', headers=restricted_hdrs)
            self.assertEqual(code, 200)
            self.assertEqual([t['id_texte'] for t in cat['other']], [1, 2])
            self.assertTrue(cat['other'][0]['in_user_organisme'])
            self.assertEqual(cat['locked_zones_count'], 3)

            # 3. Une fois le texte #1 approuvé dans CICADA : #1 -> 200, #2 -> 403
            approved_hdrs = {**restricted_hdrs, 'X-Cicada-Approved-Textes': '1', 'X-Cicada-Pending-Textes': '2'}
            self.assertEqual(self._req('GET', '/api/textes/1', headers=approved_hdrs)[0], 200)
            self.assertEqual(self._req('GET', '/api/textes/2', headers=approved_hdrs)[0], 403)
            code, cat = self._req('GET', '/api/access/catalog', headers=approved_hdrs)
            self.assertEqual([t['id_texte'] for t in cat['pending']], [2])
            self.assertEqual(cat['other'], [])

    def test_internal_resource_certification_endpoint(self) -> None:
        with patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)):
            # Sans en-tête interne CICADA -> 403
            code, _ = self._req('GET', '/_cicada/resources/texte:1')
            self.assertEqual(code, 403)

            # Avec en-tête interne CICADA -> 200 avec le libellé officiel
            code, meta = self._req(
                'GET',
                '/_cicada/resources/texte:1',
                headers={'X-Cicada-Internal-Call': '1'},
            )
            self.assertEqual(code, 200)
            self.assertEqual(meta['resource_id'], 'texte:1')
            self.assertEqual(meta['label'], 'Décret RNN Camargue')
            self.assertTrue(meta['requestable'])

            # Ressource inexistante ou format invalide -> 404
            self.assertEqual(
                self._req('GET', '/_cicada/resources/texte:999', headers={'X-Cicada-Internal-Call': '1'})[0],
                404,
            )
            self.assertEqual(
                self._req('GET', '/_cicada/resources/autre:1', headers={'X-Cicada-Internal-Call': '1'})[0],
                404,
            )

    def test_index_renders_theme_server_side_without_flash(self) -> None:
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        conn.request('GET', '/?color=salmon&name=Zonages+test&icon=fi-rr-map')
        resp = conn.getresponse()
        body = resp.read().decode('utf-8')
        conn.close()
        self.assertEqual(resp.status, 200)
        self.assertIn('data-theme="salmon"', body)
        self.assertNotIn('data-theme="primary"', body)
        self.assertIn('<title>Zonages test — CICADA</title>', body)
        self.assertIn('<app-root></app-root>', body)

        # Valeur de couleur non autorisée -> reste sur primary
        conn2 = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        conn2.request('GET', '/?color=invalid%22onload=1')
        resp2 = conn2.getresponse()
        body2 = resp2.read().decode('utf-8')
        conn2.close()
        self.assertEqual(resp2.status, 200)
        self.assertIn('data-theme="primary"', body2)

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


if __name__ == '__main__':
    unittest.main()
