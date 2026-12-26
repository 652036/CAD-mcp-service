import { getParsedType, z } from "zod";
import type { EntityType, SceneSnapshotV1 } from "../core/types.js";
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

const ENTITY_TYPES: readonly EntityType[] = [
  "point", "line", "circle", "arc", "ellipse", "rectangle", "polygon", "polyline", "spline",
  "box", "sphere", "cylinder", "cone", "torus", "prism", "revolution", "boolean_result",
  "text", "mtext", "leader", "multileader", "table", "dimension", "symbol", "viewport",
];

const VALID_ENTITY_TYPES: ReadonlySet<string> = new Set(ENTITY_TYPES);

type ValidatedEntityRecord = {
  id: string;
  type: EntityType;
  layer?: string;
  properties?: Record<string, unknown>;
  coords?: number[];
  closed?: boolean;
  [key: string]: unknown;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateEntitiesArray(val: unknown, ctx: z.RefinementCtx): void {
  if (!Array.isArray(val)) {
    ctx.addIssue({
      code: z.ZodIssueCode.invalid_type,
      expected: "array",
      received: getParsedType(val),
    });
    return;
  }

  for (let i = 0; i < val.length; i++) {
    const item = val[i];
    if (!isPlainObject(item)) {
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_type,
        expected: "object",
        received: getParsedType(item),
        path: [i],
      });
      continue;
    }

    let valid = true;

    if (typeof item.id !== "string") {
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_type,
        expected: "string",
        received: getParsedType(item.id),
        path: [i, "id"],
      });
      valid = false;
    }

    if (typeof item.type !== "string") {
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_type,
        expected: "string",
        received: getParsedType(item.type),
        path: [i, "type"],
      });
      valid = false;
    } else if (!VALID_ENTITY_TYPES.has(item.type)) {
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_enum_value,
        options: ENTITY_TYPES as unknown as (string | number)[],
        received: item.type,
        path: [i, "type"],
      });
      valid = false;
    }

    if (item.layer !== undefined && typeof item.layer !== "string") {
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_type,
        expected: "string",
        received: getParsedType(item.layer),
        path: [i, "layer"],
      });
      valid = false;
    }

    if (item.closed !== undefined && typeof item.closed !== "boolean") {
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_type,
        expected: "boolean",
        received: getParsedType(item.closed),
        path: [i, "closed"],
      });
      valid = false;
    }

    if (item.properties !== undefined && !isPlainObject(item.properties)) {
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_type,
        expected: "object",
        received: getParsedType(item.properties),
        path: [i, "properties"],
      });
      valid = false;
    }

    if (item.coords !== undefined) {
      if (!Array.isArray(item.coords)) {
        ctx.addIssue({
          code: z.ZodIssueCode.invalid_type,
          expected: "array",
          received: getParsedType(item.coords),
          path: [i, "coords"],
        });
        valid = false;
      } else {
        const coords = item.coords;
        for (let j = 0; j < coords.length; j++) {
          const coord = coords[j];
          if (typeof coord !== "number" || Number.isNaN(coord)) {
            ctx.addIssue({
              code: z.ZodIssueCode.invalid_type,
              expected: "number",
              received: getParsedType(coord),
              path: [i, "coords", j],
            });
            valid = false;
          }
        }
      }
    }

    if (valid && item.type === "table") {
      try {
        validateTableLayout(item.properties as Readonly<Record<string, unknown>> | undefined);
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

const entitiesArraySchema: z.ZodType<ValidatedEntityRecord[]> = z
  .unknown()
  .superRefine(validateEntitiesArray) as z.ZodType<ValidatedEntityRecord[]>;

const layerSchema = z.object({ name: str, color: optStr, visible: z.boolean(), locked: z.boolean() }).strict();
const crsSchema = z.object({ code: optStr, name: optStr, wkt: optStr, units: optStr }).strict();
const originSchema = z.object({ x: num, y: num, z: num.optional() }).strict();
const extentSchema = z.object({ minX: num, minY: num, maxX: num, maxY: num }).strict();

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
