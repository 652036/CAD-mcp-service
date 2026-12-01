import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { mcpJson } from "./mcpJson.js";

function toolError(err: unknown): ReturnType<typeof mcpJson> {
  const msg = err instanceof Error ? err.message : String(err);
  return mcpJson({ success: false, error: msg });
}

function requireEntity(
  session: CadSession,
  id: string,
  allowedTypes?: readonly string[],
): Entity {
  const entity = session.sceneGraph.getEntity(id);
  if (!entity) {
    throw new Error(`Entity not found: ${id}`);
  }
  if (!is2dEntity(entity)) {
    throw new Error(`Constraint requires a 2D entity, got ${entity.type}: ${id}`);
  }
  if (allowedTypes && !allowedTypes.includes(entity.type)) {
    throw new Error(
      `Entity "${id}" has type "${entity.type}", expected one of: ${allowedTypes.join(", ")}`,
    );
  }
  return entity;
}

export const CONSTRAINT_TOOL_NAMES = [
  "set_parameter",
  "get_parameter",
  "list_parameters",
  "update_parameter",
  "add_constraint_coincident",
  "add_constraint_parallel",
  "add_constraint_perpendicular",
  "add_constraint_tangent",
  "add_constraint_concentric",
  "add_constraint_equal",
  "add_constraint_symmetric",
  "add_constraint_horizontal",
  "add_constraint_vertical",
  "add_constraint_fixed",
  "add_constraint_midpoint",
  "add_dimension_linear",
  "add_dimension_angular",
  "add_dimension_radial",
  "add_dimension_diameter",
] as const;

