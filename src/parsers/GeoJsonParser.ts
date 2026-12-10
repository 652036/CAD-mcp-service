import type { Entity2D, NewEntity2D } from "../core/types.js";
import { safeJsonParse, sanitizeJsonValue } from "../utils/common.js";

type GeoJsonGeometry =
  | { type: "Point"; coordinates: number[] }
  | { type: "MultiPoint"; coordinates: number[][] }
  | { type: "LineString"; coordinates: number[][] }
  | { type: "MultiLineString"; coordinates: number[][][] }
  | { type: "Polygon"; coordinates: number[][][] }
  | { type: "MultiPolygon"; coordinates: number[][][][] };

type GeoJsonFeature = {
  type: "Feature";
  id?: string | number;
  properties?: Record<string, unknown> | null;
  geometry: GeoJsonGeometry | null;
};

type GeoJsonFeatureCollection = { type: "FeatureCollection"; features: GeoJsonFeature[] };

export type GeoJsonExportReport = {
  featureCollection: GeoJsonFeatureCollection;
  exportedIds: string[];
  skippedIds: string[];
};

const flattenCoords = (pts: number[][]): number[] => pts.flatMap((p) => [p[0] ?? 0, p[1] ?? 0]);

const dedupeRing = (ring: number[][]): number[][] =>
  ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
    ? ring.slice(0, -1)
    : ring;

const partId = (id: string | number | undefined, idx?: number): string | undefined =>
  id === undefined ? undefined : idx === undefined ? String(id) : `${String(id)}:${idx + 1}`;

function pairsFromFlat(coords: readonly number[]): number[][] {
  const out: number[][] = [];
  for (let i = 0; i + 1 < coords.length; i += 2) out.push([coords[i], coords[i + 1]]);
  return out;
}

function closeRing(pts: number[][]): number[][] {
  if (!pts.length) return [];
  const [first, last] = [pts[0], pts[pts.length - 1]];
  return first[0] === last[0] && first[1] === last[1] ? pts : [...pts, [first[0], first[1]]];
}

function lineEntity(
  coords: number[][], properties: Record<string, unknown>, layer: string | undefined, id?: string,
): NewEntity2D | null {
  if (coords.length < 2) return null;
  if (properties.closed === true && coords.length >= 3) {
    const deduped = dedupeRing(coords);
    if (deduped.length >= 2) {
      return { id, type: "polyline", coords: flattenCoords(deduped), closed: true, layer, properties } as NewEntity2D;
    }
  }
  if (coords.length === 2) {
    return { id, type: "line", coords: [coords[0][0], coords[0][1], coords[1][0], coords[1][1]], layer, properties };
  }
  return { id, type: "polyline", coords: flattenCoords(coords), closed: false, layer, properties } as NewEntity2D;
}

function polygonEntity(
  coords: number[][][], properties: Record<string, unknown>, layer: string | undefined, id?: string,
): NewEntity2D | null {
  const outer = coords[0] && coords[0].length >= 3 ? dedupeRing(coords[0]) : [];
  if (outer.length < 3) return null;
  const holes = coords.slice(1).map(dedupeRing).filter((h) => h.length >= 3).map(flattenCoords);
  const nextProps: Record<string, unknown> = { ...properties, closed: true, holeCount: holes.length };
  if (holes.length) nextProps.holes = holes;
  return { id, type: "polygon", coords: flattenCoords(outer), layer, properties: nextProps };
}

