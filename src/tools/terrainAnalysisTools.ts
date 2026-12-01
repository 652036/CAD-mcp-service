import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity, Entity2D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { is2dEntity } from "../utils/entityKinds.js";
import {
  computeCutFillVolumeFromSamples,
  computeGridSurfaceVolume,
  computeSectionArea,
  getEntityElevation,
  getEntityPlanarArea,
  getProfileLength,
  isSelfIntersectingEntity,
  sampleProfileFromPoints,
  selectEntitiesInsidePolygon,
} from "../utils/terrainMath.js";
import { mcpJson } from "./mcpJson.js";
import { normalizeLengthUnit, toMillimetres, type LengthUnit } from "./units.js";

const lengthUnitSchema = z
  .enum(["mm", "cm", "m", "in", "inch", "ft"])
  .optional();

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

function getEntity2D(session: CadSession, id: string): Entity2D {
  const entity = session.sceneGraph.getEntity(id);
  if (!entity || !is2dEntity(entity)) {
    throw new Error(`2D entity not found: ${id}`);
  }
  return entity;
}

function getPointEntitiesByIds(session: CadSession, ids?: string[]) {
  const selected = ids?.length ? new Set(ids) : null;
  return session.sceneGraph.listEntities().filter((entity) => {
    if (selected && !selected.has(entity.id)) {
      return false;
    }
    return is2dEntity(entity) && entity.type === "point";
  });
}

function readEntitySourceUnit(entity: Entity): LengthUnit | undefined {
  const raw = entity.properties?.sourceUnit;
  if (typeof raw !== "string" || raw.trim() === "") {
    return undefined;
  }
  try {
    return normalizeLengthUnit(raw);
  } catch {
    return undefined;
  }
}

function resolveUniformUnit(
  explicitUnit: string | undefined,
  entities: readonly Entity[],
  requireAllMatch = false,
): LengthUnit {
  if (explicitUnit !== undefined) {
    return normalizeLengthUnit(explicitUnit);
  }
  const units = new Set<LengthUnit>();
  let anyMissing = false;
  for (const entity of entities) {
    const u = readEntitySourceUnit(entity);
    if (u) {
      units.add(u);
    } else {
      anyMissing = true;
    }
  }
  if (units.size === 1) {
    if (requireAllMatch && anyMissing) {
      return "mm";
    }
    return Array.from(units)[0];
  }
  return "mm";
}

function convertElevationToUnit(
  elevation: number,
  entity: Entity,
  targetUnit: LengthUnit,
): number {
  const sourceUnit = readEntitySourceUnit(entity);
  if (!sourceUnit || sourceUnit === targetUnit) {
    return elevation;
  }
  return (elevation * toMillimetres(1, sourceUnit)) / toMillimetres(1, targetUnit);
}

export const TERRAIN_ANALYSIS_TOOL_NAMES = [
  "measure_polygon_area_stats",
  "measure_profile_length",
  "compute_section_area",
  "compute_cut_fill_volume",
  "compute_grid_surface_volume",
] as const;

