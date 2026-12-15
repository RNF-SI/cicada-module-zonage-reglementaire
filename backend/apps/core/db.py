"""
Connexion PostgreSQL / PostGIS et initialisation du schéma dédié du module.

Stocke les 5 tables du Modèle Conceptuel de Données (MCD) dans le schéma dédié
provisionné par CICADA (`mod_zonages_reglementaires`) avec un rôle PostgreSQL
cloisonné (`cicada_mod_zonages_reglementaires`) :
- Lecture + écriture complètes dans `mod_zonages_reglementaires` (dont géométries
  PostGIS `geometry(Geometry, 4326)` avec index GIST et calcul de surface en ha).
- Lecture seule stricte (`SELECT`) sur les schémas de référence CICADA.
- Écriture impossible sur le noyau CICADA (garantie native PostgreSQL).
"""
from __future__ import annotations

import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, Iterator

if TYPE_CHECKING:
    import psycopg

from config import settings

SCHEMA_SQL_PATH = Path(__file__).resolve().parent / 'sql' / 'schema.sql'


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def iso_dt(val: Any) -> str:
    if isinstance(val, datetime):
        return val.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    return str(val or '')


def build_schema_ddl(schema_name: str | None = None) -> str:
    schema = schema_name or settings.DB_SCHEMA
    if not settings.RE_SCHEMA.match(schema):
        raise RuntimeError(f'Nom de schéma PostgreSQL invalide : {schema}')
    return SCHEMA_SQL_PATH.read_text(encoding='utf-8').replace('{{SCHEMA}}', schema)


def _dsn() -> str:
    if settings.DATABASE_URL:
        return settings.DATABASE_URL
    return (
        f'postgresql://{settings.DB_USER}:{settings.DB_PASSWORD}'
        f'@{settings.DB_HOST}:{settings.DB_PORT}/{settings.DB_NAME}'
    )


@contextmanager
def get_conn() -> Iterator[psycopg.Connection]:
    import psycopg
    from psycopg.rows import dict_row

    conn = psycopg.connect(
        _dsn(),
        row_factory=dict_row,
        options=f'-c search_path={settings.DB_SCHEMA},public',
    )
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db(
    seed_if_empty: bool = True,
    seed_fn: Callable[[psycopg.Connection], None] | None = None,
) -> None:
    ddl = build_schema_ddl()
    last_err: Exception | None = None
    for attempt in range(1, 16):
        try:
            with get_conn() as conn:
                conn.execute(ddl)
                if seed_if_empty and seed_fn is not None:
                    row = conn.execute('SELECT COUNT(*) AS n FROM t_texte').fetchone()
                    if row and row['n'] == 0:
                        seed_fn(conn)
            return
        except Exception as exc:
            last_err = exc
            print(f'[db] Attente PostgreSQL ({attempt}/15) : {exc}', flush=True)
            time.sleep(1)
    raise RuntimeError(f'Connexion PostgreSQL impossible : {last_err}')


def get_db_status(conn: psycopg.Connection) -> dict[str, Any]:
    info = conn.execute(
        'SELECT current_database() AS db, current_user AS role, current_schema() AS schema, '
        'PostGIS_Version() AS postgis'
    ).fetchone()
    nb_cicada_sites = None
    try:
        conn.execute('SAVEPOINT sp_db_status_sites')
        r = conn.execute(
            'SELECT COUNT(*) AS n FROM referentiels.t_espace_protege WHERE active = TRUE'
        ).fetchone()
        conn.execute('RELEASE SAVEPOINT sp_db_status_sites')
        nb_cicada_sites = r['n'] if r else 0
    except Exception:
        try:
            conn.execute('ROLLBACK TO SAVEPOINT sp_db_status_sites')
        except Exception:
            pass
    return {
        'engine': 'PostgreSQL / PostGIS',
        'database': info['db'],
        'role': info['role'],
        'schema': info['schema'],
        'postgis': info['postgis'],
        'cicada_sites_sql_ro': nb_cicada_sites,
    }