function featureToEntities(feature: GeoJsonFeature, source = "geojson"): NewEntity2D[] {
  const g = feature.geometry;
  if (!g) return [];
  const rawProps = feature.properties && typeof feature.properties === "object" && !Array.isArray(feature.properties)
    ? sanitizeJsonValue(feature.properties)
    : {};
  const props: Record<string, unknown> = { ...rawProps, source, geoJsonId: feature.id };
  const rawLayer = rawProps.layer;
  const layer = typeof rawLayer === "string" && rawLayer.trim() ? rawLayer.trim() : undefined;
  const mapMany = <T>(items: T[], multi: boolean, build: (item: T, id?: string) => NewEntity2D | null) =>
    items.flatMap((item, i) => {
      const e = build(item, partId(feature.id, multi ? i : undefined));
      return e ? [e] : [];
    });

  switch (g.type) {
    case "Point":
    case "MultiPoint":
      return mapMany(g.type === "Point" ? [g.coordinates] : g.coordinates, g.type === "MultiPoint", (c, id) => ({
        id, type: "point", coords: [c[0], c[1]], layer, properties: props,
      }));
    case "LineString":
    case "MultiLineString":
      return mapMany(g.type === "LineString" ? [g.coordinates] : g.coordinates, g.type === "MultiLineString", (c, id) =>
        lineEntity(c, props, layer, id),
      );
    case "Polygon":
    case "MultiPolygon":
      return mapMany(g.type === "Polygon" ? [g.coordinates] : g.coordinates, g.type === "MultiPolygon", (c, id) =>
        polygonEntity(c, props, layer, id),
      );
    default:
      return [];
  }
}

export function parseGeoJsonObjectToEntities(
  raw: GeoJsonFeatureCollection | GeoJsonFeature, options?: { source?: string },
): NewEntity2D[] {
  const source = options?.source ?? "geojson";
  if (raw.type === "FeatureCollection") return raw.features.flatMap((f) => featureToEntities(f, source));
  if (raw.type === "Feature") return featureToEntities(raw, source);
  throw new Error("GeoJSON root must be a Feature or FeatureCollection");
}

export function parseGeoJsonToEntities(text: string): NewEntity2D[] {
  return parseGeoJsonObjectToEntities(safeJsonParse<GeoJsonFeatureCollection | GeoJsonFeature>(text));
}

function entityToGeometry(entity: Entity2D, properties: Record<string, unknown>): GeoJsonGeometry | null {
  const c = entity.coords;
  switch (entity.type) {
    case "point":
      return { type: "Point", coordinates: [c[0], c[1]] };
    case "line":
      return { type: "LineString", coordinates: [[c[0], c[1]], [c[2], c[3]]] };
    case "polyline": {
      const pts = pairsFromFlat(c);
      if (entity.closed) properties.closed = true;
      return { type: "LineString", coordinates: entity.closed && pts.length >= 2 ? closeRing(pts) : pts };
    }
    case "polygon": {
      const rings: number[][][] = [closeRing(pairsFromFlat(c))];
      const rawHoles = entity.properties?.holes;
      if (Array.isArray(rawHoles)) {
        for (const hole of rawHoles) {
          if (Array.isArray(hole) && hole.length >= 6) {
            const pts = pairsFromFlat(hole as number[]);
            if (pts.length >= 3) rings.push(closeRing(pts));
          }
        }
      }
      return { type: "Polygon", coordinates: rings };
    }
    case "rectangle": {
      const [x, y, w, h] = c;
      return { type: "Polygon", coordinates: [[[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]]] };
    }
    default:
      return null;
  }
}

export function exportEntitiesToGeoJsonWithReport(entities: readonly Entity2D[]): GeoJsonExportReport {
  const features: GeoJsonFeature[] = [];
  const exportedIds: string[] = [];
  const skippedIds: string[] = [];

  for (const entity of entities) {
    const rawProps = { ...(entity.properties ?? {}) };
    delete rawProps.holes;
    const properties: Record<string, unknown> = { ...rawProps, layer: entity.layer };
    const geometry = entityToGeometry(entity, properties);
    if (!geometry) { skippedIds.push(entity.id); continue; }
    features.push({ type: "Feature", id: entity.id, properties, geometry });
    exportedIds.push(entity.id);
  }
  return { featureCollection: { type: "FeatureCollection", features }, exportedIds, skippedIds };
}

export function exportEntitiesToGeoJson(entities: readonly Entity2D[]): GeoJsonFeatureCollection {
  return exportEntitiesToGeoJsonWithReport(entities).featureCollection;
}
