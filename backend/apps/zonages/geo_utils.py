"""
Validation géographique WGS84 (EPSG:4326) pour les zones réglementaires.
Miroir de `backend/apps/users/geo_utils.py` dans le noyau CICADA.
"""
from __future__ import annotations

import json
from typing import Any

SUPPORTED_GEOMETRY_TYPES = (
    'Point',
    'LineString',
    'Polygon',
    'MultiPoint',
    'MultiLineString',
    'MultiPolygon',
)


def validate_wgs84_geojson(raw: Any) -> str | None:
    """Valide une géométrie GeoJSON en EPSG:4326 (lon [-180,180], lat [-90,90])."""
    if raw is None or raw == '':
        return None
    obj = json.loads(raw) if isinstance(raw, str) else raw
    if not isinstance(obj, dict):
        raise ValueError('La géométrie doit être un objet GeoJSON valide.')

    if obj.get('type') == 'Feature' and isinstance(obj.get('geometry'), dict):
        obj = obj['geometry']
    elif obj.get('type') == 'FeatureCollection':
        features = obj.get('features') or []
        if not features or not isinstance(features[0], dict) or not features[0].get('geometry'):
            raise ValueError('FeatureCollection GeoJSON vide ou sans géométrie.')
        obj = features[0]['geometry']

    gtype = obj.get('type')
    if gtype not in SUPPORTED_GEOMETRY_TYPES:
        raise ValueError(f'Type de géométrie GeoJSON non supporté : {gtype}')

    def _check_coords(coords: Any) -> None:
        if not isinstance(coords, list) or not coords:
            raise ValueError('Coordonnées GeoJSON invalides.')
        if isinstance(coords[0], (int, float)):
            if len(coords) < 2:
                raise ValueError('Un point GeoJSON doit contenir [longitude, latitude].')
            lon, lat = float(coords[0]), float(coords[1])
            if not (-180.0 <= lon <= 180.0 and -90.0 <= lat <= 90.0):
                raise ValueError('Coordonnées hors WGS84 (EPSG:4326) : longitude ±180°, latitude ±90°.')
        else:
            for item in coords:
                _check_coords(item)

    _check_coords(obj.get('coordinates'))
    return json.dumps({'type': gtype, 'coordinates': obj['coordinates']}, ensure_ascii=False)
