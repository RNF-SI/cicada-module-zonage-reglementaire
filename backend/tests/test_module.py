"""
Tests unitaires du module CICADA « Zonages réglementaires » (sans dépendance PostgreSQL).
Exécution : python3 -m unittest discover -s backend/tests -v
"""
from __future__ import annotations

import http.client
import io
import json
import sys
import threading
import unittest
import zipfile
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
from apps.referentiel import (  # noqa: E402
    ACTIVITES_BY_CODE,
    ACTIVITES_ZPF,
    export_cicada_referentiel_csv,
    get_referentiel_payload,
    list_cicada_referentiels,
)
from apps.zonages import search_index, views  # noqa: E402
from apps.zonages.geo_utils import validate_wgs84_geojson  # noqa: E402
from config import settings  # noqa: E402


class ReferentielTests(unittest.TestCase):
    def test_zpf_activities_loaded_from_csv(self) -> None:
        self.assertEqual(len(ACTIVITES_ZPF), 420)
        self.assertIn('A', ACTIVITES_BY_CODE)
        self.assertIn('A.1.1.1', ACTIVITES_BY_CODE)
        self.assertEqual(ACTIVITES_BY_CODE['A.1.1.1']['niveau'], 3)
        self.assertEqual(ACTIVITES_BY_CODE['A.1.1.1']['parent'], 'A.1.1')
        self.assertIn('hors pratique agricole', ACTIVITES_BY_CODE['A']['definition'])
        self.assertIn('libre évolution', ACTIVITES_BY_CODE['J.2.1']['definition'])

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

        theme_codes = [t['code'] for t in payload['nomenclatures']['THEME']]
        self.assertEqual(len(theme_codes), 28)
        for new_theme in (
            "Détention, port et recel d'armes à feu et munitions",
            'Activités industrielles',
            'Activités commerciales',
            "Gestion de l'aire protégée",
        ):
            self.assertIn(new_theme, theme_codes)
            self.assertIn(new_theme, payload['matrice_theme_zpf'])
        for theme, zpf_codes in payload['matrice_theme_zpf'].items():
            self.assertIn(theme, theme_codes)
            for zc in zpf_codes:
                self.assertIn(zc, ACTIVITES_BY_CODE, f'Code ZPF inconnu dans matrice {theme}: {zc}')

        attrs = payload['attributs_transversaux']
        attr_codes = [a['code'] for a in attrs]
        self.assertEqual(len(attr_codes), len(set(attr_codes)), 'Codes doublons dans attributs_transversaux')
        attrs_by_code = {a['code']: a for a in attrs}
        for i in range(1, 9):
            self.assertIn(f'ANI.{i}', attrs_by_code)
            self.assertEqual(attrs_by_code[f'ANI.{i}']['attribut'], 'Animaux')
            self.assertEqual(attrs_by_code[f'ANI.{i}']['niveau'], 1)
        for i in range(1, 5):
            code = f'ATCHIEN.{i}'
            self.assertIn(code, attrs_by_code)
            self.assertEqual(attrs_by_code[code]['attribut'], 'Animaux')
            self.assertEqual(attrs_by_code[code]['niveau'], 2)
            self.assertEqual(attrs_by_code[code]['parent_code'], 'ANI.8')
            self.assertEqual(attrs_by_code[code]['parent_valeur'], 'Chien')
        self.assertEqual(
            attrs_by_code['ATCHIEN.4']['valeur'],
            'Accompagnant des personnes non voyantes',
        )

        pratiques = payload['pratiques_associees']
        prat_codes = [p['code'] for p in pratiques]
        self.assertEqual(len(prat_codes), len(set(prat_codes)), 'Codes doublons dans pratiques_associees')
        self.assertTrue(
            any(p['branche'] == 'A.1' and p['attribut'] == 'Cheptel' and p['valeur'] == 'Équins' for p in pratiques)
        )
        self.assertEqual(
            len(set(attr_codes) & set(prat_codes)),
            0,
            'Collision de code entre attributs_transversaux et pratiques_associees',
        )

    def test_cicada_referentiels_catalog_and_csv_exports(self) -> None:
        refs = list_cicada_referentiels()
        codes = [r['code'] for r in refs]
        self.assertEqual(
            codes,
            ['ZPF_ACTIVITES', 'ZPF_ATTRIBUTS_PRATIQUES', 'ZPF_NOMENCLATURES', 'ZPF_MATRICE_THEME'],
        )
        for ref in refs:
            self.assertGreater(ref['nombre'], 0)
            exported = export_cicada_referentiel_csv(ref['code'])
            self.assertIsNotNone(exported)
            raw, filename = exported
            self.assertTrue(filename.endswith('.csv'))
            self.assertTrue(raw.startswith(b'\xef\xbb\xbf'))
            lines = raw.decode('utf-8-sig').splitlines()
            self.assertGreaterEqual(len(lines), 2)
            self.assertIn(';', lines[0])
        self.assertIsNone(export_cicada_referentiel_csv('INCONNU'))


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
        self.assertIn(f'"{settings.DB_SCHEMA}".f_unaccent_text', rendered)
        self.assertIn(f'"{settings.DB_SCHEMA}".f_disposition_search_vector', rendered)
        self.assertIn('idx_mod_disp_search_fts', rendered)
        self.assertNotIn('CREATE EXTENSION', rendered.upper())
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
            src / 'app' / 'shared' / 'search-index.ts',
            src / 'app' / 'shared' / 'components' / 'confirm-dialog' / 'confirm-dialog.component.ts',
            src / 'app' / 'shared' / 'components' / 'confirm-dialog' / 'confirm-dialog.component.html',
            src / 'app' / 'shared' / 'components' / 'toast' / 'toast.component.ts',
            src / 'app' / 'shared' / 'components' / 'toast' / 'toast.component.html',
            src / 'app' / 'shared' / 'components' / 'tag-badge' / 'tag-badge.component.ts',
            src / 'app' / 'shared' / 'components' / 'tag-badge' / 'tag-badge.component.html',
            src / 'app' / 'shared' / 'components' / 'disposition-logic' / 'portees-display.component.ts',
            src / 'app' / 'shared' / 'components' / 'disposition-logic' / 'attributs-display.component.ts',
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
            src / 'app' / 'features' / 'textes' / 'detail' / 'texte-detail.component.ts',
            src / 'app' / 'features' / 'textes' / 'detail' / 'texte-detail.component.html',
            src / 'app' / 'features' / 'textes' / 'detail' / 'texte-sidebar.component.ts',
            src / 'app' / 'features' / 'textes' / 'detail' / 'texte-sidebar.component.html',
            src / 'app' / 'features' / 'textes' / 'detail' / 'texte-exports.component.ts',
            src / 'app' / 'features' / 'textes' / 'detail' / 'texte-exports.component.html',
            src / 'app' / 'features' / 'textes' / 'detail' / 'texte-settings.component.ts',
            src / 'app' / 'features' / 'textes' / 'detail' / 'texte-settings.component.html',
            src / 'app' / 'features' / 'textes' / 'detail' / 'texte-import-grid.component.ts',
            src / 'app' / 'features' / 'textes' / 'detail' / 'texte-import-grid.component.html',
            src / 'app' / 'features' / 'zones' / 'zones-tab.component.ts',
            src / 'app' / 'features' / 'zones' / 'zones-tab.component.html',
            src / 'app' / 'features' / 'zones' / 'zone-modal.component.ts',
            src / 'app' / 'features' / 'zones' / 'zone-modal.component.html',
            src / 'app' / 'features' / 'dispositions' / 'dispositions-tab.component.ts',
            src / 'app' / 'features' / 'dispositions' / 'dispositions-tab.component.html',
            src / 'app' / 'features' / 'dispositions' / 'disposition-form.component.ts',
            src / 'app' / 'features' / 'dispositions' / 'disposition-form.component.html',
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

        if norm.startswith('SELECT nom_reglementation, date_validation FROM t_texte WHERE id_texte = %s'):
            t = textes.get(int(params[0]))
            return _FakeCursor(
                [{'nom_reglementation': t['nom_reglementation'], 'date_validation': t.get('date_validation', '')}]
                if t
                else []
            )

        if norm.startswith('SELECT date_validation FROM t_texte WHERE id_texte = %s'):
            t = textes.get(int(params[0]))
            return _FakeCursor([{'date_validation': t.get('date_validation', '')}] if t else [])

        if norm.startswith("SELECT id_texte FROM t_texte WHERE COALESCE(TRIM(date_validation), '') <> ''"):
            return _FakeCursor(
                [{'id_texte': t['id_texte']} for t in textes.values() if (t.get('date_validation') or '').strip()]
            )

        if norm.startswith('SELECT id_texte, id_site, created_by_id FROM t_texte WHERE id_texte = %s'):
            tid = int(params[0])
            return _FakeCursor([dict(textes[tid])] if tid in textes else [])

        if norm.startswith('SELECT id_texte, id_site, created_by_id FROM t_texte'):
            return _FakeCursor([dict(t) for t in textes.values()])

        if norm.startswith('SELECT id_texte, id_site FROM cor_texte_site'):
            t_sites: dict[int, list[int]] = self.state.setdefault('texte_sites', {})
            if 'WHERE id_texte = ANY(%s)' in norm:
                ids = set(params[0]) if params else set()
                rows = [
                    {'id_texte': tid, 'id_site': sid}
                    for tid, sids in sorted(t_sites.items())
                    if tid in ids
                    for sid in sorted(sids)
                ]
                return _FakeCursor(rows)
            rows = [
                {'id_texte': tid, 'id_site': sid}
                for tid, sids in sorted(t_sites.items())
                for sid in sorted(sids)
            ]
            return _FakeCursor(rows)

        if norm.startswith('INSERT INTO cor_texte_site'):
            tid, sid = int(params[0]), int(params[1])
            t_sites = self.state.setdefault('texte_sites', {})
            lst = t_sites.setdefault(tid, [])
            if sid not in lst:
                lst.append(sid)
            return _FakeCursor([])

        if norm.startswith('DELETE FROM cor_texte_site WHERE id_texte = %s'):
            tid = int(params[0])
            self.state.setdefault('texte_sites', {}).pop(tid, None)
            return _FakeCursor([])

        if norm.startswith('SELECT document, id_site, created_by_id, couvre_site_entier FROM t_texte WHERE id_texte = %s'):
            tid = int(params[0])
            return _FakeCursor([dict(textes[tid])] if tid in textes else [])

        if norm.startswith('SELECT document, id_site, created_by_id FROM t_texte WHERE id_texte = %s'):
            tid = int(params[0])
            return _FakeCursor([dict(textes[tid])] if tid in textes else [])

        if norm.startswith('SELECT * FROM t_texte WHERE id_texte = %s'):
            tid = int(params[0])
            return _FakeCursor([dict(textes[tid])] if tid in textes else [])

        if norm.startswith('SELECT * FROM t_texte ORDER BY id_texte'):
            reverse = 'DESC' in norm
            return _FakeCursor(sorted((dict(t) for t in textes.values()), key=lambda x: x['id_texte'], reverse=reverse))

        if norm.startswith('SELECT t.id_texte, t.nom_reglementation FROM t_texte t JOIN cor_texte_zone'):
            zid = int(params[0])
            t_zones: dict[int, list[int]] = self.state.get('texte_zones', {})
            rows = []
            for tid, zids in t_zones.items():
                if zid in zids and tid in textes and (textes[tid].get('date_validation') or '').strip():
                    rows.append({'id_texte': tid, 'nom_reglementation': textes[tid]['nom_reglementation']})
            return _FakeCursor(rows)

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
                'couvre_site_entier': params[20],
                'created_by_id': params[21],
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

        if norm.startswith('UPDATE t_texte SET couvre_site_entier = TRUE'):
            tid = int(params[0])
            if tid in textes:
                textes[tid]['couvre_site_entier'] = True
            return _FakeCursor([])

        if norm.startswith('UPDATE t_texte SET statut_texte = %s'):
            tid = int(params[1])
            if tid in textes:
                textes[tid]['statut_texte'] = params[0]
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
                if len(params) >= 20:
                    textes[tid]['statut_texte'] = params[9]
                    textes[tid]['id_texte_modifie'] = params[16]
                    textes[tid]['couvre_site_entier'] = params[18]
            return _FakeCursor([])

        if norm.startswith('SELECT id_site, created_by_id FROM t_texte WHERE id_texte = %s'):
            t = textes.get(int(params[0]))
            return _FakeCursor([{'id_site': t['id_site'], 'created_by_id': t.get('created_by_id')}] if t else [])

        if norm.startswith('DELETE FROM t_texte WHERE id_texte = %s'):
            textes.pop(int(params[0]), None)
            self.state.setdefault('texte_sites', {}).pop(int(params[0]), None)
            return _FakeCursor([])

        if norm.startswith('SELECT z.source_site_id FROM t_zone z JOIN cor_texte_zone tz'):
            tid = int(params[0])
            zones_map: dict[int, dict] = self.state.setdefault('zones', {})
            t_zones = self.state.setdefault('texte_zones', {})
            rows = []
            for zid in t_zones.get(tid, []):
                z = zones_map.get(zid)
                if z and z.get('source_site_id') is not None:
                    rows.append({'source_site_id': z['source_site_id']})
            return _FakeCursor(rows)

        if norm.startswith('INSERT INTO t_zone'):
            zones_map = self.state.setdefault('zones', {})
            new_zid = max(zones_map.keys(), default=100) + 1
            if 'ST_GeomFromGeoJSON' in norm:
                nom_z, desc_z, geom_z, src_sid, cby = params
            else:
                nom_z, desc_z, src_sid, cby = params
                geom_z = ''
            zones_map[new_zid] = {
                'id_zone': new_zid,
                'nom_zone': nom_z,
                'description': desc_z,
                'geom': geom_z,
                'surface_ha': 42.5 if geom_z else None,
                'source_site_id': src_sid,
                'created_by_id': cby,
                'created_at': '2026-12-10T12:00:00Z',
                'updated_at': '2026-12-10T12:00:00Z',
            }
            return _FakeCursor([{'id_zone': new_zid}])

        if norm.startswith('INSERT INTO cor_texte_zone'):
            tid, zid = int(params[0]), int(params[1])
            t_zones = self.state.setdefault('texte_zones', {})
            lst = t_zones.setdefault(tid, [])
            if zid not in lst:
                lst.append(zid)
            return _FakeCursor([])

        if norm.startswith('SELECT t.id_texte, t.nom_reglementation, t.statut_texte, t.date_validation FROM t_texte t JOIN cor_texte_zone'):
            zid = int(params[0])
            t_zones = self.state.setdefault('texte_zones', {})
            rows = []
            for tid, zids in sorted(t_zones.items()):
                if zid in zids and tid in textes:
                    t = textes[tid]
                    rows.append({
                        'id_texte': tid,
                        'nom_reglementation': t['nom_reglementation'],
                        'statut_texte': t.get('statut_texte', ''),
                        'date_validation': t.get('date_validation', ''),
                    })
            return _FakeCursor(rows)

        if norm.startswith('SELECT z.id_zone, z.nom_zone, z.description'):
            zones_map = self.state.setdefault('zones', {})
            t_zones = self.state.setdefault('texte_zones', {})
            if 'WHERE tz.id_texte = %s' in norm:
                tid = int(params[0])
                rows = [dict(zones_map[zid]) for zid in t_zones.get(tid, []) if zid in zones_map]
                return _FakeCursor(rows)
            if 'WHERE z.id_zone = %s' in norm:
                zid = int(params[0])
                return _FakeCursor([dict(zones_map[zid])] if zid in zones_map else [])
            return _FakeCursor([dict(z) for z in zones_map.values()])

        if norm.startswith('SELECT z.id_zone, z.nom_zone'):
            zones_map = self.state.setdefault('zones', {})
            t_zones = self.state.setdefault('texte_zones', {})
            if 'WHERE tz.id_texte = %s' in norm:
                tid = int(params[0])
                rows = [
                    {'id_zone': zid, 'nom_zone': zones_map[zid]['nom_zone']}
                    for zid in t_zones.get(tid, [])
                    if zid in zones_map
                ]
                return _FakeCursor(rows)
            if 'WHERE dz.id_disposition = %s' in norm:
                did = int(params[0])
                d_zones: dict[int, list[int]] = self.state.setdefault('disp_zones', {})
                rows = [
                    {
                        'id_zone': zid,
                        'nom_zone': zones_map[zid]['nom_zone'] if zid in zones_map else f'Zone #{zid}',
                    }
                    for zid in d_zones.get(did, [])
                ]
                return _FakeCursor(rows)
            return _FakeCursor([])
        if norm.startswith('INSERT INTO t_disposition'):
            disps_map: dict[int, dict] = self.state.setdefault('dispositions', {})
            new_did = max(disps_map.keys(), default=0) + 1
            row = {
                'id_disposition': new_did,
                'id_texte': int(params[0]),
                'type_portee': params[1],
                'code_portee': params[2],
                'portees': params[3],
                'regime': params[4],
                'attributs': params[5],
                'condition_temporelle': params[6],
                'condition_quantitative': params[7],
                'condition_autre': params[8],
                'article': params[9],
                'alinea': params[10],
                'verbatim': params[11],
                'id_disposition_parente': params[12],
                'id_groupe_exception': params[13] if len(params) > 13 else None,
                'portees_parentes': params[14] if len(params) > 14 else '[]',
                'created_at': '2026-12-10T12:00:00Z',
                'updated_at': '2026-12-10T12:00:00Z',
            }
            disps_map[new_did] = row
            return _FakeCursor([dict(row)])
        if norm.startswith('SELECT id_texte FROM t_disposition WHERE id_disposition = %s'):
            did = int(params[0])
            disps_map = self.state.setdefault('dispositions', {})
            d = disps_map.get(did)
            return _FakeCursor([{'id_texte': d['id_texte']}] if d else [])
        if norm.startswith('UPDATE t_disposition SET'):
            disps_map = self.state.setdefault('dispositions', {})
            did = int(params[-1])
            d = disps_map.get(did)
            if not d:
                return _FakeCursor([])
            d['type_portee'] = params[0]
            d['code_portee'] = params[1]
            d['portees'] = params[2]
            d['regime'] = params[3]
            d['attributs'] = params[4]
            d['condition_temporelle'] = params[5]
            d['condition_quantitative'] = params[6]
            d['condition_autre'] = params[7]
            d['article'] = params[8]
            d['alinea'] = params[9]
            d['verbatim'] = params[10]
            d['id_disposition_parente'] = params[11]
            if len(params) > 13 and params[12] is not None:
                d['portees_parentes'] = params[12]
            d['updated_at'] = '2026-12-11T12:00:00Z'
            return _FakeCursor([dict(d)])
        if norm.startswith('DELETE FROM cor_disposition_zone WHERE id_disposition = %s'):
            did = int(params[0])
            self.state.setdefault('disp_zones', {}).pop(did, None)
            return _FakeCursor([])
        if norm.startswith('DELETE FROM t_disposition WHERE id_texte = %s'):
            tid = int(params[0])
            disps_map = self.state.setdefault('dispositions', {})
            d_zones = self.state.setdefault('disp_zones', {})
            to_del = [did for did, d in disps_map.items() if int(d['id_texte']) == tid]
            for did in to_del:
                disps_map.pop(did, None)
                d_zones.pop(did, None)
            return _FakeCursor([])
        if norm.startswith('SELECT id_zone FROM cor_texte_zone WHERE id_texte = %s'):
            tid = int(params[0])
            t_zones = self.state.setdefault('texte_zones', {})
            return _FakeCursor([{'id_zone': zid} for zid in t_zones.get(tid, [])])
        if norm.startswith('DELETE FROM cor_texte_zone WHERE id_texte = %s'):
            tid = int(params[0])
            self.state.setdefault('texte_zones', {}).pop(tid, None)
            return _FakeCursor([])
        if norm.startswith('SELECT 1 FROM cor_texte_zone WHERE id_zone = %s LIMIT 1'):
            zid = int(params[0])
            t_zones = self.state.setdefault('texte_zones', {})
            found = any(zid in zids for zids in t_zones.values())
            return _FakeCursor([{'ok': 1}] if found else [])
        if norm.startswith('DELETE FROM t_zone WHERE id_zone = %s'):
            zid = int(params[0])
            self.state.setdefault('zones', {}).pop(zid, None)
            return _FakeCursor([])
        if norm.startswith('INSERT INTO cor_disposition_zone'):
            did, zid = int(params[0]), int(params[1])
            d_zones = self.state.setdefault('disp_zones', {})
            lst = d_zones.setdefault(did, [])
            if zid not in lst:
                lst.append(zid)
            return _FakeCursor([])
        if norm.startswith('SELECT dz.* FROM cor_disposition_zone'):
            d_zones = self.state.setdefault('disp_zones', {})
            disps_map = self.state.setdefault('dispositions', {})
            tid_filter = int(params[0]) if 'WHERE d.id_texte = %s' in norm and params else None
            rows = [
                {'id_disposition': did, 'id_zone': zid}
                for did, zids in sorted(d_zones.items())
                if tid_filter is None or (did in disps_map and int(disps_map[did]['id_texte']) == tid_filter)
                for zid in sorted(zids)
            ]
            return _FakeCursor(rows)
        if norm.startswith('SELECT * FROM cor_texte_zone'):
            t_zones = self.state.setdefault('texte_zones', {})
            tid_filter = int(params[0]) if 'WHERE id_texte = %s' in norm and params else None
            rows = [
                {'id_texte': tid, 'id_zone': zid}
                for tid, zids in sorted(t_zones.items())
                if tid_filter is None or tid == tid_filter
                for zid in sorted(zids)
            ]
            return _FakeCursor(rows)
        if norm.startswith('SELECT * FROM cor_disposition_zone'):
            d_zones = self.state.setdefault('disp_zones', {})
            rows = [
                {'id_disposition': did, 'id_zone': zid}
                for did, zids in sorted(d_zones.items())
                for zid in sorted(zids)
            ]
            return _FakeCursor(rows)
        if norm.startswith('SELECT * FROM t_disposition') or norm.startswith('SELECT d.* FROM t_disposition'):
            disps_map = self.state.setdefault('dispositions', {})
            d_zones = self.state.setdefault('disp_zones', {})
            items = [dict(d) for d in disps_map.values()]
            p_idx = 0
            if 'dz.id_zone = %s' in norm:
                target_zid = int(params[p_idx])
                p_idx += 1
                items = [d for d in items if target_zid in d_zones.get(int(d['id_disposition']), [])]
            if 'd.id_texte = %s' in norm or 'WHERE id_texte = %s' in norm:
                target_tid = int(params[p_idx])
                p_idx += 1
                items = [d for d in items if int(d['id_texte']) == target_tid]
            if 'f_unaccent_text(' in norm:
                raw_q = next(
                    (
                        p[1:-1]
                        for p in params[p_idx:]
                        if isinstance(p, str) and len(p) >= 2 and p.startswith('%') and p.endswith('%')
                    ),
                    '',
                )
                if raw_q:
                    items = [d for d in items if search_index.matches_disposition_row(d, raw_q)]
            return _FakeCursor(items)
        if norm.startswith('SELECT COUNT('):
            if 'FROM cor_texte_zone' in norm and 'WHERE tz.id_texte = %s' in norm:
                tid = int(params[0])
                zones_map = self.state.setdefault('zones', {})
                t_zones = self.state.setdefault('texte_zones', {})
                n = sum(1 for zid in t_zones.get(tid, []) if zid in zones_map)
                return _FakeCursor([{'n': n}])
            if 'FROM t_disposition WHERE id_texte = %s' in norm:
                tid = int(params[0])
                disps_map = self.state.setdefault('dispositions', {})
                n = sum(1 for d in disps_map.values() if int(d['id_texte']) == tid)
                return _FakeCursor([{'n': n}])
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
        with patch.object(settings, 'FRONTEND_DIR', settings.FRONTEND_SRC_DIR):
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
            self.assertIn('<title>Zonages test · CICADA</title>', body)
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
                self.assertIn('<title>Zonage réglementaire · CICADA</title>', body2)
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

            # 3b. Validation refusée tant que zone et disposition ne sont pas renseignées -> 400
            code, err_missing_both = self._req('POST', f'/api/textes/{tid}/validate', body={}, headers=site_ref_hdrs)
            self.assertEqual(code, 400)
            self.assertIn('zone', err_missing_both['detail'].lower())
            self.assertIn('disposition', err_missing_both['detail'].lower())

            # 3c. Ajout d'une zone seule : validation toujours refusée (disposition manquante) -> 400
            code, created_zone = self._req(
                'POST',
                '/api/zones',
                body={
                    'nom_zone': 'Zone test validation',
                    'description': 'Périmètre test',
                    'texte_ids': [tid],
                },
                headers=site_ref_hdrs,
            )
            self.assertEqual(code, 201)
            zid = created_zone['id_zone']

            code, err_missing_disp = self._req('POST', f'/api/textes/{tid}/validate', body={}, headers=site_ref_hdrs)
            self.assertEqual(code, 400)
            self.assertNotIn('zone', err_missing_disp['detail'].lower())
            self.assertIn('disposition', err_missing_disp['detail'].lower())

            # 3d. Texte avec disposition mais sans zone -> validation refusée (zone manquante) -> 400
            code, created_nozone = self._req(
                'POST',
                '/api/textes',
                body={
                    'nom_reglementation': 'Arrêté sans zone',
                    'titre_texte': 'Arrêté test sans zone',
                    'id_site': 101,
                },
                headers=site_ref_hdrs,
            )
            self.assertEqual(code, 201)
            tid_nozone = created_nozone['id_texte']
            code, _ = self._req(
                'POST',
                '/api/dispositions',
                body={
                    'id_texte': tid_nozone,
                    'type_portee': 'Thème',
                    'code_portee': 'Feu',
                    'regime': 'Interdit strict',
                    'verbatim': 'Disposition générale interdite.',
                },
                headers=site_ref_hdrs,
            )
            self.assertEqual(code, 201)
            code, err_missing_zone = self._req(
                'POST',
                f'/api/textes/{tid_nozone}/validate',
                body={},
                headers=site_ref_hdrs,
            )
            self.assertEqual(code, 400)
            self.assertIn('zone', err_missing_zone['detail'].lower())
            self.assertNotIn('disposition', err_missing_zone['detail'].lower())

            # 3e. Ajout d'une disposition au texte principal (désormais texte + zone + disposition remplis)
            code, _ = self._req(
                'POST',
                '/api/dispositions',
                body={
                    'id_texte': tid,
                    'type_portee': 'Thème',
                    'code_portee': 'Feu',
                    'regime': 'Interdit strict',
                    'verbatim': 'Interdiction générale sur la zone.',
                    'zone_ids': [zid],
                },
                headers=site_ref_hdrs,
            )
            self.assertEqual(code, 201)

            # 3f. Texte incomplet (titre vide en base) même avec zone + disposition -> 400
            saved_titre = self.state['textes'][tid]['titre_texte']
            self.state['textes'][tid]['titre_texte'] = ''
            code, err_missing_texte = self._req(
                'POST',
                f'/api/textes/{tid}/validate',
                body={},
                headers=site_ref_hdrs,
            )
            self.assertEqual(code, 400)
            self.assertIn('texte', err_missing_texte['detail'].lower())
            self.state['textes'][tid]['titre_texte'] = saved_titre

            # 4. Le gestionnaire valide l'intégration du texte -> date du jour + nom du validateur + verrouillage
            code, validated = self._req('POST', f'/api/textes/{tid}/validate', body={}, headers=site_ref_hdrs)
            self.assertEqual(code, 200)
            self.assertEqual(validated['date_validation'], _date.today().isoformat())
            self.assertEqual(validated['validateur'], 'Gestionnaire Camargue')
            self.assertTrue(validated['is_validated'])
            self.assertTrue(validated['is_locked'])
            self.assertEqual(validated['nb_zones'], 1)
            self.assertEqual(validated['nb_dispositions'], 1)

            # 5. Une fois validé, le texte est verrouillé en lecture seule (PUT, DELETE, ajout disposition -> 409)
            code, locked_err = self._req(
                'PUT',
                f'/api/textes/{tid}',
                body={
                    'nom_reglementation': 'Arrêté test validation (tentative verrouillée)',
                    'titre_texte': 'Arrêté portant test de validation',
                    'id_site': 101,
                },
                headers=site_ref_hdrs,
            )
            self.assertEqual(code, 409)
            self.assertIn('verrouillé', locked_err['detail'].lower())

            code, _ = self._req('DELETE', f'/api/textes/{tid}', headers=site_ref_hdrs)
            self.assertEqual(code, 409)

            code, _ = self._req(
                'POST',
                '/api/dispositions',
                body={
                    'id_texte': tid,
                    'type_portee': 'Qualificatif',
                    'code_portee': 'ATFEU.1',
                    'regime': 'Interdit strict',
                    'verbatim': 'Tentative sur texte verrouillé.',
                },
                headers=site_ref_hdrs,
            )
            self.assertEqual(code, 409)

            # 6. Déverrouillage interdit en lecture seule -> 403
            code, _ = self._req('POST', f'/api/textes/{tid}/unvalidate', body={}, headers=readonly_hdrs)
            self.assertEqual(code, 403)

            # 7. Le gestionnaire repasse le texte en cours d'intégration (unvalidate) -> déverrouillé
            code, unlocked = self._req('POST', f'/api/textes/{tid}/unvalidate', body={}, headers=site_ref_hdrs)
            self.assertEqual(code, 200)
            self.assertEqual(unlocked['date_validation'], '')
            self.assertEqual(unlocked['validateur'], '')
            self.assertFalse(unlocked['is_validated'])
            self.assertFalse(unlocked['is_locked'])

            # 8. La modification redevient autorisée après déverrouillage
            code, updated = self._req(
                'PUT',
                f'/api/textes/{tid}',
                body={
                    'nom_reglementation': 'Arrêté test validation (corrigé)',
                    'titre_texte': 'Arrêté portant test de validation',
                    'id_site': 101,
                },
                headers=site_ref_hdrs,
            )
            self.assertEqual(code, 200)
            self.assertEqual(updated['nom_reglementation'], 'Arrêté test validation (corrigé)')

            # 9. Export JSON filtré par texte ne retourne que le texte demandé
            code, exported = self._req('GET', f'/api/export/json?id_texte={tid}', headers=site_ref_hdrs)
            self.assertEqual(code, 200)
            exported_ids = [t['id_texte'] for t in exported['tables']['1_Texte']]
            self.assertEqual(exported_ids, [tid])

    def test_internal_cicada_referentiels_endpoints(self) -> None:
        # 1. Sans en-tête X-Cicada-Internal-Call -> 403
        code, _ = self._req('GET', '/_cicada/referentiels/')
        self.assertEqual(code, 403)
        code, _ = self._req('GET', '/_cicada/referentiels/ZPF_ACTIVITES/csv/')
        self.assertEqual(code, 403)

        # 2. Avec X-Cicada-Internal-Call: 1 -> 200 avec les 4 référentiels ZPF
        internal_hdrs = {'X-Cicada-Internal-Call': '1'}
        code, data = self._req('GET', '/_cicada/referentiels/', headers=internal_hdrs)
        self.assertEqual(code, 200)
        refs = data['referentiels']
        self.assertEqual(
            [r['code'] for r in refs],
            ['ZPF_ACTIVITES', 'ZPF_ATTRIBUTS_PRATIQUES', 'ZPF_NOMENCLATURES', 'ZPF_MATRICE_THEME'],
        )

        # 3. Téléchargement CSV pour chaque référentiel + 404 si inconnu
        for ref in refs:
            conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
            conn.request('GET', f"/_cicada/referentiels/{ref['code']}/csv/", headers=internal_hdrs)
            resp = conn.getresponse()
            body = resp.read()
            conn.close()
            self.assertEqual(resp.status, 200)
            self.assertIn('text/csv', resp.getheader('Content-Type') or '')
            self.assertIn('.csv', resp.getheader('Content-Disposition') or '')
            self.assertTrue(body.startswith(b'\xef\xbb\xbf'))

        code, _ = self._req('GET', '/_cicada/referentiels/INCONNU/csv/', headers=internal_hdrs)
        self.assertEqual(code, 404)

    def test_multisite_texte_and_full_site_coverage(self) -> None:
        admin_hdrs = {
            'X-Cicada-User-Id': '1',
            'X-Cicada-User-Name': 'Super Admin',
            'X-Cicada-Role-Level': 'super_admin',
        }
        ref_202_hdrs = {
            'X-Cicada-User-Id': '35',
            'X-Cicada-User-Name': 'Référent 202',
            'X-Cicada-Role-Level': 'utilisateur',
            'X-Cicada-Approved-Role-Sites': '202',
        }
        ref_101_hdrs = {
            'X-Cicada-User-Id': '36',
            'X-Cicada-User-Name': 'Référent 101',
            'X-Cicada-Role-Level': 'utilisateur',
            'X-Cicada-Approved-Role-Sites': '101',
        }

        with (
            patch.object(settings, 'CICADA_CORE_API_URL', ''),
            patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)),
        ):
            # 1. Création d'un texte multisite (101 + 202) par un référent qui n'a que 101 -> 403
            code, _ = self._req(
                'POST',
                '/api/textes',
                headers=ref_101_hdrs,
                body={
                    'nom_reglementation': 'Arrêté inter-réserves',
                    'titre_texte': 'Arrêté couvrant deux réserves naturelles',
                    'site_ids': [101, 202],
                },
            )
            self.assertEqual(code, 403)

            # 2. Création par super_admin avec couvre_site_entier=True sur [101, 202]
            code, created = self._req(
                'POST',
                '/api/textes',
                headers=admin_hdrs,
                body={
                    'nom_reglementation': 'Arrêté inter-réserves complet',
                    'titre_texte': 'Arrêté couvrant intégralement deux réserves',
                    'site_ids': [101, 202],
                    'couvre_site_entier': True,
                },
            )
            self.assertEqual(code, 201)
            tid = created['id_texte']
            self.assertEqual(created['site_ids'], [101, 202])
            self.assertEqual(created['id_site'], 101)
            self.assertTrue(created['couvre_site_entier'])
            self.assertEqual([s['id_site'] for s in created['sites']], [101, 202])
            self.assertEqual(created['nb_zones'], 2)
            self.assertEqual(
                sorted(z['source_site_id'] for z in created['zones']),
                [101, 202],
            )
            self.assertTrue(all(z['geom_json'] and z['geom_json']['type'] == 'Polygon' for z in created['zones']))

            # 3. Un référent du site 202 peut éditer ce texte multisite (même si id_site primaire = 101)
            code, texte_for_202 = self._req('GET', f'/api/textes/{tid}', headers=ref_202_hdrs)
            self.assertEqual(code, 200)
            self.assertTrue(texte_for_202['can_edit'])
            self.assertEqual(texte_for_202['edit_source'], 'referent_site_reg')

            # 4. Ré-enregistrement avec couvre_site_entier=True ne duplique pas les zones existantes
            code, updated = self._req(
                'PUT',
                f'/api/textes/{tid}',
                headers=ref_202_hdrs,
                body={
                    'nom_reglementation': 'Arrêté inter-réserves complet (MAJ)',
                    'titre_texte': 'Arrêté couvrant intégralement deux réserves',
                    'site_ids': [101, 202],
                    'couvre_site_entier': True,
                },
            )
            self.assertEqual(code, 200)
            self.assertEqual(updated['nb_zones'], 2)

            # 5. Endpoint POST /api/textes/<id>/cover-sites sur un texte existant sans zone
            code, created2 = self._req(
                'POST',
                '/api/textes',
                headers=ref_101_hdrs,
                body={
                    'nom_reglementation': 'Arrêté Camargue simple',
                    'titre_texte': 'Arrêté Camargue sans couverture initiale',
                    'site_ids': [101],
                    'couvre_site_entier': False,
                },
            )
            self.assertEqual(code, 201)
            tid2 = created2['id_texte']
            self.assertEqual(created2['nb_zones'], 0)
            self.assertFalse(created2['couvre_site_entier'])

            code, covered = self._req(
                'POST',
                f'/api/textes/{tid2}/cover-sites',
                headers=ref_101_hdrs,
                body={},
            )
            self.assertEqual(code, 200)
            self.assertEqual(covered['created_zones_count'], 1)
            self.assertTrue(covered['texte']['couvre_site_entier'])
            self.assertEqual(covered['texte']['nb_zones'], 1)
            self.assertEqual(covered['texte']['zones'][0]['source_site_id'], 101)

    def test_create_dispositions_mixed_portees_and_legacy_compat(self) -> None:
        admin_hdrs = {
            'X-Cicada-User-Id': '1',
            'X-Cicada-User-Name': 'Super Admin',
            'X-Cicada-Role-Level': 'super_admin',
        }

        with (
            patch.object(settings, 'CICADA_CORE_API_URL', ''),
            patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)),
        ):
            # 1. Sélection combinée multi-portées (Activité + Thème + Qualificatif) avec connecteurs ET/OU et déduplication
            code, res = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Interdit strict',
                    'zone_ids': [11, 12],
                    'article': 'Art. 4',
                    'verbatim': 'Les activités A.1 ou A.5 et le feu en milieu aquatique ou marin motorisé sont interdits.',
                    'portees': [
                        {'type_portee': 'Activité', 'code_portee': 'A.1', 'connecteur': 'ET'},
                        {'type_portee': 'Activité', 'code_portee': 'A.5', 'connecteur': 'OU'},
                        {'type_portee': 'Activité', 'code_portee': 'A.1', 'connecteur': 'ET'},
                        {'type_portee': 'Thème', 'code_portee': 'Feu', 'connecteur': 'ET'},
                        {'type_portee': 'Qualificatif', 'code_portee': 'ATMIL.2', 'connecteur': 'ET'},
                        {'type_portee': 'Qualificatif', 'code_portee': 'ATMIL.3', 'connecteur': 'OU'},
                        {'type_portee': 'Qualificatif', 'code_portee': 'ATMIL.2', 'connecteur': 'ET'},
                        {'type_portee': 'Qualificatif', 'code_portee': 'ATMOD.1', 'connecteur': 'ET'},
                    ],
                },
            )
            self.assertEqual(code, 201)
            self.assertEqual(res['count'], 1)
            disp = res['created'][0]
            self.assertEqual(disp['type_portee'], 'Activité')
            self.assertEqual(disp['code_portee'], 'A.1')
            self.assertEqual(
                disp['portees'],
                [
                    {'type_portee': 'Activité', 'code_portee': 'A.1', 'connecteur': None},
                    {'type_portee': 'Activité', 'code_portee': 'A.5', 'connecteur': 'OU'},
                    {'type_portee': 'Thème', 'code_portee': 'Feu', 'connecteur': 'ET'},
                    {'type_portee': 'Qualificatif', 'code_portee': 'ATMIL.2', 'connecteur': 'ET'},
                    {'type_portee': 'Qualificatif', 'code_portee': 'ATMIL.3', 'connecteur': 'OU'},
                    {'type_portee': 'Qualificatif', 'code_portee': 'ATMOD.1', 'connecteur': 'ET'},
                ],
            )
            self.assertEqual(
                [(a['code'], a['attribut'], a['valeur'], a['connecteur']) for a in disp['attributs']],
                [
                    ('ATMIL.2', 'Milieu', 'Aquatique', None),
                    ('ATMIL.3', 'Milieu', 'Marin', 'OU'),
                    ('ATMOD.1', 'Mode', 'Motorisé', 'ET'),
                ],
            )
            self.assertEqual(disp['zone_ids'], [11, 12])

            # 2. Modification (PUT) avec multi-portées et bascule des connecteurs ET/OU
            code, updated = self._req(
                'PUT',
                f"/api/dispositions/{disp['id_disposition']}",
                headers=admin_hdrs,
                body={
                    'regime': 'Autorisé sous conditions',
                    'zone_ids': [11],
                    'article': 'Art. 4 bis',
                    'verbatim': 'Le feu et le bivouac sont autorisés sous conditions.',
                    'portees': [
                        {'type_portee': 'Thème', 'code_portee': 'Feu', 'connecteur': None},
                        {'type_portee': 'Activité', 'code_portee': 'L.1.11.4', 'connecteur': 'ET'},
                    ],
                    'attributs': [
                        {'attribut': 'Cadre', 'code': 'ATCAD.1', 'valeur': 'Professionnel', 'type': 'transversal', 'connecteur': None},
                        {'attribut': 'Cadre', 'code': 'ATCAD.3', 'valeur': 'Encadré par un professionnel', 'type': 'transversal', 'connecteur': 'OU'},
                    ],
                },
            )
            self.assertEqual(code, 200)
            self.assertEqual(updated['type_portee'], 'Thème')
            self.assertEqual(updated['code_portee'], 'Feu')
            self.assertEqual(
                updated['portees'],
                [
                    {'type_portee': 'Thème', 'code_portee': 'Feu', 'connecteur': None},
                    {'type_portee': 'Activité', 'code_portee': 'L.1.11.4', 'connecteur': 'ET'},
                ],
            )
            self.assertEqual(
                [(a['code'], a['connecteur']) for a in updated['attributs']],
                [('ATCAD.1', None), ('ATCAD.3', 'OU')],
            )

            # 3. Réplication multi-parents (2 parents -> 2 exceptions portant chacune les multi-portées ET/OU)
            code, parent2_res = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'type_portee': 'Thème',
                    'code_portee': 'Navigation motorisée',
                    'regime': 'Interdit strict',
                    'verbatim': 'La navigation motorisée est interdite.',
                },
            )
            self.assertEqual(code, 201)
            parent_ids = [disp['id_disposition'], parent2_res['created'][0]['id_disposition']]
            code, res_exc = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Autorisé sous conditions',
                    'verbatim': 'Sauf pour les activités encadrées sans déchets.',
                    'parent_ids': parent_ids,
                    'portees': [
                        {'type_portee': 'Activité', 'code_portee': 'L.1.1', 'connecteur': None},
                        {'type_portee': 'Thème', 'code_portee': 'Pollution / déchets', 'connecteur': 'ET'},
                    ],
                    'attributs': [
                        {'attribut': 'Chien', 'code': 'ATCHIEN.1', 'valeur': 'Avec laisse', 'type': 'transversal'},
                        {'attribut': 'Cadre', 'code': 'ATCAD.2', 'valeur': 'Autonome', 'type': 'transversal', 'connecteur': 'OU'},
                    ],
                },
            )
            self.assertEqual(code, 201)
            self.assertEqual(res_exc['count'], 2)
            self.assertEqual(
                [d['id_disposition_parente'] for d in res_exc['created']],
                parent_ids,
            )
            for exc in res_exc['created']:
                self.assertEqual(
                    exc['portees'],
                    [
                        {'type_portee': 'Activité', 'code_portee': 'L.1.1', 'connecteur': None},
                        {'type_portee': 'Thème', 'code_portee': 'Pollution / déchets', 'connecteur': 'ET'},
                    ],
                )
                self.assertEqual(
                    [(a['code'], a['connecteur']) for a in exc['attributs']],
                    [('ATCHIEN.1', None), ('ATCAD.2', 'OU')],
                )
            self.assertTrue(res_exc['created'][0]['id_groupe_exception'])
            self.assertEqual(
                res_exc['created'][0]['id_groupe_exception'],
                res_exc['created'][1]['id_groupe_exception'],
            )

            # 3b. Exceptions multi-parents avec portées spécifiques par parent (per_parent_portees)
            # Parent 1 (disp) : Feu ET L.1.11.4 -> on ne cible que L.1.11.4 + ATFIN.1
            # Parent 2 (parent2) : Navigation motorisée -> reprise intégrale + ATFIN.1
            p1_id, p2_id = parent_ids[0], parent_ids[1]
            code, res_targeted = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Autorisé conformément au droit commun',
                    'article': 'Article 18',
                    'verbatim': 'Dérogation pour missions scientifiques.',
                    'parent_ids': [p1_id, p2_id],
                    'portees': [],
                    'per_parent_portees': {
                        str(p1_id): [
                            {'type_portee': 'Activité', 'code_portee': 'L.1.11.4', 'connecteur': None},
                            {'type_portee': 'Qualificatif', 'code_portee': 'ATCHIEN.1', 'connecteur': 'ET'},
                        ],
                        str(p2_id): [
                            {'type_portee': 'Thème', 'code_portee': 'Navigation motorisée', 'connecteur': None},
                            {'type_portee': 'Qualificatif', 'code_portee': 'ATCHIEN.1', 'connecteur': 'ET'},
                        ],
                    },
                },
            )
            self.assertEqual(code, 201)
            self.assertEqual(res_targeted['count'], 2)
            exc_p1, exc_p2 = res_targeted['created']
            self.assertEqual(exc_p1['id_disposition_parente'], p1_id)
            self.assertEqual(exc_p2['id_disposition_parente'], p2_id)
            self.assertTrue(exc_p1['id_groupe_exception'])
            self.assertEqual(exc_p1['id_groupe_exception'], exc_p2['id_groupe_exception'])
            self.assertEqual(
                exc_p1['portees'],
                [
                    {'type_portee': 'Activité', 'code_portee': 'L.1.11.4', 'connecteur': None},
                    {'type_portee': 'Qualificatif', 'code_portee': 'ATCHIEN.1', 'connecteur': 'ET'},
                ],
            )
            self.assertEqual(
                exc_p2['portees'],
                [
                    {'type_portee': 'Thème', 'code_portee': 'Navigation motorisée', 'connecteur': None},
                    {'type_portee': 'Qualificatif', 'code_portee': 'ATCHIEN.1', 'connecteur': 'ET'},
                ],
            )
            self.assertEqual([a['code'] for a in exc_p1['attributs']], ['ATCHIEN.1'])
            self.assertEqual([a['code'] for a in exc_p2['attributs']], ['ATCHIEN.1'])

            # 3c. Disposition composite (Introduction d'animaux domestiques OU non domestiques) :
            # rattachement d'exceptions à l'une, à l'autre ou aux deux composantes
            code, res_comp = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Interdit strict',
                    'article': 'Article 7',
                    'verbatim': "Il est interdit d'introduire des animaux domestiques ou non domestiques.",
                    'portees': [
                        {'type_portee': 'Thème', 'code_portee': "Introduction d'animaux domestiques", 'connecteur': None},
                        {'type_portee': 'Thème', 'code_portee': "Introduction d'animaux non domestiques", 'connecteur': 'OU'},
                    ],
                },
            )
            self.assertEqual(code, 201)
            comp_id = res_comp['created'][0]['id_disposition']
            self.assertEqual(res_comp['created'][0]['portees_parentes'], [])

            # Exception rattachée uniquement à "Introduction d'animaux domestiques"
            code, res_exc_dom = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Autorisé sous conditions',
                    'article': 'Article 7',
                    'verbatim': 'Sauf pour les chiens tenus en laisse sur les sentiers balisés.',
                    'id_disposition_parente': comp_id,
                    'portees_parentes': [
                        {'type_portee': 'Thème', 'code_portee': "Introduction d'animaux domestiques"},
                    ],
                    'portees': [
                        {'type_portee': 'Activité', 'code_portee': 'L.1.1.2', 'connecteur': None},
                        {'type_portee': 'Qualificatif', 'code_portee': 'ATCHIEN.1', 'connecteur': 'ET'},
                    ],
                },
            )
            self.assertEqual(code, 201)
            exc_dom = res_exc_dom['created'][0]
            self.assertEqual(
                exc_dom['portees_parentes'],
                [{'type_portee': 'Thème', 'code_portee': "Introduction d'animaux domestiques"}],
            )

            # Exception rattachée uniquement à "Introduction d'animaux non domestiques"
            code, res_exc_non_dom = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Soumis à autorisation',
                    'article': 'Article 7',
                    'verbatim': 'Sauf opérations de réintroduction scientifique autorisées.',
                    'id_disposition_parente': comp_id,
                    'portees_parentes': [
                        {'type_portee': 'Thème', 'code_portee': "Introduction d'animaux non domestiques"},
                    ],
                    'portees': [
                        {'type_portee': 'Activité', 'code_portee': 'J.2.1.1', 'connecteur': None},
                    ],
                },
            )
            self.assertEqual(code, 201)
            exc_non_dom = res_exc_non_dom['created'][0]
            self.assertEqual(
                exc_non_dom['portees_parentes'],
                [{'type_portee': 'Thème', 'code_portee': "Introduction d'animaux non domestiques"}],
            )

            # Mise à jour de l'exception pour la rattacher aux deux composantes de la disposition composite
            code, updated_exc_both = self._req(
                'PUT',
                f"/api/dispositions/{exc_non_dom['id_disposition']}",
                headers=admin_hdrs,
                body={
                    'regime': 'Soumis à autorisation',
                    'article': 'Article 7',
                    'verbatim': 'Sauf interventions de secours et soins aux animaux.',
                    'id_disposition_parente': comp_id,
                    'portees_parentes': [
                        {'type_portee': 'Thème', 'code_portee': "Introduction d'animaux domestiques"},
                        {'type_portee': 'Thème', 'code_portee': "Introduction d'animaux non domestiques"},
                    ],
                    'portees': [
                        {'type_portee': 'Activité', 'code_portee': 'M.1.1', 'connecteur': None},
                    ],
                },
            )
            self.assertEqual(code, 200)
            self.assertEqual(
                updated_exc_both['portees_parentes'],
                [
                    {'type_portee': 'Thème', 'code_portee': "Introduction d'animaux domestiques"},
                    {'type_portee': 'Thème', 'code_portee': "Introduction d'animaux non domestiques"},
                ],
            )

            # Validation d'un type_portee invalide dans portees_parentes -> 400
            code, err_bad_pp = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Autorisé sous conditions',
                    'verbatim': 'Exception invalide.',
                    'id_disposition_parente': comp_id,
                    'portees_parentes': [{'type_portee': 'Inconnu', 'code_portee': 'X'}],
                    'portees': [{'type_portee': 'Activité', 'code_portee': 'L.1.1.2'}],
                },
            )
            self.assertEqual(code, 400)

            # 4. Validation : verbatim manquant/vide, portees vide, type_portee inconnu, ou connecteur invalide -> 400
            code, err_no_verbatim = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Interdit strict',
                    'portees': [{'type_portee': 'Activité', 'code_portee': 'A.1'}],
                },
            )
            self.assertEqual(code, 400)
            self.assertIn('verbatim', err_no_verbatim['detail'].lower())

            code, err_blank_verbatim = self._req(
                'PUT',
                f"/api/dispositions/{disp['id_disposition']}",
                headers=admin_hdrs,
                body={
                    'regime': 'Interdit strict',
                    'verbatim': '   ',
                    'portees': [{'type_portee': 'Activité', 'code_portee': 'A.1'}],
                },
            )
            self.assertEqual(code, 400)
            self.assertIn('verbatim', err_blank_verbatim['detail'].lower())

            code, err_empty = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={'id_texte': 1, 'regime': 'Interdit strict', 'verbatim': 'Test', 'portees': []},
            )
            self.assertEqual(code, 400)
            self.assertIn('qualificatif', err_empty['detail'].lower())

            # 4b. Disposition sans portée mais avec au moins un attribut -> 201
            code, res_attr_only = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Réglementé',
                    'verbatim': 'Les chiens doivent être tenus en laisse.',
                    'type_portee': '',
                    'code_portee': '',
                    'portees': [],
                    'attributs': [
                        {'attribut': 'Chien', 'code': 'ATCHIEN.1', 'valeur': 'Tenu en laisse', 'type': 'transversal'},
                    ],
                },
            )
            self.assertEqual(code, 201)
            attr_disp = res_attr_only['created'][0]
            self.assertEqual(attr_disp['type_portee'], '')
            self.assertEqual(attr_disp['code_portee'], '')
            self.assertEqual(attr_disp['portees'], [])
            self.assertEqual(len(attr_disp['attributs']), 1)
            self.assertEqual(attr_disp['attributs'][0]['code'], 'ATCHIEN.1')

            # Mise à jour vers portée vide + attributs vides -> 400
            code, _ = self._req(
                'PUT',
                f"/api/dispositions/{attr_disp['id_disposition']}",
                headers=admin_hdrs,
                body={
                    'regime': 'Réglementé',
                    'verbatim': 'Les chiens doivent être tenus en laisse.',
                    'portees': [],
                    'attributs': [],
                },
            )
            self.assertEqual(code, 400)

            # Mise à jour sans portée avec un autre attribut -> 200
            code, updated_attr_only = self._req(
                'PUT',
                f"/api/dispositions/{attr_disp['id_disposition']}",
                headers=admin_hdrs,
                body={
                    'regime': 'Réglementé',
                    'verbatim': 'Dispositif réservé au cadre professionnel.',
                    'portees': [],
                    'attributs': [
                        {'attribut': 'Cadre', 'code': 'ATCAD.1', 'valeur': 'Professionnel', 'type': 'transversal'},
                    ],
                },
            )
            self.assertEqual(code, 200)
            self.assertEqual(updated_attr_only['type_portee'], '')
            self.assertEqual(updated_attr_only['portees'], [])
            self.assertEqual(updated_attr_only['attributs'][0]['code'], 'ATCAD.1')

            code, _ = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Interdit strict',
                    'verbatim': 'Test',
                    'portees': [{'type_portee': 'Inconnu', 'code_portee': 'X'}],
                },
            )
            self.assertEqual(code, 400)

            code, _ = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Interdit strict',
                    'verbatim': 'Test',
                    'portees': [
                        {'type_portee': 'Activité', 'code_portee': 'A.1'},
                        {'type_portee': 'Activité', 'code_portee': 'A.2', 'connecteur': 'XOR'},
                    ],
                },
            )
            self.assertEqual(code, 400)

            code, _ = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Interdit strict',
                    'verbatim': 'Test',
                    'portees': [{'type_portee': 'Activité', 'code_portee': 'A.1'}],
                    'attributs': [
                        {'attribut': 'Feu', 'code': 'ATFEU.1', 'valeur': 'Avec'},
                        {'attribut': 'Cadre', 'code': 'ATCAD.1', 'valeur': 'Professionnel', 'connecteur': 'NI'},
                    ],
                },
            )
            self.assertEqual(code, 400)

            # 5. Suppression de « Texte général » (rejeté -> 400) et support Qualificatif seul + format historique Activité multi-codes
            code, err_texte = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'type_portee': 'Texte',
                    'code_portee': '',
                    'codes_portee': [''],
                    'regime': 'Réglementé',
                    'verbatim': 'Disposition générale réglementée.',
                },
            )
            self.assertEqual(code, 400)
            self.assertIn('invalide', err_texte['detail'].lower())

            code, res_qualif = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Réglementé',
                    'verbatim': 'Chiens tenus en laisse ou absents uniquement.',
                    'portees': [
                        {'type_portee': 'Qualificatif', 'code_portee': 'ATCHIEN.1', 'connecteur': None},
                        {'type_portee': 'Qualificatif', 'code_portee': 'ATCHIEN.3', 'connecteur': 'OU'},
                    ],
                },
            )
            self.assertEqual(code, 201)
            self.assertEqual(res_qualif['count'], 1)
            q_disp = res_qualif['created'][0]
            self.assertEqual(q_disp['type_portee'], 'Qualificatif')
            self.assertEqual(q_disp['code_portee'], 'ATCHIEN.1')
            self.assertEqual(
                q_disp['portees'],
                [
                    {'type_portee': 'Qualificatif', 'code_portee': 'ATCHIEN.1', 'connecteur': None},
                    {'type_portee': 'Qualificatif', 'code_portee': 'ATCHIEN.3', 'connecteur': 'OU'},
                ],
            )
            self.assertEqual(
                [(a['code'], a['attribut'], a['connecteur']) for a in q_disp['attributs']],
                [('ATCHIEN.1', 'Animaux — Chien', None), ('ATCHIEN.3', 'Animaux — Chien', 'OU')],
            )

            code, res_legacy = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'type_portee': 'Activité',
                    'code_portee': 'A.1',
                    'codes_portee': ['A.1', 'A.2'],
                    'regime': 'Interdit strict',
                    'verbatim': 'Les activités A.1 et A.2 sont interdites.',
                },
            )
            self.assertEqual(code, 201)
            self.assertEqual(res_legacy['count'], 1)
            self.assertEqual(
                res_legacy['created'][0]['portees'],
                [
                    {'type_portee': 'Activité', 'code_portee': 'A.1', 'connecteur': None},
                    {'type_portee': 'Activité', 'code_portee': 'A.2', 'connecteur': 'OU'},
                ],
            )

    def test_zone_scoped_exports_all_formats(self) -> None:
        admin_hdrs = {
            'X-Cicada-User-Id': '1',
            'X-Cicada-User-Name': 'Super Admin',
            'X-Cicada-Role-Level': 'super_admin',
        }
        viewer_hdrs = {
            'X-Cicada-User-Id': '42',
            'X-Cicada-User-Name': 'Lecteur Simple',
            'X-Cicada-Role-Level': 'utilisateur',
        }
        with (
            patch.object(settings, 'CICADA_CORE_API_URL', ''),
            patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)),
        ):
            code, z1 = self._req(
                'POST',
                '/api/zones',
                headers=admin_hdrs,
                body={
                    'nom_zone': 'Zone Cœur Nord',
                    'description': 'Secteur protégé nord',
                    'geom': json.dumps({
                        'type': 'Polygon',
                        'coordinates': [[[4.5, 43.5], [4.6, 43.5], [4.6, 43.6], [4.5, 43.6], [4.5, 43.5]]],
                    }),
                    'texte_ids': [1],
                },
            )
            self.assertEqual(code, 201)
            z1_id = int(z1['id_zone'])

            code, z2 = self._req(
                'POST',
                '/api/zones',
                headers=admin_hdrs,
                body={
                    'nom_zone': 'Zone Tampon Sud',
                    'description': 'Secteur périphérique sud',
                    'geom': json.dumps({
                        'type': 'Point',
                        'coordinates': [4.55, 43.45],
                    }),
                    'texte_ids': [1],
                },
            )
            self.assertEqual(code, 201)
            z2_id = int(z2['id_zone'])

            code, _ = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'portees': [
                        {'type_portee': 'Activité', 'code_portee': 'A.1', 'connecteur': None},
                        {'type_portee': 'Thème', 'code_portee': 'Feu', 'connecteur': 'ET'},
                    ],
                    'attributs': [
                        {'attribut': 'Milieu', 'code': 'ATMIL.2', 'valeur': 'Aquatique', 'type': 'transversal', 'connecteur': None},
                        {'attribut': 'Milieu', 'code': 'ATMIL.3', 'valeur': 'Marin', 'type': 'transversal', 'connecteur': 'OU'},
                        {'attribut': 'Mode', 'code': 'ATMOD.1', 'valeur': 'Motorisé', 'type': 'transversal', 'connecteur': 'ET'},
                    ],
                    'regime': 'Interdit strict',
                    'article': 'Art. 4',
                    'verbatim': 'Interdiction stricte en cœur nord',
                    'zone_ids': [z1_id],
                },
            )
            self.assertEqual(code, 201)

            def _raw_get(path: str) -> tuple[int, str, str, bytes]:
                conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
                conn.request('GET', path, headers=viewer_hdrs)
                resp = conn.getresponse()
                body = resp.read()
                ctype = resp.getheader('Content-Type') or ''
                cdisp = resp.getheader('Content-Disposition') or ''
                conn.close()
                return resp.status, ctype, cdisp, body

            # 1. GeoJSON filtré sur z1
            status, _, cdisp, raw = _raw_get(f'/api/export/geojson?id_texte=1&id_zone={z1_id}')
            self.assertEqual(status, 200)
            self.assertIn(f'zones_reglementaires_texte_1_zone_{z1_id}.geojson', cdisp)
            fc = json.loads(raw.decode('utf-8'))
            self.assertEqual([f['id'] for f in fc['features']], [z1_id])
            self.assertEqual(fc['features'][0]['properties']['nb_dispositions'], 1)

            # 2. KML filtré sur z1 et sur tout le texte
            status, ctype, cdisp, raw = _raw_get(f'/api/export/kml?id_texte=1&id_zone={z1_id}')
            self.assertEqual(status, 200)
            self.assertIn('application/vnd.google-earth.kml+xml', ctype)
            self.assertIn(f'zones_reglementaires_texte_1_zone_{z1_id}.kml', cdisp)
            kml_txt = raw.decode('utf-8')
            self.assertIn('Zone Cœur Nord', kml_txt)
            self.assertNotIn('Zone Tampon Sud', kml_txt)
            self.assertIn('<Polygon>', kml_txt)

            status, _, _, raw_all_kml = _raw_get('/api/export/kml?id_texte=1')
            self.assertEqual(status, 200)
            all_kml_txt = raw_all_kml.decode('utf-8')
            self.assertIn('Zone Cœur Nord', all_kml_txt)
            self.assertIn('Zone Tampon Sud', all_kml_txt)

            # 3. CSV des zones filtré sur z1
            status, ctype, cdisp, raw = _raw_get(f'/api/export/zones-csv?id_texte=1&id_zone={z1_id}')
            self.assertEqual(status, 200)
            self.assertIn('text/csv', ctype)
            self.assertIn(f'zones_reglementaires_texte_1_zone_{z1_id}.csv', cdisp)
            self.assertTrue(raw.startswith(b'\xef\xbb\xbf'))
            csv_txt = raw.decode('utf-8-sig')
            self.assertIn('ID_ZONE;NOM_ZONE;DESCRIPTION;SURFACE_HA;TYPE_GEOMETRIE', csv_txt)
            self.assertIn('Zone Cœur Nord', csv_txt)
            self.assertNotIn('Zone Tampon Sud', csv_txt)

            # 4. CSV des dispositions filtré sur z2 (aucune disposition) vs z1 (1 disposition avec connecteurs ET/OU)
            status, _, _, raw_z1_csv = _raw_get(f'/api/export/csv?id_texte=1&id_zone={z1_id}')
            self.assertEqual(status, 200)
            z1_csv_txt = raw_z1_csv.decode('utf-8-sig')
            self.assertIn('Interdiction stricte en cœur nord', z1_csv_txt)
            self.assertIn('A.1 ET Feu', z1_csv_txt)
            self.assertIn('Milieu: Aquatique (ATMIL.2) OU Milieu: Marin (ATMIL.3) ET Mode: Motorisé (ATMOD.1)', z1_csv_txt)
            status, _, _, raw_z2_csv = _raw_get(f'/api/export/csv?id_texte=1&id_zone={z2_id}')
            self.assertEqual(status, 200)
            self.assertNotIn('Interdiction stricte en cœur nord', raw_z2_csv.decode('utf-8-sig'))

            # 5. Fiche Word (.docx) filtrée sur z1
            status, ctype, cdisp, raw = _raw_get(f'/api/export/docx?id_texte=1&id_zone={z1_id}')
            self.assertEqual(status, 200)
            self.assertIn(
                'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                ctype,
            )
            self.assertIn(f'fiche_zonage_texte_1_zone_{z1_id}.docx', cdisp)
            with zipfile.ZipFile(io.BytesIO(raw), 'r') as zf:
                names = set(zf.namelist())
                self.assertTrue(
                    {'[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/styles.xml'}.issubset(names)
                )
                doc_xml = zf.read('word/document.xml').decode('utf-8')
            self.assertIn('Zone Cœur Nord', doc_xml)
            self.assertIn('Interdiction stricte en cœur nord', doc_xml)
            self.assertIn('ET Feu', doc_xml)
            self.assertIn('Milieu : Aquatique OU Milieu : Marin ET Mode : Motorisé', doc_xml)
            self.assertNotIn('Zone Tampon Sud', doc_xml)

            # 6. JSON standard ZPF filtré sur z1
            code, exported = self._req('GET', f'/api/export/json?id_texte=1&id_zone={z1_id}', headers=viewer_hdrs)
            self.assertEqual(code, 200)
            self.assertEqual(
                set(exported['tables'].keys()),
                {'1_Texte', '2_Zone', '3_Cor_Zone_Texte', '4_Dispositions', '5_Cor_Zone_Disposition'},
            )
            self.assertEqual([z['id_zone'] for z in exported['tables']['2_Zone']], [z1_id])
            self.assertEqual(len(exported['tables']['4_Dispositions']), 1)
            self.assertEqual(len(exported['tables']['4_Dispositions'][0]['portees']), 2)
            self.assertEqual(exported['tables']['4_Dispositions'][0]['portees'][1]['connecteur'], 'ET')
            self.assertEqual(
                [a['connecteur'] for a in exported['tables']['4_Dispositions'][0]['attributs']],
                [None, 'OU', 'ET'],
            )

    def test_dispositions_portees_parentheses_validation_and_exports(self) -> None:
        admin_hdrs = {
            'X-Cicada-User-Id': '1',
            'X-Cicada-User-Name': 'Super Admin',
            'X-Cicada-Role-Level': 'super_admin',
        }
        viewer_hdrs = {
            'X-Cicada-User-Id': '42',
            'X-Cicada-User-Name': 'Lecteur Simple',
            'X-Cicada-Role-Level': 'utilisateur',
        }
        with (
            patch.object(settings, 'CICADA_CORE_API_URL', ''),
            patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)),
        ):
            code, z1 = self._req(
                'POST',
                '/api/zones',
                headers=admin_hdrs,
                body={
                    'nom_zone': 'Zone Parenthèses',
                    'description': 'Test parenthèses',
                    'geom': json.dumps({
                        'type': 'Polygon',
                        'coordinates': [[[4.5, 43.5], [4.6, 43.5], [4.6, 43.6], [4.5, 43.6], [4.5, 43.5]]],
                    }),
                    'texte_ids': [1],
                },
            )
            self.assertEqual(code, 201)
            z1_id = int(z1['id_zone'])

            # 1. Création avec parenthèses imbriquées : ((A.1 OU A.5) ET Feu) OU ATMIL.2
            code, res = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Interdit strict',
                    'zone_ids': [z1_id],
                    'article': 'Art. 9',
                    'verbatim': 'Expression parenthésée de test.',
                    'portees': [
                        {'type_portee': 'Activité', 'code_portee': 'A.1', 'connecteur': None, 'open_parens': 2},
                        {'type_portee': 'Activité', 'code_portee': 'A.5', 'connecteur': 'OU', 'close_parens': 1},
                        {'type_portee': 'Thème', 'code_portee': 'Feu', 'connecteur': 'ET', 'close_parens': 1},
                        {'type_portee': 'Qualificatif', 'code_portee': 'ATMIL.2', 'connecteur': 'OU', 'open_parens': 0, 'close_parens': 0},
                    ],
                },
            )
            self.assertEqual(code, 201)
            disp = res['created'][0]
            self.assertEqual(
                disp['portees'],
                [
                    {'type_portee': 'Activité', 'code_portee': 'A.1', 'connecteur': None, 'open_parens': 2},
                    {'type_portee': 'Activité', 'code_portee': 'A.5', 'connecteur': 'OU', 'close_parens': 1},
                    {'type_portee': 'Thème', 'code_portee': 'Feu', 'connecteur': 'ET', 'close_parens': 1},
                    {'type_portee': 'Qualificatif', 'code_portee': 'ATMIL.2', 'connecteur': 'OU'},
                ],
            )

            # 2. Réorganisation des portées, connecteurs et déplacement des parenthèses via PUT : A.5 ET (Feu OU A.1)
            code, updated = self._req(
                'PUT',
                f"/api/dispositions/{disp['id_disposition']}",
                headers=admin_hdrs,
                body={
                    'regime': 'Interdit strict',
                    'zone_ids': [z1_id],
                    'article': 'Art. 9',
                    'verbatim': 'Expression réorganisée.',
                    'portees': [
                        {'type_portee': 'Activité', 'code_portee': 'A.5', 'connecteur': None},
                        {'type_portee': 'Thème', 'code_portee': 'Feu', 'connecteur': 'ET', 'open_parens': 1},
                        {'type_portee': 'Activité', 'code_portee': 'A.1', 'connecteur': 'OU', 'close_parens': 1},
                    ],
                },
            )
            self.assertEqual(code, 200)
            self.assertEqual(updated['type_portee'], 'Activité')
            self.assertEqual(updated['code_portee'], 'A.5')
            self.assertEqual(
                updated['portees'],
                [
                    {'type_portee': 'Activité', 'code_portee': 'A.5', 'connecteur': None},
                    {'type_portee': 'Thème', 'code_portee': 'Feu', 'connecteur': 'ET', 'open_parens': 1},
                    {'type_portee': 'Activité', 'code_portee': 'A.1', 'connecteur': 'OU', 'close_parens': 1},
                ],
            )

            # 3. Exports CSV, JSON, GeoJSON et DOCX avec parenthèses
            conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
            conn.request('GET', f'/api/export/csv?id_texte=1&id_zone={z1_id}', headers=viewer_hdrs)
            resp = conn.getresponse()
            csv_txt = resp.read().decode('utf-8-sig')
            conn.close()
            self.assertEqual(resp.status, 200)
            self.assertIn('A.5 ET (Feu OU A.1)', csv_txt)

            code, geojson = self._req('GET', f'/api/export/geojson?id_texte=1&id_zone={z1_id}', headers=viewer_hdrs)
            self.assertEqual(code, 200)
            geo_disp = geojson['features'][0]['properties']['dispositions'][0]
            self.assertEqual(geo_disp['portees'][1]['open_parens'], 1)
            self.assertEqual(geo_disp['portees'][2]['close_parens'], 1)
            self.assertIn('ET (Feu OU ', geo_disp['libelle_portee'])
            self.assertTrue(geo_disp['libelle_portee'].endswith(')'))

            conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
            conn.request('GET', f'/api/export/docx?id_texte=1&id_zone={z1_id}', headers=viewer_hdrs)
            resp = conn.getresponse()
            docx_raw = resp.read()
            conn.close()
            self.assertEqual(resp.status, 200)
            with zipfile.ZipFile(io.BytesIO(docx_raw), 'r') as zf:
                doc_xml = zf.read('word/document.xml').decode('utf-8')
            self.assertIn('ET (Feu OU ', doc_xml)

            # 4. Rejets 400 : parenthèses non équilibrées ou invalides
            invalid_cases = [
                # Parenthèse ouvrante non refermée
                [
                    {'type_portee': 'Activité', 'code_portee': 'A.1', 'open_parens': 1},
                    {'type_portee': 'Activité', 'code_portee': 'A.5', 'connecteur': 'ET'},
                ],
                # Parenthèse fermante avant ouvrante
                [
                    {'type_portee': 'Activité', 'code_portee': 'A.1', 'close_parens': 1},
                    {'type_portee': 'Activité', 'code_portee': 'A.5', 'connecteur': 'ET', 'open_parens': 1},
                ],
                # Valeur négative
                [
                    {'type_portee': 'Activité', 'code_portee': 'A.1', 'open_parens': -1},
                ],
                # Valeur booléenne
                [
                    {'type_portee': 'Activité', 'code_portee': 'A.1', 'open_parens': True},
                ],
            ]
            for bad_portees in invalid_cases:
                code, err = self._req(
                    'POST',
                    '/api/dispositions',
                    headers=admin_hdrs,
                    body={
                        'id_texte': 1,
                        'regime': 'Interdit strict',
                        'verbatim': 'Test invalide',
                        'portees': bad_portees,
                    },
                )
                self.assertEqual(code, 400, f'Attendu 400 pour {bad_portees}, reçu {code}: {err}')
                self.assertIn('parenth', err['detail'].lower())

    def test_dispositions_article_and_alinea_crud_and_exports(self) -> None:
        admin_hdrs = {
            'X-Cicada-User-Id': '1',
            'X-Cicada-User-Name': 'Super Admin',
            'X-Cicada-Role-Level': 'super_admin',
        }
        viewer_hdrs = {
            'X-Cicada-User-Id': '42',
            'X-Cicada-User-Name': 'Lecteur Simple',
            'X-Cicada-Role-Level': 'utilisateur',
        }

        with (
            patch.object(settings, 'CICADA_CORE_API_URL', ''),
            patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)),
        ):
            code, z1 = self._req(
                'POST',
                '/api/zones',
                headers=admin_hdrs,
                body={
                    'nom_zone': 'Zone Articles',
                    'description': 'Test article et alinéa',
                    'geom': json.dumps({
                        'type': 'Polygon',
                        'coordinates': [[[4.5, 43.5], [4.6, 43.5], [4.6, 43.6], [4.5, 43.6], [4.5, 43.5]]],
                    }),
                    'texte_ids': [1],
                },
            )
            self.assertEqual(code, 201)
            z1_id = int(z1['id_zone'])

            # 1. Création de deux dispositions partageant le même article et alinéa, plus une troisième sur un autre article/alinéa
            code, r1 = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Interdit strict',
                    'zone_ids': [z1_id],
                    'article': 'Article 1',
                    'alinea': 'Alinéa 1',
                    'verbatim': 'Première règle de l’article 1 alinéa 1.',
                    'portees': [{'type_portee': 'Activité', 'code_portee': 'A.1'}],
                },
            )
            self.assertEqual(code, 201)
            d1 = r1['created'][0]
            self.assertEqual(d1['article'], 'Article 1')
            self.assertEqual(d1['alinea'], 'Alinéa 1')

            code, r2 = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'regime': 'Autorisé sous conditions',
                    'zone_ids': [z1_id],
                    'article': 'Article 1',
                    'alinea': 'Alinéa 1',
                    'verbatim': 'Seconde règle sur le même article et le même alinéa.',
                    'portees': [{'type_portee': 'Activité', 'code_portee': 'A.5'}],
                },
            )
            self.assertEqual(code, 201)
            d2 = r2['created'][0]
            self.assertEqual(d2['article'], 'Article 1')
            self.assertEqual(d2['alinea'], 'Alinéa 1')

            # 2. Modification vers un autre article / alinéa numérique court
            code, updated = self._req(
                'PUT',
                f"/api/dispositions/{d2['id_disposition']}",
                headers=admin_hdrs,
                body={
                    'regime': 'Autorisé sous conditions',
                    'zone_ids': [z1_id],
                    'article': '2',
                    'alinea': '2',
                    'verbatim': 'Seconde règle déplacée sur article 2 alinéa 2.',
                    'portees': [{'type_portee': 'Activité', 'code_portee': 'A.5'}],
                },
            )
            self.assertEqual(code, 200)
            self.assertEqual(updated['article'], '2')
            self.assertEqual(updated['alinea'], '2')

            # 3. Exports CSV, JSON, GeoJSON, KML et DOCX
            conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
            conn.request('GET', f'/api/export/csv?id_texte=1&id_zone={z1_id}', headers=viewer_hdrs)
            resp = conn.getresponse()
            csv_txt = resp.read().decode('utf-8-sig')
            conn.close()
            self.assertEqual(resp.status, 200)
            self.assertIn(';ARTICLE;ALINEA;', csv_txt)
            self.assertIn(';Article 1;Alinéa 1;', csv_txt)
            self.assertIn(';2;2;', csv_txt)

            code, export_json = self._req('GET', '/api/export/json?id_texte=1', headers=viewer_hdrs)
            self.assertEqual(code, 200)
            exported_disps = export_json['tables']['4_Dispositions']
            self.assertEqual(
                [(d['article'], d['alinea']) for d in exported_disps],
                [('Article 1', 'Alinéa 1'), ('2', '2')],
            )

            code, geojson = self._req('GET', f'/api/export/geojson?id_texte=1&id_zone={z1_id}', headers=viewer_hdrs)
            self.assertEqual(code, 200)
            geo_disps = geojson['features'][0]['properties']['dispositions']
            self.assertEqual(
                [(d['article'], d['alinea']) for d in geo_disps],
                [('Article 1', 'Alinéa 1'), ('2', '2')],
            )

            conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
            conn.request('GET', f'/api/export/kml?id_texte=1&id_zone={z1_id}', headers=viewer_hdrs)
            resp = conn.getresponse()
            kml_txt = resp.read().decode('utf-8')
            conn.close()
            self.assertEqual(resp.status, 200)
            self.assertIn('Article 1, Alinéa 1', kml_txt)
            self.assertIn('Article 2, Alinéa 2', kml_txt)

            conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
            conn.request('GET', f'/api/export/docx?id_texte=1&id_zone={z1_id}', headers=viewer_hdrs)
            resp = conn.getresponse()
            docx_raw = resp.read()
            conn.close()
            self.assertEqual(resp.status, 200)
            with zipfile.ZipFile(io.BytesIO(docx_raw), 'r') as zf:
                doc_xml = zf.read('word/document.xml').decode('utf-8')
            self.assertIn('Article / Alinéa', doc_xml)
            self.assertIn('Article 1', doc_xml)
            self.assertIn('Alinéa 1', doc_xml)
            self.assertIn('Article 2', doc_xml)
            self.assertIn('Alinéa 2', doc_xml)

    def test_raw_xlsx_export_and_reimport_roundtrip(self) -> None:
        from apps.zonages import xlsx_io

        state = _sample_state()
        state['texte_zones'] = {1: [], 2: []}
        admin_hdrs = {
            'X-Cicada-User-Id': '1',
            'X-Cicada-User-Name': 'Admin',
            'X-Cicada-Role-Level': 'super_admin',
        }
        viewer_hdrs = {
            'X-Cicada-User-Id': '20',
            'X-Cicada-User-Name': 'Lecteur',
            'X-Cicada-Role-Level': 'utilisateur',
        }

        def _raw_req(
            method: str,
            path: str,
            headers: dict[str, str],
            body: bytes | None = None,
        ) -> tuple[int, str, str, bytes]:
            conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
            conn.request(method, path, body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            ctype = resp.getheader('Content-Type') or ''
            cdisp = resp.getheader('Content-Disposition') or ''
            conn.close()
            return resp.status, ctype, cdisp, raw

        with (
            patch.object(settings, 'CICADA_CORE_API_URL', ''),
            patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(state)),
        ):
            # 1. Créer 2 zones + 1 règle + 1 exception sur texte 1
            poly = {
                'type': 'Polygon',
                'coordinates': [[[4.52, 43.51], [4.56, 43.51], [4.56, 43.54], [4.52, 43.51]]],
            }
            c, z1 = self._req('POST', '/api/zones', headers=admin_hdrs, body={
                'nom_zone': 'Zone Cœur',
                'description': 'Secteur protégé',
                'geom': json.dumps(poly),
                'texte_ids': [1],
            })
            self.assertEqual(c, 201)
            c, z2 = self._req('POST', '/api/zones', headers=admin_hdrs, body={
                'nom_zone': 'Zone Tampon',
                'description': 'Zone périphérique',
                'geom': '',
                'texte_ids': [1],
            })
            self.assertEqual(c, 201)

            c, d_root = self._req('POST', '/api/dispositions', headers=admin_hdrs, body={
                'id_texte': 1,
                'portees': [
                    {'type_portee': 'Activité', 'code_portee': 'L.1.11.1', 'connecteur': None},
                    {'type_portee': 'Activité', 'code_portee': 'L.1.11.2', 'connecteur': 'OU'},
                ],
                'regime': 'Interdit strict',
                'attributs': [{'attribut': 'Feu', 'code': 'ATFEU.1', 'valeur': 'Avec', 'type': 'transversal', 'connecteur': None}],
                'zone_ids': [z1['id_zone'], z2['id_zone']],
                'article': 'Art. 3',
                'alinea': 'Al. 1',
                'condition_temporelle': "Toute l'année",
                'verbatim': 'Le bivouac et le camping sont strictement interdits.',
            })
            self.assertEqual(c, 201)
            root_id = d_root['created'][0]['id_disposition']

            c, d_exc = self._req('POST', '/api/dispositions', headers=admin_hdrs, body={
                'id_texte': 1,
                'portees': [{'type_portee': 'Activité', 'code_portee': 'L.1.11.1', 'connecteur': None}],
                'regime': 'Autorisé sous conditions',
                'attributs': [{'attribut': 'Cadre', 'code': 'ATCAD.1', 'valeur': 'Professionnel', 'type': 'transversal', 'connecteur': None}],
                'zone_ids': [z1['id_zone']],
                'article': 'Art. 3',
                'alinea': 'Al. 2',
                'id_disposition_parente': root_id,
                'portees_parentes': [{'type_portee': 'Activité', 'code_portee': 'L.1.11.1'}],
                'verbatim': 'Par dérogation, le bivouac scientifique peut être autorisé.',
            })
            self.assertEqual(c, 201)

            # 2. Export données brutes Excel (.xlsx)
            status, ctype, cdisp, xlsx_raw = _raw_req('GET', '/api/export/xlsx?id_texte=1', viewer_hdrs)
            self.assertEqual(status, 200)
            self.assertIn('spreadsheetml.sheet', ctype)
            self.assertIn('zonage_texte_1_donnees_brutes.xlsx', cdisp)

            sheets = dict(xlsx_io.read_xlsx_sheets(xlsx_raw))
            self.assertEqual(
                list(sheets.keys()),
                ['Lisez-moi', 'Textes', 'Zones', 'Dispositions', 'Listes'],
            )
            self.assertEqual(len(sheets['Textes']), 2)
            self.assertEqual(len(sheets['Zones']), 3)  # header + 2 zones
            self.assertEqual(len(sheets['Dispositions']), 3)  # header + 2 disps

            # 3. Réimporter ce classeur Excel sur texte 2 SANS zones -> erreur claire (ne crée pas de zones)
            status, _, _, missing_z_raw = _raw_req(
                'POST',
                '/api/textes/2/import/validate?filename=export.xlsx&mode=create',
                {**admin_hdrs, 'Content-Type': 'application/octet-stream'},
                body=xlsx_raw,
            )
            self.assertEqual(status, 200)
            missing_report = json.loads(missing_z_raw.decode('utf-8'))
            self.assertFalse(missing_report['can_import'])
            self.assertTrue(any(i['column'] == 'zones' for i in missing_report['issues']))

            # Créer d'abord les zones (avec polygones) sur le texte 2 via l'onglet Zones géographiques
            c, z2_a = self._req('POST', '/api/zones', headers=admin_hdrs, body={
                'nom_zone': 'Zone Cœur',
                'description': 'Polygone importé dans Zones géographiques',
                'geom': json.dumps(poly),
                'texte_ids': [2],
            })
            self.assertEqual(c, 201)
            c, z2_b = self._req('POST', '/api/zones', headers=admin_hdrs, body={
                'nom_zone': 'Zone Tampon',
                'description': 'Polygone tampon',
                'geom': json.dumps(poly),
                'texte_ids': [2],
            })
            self.assertEqual(c, 201)
            zones_before = {z2_a['id_zone'], z2_b['id_zone']}

            # Réimporter le classeur Excel dans le texte 2 (les dispositions sont créées, AUCUNE zone créée)
            status, _, _, val_raw = _raw_req(
                'POST',
                '/api/textes/2/import/validate?filename=export.xlsx&mode=create',
                {**admin_hdrs, 'Content-Type': 'application/octet-stream'},
                body=xlsx_raw,
            )
            self.assertEqual(status, 200)
            report = json.loads(val_raw.decode('utf-8'))
            self.assertTrue(report['can_import'], report)
            self.assertEqual(report['detected_format'], 'xlsx')
            self.assertEqual(report['summary'], {'dispositions': 2, 'exceptions': 1})

            status, _, _, exec_raw = _raw_req(
                'POST',
                '/api/textes/2/import/execute?filename=export.xlsx&mode=create',
                {**admin_hdrs, 'Content-Type': 'application/octet-stream'},
                body=xlsx_raw,
            )
            self.assertEqual(status, 201)
            exec_res = json.loads(exec_raw.decode('utf-8'))
            self.assertEqual(exec_res['summary'], {'dispositions': 2, 'exceptions': 1})

            # Vérifier que les zones du texte 2 n'ont pas été dupliquées ni modifiées
            c, z_t2 = self._req('GET', '/api/zones?id_texte=2', headers=viewer_hdrs)
            self.assertEqual(c, 200)
            self.assertEqual({z['id_zone'] for z in z_t2['items']}, zones_before)
            c, d_t2 = self._req('GET', '/api/dispositions?id_texte=2', headers=viewer_hdrs)
            self.assertEqual(c, 200)
            self.assertEqual(len(d_t2['items']), 2)
            imported_exc = [d for d in d_t2['items'] if d['id_disposition_parente'] is not None]
            self.assertEqual(len(imported_exc), 1)
            self.assertEqual(imported_exc[0]['regime'], 'Autorisé sous conditions')
            self.assertEqual(imported_exc[0]['zone_ids'], [z2_a['id_zone']])
            self.assertEqual(
                imported_exc[0]['portees_parentes'],
                [{'type_portee': 'Activité', 'code_portee': 'L.1.11.1'}],
            )

            # 4. Mode `create` refusé sur texte 2 désormais doté de dispositions ; mode `replace` remplace
            #    uniquement les dispositions sans jamais supprimer ni recréer les zones
            status, _, _, err_raw = _raw_req(
                'POST',
                '/api/textes/2/import/validate?filename=export.xlsx&mode=create',
                {**admin_hdrs, 'Content-Type': 'application/octet-stream'},
                body=xlsx_raw,
            )
            self.assertEqual(status, 200)
            self.assertFalse(json.loads(err_raw.decode('utf-8'))['can_import'])

            status, _, _, rep_raw = _raw_req(
                'POST',
                '/api/textes/2/import/execute?filename=export.xlsx&mode=replace',
                {**admin_hdrs, 'Content-Type': 'application/octet-stream'},
                body=xlsx_raw,
            )
            self.assertEqual(status, 201)
            c, z_t2_after = self._req('GET', '/api/zones?id_texte=2', headers=viewer_hdrs)
            self.assertEqual({z['id_zone'] for z in z_t2_after['items']}, zones_before)
            c, d_t2_after = self._req('GET', '/api/dispositions?id_texte=2', headers=viewer_hdrs)
            self.assertEqual(len(d_t2_after['items']), 2)

    def test_import_xls_csv_templates_grid_and_security(self) -> None:
        import struct

        state = _sample_state()
        state['texte_zones'] = {1: [], 2: []}
        admin_hdrs = {
            'X-Cicada-User-Id': '1',
            'X-Cicada-User-Name': 'Admin',
            'X-Cicada-Role-Level': 'super_admin',
        }
        viewer_hdrs = {
            'X-Cicada-User-Id': '20',
            'X-Cicada-User-Name': 'Lecteur',
            'X-Cicada-Role-Level': 'utilisateur',
        }

        def _raw_req(
            method: str,
            path: str,
            headers: dict[str, str],
            body: bytes | None = None,
        ) -> tuple[int, str, str, bytes]:
            conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
            conn.request(method, path, body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            ctype = resp.getheader('Content-Type') or ''
            cdisp = resp.getheader('Content-Disposition') or ''
            conn.close()
            return resp.status, ctype, cdisp, raw

        def _make_minimal_biff8_xls() -> bytes:
            """Construit un véritable fichier binaire OLE2 + BIFF8 (.xls) avec 1 onglet Dispositions."""
            def _rec(rid: int, payload: bytes) -> bytes:
                return struct.pack('<HH', rid, len(payload)) + payload

            def _biff_label(r: int, c: int, txt: str) -> bytes:
                enc = txt.encode('utf-16-le')
                return _rec(0x0204, struct.pack('<HHHHB', r, c, 0, len(txt), 1) + enc)

            sheet_stream = b''.join([
                _rec(0x0809, struct.pack('<HHHHHHHH', 0x0600, 0x0010, 0, 0, 0, 0, 0, 0)),
                _biff_label(0, 0, 'Code'),
                _biff_label(0, 1, 'Type de portée'),
                _biff_label(0, 2, 'Code(s) portée'),
                _biff_label(0, 3, 'Régime'),
                _biff_label(0, 4, 'Verbatim'),
                _biff_label(1, 0, 'D1'),
                _biff_label(1, 1, 'Thème'),
                _biff_label(1, 2, 'Feu'),
                _biff_label(1, 3, 'Interdit strict'),
                _biff_label(1, 4, 'Tout feu est interdit (import BIFF8 .xls).'),
                _rec(0x000A, b''),
            ])

            bof_global = _rec(0x0809, struct.pack('<HHHHHHHH', 0x0600, 0x0005, 0, 0, 0, 0, 0, 0))
            name_bytes = 'Dispositions'.encode('latin-1')
            # Placeholder BOUNDSHEET pour calculer l'offset exact
            bs_len = 4 + 4 + 1 + 1 + 1 + 1 + len(name_bytes)
            eof_global = _rec(0x000A, b'')
            sheet_off = len(bof_global) + bs_len + len(eof_global)
            boundsheet = _rec(
                0x0085,
                struct.pack('<IBBBB', sheet_off, 0, 0, len(name_bytes), 0) + name_bytes,
            )
            wb_stream = bof_global + boundsheet + eof_global + sheet_stream
            # Compléter au-delà du mini-stream cutoff (4096 octets) pour un secteur FAT simple
            wb_padded = wb_stream.ljust(4096, b'\x00')
            wb_sectors = len(wb_padded) // 512  # 8 secteurs : 2..9

            # Secteur 0 = FAT, Secteur 1 = Directory, Secteurs 2..9 = Workbook
            fat_entries = [-1] * 128
            fat_entries[0] = -3  # FATSECT
            fat_entries[1] = -2  # ENDOFCHAIN (Directory)
            for s in range(2, 2 + wb_sectors - 1):
                fat_entries[s] = s + 1
            fat_entries[2 + wb_sectors - 1] = -2
            fat_sector = struct.pack('<128i', *fat_entries)

            def _dir_entry(name: str, obj_type: int, start_sec: int, size: int, child: int = -1) -> bytes:
                raw_name = (name + '\x00').encode('utf-16-le')
                buf = bytearray(128)
                buf[:len(raw_name)] = raw_name
                struct.pack_into('<H', buf, 64, len(raw_name))
                buf[66] = obj_type
                buf[67] = 1  # black
                struct.pack_into('<iii', buf, 68, -1, -1, child)
                struct.pack_into('<iI', buf, 116, start_sec, size)
                return bytes(buf)

            dir_sector = (
                _dir_entry('Root Entry', 5, -2, 0, child=1)
                + _dir_entry('Workbook', 2, 2, len(wb_stream))
                + b'\x00' * 256
            )

            header = bytearray(512)
            header[:8] = b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1'
            struct.pack_into('<HH', header, 24, 0x003E, 0x0003)
            struct.pack_into('<HHH', header, 28, 0xFFFE, 9, 6)
            struct.pack_into('<Ii', header, 44, 1, 1)  # 1 FAT sector, dir starts at sec 1
            struct.pack_into('<Iii', header, 56, 4096, -2, 0)
            struct.pack_into('<iI', header, 68, -2, 0)
            # DIFAT[0] = sector 0, rest = FREESECT (-1)
            struct.pack_into('<i', header, 76, 0)
            for i in range(1, 109):
                struct.pack_into('<i', header, 76 + i * 4, -1)

            return bytes(header) + fat_sector + dir_sector + wb_padded

        with (
            patch.object(settings, 'CICADA_CORE_API_URL', ''),
            patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(state)),
        ):
            # 1. Schéma, modèles (.xlsx & .csv) et exemple (uniquement dispositions, sans création de zones)
            code, schema = self._req('GET', '/api/import/schema', headers=viewer_hdrs)
            self.assertEqual(code, 200)
            self.assertEqual([s['key'] for s in schema['sheets']], ['dispositions'])

            # Créer une zone existante sur le texte 1 (avec polygone)
            c, z_existing = self._req('POST', '/api/zones', headers=admin_hdrs, body={
                'nom_zone': 'Zone de quiétude — Cœur nord',
                'description': 'Zone existante avec polygone',
                'geom': json.dumps({
                    'type': 'Polygon',
                    'coordinates': [[[4.52, 43.51], [4.56, 43.51], [4.56, 43.54], [4.52, 43.51]]],
                }),
                'texte_ids': [1],
            })
            self.assertEqual(c, 201)

            st, ct, cd, tpl_xlsx = _raw_req('GET', '/api/import/template?format=xlsx&id_texte=1', viewer_hdrs)
            self.assertEqual(st, 200)
            self.assertIn('spreadsheetml.sheet', ct)
            self.assertIn('modele_import_dispositions.xlsx', cd)
            self.assertTrue(tpl_xlsx.startswith(b'PK\x03\x04'))

            st, ct, cd, tpl_csv = _raw_req('GET', '/api/import/template?format=csv', viewer_hdrs)
            self.assertEqual(st, 200)
            self.assertIn('text/csv', ct)
            self.assertIn('(exemple) D1', tpl_csv.decode('utf-8-sig'))

            st, _, cd, ex_xlsx = _raw_req('GET', '/api/import/example', viewer_hdrs)
            self.assertEqual(st, 200)
            self.assertIn('exemple_zonages_reglementaires.xlsx', cd)

            # Un CSV contenant uniquement des zones doit être refusé (l'import ne crée pas de zones)
            zones_only_csv = 'Code;Nom de la zone;Description\nZ1;Zone sans polygone;Test\n'.encode('utf-8')
            st, _, _, z_err_raw = _raw_req(
                'POST',
                '/api/textes/1/import/validate?filename=zones.csv&mode=create',
                {**admin_hdrs, 'Content-Type': 'application/octet-stream'},
                body=zones_only_csv,
            )
            self.assertEqual(st, 400)
            self.assertIn('Zones géographiques', json.loads(z_err_raw.decode('utf-8'))['detail'])

            # 2. Import de l'exemple complet dans le texte 1 (ne crée aucune zone)
            st, _, _, ex_res = _raw_req(
                'POST',
                '/api/textes/1/import/execute?filename=exemple.xlsx&mode=create',
                {**admin_hdrs, 'Content-Type': 'application/octet-stream'},
                body=ex_xlsx,
            )
            self.assertEqual(st, 201)
            self.assertEqual(json.loads(ex_res.decode('utf-8'))['summary'], {'dispositions': 4, 'exceptions': 1})
            c, z_t1 = self._req('GET', '/api/zones?id_texte=1', headers=viewer_hdrs)
            self.assertEqual([z['id_zone'] for z in z_t1['items']], [z_existing['id_zone']])

            # 3. Import d'un CSV en mode `add` référençant la zone existante par son nom
            csv_bytes = (
                '\ufeffCode;Article;Type de portée;Code(s) portée;Régime;Zones;Verbatim\n'
                'D10;Art. 12;Activité;L.1.11.1;Interdit strict;Zone de quiétude — Cœur nord;Bivouac interdit (CSV).\n'
            ).encode('utf-8')
            st, _, _, csv_res = _raw_req(
                'POST',
                '/api/textes/1/import/execute?filename=ajout.csv&mode=add',
                {**admin_hdrs, 'Content-Type': 'application/octet-stream'},
                body=csv_bytes,
            )
            self.assertEqual(st, 201)
            csv_payload = json.loads(csv_res.decode('utf-8'))
            self.assertEqual(csv_payload['detected_format'], 'csv')
            self.assertEqual(csv_payload['summary'], {'dispositions': 1, 'exceptions': 0})

            # 4. Import d'un vrai fichier binaire BIFF8 (.xls) sur le texte 2
            xls_raw = _make_minimal_biff8_xls()
            st, _, _, xls_res = _raw_req(
                'POST',
                '/api/textes/2/import/execute?filename=regles.xls&mode=create',
                {**admin_hdrs, 'Content-Type': 'application/octet-stream'},
                body=xls_raw,
            )
            self.assertEqual(st, 201)
            xls_payload = json.loads(xls_res.decode('utf-8'))
            self.assertEqual(xls_payload['detected_format'], 'xls')
            self.assertEqual(xls_payload['summary'], {'dispositions': 1, 'exceptions': 0})

            # 5. Import d'un CSV avec erreurs -> dry-run échoue -> correction via validate-data & execute-data
            bad_csv = (
                'Code;Type de portée;Code(s) portée;Régime;Verbatim\n'
                'D20;Activité;CODE_INCONNU;RegimeBidon;\n'
            ).encode('utf-8')
            st, _, _, bad_val_raw = _raw_req(
                'POST',
                '/api/textes/2/import/validate?filename=bad.csv&mode=add',
                {**admin_hdrs, 'Content-Type': 'application/octet-stream'},
                body=bad_csv,
            )
            self.assertEqual(st, 200)
            bad_report = json.loads(bad_val_raw.decode('utf-8'))
            self.assertFalse(bad_report['can_import'])
            self.assertGreaterEqual(bad_report['n_errors'], 3)

            fixed_data = bad_report['data']
            fixed_data['dispositions'][0]['code_portee'] = 'L.1.11.1'
            fixed_data['dispositions'][0]['regime'] = 'Réglementé'
            fixed_data['dispositions'][0]['verbatim'] = 'Corrigé dans la grille interactive.'

            c, ok_val = self._req(
                'POST',
                '/api/textes/2/import/validate-data',
                headers=admin_hdrs,
                body={'data': fixed_data, 'mode': 'add'},
            )
            self.assertEqual(c, 200)
            self.assertTrue(ok_val['can_import'], ok_val)

            c, ok_exec = self._req(
                'POST',
                '/api/textes/2/import/execute-data',
                headers=admin_hdrs,
                body={'data': fixed_data, 'mode': 'add'},
            )
            self.assertEqual(c, 201)
            self.assertEqual(ok_exec['summary']['dispositions'], 1)

            # 6. Sécurité : lecteur -> 403 ; texte validé/verrouillé -> 409
            st, _, _, _ = _raw_req(
                'POST',
                '/api/textes/2/import/validate?filename=ajout.csv&mode=add',
                {**viewer_hdrs, 'Content-Type': 'application/octet-stream'},
                body=csv_bytes,
            )
            self.assertEqual(st, 403)

            c, _ = self._req('POST', '/api/textes/1/validate', headers=admin_hdrs, body={})
            self.assertEqual(c, 200)
            st, _, _, _ = _raw_req(
                'POST',
                '/api/textes/1/import/validate?filename=ajout.csv&mode=add',
                {**admin_hdrs, 'Content-Type': 'application/octet-stream'},
                body=csv_bytes,
            )
            self.assertEqual(st, 409)

    def test_previous_texte_link_and_abrogation_confirmation_workflow(self) -> None:
        og3_hdrs = {
            'X-Cicada-User-Id': '31',
            'X-Cicada-User-Name': 'Gestionnaire Camargue',
            'X-Cicada-Role-Level': 'admin_og',
            'X-Cicada-Organisme-Id': '3',
            'X-Cicada-Organisme-Name': 'SNPN',
        }
        og7_hdrs = {
            'X-Cicada-User-Id': '71',
            'X-Cicada-User-Name': 'Gestionnaire Aiguilles Rouges',
            'X-Cicada-Role-Level': 'admin_og',
            'X-Cicada-Organisme-Id': '7',
            'X-Cicada-Organisme-Name': 'ASTERS',
        }

        # Verrouille le texte #1 (validé historiquement) pour vérifier que son passage
        # au statut « Abrogé » par un texte ultérieur fonctionne tout en préservant sa validation.
        self.state['textes'][1]['date_validation'] = '2026-11-15'
        self.state['textes'][1]['validateur'] = 'Référent SNPN'

        with (
            patch.object(settings, 'CICADA_CORE_API_URL', ''),
            patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)),
        ):
            # 1. Création d'un texte rattaché à #1 avec « Le texte précédent n'est pas abrogé »
            code, created_keep = self._req(
                'POST',
                '/api/textes',
                headers=og3_hdrs,
                body={
                    'nom_reglementation': 'Arrêté complémentaire Camargue',
                    'titre_texte': 'Arrêté préfectoral modifiant ponctuellement la fréquentation',
                    'site_ids': [101],
                    'id_texte_modifie': 1,
                    'abroger_texte_precedent': False,
                },
            )
            self.assertEqual(code, 201)
            self.assertEqual(created_keep['id_texte_modifie'], 1)

            c_t1, t1_after_keep = self._req('GET', '/api/textes/1', headers=og3_hdrs)
            self.assertEqual(c_t1, 200)
            self.assertEqual(t1_after_keep['statut_texte'], 'En vigueur')
            self.assertEqual(t1_after_keep['date_validation'], '2026-11-15')

            # 2. Édition du texte rattaché avec confirmation « Le texte précédent est abrogé »
            code, updated_abrog = self._req(
                'PUT',
                f"/api/textes/{created_keep['id_texte']}",
                headers=og3_hdrs,
                body={
                    'nom_reglementation': 'Nouveau décret RNN Camargue',
                    'titre_texte': 'Décret remplaçant et abrogeant le décret antérieur',
                    'site_ids': [101],
                    'id_texte_modifie': 1,
                    'abroger_texte_precedent': True,
                },
            )
            self.assertEqual(code, 200)
            self.assertEqual(updated_abrog['id_texte_modifie'], 1)

            c_t1, t1_after_abrog = self._req('GET', '/api/textes/1', headers=og3_hdrs)
            self.assertEqual(c_t1, 200)
            self.assertEqual(t1_after_abrog['statut_texte'], 'Abrogé')
            self.assertEqual(t1_after_abrog['date_validation'], '2026-11-15')
            self.assertTrue(t1_after_abrog['is_locked'])

            # 3. Sécurité : le gestionnaire du site 101 ne peut pas abroger le texte #2 (site 202)
            code_forbidden, err_body = self._req(
                'POST',
                '/api/textes',
                headers=og3_hdrs,
                body={
                    'nom_reglementation': 'Tentative abrogation hors périmètre',
                    'titre_texte': 'Texte sur site 101 tentant abrogation sur site 202',
                    'site_ids': [101],
                    'id_texte_modifie': 2,
                    'abroger_texte_precedent': True,
                },
            )
            self.assertEqual(code_forbidden, 403)
            self.assertIn('droits de modification', err_body.get('detail', ''))
            self.assertEqual(self.state['textes'][2]['statut_texte'], 'En vigueur')

            # Mais il peut référencer #2 sans l'abroger
            code_ref_only, _ = self._req(
                'POST',
                '/api/textes',
                headers=og3_hdrs,
                body={
                    'nom_reglementation': 'Référence simple inter-sites',
                    'titre_texte': 'Texte faisant référence sans abrogation',
                    'site_ids': [101],
                    'id_texte_modifie': 2,
                    'abroger_texte_precedent': False,
                },
            )
            self.assertEqual(code_ref_only, 201)
            self.assertEqual(self.state['textes'][2]['statut_texte'], 'En vigueur')

            # 4. Création directe avec abrogation par le gestionnaire habilité sur le site 202
            code_direct, created_direct = self._req(
                'POST',
                '/api/textes',
                headers=og7_hdrs,
                body={
                    'nom_reglementation': 'Nouvel arrêté Aiguilles Rouges 2027',
                    'titre_texte': 'Arrêté préfectoral abrogeant AP-74-1',
                    'site_ids': [202],
                    'id_texte_modifie': 2,
                    'abroger_texte_precedent': True,
                },
            )
            self.assertEqual(code_direct, 201)
            self.assertEqual(created_direct['id_texte_modifie'], 2)
            self.assertEqual(self.state['textes'][2]['statut_texte'], 'Abrogé')

    def test_dispositions_search_index_inflections_synonyms_and_typos(self) -> None:
        admin_hdrs = {
            'X-Cicada-User-Id': '1',
            'X-Cicada-User-Superadmin': '1',
            'X-Cicada-User-Name': 'Super Admin',
        }
        with patch.object(db, 'get_conn', side_effect=lambda: _FakeConn(self.state)):
            # 1. Disposition avec thème "Introduction d'animaux domestiques"
            c1, res1 = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'portees': [
                        {
                            'type_portee': 'Thème',
                            'code_portee': "Introduction d'animaux domestiques",
                            'connecteur': None,
                        }
                    ],
                    'regime': 'Interdit strict',
                    'article': '4',
                    'verbatim': "L'introduction des animaux domestiques est interdite dans le cœur.",
                },
            )
            self.assertEqual(c1, 201)
            d_anim = res1['created'][0]

            # 2. Disposition avec activité ZPF A.1.3.1 et qualificatif ANI.1 (Bovin) sans texte explicite
            c2, res2 = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'portees': [
                        {'type_portee': 'Activité', 'code_portee': 'A.1.3.1', 'connecteur': None},
                        {'type_portee': 'Qualificatif', 'code_portee': 'ANI.1', 'connecteur': 'ET'},
                    ],
                    'regime': 'Soumis à autorisation',
                    'article': '5',
                    'verbatim': 'Estive soumise à convention.',
                },
            )
            self.assertEqual(c2, 201)
            d_bovin = res2['created'][0]

            # 3. Disposition sur les végétaux
            c3, res3 = self._req(
                'POST',
                '/api/dispositions',
                headers=admin_hdrs,
                body={
                    'id_texte': 1,
                    'portees': [
                        {
                            'type_portee': 'Thème',
                            'code_portee': 'Atteinte aux végétaux non cultivés',
                            'connecteur': None,
                        }
                    ],
                    'regime': 'Interdit strict',
                    'article': '6',
                    'verbatim': 'Tout prélèvement de végétaux est proscrit.',
                },
            )
            self.assertEqual(c3, 201)
            d_veg = res3['created'][0]

            # "animal" (singulier) doit trouver "animaux" (pluriel) + le qualificatif Animaux (ANI.1)
            code, res_animal = self._req('GET', '/api/dispositions?q=animal', headers=admin_hdrs)
            self.assertEqual(code, 200)
            found_ids = {item['id_disposition'] for item in res_animal['items']}
            self.assertIn(d_anim['id_disposition'], found_ids)
            self.assertIn(d_bovin['id_disposition'], found_ids)
            self.assertNotIn(d_veg['id_disposition'], found_ids)

            # Ligature œ -> "coeur" doit trouver "cœur" dans le verbatim
            code, res_coeur = self._req('GET', '/api/dispositions?q=coeur', headers=admin_hdrs)
            self.assertEqual(code, 200)
            self.assertEqual(
                [item['id_disposition'] for item in res_coeur['items']],
                [d_anim['id_disposition']],
            )

            # Synonyme métier "vache" -> qualificatif ANI.1 (Bovin)
            code, res_vache = self._req('GET', '/api/dispositions?q=vache', headers=admin_hdrs)
            self.assertEqual(code, 200)
            self.assertIn(
                d_bovin['id_disposition'],
                {item['id_disposition'] for item in res_vache['items']},
            )

            # Flexion "vegetal" (singulier sans accent) -> "végétaux"
            code, res_veg = self._req('GET', '/api/dispositions?q=vegetal', headers=admin_hdrs)
            self.assertEqual(code, 200)
            self.assertIn(
                d_veg['id_disposition'],
                {item['id_disposition'] for item in res_veg['items']},
            )

            # Faute de frappe "aminaux" -> "animaux"
            code, res_typo = self._req('GET', '/api/dispositions?q=aminaux', headers=admin_hdrs)
            self.assertEqual(code, 200)
            self.assertIn(
                d_anim['id_disposition'],
                {item['id_disposition'] for item in res_typo['items']},
            )


