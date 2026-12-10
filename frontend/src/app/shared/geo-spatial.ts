import type { GeoJSONGeometry } from '../core/models/zonages.models';

type Position = [number, number];
type Ring = Position[];
type PolygonCoords = Ring[];
type BBox = [number, number, number, number];

const EPS = 1e-10;

export function isPolygonalGeometry(geom: GeoJSONGeometry | null | undefined): boolean {
  return Boolean(geom && (geom.type === 'Polygon' || geom.type === 'MultiPolygon'));
}

interface ExtractedPrimitives {
  points: Position[];
  lines: Position[][];
  polygons: PolygonCoords[];
  bbox: BBox | null;
}

function extendBBox(bbox: BBox | null, x: number, y: number): BBox {
  if (!bbox) return [x, y, x, y];
  if (x < bbox[0]) bbox[0] = x;
  if (y < bbox[1]) bbox[1] = y;
  if (x > bbox[2]) bbox[2] = x;
  if (y > bbox[3]) bbox[3] = y;
  return bbox;
}

function bboxesOverlap(a: BBox, b: BBox): boolean {
  return !(a[2] < b[0] - EPS || b[2] < a[0] - EPS || a[3] < b[1] - EPS || b[3] < a[1] - EPS);
}

function toPos(raw: unknown): Position | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const x = Number(raw[0]);
  const y = Number(raw[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return [x, y];
}

function extractRing(raw: unknown, out: ExtractedPrimitives): Ring {
  const ring: Ring = [];
  if (!Array.isArray(raw)) return ring;
  for (const item of raw) {
    const p = toPos(item);
    if (p) {
      ring.push(p);
      out.bbox = extendBBox(out.bbox, p[0], p[1]);
    }
  }
  return ring;
}

function extractPrimitives(geom: GeoJSONGeometry | null | undefined, out?: ExtractedPrimitives): ExtractedPrimitives {
  const acc: ExtractedPrimitives = out ?? { points: [], lines: [], polygons: [], bbox: null };
  if (!geom) return acc;

  switch (geom.type) {
    case 'Point': {
      const p = toPos(geom.coordinates);
      if (p) {
        acc.points.push(p);
        acc.bbox = extendBBox(acc.bbox, p[0], p[1]);
      }
      break;
    }
    case 'MultiPoint': {
      if (Array.isArray(geom.coordinates)) {
        for (const item of geom.coordinates) {
          const p = toPos(item);
          if (p) {
            acc.points.push(p);
            acc.bbox = extendBBox(acc.bbox, p[0], p[1]);
          }
        }
      }
      break;
    }
    case 'LineString': {
      const line = extractRing(geom.coordinates, acc);
      if (line.length >= 2) acc.lines.push(line);
      break;
    }
    case 'MultiLineString': {
      if (Array.isArray(geom.coordinates)) {
        for (const rawLine of geom.coordinates) {
          const line = extractRing(rawLine, acc);
          if (line.length >= 2) acc.lines.push(line);
        }
      }
      break;
    }
    case 'Polygon': {
      if (Array.isArray(geom.coordinates)) {
        const rings: PolygonCoords = [];
        for (const rawRing of geom.coordinates) {
          const ring = extractRing(rawRing, acc);
          if (ring.length >= 3) rings.push(ring);
        }
        if (rings.length > 0) acc.polygons.push(rings);
      }
      break;
    }
    case 'MultiPolygon': {
      if (Array.isArray(geom.coordinates)) {
        for (const rawPoly of geom.coordinates) {
          if (!Array.isArray(rawPoly)) continue;
          const rings: PolygonCoords = [];
          for (const rawRing of rawPoly) {
            const ring = extractRing(rawRing, acc);
            if (ring.length >= 3) rings.push(ring);
          }
          if (rings.length > 0) acc.polygons.push(rings);
        }
      }
      break;
    }
    case 'GeometryCollection': {
      if (Array.isArray(geom.geometries)) {
        for (const child of geom.geometries) {
          extractPrimitives(child, acc);
        }
      }
      break;
    }
  }
  return acc;
}

function pointOnSegment(p: Position, a: Position, b: Position): boolean {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= EPS * EPS) {
    return (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2 <= EPS * EPS;
  }
  const cross = (p[1] - a[1]) * dx - (p[0] - a[0]) * dy;
  if (Math.abs(cross) > EPS * Math.sqrt(lenSq)) return false;
  const dot = (p[0] - a[0]) * dx + (p[1] - a[1]) * dy;
  if (dot < -EPS) return false;
  return dot <= lenSq + EPS;
}

function pointInRing(pt: Position, ring: Ring, includeBoundary: boolean): boolean {
  const x = pt[0];
  const y = pt[1];
  let inside = false;
  const n = ring.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if (pointOnSegment(pt, a, b)) {
      return includeBoundary;
    }
    const intersects = (a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0];
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInPolygon(pt: Position, poly: PolygonCoords, includeBoundary: boolean): boolean {
  if (!poly.length) return false;
  if (!pointInRing(pt, poly[0], includeBoundary)) return false;
  for (let h = 1; h < poly.length; h++) {
    // Strictly inside a hole means outside the polygon
    if (pointInRing(pt, poly[h], !includeBoundary)) {
      return false;
    }
  }
  return true;
}

function orient(a: Position, b: Position, c: Position): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function segmentsProperlyCross(a1: Position, a2: Position, b1: Position, b2: Position): boolean {
  const o1 = orient(a1, a2, b1);
  const o2 = orient(a1, a2, b2);
  const o3 = orient(b1, b2, a1);
  const o4 = orient(b1, b2, a2);
  return ((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) &&
    ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS));
}

function segmentsTouchOrCross(a1: Position, a2: Position, b1: Position, b2: Position): boolean {
  if (segmentsProperlyCross(a1, a2, b1, b2)) return true;
  return (
    pointOnSegment(b1, a1, a2) ||
    pointOnSegment(b2, a1, a2) ||
    pointOnSegment(a1, b1, b2) ||
    pointOnSegment(a2, b1, b2)
  );
}

/**
 * Finds a point strictly inside a polygon (handles concave polygons and holes)
 * by scanning a horizontal line across the outer ring.
 */
function findInteriorPoint(poly: PolygonCoords): Position | null {
  const outer = poly[0];
  if (!outer || outer.length < 3) return null;

  let minY = Infinity;
  let maxY = -Infinity;
  let sumX = 0;
  let sumY = 0;
  for (const [x, y] of outer) {
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    sumX += x;
    sumY += y;
  }

  const centroid: Position = [sumX / outer.length, sumY / outer.length];
  if (pointInPolygon(centroid, poly, false)) {
    return centroid;
  }

  // Scan horizontal slices at several fractions to avoid vertex alignment and holes
  const fractions = [0.5, 0.37, 0.63, 0.25, 0.75, 0.15, 0.85];
  for (const frac of fractions) {
    const y = minY + (maxY - minY) * frac;
    const xs: number[] = [];
    for (const ring of poly) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[i];
        const b = ring[j];
        if ((a[1] > y) !== (b[1] > y)) {
          const x = a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
          xs.push(x);
        }
      }
    }
    xs.sort((u, v) => u - v);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const candidate: Position = [(xs[k] + xs[k + 1]) / 2, y];
      if (pointInPolygon(candidate, poly, false)) {
        return candidate;
      }
    }
  }
  return centroid;
}

