import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity, Entity2D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { createLengthUnitSchema, DEFAULT_PAGE_LIMIT, isUnsafePropertyKey, MAX_PAGE_LIMIT, toolError } from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";
import {
  computeCutFillVolumeFromSamples, computeGridSurfaceVolume, computeSectionArea,
  getEntityElevation, getEntityPlanarArea, getProfileLength,
  measureEntityPlanarArea, POLYGON_AREA_LIMITS, sampleProfileFromPoints, selectEntitiesInsidePolygon,
} from "../utils/terrainMath.js";
import { mcpJson } from "./mcpJson.js";
import { normalizeLengthUnit, toMillimetres, type LengthUnit } from "./units.js";

function getEntity2D(session: CadSession, id: string): Entity2D {
  const entity = session.sceneGraph.getEntity(id);
  if (!entity || !is2dEntity(entity)) throw new Error(`2D entity not found: ${id}`);
  return entity;
}

function getPointEntitiesByIds(session: CadSession, ids?: string[]) {
  const selected = ids?.length ? new Set(ids) : null;
  return session.sceneGraph.listEntities().filter((e) => (!selected || selected.has(e.id)) && is2dEntity(e) && e.type === "point");
}

function readEntitySourceUnit(entity: Entity): LengthUnit | undefined {
  const raw = entity.properties?.sourceUnit;
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  try { return normalizeLengthUnit(raw); } catch { return undefined; }
}

function resolveUniformUnit(explicitUnit: string | undefined, entities: readonly Entity[], requireAllMatch = false): LengthUnit {
  if (explicitUnit !== undefined) return normalizeLengthUnit(explicitUnit);
  const units = new Set<LengthUnit>();
  let anyMissing = false;
  for (const e of entities) {
    const u = readEntitySourceUnit(e);
    if (u) units.add(u); else anyMissing = true;
  }
  return units.size === 1 && !(requireAllMatch && anyMissing) ? Array.from(units)[0] : "mm";
}

function convertElevationToUnit(elevation: number, entity: Entity, targetUnit: LengthUnit): number {
  const src = readEntitySourceUnit(entity);
  return !src || src === targetUnit ? elevation : (elevation * toMillimetres(1, src)) / toMillimetres(1, targetUnit);
}

export const TERRAIN_ANALYSIS_TOOL_NAMES = [
  "measure_polygon_area_stats", "measure_profile_length", "compute_section_area",
  "compute_cut_fill_volume", "compute_grid_surface_volume",
] as const;

