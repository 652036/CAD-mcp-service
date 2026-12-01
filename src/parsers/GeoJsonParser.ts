import type { Entity2D, NewEntity2D } from "../core/types.js";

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

type GeoJsonFeatureCollection = {
  type: "FeatureCollection";
  features: GeoJsonFeature[];
};

function flattenCoords(points: number[][]): number[] {
  return points.flatMap((point) => [point[0] ?? 0, point[1] ?? 0]);
}

function dedupeRing(ring: number[][]): number[][] {
  if (
    ring.length > 1 &&
    ring[0][0] === ring[ring.length - 1][0] &&
    ring[0][1] === ring[ring.length - 1][1]
  ) {
    return ring.slice(0, -1);
  }
  return ring;
}

function extractLayer(feature: GeoJsonFeature): string | undefined {
  const raw = feature.properties?.layer;
  if (typeof raw === "string" && raw.trim() !== "") {
    return raw.trim();
  }
  return undefined;
}

function toProperties(
  feature: GeoJsonFeature,
  source = "geojson",
): Record<string, unknown> {
  return {
    ...(feature.properties ?? {}),
    source,
    geoJsonId: feature.id,
  };
}

function lineEntity(
  coords: number[][],
  properties: Record<string, unknown>,
  layer: string | undefined,
  id?: string | number,
): NewEntity2D | null {
  if (coords.length < 2) {
    return null;
  }
  const isClosed = properties.closed === true;
  if (isClosed && coords.length >= 3) {
    const deduped = dedupeRing(coords);
    if (deduped.length >= 2) {
      return {
        id: id === undefined ? undefined : String(id),
        type: "polyline",
        coords: flattenCoords(deduped),
        closed: true,
        layer,
        properties,
      } as NewEntity2D;
    }
  }
  if (coords.length === 2) {
    return {
      id: id === undefined ? undefined : String(id),
      type: "line",
      coords: [coords[0][0], coords[0][1], coords[1][0], coords[1][1]],
      layer,
      properties,
    };
  }
  return {
    id: id === undefined ? undefined : String(id),
    type: "polyline",
    coords: flattenCoords(coords),
    closed: false,
    layer,
    properties,
  } as NewEntity2D;
}

function polygonEntity(
  coords: number[][][],
  properties: Record<string, unknown>,
  layer: string | undefined,
  id?: string | number,
): NewEntity2D | null {
  const ring = coords[0];
  if (!ring || ring.length < 3) {
    return null;
  }
  const dedupedOuter = dedupeRing(ring);
  if (dedupedOuter.length < 3) {
    return null;
  }
  const holes = coords
    .slice(1)
    .map(dedupeRing)
    .filter((hole) => hole.length >= 3)
    .map(flattenCoords);

  const nextProperties: Record<string, unknown> = {
    ...properties,
    closed: true,
    holeCount: holes.length,
  };
  if (holes.length > 0) {
    nextProperties.holes = holes;
  }

  return {
    id: id === undefined ? undefined : String(id),
    type: "polygon",
    coords: flattenCoords(dedupedOuter),
    layer,
    properties: nextProperties,
  };
}

function featureToEntities(
  feature: GeoJsonFeature,
  source = "geojson",
): NewEntity2D[] {
  if (!feature.geometry) {
    return [];
  }
  const properties = toProperties(feature, source);
  const layer = extractLayer(feature);
  switch (feature.geometry.type) {
    case "Point":
      return [
        {
          id: feature.id === undefined ? undefined : String(feature.id),
          type: "point",
          coords: [feature.geometry.coordinates[0], feature.geometry.coordinates[1]],
          layer,
          properties,
        },
      ];
    case "MultiPoint":
      return feature.geometry.coordinates.map((coords, index) => ({
        id:
          feature.id === undefined
            ? undefined
            : `${String(feature.id)}:${index + 1}`,
        type: "point",
        coords: [coords[0], coords[1]],
        layer,
        properties,
      }));
    case "LineString": {
      const entity = lineEntity(
        feature.geometry.coordinates,
        properties,
        layer,
        feature.id,
      );
      return entity ? [entity] : [];
    }
    case "MultiLineString":
      return feature.geometry.coordinates.flatMap((coords, index) => {
        const partId =
          feature.id === undefined
            ? undefined
            : `${String(feature.id)}:${index + 1}`;
        const entity = lineEntity(coords, properties, layer, partId);
        return entity ? [entity] : [];
      });
    case "Polygon": {
      const entity = polygonEntity(
        feature.geometry.coordinates,
        properties,
        layer,
        feature.id,
      );
      return entity ? [entity] : [];
    }
    case "MultiPolygon":
      return feature.geometry.coordinates.flatMap((coords, index) => {
        const partId =
          feature.id === undefined
            ? undefined
            : `${String(feature.id)}:${index + 1}`;
        const entity = polygonEntity(coords, properties, layer, partId);
        return entity ? [entity] : [];
      });
    default:
      return [];
  }
}

