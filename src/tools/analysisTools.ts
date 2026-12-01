import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity, Entity3D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { is3dEntity } from "../utils/entityKinds.js";
import {
  getBoundingBox3D,
  getCentroid,
  getInertiaTensorSI,
  getSurfaceArea,
  getVolume,
  projectInertiaTensor,
  type InertiaTensor,
} from "../utils/solidMetrics.js";
import {
  listAssemblyCollisionsAsync,
  measureExactTargetDistanceAsync,
  resolveAnalysisTarget,
} from "../utils/assemblyAnalysis.js";
import {
  applyMaterialProperties,
  cubicMillimetresToCubicMetres,
  resolveMaterialInfo,
} from "../utils/materials.js";
import { getCurveLengthValue } from "./queryTools.js";
import { mcpJson } from "./mcpJson.js";

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

function getEntity(session: CadSession, id: string): Entity {
  const entity = session.sceneGraph.getEntity(id);
  if (!entity) {
    throw new Error(`Entity not found: ${id}`);
  }
  return entity;
}

function isPolylineClosed(entity: Entity): boolean {
  if (entity.type !== "polyline") return false;
  if (entity.closed === true || entity.properties?.closed === true) {
    return true;
  }
  const c = entity.coords ?? [];
  if (c.length < 6) return false;
  const dx = c[0] - c[c.length - 2];
  const dy = c[1] - c[c.length - 1];
  return Math.hypot(dx, dy) <= 1e-9;
}

function shoelaceArea(coords: number[]): number {
  let sum = 0;
  for (let i = 0; i + 3 < coords.length; i += 2) {
    sum += coords[i] * coords[i + 3] - coords[i + 2] * coords[i + 1];
  }
  if (coords.length >= 4) {
    const last = coords.length - 2;
    sum += coords[last] * coords[1] - coords[0] * coords[last + 1];
  }
  return Math.abs(sum / 2);
}

function planarArea(entity: Entity): number {
  if (is3dEntity(entity)) {
    throw new Error(
      `measure_area requires a closed 2D entity, got 3D "${entity.type}". Use measure_surface_area for 3D solids.`,
    );
  }
  switch (entity.type) {
    case "circle":
      return Math.PI * (entity.coords[2] ?? 0) ** 2;
    case "ellipse":
      return Math.PI * Math.abs((entity.coords[2] ?? 0) * (entity.coords[3] ?? 0));
    case "rectangle":
      return Math.abs((entity.coords[2] ?? 0) * (entity.coords[3] ?? 0));
    case "polygon": {
      if ((entity.coords?.length ?? 0) < 6) {
        throw new Error("Polygon must have at least 3 vertices to compute area");
      }
      return shoelaceArea(entity.coords);
    }
    case "polyline": {
      if (!isPolylineClosed(entity)) {
        throw new Error(
          "Cannot measure planar area of an open polyline. Close the polyline first.",
        );
      }
      if ((entity.coords?.length ?? 0) < 6) {
        throw new Error("Closed polyline must have at least 3 vertices to compute area");
      }
      return shoelaceArea(entity.coords);
    }
    default:
      throw new Error(
        `Cannot measure planar area of open/1D entity type "${entity.type}".`,
      );
  }
}

export function getMassPropertiesData(entity: Entity3D): {
  mass: number;
  volume: number;
  volume_m3: number;
  densityKgM3: number;
  centroid: [number, number, number];
  inertia: {
    centroidal: true;
    units: "kg·m²";
    value: number;
    Ixx: number;
    Iyy: number;
    Izz: number;
    Ixy: number;
    Ixz: number;
    Iyz: number;
    tensor: InertiaTensor;
  };
  warning?: string;
} {
  const volume = getVolume(entity);
  const volumeM3 = cubicMillimetresToCubicMetres(volume);
  const matInfo = resolveMaterialInfo(entity);
  const density = matInfo.densityKgM3;
  const tensor = getInertiaTensorSI(entity, density);
  const scalarMean = (tensor.Ixx + tensor.Iyy + tensor.Izz) / 3;
  return {
    mass: volumeM3 * density,
    volume,
    volume_m3: volumeM3,
    densityKgM3: density,
    centroid: getCentroid(entity),
    inertia: {
      centroidal: true,
      units: "kg·m²",
      value: scalarMean,
      Ixx: tensor.Ixx,
      Iyy: tensor.Iyy,
      Izz: tensor.Izz,
      Ixy: tensor.Ixy,
      Ixz: tensor.Ixz,
      Iyz: tensor.Iyz,
      tensor,
    },
    ...(matInfo.warning ? { warning: matInfo.warning } : {}),
  };
}