export function registerTerrainAnalysisTools(server: McpServer, session: CadSession): void {
  const reg = <T extends z.ZodRawShape>(
    name: string, description: string, inputSchema: T,
    fn: (args: z.infer<z.ZodObject<T>>) => ReturnType<typeof mcpJson>,
  ) => {
    server.registerTool(name, { description, inputSchema: inputSchema as z.ZodRawShape }, async (args) => {
      try { return fn(args as unknown as z.infer<z.ZodObject<T>>); } catch (err) { return toolError(err); }
    });
  };

  reg(
    "measure_polygon_area_stats",
    "Summarize polygonal area by entity, optionally grouped by a property field for study zones.",
    {
      entity_ids: z.array(z.string()).min(1).max(POLYGON_AREA_LIMITS.maxPolygonBatchEntities).describe(`Closed 2D entity IDs to measure (1–${POLYGON_AREA_LIMITS.maxPolygonBatchEntities}).`),
      group_by: z.string().optional().describe("Optional entity property key used to group area totals."),
      unit: createLengthUnitSchema("Length unit for area output (inferred from entities or default mm)."),
    },
    (args) => {
      if (args.entity_ids.length > POLYGON_AREA_LIMITS.maxPolygonBatchEntities) {
        throw new Error(
          `Polygon area batch exceeds maximum entity limit (${args.entity_ids.length} > ${POLYGON_AREA_LIMITS.maxPolygonBatchEntities}).`,
        );
      }
      if (args.group_by !== undefined && isUnsafePropertyKey(args.group_by)) {
        throw new Error(`Unsafe group_by property key is not allowed: ${args.group_by}`);
      }
      const polygons = args.entity_ids.map((id) => getEntity2D(session, id));
      const unit = resolveUniformUnit(args.unit, polygons, true);
      const areaDivisor = toMillimetres(1, unit) ** 2;
      const warnings: string[] = [];
      const groupedTotals = new Map<string, number>();
      const measurements = new Map<string, { area: number; selfIntersecting: boolean }>();
      const rows = polygons.map((entity) => {
        let measurement = measurements.get(entity.id);
        if (!measurement) {
          const { area, selfIntersecting } = measureEntityPlanarArea(entity);
          measurement = { selfIntersecting, area: area / areaDivisor };
          measurements.set(entity.id, measurement);
        }
        const { area, selfIntersecting } = measurement;
        if (selfIntersecting) warnings.push(`Entity "${entity.id}" is a self-intersecting polygon; geometric area was computed without signed cancellation.`);
        const group = args.group_by && entity.properties && Object.prototype.hasOwnProperty.call(entity.properties, args.group_by)
          ? entity.properties[args.group_by]
          : undefined;
        const key = String(group ?? "ungrouped");
        groupedTotals.set(key, (groupedTotals.get(key) ?? 0) + area);
        return { entity_id: entity.id, type: entity.type, area, self_intersecting: selfIntersecting || undefined, group };
      });
      const grouped: Record<string, number> = {};
      for (const [key, total] of groupedTotals) {
        if (isUnsafePropertyKey(key)) continue;
        Object.defineProperty(grouped, key, { value: total, enumerable: true, writable: true, configurable: true });
      }
      return mcpJson({
        success: true,
        data: { rows, grouped, total_area: rows.reduce((s, r) => s + r.area, 0), unit, area_unit: `${unit}^2`, warnings },
      });
    },
  );

  reg(
    "measure_profile_length",
    "Measure the length of a profile line or transect.",
    {
      profile_line_id: z.string().min(1).describe("Entity ID of the profile line or polyline."),
      unit: createLengthUnitSchema("Length unit for output length (inferred or default mm)."),
    },
    (args) => {
      const entity = getEntity2D(session, args.profile_line_id);
      const unit = resolveUniformUnit(args.unit, [entity], false);
      return mcpJson({ success: true, data: { profile_line_id: entity.id, length: getProfileLength(entity) / toMillimetres(1, unit), unit } });
    },
  );

  reg(
    "compute_section_area",
    "Sample elevated points along a profile line and compute the section area against a baseline elevation. Omits per-point samples by default to keep responses compact; pass include_samples: true to return up to max_samples projected samples.",
    {
      profile_line_id: z.string().min(1).describe("Entity ID of the profile line or polyline."),
      sample_point_ids: z.array(z.string()).optional().describe("Optional subset of elevated point entity IDs to sample (defaults to all points)."),
      baseline_elevation: z.number().describe("Reference baseline elevation for section area integration."),
      max_offset: z.number().nonnegative().optional().describe("Optional maximum perpendicular distance from the profile line to include points."),
      unit: createLengthUnitSchema("Length unit for station, offset, and area output (inferred or default mm)."),
      include_samples: z.boolean().optional().describe("Include projected per-point sample records in the response (defaults to false; capped by max_samples when true)."),
      max_samples: z.number().int().positive().max(MAX_PAGE_LIMIT).optional().describe(`Maximum number of sample records to return when include_samples is true (default ${DEFAULT_PAGE_LIMIT}, max ${MAX_PAGE_LIMIT}).`),
    },
    (args) => {
      const profile = getEntity2D(session, args.profile_line_id);
      const candidates = getPointEntitiesByIds(session, args.sample_point_ids);
      const unit = resolveUniformUnit(args.unit, [profile, ...candidates], false);
      const scale = toMillimetres(1, unit);
      const byId = new Map(candidates.map((e) => [e.id, e]));
      const raw = sampleProfileFromPoints(profile, candidates, args.max_offset !== undefined ? args.max_offset * scale : Infinity);
      const samples = raw.map((s) => {
        const pt = byId.get(s.entityId);
        return {
          ...s, station: s.station / scale, offset: s.offset / scale, x: s.x / scale, y: s.y / scale,
          elevation: pt ? convertElevationToUnit(s.elevation, pt, unit) : s.elevation,
        };
      });
      const includeSamples = args.include_samples === true;
      const sampleCap = args.max_samples ?? DEFAULT_PAGE_LIMIT;
      const samplesTruncated = includeSamples && samples.length > sampleCap;
      return mcpJson({
        success: true,
        data: {
          profile_line_id: profile.id, baseline_elevation: args.baseline_elevation,
          sample_count: samples.length,
          ...(includeSamples
            ? {
                samples: samplesTruncated ? samples.slice(0, sampleCap) : samples,
                ...(samplesTruncated ? { samples_truncated: true } : {}),
              }
            : {}),
          unit, area_unit: `${unit}^2`,
          ...computeSectionArea(samples, args.baseline_elevation),
        },
      });
    },
  );

  reg(
    "compute_cut_fill_volume",
    "Estimate cut/fill volume inside a polygon, rectangle, or circle boundary from enclosed elevated sample points and a base elevation.",
    {
      boundary_id: z.string().min(1).describe("Entity ID of the enclosing 2D polygon, rectangle, or circle boundary."),
      sample_point_ids: z.array(z.string()).optional().describe("Optional subset of elevated point entity IDs (defaults to all points)."),
      base_elevation: z.number().describe("Reference datum elevation for cut/fill volume calculation."),
      unit: createLengthUnitSchema("Length unit for area, elevation, and volume output (inferred or default mm)."),
    },
    (args) => {
      const boundary = getEntity2D(session, args.boundary_id);
      const points = selectEntitiesInsidePolygon(boundary, getPointEntitiesByIds(session, args.sample_point_ids));
      const unit = resolveUniformUnit(args.unit, [boundary, ...points], false);
      const area = getEntityPlanarArea(boundary) / toMillimetres(1, unit) ** 2;
      const elevations: number[] = [];
      for (const pt of points) {
        const elev = getEntityElevation(pt);
        if (elev !== null) elevations.push(convertElevationToUnit(elev, pt, unit));
      }
      const meta = { boundary_id: boundary.id, area, base_elevation: args.base_elevation, unit, area_unit: `${unit}^2`, volume_unit: `${unit}^3` };
      if (elevations.length === 0) {
        return mcpJson({
          success: false, error: `No elevated sample points found inside boundary: ${boundary.id}`,
          data: { ...meta, sample_count: 0, average_elevation: null, volume: 0, cutVolume: 0, fillVolume: 0, deltaElevation: 0 },
        });
      }
      const r = computeCutFillVolumeFromSamples(area, elevations, args.base_elevation);
      return mcpJson({
        success: true,
        data: { ...meta, sample_count: r.sampleCount, average_elevation: r.averageElevation, volume: r.volume, cutVolume: r.cutVolume, fillVolume: r.fillVolume, deltaElevation: r.deltaElevation },
      });
    },
  );

  reg(
    "compute_grid_surface_volume",
    "Estimate surface volume from elevated point samples and a representative cell area.",
    {
      sample_point_ids: z.array(z.string()).optional().describe("Optional subset of elevated point entity IDs (defaults to all points)."),
      cell_area: z.number().positive().describe("Representative area per grid cell."),
      base_elevation: z.number().describe("Reference datum elevation for volume calculation."),
    },
    (args) => mcpJson({ success: true, data: computeGridSurfaceVolume(getPointEntitiesByIds(session, args.sample_point_ids), args.cell_area, args.base_elevation) }),
  );
}