export function registerTerrainAnalysisTools(
  server: McpServer,
  session: CadSession,
): void {
  server.registerTool(
    "measure_polygon_area_stats",
    {
      description:
        "Summarize polygonal area by entity, optionally grouped by a property field for study zones.",
      inputSchema: {
        entity_ids: z.array(z.string()).min(1),
        group_by: z.string().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const polygons = args.entity_ids.map((id) => getEntity2D(session, id));
        const unit = resolveUniformUnit(args.unit, polygons, true);
        const unitScale = toMillimetres(1, unit);
        const areaDivisor = unitScale * unitScale;
        const warnings: string[] = [];

        const rows = polygons.map((entity) => {
          const selfIntersecting = isSelfIntersectingEntity(entity);
          if (selfIntersecting) {
            warnings.push(
              `Entity "${entity.id}" is a self-intersecting polygon; geometric area was computed without signed cancellation.`,
            );
          }
          return {
            entity_id: entity.id,
            type: entity.type,
            area: getEntityPlanarArea(entity) / areaDivisor,
            self_intersecting: selfIntersecting || undefined,
            group:
              args.group_by &&
              entity.properties &&
              args.group_by in entity.properties
                ? entity.properties[args.group_by]
                : undefined,
          };
        });

        const grouped: Record<string, number> = {};
        rows.forEach((row) => {
          const key = String(row.group ?? "ungrouped");
          grouped[key] = (grouped[key] ?? 0) + row.area;
        });

        return mcpJson({
          success: true,
          data: {
            rows,
            grouped,
            total_area: rows.reduce((sum, row) => sum + row.area, 0),
            unit,
            area_unit: `${unit}^2`,
            warnings,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "measure_profile_length",
    {
      description: "Measure the length of a profile line or transect.",
      inputSchema: {
        profile_line_id: z.string().min(1),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const entity = getEntity2D(session, args.profile_line_id);
        const unit = resolveUniformUnit(args.unit, [entity], false);
        const unitScale = toMillimetres(1, unit);
        return mcpJson({
          success: true,
          data: {
            profile_line_id: entity.id,
            length: getProfileLength(entity) / unitScale,
            unit,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "compute_section_area",
    {
      description:
        "Sample elevated points along a profile line and compute the section area against a baseline elevation.",
      inputSchema: {
        profile_line_id: z.string().min(1),
        sample_point_ids: z.array(z.string()).optional(),
        baseline_elevation: z.number(),
        max_offset: z.number().nonnegative().optional(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const profile = getEntity2D(session, args.profile_line_id);
        const candidates = getPointEntitiesByIds(session, args.sample_point_ids);
        const unit = resolveUniformUnit(args.unit, [profile, ...candidates], false);
        const unitScale = toMillimetres(1, unit);
        const maxOffsetMm =
          args.max_offset !== undefined ? args.max_offset * unitScale : Infinity;

        const entityById = new Map(candidates.map((e) => [e.id, e]));
        const rawSamples = sampleProfileFromPoints(profile, candidates, maxOffsetMm);
        const samples = rawSamples.map((s) => {
          const pointEntity = entityById.get(s.entityId);
          return {
            ...s,
            station: s.station / unitScale,
            offset: s.offset / unitScale,
            x: s.x / unitScale,
            y: s.y / unitScale,
            elevation: pointEntity
              ? convertElevationToUnit(s.elevation, pointEntity, unit)
              : s.elevation,
          };
        });
        const section = computeSectionArea(samples, args.baseline_elevation);
        return mcpJson({
          success: true,
          data: {
            profile_line_id: profile.id,
            baseline_elevation: args.baseline_elevation,
            sample_count: samples.length,
            samples,
            unit,
            area_unit: `${unit}^2`,
            ...section,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "compute_cut_fill_volume",
    {
      description:
        "Estimate cut/fill volume inside a polygon, rectangle, or circle boundary from enclosed elevated sample points and a base elevation.",
      inputSchema: {
        boundary_id: z.string().min(1),
        sample_point_ids: z.array(z.string()).optional(),
        base_elevation: z.number(),
        unit: lengthUnitSchema,
      },
    },
    async (args) => {
      try {
        const boundary = getEntity2D(session, args.boundary_id);
        const points = selectEntitiesInsidePolygon(
          boundary,
          getPointEntitiesByIds(session, args.sample_point_ids),
        );
        const unit = resolveUniformUnit(args.unit, [boundary, ...points], false);
        const unitScale = toMillimetres(1, unit);
        const area = getEntityPlanarArea(boundary) / (unitScale * unitScale);

        const elevations: number[] = [];
        for (const point of points) {
          const elev = getEntityElevation(point);
          if (elev !== null) {
            elevations.push(convertElevationToUnit(elev, point, unit));
          }
        }

        if (elevations.length === 0) {
          return mcpJson({
            success: false,
            error: `No elevated sample points found inside boundary: ${boundary.id}`,
            data: {
              boundary_id: boundary.id,
              area,
              sample_count: 0,
              average_elevation: null,
              base_elevation: args.base_elevation,
              unit,
              area_unit: `${unit}^2`,
              volume_unit: `${unit}^3`,
              volume: 0,
              cutVolume: 0,
              fillVolume: 0,
              deltaElevation: 0,
            },
          });
        }

        const result = computeCutFillVolumeFromSamples(
          area,
          elevations,
          args.base_elevation,
        );
        return mcpJson({
          success: true,
          data: {
            boundary_id: boundary.id,
            area,
            sample_count: result.sampleCount,
            average_elevation: result.averageElevation,
            base_elevation: args.base_elevation,
            unit,
            area_unit: `${unit}^2`,
            volume_unit: `${unit}^3`,
            volume: result.volume,
            cutVolume: result.cutVolume,
            fillVolume: result.fillVolume,
            deltaElevation: result.deltaElevation,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "compute_grid_surface_volume",
    {
      description:
        "Estimate surface volume from elevated point samples and a representative cell area.",
      inputSchema: {
        sample_point_ids: z.array(z.string()).optional(),
        cell_area: z.number().positive(),
        base_elevation: z.number(),
      },
    },
    async (args) => {
      try {
        return mcpJson({
          success: true,
          data: computeGridSurfaceVolume(
            getPointEntitiesByIds(session, args.sample_point_ids),
            args.cell_area,
            args.base_elevation,
          ),
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
