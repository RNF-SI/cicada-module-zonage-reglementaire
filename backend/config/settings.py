"""
Configuration centralisée du module Docker CICADA « Zonages réglementaires ».
"""
from __future__ import annotations

import os
import re
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
PROJECT_DIR = BACKEND_DIR.parent
FRONTEND_SRC_DIR = PROJECT_DIR / 'frontend' / 'src'
FRONTEND_DIST_DIR = PROJECT_DIR / 'frontend' / 'dist' / 'browser'
FRONTEND_DIR = FRONTEND_DIST_DIR if (FRONTEND_DIST_DIR / 'index.html').is_file() else FRONTEND_SRC_DIR

PORT = int(os.environ.get('PORT', '8080'))
MODULE_CODE = os.environ.get('CICADA_MODULE_CODE', 'zonages_reglementaires')
BASE_PATH = os.environ.get('CICADA_BASE_PATH', '/')
CICADA_CORE_API_URL = os.environ.get('CICADA_CORE_API_URL', '').rstrip('/')
CICADA_INTERNAL_SECRET = os.environ.get('CICADA_INTERNAL_SECRET', '').strip()

DATA_DIR = Path(os.environ.get('DATA_DIR', '/module/data'))
DOCS_DIR = DATA_DIR / 'documents'

DB_HOST = os.environ.get('MODULE_DB_HOST', 'db')
DB_PORT = os.environ.get('MODULE_DB_PORT', '5432')
DB_NAME = os.environ.get('MODULE_DB_NAME', 'cicada')
DB_USER = os.environ.get('MODULE_DB_USER', 'cicada_mod_zonages_reglementaires')
DB_PASSWORD = os.environ.get('MODULE_DB_PASSWORD', '')
DB_SCHEMA = os.environ.get('MODULE_DB_SCHEMA', 'mod_zonages_reglementaires')
DATABASE_URL = os.environ.get('DATABASE_URL', '')

RE_SCHEMA = re.compile(r'^[a-z][a-z0-9_]{1,50}$')
if not RE_SCHEMA.match(DB_SCHEMA):
    raise RuntimeError(f'Nom de schéma PostgreSQL invalide : {DB_SCHEMA}')

DEFAULT_MAX_UPLOAD_MB = 20
MAX_UPLOAD_MB_CEILING = 1024
MAX_BODY_BYTES = DEFAULT_MAX_UPLOAD_MB * 1024 * 1024
MAX_DOCUMENT_BYTES = DEFAULT_MAX_UPLOAD_MB * 1024 * 1024
