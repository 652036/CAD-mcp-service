import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity, Entity3D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { createPaginationSchema, createPoint3dSchema, createPointSchema, paginateItems, toolError } from "../utils/common.js";
import { is3dEntity } from "../utils/entityKinds.js";
import { getBoundingBox3D, getCentroid, getInertiaTensorSI, getSurfaceArea, getVolume, projectInertiaTensor } from "../utils/solidMetrics.js";
import { listAssemblyCollisionsAsync, measureExactTargetDistanceAsync, resolveAnalysisTarget } from "../utils/assemblyAnalysis.js";
import { applyMaterialProperties, cubicMillimetresToCubicMetres, resolveMaterialInfo } from "../utils/materials.js";
import { getCurveLengthValue } from "./queryTools.js";
import { mcpJson } from "./mcpJson.js";

const reqId = (desc: string) => z.string().min(1).describe(desc);

function getEntity(session: CadSession, id: string): Entity {
  const entity = session.sceneGraph.getEntity(id);
  if (!entity) throw new Error(`Entity not found: ${id}`);
  return entity;
}

function getSolid(session: CadSession, id: string, toolName: string): Entity3D {
  const entity = getEntity(session, id);
  if (!is3dEntity(entity)) throw new Error(`${toolName} requires a 3D solid`);
  return entity;
}

function isPolylineClosed(entity: Entity): boolean {
  if (entity.type !== "polyline") return false;
  if (entity.closed === true || entity.properties?.closed === true) return true;
  const c = entity.coords ?? [];
  return c.length >= 6 && Math.hypot(c[0] - c[c.length - 2], c[1] - c[c.length - 1]) <= 1e-9;
}

function shoelaceArea(coords: number[]): number {
  let sum = 0;
  for (let i = 0; i + 3 < coords.length; i += 2) {
    sum += coords[i] * coords[i + 3] - coords[i + 2] * coords[i + 1];
  }
  if (coords.length >= 4) {
    sum += coords[coords.length - 2] * coords[1] - coords[0] * coords[coords.length - 1];
  }
  return Math.abs(sum / 2);
}

function planarArea(entity: Entity): number {
  if (is3dEntity(entity)) {
    throw new Error(`measure_area requires a closed 2D entity, got 3D "${entity.type}". Use measure_surface_area for 3D solids.`);
  }
  switch (entity.type) {
    case "circle": return Math.PI * (entity.coords[2] ?? 0) ** 2;
    case "ellipse": return Math.PI * Math.abs((entity.coords[2] ?? 0) * (entity.coords[3] ?? 0));
    case "rectangle": return Math.abs((entity.coords[2] ?? 0) * (entity.coords[3] ?? 0));
    case "polygon":
    case "polyline":
      if (entity.type === "polyline" && !isPolylineClosed(entity)) {
        throw new Error("Cannot measure planar area of an open polyline. Close the polyline first.");
      }
      if ((entity.coords?.length ?? 0) < 6) {
        throw new Error(`${entity.type === "polygon" ? "Polygon" : "Closed polyline"} must have at least 3 vertices to compute area`);
      }
      return shoelaceArea(entity.coords);
    default:
      throw new Error(`Cannot measure planar area of open/1D entity type "${entity.type}".`);
  }
}

export function getMassPropertiesData(entity: Entity3D) {
  const volume = getVolume(entity);
  const volume_m3 = cubicMillimetresToCubicMetres(volume);
  const matInfo = resolveMaterialInfo(entity);
  const densityKgM3 = matInfo.densityKgM3;
  const tensor = getInertiaTensorSI(entity, densityKgM3);
  return {
    mass: volume_m3 * densityKgM3,
    volume,
    volume_m3,
    densityKgM3,
    centroid: getCentroid(entity),
    inertia: {
      centroidal: true as const,
      units: "kg·m²" as const,
      value: (tensor.Ixx + tensor.Iyy + tensor.Izz) / 3,
      ...tensor,
      tensor,
    },
    ...(matInfo.warning ? { warning: matInfo.warning } : {}),
  };
}

export const ANALYSIS_TOOL_NAMES = [
  "measure_distance", "measure_angle", "measure_area", "measure_perimeter",
  "measure_volume", "measure_surface_area", "measure_centroid", "measure_moment_of_inertia",
  "measure_bounding_box", "measure_minimum_distance", "check_interference", "check_clearance",
  "set_material", "get_mass_properties",
] as const;

