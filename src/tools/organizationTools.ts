import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity, Entity2D, NewEntity, NewEntity2D } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { rotateEntity2D, translateEntity2D } from "./modify2dTools.js";
import { mcpJson } from "./mcpJson.js";

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

function scaleEntity2DOrigin(entity: Entity2D, scaleValue: number): NewEntity2D {
  if (scaleValue === 1) {
    const { id: _id, ...rest } = entity;
    return { ...rest, coords: [...entity.coords] } as NewEntity2D;
  }
  const props = entity.properties ? { ...entity.properties } : undefined;
  switch (entity.type) {
    case "point":
    case "line":
    case "polygon":
    case "polyline":
    case "spline":
      return {
        ...entity,
        id: undefined,
        coords: entity.coords.map((v) => v * scaleValue),
      };
    case "circle":
      return {
        ...entity,
        id: undefined,
        coords: [
          entity.coords[0] * scaleValue,
          entity.coords[1] * scaleValue,
          entity.coords[2] * scaleValue,
        ],
      };
    case "arc":
      return {
        ...entity,
        id: undefined,
        coords: [
          entity.coords[0] * scaleValue,
          entity.coords[1] * scaleValue,
          entity.coords[2] * scaleValue,
          entity.coords[3],
          entity.coords[4],
        ],
      };
    case "ellipse":
      return {
        ...entity,
        id: undefined,
        coords: [
          entity.coords[0] * scaleValue,
          entity.coords[1] * scaleValue,
          entity.coords[2] * scaleValue,
          entity.coords[3] * scaleValue,
          entity.coords[4] ?? 0,
        ],
      };
    case "rectangle": {
      if (props && typeof props.cornerRadius === "number") {
        props.cornerRadius = props.cornerRadius * scaleValue;
      }
      return {
        ...entity,
        id: undefined,
        coords: [
          entity.coords[0] * scaleValue,
          entity.coords[1] * scaleValue,
          entity.coords[2] * scaleValue,
          entity.coords[3] * scaleValue,
        ],
        properties: props,
      };
    }
    default: {
      if (props && typeof props.height === "number") {
        props.height = props.height * scaleValue;
      }
      return {
        ...entity,
        id: undefined,
        coords: entity.coords.map((v) => v * scaleValue),
        properties: props,
      };
    }
  }
}

function cloneEntityForBlockInsert(
  entity: Entity,
  basePoint: { x: number; y: number; z?: number },
  position: { x: number; y: number },
  scaleValue: number,
  rotation: number,
  blockName: string,
  attributeValues?: Record<string, string>,
): NewEntity {
  const extraProps: Record<string, unknown> = {
    blockName,
    ...(attributeValues && Object.keys(attributeValues).length > 0
      ? { blockAttributes: { ...attributeValues } }
      : {}),
  };

  if (!is2dEntity(entity)) {
    const { id: _id, ...rest } = entity;
    return {
      ...rest,
      coords: [...entity.coords],
      properties: {
        ...(entity.properties ?? {}),
        ...extraProps,
        insertedAt: position,
        scale: scaleValue,
        rotation,
      },
    } as NewEntity;
  }

  // 1. Shift into block-local space relative to basePoint
  let next: NewEntity2D = translateEntity2D(entity, -basePoint.x, -basePoint.y);
  // 2. Scale per entity type around local origin (0, 0)
  if (scaleValue !== 1) {
    next = scaleEntity2DOrigin({ ...next, id: entity.id } as Entity2D, scaleValue);
  }
  // 3. Rotate around local origin (0, 0)
  if (rotation !== 0) {
    next = rotateEntity2D({ ...next, id: entity.id } as Entity2D, { x: 0, y: 0 }, rotation);
  }
  // 4. Translate to target insertion position
  next = translateEntity2D({ ...next, id: entity.id } as Entity2D, position.x, position.y);

  return {
    ...next,
    properties: {
      ...(next.properties ?? {}),
      ...extraProps,
    },
  } as NewEntity;
}

export const ORGANIZATION_TOOL_NAMES = [
  "create_block",
  "insert_block",
  "explode_block",
  "list_blocks",
  "edit_block",
  "define_attribute",
  "create_group",
  "ungroup",
  "select_group",
] as const;

