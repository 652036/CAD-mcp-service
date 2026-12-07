import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Entity } from "../core/types.js";
import type { CadSession } from "../session/index.js";
import { toolError } from "../utils/common.js";
import { is2dEntity } from "../utils/entityKinds.js";
import { mcpJson, type ToolPayload } from "./mcpJson.js";

const idStr = z.string().min(1);
const posNum = z.number().positive();
const optParam = z.string().min(1).optional();
const paramVal = z.union([z.number(), z.string(), z.boolean()]);
const LINE = ["line"] as const;
const CIRC = ["circle", "arc"] as const;
const LINE_OR_CIRC = ["line", "circle", "arc"] as const;

function reqEnt(session: CadSession, id: string, allowed?: readonly string[]): Entity {
  const entity = session.sceneGraph.getEntity(id);
  if (!entity) throw new Error(`Entity not found: ${id}`);
  if (!is2dEntity(entity)) throw new Error(`Constraint requires a 2D entity, got ${entity.type}: ${id}`);
  if (allowed && !allowed.includes(entity.type)) {
    throw new Error(`Entity "${id}" has type "${entity.type}", expected one of: ${allowed.join(", ")}`);
  }
  return entity;
}

function reqPair(
  session: CadSession, aId: string, bId: string, msg: string, allowed?: readonly string[],
): [Entity, Entity] {
  if (aId === bId) throw new Error(msg);
  return [reqEnt(session, aId, allowed), reqEnt(session, bId, allowed)];
}

export const CONSTRAINT_TOOL_NAMES = [
  "set_parameter", "get_parameter", "list_parameters", "update_parameter",
  "add_constraint_coincident", "add_constraint_parallel", "add_constraint_perpendicular",
  "add_constraint_tangent", "add_constraint_concentric", "add_constraint_equal",
  "add_constraint_symmetric", "add_constraint_horizontal", "add_constraint_vertical",
  "add_constraint_fixed", "add_constraint_midpoint",
  "add_dimension_linear", "add_dimension_angular", "add_dimension_radial", "add_dimension_diameter",
] as const;

type Spec = readonly [
  string, string, Record<string, z.ZodTypeAny>, readonly string[],
  (s: CadSession, a: Record<string, unknown>) => void,
];

const SPECS: readonly Spec[] = [
  ["add_constraint_coincident", "coincident", { entity_a: idStr, point_a: idStr, entity_b: idStr, point_b: idStr }, ["entity_a", "entity_b"],
    (s, a) => { reqEnt(s, String(a.entity_a)); reqEnt(s, String(a.entity_b)); }],
  ["add_constraint_parallel", "parallel", { line_a: idStr, line_b: idStr }, ["line_a", "line_b"],
    (s, a) => { reqPair(s, String(a.line_a), String(a.line_b), "parallel constraint requires two distinct lines", LINE); }],
  ["add_constraint_perpendicular", "perpendicular", { line_a: idStr, line_b: idStr }, ["line_a", "line_b"],
    (s, a) => { reqPair(s, String(a.line_a), String(a.line_b), "perpendicular constraint requires two distinct lines", LINE); }],
  ["add_constraint_tangent", "tangent", { entity_a: idStr, entity_b: idStr }, ["entity_a", "entity_b"],
    (s, a) => {
      const [ea, eb] = reqPair(s, String(a.entity_a), String(a.entity_b), "tangent constraint requires two distinct entities", LINE_OR_CIRC);
      if (ea.type === "line" && eb.type === "line") throw new Error("tangent constraint requires at least one circle or arc");
    }],
  ["add_constraint_concentric", "concentric", { circle_a: idStr, circle_b: idStr }, ["circle_a", "circle_b"],
    (s, a) => { reqPair(s, String(a.circle_a), String(a.circle_b), "concentric constraint requires two distinct circular entities", ["circle", "arc", "ellipse"]); }],
  ["add_constraint_equal", "equal", { entity_a: idStr, entity_b: idStr }, ["entity_a", "entity_b"],
    (s, a) => {
      const [ea, eb] = reqPair(s, String(a.entity_a), String(a.entity_b), "equal constraint requires two distinct entities", LINE_OR_CIRC);
      const bothCirc = (ea.type === "circle" || ea.type === "arc") && (eb.type === "circle" || eb.type === "arc");
      if (!(ea.type === "line" && eb.type === "line") && !bothCirc) throw new Error("equal constraint requires two lines or two circles/arcs");
    }],
  ["add_constraint_symmetric", "symmetric", { entity_a: idStr, entity_b: idStr, axis: idStr }, ["entity_a", "entity_b", "axis"],
    (s, a) => {
      const [ea, eb] = reqPair(s, String(a.entity_a), String(a.entity_b), "symmetric constraint requires two distinct entities");
      reqEnt(s, String(a.axis), LINE);
      if (ea.type !== eb.type) throw new Error(`symmetric constraint requires entities of matching type (got ${ea.type} and ${eb.type})`);
    }],
  ["add_constraint_horizontal", "horizontal", { line_id: idStr }, ["line_id"], (s, a) => { reqEnt(s, String(a.line_id), LINE); }],
  ["add_constraint_vertical", "vertical", { line_id: idStr }, ["line_id"], (s, a) => { reqEnt(s, String(a.line_id), LINE); }],
  ["add_constraint_fixed", "fixed", { entity_id: idStr }, ["entity_id"], (s, a) => { reqEnt(s, String(a.entity_id)); }],
  ["add_constraint_midpoint", "midpoint", { point_id: idStr, line_id: idStr }, ["point_id", "line_id"],
    (s, a) => { reqEnt(s, String(a.point_id), ["point"]); reqEnt(s, String(a.line_id), LINE); }],
  ["add_dimension_linear", "dimension_linear", { point_a: idStr, point_b: idStr, value: posNum, label: z.string().optional(), parameter: optParam }, ["point_a", "point_b"],
    (s, a) => { reqEnt(s, String(a.point_a)); reqEnt(s, String(a.point_b)); }],
  ["add_dimension_angular", "dimension_angular", { line_a: idStr, line_b: idStr, value: posNum, parameter: optParam }, ["line_a", "line_b"],
    (s, a) => { reqPair(s, String(a.line_a), String(a.line_b), "angular dimension requires two distinct lines", LINE); }],
  ["add_dimension_radial", "dimension_radial", { circle_id: idStr, value: posNum, parameter: optParam }, ["circle_id"],
    (s, a) => { reqEnt(s, String(a.circle_id), CIRC); }],
  ["add_dimension_diameter", "dimension_diameter", { circle_id: idStr, value: posNum, parameter: optParam }, ["circle_id"],
    (s, a) => { reqEnt(s, String(a.circle_id), CIRC); }],
];

