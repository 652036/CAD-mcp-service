import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createCadMcpServer } from "../src/server/CadMcpServer.js";
import { CadSession } from "../src/session/CadSession.js";
import { registerProjectFileTools } from "../src/tools/projectFileTools.js";
import { getCurveLengthValue } from "../src/tools/queryTools.js";
import {
  cadProjectFileV1Schema,
  createProjectFile,
  parseProjectFileJson,
  serializeProjectFile,
} from "../src/project/codec.js";

type ToolPayload = {
  success: boolean;
  error?: string;
  entity_ids?: string[];
  warnings?: string[];
  data?: Record<string, any>;
};

async function withMcpClient(
  fn: (call: (name: string, args?: Record<string, unknown>) => Promise<ToolPayload>) => Promise<void>,
): Promise<void> {
  const server = await createCadMcpServer();
  const client = new Client({ name: "fix-2d-session-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const call = async (
      name: string,
      args: Record<string, unknown> = {},
    ): Promise<ToolPayload> => {
      try {
        const response = await client.callTool({ name, arguments: args });
        const [content] = response.content as Array<{ text?: string }>;
        if (response.isError) {
          return { success: false, error: content?.text ?? "Tool error" };
        }
        return JSON.parse(content?.text ?? "{}") as ToolPayload;
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };
    await fn(call);
  } finally {
    await client.close();
    await server.close();
  }
}

function assertClose(actual: number, expected: number, eps = 1e-4, msg?: string): void {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${msg ?? "value"}: expected ${expected}, got ${actual}`,
  );
}

test("CRIT-08: insert_block applies base_point subtraction and per-entity scaling accurately", async () => {
  await withMcpClient(async (call) => {
    const lineId = (await call("create_line", { x1: 100, y1: 100, x2: 120, y2: 100 })).entity_ids![0];
    const circleId = (await call("create_circle", { cx: 110, cy: 100, radius: 5 })).entity_ids![0];
    const arcId = (
      await call("create_arc", {
        cx: 110,
        cy: 100,
        radius: 5,
        startAngle: 0,
        endAngle: Math.PI / 2,
      })
    ).entity_ids![0];
    const rectId = (await call("create_rectangle", { x: 100, y: 100, width: 20, height: 10 })).entity_ids![0];
    const ellId = (
      await call("create_ellipse", { cx: 110, cy: 100, rx: 6, ry: 3, rotation: 0.25 })
    ).entity_ids![0];
    const splId = (
      await call("create_spline", {
        controlPoints: [
          { x: 100, y: 100 },
          { x: 110, y: 110 },
          { x: 120, y: 100 },
        ],
        degree: 2,
      })
    ).entity_ids![0];

    const blk = await call("create_block", {
      name: "BOLT",
      entities: [lineId, circleId, arcId, rectId, ellId, splId],
      base_point: { x: 100, y: 100 },
    });
    assert.equal(blk.success, true);

    // scale = 1 at (50, 50)
    const ins1 = await call("insert_block", {
      block_name: "BOLT",
      position: { x: 50, y: 50 },
      scale: 1,
    });
    assert.equal(ins1.success, true);
    const l1 = (await call("get_entity_properties", { entity_id: ins1.entity_ids![0] })).data!.entity;
    assert.deepEqual(l1.coords, [50, 50, 70, 50]);

    // scale = 2 at (100, 100)
    const ins2 = await call("insert_block", {
      block_name: "BOLT",
      position: { x: 100, y: 100 },
      scale: 2,
    });
    assert.equal(ins2.success, true);
    const [iLine, iCircle, iArc, iRect, iEll, iSpl] = await Promise.all(
      ins2.entity_ids!.map(async (id) => (await call("get_entity_properties", { entity_id: id })).data!.entity),
    );
    assert.deepEqual(iLine.coords, [100, 100, 140, 100]);
    assert.deepEqual(iCircle.coords, [120, 100, 10]);
    assertClose(iArc.coords[0], 120);
    assertClose(iArc.coords[1], 100);
    assertClose(iArc.coords[2], 10);
    assertClose(iArc.coords[3], 0);
    assertClose(iArc.coords[4], Math.PI / 2);
    assert.deepEqual(iRect.coords, [100, 100, 40, 20]);
    assertClose(iEll.coords[0], 120);
    assertClose(iEll.coords[1], 100);
    assertClose(iEll.coords[2], 12);
    assertClose(iEll.coords[3], 6);
    assertClose(iEll.coords[4], 0.25);
    assert.deepEqual(iSpl.coords, [100, 100, 120, 120, 140, 100]);
  });
});

test("CRIT-09 & HIGH-14: 2D constraint solver updates SceneGraph, links update_parameter, and validates inputs", async () => {
  await withMcpClient(async (call) => {
    // Validation rejects nonexistent, empty, mismatched types, and non-positive values
    const bad1 = await call("add_constraint_horizontal", { line_id: "DOES_NOT_EXIST" });
    assert.equal(bad1.success, false);
    const bad2 = await call("add_constraint_parallel", { line_a: "", line_b: "" });
    assert.equal(bad2.success, false);

    const ptId = (await call("create_point", { x: 5, y: 5 })).entity_ids![0];
    const bad3 = await call("add_dimension_radial", { circle_id: ptId, value: -10 });
    assert.equal(bad3.success, false);
    const bad4 = await call("add_dimension_radial", { circle_id: ptId, value: 10 });
    assert.equal(bad4.success, false);

    // Horizontal & vertical & parallel & perpendicular
    const lA = (await call("create_line", { x1: 0, y1: 0, x2: 10, y2: 10 })).entity_ids![0];
    assert.equal((await call("add_constraint_horizontal", { line_id: lA })).success, true);
    let eLA = (await call("get_entity_properties", { entity_id: lA })).data!.entity;
    assertClose(eLA.coords[1], eLA.coords[3], 1e-6, "lA should be horizontal");

    const lB = (await call("create_line", { x1: 0, y1: 20, x2: 10, y2: 30 })).entity_ids![0];
    assert.equal((await call("add_constraint_vertical", { line_id: lB })).success, true);
    const eLB = (await call("get_entity_properties", { entity_id: lB })).data!.entity;
    assertClose(eLB.coords[0], eLB.coords[2], 1e-6, "lB should be vertical");

    const lC = (await call("create_line", { x1: 5, y1: 5, x2: 15, y2: 12 })).entity_ids![0];
    assert.equal((await call("add_constraint_parallel", { line_a: lA, line_b: lC })).success, true);
    let eLC = (await call("get_entity_properties", { entity_id: lC })).data!.entity;
    assertClose(eLC.coords[1], eLC.coords[3], 1e-6, "lC should become parallel to horizontal lA");

    const lD = (await call("create_line", { x1: 0, y1: 0, x2: 8, y2: 6 })).entity_ids![0];
    assert.equal((await call("add_constraint_perpendicular", { line_a: lA, line_b: lD })).success, true);
    const eLD = (await call("get_entity_properties", { entity_id: lD })).data!.entity;
    assertClose(eLD.coords[0], eLD.coords[2], 1e-6, "lD should become perpendicular to horizontal lA");

    // Concentric, radial, diameter, equal, parameter update
    const cA = (await call("create_circle", { cx: 0, cy: 0, radius: 10 })).entity_ids![0];
    const cB = (await call("create_circle", { cx: 50, cy: 50, radius: 20 })).entity_ids![0];
    assert.equal((await call("set_parameter", { name: "hole_r", value: 25, unit: "mm" })).success, true);
    assert.equal(
      (await call("add_dimension_radial", { circle_id: cA, value: 25, parameter: "hole_r" })).success,
      true,
    );
    assert.equal((await call("add_dimension_diameter", { circle_id: cB, value: 100 })).success, true);
    assert.equal((await call("add_constraint_concentric", { circle_a: cA, circle_b: cB })).success, true);

    let eCA = (await call("get_entity_properties", { entity_id: cA })).data!.entity;
    let eCB = (await call("get_entity_properties", { entity_id: cB })).data!.entity;
    assertClose(eCA.coords[2], 25);
    assertClose(eCB.coords[0], 0);
    assertClose(eCB.coords[1], 0);
    assertClose(eCB.coords[2], 50);

    // update_parameter drives geometry
    const upd = await call("update_parameter", { name: "hole_r", new_value: 35 });
    assert.equal(upd.success, true);
    eCA = (await call("get_entity_properties", { entity_id: cA })).data!.entity;
    assertClose(eCA.coords[2], 35);

    // Equal circles
    const cEq = (await call("create_circle", { cx: 80, cy: 0, radius: 5 })).entity_ids![0];
    assert.equal((await call("add_constraint_equal", { entity_a: cA, entity_b: cEq })).success, true);
    const eCEq = (await call("get_entity_properties", { entity_id: cEq })).data!.entity;
    assertClose(eCEq.coords[2], 35);

    // Midpoint & Coincident & Symmetric & Tangent & Fixed & Linear/Angular dimensions
    const mLine = (await call("create_line", { x1: 0, y1: 0, x2: 40, y2: 0 })).entity_ids![0];
    assert.equal((await call("add_constraint_fixed", { entity_id: mLine })).success, true);
    const mPt = (await call("create_point", { x: 99, y: 99 })).entity_ids![0];
    assert.equal((await call("add_constraint_midpoint", { point_id: mPt, line_id: mLine })).success, true);
    const eMPt = (await call("get_entity_properties", { entity_id: mPt })).data!.entity;
    assertClose(eMPt.coords[0], 20);
    assertClose(eMPt.coords[1], 0);

    const p1 = (await call("create_point", { x: 10, y: 10 })).entity_ids![0];
    const p2 = (await call("create_point", { x: 30, y: 40 })).entity_ids![0];
    assert.equal(
      (
        await call("add_constraint_coincident", {
          entity_a: p1,
          point_a: "point",
          entity_b: p2,
          point_b: "point",
        })
      ).success,
      true,
    );
    const eP2 = (await call("get_entity_properties", { entity_id: p2 })).data!.entity;
    assertClose(eP2.coords[0], 10);
    assertClose(eP2.coords[1], 10);

    // Symmetric across Y axis
    const axisY = (await call("create_line", { x1: 0, y1: -50, x2: 0, y2: 50 })).entity_ids![0];
    const symA = (await call("create_point", { x: 15, y: 7 })).entity_ids![0];
    const symB = (await call("create_point", { x: 0, y: 0 })).entity_ids![0];
    assert.equal(
      (await call("add_constraint_symmetric", { entity_a: symA, entity_b: symB, axis: axisY })).success,
      true,
    );
    const eSymB = (await call("get_entity_properties", { entity_id: symB })).data!.entity;
    assertClose(eSymB.coords[0], -15);
    assertClose(eSymB.coords[1], 7);

    // Tangent line-circle
    const tLine = (await call("create_line", { x1: 0, y1: 0, x2: 100, y2: 0 })).entity_ids![0];
    const tCirc = (await call("create_circle", { cx: 30, cy: 25, radius: 10 })).entity_ids![0];
    assert.equal((await call("add_constraint_tangent", { entity_a: tLine, entity_b: tCirc })).success, true);
    const eTCirc = (await call("get_entity_properties", { entity_id: tCirc })).data!.entity;
    assertClose(eTCirc.coords[1], 10);

    // Linear & angular dimensions
    const dp1 = (await call("create_point", { x: 0, y: 0 })).entity_ids![0];
    const dp2 = (await call("create_point", { x: 3, y: 4 })).entity_ids![0];
    assert.equal(
      (await call("add_dimension_linear", { point_a: dp1, point_b: dp2, value: 20 })).success,
      true,
    );
    const eDP2 = (await call("get_entity_properties", { entity_id: dp2 })).data!.entity;
    assertClose(Math.hypot(eDP2.coords[0], eDP2.coords[1]), 20);

    const angA = (await call("create_line", { x1: 0, y1: 0, x2: 10, y2: 0 })).entity_ids![0];
    const angB = (await call("create_line", { x1: 0, y1: 0, x2: 10, y2: 1 })).entity_ids![0];
    assert.equal(
      (await call("add_dimension_angular", { line_a: angA, line_b: angB, value: Math.PI / 3 })).success,
      true,
    );
    const eAngB = (await call("get_entity_properties", { entity_id: angB })).data!.entity;
    const actualAngle = Math.atan2(eAngB.coords[3] - eAngB.coords[1], eAngB.coords[2] - eAngB.coords[0]);
    assertClose(Math.abs(actualAngle), Math.PI / 3);
  });
});

test("CRIT-10: trim and extend compute real intersections and reject invalid cutters/boundaries", async () => {
  await withMcpClient(async (call) => {
    const hLine = (await call("create_line", { x1: 0, y1: 0, x2: 100, y2: 0 })).entity_ids![0];
    const cutterAt25 = (await call("create_line", { x1: 25, y1: -20, x2: 25, y2: 20 })).entity_ids![0];

    // Fake cutter must fail
    const badTrim = await call("trim", { entity_id: hLine, cutting_entities: ["fake-cutter"] });
    assert.equal(badTrim.success, false);

    // Real trim at x=25
    const goodTrim = await call("trim", { entity_id: hLine, cutting_entities: [cutterAt25] });
    assert.equal(goodTrim.success, true);
    const trimmed = (await call("get_entity_properties", { entity_id: hLine })).data!.entity;
    assertClose(trimmed.coords[0], 0);
    assertClose(trimmed.coords[1], 0);
    assertClose(trimmed.coords[2], 25);
    assertClose(trimmed.coords[3], 0);

    // Real extend to x=50
    const shortLine = (await call("create_line", { x1: 0, y1: 0, x2: 10, y2: 0 })).entity_ids![0];
    const boundaryAt50 = (await call("create_line", { x1: 50, y1: -20, x2: 50, y2: 20 })).entity_ids![0];
    const badExt = await call("extend", { entity_id: shortLine, boundary_entities: ["missing-boundary"] });
    assert.equal(badExt.success, false);

    const goodExt = await call("extend", { entity_id: shortLine, boundary_entities: [boundaryAt50] });
    assert.equal(goodExt.success, true);
    const extended = (await call("get_entity_properties", { entity_id: shortLine })).data!.entity;
    assertClose(extended.coords[2], 50);
    assertClose(extended.coords[3], 0);

    // Trim line against circle
    const cBound = (await call("create_circle", { cx: 0, cy: 0, radius: 10 })).entity_ids![0];
    const radialLine = (await call("create_line", { x1: 0, y1: 0, x2: 30, y2: 0 })).entity_ids![0];
    assert.equal((await call("trim", { entity_id: radialLine, cutting_entities: [cBound] })).success, true);
    const trimmedRad = (await call("get_entity_properties", { entity_id: radialLine })).data!.entity;
    assertClose(trimmedRad.coords[2], 10);
  });
});

test("CRIT-11: fillet_2d and chamfer_2d compute true tangent/chamfer geometry, trim source lines, and respect locks", async () => {
  await withMcpClient(async (call) => {
    // Fillet L-corner
    const a = (await call("create_line", { x1: 0, y1: 0, x2: 100, y2: 0 })).entity_ids![0];
    const b = (await call("create_line", { x1: 100, y1: 0, x2: 100, y2: 100 })).entity_ids![0];
    const fillet = await call("fillet_2d", { line_id_a: a, line_id_b: b, radius: 10 });
    assert.equal(fillet.success, true);
    const arc = (await call("get_entity_properties", { entity_id: fillet.entity_ids![0] })).data!.entity;
    assertClose(arc.coords[0], 90);
    assertClose(arc.coords[1], 10);
    assertClose(arc.coords[2], 10);
    assertClose(arc.coords[3], -Math.PI / 2);
    assertClose(arc.coords[4], 0);
    const trimmedA = (await call("get_entity_properties", { entity_id: a })).data!.entity;
    const trimmedB = (await call("get_entity_properties", { entity_id: b })).data!.entity;
    assertClose(trimmedA.coords[2], 90);
    assertClose(trimmedA.coords[3], 0);
    assertClose(trimmedB.coords[0], 100);
    assertClose(trimmedB.coords[1], 10);

    // Reject parallel lines
    const p1 = (await call("create_line", { x1: 0, y1: 0, x2: 50, y2: 0 })).entity_ids![0];
    const p2 = (await call("create_line", { x1: 0, y1: 20, x2: 50, y2: 20 })).entity_ids![0];
    assert.equal((await call("fillet_2d", { line_id_a: p1, line_id_b: p2, radius: 5 })).success, false);
    assert.equal((await call("chamfer_2d", { line_id_a: p1, line_id_b: p2, dist1: 5, dist2: 5 })).success, false);

    // Reject locked layer on line_id_b
    await call("create_layer", { name: "LOCKED_B" });
    const lOpen = (await call("create_line", { x1: 0, y1: 0, x2: 50, y2: 0 })).entity_ids![0];
    const lLock = (await call("create_line", { x1: 50, y1: 0, x2: 50, y2: 50, layer: "LOCKED_B" })).entity_ids![0];
    await call("set_layer_locked", { name: "LOCKED_B", locked: true });
    assert.equal((await call("fillet_2d", { line_id_a: lOpen, line_id_b: lLock, radius: 5 })).success, false);
    assert.equal((await call("chamfer_2d", { line_id_a: lOpen, line_id_b: lLock, dist1: 5, dist2: 5 })).success, false);

    // Chamfer downward vertical + leftward horizontal
    const cA = (await call("create_line", { x1: 0, y1: 100, x2: 0, y2: 0 })).entity_ids![0];
    const cB = (await call("create_line", { x1: 0, y1: 0, x2: -100, y2: 0 })).entity_ids![0];
    const chamfer = await call("chamfer_2d", { line_id_a: cA, line_id_b: cB, dist1: 10, dist2: 20 });
    assert.equal(chamfer.success, true);
    const chLine = (await call("get_entity_properties", { entity_id: chamfer.entity_ids![0] })).data!.entity;
    assertClose(chLine.coords[0], 0);
    assertClose(chLine.coords[1], 10);
    assertClose(chLine.coords[2], -20);
    assertClose(chLine.coords[3], 0);
    const tcA = (await call("get_entity_properties", { entity_id: cA })).data!.entity;
    const tcB = (await call("get_entity_properties", { entity_id: cB })).data!.entity;
    assertClose(tcA.coords[2], 0);
    assertClose(tcA.coords[3], 10);
    assertClose(tcB.coords[0], -20);
    assertClose(tcB.coords[1], 0);
  });
});

test("HIGH-05 & HIGH-06: txnStack clears on project switch, rollback truncates undo, RasterStore persists", async () => {
  const session = new CadSession();
  session.sceneGraph.setProjectName("OrigProj");
  const demLayer = session.rasterStore.attach({
    name: "dem.tif",
    path: "/tmp/dem.tif",
    width: 100,
    height: 100,
    samplesPerPixel: 1,
    bbox: { minX: 0, minY: 0, maxX: 100, maxY: 100 },
  });
  assert.equal(session.rasterStore.list().length, 1);

  // Transaction + undo checkpoint inside txn -> rollback must NOT let undo resurrect entity
  session.beginTransaction();
  const ptId = session.sceneGraph.createPoint([1, 2]);
  session.pushUndoCheckpoint();
  session.rasterStore.attach({
    name: "ortho.tif",
    path: "/tmp/ortho.tif",
    width: 200,
    height: 200,
    samplesPerPixel: 3,
    bbox: { minX: 0, minY: 0, maxX: 200, maxY: 200 },
  });
  session.rollbackTransaction();
  assert.equal(session.sceneGraph.getEntity(ptId), undefined);
  assert.equal(session.rasterStore.list().length, 1);
  assert.equal(session.rasterStore.getApprovedPath(demLayer.id), demLayer.path);
  assert.equal(session.getUndoRedoDepths().undo, 0);
  assert.throws(() => session.undo(), /Nothing to undo/);

  // Serialize/deserialize preserves rasters
  const jsonText = serializeProjectFile(session.exportSnapshot());
  const parsed = parseProjectFileJson(jsonText);
  const restored = new CadSession();
  restored.loadSnapshot(parsed.snapshot);
  assert.equal(restored.rasterStore.list().length, 1);
  assert.equal(restored.rasterStore.list()[0].name, "dem.tif");
  assert.equal(restored.rasterStore.getApprovedPath(demLayer.id), undefined);

  // Backward compatibility: legacy snapshot without rasters field loads cleanly
  const legacyRaw = JSON.parse(jsonText);
  delete legacyRaw.snapshot.rasters;
  const legacyParsed = parseProjectFileJson(JSON.stringify(legacyRaw));
  const legacySession = new CadSession();
  legacySession.rasterStore.attach({
    name: "stale.tif",
    path: "/tmp/stale.tif",
    width: 10,
    height: 10,
    samplesPerPixel: 1,
    bbox: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
  });
  legacySession.loadSnapshot(legacyParsed.snapshot);
  assert.equal(legacySession.rasterStore.list().length, 0);

  // newEmptyScene clears txnStack and rasterStore
  session.beginTransaction();
  session.newEmptyScene("FreshProj");
  assert.equal(session.sceneGraph.getProjectMetadata().name, "FreshProj");
  assert.equal(session.rasterStore.list().length, 0);
  assert.throws(() => session.rollbackTransaction(), /No active transaction/);

  // loadSnapshot clears txnStack
  session.beginTransaction();
  session.loadSnapshot(parsed.snapshot);
  assert.throws(() => session.rollbackTransaction(), /No active transaction/);
});

test("HIGH-07 & HIGH-08: ellipse/spline layer handling, lock enforcement, 2D transforms, and curve length", async () => {
  await withMcpClient(async (call) => {
    // Auto-create layer and default to "0"
    const e0 = (await call("create_ellipse", { cx: 0, cy: 0, rx: 10, ry: 5, rotation: 0 })).entity_ids![0];
    const s0 = (
      await call("create_spline", {
        controlPoints: [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
          { x: 20, y: 0 },
        ],
        degree: 2,
      })
    ).entity_ids![0];
    const eNew = (
      await call("create_ellipse", { cx: 5, cy: 5, rx: 4, ry: 2, layer: "AUTO_ADV" })
    ).entity_ids![0];
    assert.ok(eNew);

    const onZero = await call("find_entities_by_layer", { layer_name: "0" });
    assert.ok(onZero.entity_ids!.includes(e0));
    assert.ok(onZero.entity_ids!.includes(s0));

    // Lock "0" blocks create & delete of ellipse/spline
    await call("set_layer_locked", { name: "0", locked: true });
    assert.equal((await call("create_ellipse", { cx: 0, cy: 0, rx: 5, ry: 3 })).success, false);
    assert.equal((await call("delete_entity", { entity_id: e0 })).success, false);
    await call("set_layer_locked", { name: "0", locked: false });

    // Curve length for ellipse and spline
    const eLen = (await call("get_curve_length", { entity_id: e0 })).data!.length;
    // Exact perimeter of rx=10, ry=5 is ~48.4422411
    assertClose(eLen, 48.44224, 1e-3);
    const sLen = (await call("get_curve_length", { entity_id: s0 })).data!.length;
    assertClose(sLen, 20, 1e-3);

    // 2D transforms on ellipse and spline
    assert.equal(
      (
        await call("mirror_2d", {
          entity_ids: [e0, s0],
          axis_start: { x: 0, y: -10 },
          axis_end: { x: 0, y: 10 },
        })
      ).success,
      true,
    );
    assert.equal(
      (
        await call("array_rectangular", {
          entity_ids: [e0, s0],
          rows: 2,
          cols: 2,
          dx: 30,
          dy: 30,
        })
      ).success,
      true,
    );
    assert.equal(
      (
        await call("array_polar", {
          entity_ids: [e0, s0],
          center: { x: 0, y: 0 },
          count: 3,
        })
      ).success,
      true,
    );
    assert.equal((await call("offset", { entity_id: e0, distance: 2, side: "outside" })).success, true);
    assert.equal((await call("offset", { entity_id: s0, distance: 2, side: "left" })).success, true);
  });
});

test("HIGH-10, HIGH-11, HIGH-12, MED-12: atomic lock checks, delete_layer target lock, coords validation, rename_layer order", async () => {
  await withMcpClient(async (call) => {
    await call("create_layer", { name: "LOCK_L" });
    await call("create_layer", { name: "TARGET_L" });
    const uLine = (await call("create_line", { x1: 0, y1: 0, x2: 10, y2: 0 })).entity_ids![0];
    const lLine = (await call("create_line", { x1: 0, y1: 10, x2: 10, y2: 10, layer: "LOCK_L" })).entity_ids![0];
    await call("set_layer_locked", { name: "LOCK_L", locked: true });

    // set_entity_layer must be atomic
    const moveRes = await call("set_entity_layer", {
      entity_ids: [uLine, lLine],
      layer_name: "TARGET_L",
    });
    assert.equal(moveRes.success, false);
    assert.equal((await call("get_entity_properties", { entity_id: uLine })).data!.entity.layer, "0");

    // mirror_2d, array_rectangular, array_polar must be atomic
    const countBefore = (await call("list_entities")).data!.count;
    assert.equal(
      (
        await call("mirror_2d", {
          entity_ids: [uLine, lLine],
          axis_start: { x: 0, y: 0 },
          axis_end: { x: 0, y: 10 },
        })
      ).success,
      false,
    );
    assert.equal(
      (await call("array_rectangular", { entity_ids: [uLine, lLine], rows: 2, cols: 2, dx: 5, dy: 5 })).success,
      false,
    );
    assert.equal(
      (await call("array_polar", { entity_ids: [uLine, lLine], center: { x: 0, y: 0 }, count: 3 })).success,
      false,
    );
    assert.equal((await call("list_entities")).data!.count, countBefore);

    // MED-12: rename_layer checks nonexistent, "0", locked BEFORE same-name short-circuit
    assert.equal((await call("rename_layer", { old_name: "NO_SUCH", new_name: "NO_SUCH" })).success, false);
    assert.equal((await call("rename_layer", { old_name: "0", new_name: "0" })).success, false);
    assert.equal((await call("rename_layer", { old_name: "LOCK_L", new_name: "LOCK_L" })).success, false);
    assert.equal((await call("rename_layer", { old_name: "TARGET_L", new_name: "TARGET_L" })).success, true);

    // HIGH-11: delete_layer checks "0" lock when moving entities
    await call("create_layer", { name: "TEMP_L" });
    await call("create_point", { x: 1, y: 1, layer: "TEMP_L" });
    await call("set_layer_locked", { name: "0", locked: true });
    assert.equal((await call("delete_layer", { name: "TEMP_L" })).success, false);
    await call("set_layer_locked", { name: "0", locked: false });
    assert.equal((await call("delete_layer", { name: "TEMP_L" })).success, true);

    // HIGH-12: set_entity_property validates coords and supports polygon.closed
    const circId = (await call("create_circle", { cx: 0, cy: 0, radius: 10 })).entity_ids![0];
    assert.equal(
      (await call("set_entity_property", { entity_id: circId, property: "coords", value: [0, 0, -50] })).success,
      false,
    );
    assert.equal(
      (await call("set_entity_property", { entity_id: circId, property: "coords", value: [] })).success,
      false,
    );
    assert.equal(
      (await call("set_entity_property", { entity_id: circId, property: "coords", value: [1, 2, 15] })).success,
      true,
    );
    const polyId = (
      await call("create_polygon", {
        points: [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
          { x: 10, y: 10 },
        ],
        closed: true,
      })
    ).entity_ids![0];
    const closeRes = await call("set_entity_property", {
      entity_id: polyId,
      property: "closed",
      value: false,
    });
    assert.equal(closeRes.success, true);
    assert.equal(closeRes.data!.entity.properties.closed, false);
  });
});

test("HIGH-13, MED-16, MED-17, LOW-04: blocks snapshot templates, edit_block, deduplicated attributes, groups integrity", async () => {
  await withMcpClient(async (call) => {
    // create_block rejects unknown entities
    assert.equal(
      (await call("create_block", { name: "BAD", entities: ["no-such"], base_point: { x: 0, y: 0 } })).success,
      false,
    );

    const src = (await call("create_circle", { cx: 10, cy: 10, radius: 5 })).entity_ids![0];
    assert.equal(
      (await call("create_block", { name: "PART", entities: [src], base_point: { x: 10, y: 10 } })).success,
      true,
    );

    // define_attribute deduplicates by tag
    await call("define_attribute", { block_name: "PART", tag: "PART_NO", prompt: "Part #", default_value: "P-01" });
    const attrUpd = await call("define_attribute", {
      block_name: "PART",
      tag: "PART_NO",
      prompt: "Part Number",
      default_value: "P-02",
    });
    assert.equal(attrUpd.data!.block.attributes.length, 1);
    assert.equal(attrUpd.data!.block.attributes[0].defaultValue, "P-02");

    // Same-name create_block preserves attributes
    const recreated = await call("create_block", { name: "PART", entities: [src], base_point: { x: 10, y: 10 } });
    assert.equal(recreated.data!.block.attributes.length, 1);

    // Delete source entity -> insert_block still works via stored templates and instantiates attributes
    assert.equal((await call("delete_entity", { entity_id: src })).success, true);
    const ins = await call("insert_block", {
      block_name: "PART",
      position: { x: 50, y: 50 },
      attributes: { PART_NO: "P-99" },
    });
    assert.equal(ins.success, true);
    assert.equal(ins.entity_ids!.length, 1);
    assert.equal(ins.data!.attributes.PART_NO, "P-99");
    const cloned = (await call("get_entity_properties", { entity_id: ins.entity_ids![0] })).data!.entity;
    assert.equal(cloned.properties.blockAttributes.PART_NO, "P-99");

    // edit_block updates base_point and entities
    const newEnt = (await call("create_line", { x1: 0, y1: 0, x2: 10, y2: 0 })).entity_ids![0];
    const edited = await call("edit_block", {
      block_name: "PART",
      entities: [newEnt],
      base_point: { x: 0, y: 0 },
    });
    assert.equal(edited.success, true);
    assert.deepEqual(edited.data!.block.basePoint, { x: 0, y: 0 });
    assert.deepEqual(edited.data!.block.entities, [newEnt]);

    // Groups: validate IDs, cascade delete, explode_block rejects regular group, ungroup returns error
    assert.equal((await call("create_group", { entity_ids: [newEnt, "ghost"] })).success, false);
    const g = await call("create_group", { entity_ids: [newEnt], name: "regular" });
    assert.equal(g.success, true);
    const groupId = g.data!.group.id;

    assert.equal((await call("explode_block", { instance_id: groupId })).success, false);
    assert.equal((await call("explode_block", { instance_id: ins.data!.group_id })).success, true);

    await call("delete_entity", { entity_id: newEnt });
    const sel = await call("select_group", { group_id: groupId });
    assert.deepEqual(sel.entity_ids, []);

    const missingUngroup = await call("ungroup", { group_id: "missing-group" });
    assert.equal(missingUngroup.success, false);
    assert.ok(missingUngroup.error);
  });
});

test("MED-10, MED-13, MED-14, MED-15, MED-18, MED-20, LOW-03/04/05: boundaries, hidden layers, arcs, offset, DXF/project path", async () => {
  // MED-14: getCurveLengthValue for zero-span and > 2pi arcs
  assert.equal(getCurveLengthValue({ id: "a0", type: "arc", coords: [0, 0, 10, 0, 0] }), 0);
  assertClose(
    getCurveLengthValue({ id: "a3pi", type: "arc", coords: [0, 0, 10, 0, 3 * Math.PI] }),
    10 * Math.PI,
  );

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-fix2d-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  try {
    await withMcpClient(async (call) => {
      // MED-14 create_arc rejects zero span and normalizes > 2pi
      assert.equal(
        (await call("create_arc", { cx: 0, cy: 0, radius: 10, startAngle: 0, endAngle: 0 })).success,
        false,
      );
      const aBig = (
        await call("create_arc", { cx: 0, cy: 0, radius: 10, startAngle: 0, endAngle: 3 * Math.PI })
      ).entity_ids![0];
      assertClose((await call("get_curve_length", { entity_id: aBig })).data!.length, 10 * Math.PI);

      // LOW-03: polygon min 3, polyline min 2, rectangle cornerRadius <= min(w,h)/2
      assert.equal((await call("create_polygon", { points: [{ x: 0, y: 0 }, { x: 1, y: 0 }], closed: true })).success, false);
      assert.equal((await call("create_polyline", { points: [{ x: 0, y: 0 }], closed: false })).success, false);
      assert.equal(
        (await call("create_rectangle", { x: 0, y: 0, width: 10, height: 10, cornerRadius: 50 })).success,
        false,
      );

      // MED-15: inward offset inverting closed square must fail
      const sqId = (
        await call("create_polygon", {
          points: [
            { x: 0, y: 0 },
            { x: 20, y: 0 },
            { x: 20, y: 20 },
            { x: 0, y: 20 },
          ],
          closed: true,
        })
      ).entity_ids![0];
      assert.equal((await call("offset", { entity_id: sqId, distance: 15, side: "inside" })).success, false);
      assert.equal((await call("offset", { entity_id: sqId, distance: 2, side: "inside" })).success, true);

      // MED-18: negative lineweight & invalid spline degree
      assert.equal((await call("set_entity_lineweight", { entity_ids: [sqId], lineweight: -2.5 })).success, false);
      assert.equal(
        (
          await call("create_spline", {
            controlPoints: [
              { x: 0, y: 0 },
              { x: 10, y: 0 },
            ],
            degree: 5,
          })
        ).success,
        false,
      );

      // LOW-04: all-unknown batch property returns failure; array_polar angle=0 fails
      assert.equal((await call("set_entity_color", { entity_ids: ["ghost-1"], color: "#111111" })).success, false);
      assert.equal(
        (await call("array_polar", { entity_ids: [sqId], center: { x: 0, y: 0 }, count: 3, angle: 0 })).success,
        false,
      );

      // MED-10 & MED-13: list_entities include_3d & hidden layer filtering across queries
      await call("create_box", { width: 10, height: 10, depth: 10 });
      const only2d = await call("list_entities");
      const with3d = await call("list_entities", { include_3d: true });
      assert.equal(with3d.data!.count, only2d.data!.count + 1);

      await call("create_layer", { name: "HIDDEN_L" });
      const hidPt = (await call("create_point", { x: 500, y: 500, layer: "HIDDEN_L" })).entity_ids![0];
      await call("set_layer_visible", { name: "HIDDEN_L", visible: false });
      assert.equal((await call("find_entities_by_layer", { layer_name: "HIDDEN_L" })).data!.count, 0);
      assert.equal(
        (await call("find_entities_by_layer", { layer_name: "HIDDEN_L", include_hidden: true })).data!.count,
        1,
      );
      assert.equal(
        (await call("find_entities_in_region", { x1: 490, y1: 490, x2: 510, y2: 510 })).data!.count,
        0,
      );
      assert.equal(
        (
          await call("find_entities_in_region", {
            x1: 490,
            y1: 490,
            x2: 510,
            y2: 510,
            include_hidden: true,
          })
        ).data!.count,
        1,
      );
      const bboxVisible = (await call("get_bounding_box")).data!.bbox;
      assert.ok(bboxVisible.maxX < 100, "hidden point at 500 must not expand default bbox");
      const bboxHidden = (await call("get_bounding_box", { include_hidden: true })).data!.bbox;
      assertClose(bboxHidden.maxX, 500);
      assert.ok(hidPt);

      // MED-20: export_dxf / import_dxf path support + hidden filtering + layerColors
      await call("create_layer", { name: "COLORED_L", color: "#ff0000" });
      await call("create_line", { x1: 0, y1: 0, x2: 15, y2: 0, layer: "COLORED_L" });
      const dxfPath = path.join(tmpDir, "nested", "out.dxf");
      const expRes = await call("export_dxf", { path: dxfPath });
      assert.equal(expRes.success, true);
      assert.equal(existsSync(dxfPath), true);
      const dxfContent = await readFile(dxfPath, "utf8");
      assert.ok(!dxfContent.includes("HIDDEN_L"), "hidden layer excluded from default DXF export");

      // Import DXF into a fresh project and verify layerColors are restored
      await call("new_project", { name: "DxfRoundtrip" });
      const impRes = await call("import_dxf", { path: dxfPath });
      assert.equal(impRes.success, true);
      assert.ok(impRes.entity_ids!.length >= 1);
      const layersAfter = (await call("list_layers")).data!.layers as Array<{ name: string; color?: string }>;
      const coloredLayer = layersAfter.find((l) => l.name === "COLORED_L");
      assert.ok(coloredLayer, "COLORED_L layer should be imported");
      assert.equal(coloredLayer?.color?.toLowerCase(), "#ff0000");

      // LOW-05: save_project auto-creates parent dirs & rejects empty path
      assert.equal((await call("save_project", { path: "" })).success, false);
      const projPath = path.join(tmpDir, "deep", "subdir", "proj.cad.json");
      assert.equal((await call("save_project", { path: projPath })).success, true);
      assert.equal(existsSync(projPath), true);
    });
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("P1-3: CadSession clears OCCT shapeCache on snapshot restore, load, newEmptyScene, undo/redo, and rollback", async () => {
  const session = new CadSession();
  const box1Id = session.geometryEngine.createSolid({ type: "box", coords: [0, 0, 0, 10, 10, 10] });
  const box2Id = session.geometryEngine.createSolid({ type: "box", coords: [20, 0, 0, 10, 10, 10] });

  // 1. Direct cache invalidation across every state replacement path
  const snapA = session.exportSnapshot();
  const sceneSnapA = session.sceneGraph.exportSnapshot();

  session.geometryEngine.registerShape(box1Id, { mock: "v1" });
  assert.ok(session.geometryEngine.getCachedShape(box1Id));
  session.restoreSnapshot(snapA);
  assert.equal(session.geometryEngine.getCachedShape(box1Id), undefined, "restoreSnapshot must clear shapeCache");

  session.geometryEngine.registerShape(box1Id, { mock: "v2" });
  session.loadSceneSnapshot(sceneSnapA);
  assert.equal(session.geometryEngine.getCachedShape(box1Id), undefined, "loadSceneSnapshot must clear shapeCache");

  session.geometryEngine.registerShape(box1Id, { mock: "v3" });
  session.loadSnapshot(snapA);
  assert.equal(session.geometryEngine.getCachedShape(box1Id), undefined, "loadSnapshot(session) must clear shapeCache");

  session.geometryEngine.registerShape(box1Id, { mock: "v4" });
  session.loadSnapshot(sceneSnapA);
  assert.equal(session.geometryEngine.getCachedShape(box1Id), undefined, "loadSnapshot(scene) must clear shapeCache");

  // undo / redo
  session.pushUndoCheckpoint();
  session.geometryEngine.registerShape(box1Id, { mock: "v5" });
  session.undo();
  assert.equal(session.geometryEngine.getCachedShape(box1Id), undefined, "undo must clear shapeCache");
  session.geometryEngine.registerShape(box1Id, { mock: "v6" });
  session.redo();
  assert.equal(session.geometryEngine.getCachedShape(box1Id), undefined, "redo must clear shapeCache");

  // transaction rollback
  session.beginTransaction();
  session.geometryEngine.registerShape(box1Id, { mock: "v7" });
  session.rollbackTransaction();
  assert.equal(session.geometryEngine.getCachedShape(box1Id), undefined, "rollbackTransaction must clear shapeCache");

  // newEmptyScene
  session.geometryEngine.registerShape(box1Id, { mock: "v8" });
  session.newEmptyScene("Cleared");
  assert.equal(session.geometryEngine.getCachedShape(box1Id), undefined, "newEmptyScene must clear shapeCache");

  // 2. End-to-end OCCT distance query with same entity ID moved in loaded snapshot
  session.loadSnapshot(snapA);
  const oc = await session.geometryEngine.ensureOcctModule();
  if (oc) {
    const e1Before = session.geometryEngine.getSolid(box1Id)!;
    const e2Before = session.geometryEngine.getSolid(box2Id)!;
    const d1 = await session.geometryEngine.measureMinimumDistanceAsync(e1Before, e2Before);
    assert.ok(d1 !== null);
    assertClose(d1!, 10, 1e-3, "initial gap between X=[0..10] and X=[20..30] should be 10mm");
    assert.ok(session.geometryEngine.getCachedShape(box1Id), "box1 shape should be cached after query");

    // Move the SAME entity ID box1Id to X=100 in a new snapshot
    const movedSnap = JSON.parse(JSON.stringify(snapA)) as typeof snapA;
    const movedBox = movedSnap.scene.entities.find((e) => e.id === box1Id)!;
    movedBox.coords = [100, 0, 0, 10, 10, 10];
    session.loadSnapshot(movedSnap);
    assert.equal(session.geometryEngine.getCachedShape(box1Id), undefined);

    const e1After = session.geometryEngine.getSolid(box1Id)!;
    const e2After = session.geometryEngine.getSolid(box2Id)!;
    const d2 = await session.geometryEngine.measureMinimumDistanceAsync(e1After, e2After);
    assert.ok(d2 !== null);
    assertClose(d2!, 70, 1e-3, "gap after loading moved snapshot for same ID should be 70mm, not stale 10mm");
  }
});

test("P2-3: Unsatisfiable constraints on fixed/locked geometry report true residuals, reject and roll back", async () => {
  // 1. Direct ConstraintSolver tests covering all constraint branches on fixed entities
  const session = new CadSession();
  const diagId = session.sceneGraph.createLine([0, 0, 10, 10]);
  session.constraintSolver.addConstraint("fixed", [diagId]);

  // Adding unsatisfied horizontal/vertical to fixed diagonal throws and rolls back
  assert.throws(
    () => session.constraintSolver.addConstraint("horizontal", [diagId]),
    /cannot be satisfied/i,
  );
  assert.equal(session.constraintSolver.listConstraints().length, 1);
  assert.deepEqual(session.sceneGraph.getEntity(diagId)!.coords, [0, 0, 10, 10]);

  // Bypass addConstraint via parametricEngine to verify solveAll() directly reports exact residual
  const hRec = session.parametricEngine.addConstraint({
    id: "raw-h",
    type: "horizontal",
    entities: [diagId],
  });
  const hSolve = session.constraintSolver.solveAll();
  assert.equal(hSolve.converged, false);
  assertClose(hSolve.maxResidual, 10, 1e-6, "horizontal residual on (0,0)-(10,10) must be |y2-y1|=10");
  assert.deepEqual(session.sceneGraph.getEntity(diagId)!.coords, [0, 0, 10, 10]);
  session.parametricEngine.deleteConstraint(hRec.id);

  // Already-horizontal fixed line succeeds with residual 0
  const horizId = session.sceneGraph.createLine([0, 5, 10, 5]);
  session.constraintSolver.addConstraint("fixed", [horizId]);
  assert.ok(session.constraintSolver.addConstraint("horizontal", [horizId]));

  // Verify every single constraint type reports non-zero residual & rejects on fixed geometry
  const checkUnsatisfiedFixed = (
    label: string,
    setup: (s: CadSession) => { type: string; entities: string[]; data?: Record<string, unknown> },
  ) => {
    const s = new CadSession();
    const spec = setup(s);
    const beforeCoords = spec.entities.map((id) => [...s.sceneGraph.getEntity(id)!.coords]);
    const countBefore = s.constraintSolver.listConstraints().length;

    assert.throws(
      () => s.constraintSolver.addConstraint(spec.type, spec.entities, spec.data),
      /cannot be satisfied/i,
      `${label}: addConstraint must throw`,
    );
    assert.equal(
      s.constraintSolver.listConstraints().length,
      countBefore,
      `${label}: failed constraint must be rolled back`,
    );

    const raw = s.parametricEngine.addConstraint({
      id: `raw-${label}`,
      type: spec.type,
      entities: spec.entities,
      data: spec.data,
    });
    const res = s.constraintSolver.solveAll();
    assert.equal(res.converged, false, `${label}: solveAll must report converged=false`);
    assert.ok(res.maxResidual > 1e-3, `${label}: maxResidual must be > 0, got ${res.maxResidual}`);
    spec.entities.forEach((id, i) => {
      assert.deepEqual(
        s.sceneGraph.getEntity(id)!.coords,
        beforeCoords[i],
        `${label}: fixed entity ${id} coords must remain unchanged`,
      );
    });
    s.parametricEngine.deleteConstraint(raw.id);
  };

  checkUnsatisfiedFixed("vertical", (s) => {
    const l = s.sceneGraph.createLine([0, 0, 10, 10]);
    s.constraintSolver.addConstraint("fixed", [l]);
    return { type: "vertical", entities: [l] };
  });

  checkUnsatisfiedFixed("parallel", (s) => {
    const a = s.sceneGraph.createLine([0, 0, 10, 0]);
    const b = s.sceneGraph.createLine([0, 0, 0, 10]);
    s.constraintSolver.addConstraint("fixed", [a]);
    s.constraintSolver.addConstraint("fixed", [b]);
    return { type: "parallel", entities: [a, b] };
  });

  checkUnsatisfiedFixed("perpendicular", (s) => {
    const a = s.sceneGraph.createLine([0, 0, 10, 0]);
    const b = s.sceneGraph.createLine([0, 5, 10, 5]);
    s.constraintSolver.addConstraint("fixed", [a]);
    s.constraintSolver.addConstraint("fixed", [b]);
    return { type: "perpendicular", entities: [a, b] };
  });

  checkUnsatisfiedFixed("coincident", (s) => {
    const a = s.sceneGraph.createPoint([0, 0]);
    const b = s.sceneGraph.createPoint([3, 4]);
    s.constraintSolver.addConstraint("fixed", [a]);
    s.constraintSolver.addConstraint("fixed", [b]);
    return { type: "coincident", entities: [a, b], data: { point_a: "point", point_b: "point" } };
  });

  checkUnsatisfiedFixed("concentric", (s) => {
    const a = s.sceneGraph.createCircle([0, 0, 5]);
    const b = s.sceneGraph.createCircle([6, 8, 10]);
    s.constraintSolver.addConstraint("fixed", [a]);
    s.constraintSolver.addConstraint("fixed", [b]);
    return { type: "concentric", entities: [a, b] };
  });

  checkUnsatisfiedFixed("tangent-line-circle", (s) => {
    const l = s.sceneGraph.createLine([0, 0, 100, 0]);
    const c = s.sceneGraph.createCircle([30, 25, 10]);
    s.constraintSolver.addConstraint("fixed", [l]);
    s.constraintSolver.addConstraint("fixed", [c]);
    return { type: "tangent", entities: [l, c] };
  });

  checkUnsatisfiedFixed("tangent-circle-circle", (s) => {
    const c1 = s.sceneGraph.createCircle([0, 0, 10]);
    const c2 = s.sceneGraph.createCircle([50, 0, 10]);
    s.constraintSolver.addConstraint("fixed", [c1]);
    s.constraintSolver.addConstraint("fixed", [c2]);
    return { type: "tangent", entities: [c1, c2] };
  });

  checkUnsatisfiedFixed("equal-lines", (s) => {
    const a = s.sceneGraph.createLine([0, 0, 10, 0]);
    const b = s.sceneGraph.createLine([0, 5, 25, 5]);
    s.constraintSolver.addConstraint("fixed", [a]);
    s.constraintSolver.addConstraint("fixed", [b]);
    return { type: "equal", entities: [a, b] };
  });

  checkUnsatisfiedFixed("equal-circles", (s) => {
    const a = s.sceneGraph.createCircle([0, 0, 5]);
    const b = s.sceneGraph.createCircle([20, 0, 12]);
    s.constraintSolver.addConstraint("fixed", [a]);
    s.constraintSolver.addConstraint("fixed", [b]);
    return { type: "equal", entities: [a, b] };
  });

  checkUnsatisfiedFixed("symmetric", (s) => {
    const axis = s.sceneGraph.createLine([0, -50, 0, 50]);
    const a = s.sceneGraph.createPoint([15, 7]);
    const b = s.sceneGraph.createPoint([0, 0]);
    s.constraintSolver.addConstraint("fixed", [a]);
    s.constraintSolver.addConstraint("fixed", [b]);
    return { type: "symmetric", entities: [a, b, axis] };
  });

  checkUnsatisfiedFixed("midpoint", (s) => {
    const pt = s.sceneGraph.createPoint([0, 10]);
    const l = s.sceneGraph.createLine([0, 0, 20, 0]);
    s.constraintSolver.addConstraint("fixed", [pt]);
    s.constraintSolver.addConstraint("fixed", [l]);
    return { type: "midpoint", entities: [pt, l] };
  });

  checkUnsatisfiedFixed("dimension_linear-points", (s) => {
    const a = s.sceneGraph.createPoint([0, 0]);
    const b = s.sceneGraph.createPoint([3, 4]);
    s.constraintSolver.addConstraint("fixed", [a]);
    s.constraintSolver.addConstraint("fixed", [b]);
    return { type: "dimension_linear", entities: [a, b], data: { value: 20 } };
  });

  checkUnsatisfiedFixed("dimension_linear-line", (s) => {
    const l = s.sceneGraph.createLine([0, 0, 10, 0]);
    s.constraintSolver.addConstraint("fixed", [l]);
    return { type: "dimension_linear", entities: [l, l], data: { value: 30 } };
  });

  checkUnsatisfiedFixed("dimension_angular", (s) => {
    const a = s.sceneGraph.createLine([0, 0, 10, 0]);
    const b = s.sceneGraph.createLine([0, 0, 10, 1]);
    s.constraintSolver.addConstraint("fixed", [a]);
    s.constraintSolver.addConstraint("fixed", [b]);
    return { type: "dimension_angular", entities: [a, b], data: { value: Math.PI / 3 } };
  });

  checkUnsatisfiedFixed("dimension_radial", (s) => {
    const c = s.sceneGraph.createCircle([0, 0, 10]);
    s.constraintSolver.addConstraint("fixed", [c]);
    return { type: "dimension_radial", entities: [c], data: { value: 25 } };
  });

  checkUnsatisfiedFixed("dimension_diameter", (s) => {
    const c = s.sceneGraph.createCircle([0, 0, 10]);
    s.constraintSolver.addConstraint("fixed", [c]);
    return { type: "dimension_diameter", entities: [c], data: { value: 50 } };
  });

  // 2. MCP tool-level tests: fixed diagonal line, locked layer line, and conflicting constraints rollback
  await withMcpClient(async (call) => {
    // Fixed diagonal line rejected via MCP tool
    const fixedDiag = (await call("create_line", { x1: 0, y1: 0, x2: 10, y2: 10 })).entity_ids![0];
    assert.equal((await call("add_constraint_fixed", { entity_id: fixedDiag })).success, true);
    const badH = await call("add_constraint_horizontal", { line_id: fixedDiag });
    assert.equal(badH.success, false);
    assert.match(badH.error ?? "", /residual/i);
    const afterFixedDiag = (await call("get_entity_properties", { entity_id: fixedDiag })).data!.entity;
    assert.deepEqual(afterFixedDiag.coords, [0, 0, 10, 10]);

    // Locked-layer diagonal line rejected via MCP tool
    await call("create_layer", { name: "LOCKED_CONSTR" });
    const lockedDiag = (
      await call("create_line", { x1: 0, y1: 0, x2: 10, y2: 15, layer: "LOCKED_CONSTR" })
    ).entity_ids![0];
    await call("set_layer_locked", { name: "LOCKED_CONSTR", locked: true });
    const badLockedH = await call("add_constraint_horizontal", { line_id: lockedDiag });
    assert.equal(badLockedH.success, false);
    const afterLockedDiag = (await call("get_entity_properties", { entity_id: lockedDiag })).data!.entity;
    assert.deepEqual(afterLockedDiag.coords, [0, 0, 10, 15]);

    // Conflicting constraints on free line (horizontal then vertical) rolls back geometry & constraint
    const freeLine = (await call("create_line", { x1: 0, y1: 0, x2: 10, y2: 10 })).entity_ids![0];
    assert.equal((await call("add_constraint_horizontal", { line_id: freeLine })).success, true);
    const afterH = (await call("get_entity_properties", { entity_id: freeLine })).data!.entity;
    assertClose(afterH.coords[1], afterH.coords[3], 1e-6);

    const conflictV = await call("add_constraint_vertical", { line_id: freeLine });
    assert.equal(conflictV.success, false);
    const afterConflict = (await call("get_entity_properties", { entity_id: freeLine })).data!.entity;
    assert.deepEqual(afterConflict.coords, afterH.coords, "failed conflicting constraint must restore geometry");
  });
});

test("save_project writes pretty-printed JSON identical to codec round-trip and reloads cleanly via load_project", async () => {
  const session = new CadSession();
  session.sceneGraph.setProjectName("DirectSaveProj");
  session.sceneGraph.createLayer("WALLS", { color: "#00ff00" });
  const lineId = session.sceneGraph.createLine([0, 0, 25, 10], { layer: "WALLS" });
  const circleId = session.sceneGraph.createCircle([5, 5, 3], { layer: "0" });
  session.rasterStore.attach({
    name: "site.tif",
    path: "/tmp/site.tif",
    width: 64,
    height: 64,
    samplesPerPixel: 1,
    bbox: { minX: 0, minY: 0, maxX: 64, maxY: 64 },
  });

  const server = new McpServer({ name: "save-project-equivalence-test", version: "1.0.0" });
  registerProjectFileTools(server, session);
  const client = new Client({ name: "save-project-equivalence-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cad-save-eq-"));
  const previousWorkspace = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  const filePath = path.join(tmpDir, "nested", "project.cad.json");

  try {
    const snapshotBeforeSave = session.exportSnapshot();
    const saveRes = await client.callTool({ name: "save_project", arguments: { path: filePath } });
    assert.equal(saveRes.isError ?? false, false);

    const diskText = await readFile(filePath, "utf8");
    const savedParsed = JSON.parse(diskText) as { savedAt: string };
    assert.equal(diskText, JSON.stringify(savedParsed, null, 2));
    const expectedObject = parseProjectFileJson(
      serializeProjectFile(snapshotBeforeSave, new Date(savedParsed.savedAt)),
    );
    assert.deepEqual(savedParsed, expectedObject);
    assert.deepEqual(parseProjectFileJson(diskText), expectedObject);

    // Also verify createProjectFile produces the same structure as serializeProjectFile
    const fixedDate = new Date("2026-01-01T00:00:00.000Z");
    assert.equal(
      JSON.stringify(createProjectFile(snapshotBeforeSave, fixedDate)),
      serializeProjectFile(snapshotBeforeSave, fixedDate),
    );

    // Clear session and reload via load_project
    const newRes = await client.callTool({ name: "new_project", arguments: { name: "Cleared" } });
    assert.equal(newRes.isError ?? false, false);
    assert.equal(session.sceneGraph.listEntities().length, 0);
    assert.equal(session.rasterStore.list().length, 0);

    const loadRes = await client.callTool({ name: "load_project", arguments: { path: filePath } });
    assert.equal(loadRes.isError ?? false, false);
    assert.equal(session.sceneGraph.getProjectMetadata().name, "DirectSaveProj");
    assert.equal(session.sceneGraph.getLayers().get("WALLS")?.color, "#00ff00");
    assert.equal(session.sceneGraph.getEntity(lineId)?.layer, "WALLS");
    assert.equal(session.sceneGraph.getEntity(circleId)?.layer, "0");
    assert.equal(session.rasterStore.list().length, 1);
    assert.equal(session.rasterStore.list()[0].name, "site.tif");
  } finally {
    if (previousWorkspace === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = previousWorkspace;
    await client.close();
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("save_project validates the saved JSON and avoids double JSON.stringify", async () => {
  const session = new CadSession();
  session.sceneGraph.setProjectName("SinglePassSaveProj");
  session.sceneGraph.createLine([0, 0, 10, 10]);
  session.sceneGraph.createCircle([5, 5, 2]);

  const server = new McpServer({ name: "save-project-perf-test", version: "1.0.0" });
  registerProjectFileTools(server, session);
  const client = new Client({ name: "save-project-perf-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cad-save-single-pass-"));
  const previousWorkspace = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  const filePath = path.join(tmpDir, "project.cad.json");

  const origParse = cadProjectFileV1Schema.parse.bind(cadProjectFileV1Schema);
  const origStringify = JSON.stringify;
  let schemaParseCalls = 0;
  let projectEnvelopeStringifyCalls = 0;

  try {
    (cadProjectFileV1Schema as { parse: typeof cadProjectFileV1Schema.parse }).parse = ((...args: Parameters<typeof cadProjectFileV1Schema.parse>) => {
      schemaParseCalls++;
      return origParse(...args);
    }) as typeof cadProjectFileV1Schema.parse;

    JSON.stringify = ((value: unknown, replacer?: unknown, space?: unknown) => {
      if (
        value !== null &&
        typeof value === "object" &&
        "format" in value &&
        (value as Record<string, unknown>).format === "cad-mcp-project"
      ) {
        projectEnvelopeStringifyCalls++;
      }
      return origStringify(value, replacer as never, space as never);
    }) as typeof JSON.stringify;

    const saveRes = await client.callTool({ name: "save_project", arguments: { path: filePath } });
    assert.equal(saveRes.isError ?? false, false);
    assert.equal(schemaParseCalls, 0, "save_project must validate in memory without re-parsing via cadProjectFileV1Schema.parse");
    assert.equal(projectEnvelopeStringifyCalls, 1, "save_project must serialize the project envelope only once");

    // Verify load_project still validates via cadProjectFileV1Schema.parse
    const loadRes = await client.callTool({ name: "load_project", arguments: { path: filePath } });
    assert.equal(loadRes.isError ?? false, false);
    assert.equal(schemaParseCalls, 1, "load_project must still validate via cadProjectFileV1Schema.parse");
  } finally {
    (cadProjectFileV1Schema as { parse: typeof cadProjectFileV1Schema.parse }).parse = origParse;
    JSON.stringify = origStringify;
    if (previousWorkspace === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = previousWorkspace;
    await client.close();
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("array_rectangular and array_polar enforce dimension and created-entity caps", async () => {
  await withMcpClient(async (call) => {
    const seedId = (await call("create_point", { x: 0, y: 0 })).entity_ids![0];
    assert.equal((await call("list_entities")).data!.count, 1);

    // Oversized single dimension rejected by schema validation
    const tooManyRows = await call("array_rectangular", {
      entity_ids: [seedId],
      rows: 1001,
      cols: 1,
      dx: 1,
      dy: 1,
    });
    assert.equal(tooManyRows.success, false);

    const tooManyCols = await call("array_rectangular", {
      entity_ids: [seedId],
      rows: 1,
      cols: 1001,
      dx: 1,
      dy: 1,
    });
    assert.equal(tooManyCols.success, false);

    const tooManyPolar = await call("array_polar", {
      entity_ids: [seedId],
      center: { x: 10, y: 10 },
      count: 1001,
    });
    assert.equal(tooManyPolar.success, false);

    const hugePolar = await call("array_polar", {
      entity_ids: [seedId],
      center: { x: 10, y: 10 },
      count: 25000,
    });
    assert.equal(hugePolar.success, false);

    // Dimensions within individual limits but product exceeds maxCreatedEntities (39,999 > 10,000)
    const oversizedRectProduct = await call("array_rectangular", {
      entity_ids: [seedId],
      rows: 200,
      cols: 200,
      dx: 1,
      dy: 1,
    });
    assert.equal(oversizedRectProduct.success, false);
    assert.match(oversizedRectProduct.error ?? "", /maximum of 10000/i);

    // No entities created by any rejected call above
    assert.equal((await call("list_entities")).data!.count, 1);

    // Multi-entity product exceeding maxCreatedEntities
    const extraIds: string[] = [seedId];
    for (let i = 1; i < 50; i++) {
      const id = (await call("create_point", { x: i, y: 0 })).entity_ids![0];
      extraIds.push(id);
    }
    const countBeforeMulti = (await call("list_entities")).data!.count;
    assert.equal(countBeforeMulti, 50);

    // 50 * (15 * 15 - 1) = 11,200 > 10,000
    const oversizedMultiRect = await call("array_rectangular", {
      entity_ids: extraIds,
      rows: 15,
      cols: 15,
      dx: 1,
      dy: 1,
    });
    assert.equal(oversizedMultiRect.success, false);
    assert.match(oversizedMultiRect.error ?? "", /maximum of 10000/i);

    // 50 * (202 - 1) = 10,050 > 10,000
    const oversizedMultiPolar = await call("array_polar", {
      entity_ids: extraIds,
      center: { x: 0, y: 10 },
      count: 202,
    });
    assert.equal(oversizedMultiPolar.success, false);
    assert.match(oversizedMultiPolar.error ?? "", /maximum of 10000/i);

    // Still unchanged
    assert.equal((await call("list_entities")).data!.count, countBeforeMulti);

    // Degenerate 1x1 / count=1 (0 copies) and normal arrays succeed
    const noopRect = await call("array_rectangular", {
      entity_ids: [seedId],
      rows: 1,
      cols: 1,
      dx: 5,
      dy: 5,
    });
    assert.equal(noopRect.success, true);
    assert.equal(noopRect.data!.created_count, 0);

    const noopPolar = await call("array_polar", {
      entity_ids: [seedId],
      center: { x: 10, y: 10 },
      count: 1,
    });
    assert.equal(noopPolar.success, true);
    assert.equal(noopPolar.data!.created_count, 0);

    const validRect = await call("array_rectangular", {
      entity_ids: [seedId],
      rows: 2,
      cols: 3,
      dx: 5,
      dy: 5,
    });
    assert.equal(validRect.success, true);
    assert.equal(validRect.data!.created_count, 5);

    const validPolar = await call("array_polar", {
      entity_ids: [seedId],
      center: { x: 10, y: 10 },
      count: 4,
    });
    assert.equal(validPolar.success, true);
    assert.equal(validPolar.data!.created_count, 3);
    assert.equal((await call("list_entities")).data!.count, countBeforeMulti + 8);
  });
});