export function registerAnalysisTools(server: McpServer, session: CadSession): void {
  const reg = <T extends Record<string, z.ZodTypeAny>>(
    name: string,
    description: string,
    inputSchema: T,
    run: (args: { [K in keyof T]: z.infer<T[K]> }) => Promise<Record<string, unknown>> | Record<string, unknown>,
  ) => {
    (server.registerTool as Function)(name, { description, inputSchema }, async (args: unknown) => {
      try {
        return mcpJson((await run(args as { [K in keyof T]: z.infer<T[K]> })) as Parameters<typeof mcpJson>[0]);
      } catch (err) {
        return toolError(err);
      }
    });
  };

  const resolvePairDistance = async (idA: string, idB: string, label: string, assemblyId?: string) => {
    const left = resolveAnalysisTarget(session, idA, assemblyId);
    if (!left) throw new Error(`${label} not found: ${idA}`);
    const right = resolveAnalysisTarget(session, idB, assemblyId);
    if (!right) throw new Error(`${label} not found: ${idB}`);
    return { distance: await measureExactTargetDistanceAsync(session, left, right), left, right };
  };

  reg("measure_distance", "Measure distance between two points.", {
    point_a: createPoint3dSchema("First 2D/3D point ({x, y, z?}) in millimetres."),
    point_b: createPoint3dSchema("Second 2D/3D point ({x, y, z?}) in millimetres."),
  }, (a) => ({
    success: true,
    data: { distance: Math.hypot(a.point_a.x - a.point_b.x, a.point_a.y - a.point_b.y, (a.point_a.z ?? 0) - (a.point_b.z ?? 0)) },
  }));

  reg("measure_angle", "Measure angle (in radians) between two non-degenerate lines.", {
    line_a: reqId("Entity ID of the first line."),
    line_b: reqId("Entity ID of the second line."),
  }, (args) => {
    const [a, b] = [getEntity(session, args.line_a), getEntity(session, args.line_b)];
    if (a.type !== "line" || b.type !== "line") return { success: false, error: "measure_angle requires line entities" };
    const [ax, ay, bx, by] = [a.coords[2] - a.coords[0], a.coords[3] - a.coords[1], b.coords[2] - b.coords[0], b.coords[3] - b.coords[1]];
    const [magA, magB] = [Math.hypot(ax, ay), Math.hypot(bx, by)];
    if (magA <= 1e-12 || magB <= 1e-12) return { success: false, error: "Cannot measure angle for a zero-length line" };
    return { success: true, data: { angle: Math.acos(Math.max(-1, Math.min(1, (ax * bx + ay * by) / (magA * magB)))) } };
  });

  reg(
    "measure_area", "Measure planar area from a closed 2D entity or polygon points.",
    {
      entity_id: z.string().optional().describe("Entity ID of a closed 2D entity to measure (alternative to points)."),
      points: z.array(createPointSchema("Polygon vertex ({x, y}).")).optional().describe("Ordered polygon vertices ({x, y}) to measure area (alternative to entity_id)."),
    },
    (args) => {
      if (args.points) {
        if (args.points.length < 3) return { success: false, error: "At least 3 points are required to measure planar area" };
        return { success: true, data: { area: shoelaceArea(args.points.flatMap((p) => [p.x, p.y])) } };
      }
      if (!args.entity_id) return { success: false, error: "entity_id or points is required" };
      return { success: true, data: { area: planarArea(getEntity(session, args.entity_id)) } };
    },
  );

  reg("measure_perimeter", "Measure perimeter or curve length for a 2D entity.", { entity_id: reqId("Entity ID of the 2D entity to measure.") }, (args) => {
    const entity = getEntity(session, args.entity_id);
    if (is3dEntity(entity)) {
      return { success: false, error: `measure_perimeter requires a 2D entity, got 3D "${entity.type}". Use measure_surface_area or get_edge_list for 3D solids.` };
    }
    return { success: true, data: { perimeter: getCurveLengthValue(entity) } };
  });

  const solidMeasures: Array<[string, string, (e: Entity3D) => number | [number, number, number]]> = [
    ["measure_volume", "Measure solid volume (mm³).", getVolume],
    ["measure_surface_area", "Measure solid surface area (mm²).", getSurfaceArea],
    ["measure_centroid", "Measure solid centroid (mm).", getCentroid],
  ];
  for (const [name, desc, getter] of solidMeasures) {
    reg(name, desc, {
      solid_id: reqId("Entity ID of the 3D solid to measure."),
    }, (a) => ({
      success: true, data: { value: getter(getSolid(session, a.solid_id, name)) },
    }));
  }

  reg(
    "measure_moment_of_inertia",
    "Measure centroidal moment of inertia tensor (SI kg·m²) using material density and exact/OCCT solid geometry, with optional axis projection.",
    {
      solid_id: reqId("Entity ID of the 3D solid."),
      axis: z.array(z.number()).length(3).optional().describe("Optional 3D axis vector [x, y, z] for scalar inertia projection."),
    },
    (args) => {
      const entity = getSolid(session, args.solid_id, "measure_moment_of_inertia");
      const matInfo = resolveMaterialInfo(entity);
      const t = getInertiaTensorSI(entity, matInfo.densityKgM3);
      const len = args.axis ? Math.hypot(args.axis[0], args.axis[1], args.axis[2]) : 0;
      const extra = args.axis
        ? { axis_inertia: projectInertiaTensor(t, args.axis), axis: [args.axis[0] / len, args.axis[1] / len, args.axis[2] / len] }
        : {};
      return {
        success: true, warnings: matInfo.warning ? [matInfo.warning] : undefined,
        data: { value: { Ix: t.Ixx, Iy: t.Iyy, Iz: t.Izz, Ixy: t.Ixy, Ixz: t.Ixz, Iyz: t.Iyz, units: "kg·m²", densityKgM3: matInfo.densityKgM3, ...extra } },
      };
    },
  );

  reg("measure_bounding_box", "Measure the combined bounding box of entities.", {
    entity_ids: z.array(z.string()).min(1).describe("Entity IDs to include in the combined bounding box."),
  }, (args) => {
    const boxes = args.entity_ids.map((id) => getBoundingBox3D(getEntity(session, id)));
    const min = [0, 1, 2].map((i) => Math.min(...boxes.map((b) => b.min[i]))) as [number, number, number];
    const max = [0, 1, 2].map((i) => Math.max(...boxes.map((b) => b.max[i]))) as [number, number, number];
    return { success: true, data: { min, max } };
  });

  reg(
    "measure_minimum_distance",
    "Measure exact minimum surface distance between two solids using OCCT BRepExtrema / exact analytical geometry.",
    {
      solid_a: reqId("Entity or component ID of the first solid."),
      solid_b: reqId("Entity or component ID of the second solid."),
    },
    async (a) => ({ success: true, data: { distance: (await resolvePairDistance(a.solid_a, a.solid_b, "Entity or component")).distance } }),
  );

  reg(
    "check_interference",
    "Check component interference in an assembly using exact Sphere/OBB SAT and OCCT BRepExtrema. Supports pagination via limit and offset (default 200, max 1000).",
    {
      assembly_id: reqId("Assembly ID to check for component interference."),
      tolerance: z.number().optional().describe("Optional clearance tolerance in millimetres (default 0)."),
      ...createPaginationSchema(),
    },
    async (args) => {
      const collisions = await listAssemblyCollisionsAsync(session, args.assembly_id, args.tolerance ?? 0);
      const page = paginateItems(collisions, { limit: args.limit, offset: args.offset });
      return {
        success: true,
        data: {
          collisions: page.items,
          count: page.count,
          total_count: page.total_count,
          offset: page.offset,
          limit: page.limit,
          has_more: page.has_more,
        },
      };
    },
  );

  reg(
    "check_clearance",
    "Check if exact minimum distance meets a clearance threshold. Accepts entity IDs or assembly component IDs; use assembly_id to scope component lookup.",
    {
      component_a: reqId("First entity or assembly component ID."),
      component_b: reqId("Second entity or assembly component ID."),
      assembly_id: z.string().min(1).optional().describe("Optional assembly ID scoping component ID lookup."),
      min_clearance: z.number().nonnegative().describe("Minimum required clearance distance in millimetres."),
    },
    async (a) => {
      const { distance: clearance, left, right } = await resolvePairDistance(a.component_a, a.component_b, "Component or entity", a.assembly_id);
      return { success: true, data: { clearance, ok: clearance >= a.min_clearance, source_a: left.type, source_b: right.type } };
    },
  );

  reg(
    "set_material",
    "Attach material metadata to a solid. Clears previous material density when switching to an unknown material unless density_kg_m3 is supplied.",
    {
      solid_id: reqId("Entity ID of the solid to assign material metadata."),
      material_name: reqId("Material name (e.g., steel, aluminum, titanium, or custom name)."),
      density_kg_m3: z.number().positive().optional().describe("Optional custom material density in kg/m³."),
    },
    (args) => {
      const entity = getEntity(session, args.solid_id);
      const applied = applyMaterialProperties(entity.properties, args.material_name, args.density_kg_m3);
      session.sceneGraph.replaceEntity({ ...entity, properties: applied.properties });
      return {
        success: true, entity_ids: [args.solid_id],
        warnings: applied.warning ? [applied.warning] : undefined,
        data: {
          material: applied.properties.material, materialId: applied.properties.materialId ?? null,
          densityKgM3: applied.densityKgM3 ?? null, known: applied.known,
          ...(applied.warning ? { warning: applied.warning } : {}),
        },
      };
    },
  );

  reg(
    "get_mass_properties",
    "Return SI mass properties (mass in kg, volume in mm³/m³, centroid in mm, centroidal inertia tensor in kg·m²).",
    { solid_id: reqId("Entity ID of the 3D solid.") },
    (args) => {
      const data = getMassPropertiesData(getSolid(session, args.solid_id, "get_mass_properties"));
      return { success: true, warnings: data.warning ? [data.warning] : undefined, data };
    },
  );
}