export const ANALYSIS_TOOL_NAMES = [
  "measure_distance",
  "measure_angle",
  "measure_area",
  "measure_perimeter",
  "measure_volume",
  "measure_surface_area",
  "measure_centroid",
  "measure_moment_of_inertia",
  "measure_bounding_box",
  "measure_minimum_distance",
  "check_interference",
  "check_clearance",
  "set_material",
  "get_mass_properties",
] as const;

export function registerAnalysisTools(
  server: McpServer,
  session: CadSession,
): void {
  server.registerTool(
    "measure_distance",
    {
      description: "Measure distance between two points.",
      inputSchema: {
        point_a: z.object({ x: z.number(), y: z.number(), z: z.number().optional() }),
        point_b: z.object({ x: z.number(), y: z.number(), z: z.number().optional() }),
      },
    },
    async (args) => {
      const dx = args.point_a.x - args.point_b.x;
      const dy = args.point_a.y - args.point_b.y;
      const dz = (args.point_a.z ?? 0) - (args.point_b.z ?? 0);
      return mcpJson({ success: true, data: { distance: Math.hypot(dx, dy, dz) } });
    },
  );

  server.registerTool(
    "measure_angle",
    {
      description: "Measure angle (in radians) between two non-degenerate lines.",
      inputSchema: { line_a: z.string().min(1), line_b: z.string().min(1) },
    },
    async (args) => {
      try {
        const a = getEntity(session, args.line_a);
        const b = getEntity(session, args.line_b);
        if (a.type !== "line" || b.type !== "line") {
          return mcpJson({
            success: false,
            error: "measure_angle requires line entities",
          });
        }
        const av = [a.coords[2] - a.coords[0], a.coords[3] - a.coords[1]];
        const bv = [b.coords[2] - b.coords[0], b.coords[3] - b.coords[1]];
        const magA = Math.hypot(av[0], av[1]);
        const magB = Math.hypot(bv[0], bv[1]);
        if (magA <= 1e-12 || magB <= 1e-12) {
          return mcpJson({
            success: false,
            error: "Cannot measure angle for a zero-length line",
          });
        }
        const dot = av[0] * bv[0] + av[1] * bv[1];
        const cosAngle = Math.max(-1, Math.min(1, dot / (magA * magB)));
        return mcpJson({ success: true, data: { angle: Math.acos(cosAngle) } });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "measure_area",
    {
      description: "Measure planar area from a closed 2D entity or polygon points.",
      inputSchema: {
        entity_id: z.string().optional(),
        points: z.array(z.object({ x: z.number(), y: z.number() })).optional(),
      },
    },
    async (args) => {
      try {
        if (args.points) {
          if (args.points.length < 3) {
            return mcpJson({
              success: false,
              error: "At least 3 points are required to measure planar area",
            });
          }
          let sum = 0;
          for (let i = 0; i < args.points.length; i++) {
            const a = args.points[i];
            const b = args.points[(i + 1) % args.points.length];
            sum += a.x * b.y - b.x * a.y;
          }
          return mcpJson({ success: true, data: { area: Math.abs(sum / 2) } });
        }
        if (!args.entity_id) {
          return mcpJson({
            success: false,
            error: "entity_id or points is required",
          });
        }
        return mcpJson({
          success: true,
          data: { area: planarArea(getEntity(session, args.entity_id)) },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "measure_perimeter",
    {
      description: "Measure perimeter or curve length for a 2D entity.",
      inputSchema: { entity_id: z.string().min(1) },
    },
    async (args) => {
      try {
        const entity = getEntity(session, args.entity_id);
        if (is3dEntity(entity)) {
          return mcpJson({
            success: false,
            error: `measure_perimeter requires a 2D entity, got 3D "${entity.type}". Use measure_surface_area or get_edge_list for 3D solids.`,
          });
        }
        return mcpJson({
          success: true,
          data: { perimeter: getCurveLengthValue(entity) },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  const registerSolidMeasure = (
    name: string,
    description: string,
    getter: (
      entity: Entity3D,
      args: { solid_id: string; axis?: number[] },
    ) => number | [number, number, number] | Record<string, unknown>,
  ) => {
    server.registerTool(
      name,
      {
        description,
        inputSchema: {
          solid_id: z.string().min(1),
          axis: z.array(z.number()).optional(),
        },
      },
      async (args) => {
        try {
          const entity = getEntity(session, args.solid_id);
          if (!is3dEntity(entity)) {
            return mcpJson({
              success: false,
              error: `${name} requires a 3D solid`,
            });
          }
          return mcpJson({ success: true, data: { value: getter(entity, args) } });
        } catch (err) {
          return toolError(err);
        }
      },
    );
  };

  registerSolidMeasure("measure_volume", "Measure solid volume (mm³).", (entity) =>
    getVolume(entity),
  );
  registerSolidMeasure(
    "measure_surface_area",
    "Measure solid surface area (mm²).",
    (entity) => getSurfaceArea(entity),
  );
  registerSolidMeasure(
    "measure_centroid",
    "Measure solid centroid (mm).",
    (entity) => getCentroid(entity),
  );

  server.registerTool(
    "measure_moment_of_inertia",
    {
      description:
        "Measure centroidal moment of inertia tensor (SI kg·m²) using material density and exact/OCCT solid geometry, with optional axis projection.",
      inputSchema: {
        solid_id: z.string().min(1),
        axis: z.array(z.number()).length(3).optional(),
      },
    },
    async (args) => {
      try {
        const entity = getEntity(session, args.solid_id);
        if (!is3dEntity(entity)) {
          return mcpJson({
            success: false,
            error: "measure_moment_of_inertia requires a 3D solid",
          });
        }
        const matInfo = resolveMaterialInfo(entity);
        const tensor = getInertiaTensorSI(entity, matInfo.densityKgM3);
        let axisInertia: number | undefined;
        let normalizedAxis: [number, number, number] | undefined;
        if (args.axis) {
          axisInertia = projectInertiaTensor(tensor, args.axis);
          const len = Math.hypot(args.axis[0], args.axis[1], args.axis[2]);
          normalizedAxis = [
            args.axis[0] / len,
            args.axis[1] / len,
            args.axis[2] / len,
          ];
        }
        const value: Record<string, unknown> = {
          Ix: tensor.Ixx,
          Iy: tensor.Iyy,
          Iz: tensor.Izz,
          Ixy: tensor.Ixy,
          Ixz: tensor.Ixz,
          Iyz: tensor.Iyz,
          units: "kg·m²",
          densityKgM3: matInfo.densityKgM3,
          ...(axisInertia !== undefined
            ? { axis_inertia: axisInertia, axis: normalizedAxis }
            : {}),
        };
        return mcpJson({
          success: true,
          warnings: matInfo.warning ? [matInfo.warning] : undefined,
          data: { value },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "measure_bounding_box",
    {
      description: "Measure the combined bounding box of entities.",
      inputSchema: { entity_ids: z.array(z.string()).min(1) },
    },
    async (args) => {
      try {
        const boxes = args.entity_ids.map((id) =>
          getBoundingBox3D(getEntity(session, id)),
        );
        const min = [
          Math.min(...boxes.map((b) => b.min[0])),
          Math.min(...boxes.map((b) => b.min[1])),
          Math.min(...boxes.map((b) => b.min[2])),
        ] as [number, number, number];
        const max = [
          Math.max(...boxes.map((b) => b.max[0])),
          Math.max(...boxes.map((b) => b.max[1])),
          Math.max(...boxes.map((b) => b.max[2])),
        ] as [number, number, number];
        return mcpJson({ success: true, data: { min, max } });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "measure_minimum_distance",
    {
      description:
        "Measure exact minimum surface distance between two solids using OCCT BRepExtrema / exact analytical geometry.",
      inputSchema: { solid_a: z.string().min(1), solid_b: z.string().min(1) },
    },
    async (args) => {
      try {
        const left = resolveAnalysisTarget(session, args.solid_a);
        const right = resolveAnalysisTarget(session, args.solid_b);
        if (!left) {
          return mcpJson({
            success: false,
            error: `Entity or component not found: ${args.solid_a}`,
          });
        }
        if (!right) {
          return mcpJson({
            success: false,
            error: `Entity or component not found: ${args.solid_b}`,
          });
        }
        const distance = await measureExactTargetDistanceAsync(session, left, right);
        return mcpJson({ success: true, data: { distance } });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "check_interference",
    {
      description:
        "Check component interference in an assembly using exact Sphere/OBB SAT and OCCT BRepExtrema.",
      inputSchema: {
        assembly_id: z.string().min(1),
        tolerance: z.number().optional(),
      },
    },
    async (args) => {
      try {
        const collisions = await listAssemblyCollisionsAsync(
          session,
          args.assembly_id,
          args.tolerance ?? 0,
        );
        return mcpJson({
          success: true,
          data: { collisions, count: collisions.length },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "check_clearance",
    {
      description:
        "Check if exact minimum distance meets a clearance threshold. Accepts entity IDs or assembly component IDs; use assembly_id to scope component lookup.",
      inputSchema: {
        component_a: z.string().min(1),
        component_b: z.string().min(1),
        assembly_id: z.string().min(1).optional(),
        min_clearance: z.number().nonnegative(),
      },
    },
    async (args) => {
      try {
        const left = resolveAnalysisTarget(
          session,
          args.component_a,
          args.assembly_id,
        );
        const right = resolveAnalysisTarget(
          session,
          args.component_b,
          args.assembly_id,
        );
        if (!left) {
          return mcpJson({
            success: false,
            error: `Component or entity not found: ${args.component_a}`,
          });
        }
        if (!right) {
          return mcpJson({
            success: false,
            error: `Component or entity not found: ${args.component_b}`,
          });
        }
        const clearance = await measureExactTargetDistanceAsync(
          session,
          left,
          right,
        );
        return mcpJson({
          success: true,
          data: {
            clearance,
            ok: clearance >= args.min_clearance,
            source_a: left.type,
            source_b: right.type,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "set_material",
    {
      description:
        "Attach material metadata to a solid. Clears previous material density when switching to an unknown material unless density_kg_m3 is supplied.",
      inputSchema: {
        solid_id: z.string().min(1),
        material_name: z.string().min(1),
        density_kg_m3: z.number().positive().optional(),
      },
    },
    async (args) => {
      try {
        const entity = getEntity(session, args.solid_id);
        const applied = applyMaterialProperties(
          entity.properties,
          args.material_name,
          args.density_kg_m3,
        );
        session.sceneGraph.replaceEntity({
          ...entity,
          properties: applied.properties,
        });
        return mcpJson({
          success: true,
          entity_ids: [args.solid_id],
          warnings: applied.warning ? [applied.warning] : undefined,
          data: {
            material: applied.properties.material,
            materialId: applied.properties.materialId ?? null,
            densityKgM3: applied.densityKgM3 ?? null,
            known: applied.known,
            ...(applied.warning ? { warning: applied.warning } : {}),
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "get_mass_properties",
    {
      description:
        "Return SI mass properties (mass in kg, volume in mm³/m³, centroid in mm, centroidal inertia tensor in kg·m²).",
      inputSchema: { solid_id: z.string().min(1) },
    },
    async (args) => {
      try {
        const entity = getEntity(session, args.solid_id);
        if (!is3dEntity(entity)) {
          return mcpJson({
            success: false,
            error: "get_mass_properties requires a 3D solid",
          });
        }
        const data = getMassPropertiesData(entity);
        return mcpJson({
          success: true,
          warnings: data.warning ? [data.warning] : undefined,
          data,
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