export function registerConstraintTools(
  server: McpServer,
  session: CadSession,
): void {
  server.registerTool(
    "set_parameter",
    {
      description: "Create or replace a named parameter. Re-solves linked constraints if numeric.",
      inputSchema: {
        name: z.string().min(1),
        value: z.union([z.number(), z.string(), z.boolean()]),
        unit: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const parameter = session.parametricEngine.setParameter(
          args.name,
          args.value,
          args.unit,
        );
        const solved =
          typeof args.value === "number" && Number.isFinite(args.value) && args.value > 0
            ? session.constraintSolver.applyParameterUpdate(args.name, args.value)
            : undefined;
        return mcpJson({
          success: true,
          data: { parameter, ...(solved ? { solved } : {}) },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "get_parameter",
    {
      description: "Get a parameter by name.",
      inputSchema: { name: z.string().min(1) },
    },
    async (args) => {
      const parameter = session.parametricEngine.getParameter(args.name);
      if (!parameter) {
        return mcpJson({
          success: false,
          error: `Parameter not found: ${args.name}`,
        });
      }
      return mcpJson({ success: true, data: { parameter } });
    },
  );

  server.registerTool(
    "list_parameters",
    {
      description: "List all named parameters.",
      inputSchema: {},
    },
    async () =>
      mcpJson({
        success: true,
        data: { parameters: session.parametricEngine.listParameters() },
      }),
  );

  server.registerTool(
    "update_parameter",
    {
      description:
        "Update an existing parameter value and automatically re-solve any linked dimensional constraints.",
      inputSchema: {
        name: z.string().min(1),
        new_value: z.union([z.number(), z.string(), z.boolean()]),
        unit: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const existing = session.parametricEngine.getParameter(args.name);
        if (!existing) {
          return mcpJson({
            success: false,
            error: `Parameter not found: ${args.name}`,
          });
        }
        const parameter = session.parametricEngine.setParameter(
          args.name,
          args.new_value,
          args.unit ?? existing.unit,
          existing.expression,
        );
        const solved =
          typeof args.new_value === "number" && Number.isFinite(args.new_value)
            ? session.constraintSolver.applyParameterUpdate(
                args.name,
                args.new_value,
              )
            : undefined;
        return mcpJson({
          success: true,
          data: { parameter, ...(solved ? { solved } : {}) },
        });
      } catch (err) {
        return toolError(err);
      }
    },
  );

  const registerConstraint = (
    name: string,
    type: string,
    schema: Record<string, z.ZodTypeAny>,
    entityKeys: string[],
    validate: (args: Record<string, unknown>) => void,
  ) => {
    server.registerTool(
      name,
      {
        description: `Add and immediately solve a ${type} constraint on existing 2D entities.`,
        inputSchema: schema,
      },
      async (args) => {
        try {
          validate(args);
          const entities = entityKeys
            .map((key) => args[key])
            .flatMap((value) => (Array.isArray(value) ? value : [value]))
            .filter((value): value is string => typeof value === "string");
          const record = session.constraintSolver.addConstraint(type, entities, args);
          return mcpJson({ success: true, data: { constraint: record } });
        } catch (err) {
          return toolError(err);
        }
      },
    );
  };

  registerConstraint(
    "add_constraint_coincident",
    "coincident",
    {
      entity_a: z.string().min(1),
      point_a: z.string().min(1),
      entity_b: z.string().min(1),
      point_b: z.string().min(1),
    },
    ["entity_a", "entity_b"],
    (args) => {
      requireEntity(session, String(args.entity_a));
      requireEntity(session, String(args.entity_b));
    },
  );

  registerConstraint(
    "add_constraint_parallel",
    "parallel",
    { line_a: z.string().min(1), line_b: z.string().min(1) },
    ["line_a", "line_b"],
    (args) => {
      if (args.line_a === args.line_b) {
        throw new Error("parallel constraint requires two distinct lines");
      }
      requireEntity(session, String(args.line_a), ["line"]);
      requireEntity(session, String(args.line_b), ["line"]);
    },
  );

  registerConstraint(
    "add_constraint_perpendicular",
    "perpendicular",
    { line_a: z.string().min(1), line_b: z.string().min(1) },
    ["line_a", "line_b"],
    (args) => {
      if (args.line_a === args.line_b) {
        throw new Error("perpendicular constraint requires two distinct lines");
      }
      requireEntity(session, String(args.line_a), ["line"]);
      requireEntity(session, String(args.line_b), ["line"]);
    },
  );

  registerConstraint(
    "add_constraint_tangent",
    "tangent",
    { entity_a: z.string().min(1), entity_b: z.string().min(1) },
    ["entity_a", "entity_b"],
    (args) => {
      if (args.entity_a === args.entity_b) {
        throw new Error("tangent constraint requires two distinct entities");
      }
      const a = requireEntity(session, String(args.entity_a), ["line", "circle", "arc"]);
      const b = requireEntity(session, String(args.entity_b), ["line", "circle", "arc"]);
      if (a.type === "line" && b.type === "line") {
        throw new Error("tangent constraint requires at least one circle or arc");
      }
    },
  );

  registerConstraint(
    "add_constraint_concentric",
    "concentric",
    { circle_a: z.string().min(1), circle_b: z.string().min(1) },
    ["circle_a", "circle_b"],
    (args) => {
      if (args.circle_a === args.circle_b) {
        throw new Error("concentric constraint requires two distinct circular entities");
      }
      requireEntity(session, String(args.circle_a), ["circle", "arc", "ellipse"]);
      requireEntity(session, String(args.circle_b), ["circle", "arc", "ellipse"]);
    },
  );

  registerConstraint(
    "add_constraint_equal",
    "equal",
    { entity_a: z.string().min(1), entity_b: z.string().min(1) },
    ["entity_a", "entity_b"],
    (args) => {
      if (args.entity_a === args.entity_b) {
        throw new Error("equal constraint requires two distinct entities");
      }
      const a = requireEntity(session, String(args.entity_a), ["line", "circle", "arc"]);
      const b = requireEntity(session, String(args.entity_b), ["line", "circle", "arc"]);
      const bothLine = a.type === "line" && b.type === "line";
      const bothCircular =
        (a.type === "circle" || a.type === "arc") &&
        (b.type === "circle" || b.type === "arc");
      if (!bothLine && !bothCircular) {
        throw new Error("equal constraint requires two lines or two circles/arcs");
      }
    },
  );

  registerConstraint(
    "add_constraint_symmetric",
    "symmetric",
    {
      entity_a: z.string().min(1),
      entity_b: z.string().min(1),
      axis: z.string().min(1),
    },
    ["entity_a", "entity_b", "axis"],
    (args) => {
      if (args.entity_a === args.entity_b) {
        throw new Error("symmetric constraint requires two distinct entities");
      }
      const a = requireEntity(session, String(args.entity_a));
      const b = requireEntity(session, String(args.entity_b));
      requireEntity(session, String(args.axis), ["line"]);
      if (a.type !== b.type) {
        throw new Error(
          `symmetric constraint requires entities of matching type (got ${a.type} and ${b.type})`,
        );
      }
    },
  );

  registerConstraint(
    "add_constraint_horizontal",
    "horizontal",
    { line_id: z.string().min(1) },
    ["line_id"],
    (args) => {
      requireEntity(session, String(args.line_id), ["line"]);
    },
  );

  registerConstraint(
    "add_constraint_vertical",
    "vertical",
    { line_id: z.string().min(1) },
    ["line_id"],
    (args) => {
      requireEntity(session, String(args.line_id), ["line"]);
    },
  );

  registerConstraint(
    "add_constraint_fixed",
    "fixed",
    { entity_id: z.string().min(1) },
    ["entity_id"],
    (args) => {
      requireEntity(session, String(args.entity_id));
    },
  );

  registerConstraint(
    "add_constraint_midpoint",
    "midpoint",
    { point_id: z.string().min(1), line_id: z.string().min(1) },
    ["point_id", "line_id"],
    (args) => {
      requireEntity(session, String(args.point_id), ["point"]);
      requireEntity(session, String(args.line_id), ["line"]);
    },
  );

  registerConstraint(
    "add_dimension_linear",
    "dimension_linear",
    {
      point_a: z.string().min(1),
      point_b: z.string().min(1),
      value: z.number().positive(),
      label: z.string().optional(),
      parameter: z.string().min(1).optional(),
    },
    ["point_a", "point_b"],
    (args) => {
      requireEntity(session, String(args.point_a));
      requireEntity(session, String(args.point_b));
    },
  );

  registerConstraint(
    "add_dimension_angular",
    "dimension_angular",
    {
      line_a: z.string().min(1),
      line_b: z.string().min(1),
      value: z.number().positive(),
      parameter: z.string().min(1).optional(),
    },
    ["line_a", "line_b"],
    (args) => {
      if (args.line_a === args.line_b) {
        throw new Error("angular dimension requires two distinct lines");
      }
      requireEntity(session, String(args.line_a), ["line"]);
      requireEntity(session, String(args.line_b), ["line"]);
    },
  );

  registerConstraint(
    "add_dimension_radial",
    "dimension_radial",
    {
      circle_id: z.string().min(1),
      value: z.number().positive(),
      parameter: z.string().min(1).optional(),
    },
    ["circle_id"],
    (args) => {
      requireEntity(session, String(args.circle_id), ["circle", "arc"]);
    },
  );

  registerConstraint(
    "add_dimension_diameter",
    "dimension_diameter",
    {
      circle_id: z.string().min(1),
      value: z.number().positive(),
      parameter: z.string().min(1).optional(),
    },
    ["circle_id"],
    (args) => {
      requireEntity(session, String(args.circle_id), ["circle", "arc"]);
    },
  );
}
