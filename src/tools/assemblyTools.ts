import { existsSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CadSession } from "../session/index.js";
import { toolError } from "../utils/common.js";
import { resolveAllowedReadPath } from "../utils/pathGuard.js";
import { getBoundingBox3D } from "../utils/solidMetrics.js";
import { mcpJson } from "./mcpJson.js";

const idStr = z.string().min(1);
const optId = idStr.optional();
const vec3 = z.tuple([z.number(), z.number(), z.number()]);
const mateRefSchema = {
  assembly_id: idStr, a: optId, b: optId,
  face_a: optId, face_b: optId, axis_a: optId, axis_b: optId,
};

export const ASSEMBLY_TOOL_NAMES = [
  "create_assembly", "add_component", "remove_component",
  "mate_coincident", "mate_concentric", "mate_distance", "mate_angle", "mate_parallel",
  "set_component_flexible", "create_exploded_view", "add_explode_step", "animate_explode",
] as const;

export function registerAssemblyTools(server: McpServer, session: CadSession): void {
  const assemblies = session.assemblyManager;
  const resolveLocalBBox = (ref: string) => {
    const entity = session.sceneGraph.getEntity(ref);
    return entity ? getBoundingBox3D(entity) : undefined;
  };

  const reg = <T extends Record<string, z.ZodTypeAny>>(
    name: string,
    description: string,
    inputSchema: T,
    run: (args: { [K in keyof T]: z.infer<T[K]> }) => Record<string, unknown> | Promise<Record<string, unknown>>,
  ) => {
    (server.registerTool as Function)(name, { description, inputSchema }, async (args: unknown) => {
      try {
        return mcpJson((await run(args as { [K in keyof T]: z.infer<T[K]> })) as Parameters<typeof mcpJson>[0]);
      } catch (err) {
        return toolError(err);
      }
    });
  };

  const regMate = <T extends Record<string, z.ZodTypeAny>>(
    name: string,
    type: "coincident" | "concentric" | "parallel" | "distance" | "angle",
    description: string,
    extraSchema: T,
    getValue: (args: { [K in keyof T]: z.infer<T[K]> }) => number | undefined,
  ) => {
    reg(name, description, { ...mateRefSchema, ...extraSchema }, (args) => {
      const left = (args.a ?? args.face_a ?? args.axis_a) as string | undefined;
      const right = (args.b ?? args.face_b ?? args.axis_b) as string | undefined;
      if (!left || !right) {
        return { success: false, error: "Two mate references are required" };
      }
      const mate = assemblies.addMate(
        args.assembly_id, type, left, right,
        getValue(args as { [K in keyof T]: z.infer<T[K]> }),
        resolveLocalBBox,
      );
      const updated_component = assemblies.getComponent(args.assembly_id, right.split(":")[0]);
      return { success: true, data: { mate, updated_component } };
    });
  };

  reg("create_assembly", "Create an empty assembly.", { name: idStr }, (a) => ({
    success: true, data: { assembly: assemblies.createAssembly(a.name) },
  }));

  reg(
    "add_component",
    "Add an existing scene entity or file component to an assembly.",
    { assembly_id: idStr, file_path_or_id: idStr, position: vec3, rotation: vec3.optional() },
    async (a) => {
      if (!session.sceneGraph.getEntity(a.file_path_or_id)) {
        const safePath = await resolveAllowedReadPath(a.file_path_or_id, { allowMissing: true });
        if (!existsSync(safePath)) {
          return { success: false, error: `Component reference not found in scene or filesystem: ${a.file_path_or_id}` };
        }
      }
      const component = assemblies.addComponent(a.assembly_id, a.file_path_or_id, a.position, a.rotation ?? [0, 0, 0]);
      return { success: true, data: { component } };
    },
  );

  reg(
    "remove_component",
    "Remove a component instance from an assembly and cascade-clean associated mates and explode steps.",
    { assembly_id: idStr, instance_id: idStr },
    (a) => assemblies.removeComponent(a.assembly_id, a.instance_id)
      ? { success: true, data: { instance_id: a.instance_id } }
      : { success: false, error: `Component not found in assembly "${a.assembly_id}": ${a.instance_id}`, data: { instance_id: a.instance_id } },
  );

  for (const type of ["coincident", "concentric", "parallel"] as const) {
    regMate(
      `mate_${type}`, type,
      `Create and solve a ${type} mate between two component references, updating the driven component pose.`,
      {}, () => undefined,
    );
  }
  regMate(
    "mate_distance", "distance",
    "Create and solve a distance mate between two component faces, updating the driven component position.",
    { distance: z.number() }, (a) => a.distance,
  );
  regMate(
    "mate_angle", "angle",
    "Create and solve an angle mate (in degrees) between two component faces, updating the driven component rotation.",
    { angle: z.number() }, (a) => a.angle,
  );

  reg(
    "set_component_flexible",
    "Mark a component as flexible or rigid.",
    { assembly_id: idStr, instance_id: idStr, flexible: z.boolean() },
    (a) => ({ success: true, data: { component: assemblies.setComponentFlexible(a.assembly_id, a.instance_id, a.flexible) } }),
  );

  reg(
    "create_exploded_view",
    "Create an exploded view definition for an assembly.",
    { assembly_id: idStr, name: idStr },
    (a) => ({ success: true, data: { view: assemblies.createExplodedView(a.assembly_id, a.name) } }),
  );

  reg(
    "add_explode_step",
    "Add an explode step to an exploded view.",
    { assembly_id: idStr, view_id: idStr, component_ids: z.array(idStr).min(1), direction: vec3, distance: z.number().positive() },
    (a) => ({ success: true, data: { view: assemblies.addExplodeStep(a.assembly_id, a.view_id, a.component_ids, a.direction, a.distance) } }),
  );

  reg(
    "animate_explode",
    "Return a simple explode animation plan.",
    { assembly_id: idStr, view_id: idStr, fps: z.number().int().positive().optional() },
    (a) => {
      const assembly = assemblies.getAssembly(a.assembly_id);
      if (!assembly) return { success: false, error: `Assembly not found: ${a.assembly_id}` };
      const view = assembly.explodedViews.find((item) => item.id === a.view_id);
      if (!view) return { success: false, error: `Exploded view not found: ${a.view_id}` };
      return {
        success: true,
        data: {
          fps: a.fps ?? 24,
          keyframes: view.steps.map((step, frame) => ({
            frame, component_ids: step.componentIds, direction: step.direction, distance: step.distance,
          })),
        },
      };
    },
  );
}