export function registerConstraintTools(server: McpServer, session: CadSession): void {
  const run = (fn: () => ToolPayload) => {
    try { return mcpJson(fn()); } catch (err) { return toolError(err); }
  };
  const solveParam = (name: string, val: unknown, positiveOnly: boolean) =>
    typeof val === "number" && Number.isFinite(val) && (!positiveOnly || val > 0)
      ? session.constraintSolver.applyParameterUpdate(name, val)
      : undefined;

  server.registerTool(
    "set_parameter",
    {
      description: "Create or replace a named parameter. Re-solves linked constraints if numeric.",
      inputSchema: { name: idStr, value: paramVal, unit: z.string().optional() },
    },
    async ({ name, value, unit }) => run(() => {
      const parameter = session.parametricEngine.setParameter(name, value, unit);
      const solved = solveParam(name, value, true);
      return { success: true, data: { parameter, ...(solved ? { solved } : {}) } };
    }),
  );

  server.registerTool(
    "get_parameter",
    { description: "Get a parameter by name.", inputSchema: { name: idStr } },
    async ({ name }) => {
      const parameter = session.parametricEngine.getParameter(name);
      return mcpJson(parameter ? { success: true, data: { parameter } } : { success: false, error: `Parameter not found: ${name}` });
    },
  );

  server.registerTool(
    "list_parameters",
    { description: "List all named parameters.", inputSchema: {} },
    async () => mcpJson({ success: true, data: { parameters: session.parametricEngine.listParameters() } }),
  );

  server.registerTool(
    "update_parameter",
    {
      description: "Update an existing parameter value and automatically re-solve any linked dimensional constraints.",
      inputSchema: { name: idStr, new_value: paramVal, unit: z.string().optional() },
    },
    async ({ name, new_value, unit }) => run(() => {
      const existing = session.parametricEngine.getParameter(name);
      if (!existing) return { success: false, error: `Parameter not found: ${name}` };
      const parameter = session.parametricEngine.setParameter(name, new_value, unit ?? existing.unit, existing.expression);
      const solved = solveParam(name, new_value, false);
      return { success: true, data: { parameter, ...(solved ? { solved } : {}) } };
    }),
  );

  for (const [name, type, inputSchema, keys, validate] of SPECS) {
    server.registerTool(
      name,
      { description: `Add and immediately solve a ${type} constraint on existing 2D entities.`, inputSchema },
      async (args) => run(() => {
        validate(session, args);
        const entities = keys
          .flatMap((k) => (Array.isArray(args[k]) ? args[k] : [args[k]]))
          .filter((v): v is string => typeof v === "string");
        return { success: true, data: { constraint: session.constraintSolver.addConstraint(type, entities, args) } };
      }),
    );
  }
}
