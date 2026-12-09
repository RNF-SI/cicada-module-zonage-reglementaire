"""
Utilitaires HTTP et nettoyage des entrées utilisateur.
"""
from __future__ import annotations

import mimetypes
import re
from pathlib import Path
from typing import Any

RE_SAFE_FILENAME = re.compile(r'[^a-zA-Z0-9._-]+')

STATIC_MIME_OVERRIDES = {
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.woff2': 'font/woff2',
}


def clean_str(val: Any, max_len: int = 2000) -> str:
    return str(val or '').strip()[:max_len]


def clean_int_or_none(val: Any) -> int | None:
    if val is None or val == '':
        return None
    try:
        return int(val)
    except (ValueError, TypeError):
        return None


def parse_int_list(val: Any) -> list[int]:
    if not isinstance(val, list):
        return []
    out: list[int] = []
    for item in val:
        parsed = clean_int_or_none(item)
        if parsed is not None and parsed not in out:
            out.append(parsed)
    return out


def sanitize_filename(filename: str) -> str:
    return RE_SAFE_FILENAME.sub('_', Path(filename).name)


def guess_static_content_type(target: Path) -> str:
    suffix = target.suffix.lower()
    if suffix in STATIC_MIME_OVERRIDES:
        return STATIC_MIME_OVERRIDES[suffix]
    ctype, _ = mimetypes.guess_type(str(target))
    if not ctype:
        return 'application/octet-stream'
    if ctype.startswith('text/') or ctype in ('application/javascript', 'application/json'):
        return f'{ctype}; charset=utf-8'
    return ctype
