#!/usr/bin/env python3
"""
Point d'entrée CLI du module CICADA « Zonages réglementaires ».
Usage :
  python3 backend/manage.py              # initialise la BDD et lance le serveur HTTP
  python3 backend/manage.py runserver    # idem
  python3 backend/manage.py init_db      # crée les tables et insère le jeu de démo si vide
  python3 backend/manage.py reset_demo   # réinitialise le jeu de démonstration
"""
from __future__ import annotations

import sys
from http.server import ThreadingHTTPServer
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from apps.core import db  # noqa: E402
from apps.zonages import seed  # noqa: E402
from apps.zonages.views import ZonagesHandler  # noqa: E402
from config import settings  # noqa: E402


def runserver() -> None:
    try:
        settings.DOCS_DIR.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        print(f'[cicada-module] Avertissement création {settings.DOCS_DIR} : {exc}', flush=True)
    db.init_db(seed_if_empty=True, seed_fn=seed.seed_demo_data)
    print(
        f'[cicada-module] Démarrage du module {settings.MODULE_CODE} sur le port {settings.PORT} '
        f'(PostgreSQL {settings.DB_HOST}:{settings.DB_PORT}/{settings.DB_NAME}, schéma {settings.DB_SCHEMA})',
        flush=True,
    )
    server = ThreadingHTTPServer(('0.0.0.0', settings.PORT), ZonagesHandler)
    server.serve_forever()


def main(argv: list[str] | None = None) -> None:
    args = argv if argv is not None else sys.argv[1:]
    cmd = args[0] if args else 'runserver'

    if cmd == 'runserver':
        runserver()
    elif cmd == 'init_db':
        db.init_db(seed_if_empty=True, seed_fn=seed.seed_demo_data)
    elif cmd == 'reset_demo':
        seed.reset_demo_data()
    else:
        raise SystemExit(f'Commande inconnue : {cmd} (attendu : runserver, init_db, reset_demo)')


if __name__ == '__main__':
    main()
