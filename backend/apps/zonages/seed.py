"""
Jeu de démonstration (RNN de Camargue — standard ZPF) et réinitialisation.
"""
from __future__ import annotations

import json
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import psycopg

from apps.core.db import get_conn
from config import settings


def seed_demo_data(conn: psycopg.Connection) -> None:
    """Insère un jeu de démonstration fidèle aux exemples de la note standard ZPF."""
    # Cherche un vrai id_site Camargue en lecture seule si présent dans CICADA
    default_site_id = 1
    try:
        conn.execute('SAVEPOINT sp_seed_default_site')
        r = conn.execute(
            "SELECT id_site FROM referentiels.t_espace_protege "
            "WHERE active = TRUE ORDER BY (nom_site ILIKE '%camargue%') DESC, id_site ASC LIMIT 1"
        ).fetchone()
        conn.execute('RELEASE SAVEPOINT sp_seed_default_site')
        if r:
            default_site_id = r['id_site']
    except Exception:
        try:
            conn.execute('ROLLBACK TO SAVEPOINT sp_seed_default_site')
        except Exception:
            pass

    t1_id = conn.execute(
        """
        INSERT INTO t_texte (
            id_site, type_reglementation, nom_reglementation, type_texte, titre_texte,
            ref, url, document, autorite, statut_texte, permanent_temporaire,
            date_signature, date_publication, date_entree_vigueur, date_fin, periode,
            id_texte_modifie, auteur_saisie, date_validation, validateur
        ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
        RETURNING id_texte
        """,
        (
            default_site_id,
            "Création de l'aire protégée",
            'RNN de Camargue (exemple de démonstration)',
            "Décret en Conseil d'État",
            "Décret portant création de la réserve naturelle nationale de Camargue (jeu d'essai)",
            'DEVL1200001D',
            'https://www.legifrance.gouv.fr/',
            '',
            'État',
            'En vigueur',
            True,
            '2012-09-10',
            '2012-09-12',
            '2012-09-13',
            '',
            '',
            None,
            'Jeu de démonstration',
            '2026-08-01',
            'Référent RNF',
        ),
    ).fetchone()['id_texte']

    t2_id = conn.execute(
        """
        INSERT INTO t_texte (
            id_site, type_reglementation, nom_reglementation, type_texte, titre_texte,
            ref, url, document, autorite, statut_texte, permanent_temporaire,
            date_signature, date_publication, date_entree_vigueur, date_fin, periode,
            id_texte_modifie, auteur_saisie, date_validation, validateur
        ) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
        RETURNING id_texte
        """,
        (
            default_site_id,
            "Règlementation de l'accès à la nature",
            'Arrêté nidification littoral Camargue (exemple)',
            'Arrêté préfectoral',
            'Arrêté préfectoral temporaire réglementant la fréquentation du littoral en période de nidification',
            'AP-13-2026-041',
            '',
            '',
            'Préfet de département',
            'En vigueur',
            False,
            '2026-03-15',
            '2026-03-18',
            '2026-04-01',
            '2026-08-31',
            'Du 1er avril au 31 août (période de nidification des laro-limicoles)',
            t1_id,
            'Jeu de démonstration',
            '',
            '',
        ),
    ).fetchone()['id_texte']
    if default_site_id is not None:
        conn.execute(
            'INSERT INTO cor_texte_site (id_texte, id_site) VALUES (%s, %s) ON CONFLICT DO NOTHING',
            (t1_id, default_site_id),
        )
        conn.execute(
            'INSERT INTO cor_texte_site (id_texte, id_site) VALUES (%s, %s) ON CONFLICT DO NOTHING',
            (t2_id, default_site_id),
        )

    zones = [
        (
            'Zone cœur — Étang du Vaccarès',
            "Ensemble du plan d'eau du Vaccarès et de ses rives immédiates (sections cadastrales B1 à B4).",
            {
                'type': 'Polygon',
                'coordinates': [[
                    [4.525, 43.565],
                    [4.635, 43.565],
                    [4.645, 43.505],
                    [4.535, 43.500],
                    [4.525, 43.565],
                ]],
            },
        ),
        (
            'Secteur littoral — Digue à la mer et dunes',
            'Bande littorale comprise entre la digue à la mer et le trait de côte, du phare de la Gacholle à Beauduc.',
            {
                'type': 'Polygon',
                'coordinates': [[
                    [4.510, 43.475],
                    [4.660, 43.475],
                    [4.660, 43.445],
                    [4.510, 43.445],
                    [4.510, 43.475],
                ]],
            },
        ),
        (
            'Secteur périphérique — Prairies et marais nord',
            'Parcelles pastorales et roselières au nord du Vaccarès (sections A2 et A3).',
            {
                'type': 'Polygon',
                'coordinates': [[
                    [4.530, 43.600],
                    [4.620, 43.600],
                    [4.620, 43.570],
                    [4.530, 43.570],
                    [4.530, 43.600],
                ]],
            },
        ),
    ]
    z_ids = []
    for nom, desc, geom in zones:
        zid = conn.execute(
            'INSERT INTO t_zone (nom_zone, description, geom) '
            'VALUES (%s, %s, ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326)) RETURNING id_zone',
            (nom, desc, json.dumps(geom)),
        ).fetchone()['id_zone']
        z_ids.append(zid)

    for zid in z_ids:
        conn.execute('INSERT INTO cor_texte_zone (id_texte, id_zone) VALUES (%s, %s)', (t1_id, zid))
    conn.execute('INSERT INTO cor_texte_zone (id_texte, id_zone) VALUES (%s, %s)', (t2_id, z_ids[1]))

    def _add_disp(
        id_texte: int,
        type_portee: str,
        code_portee: str,
        regime: str,
        attributs: list[dict],
        cond_temp: str,
        cond_quant: str,
        cond_autre: str,
        article: str,
        verbatim: str,
        parent_id: int | None,
        zone_ids: list[int],
        alinea: str = '',
    ) -> int:
        portees_payload = [{
            'type_portee': type_portee,
            'code_portee': '' if type_portee == 'Texte' else code_portee,
            'connecteur': None,
        }]
        did = conn.execute(
            """
            INSERT INTO t_disposition (
                id_texte, type_portee, code_portee, portees, regime, attributs,
                condition_temporelle, condition_quantitative, condition_autre,
                article, alinea, verbatim, id_disposition_parente
            ) VALUES (%s,%s,%s,%s::jsonb,%s,%s::jsonb,%s,%s,%s,%s,%s,%s,%s)
            RETURNING id_disposition
            """,
            (
                id_texte, type_portee, code_portee,
                json.dumps(portees_payload, ensure_ascii=False),
                regime,
                json.dumps(attributs, ensure_ascii=False),
                cond_temp, cond_quant, cond_autre, article, alinea, verbatim, parent_id,
            ),
        ).fetchone()['id_disposition']
        for zid in zone_ids:
            conn.execute('INSERT INTO cor_disposition_zone (id_disposition, id_zone) VALUES (%s, %s)', (did, zid))
        return did

    d_anim = _add_disp(
        t1_id, 'Thème', "Introduction d'animaux domestiques", 'Interdit strict', [], '', '', '',
        'Article 7',
        "Il est interdit d'introduire des animaux domestiques dans la réserve naturelle, à l'exception des chiens guides d'aveugles et d'assistance, des chiens tenus en laisse sur les itinéraires ouverts à la circulation des personnes, et des chiens utilisés pour la conduite des troupeaux.",
        None, [z_ids[0], z_ids[1], z_ids[2]],
    )
    _add_disp(
        t1_id, 'Thème', "Introduction d'animaux domestiques", 'Autorisé conformément au droit commun',
        [{'attribut': 'Animaux — Chien', 'code': 'ATCHIEN.4', 'valeur': 'Accompagnant des personnes non voyantes', 'type': 'transversal'}],
        '', '', "Pour des chiens guides d'aveugles et d'assistance",
        'Article 7', "à l'exception des chiens guides d'aveugles et d'assistance",
        d_anim, [z_ids[0], z_ids[1], z_ids[2]],
    )
    _add_disp(
        t1_id, 'Thème', "Introduction d'animaux domestiques", 'Autorisé conformément au droit commun',
        [{'attribut': 'Animaux — Chien', 'code': 'ATCHIEN.1', 'valeur': 'Avec laisse', 'type': 'transversal'}],
        '', '', 'Sur les itinéraires ouverts à la circulation des personnes',
        'Article 7', 'des chiens tenus en laisse sur les itinéraires ouverts à la circulation des personnes',
        d_anim, [z_ids[1], z_ids[2]],
    )
    _add_disp(
        t1_id, 'Thème', "Introduction d'animaux domestiques", 'Autorisé conformément au droit commun',
        [{'attribut': 'Cadre', 'code': 'ATCAD.1', 'valeur': 'Professionnel', 'type': 'transversal'}],
        '', '', 'Pour les chiens utilisés pour la conduite des troupeaux',
        'Article 7', 'et des chiens utilisés pour la conduite des troupeaux',
        d_anim, [z_ids[2]],
    )

    d_nav_mot = _add_disp(
        t1_id, 'Thème', 'Navigation motorisée', 'Interdit strict', [], '', '', '',
        'Article 11',
        "La navigation est interdite sur l'étang du Vaccarès, sauf pour les activités de pêche au chalut, entre le 1er mai et le 30 juin.",
        None, [z_ids[0]],
    )
    d_nav_non = _add_disp(
        t1_id, 'Thème', 'Navigation non motorisée', 'Interdit strict', [], '', '', '',
        'Article 11',
        "La navigation est interdite sur l'étang du Vaccarès, sauf pour les activités de pêche au chalut, entre le 1er mai et le 30 juin.",
        None, [z_ids[0]],
    )
    for parent_nav in (d_nav_mot, d_nav_non):
        _add_disp(
            t1_id, 'Activité', 'A.3.3.6', 'Autorisé conformément au droit commun',
            [{'attribut': 'Cadre', 'code': 'ATCAD.1', 'valeur': 'Professionnel', 'type': 'transversal'}],
            'Du 1er mai au 30 juin', '', 'Uniquement pour les pêcheurs professionnels titulaires du droit',
            'Article 11', 'sauf pour les activités de pêche au chalut, entre le 1er mai et le 30 juin',
            parent_nav, [z_ids[0]],
        )

    _add_disp(
        t1_id, 'Activité', 'A.5.1', 'Interdit strict', [], '', '', '',
        'Article 14', "L'exercice de la chasse à tir est strictement interdit sur l'ensemble de la réserve.",
        None, [z_ids[0], z_ids[1], z_ids[2]],
    )
    _add_disp(
        t1_id, 'Activité', 'L.1.11.4', 'Interdit strict', [], '', '', '',
        'Article 15',
        "Le bivouac est strictement interdit en zone cœur de l'étang du Vaccarès ainsi que sur le secteur littoral.",
        None, [z_ids[0], z_ids[1]],
        alinea='Alinéa 1',
    )
    _add_disp(
        t1_id, 'Activité', 'L.1.11.4', 'Autorisé sous conditions',
        [{'attribut': 'Feu', 'code': 'ATFEU.2', 'valeur': 'Sans', 'type': 'transversal'}],
        'De 19h à 9h uniquement', '1 nuit maximum',
        'Tente légère sans feu, à plus de 500 m des berges et zones de nidification',
        'Article 15',
        "Le bivouac léger sans feu est autorisé sur le secteur périphérique nord entre 19h et 9h pour une seule nuit.",
        None, [z_ids[2]],
        alinea='Alinéa 2',
    )
    _add_disp(
        t1_id, 'Activité', 'J.3.5', 'Soumis à autorisation',
        [{'attribut': 'Cadre', 'code': 'ATCAD.1', 'valeur': 'Professionnel', 'type': 'transversal'}],
        '', '', 'Autorisation délivrée par le préfet après avis du conseil scientifique',
        'Article 18', 'Les activités scientifiques et inventaires naturalistes sont soumis à autorisation préfectorale.',
        None, [z_ids[0], z_ids[1], z_ids[2]],
    )
    _add_disp(
        t2_id, 'Thème', 'Pénétration, circulation et stationnement de personne',
        'Interdiction avec possibilité de dérogation', [], 'Du 1er avril au 31 août', '',
        'Hors sentier balisé de la digue à la mer ; dérogation possible pour suivi scientifique et surveillance',
        'Article 2',
        "Afin de préserver la quiétude des colonies nicheuses, l'accès et la circulation piétonne hors sentier balisé sont interdits sur les cordons dunaires du 1er avril au 31 août.",
        None, [z_ids[1]],
    )


def reset_demo_data() -> None:
    schema = settings.DB_SCHEMA
    with get_conn() as conn:
        conn.execute(
            f'TRUNCATE "{schema}".cor_disposition_zone, "{schema}".t_disposition, '
            f'"{schema}".cor_texte_zone, "{schema}".cor_texte_site, "{schema}".t_zone, "{schema}".t_texte '
            'RESTART IDENTITY CASCADE'
        )
        seed_demo_data(conn)
