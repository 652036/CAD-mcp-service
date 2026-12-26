import { z } from "zod";
import type { SceneSnapshotV1 } from "../core/types.js";
import type { CadProjectFileV1, CadSessionSnapshotWithRastersV1 } from "./format.js";
import { safeJsonParse } from "../utils/common.js";
import { validateTableLayout } from "../utils/tableLimits.js";

const str = z.string();
const optStr = str.optional();
const num = z.number();
const strArr = z.array(str);
const rec = z.record(str, z.unknown());
const vec2 = z.tuple([num, num]);
const vec3 = z.tuple([num, num, num]);

const ENTITY_TYPES = [
  "point", "line", "circle", "arc", "ellipse", "rectangle", "polygon", "polyline", "spline",
  "box", "sphere", "cylinder", "cone", "torus", "prism", "revolution", "boolean_result",
  "text", "mtext", "leader", "multileader", "table", "dimension", "symbol", "viewport",
] as const;

type SupportedEntityType = (typeof ENTITY_TYPES)[number];

const VALID_ENTITY_TYPES: ReadonlySet<string> = new Set<string>(ENTITY_TYPES);

type ValidatedEntity = {
  id: string;
  type: SupportedEntityType;
  layer?: string;
  properties?: Record<string, unknown>;
  coords?: number[];
  closed?: boolean;
  [key: string]: unknown;
};

const layerSchema = z.object({ name: str, color: optStr, visible: z.boolean(), locked: z.boolean() }).strict();
const crsSchema = z.object({ code: optStr, name: optStr, wkt: optStr, units: optStr }).strict();
const originSchema = z.object({ x: num, y: num, z: num.optional() }).strict();
const extentSchema = z.object({ minX: num, minY: num, maxX: num, maxY: num }).strict();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateEntitiesArray(value: unknown, ctx: z.RefinementCtx): void {
  if (!Array.isArray(value)) {
    ctx.addIssue({
      code: z.ZodIssueCode.invalid_type,
      expected: "array",
      received: z.getParsedType(value),
    });
    return;
  }

  for (let i = 0; i < value.length; i++) {
    const entity = value[i];
    if (!isPlainRecord(entity)) {
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_type,
        expected: "object",
        received: z.getParsedType(entity),
        path: [i],
      });
      continue;
    }

    let entityHasError = false;

    if (typeof entity.id !== "string") {
      entityHasError = true;
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_type,
        expected: "string",
        received: z.getParsedType(entity.id),
        path: [i, "id"],
      });
    }

    if (typeof entity.type !== "string") {
      entityHasError = true;
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_type,
        expected: "string",
        received: z.getParsedType(entity.type),
        path: [i, "type"],
      });
    } else if (!VALID_ENTITY_TYPES.has(entity.type)) {
      entityHasError = true;
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_enum_value,
        options: ENTITY_TYPES as unknown as [string, ...string[]],
        received: entity.type,
        path: [i, "type"],
      });
    }

    if (entity.layer !== undefined && typeof entity.layer !== "string") {
      entityHasError = true;
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_type,
        expected: "string",
        received: z.getParsedType(entity.layer),
        path: [i, "layer"],
      });
    }

    if (entity.closed !== undefined && typeof entity.closed !== "boolean") {
      entityHasError = true;
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_type,
        expected: "boolean",
        received: z.getParsedType(entity.closed),
        path: [i, "closed"],
      });
    }

    if (entity.properties !== undefined && !isPlainRecord(entity.properties)) {
      entityHasError = true;
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_type,
        expected: "object",
        received: z.getParsedType(entity.properties),
        path: [i, "properties"],
      });
    }

    if (entity.coords !== undefined) {
      if (!Array.isArray(entity.coords)) {
        entityHasError = true;
        ctx.addIssue({
          code: z.ZodIssueCode.invalid_type,
          expected: "array",
          received: z.getParsedType(entity.coords),
          path: [i, "coords"],
        });
      } else {
        const coords = entity.coords;
        for (let j = 0; j < coords.length; j++) {
          const v = coords[j];
          if (typeof v !== "number" || Number.isNaN(v)) {
            entityHasError = true;
            ctx.addIssue({
              code: z.ZodIssueCode.invalid_type,
              expected: "number",
              received: z.getParsedType(v),
              path: [i, "coords", j],
            });
          }
        }
      }
    }

    if (!entityHasError && entity.type === "table") {
      try {
        validateTableLayout(entity.properties as Record<string, unknown> | undefined);
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, "properties"],
          message: err instanceof Error ? err.message : "Invalid table properties",
        });
      }
    }
  }
}

const entitiesArraySchema = z
  .custom<ValidatedEntity[]>(() => true)
  .superRefine(validateEntitiesArray);

export const sceneSnapshotV1Schema = z.object({
  version: z.literal(1),
  projectName: str,
  updatedAt: str,
  crs: crsSchema.optional(),
  origin: originSchema.optional(),
  extent: extentSchema.optional(),
  drawingScale: num.positive().optional(),
  layers: z.array(layerSchema),
  entities: entitiesArraySchema,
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
    entityTemplates: entitiesArraySchema.optional(),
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

const drawingStateSchema = z.object({
  drawings: z.array(z.object({
    id: str, name: str, template: optStr, sheetSize: optStr,
    layoutOptions: rec.optional(), exportOptions: rec.optional(),
    views: z.array(z.object({ id: str, sourceId: str, viewType: str, scale: num, position: vec2, options: rec.optional() })),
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
  snapshot: z.union([cadSessionSnapshotV1Schema, sceneSnapshotV1Schema]),
});

export function parseProjectFileJson(text: string): CadProjectFileV1 {
  const parsed = cadProjectFileV1Schema.parse(safeJsonParse(text));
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
