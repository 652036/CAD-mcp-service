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
  snapshot: z.union([sceneSnapshotV1Schema, cadSessionSnapshotV1Schema]),
});

const ENTITY_TYPES = new Set<string>(entityTypeSchema.options);
const LAYER_KEYS = new Set(["name", "color", "visible", "locked"]);
const CRS_KEYS = new Set(["code", "name", "wkt", "units"]);
const ORIGIN_KEYS = new Set(["x", "y", "z"]);
const EXTENT_KEYS = new Set(["minX", "minY", "maxX", "maxY"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new Error(`Invalid project file: expected object at ${path}`);
  return value;
}

function assertString(value: unknown, path: string): void {
  if (typeof value !== "string") throw new Error(`Invalid project file: expected string at ${path}`);
}

function assertOptionalString(value: unknown, path: string): void {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`Invalid project file: expected string at ${path}`);
  }
}

function assertFiniteNumber(value: unknown, path: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid project file: expected finite number at ${path}`);
  }
}

function assertOptionalFiniteNumber(value: unknown, path: string): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
    throw new Error(`Invalid project file: expected finite number at ${path}`);
  }
}

function assertBoolean(value: unknown, path: string): void {
  if (typeof value !== "boolean") throw new Error(`Invalid project file: expected boolean at ${path}`);
}

function assertOptionalBoolean(value: unknown, path: string): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error(`Invalid project file: expected boolean at ${path}`);
  }
}

function assertStringArray(value: unknown, path: string): void {
  if (!Array.isArray(value)) throw new Error(`Invalid project file: expected array at ${path}`);
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "string") {
      throw new Error(`Invalid project file: expected string at ${path}[${i}]`);
    }
  }
}

function assertOptionalRecord(value: unknown, path: string): void {
  if (value !== undefined && !isPlainRecord(value)) {
    throw new Error(`Invalid project file: expected object at ${path}`);
  }
}

function assertFiniteNumberTuple(value: unknown, length: number, path: string): void {
  if (!Array.isArray(value) || value.length !== length) {
    throw new Error(`Invalid project file: expected ${length}-number tuple at ${path}`);
  }
  for (let i = 0; i < length; i++) {
    assertFiniteNumber(value[i], `${path}[${i}]`);
  }
}

function assertStrictKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && !allowed.has(key)) {
      throw new Error(`Invalid project file: unrecognized key "${key}" at ${path}`);
    }
  }
}

function validateExtent(value: unknown, path: string): void {
  const obj = assertRecord(value, path);
  assertStrictKeys(obj, EXTENT_KEYS, path);
  assertFiniteNumber(obj.minX, `${path}.minX`);
  assertFiniteNumber(obj.minY, `${path}.minY`);
  assertFiniteNumber(obj.maxX, `${path}.maxX`);
  assertFiniteNumber(obj.maxY, `${path}.maxY`);
}

function validateEntity(value: unknown, path: string): void {
  const entity = assertRecord(value, path);
  assertString(entity.id, `${path}.id`);
  if (typeof entity.type !== "string" || !ENTITY_TYPES.has(entity.type)) {
    throw new Error(`Invalid project file: invalid entity type at ${path}.type`);
  }
  assertOptionalString(entity.layer, `${path}.layer`);
  assertOptionalRecord(entity.properties, `${path}.properties`);
  if (entity.coords !== undefined) {
    if (!Array.isArray(entity.coords)) {
      throw new Error(`Invalid project file: expected array at ${path}.coords`);
    }
    for (let i = 0; i < entity.coords.length; i++) {
      assertFiniteNumber(entity.coords[i], `${path}.coords[${i}]`);
    }
  }
  assertOptionalBoolean(entity.closed, `${path}.closed`);
  if (entity.type === "table") {
    validateTableLayout(entity.properties as Readonly<Record<string, unknown>> | undefined);
  }
}

function validateSceneSnapshot(value: unknown, path: string): void {
  const scene = assertRecord(value, path);
  if (scene.version !== 1) throw new Error(`Invalid project file: expected version 1 at ${path}.version`);
  assertString(scene.projectName, `${path}.projectName`);
  assertString(scene.updatedAt, `${path}.updatedAt`);
  if (scene.crs !== undefined) {
    const crs = assertRecord(scene.crs, `${path}.crs`);
    assertStrictKeys(crs, CRS_KEYS, `${path}.crs`);
    assertOptionalString(crs.code, `${path}.crs.code`);
    assertOptionalString(crs.name, `${path}.crs.name`);
    assertOptionalString(crs.wkt, `${path}.crs.wkt`);
    assertOptionalString(crs.units, `${path}.crs.units`);
  }
  if (scene.origin !== undefined) {
    const origin = assertRecord(scene.origin, `${path}.origin`);
    assertStrictKeys(origin, ORIGIN_KEYS, `${path}.origin`);
    assertFiniteNumber(origin.x, `${path}.origin.x`);
    assertFiniteNumber(origin.y, `${path}.origin.y`);
    assertOptionalFiniteNumber(origin.z, `${path}.origin.z`);
  }
  if (scene.extent !== undefined) {
    validateExtent(scene.extent, `${path}.extent`);
  }
  if (scene.drawingScale !== undefined) {
    assertFiniteNumber(scene.drawingScale, `${path}.drawingScale`);
    if ((scene.drawingScale as number) <= 0) {
      throw new Error(`Invalid project file: expected positive number at ${path}.drawingScale`);
    }
  }
  if (!Array.isArray(scene.layers)) throw new Error(`Invalid project file: expected array at ${path}.layers`);
  for (let i = 0; i < scene.layers.length; i++) {
    const lp = `${path}.layers[${i}]`;
    const layer = assertRecord(scene.layers[i], lp);
    assertStrictKeys(layer, LAYER_KEYS, lp);
    assertString(layer.name, `${lp}.name`);
    assertOptionalString(layer.color, `${lp}.color`);
    assertBoolean(layer.visible, `${lp}.visible`);
    assertBoolean(layer.locked, `${lp}.locked`);
  }
  if (!Array.isArray(scene.entities)) throw new Error(`Invalid project file: expected array at ${path}.entities`);
  for (let i = 0; i < scene.entities.length; i++) {
    validateEntity(scene.entities[i], `${path}.entities[${i}]`);
  }
}

function validateSessionSnapshot(snapshot: Record<string, unknown>, path: string): void {
  if (snapshot.version !== 1) throw new Error(`Invalid project file: expected version 1 at ${path}.version`);
  validateSceneSnapshot(snapshot.scene, `${path}.scene`);

  const parametrics = assertRecord(snapshot.parametrics, `${path}.parametrics`);
  if (!Array.isArray(parametrics.parameters)) {
    throw new Error(`Invalid project file: expected array at ${path}.parametrics.parameters`);
  }
  for (let i = 0; i < parametrics.parameters.length; i++) {
    const pp = `${path}.parametrics.parameters[${i}]`;
    const param = assertRecord(parametrics.parameters[i], pp);
    assertString(param.name, `${pp}.name`);
    const v = param.value;
    if (typeof v !== "string" && typeof v !== "boolean" && (typeof v !== "number" || !Number.isFinite(v))) {
      throw new Error(`Invalid project file: expected finite number, string, or boolean at ${pp}.value`);
    }
    assertOptionalString(param.unit, `${pp}.unit`);
    assertOptionalString(param.expression, `${pp}.expression`);
    assertString(param.updatedAt, `${pp}.updatedAt`);
  }
  if (!Array.isArray(parametrics.constraints)) {
    throw new Error(`Invalid project file: expected array at ${path}.parametrics.constraints`);
  }
  for (let i = 0; i < parametrics.constraints.length; i++) {
    const cp = `${path}.parametrics.constraints[${i}]`;
    const c = assertRecord(parametrics.constraints[i], cp);
    assertString(c.id, `${cp}.id`);
    assertString(c.type, `${cp}.type`);
    assertStringArray(c.entities, `${cp}.entities`);
    assertOptionalRecord(c.data, `${cp}.data`);
  }

  const organization = assertRecord(snapshot.organization, `${path}.organization`);
  if (!Array.isArray(organization.blocks)) {
    throw new Error(`Invalid project file: expected array at ${path}.organization.blocks`);
  }
  for (let i = 0; i < organization.blocks.length; i++) {
    const bp = `${path}.organization.blocks[${i}]`;
    const b = assertRecord(organization.blocks[i], bp);
    assertString(b.name, `${bp}.name`);
    assertStringArray(b.entities, `${bp}.entities`);
    if (b.entityTemplates !== undefined) {
      if (!Array.isArray(b.entityTemplates)) {
        throw new Error(`Invalid project file: expected array at ${bp}.entityTemplates`);
      }
      for (let j = 0; j < b.entityTemplates.length; j++) {
        validateEntity(b.entityTemplates[j], `${bp}.entityTemplates[${j}]`);
      }
    }
    const basePoint = assertRecord(b.basePoint, `${bp}.basePoint`);
    assertFiniteNumber(basePoint.x, `${bp}.basePoint.x`);
    assertFiniteNumber(basePoint.y, `${bp}.basePoint.y`);
    assertOptionalFiniteNumber(basePoint.z, `${bp}.basePoint.z`);
    if (b.attributes !== undefined) {
      if (!Array.isArray(b.attributes)) {
        throw new Error(`Invalid project file: expected array at ${bp}.attributes`);
      }
      for (let j = 0; j < b.attributes.length; j++) {
        const ap = `${bp}.attributes[${j}]`;
        const attr = assertRecord(b.attributes[j], ap);
        assertString(attr.tag, `${ap}.tag`);
        assertString(attr.prompt, `${ap}.prompt`);
        assertString(attr.defaultValue, `${ap}.defaultValue`);
      }
    }
  }
  if (!Array.isArray(organization.groups)) {
    throw new Error(`Invalid project file: expected array at ${path}.organization.groups`);
  }
  for (let i = 0; i < organization.groups.length; i++) {
    const gp = `${path}.organization.groups[${i}]`;
    const g = assertRecord(organization.groups[i], gp);
    assertString(g.id, `${gp}.id`);
    assertOptionalString(g.name, `${gp}.name`);
    assertStringArray(g.entityIds, `${gp}.entityIds`);
  }

  const assembliesState = assertRecord(snapshot.assemblies, `${path}.assemblies`);
  if (!Array.isArray(assembliesState.assemblies)) {
    throw new Error(`Invalid project file: expected array at ${path}.assemblies.assemblies`);
  }
  for (let i = 0; i < assembliesState.assemblies.length; i++) {
    const ap = `${path}.assemblies.assemblies[${i}]`;
    const asm = assertRecord(assembliesState.assemblies[i], ap);
    assertString(asm.id, `${ap}.id`);
    assertString(asm.name, `${ap}.name`);
    if (!Array.isArray(asm.components)) throw new Error(`Invalid project file: expected array at ${ap}.components`);
    for (let j = 0; j < asm.components.length; j++) {
      const cp = `${ap}.components[${j}]`;
      const comp = assertRecord(asm.components[j], cp);
      assertString(comp.id, `${cp}.id`);
      assertString(comp.ref, `${cp}.ref`);
      assertFiniteNumberTuple(comp.position, 3, `${cp}.position`);
      assertFiniteNumberTuple(comp.rotation, 3, `${cp}.rotation`);
      assertOptionalBoolean(comp.flexible, `${cp}.flexible`);
    }
    if (!Array.isArray(asm.mates)) throw new Error(`Invalid project file: expected array at ${ap}.mates`);
    for (let j = 0; j < asm.mates.length; j++) {
      const mp = `${ap}.mates[${j}]`;
      const mate = assertRecord(asm.mates[j], mp);
      assertString(mate.id, `${mp}.id`);
      assertString(mate.type, `${mp}.type`);
      assertString(mate.a, `${mp}.a`);
      assertString(mate.b, `${mp}.b`);
      assertOptionalFiniteNumber(mate.value, `${mp}.value`);
    }
    if (!Array.isArray(asm.explodedViews)) {
      throw new Error(`Invalid project file: expected array at ${ap}.explodedViews`);
    }
    for (let j = 0; j < asm.explodedViews.length; j++) {
      const ep = `${ap}.explodedViews[${j}]`;
      const ev = assertRecord(asm.explodedViews[j], ep);
      assertString(ev.id, `${ep}.id`);
      assertString(ev.name, `${ep}.name`);
      if (!Array.isArray(ev.steps)) throw new Error(`Invalid project file: expected array at ${ep}.steps`);
      for (let k = 0; k < ev.steps.length; k++) {
        const sp = `${ep}.steps[${k}]`;
        const step = assertRecord(ev.steps[k], sp);
        assertStringArray(step.componentIds, `${sp}.componentIds`);
        assertFiniteNumberTuple(step.direction, 3, `${sp}.direction`);
        assertFiniteNumber(step.distance, `${sp}.distance`);
      }
    }
  }

  const drawingsState = assertRecord(snapshot.drawings, `${path}.drawings`);
  if (!Array.isArray(drawingsState.drawings)) {
    throw new Error(`Invalid project file: expected array at ${path}.drawings.drawings`);
  }
  for (let i = 0; i < drawingsState.drawings.length; i++) {
    const dp = `${path}.drawings.drawings[${i}]`;
    const d = assertRecord(drawingsState.drawings[i], dp);
    assertString(d.id, `${dp}.id`);
    assertString(d.name, `${dp}.name`);
    assertOptionalString(d.template, `${dp}.template`);
    assertOptionalString(d.sheetSize, `${dp}.sheetSize`);
    assertOptionalRecord(d.layoutOptions, `${dp}.layoutOptions`);
    assertOptionalRecord(d.exportOptions, `${dp}.exportOptions`);
    if (!Array.isArray(d.views)) throw new Error(`Invalid project file: expected array at ${dp}.views`);
    for (let j = 0; j < d.views.length; j++) {
      const vp = `${dp}.views[${j}]`;
      const view = assertRecord(d.views[j], vp);
      assertString(view.id, `${vp}.id`);
      assertString(view.sourceId, `${vp}.sourceId`);
      assertString(view.viewType, `${vp}.viewType`);
      assertFiniteNumber(view.scale, `${vp}.scale`);
      assertFiniteNumberTuple(view.position, 2, `${vp}.position`);
      assertOptionalRecord(view.options, `${vp}.options`);
    }
    assertStringArray(d.annotations, `${dp}.annotations`);
  }

  if (snapshot.rasters !== undefined) {
    if (!Array.isArray(snapshot.rasters)) throw new Error(`Invalid project file: expected array at ${path}.rasters`);
    for (let i = 0; i < snapshot.rasters.length; i++) {
      const rp = `${path}.rasters[${i}]`;
      const r = assertRecord(snapshot.rasters[i], rp);
      assertString(r.id, `${rp}.id`);
      assertString(r.name, `${rp}.name`);
      assertString(r.path, `${rp}.path`);
      assertFiniteNumber(r.width, `${rp}.width`);
      assertFiniteNumber(r.height, `${rp}.height`);
      assertFiniteNumber(r.samplesPerPixel, `${rp}.samplesPerPixel`);
      assertOptionalFiniteNumber(r.bitsPerSample, `${rp}.bitsPerSample`);
      assertOptionalFiniteNumber(r.sampleFormat, `${rp}.sampleFormat`);
      validateExtent(r.bbox, `${rp}.bbox`);
      if (r.origin !== undefined) assertFiniteNumberTuple(r.origin, 2, `${rp}.origin`);
      if (r.resolution !== undefined) assertFiniteNumberTuple(r.resolution, 2, `${rp}.resolution`);
      if (r.crs !== undefined) {
        const crs = assertRecord(r.crs, `${rp}.crs`);
        assertOptionalString(crs.code, `${rp}.crs.code`);
        assertOptionalFiniteNumber(crs.epsg, `${rp}.crs.epsg`);
        assertOptionalString(crs.description, `${rp}.crs.description`);
      }
      assertBoolean(r.visible, `${rp}.visible`);
      assertString(r.attachedAt, `${rp}.attachedAt`);
    }
  }
}

export function validateProjectFile(file: unknown): CadProjectFileV1 {
  const root = assertRecord(file, "root");
  if (root.format !== "cad-mcp-project") {
    throw new Error('Invalid project file: expected format "cad-mcp-project"');
  }
  if (root.formatVersion !== 1) {
    throw new Error("Invalid project file: expected formatVersion 1");
  }
  assertString(root.savedAt, "savedAt");
  const snapshot = assertRecord(root.snapshot, "snapshot");
  if ("scene" in snapshot && snapshot.scene !== undefined) {
    validateSessionSnapshot(snapshot, "snapshot");
  } else {
    validateSceneSnapshot(snapshot, "snapshot");
  }
  return file as CadProjectFileV1;
}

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
