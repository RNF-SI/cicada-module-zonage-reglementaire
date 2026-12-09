"""
Client du pont HTTP interne lecture seule vers le noyau CICADA (`/api/modules/bridge/`).
"""
from __future__ import annotations

import json
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import Request as UrlRequest, urlopen

from config import settings


def fetch_cicada_bridge(token: str, resource: str, query_string: str = '') -> dict[str, Any]:
    """Lit une ressource du noyau CICADA en lecture seule via le jeton signé éphémère."""
    clean_token = (token or '').strip()
    if not settings.CICADA_CORE_API_URL or not clean_token:
        return {
            'available': False,
            'read_only': True,
            'items': [],
            'detail': 'Pont lecture seule CICADA non actif.',
        }

    url = f'{settings.CICADA_CORE_API_URL}/{resource}/'
    if query_string:
        url = f'{url}?{query_string}'

    req = UrlRequest(
        url,
        headers={'Accept': 'application/json', 'X-Cicada-Bridge-Token': clean_token},
        method='GET',
    )
    try:
        with urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode('utf-8'))
        return {
            'available': True,
            'read_only': True,
            'items': data.get('items', []),
            'count': data.get('count', len(data.get('items', []))),
            'raw': data,
        }
    except HTTPError as exc:
        return {'available': False, 'read_only': True, 'items': [], 'detail': f'HTTP {exc.code}'}
    except (URLError, OSError, ValueError) as exc:
        return {'available': False, 'read_only': True, 'items': [], 'detail': str(exc)}
