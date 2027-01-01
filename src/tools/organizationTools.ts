import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { BlockDefinitionWithTemplates } from "../core/OrganizationManager.js";
import type { SceneGraph } from "../core/SceneGraph.js";
import type { Entity, Entity2D, NewEntity, NewEntity2D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { assertLayerUnlocked, capEntityIds, createPaginationSchema, createPoint3dSchema, createPointSchema, DEFAULT_ENTITY_IDS_LIMIT, DEFAULT_LAYER, isUnsafePropertyKey, paginateItems, toolError } from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { sanitizeEntitiesForMcp } from "../utils/mcpEntitySerializer.js";
import { mcpJson, type ToolPayload } from "./mcpJson.js";
import { rotateEntity2D, translateEntity2D } from "./modify2dTools.js";

const reqId = (desc: string) => z.string().min(1).describe(desc);

function scaleEntity2DOrigin(entity: Entity2D, s: number): NewEntity2D {
  const { id: _id, ...base } = entity;
  if (s === 1) return { ...base, coords: [...entity.coords] } as NewEntity2D;
  const props = entity.properties ? { ...entity.properties } : undefined;
  const c = entity.coords;
  switch (entity.type) {
    case "point": case "line": case "polygon": case "polyline": case "spline":
      return { ...base, coords: c.map((v) => v * s) } as NewEntity2D;
    case "circle": return { ...base, coords: [c[0] * s, c[1] * s, c[2] * s] } as NewEntity2D;
    case "arc": return { ...base, coords: [c[0] * s, c[1] * s, c[2] * s, c[3], c[4]] } as NewEntity2D;
    case "ellipse": return { ...base, coords: [c[0] * s, c[1] * s, c[2] * s, c[3] * s, c[4] ?? 0] } as NewEntity2D;
    case "rectangle":
      if (props && typeof props.cornerRadius === "number") props.cornerRadius *= s;
      return { ...base, coords: [c[0] * s, c[1] * s, c[2] * s, c[3] * s], properties: props } as NewEntity2D;
    default:
      if (props && typeof props.height === "number") props.height *= s;
      return { ...base, coords: c.map((v) => v * s), properties: props } as NewEntity2D;
  }
}

function cloneEntityForBlockInsert(
  entity: Entity, basePoint: { x: number; y: number; z?: number }, position: { x: number; y: number },
  scaleValue: number, rotation: number, blockName: string, attributeValues?: Record<string, string>,
): NewEntity {
  const extraProps: Record<string, unknown> = {
    blockName,
    ...(attributeValues && Object.keys(attributeValues).length > 0 ? { blockAttributes: { ...attributeValues } } : {}),
  };
  if (!is2dEntity(entity)) {
    const { id: _id, ...rest } = entity;
    return {
      ...rest, coords: [...entity.coords],
      properties: { ...(entity.properties ?? {}), ...extraProps, insertedAt: position, scale: scaleValue, rotation },
    } as NewEntity;
  }
  let next: NewEntity2D = translateEntity2D(entity, -basePoint.x, -basePoint.y);
  if (scaleValue !== 1) next = scaleEntity2DOrigin({ ...next, id: entity.id } as Entity2D, scaleValue);
  if (rotation !== 0) next = rotateEntity2D({ ...next, id: entity.id } as Entity2D, { x: 0, y: 0 }, rotation);
  next = translateEntity2D({ ...next, id: entity.id } as Entity2D, position.x, position.y);
  return { ...next, properties: { ...(next.properties ?? {}), ...extraProps } } as NewEntity;
}

function resolveEntities(sceneGraph: SceneGraph, ids: readonly string[]): Entity[] {
  return ids.map((id) => {
    const entity = sceneGraph.getEntity(id);
    if (!entity) throw new Error(`Entity not found: ${id}`);
    return entity;
  });
}

export function summarizeBlockDefinition(
  block: BlockDefinitionWithTemplates,
  includeTemplates = false,
): Record<string, unknown> {
  const { entityTemplates, entities, ...rest } = block;
  const entityCount = entities.length;
  const entitiesTruncated = entityCount > DEFAULT_ENTITY_IDS_LIMIT;
  const cappedEntities = entitiesTruncated ? entities.slice(0, DEFAULT_ENTITY_IDS_LIMIT) : [...entities];
  const templateCount = entityTemplates?.length ?? entityCount;
  const summary: Record<string, unknown> = {
    ...rest,
    entities: cappedEntities,
    entity_count: entityCount,
    ...(entitiesTruncated ? { entities_truncated: true } : {}),
    template_count: templateCount,
  };
  if (includeTemplates && entityTemplates) {
    const templatesTruncated = entityTemplates.length > DEFAULT_ENTITY_IDS_LIMIT;
    const cappedTemplates = templatesTruncated
      ? entityTemplates.slice(0, DEFAULT_ENTITY_IDS_LIMIT)
      : entityTemplates;
    summary.entityTemplates = sanitizeEntitiesForMcp(cappedTemplates);
    if (templatesTruncated) summary.entity_templates_truncated = true;
  }
  return summary;
}

export const ORGANIZATION_TOOL_NAMES = [
  "create_block", "insert_block", "explode_block", "list_blocks",
  "edit_block", "define_attribute", "create_group", "ungroup", "select_group",
] as const;

export function registerOrganizationTools(server: McpServer, session: CadSession): void {
  const { sceneGraph, organizationManager: org } = session;
  const run = (fn: () => ToolPayload) => {
    try { return mcpJson(fn()); } catch (err) { return toolError(err); }
  };

  server.registerTool(
    "create_block",
    {
      description: "Create or update a block definition from existing entity ids, storing deep-cloned geometry templates relative to base_point. Omits entityTemplates by default; pass include_templates: true to embed template geometry.",
      inputSchema: {
        name: reqId("Unique block definition name."),
        entities: z.array(z.string().min(1)).min(1).describe("Entity IDs to include in the block definition."),
        base_point: createPoint3dSchema("Block insertion base point ({x, y, z?})."),
        include_templates: z
          .boolean()
          .optional()
          .describe("Include sanitized entityTemplates geometry array in the returned block summary (defaults to false; omit for compact summary with template_count)."),
      },
    },
    async ({ name, entities, base_point, include_templates }) => run(() => {
      const entityTemplates = resolveEntities(sceneGraph, entities);
      const block = org.createBlock({ name, entities: [...entities], entityTemplates, basePoint: base_point });
      return { success: true, data: { block: summarizeBlockDefinition(block, include_templates === true) } };
    }),
  );

  server.registerTool(
    "insert_block",
    {
      description: "Insert a block definition at position with optional scale, rotation (radians), and attribute value overrides.",
      inputSchema: {
        block_name: reqId("Name of the block definition to insert."),
        position: createPointSchema("2D insertion position ({x, y})."),
        scale: z.number().positive().optional().describe("Uniform scale factor (default 1)."),
        rotation: z.number().optional().describe("Rotation angle in radians (default 0)."),
        attributes: z.record(z.string(), z.string()).optional().describe("Optional attribute tag-to-value overrides."),
      },
    },
    async ({ block_name, position, scale = 1, rotation = 0, attributes }) => run(() => {
      const block = org.getBlock(block_name);
      if (!block) return { success: false, error: `Block not found: ${block_name}` };

      const templates: Entity[] = block.entityTemplates?.length
        ? block.entityTemplates
        : block.entities.map((id) => sceneGraph.getEntity(id)).filter((e): e is Entity => e !== undefined);
      if (templates.length === 0) return { success: false, error: `Block "${block_name}" has no insertable entities` };

      const resolvedAttributes: Record<string, string> = {};
      for (const attr of block.attributes ?? []) {
        if (isUnsafePropertyKey(attr.tag)) continue;
        const override = attributes && Object.prototype.hasOwnProperty.call(attributes, attr.tag) ? attributes[attr.tag] : undefined;
        resolvedAttributes[attr.tag] = override ?? attr.defaultValue;
      }
      for (const [k, v] of Object.entries(attributes ?? {})) {
        if (isUnsafePropertyKey(k)) {
          return { success: false, error: `Unsafe attribute key is not allowed: ${k}` };
        }
        if (!Object.prototype.hasOwnProperty.call(resolvedAttributes, k)) resolvedAttributes[k] = v;
      }

      const layers = sceneGraph.getLayers();
      const toAdd = templates.map((template) => {
        const targetLayer = template.layer && layers.has(template.layer) ? template.layer : DEFAULT_LAYER;
        assertLayerUnlocked(sceneGraph, targetLayer);
        return cloneEntityForBlockInsert(
          { ...template, layer: targetLayer },
          block.basePoint, position, scale, rotation, block_name, resolvedAttributes,
        );
      });
      const entityIds = toAdd.map((item) => sceneGraph.addEntity(item));
      const group = org.createGroup(entityIds, `block:${block_name}`);
      return {
        success: true,
        ...capEntityIds(entityIds),
        data: { group_id: group.id, block_name, entity_count: entityIds.length, attributes: resolvedAttributes },
      };
    }),
  );

  server.registerTool(
    "explode_block",
    {
      description: "Explode an inserted block instance group back into loose entities.",
      inputSchema: { instance_id: reqId("Group ID of the inserted block instance to explode.") },
    },
    async ({ instance_id }) => run(() => {
      const group = org.getGroup(instance_id);
      if (!group) return { success: false, error: `Block instance not found: ${instance_id}` };
      if (!group.name?.startsWith("block:")) return { success: false, error: `Group "${instance_id}" is not a block instance` };
      org.removeGroup(instance_id);
      return {
        success: true,
        ...capEntityIds(group.entityIds),
        data: { exploded: instance_id, entity_count: group.entityIds.length },
      };
    }),
  );

  server.registerTool(
    "list_blocks",
    {
      description: "List block definitions with pagination (default 200, max 1000). Omits entityTemplates by default and returns template_count; pass include_templates: true to embed full template geometry.",
      inputSchema: {
        ...createPaginationSchema(),
        include_templates: z
          .boolean()
          .optional()
          .describe("Include full entityTemplates geometry arrays for each block (defaults to false; omit for compact summaries with template_count)."),
      },
    },
    async ({ limit, offset, include_templates }) => {
      const page = paginateItems(org.listBlocks(), { limit, offset });
      const includeTemplates = include_templates === true;
      return mcpJson({
        success: true,
        data: {
          blocks: page.items.map((block) => summarizeBlockDefinition(block, includeTemplates)),
          count: page.count,
          total_count: page.total_count,
          offset: page.offset,
          limit: page.limit,
          has_more: page.has_more,
        },
      });
    },
  );

  server.registerTool(
    "edit_block",
    {
      description: "Inspect or edit an existing block definition (entities, base_point, and/or attributes). Omits entityTemplates by default; pass include_templates: true to embed template geometry.",
      inputSchema: {
        block_name: reqId("Name of the block definition to inspect or edit."),
        entities: z.array(z.string().min(1)).min(1).optional().describe("Optional replacement entity IDs for the block."),
        base_point: createPoint3dSchema("Optional updated block base point ({x, y, z?}).").optional(),
        attributes: z.array(z.object({
          tag: z.string().min(1).describe("Attribute tag identifier."),
          prompt: z.string().min(1).describe("User prompt label for the attribute."),
          default_value: z.string().describe("Default string value for the attribute."),
        })).optional().describe("Optional replacement attribute definitions."),
        include_templates: z
          .boolean()
          .optional()
          .describe("Include sanitized entityTemplates geometry array in the returned block summary (defaults to false; omit for compact summary with template_count)."),
      },
    },
    async ({ block_name, entities, base_point, attributes, include_templates }) => run(() => {
      const existing = org.getBlock(block_name);
      if (!existing) return { success: false, error: `Block not found: ${block_name}` };
      const entityTemplates = entities !== undefined ? resolveEntities(sceneGraph, entities) : undefined;
      const mappedAttrs = attributes?.map((a) => ({ tag: a.tag, prompt: a.prompt, defaultValue: a.default_value }));
      const hasEdits = entities !== undefined || base_point !== undefined || mappedAttrs !== undefined;
      const block = hasEdits
        ? org.updateBlock(block_name, { entities, entityTemplates, basePoint: base_point, attributes: mappedAttrs })
        : existing;
      return { success: true, data: { block: summarizeBlockDefinition(block, include_templates === true) } };
    }),
  );

  server.registerTool(
    "define_attribute",
    {
      description: "Define or update an attribute (deduplicated by tag) on a block definition. Omits entityTemplates by default; pass include_templates: true to embed template geometry.",
      inputSchema: {
        block_name: reqId("Name of the target block definition."),
        tag: reqId("Attribute tag identifier."),
        prompt: reqId("User prompt label for the attribute."),
        default_value: z.string().describe("Default string value for the attribute."),
        include_templates: z
          .boolean()
          .optional()
          .describe("Include sanitized entityTemplates geometry array in the returned block summary (defaults to false; omit for compact summary with template_count)."),
      },
    },
    async ({ block_name, tag, prompt, default_value, include_templates }) => run(() => ({
      success: true,
      data: { block: summarizeBlockDefinition(org.defineAttribute(block_name, tag, prompt, default_value), include_templates === true) },
    })),
  );

  server.registerTool(
    "create_group",
    {
      description: "Create a named group from existing entity ids.",
      inputSchema: {
        entity_ids: z.array(z.string().min(1)).min(1).describe("Entity IDs to include in the group."),
        name: z.string().optional().describe("Optional group name."),
      },
    },
    async ({ entity_ids, name }) => run(() => {
      resolveEntities(sceneGraph, entity_ids);
      const group = org.createGroup(Array.from(new Set(entity_ids)), name);
      const { entityIds, ...groupSummary } = group;
      const capped = capEntityIds(entityIds);
      return {
        success: true,
        ...capped,
        data: { group: { ...(capped.entity_ids_truncated ? groupSummary : group), entity_count: entityIds.length } },
      };
    }),
  );

  server.registerTool(
    "ungroup",
    {
      description: "Remove a group by id.",
      inputSchema: { group_id: reqId("Group ID to dissolve.") },
    },
    async ({ group_id }) =>
      org.removeGroup(group_id)
        ? mcpJson({ success: true, data: { group_id } })
        : mcpJson({ success: false, error: `Group not found: ${group_id}`, data: { group_id } }),
  );

  server.registerTool(
    "select_group",
    {
      description: "Return live entities in a group.",
      inputSchema: { group_id: reqId("Group ID to select.") },
    },
    async ({ group_id }) => {
      const group = org.pruneGroupEntities(group_id, (id) => sceneGraph.getEntityRef(id) !== undefined);
      if (!group) return mcpJson({ success: false, error: `Group not found: ${group_id}` });
      const { entityIds, ...groupSummary } = group;
      const capped = capEntityIds(entityIds);
      return mcpJson({
        success: true,
        ...capped,
        data: { group: { ...(capped.entity_ids_truncated ? groupSummary : group), entity_count: entityIds.length } },
      });
    },
  );
}
