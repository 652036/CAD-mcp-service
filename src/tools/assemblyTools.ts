import { access } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CadSession } from "../session/index.js";
import { toolError } from "../utils/common.js";
import { resolveAllowedReadPath } from "../utils/pathGuard.js";
import { getBoundingBox3D } from "../utils/solidMetrics.js";
import { mcpJson } from "./mcpJson.js";

const reqId = (description: string) => z.string().min(1).describe(description);
const optId = (description: string) => z.string().min(1).optional().describe(description);
const vec3 = (description: string) => z.tuple([z.number(), z.number(), z.number()]).describe(description);
const createMateRefSchema = () => ({
  assembly_id: reqId("Target assembly ID."),
  a: optId("First component mate reference (e.g. instanceId or instanceId:face)."),
  b: optId("Second component mate reference (e.g. instanceId or instanceId:face)."),
  face_a: optId("Alias for the first component face reference."),
  face_b: optId("Alias for the second component face reference."),
  axis_a: optId("Alias for the first component axis reference."),
  axis_b: optId("Alias for the second component axis reference."),
});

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
    reg(name, description, { ...createMateRefSchema(), ...extraSchema }, (args) => {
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

  reg("create_assembly", "Create an empty assembly.", { name: reqId("Display name for the new assembly.") }, (a) => ({
    success: true, data: { assembly: assemblies.createAssembly(a.name) },
  }));

  reg(
    "add_component",
    "Add an existing scene entity or file component to an assembly.",
    {
      assembly_id: reqId("Target assembly ID."),
      file_path_or_id: reqId("Scene entity ID or local component file path."),
      position: vec3("Initial 3D translation [x, y, z] in mm."),
      rotation: z.tuple([z.number(), z.number(), z.number()]).optional().describe("Optional Euler rotation [rx, ry, rz] in degrees (defaults to [0, 0, 0])."),
    },
    async (a) => {
      if (!session.sceneGraph.getEntity(a.file_path_or_id)) {
        const safePath = await resolveAllowedReadPath(a.file_path_or_id, { allowMissing: true });
        const exists = await access(safePath).then(() => true, () => false);
        if (!exists) {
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
    { assembly_id: reqId("Target assembly ID."), instance_id: reqId("Component instance ID to remove.") },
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
    { distance: z.number().describe("Target separation distance between the two faces in mm.") }, (a) => a.distance,
  );
  regMate(
    "mate_angle", "angle",
    "Create and solve an angle mate (in degrees) between two component faces, updating the driven component rotation.",
    { angle: z.number().describe("Target angle between the two faces in degrees.") }, (a) => a.angle,
  );

  reg(
    "set_component_flexible",
    "Mark a component as flexible or rigid.",
    {
      assembly_id: reqId("Target assembly ID."),
      instance_id: reqId("Component instance ID to update."),
      flexible: z.boolean().describe("True to mark the component flexible, false for rigid."),
    },
    (a) => ({ success: true, data: { component: assemblies.setComponentFlexible(a.assembly_id, a.instance_id, a.flexible) } }),
  );

  reg(
    "create_exploded_view",
    "Create an exploded view definition for an assembly.",
    { assembly_id: reqId("Target assembly ID."), name: reqId("Display name for the exploded view.") },
    (a) => ({ success: true, data: { view: assemblies.createExplodedView(a.assembly_id, a.name) } }),
  );

  reg(
    "add_explode_step",
    "Add an explode step to an exploded view.",
    {
      assembly_id: reqId("Target assembly ID."),
      view_id: reqId("Exploded view ID."),
      component_ids: z.array(z.string().min(1)).min(1).describe("Component instance IDs moved by this explode step."),
      direction: vec3("3D unit or directional vector [dx, dy, dz] for the explode translation."),
      distance: z.number().positive().describe("Translation distance along the explode direction in mm."),
    },
    (a) => ({ success: true, data: { view: assemblies.addExplodeStep(a.assembly_id, a.view_id, a.component_ids, a.direction, a.distance) } }),
  );

  reg(
    "animate_explode",
    "Return a simple explode animation plan.",
    {
      assembly_id: reqId("Target assembly ID."),
      view_id: reqId("Exploded view ID to animate."),
      fps: z.number().int().positive().optional().describe("Animation playback frame rate in frames per second (defaults to 24)."),
    },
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