export function registerOrganizationTools(
  server: McpServer,
  session: CadSession,
): void {
  server.registerTool(
    "create_block",
    {
      description:
        "Create or update a block definition from existing entity ids, storing deep-cloned geometry templates relative to base_point.",
      inputSchema: {
        name: z.string().min(1),
        entities: z.array(z.string().min(1)).min(1),
        base_point: z.object({
          x: z.number(),
          y: z.number(),
          z: z.number().optional(),
        }),
      },
    },
    async (args) => {
      try {
        const templates: Entity[] = [];
        for (const id of args.entities) {
          const entity = session.sceneGraph.getEntity(id);
          if (!entity) {
            return mcpJson({
              success: false,
              error: `Entity not found: ${id}`,
            });
          }
          templates.push(entity);
        }
        const block = session.organizationManager.createBlock({
          name: args.name,
          entities: [...args.entities],
          entityTemplates: templates,
          basePoint: args.base_point,
        });
        return mcpJson({ success: true, data: { block } });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "insert_block",
    {
      description:
        "Insert a block definition at position with optional scale, rotation (radians), and attribute value overrides.",
      inputSchema: {
        block_name: z.string().min(1),
        position: z.object({ x: z.number(), y: z.number() }),
        scale: z.number().positive().optional(),
        rotation: z.number().optional(),
        attributes: z.record(z.string(), z.string()).optional(),
      },
    },
    async (args) => {
      try {
        const block = session.organizationManager.getBlock(args.block_name);
        if (!block) {
          return mcpJson({
            success: false,
            error: `Block not found: ${args.block_name}`,
          });
        }

        // Prefer stored templates; fall back to live scene entities for legacy snapshots
        const templates: Entity[] =
          block.entityTemplates && block.entityTemplates.length > 0
            ? block.entityTemplates
            : block.entities
                .map((memberId) => session.sceneGraph.getEntity(memberId))
                .filter((e): e is Entity => e !== undefined);

        if (templates.length === 0) {
          return mcpJson({
            success: false,
            error: `Block "${args.block_name}" has no insertable entities`,
          });
        }

        // Resolve block attributes (defaults + caller overrides)
        const resolvedAttributes: Record<string, string> = {};
        for (const attr of block.attributes ?? []) {
          resolvedAttributes[attr.tag] =
            args.attributes?.[attr.tag] ?? attr.defaultValue;
        }
        if (args.attributes) {
          for (const [k, v] of Object.entries(args.attributes)) {
            if (!(k in resolvedAttributes)) {
              resolvedAttributes[k] = v;
            }
          }
        }

        // Atomic layer lock & existence check before adding entities
        const layers = session.sceneGraph.getLayers();
        const toAdd: NewEntity[] = [];
        for (const template of templates) {
          const targetLayer =
            template.layer && layers.has(template.layer) ? template.layer : "0";
          if (layers.get(targetLayer)?.locked) {
            throw new Error(`Layer "${targetLayer}" is locked`);
          }
          const cloned = cloneEntityForBlockInsert(
            { ...template, layer: targetLayer },
            block.basePoint,
            args.position,
            args.scale ?? 1,
            args.rotation ?? 0,
            args.block_name,
            resolvedAttributes,
          );
          toAdd.push(cloned);
        }

        const entityIds = toAdd.map((item) => session.sceneGraph.addEntity(item));
        const group = session.organizationManager.createGroup(
          entityIds,
          `block:${args.block_name}`,
        );
        return mcpJson({
          success: true,
          entity_ids: entityIds,
          data: {
            group_id: group.id,
            block_name: args.block_name,
            attributes: resolvedAttributes,
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "explode_block",
    {
      description: "Explode an inserted block instance group back into loose entities.",
      inputSchema: { instance_id: z.string().min(1) },
    },
    async (args) => {
      try {
        const group = session.organizationManager.getGroup(args.instance_id);
        if (!group) {
          return mcpJson({
            success: false,
            error: `Block instance not found: ${args.instance_id}`,
          });
        }
        if (!group.name?.startsWith("block:")) {
          return mcpJson({
            success: false,
            error: `Group "${args.instance_id}" is not a block instance`,
          });
        }
        session.organizationManager.removeGroup(args.instance_id);
        return mcpJson({
          success: true,
          entity_ids: group.entityIds,
          data: { exploded: args.instance_id },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "list_blocks",
    {
      description: "List block definitions.",
      inputSchema: {},
    },
    async () =>
      mcpJson({
        success: true,
        data: { blocks: session.organizationManager.listBlocks() },
      }),
  );

  server.registerTool(
    "edit_block",
    {
      description:
        "Inspect or edit an existing block definition (entities, base_point, and/or attributes).",
      inputSchema: {
        block_name: z.string().min(1),
        entities: z.array(z.string().min(1)).min(1).optional(),
        base_point: z
          .object({ x: z.number(), y: z.number(), z: z.number().optional() })
          .optional(),
        attributes: z
          .array(
            z.object({
              tag: z.string().min(1),
              prompt: z.string().min(1),
              default_value: z.string(),
            }),
          )
          .optional(),
      },
    },
    async (args) => {
      try {
        const existing = session.organizationManager.getBlock(args.block_name);
        if (!existing) {
          return mcpJson({
            success: false,
            error: `Block not found: ${args.block_name}`,
          });
        }
        let entityTemplates: Entity[] | undefined;
        if (args.entities !== undefined) {
          entityTemplates = [];
          for (const id of args.entities) {
            const entity = session.sceneGraph.getEntity(id);
            if (!entity) {
              return mcpJson({
                success: false,
                error: `Entity not found: ${id}`,
              });
            }
            entityTemplates.push(entity);
          }
        }
        const attributes = args.attributes?.map((a) => ({
          tag: a.tag,
          prompt: a.prompt,
          defaultValue: a.default_value,
        }));
        const hasEdits =
          args.entities !== undefined ||
          args.base_point !== undefined ||
          attributes !== undefined;
        const block = hasEdits
          ? session.organizationManager.updateBlock(args.block_name, {
              entities: args.entities,
              entityTemplates,
              basePoint: args.base_point,
              attributes,
            })
          : existing;
        return mcpJson({ success: true, data: { block } });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "define_attribute",
    {
      description:
        "Define or update an attribute (deduplicated by tag) on a block definition.",
      inputSchema: {
        block_name: z.string().min(1),
        tag: z.string().min(1),
        prompt: z.string().min(1),
        default_value: z.string(),
      },
    },
    async (args) => {
      try {
        const block = session.organizationManager.defineAttribute(
          args.block_name,
          args.tag,
          args.prompt,
          args.default_value,
        );
        return mcpJson({ success: true, data: { block } });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "create_group",
    {
      description: "Create a named group from existing entity ids.",
      inputSchema: {
        entity_ids: z.array(z.string().min(1)).min(1),
        name: z.string().optional(),
      },
    },
    async (args) => {
      try {
        for (const id of args.entity_ids) {
          if (!session.sceneGraph.getEntity(id)) {
            return mcpJson({
              success: false,
              error: `Entity not found: ${id}`,
            });
          }
        }
        const uniqueIds = Array.from(new Set(args.entity_ids));
        return mcpJson({
          success: true,
          data: {
            group: session.organizationManager.createGroup(uniqueIds, args.name),
          },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "ungroup",
    {
      description: "Remove a group by id.",
      inputSchema: { group_id: z.string().min(1) },
    },
    async (args) => {
      const removed = session.organizationManager.removeGroup(args.group_id);
      if (!removed) {
        return mcpJson({
          success: false,
          error: `Group not found: ${args.group_id}`,
          data: { group_id: args.group_id },
        });
      }
      return mcpJson({
        success: true,
        data: { group_id: args.group_id },
      });
    },
  );

  server.registerTool(
    "select_group",
    {
      description: "Return live entities in a group.",
      inputSchema: { group_id: z.string().min(1) },
    },
    async (args) => {
      const existingIds = new Set(
        session.sceneGraph.listEntities().map((e) => e.id),
      );
      const group = session.organizationManager.pruneGroupEntities(
        args.group_id,
        existingIds,
      );
      if (!group) {
        return mcpJson({
          success: false,
          error: `Group not found: ${args.group_id}`,
        });
      }
      return mcpJson({
        success: true,
        entity_ids: group.entityIds,
        data: { group },
      });
    },
  );
}
