import { z } from "zod";
import type { SceneSnapshotV1 } from "../core/types.js";
import type { CadProjectFileV1, CadSessionSnapshotWithRastersV1 } from "./format.js";
import { validateTableLayout } from "../utils/tableLimits.js";

const str = z.string();
const optStr = str.optional();
const num = z.number();
const strArr = z.array(str);
const rec = z.record(str, z.unknown());
const vec2 = z.tuple([num, num]);
const vec3 = z.tuple([num, num, num]);

const entityTypeSchema = z.enum([
  "point", "line", "circle", "arc", "ellipse", "rectangle", "polygon", "polyline", "spline",
  "box", "sphere", "cylinder", "cone", "torus", "prism", "revolution", "boolean_result",
  "text", "mtext", "leader", "multileader", "table", "dimension", "symbol", "viewport",
]);

const layerSchema = z.object({ name: str, color: optStr, visible: z.boolean(), locked: z.boolean() }).strict();
const crsSchema = z.object({ code: optStr, name: optStr, wkt: optStr, units: optStr }).strict();
const originSchema = z.object({ x: num, y: num, z: num.optional() }).strict();
const extentSchema = z.object({ minX: num, minY: num, maxX: num, maxY: num }).strict();

const entitySchema = z.object({
  id: str, type: entityTypeSchema, layer: optStr,
  properties: rec.optional(), coords: z.array(num).optional(), closed: z.boolean().optional(),
}).passthrough().superRefine((entity, ctx) => {
  if (entity.type !== "table") return;
  try {
    validateTableLayout(entity.properties);
  } catch (err) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["properties"],
      message: err instanceof Error ? err.message : "Invalid table properties",
    });
  }
});

export const sceneSnapshotV1Schema = z.object({
  version: z.literal(1),
  projectName: str,
  updatedAt: str,
  crs: crsSchema.optional(),
  origin: originSchema.optional(),
  extent: extentSchema.optional(),
  drawingScale: num.positive().optional(),
  layers: z.array(layerSchema),
  entities: z.array(entitySchema),
});

const parametricStateSchema = z.object({
  parameters: z.array(z.object({
    name: str, value: z.union([num, str, z.boolean()]), unit: optStr, expression: optStr, updatedAt: str,
  })),
  constraints: z.array(z.object({ id: str, type: str, entities: strArr, data: rec.optional() })),
});

const organizationStateSchema = z.object({
  blocks: z.array(z.object({
    name: str,
    entities: strArr,
    entityTemplates: z.array(entitySchema).optional(),
    basePoint: z.object({ x: num, y: num, z: num.optional() }),
    attributes: z.array(z.object({ tag: str, prompt: str, defaultValue: str })).optional(),
  })),
  groups: z.array(z.object({ id: str, name: optStr, entityIds: strArr })),
});

const assemblyStateSchema = z.object({
  assemblies: z.array(z.object({
    id: str, name: str,
    components: z.array(z.object({ id: str, ref: str, position: vec3, rotation: vec3, flexible: z.boolean().optional() })),
    mates: z.array(z.object({ id: str, type: str, a: str, b: str, value: num.optional() })),
    explodedViews: z.array(z.object({
      id: str, name: str,
      steps: z.array(z.object({ componentIds: strArr, direction: vec3, distance: num })),
    })),
  })),
});

const stripLegacyViewOptions = (options?: Record<string, unknown>): Record<string, unknown> | undefined => {
  if (!options) return undefined;
  if (!("sourceCoordsSignature" in options) && !("projectedPreview" in options)) return options;
  const { sourceCoordsSignature: _s, projectedPreview: _p, ...rest } = options;
  return rest;
};

const drawingStateSchema = z.object({
  drawings: z.array(z.object({
    id: str, name: str, template: optStr, sheetSize: optStr,
    layoutOptions: rec.optional(), exportOptions: rec.optional(),
    views: z.array(z.object({
      id: str, sourceId: str, viewType: str, scale: num, position: vec2,
      options: rec.optional().transform(stripLegacyViewOptions),
    })),
    annotations: strArr,
  })),
});

const rasterLayerMetadataSchema = z.object({
  id: str, name: str, path: str, width: num, height: num, samplesPerPixel: num,
  bitsPerSample: num.optional(), sampleFormat: num.optional(),
  bbox: extentSchema, origin: vec2.optional(), resolution: vec2.optional(),
  crs: z.object({ code: optStr, epsg: num.optional(), description: optStr }).optional(),
  visible: z.boolean(), attachedAt: str,
});

export const cadSessionSnapshotV1Schema = z.object({
  version: z.literal(1),
  scene: sceneSnapshotV1Schema,
  parametrics: parametricStateSchema,
  organization: organizationStateSchema,
  assemblies: assemblyStateSchema,
  drawings: drawingStateSchema,
  rasters: z.array(rasterLayerMetadataSchema).optional(),
});

export const cadProjectFileV1Schema = z.object({
  format: z.literal("cad-mcp-project"),
  formatVersion: z.literal(1),
  savedAt: str,
  snapshot: z.union([sceneSnapshotV1Schema, cadSessionSnapshotV1Schema]),
});

export function parseProjectFileJson(text: string): CadProjectFileV1 {
  const parsed = cadProjectFileV1Schema.parse(JSON.parse(text));
  return { ...parsed, snapshot: parsed.snapshot as SceneSnapshotV1 | CadSessionSnapshotWithRastersV1 };
}

export function createProjectFile(
  snapshot: SceneSnapshotV1 | CadSessionSnapshotWithRastersV1,
  savedAt?: Date,
): CadProjectFileV1 {
  return {
    format: "cad-mcp-project",
    formatVersion: 1,
    savedAt: (savedAt ?? new Date()).toISOString(),
    snapshot,
  };
}

export function serializeProjectFile(
  snapshot: SceneSnapshotV1 | CadSessionSnapshotWithRastersV1,
  savedAt?: Date,
): string {
  return JSON.stringify(createProjectFile(snapshot, savedAt));
}