function ringsProperlyCross(ringA: Ring, ringB: Ring): boolean {
  for (let i = 0; i < ringA.length; i++) {
    const a1 = ringA[i];
    const a2 = ringA[(i + 1) % ringA.length];
    for (let j = 0; j < ringB.length; j++) {
      const b1 = ringB[j];
      const b2 = ringB[(j + 1) % ringB.length];
      if (segmentsProperlyCross(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

function polygonsOverlapInterior(polyA: PolygonCoords, polyB: PolygonCoords): boolean {
  // 1. Any vertex of A strictly inside B
  for (const ring of polyA) {
    for (const pt of ring) {
      if (pointInPolygon(pt, polyB, false)) return true;
    }
  }
  // 2. Any vertex of B strictly inside A
  for (const ring of polyB) {
    for (const pt of ring) {
      if (pointInPolygon(pt, polyA, false)) return true;
    }
  }
  // 3. Interior sample point of A inside B or vice-versa (handles identical / shared-border polygons)
  const innerA = findInteriorPoint(polyA);
  if (innerA && pointInPolygon(innerA, polyB, false)) return true;
  const innerB = findInteriorPoint(polyB);
  if (innerB && pointInPolygon(innerB, polyA, false)) return true;

  // 4. Any edge of A strictly crosses an edge of B
  for (const ringA of polyA) {
    for (const ringB of polyB) {
      if (ringsProperlyCross(ringA, ringB)) return true;
    }
  }
  return false;
}

function lineIntersectsPolygon(line: Position[], poly: PolygonCoords): boolean {
  for (const pt of line) {
    if (pointInPolygon(pt, poly, true)) return true;
  }
  for (let i = 0; i + 1 < line.length; i++) {
    const a1 = line[i];
    const a2 = line[i + 1];
    const mid: Position = [(a1[0] + a2[0]) / 2, (a1[1] + a2[1]) / 2];
    if (pointInPolygon(mid, poly, true)) return true;
    for (const ring of poly) {
      for (let j = 0; j < ring.length; j++) {
        const b1 = ring[j];
        const b2 = ring[(j + 1) % ring.length];
        if (segmentsTouchOrCross(a1, a2, b1, b2)) return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether a WGS84 [lon, lat] point lies strictly inside any polygon of a geometry.
 */
export function pointInsideGeometry(
  lon: number,
  lat: number,
  geom: GeoJSONGeometry | null | undefined,
): boolean {
  if (!geom) return false;
  const prims = extractPrimitives(geom);
  if (!prims.bbox) return false;
  if (
    lon < prims.bbox[0] - EPS ||
    lon > prims.bbox[2] + EPS ||
    lat < prims.bbox[1] - EPS ||
    lat > prims.bbox[3] + EPS
  ) {
    return false;
  }
  const pt: Position = [lon, lat];
  for (const poly of prims.polygons) {
    if (pointInPolygon(pt, poly, false)) return true;
  }
  return false;
}

/**
 * Checks whether a regulatory zone geometry lies inside or overlaps a site geometry.
 * For polygon-to-polygon checks, excludes mere exterior boundary touching so adjacent
 * zones in neighboring sites are not falsely highlighted.
 */
export function zoneInsideOrIntersectsSite(
  zoneGeom: GeoJSONGeometry | null | undefined,
  siteGeom: GeoJSONGeometry | null | undefined,
): boolean {
  if (!zoneGeom || !siteGeom) return false;
  const zonePrims = extractPrimitives(zoneGeom);
  const sitePrims = extractPrimitives(siteGeom);
  if (!zonePrims.bbox || !sitePrims.bbox || !bboxesOverlap(zonePrims.bbox, sitePrims.bbox)) {
    return false;
  }

  for (const sitePoly of sitePrims.polygons) {
    for (const pt of zonePrims.points) {
      if (pointInPolygon(pt, sitePoly, true)) return true;
    }
    for (const line of zonePrims.lines) {
      if (lineIntersectsPolygon(line, sitePoly)) return true;
    }
    for (const zonePoly of zonePrims.polygons) {
      if (polygonsOverlapInterior(zonePoly, sitePoly)) return true;
    }
  }
  return false;
}

/**
 * Computes approximate geodesic area in hectares for WGS84 polygonal GeoJSON.
 */
export function estimateAreaHa(geom: GeoJSONGeometry | null | undefined): number | null {
  if (!isPolygonalGeometry(geom)) return null;
  const prims = extractPrimitives(geom);
  if (!prims.polygons.length) return null;

  const EARTH_RADIUS = 6378137;
  const rad = (deg: number): number => (deg * Math.PI) / 180;
  const ringAreaM2 = (ring: Ring): number => {
    if (ring.length < 3) return 0;
    let total = 0;
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const p1 = ring[i];
      const p2 = ring[(i + 1) % n];
      const p3 = ring[(i + 2) % n];
      total += (rad(p3[0]) - rad(p1[0])) * Math.sin(rad(p2[1]));
    }
    return Math.abs((total * EARTH_RADIUS * EARTH_RADIUS) / 2);
  };

  let areaM2 = 0;
  for (const poly of prims.polygons) {
    if (!poly.length) continue;
    let polyArea = ringAreaM2(poly[0]);
    for (let h = 1; h < poly.length; h++) {
      polyArea -= ringAreaM2(poly[h]);
    }
    areaM2 += Math.max(0, polyArea);
  }
  return Math.round((areaM2 / 10000) * 100) / 100;
}