class SearchIndexUnitTests(unittest.TestCase):
    def test_french_stemming_inflections_and_irregular_plurals(self) -> None:
        pairs = [
            ('animal', 'animaux'),
            ('animal', 'animale'),
            ('animal', 'animales'),
            ('végétal', 'végétaux'),
            ('végétal', 'végétales'),
            ('végétal', 'végétation'),
            ('minéral', 'minéraux'),
            ('cheval', 'chevaux'),
            ('travail', 'travaux'),
            ('véhicule', 'véhicules'),
            ('embarcation', 'embarcations'),
            ('eau', 'eaux'),
            ('feu', 'feux'),
            ('bateau', 'bateaux'),
            ('oiseau', 'oiseaux'),
            ('caillou', 'cailloux'),
            ('sportif', 'sportives'),
            ('récréatif', 'récréatives'),
            ('extractif', 'extractives'),
            ('lumineux', 'lumineuse'),
            ('aérien', 'aériennes'),
            ('naturel', 'naturelles'),
            ('industriel', 'industrielles'),
            ('forestier', 'forestières'),
            ('pâturage', 'pâturer'),
            ('stationnement', 'stationner'),
            ('circulation', 'circuler'),
            ('navigation', 'naviguer'),
            ('cueillette', 'cueillir'),
            ('débroussaillage', 'débroussaillement'),
            ('randonnée', 'randonner'),
        ]
        for left, right in pairs:
            s_left = search_index.stem_french(search_index.normalize_search_text(left))
            s_right = search_index.stem_french(search_index.normalize_search_text(right))
            self.assertEqual(
                s_left,
                s_right,
                f'Racines différentes pour ({left!r} -> {s_left!r}) vs ({right!r} -> {s_right!r})',
            )

        # Pas de collision entre "animal" et "animation"
        self.assertNotEqual(
            search_index.stem_french('animal'),
            search_index.stem_french('animation'),
        )

    def test_referentiel_zpf_search_precision_and_recall(self) -> None:
        # "animal" remonte les thèmes/activités/qualificatifs sur les animaux, pas les animations scolaires
        animal_codes = set(search_index.find_matching_referentiel_codes('animal'))
        self.assertIn("Introduction d'animaux domestiques", animal_codes)
        self.assertIn("Dérangement et atteinte aux animaux d'espèces non domestiques", animal_codes)
        self.assertIn('L.1.1.2', animal_codes)
        self.assertIn('L.1.5.1', animal_codes)
        self.assertIn('ANI.1', animal_codes)
        self.assertIn('ANI.8', animal_codes)
        self.assertNotIn('K.1.1', animal_codes)

        # Synonymes métier ZPF et variantes sans trait d'union / sans espaces
        self.assertIn('ANI.7', search_index.find_matching_referentiel_codes('cheval'))
        self.assertIn('L.1.2', search_index.find_matching_referentiel_codes('cheval'))
        self.assertIn('ANI.1', search_index.find_matching_referentiel_codes('vache'))
        self.assertIn('ANI.2', search_index.find_matching_referentiel_codes('mouton'))
        self.assertIn('ANI.3', search_index.find_matching_referentiel_codes('chevre'))
        self.assertIn('ATCHIEN.4', search_index.find_matching_referentiel_codes('aveugle'))
        self.assertIn('Perturbation sonore', search_index.find_matching_referentiel_codes('bruit'))
        self.assertIn('Perturbation lumineuse', search_index.find_matching_referentiel_codes('lumiere'))
        self.assertIn(
            'Circulation de véhicule terrestre motorisé',
            search_index.find_matching_referentiel_codes('vehicules motorises'),
        )
        self.assertIn('L.1.3.6', search_index.find_matching_referentiel_codes('4x4'))
        self.assertIn('PR.3.J.2.1', search_index.find_matching_referentiel_codes('ecopaturage'))
        self.assertIn('A.3', search_index.find_matching_referentiel_codes('peche'))

        # Fautes de frappe courantes vs mots valides proches ("avion" ne doit pas matcher "aviron")
        self.assertIn('L.1.11.4', search_index.find_matching_referentiel_codes('bivouaque'))
        self.assertIn('L.1.1.1', search_index.find_matching_referentiel_codes('randonee'))
        self.assertIn('L.1.1.2', search_index.find_matching_referentiel_codes('aminaux'))
        avion_codes = set(search_index.find_matching_referentiel_codes('avion'))
        self.assertIn('H.1.5', avion_codes)
        self.assertIn('Survol moto-propulsé', avion_codes)
        self.assertNotIn('L.1.4.2', avion_codes)  # L.1.4.2 = Embarcation à rames (Aviron)

    def test_pg_tsquery_builder_is_injection_safe(self) -> None:
        expr = search_index.build_pg_tsquery_expr("d'animaux & (); -- 'véhicules' !")
        self.assertTrue(expr)
        self.assertNotIn("'", expr)
        self.assertNotIn(';', expr)
        self.assertNotIn('--', expr)
        self.assertIn('animal:*', expr)
        self.assertIn('vehicul:*', expr)


if __name__ == '__main__':
    unittest.main()