export function parseGeoJsonObjectToEntities(
  raw: GeoJsonFeatureCollection | GeoJsonFeature,
  options?: { source?: string },
): NewEntity2D[] {
  const source = options?.source ?? "geojson";
  if (raw.type === "FeatureCollection") {
    return raw.features.flatMap((feature) => featureToEntities(feature, source));
  }
  if (raw.type === "Feature") {
    return featureToEntities(raw, source);
  }
  throw new Error("GeoJSON root must be a Feature or FeatureCollection");
}

export function parseGeoJsonToEntities(text: string): NewEntity2D[] {
  return parseGeoJsonObjectToEntities(
    JSON.parse(text) as GeoJsonFeatureCollection | GeoJsonFeature,
  );
}

function polygonFromRectangle(entity: Entity2D): number[][] {
  const [x, y, width, height] = entity.coords;
  return [
    [x, y],
    [x + width, y],
    [x + width, y + height],
    [x, y + height],
    [x, y],
  ];
}

function pairsFromFlatCoords(coords: number[]): number[][] {
  const out: number[][] = [];
  for (let i = 0; i + 1 < coords.length; i += 2) {
    out.push([coords[i], coords[i + 1]]);
  }
  return out;
}

function closeRing(points: number[][]): number[][] {
  if (points.length === 0) {
    return [];
  }
  const first = points[0];
  const last = points[points.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) {
    return points;
  }
  return [...points, [first[0], first[1]]];
}

export type GeoJsonExportReport = {
  featureCollection: GeoJsonFeatureCollection;
  exportedIds: string[];
  skippedIds: string[];
};

export function exportEntitiesToGeoJsonWithReport(
  entities: readonly Entity2D[],
): GeoJsonExportReport {
  const features: GeoJsonFeature[] = [];
  const exportedIds: string[] = [];
  const skippedIds: string[] = [];

  entities.forEach((entity) => {
    const rawProps = { ...(entity.properties ?? {}) };
    delete rawProps.holes;
    const properties: Record<string, unknown> = {
      ...rawProps,
      layer: entity.layer,
    };
    switch (entity.type) {
      case "point":
        features.push({
          type: "Feature",
          id: entity.id,
          properties,
          geometry: {
            type: "Point",
            coordinates: [entity.coords[0], entity.coords[1]],
          },
        });
        exportedIds.push(entity.id);
        return;
      case "line":
        features.push({
          type: "Feature",
          id: entity.id,
          properties,
          geometry: {
            type: "LineString",
            coordinates: [
              [entity.coords[0], entity.coords[1]],
              [entity.coords[2], entity.coords[3]],
            ],
          },
        });
        exportedIds.push(entity.id);
        return;
      case "polyline": {
        const pts = pairsFromFlatCoords(entity.coords);
        const coordinates =
          entity.closed && pts.length >= 2 ? closeRing(pts) : pts;
        if (entity.closed) {
          properties.closed = true;
        }
        features.push({
          type: "Feature",
          id: entity.id,
          properties,
          geometry: {
            type: "LineString",
            coordinates,
          },
        });
        exportedIds.push(entity.id);
        return;
      }
      case "polygon": {
        const outer = closeRing(pairsFromFlatCoords(entity.coords));
        const rings: number[][][] = [outer];
        const rawHoles = entity.properties?.holes;
        if (Array.isArray(rawHoles)) {
          for (const hole of rawHoles) {
            if (Array.isArray(hole) && hole.length >= 6) {
              const holePts = pairsFromFlatCoords(hole as number[]);
              if (holePts.length >= 3) {
                rings.push(closeRing(holePts));
              }
            }
          }
        }
        features.push({
          type: "Feature",
          id: entity.id,
          properties,
          geometry: {
            type: "Polygon",
            coordinates: rings,
          },
        });
        exportedIds.push(entity.id);
        return;
      }
      case "rectangle":
        features.push({
          type: "Feature",
          id: entity.id,
          properties,
          geometry: {
            type: "Polygon",
            coordinates: [polygonFromRectangle(entity)],
          },
        });
        exportedIds.push(entity.id);
        return;
      default:
        skippedIds.push(entity.id);
        return;
    }
  });

  return {
    featureCollection: { type: "FeatureCollection", features },
    exportedIds,
    skippedIds,
  };
}

export function exportEntitiesToGeoJson(
  entities: readonly Entity2D[],
): GeoJsonFeatureCollection {
  return exportEntitiesToGeoJsonWithReport(entities).featureCollection;
}
