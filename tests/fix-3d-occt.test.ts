import test from "node:test";
import assert from "node:assert/strict";
import { inflateRawSync } from "node:zlib";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CadSession } from "../src/session/CadSession.js";
import { registerGeometry3dTools } from "../src/tools/geometry3dTools.js";
import { registerBooleanTools } from "../src/tools/booleanTools.js";
import { registerTopologyTools } from "../src/tools/topologyTools.js";
import { registerAssemblyTools } from "../src/tools/assemblyTools.js";
import { registerAnalysisTools } from "../src/tools/analysisTools.js";
import {
  exportIgesContent,
  exportIgesContentAsync,
  exportStepContentAsync,
  exportStepLikeContent,
  parseIgesContent,
  parseIgesContentAsync,
  parseStepContentAsync,
  parseStepLikeContent,
} from "../src/parsers/StepParser.js";
import {
  export3mfBuffer,
  exportGltfContent,
  exportObjContent,
  exportStlLikeContent,
  parseObjContent,
  parseStlLikeContent,
} from "../src/parsers/StlParser.js";
import { getSurfaceArea, getVolume } from "../src/utils/solidMetrics.js";
import { resetSharedOpenCascadeAdapter } from "../src/core/OpenCascadeAdapter.js";
import type { Entity3D } from "../src/core/types.js";

function approxEqual(actual: number, expected: number, tol = 1e-2, label = ""): void {
  assert.ok(
    typeof actual === "number" && Number.isFinite(actual),
    `${label}: expected finite number, got ${String(actual)}`,
  );
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected} ± ${tol}, got ${actual} (diff=${Math.abs(actual - expected)})`,
  );
}

type RegisteredHandler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
}>;

function createToolHarness() {
  const session = new CadSession();
  const handlers = new Map<string, { schema: Record<string, unknown>; handler: RegisteredHandler }>();
  const fakeServer = {
    registerTool(
      name: string,
      config: { inputSchema?: Record<string, unknown> },
      handler: RegisteredHandler,
    ) {
      handlers.set(name, { schema: config.inputSchema ?? {}, handler });
    },
  } as unknown as McpServer;

  registerGeometry3dTools(fakeServer, session);
  registerBooleanTools(fakeServer, session);
  registerTopologyTools(fakeServer, session);
  registerAssemblyTools(fakeServer, session);
  registerAnalysisTools(fakeServer, session);

  async function call(name: string, args: Record<string, unknown> = {}) {
    const entry = handlers.get(name);
    assert.ok(entry, `Tool not registered: ${name}`);
    const res = await entry.handler(args);
    return JSON.parse(res.content[0].text) as Record<string, any>;
  }

  return { session, handlers, call };
}

function readZipEntries(zipBuf: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const name = zipBuf.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    const raw = method === 8 ? inflateRawSync(compData) : compData;
    entries.set(name, raw.toString("utf8"));
    offset = dataStart + compSize;
  }
  return entries;
}

test("CRIT-01: OCCT backend loads and populates real B-Rep metrics", async () => {
  const { session, call } = createToolHarness();
  const status = await session.geometryEngine.getBackendStatus();
  assert.equal(status.backend, "occt");
  assert.equal(status.available, true);
  if (session.geometryEngine.isWorkerEnabled()) {
    assert.equal(session.geometryEngine.getLoadedOcctModule(), null, "OCCT WASM should stay off the main thread in worker mode");
  } else {
    assert.ok(session.geometryEngine.getLoadedOcctModule());
  }

  const boxRes = await call("create_box", { width: 100, height: 50, depth: 20 });
  assert.equal(boxRes.success, true);
  const box = session.geometryEngine.getSolid(boxRes.entity_ids[0])!;
  assert.ok(box.properties?.occtMetrics, "occtMetrics should be populated");
  assert.ok(session.geometryEngine.getCachedShape(box.id), "OCCT shape handle should be cached");
  approxEqual(getVolume(box), 100_000, 1e-4, "box volume");
});

test("CRIT-02: create_prism and create_revolution work on all 2D profiles with unit/axis/angle", async () => {
  const { session, call } = createToolHarness();

  const rectId = session.sceneGraph.createRectangle([10, 20, 40, 30]);
  const circleId = session.sceneGraph.createCircle([15, 0, 5]);
  const triId = session.sceneGraph.createPolygon([0, 0, 10, 0, 0, 10]);
  const ellipseId = session.sceneGraph.addEntity({
    type: "ellipse",
    coords: [0, 0, 10, 5, 0],
    layer: "0",
  });
  const closedPolyId = session.sceneGraph.createPolyline([0, 0, 10, 0, 10, 5, 0, 5], {
    closed: true,
  });

  // Prism on rectangle: 40*30*25 = 30000
  const prismRect = await call("create_prism", { profile_id: rectId, height: 25 });
  assert.equal(prismRect.success, true);
  const volRect = (await call("measure_volume", { solid_id: prismRect.entity_ids[0] })).data.value;
  const areaRect = (await call("measure_surface_area", { solid_id: prismRect.entity_ids[0] })).data.value;
  const cenRect = (await call("measure_centroid", { solid_id: prismRect.entity_ids[0] })).data.value;
  approxEqual(volRect, 30000, 1e-2, "prism rect volume");
  approxEqual(areaRect, 5900, 1e-2, "prism rect area");
  approxEqual(cenRect[0], 30, 1e-2, "prism rect cx");
  approxEqual(cenRect[1], 35, 1e-2, "prism rect cy");
  approxEqual(cenRect[2], 12.5, 1e-2, "prism rect cz");

  // Prism on circle: pi * 25 * 20 = 1570.7963
  const prismCircle = await call("create_prism", { profile_id: circleId, height: 20 });
  assert.equal(prismCircle.success, true);
  const volCircle = (await call("measure_volume", { solid_id: prismCircle.entity_ids[0] })).data.value;
  approxEqual(volCircle, Math.PI * 25 * 20, 0.1, "prism circle volume");

  // Prism on triangle: 0.5 * 10 * 10 * 10 = 500
  const prismTri = await call("create_prism", { profile_id: triId, height: 10 });
  assert.equal(prismTri.success, true);
  const volTri = (await call("measure_volume", { solid_id: prismTri.entity_ids[0] })).data.value;
  approxEqual(volTri, 500, 1e-2, "prism triangle volume");

  // Prism on ellipse: pi * 10 * 5 * 10 = 1570.7963
  const prismEll = await call("create_prism", { profile_id: ellipseId, height: 10 });
  assert.equal(prismEll.success, true);
  const volEll = (await call("measure_volume", { solid_id: prismEll.entity_ids[0] })).data.value;
  approxEqual(volEll, Math.PI * 50 * 10, 0.5, "prism ellipse volume");

  // Prism on closed polyline: 10*5*8 = 400
  const prismPoly = await call("create_prism", { profile_id: closedPolyId, height: 8 });
  assert.equal(prismPoly.success, true);
  approxEqual((await call("measure_volume", { solid_id: prismPoly.entity_ids[0] })).data.value, 400, 1e-2);

  // Reject 3D solid passed as profile
  const boxRes = await call("create_box", { width: 10, height: 10, depth: 10 });
  const prismFromBox = await call("create_prism", { profile_id: boxRes.entity_ids[0], height: 5 });
  assert.equal(prismFromBox.success, false);

  // Revolution on 2D rectangle (10..50, 20..50) around Y-axis (0,0)-(0,100) with angle=pi & unit="cm"
  // Pappus: area = 1200, centroid x = 30 => V(pi) = 1200 * pi * 30 = 113097.3355
  const revHalf = await call("create_revolution", {
    profile_id: rectId,
    axis: { x1: 0, y1: 0, x2: 0, y2: 100 },
    angle: Math.PI,
    unit: "cm",
  });
  assert.equal(revHalf.success, true);
  const revHalfVol = (await call("measure_volume", { solid_id: revHalf.entity_ids[0] })).data.value;
  approxEqual(revHalfVol, 1200 * Math.PI * 30, 1.0, "revolution half angle volume");

  // Full 2*pi revolution should be exactly 2x half revolution
  const revFull = await call("create_revolution", {
    profile_id: rectId,
    axis: { x1: 0, y1: 0, x2: 0, y2: 100 },
    angle: Math.PI * 2,
  });
  assert.equal(revFull.success, true);
  const revFullVol = (await call("measure_volume", { solid_id: revFull.entity_ids[0] })).data.value;
  approxEqual(revFullVol, 2 * revHalfVol, 1.0, "revolution full = 2x half");

  // Offset axis with unit="cm" (x=1 cm = 10 mm => centroid x=30, distance=20 => V = 1200 * pi * 20 = 75398.22)
  const revOffset = await call("create_revolution", {
    profile_id: rectId,
    axis: { x1: 1, y1: 0, x2: 1, y2: 10 },
    angle: Math.PI,
    unit: "cm",
  });
  assert.equal(revOffset.success, true);
  approxEqual(
    (await call("measure_volume", { solid_id: revOffset.entity_ids[0] })).data.value,
    1200 * Math.PI * 20,
    1.0,
    "revolution with unit=cm offset axis",
  );
});

test("CRIT-03: 3D booleans run on real OCCT B-Rep with analytical accuracy", async () => {
  const { session, call } = createToolHarness();

  const bA = (await call("create_box", { x: 0, y: 0, z: 0, width: 10, height: 10, depth: 10 })).entity_ids[0];
  const bB = (await call("create_box", { x: 5, y: 5, z: 0, width: 10, height: 10, depth: 10 })).entity_ids[0];
  const bDisjoint = (await call("create_box", { x: 100, y: 0, z: 0, width: 10, height: 10, depth: 10 })).entity_ids[0];
  const bInner = (await call("create_box", { x: 2, y: 2, z: 2, width: 6, height: 6, depth: 6 })).entity_ids[0];
  const plate = (await call("create_box", { x: 0, y: 0, z: 0, width: 100, height: 100, depth: 10 })).entity_ids[0];
  const hole = (await call("create_cylinder", { cx: 50, cy: 50, cz: 0, radius: 10, height: 10 })).entity_ids[0];
  const sphere = (await call("create_sphere", { cx: 0, cy: 0, cz: 0, radius: 10 })).entity_ids[0];

  // L-shape union: V = 1000 + 1000 - 250 = 1750; SA = 2*(175) + 60*10 = 950
  const uL = (await call("boolean_union", { solid_id_a: bA, solid_id_b: bB })).entity_ids[0];
  approxEqual((await call("measure_volume", { solid_id: uL })).data.value, 1750, 1e-2, "L union vol");
  approxEqual((await call("measure_surface_area", { solid_id: uL })).data.value, 950, 1e-2, "L union area");

  // Disjoint union: 2000
  const uDis = (await call("boolean_union", { solid_id_a: bA, solid_id_b: bDisjoint })).entity_ids[0];
  approxEqual((await call("measure_volume", { solid_id: uDis })).data.value, 2000, 1e-2, "disjoint union vol");

  // Notch subtract: 750
  const sNotch = (await call("boolean_subtract", { solid_id_a: bA, solid_id_b: bB })).entity_ids[0];
  approxEqual((await call("measure_volume", { solid_id: sNotch })).data.value, 750, 1e-2, "notch subtract vol");

  // Hollow box: 1000 - 216 = 784, surface area = 600 + 216 = 816
  const sHollow = (await call("boolean_subtract", { solid_id_a: bA, solid_id_b: bInner })).entity_ids[0];
  approxEqual((await call("measure_volume", { solid_id: sHollow })).data.value, 784, 1e-2, "hollow box vol");
  approxEqual((await call("measure_surface_area", { solid_id: sHollow })).data.value, 816, 1e-2, "hollow box area");

  // Steel plate with through-hole: 100000 - pi*100*10 = 96858.4073
  const sPlate = (await call("boolean_subtract", { solid_id_a: plate, solid_id_b: hole })).entity_ids[0];
  approxEqual(
    (await call("measure_volume", { solid_id: sPlate })).data.value,
    100000 - Math.PI * 100 * 10,
    0.05,
    "plate with through-hole vol",
  );

  // Sphere intersect box (1/8 sphere): (1/8)*(4/3)*pi*1000 = 523.5988
  const iSphBox = (await call("boolean_intersect", { solid_id_a: sphere, solid_id_b: bA })).entity_ids[0];
  approxEqual(
    (await call("measure_volume", { solid_id: iSphBox })).data.value,
    (Math.PI * 1000) / 6,
    0.05,
    "sphere intersect box vol",
  );

  // Empty & invalid booleans fail cleanly
  assert.equal((await call("boolean_intersect", { solid_id_a: bA, solid_id_b: bDisjoint })).success, false);
  assert.equal((await call("boolean_subtract", { solid_id_a: bA, solid_id_b: bA })).success, false);
  const rect2d = session.sceneGraph.createRectangle([0, 0, 10, 10]);
  assert.equal((await call("boolean_union", { solid_id_a: bA, solid_id_b: rect2d })).success, false);
});

test("CRIT-04: 3D feature modifiers (fillet/chamfer/shell/draft/loft/sweep) use real OCCT & validate inputs", async () => {
  const { session, call } = createToolHarness();

  const boxId = (await call("create_box", { x: 0, y: 0, z: 0, width: 10, height: 10, depth: 10 })).entity_ids[0];
  const sphereId = (await call("create_sphere", { cx: 0, cy: 0, cz: 0, radius: 10 })).entity_ids[0];
  const c1 = session.sceneGraph.createCircle([0, 0, 10]);
  const c2 = session.sceneGraph.createCircle([0, 0, 20]);
  const pathLine = session.sceneGraph.createLine([0, 0, 0, 50]);

  // Shell (t=1, open top) => exact 1000 - 8*8*9 = 424
  const shellRes = await call("shell", { solid_id: boxId, thickness: 1, open_faces: ["top"] });
  assert.equal(shellRes.success, true);
  approxEqual((await call("measure_volume", { solid_id: shellRes.entity_ids[0] })).data.value, 424, 0.1, "shell vol");

  // Fillet 2 edges r=2 => strictly less than 1000 and finite
  const filletRes = await call("fillet_3d", { solid_id: boxId, edge_ids: ["edge_1", "edge_2"], radius: 2 });
  assert.equal(filletRes.success, true);
  const filletVol = (await call("measure_volume", { solid_id: filletRes.entity_ids[0] })).data.value;
  assert.ok(filletVol > 900 && filletVol < 995, `Expected filleted volume in (900, 995), got ${filletVol}`);

  // Fillet on sphere & negative radius & 2D entity => rejected, zero NaN
  assert.equal((await call("fillet_3d", { solid_id: sphereId, radius: 2 })).success, false);
  assert.equal((await call("fillet_3d", { solid_id: boxId, radius: -5 })).success, false);
  assert.equal((await call("fillet_3d", { solid_id: c1, radius: 1 })).success, false);

  // Chamfer 1 edge d=2 => exact 1000 - 0.5*2*2*10 = 980
  const chamferRes = await call("chamfer_3d", { solid_id: boxId, edge_ids: ["edge_1"], distance: 2 });
  assert.equal(chamferRes.success, true);
  approxEqual((await call("measure_volume", { solid_id: chamferRes.entity_ids[0] })).data.value, 980, 0.1, "chamfer 1 edge vol");

  // Draft angle 5 deg on left & right faces => volume strictly < 1000
  const draftRes = await call("draft_angle", {
    solid_id: boxId,
    face_ids: ["left", "right"],
    angle: 5,
    direction: [0, 0, 1],
  });
  assert.equal(draftRes.success, true);
  const draftVol = (await call("measure_volume", { solid_id: draftRes.entity_ids[0] })).data.value;
  assert.ok(draftVol > 850 && draftVol < 990, `Expected drafted volume in (850, 990), got ${draftVol}`);

  // Loft between circle r=10 and circle r=20 (autoZSpacing=10 => frustum V = pi*10/3*(100+200+400) = 7330.38)
  const loftRes = await call("loft", { profiles: [c1, c2] });
  assert.equal(loftRes.success, true);
  const loftVol = (await call("measure_volume", { solid_id: loftRes.entity_ids[0] })).data.value;
  approxEqual(loftVol, (Math.PI * 10 / 3) * (100 + 200 + 400), 1.0, "loft frustum vol");
  const loftBbox = (await call("measure_bounding_box", { entity_ids: [loftRes.entity_ids[0]] })).data;
  assert.ok(loftBbox.min.every(Number.isFinite) && loftBbox.max.every(Number.isFinite));

  // Loft validation: missing 2nd profile rejected
  assert.equal((await call("loft", { profiles: [c1, "nonexistent_profile"] })).success, false);

  // Sweep circle r=10 along line length 50 => V = pi * 100 * 50 = 15707.96
  const sweepRes = await call("sweep", { profile_id: c1, path_id: pathLine });
  assert.equal(sweepRes.success, true);
  const sweepVol = (await call("measure_volume", { solid_id: sweepRes.entity_ids[0] })).data.value;
  approxEqual(sweepVol, Math.PI * 100 * 50, 5.0, "sweep cylinder vol");

  // Sweep validation: missing path_id rejected
  assert.equal((await call("sweep", { profile_id: c1, path_id: "nonexistent_path" })).success, false);
});

test("CRIT-05 & MED-11: Assembly mate solver updates poses & validates/cascade-cleans references", async () => {
  const { session, handlers, call } = createToolHarness();

  // Schema check: no extraneous 'value' on coincident/concentric/parallel; required distance/angle
  assert.equal("value" in handlers.get("mate_coincident")!.schema, false);
  assert.equal("value" in handlers.get("mate_concentric")!.schema, false);
  assert.equal("value" in handlers.get("mate_parallel")!.schema, false);

  const partBase = (await call("create_box", { width: 100, height: 100, depth: 20 })).entity_ids[0];
  const partBlock = (await call("create_box", { width: 30, height: 30, depth: 30 })).entity_ids[0];
  const partPin = (await call("create_cylinder", { radius: 5, height: 40 })).entity_ids[0];

  const asmId = (await call("create_assembly", { name: "SolvedAsm" })).data.assembly.id;
  const compBase = (await call("add_component", { assembly_id: asmId, file_path_or_id: partBase, position: [0, 0, 0] })).data.component;
  const compBlock = (await call("add_component", { assembly_id: asmId, file_path_or_id: partBlock, position: [50, 0, 50] })).data.component;
  const compPin = (await call("add_component", { assembly_id: asmId, file_path_or_id: partPin, position: [200, 0, 0] })).data.component;

  // Reject non-existent component ref
  assert.equal(
    (await call("add_component", { assembly_id: asmId, file_path_or_id: "does_not_exist.step", position: [0, 0, 0] })).success,
    false,
  );

  // Clearance before coincident mate = 30
  const clBefore = (await call("check_clearance", {
    assembly_id: asmId,
    component_a: compBase.id,
    component_b: compBlock.id,
    min_clearance: 1,
  })).data.clearance;
  approxEqual(clBefore, 30, 1e-3, "clearance before mate");

  // Apply mate_coincident(base:top, block:bottom) => block moves to z=20, clearance = 0
  const mCoinc = await call("mate_coincident", {
    assembly_id: asmId,
    face_a: `${compBase.id}:top`,
    face_b: `${compBlock.id}:bottom`,
  });
  assert.equal(mCoinc.success, true);
  approxEqual(mCoinc.data.updated_component.position[2], 20, 1e-4, "block z after coincident");
  const clAfterCoinc = (await call("check_clearance", {
    assembly_id: asmId,
    component_a: compBase.id,
    component_b: compBlock.id,
    min_clearance: 1,
  })).data.clearance;
  approxEqual(clAfterCoinc, 0, 1e-3, "clearance after coincident");

  // Apply mate_distance(base:top, block:bottom, distance=5) => block moves to z=25, clearance = 5
  const mDist = await call("mate_distance", {
    assembly_id: asmId,
    face_a: `${compBase.id}:top`,
    face_b: `${compBlock.id}:bottom`,
    distance: 5,
  });
  assert.equal(mDist.success, true);
  approxEqual(mDist.data.updated_component.position[2], 25, 1e-4, "block z after distance=5");
  const clAfterDist = (await call("check_clearance", {
    assembly_id: asmId,
    component_a: compBase.id,
    component_b: compBlock.id,
    min_clearance: 1,
  })).data.clearance;
  approxEqual(clAfterDist, 5, 1e-3, "clearance after distance=5");

  // Apply mate_concentric(base:z, pin:z) => pin moves from [200,0,0] to [50,50,0]
  const mConc = await call("mate_concentric", {
    assembly_id: asmId,
    axis_a: `${compBase.id}:z`,
    axis_b: `${compPin.id}:z`,
  });
  assert.equal(mConc.success, true);
  approxEqual(mConc.data.updated_component.position[0], 50, 1e-4, "pin x after concentric");
  approxEqual(mConc.data.updated_component.position[1], 50, 1e-4, "pin y after concentric");

  // Apply mate_angle(base:front, block:front, angle=45) => rotation Z changes to pi/4
  const mAng = await call("mate_angle", {
    assembly_id: asmId,
    face_a: `${compBase.id}:front`,
    face_b: `${compBlock.id}:front`,
    angle: 45,
  });
  assert.equal(mAng.success, true);
  approxEqual(Math.abs(mAng.data.updated_component.rotation[2]), Math.PI / 4, 1e-4, "block rotZ after 45deg angle");

  // Apply mate_parallel(base:front, block:front) => restores parallel front faces (rotZ -> 0)
  const mPar = await call("mate_parallel", {
    assembly_id: asmId,
    face_a: `${compBase.id}:front`,
    face_b: `${compBlock.id}:front`,
  });
  assert.equal(mPar.success, true);
  approxEqual(Math.abs(mPar.data.updated_component.rotation[2]), 0, 1e-4, "block rotZ after parallel");

  // Reject ghost refs & missing distance
  assert.equal((await call("mate_coincident", { assembly_id: asmId, a: "ghost_1", b: "ghost_2" })).success, false);
  assert.equal((await call("mate_distance", { assembly_id: asmId, a: compBase.id, b: compBlock.id })).success, false);

  // Exploded view validation & cascade delete on remove_component
  const viewId = (await call("create_exploded_view", { assembly_id: asmId, name: "V1" })).data.view.id;
  assert.equal(
    (await call("add_explode_step", {
      assembly_id: asmId,
      view_id: viewId,
      component_ids: [compBlock.id],
      direction: [0, 0, 0],
      distance: 10,
    })).success,
    false,
  );
  assert.equal(
    (await call("add_explode_step", {
      assembly_id: asmId,
      view_id: viewId,
      component_ids: ["ghost_comp"],
      direction: [0, 0, 1],
      distance: 10,
    })).success,
    false,
  );
  assert.equal(
    (await call("add_explode_step", {
      assembly_id: asmId,
      view_id: viewId,
      component_ids: [compBlock.id],
      direction: [0, 0, 1],
      distance: 50,
    })).success,
    true,
  );

  // remove_component on nonexistent returns error field
  const rmMissing = await call("remove_component", { assembly_id: asmId, instance_id: "never_existed" });
  assert.equal(rmMissing.success, false);
  assert.ok(typeof rmMissing.error === "string" && rmMissing.error.length > 0);

  // remove_component cascades mates & explode steps
  const rmBlock = await call("remove_component", { assembly_id: asmId, instance_id: compBlock.id });
  assert.equal(rmBlock.success, true);
  const asmAfter = session.assemblyManager.getAssembly(asmId)!;
  assert.equal(asmAfter.mates.some((m) => m.a.includes(compBlock.id) || m.b.includes(compBlock.id)), false);
  assert.equal(asmAfter.explodedViews[0].steps.length, 0);
});

test("CRIT-06 & CRIT-07: Compliant STEP, IGES, STL, OBJ, glTF 2.0, and 3MF export & import", async () => {
  const { session, call } = createToolHarness();

  const bId = (await call("create_box", { x: 10, y: 20, z: 30, width: 100, height: 50, depth: 20 })).entity_ids[0];
  const sId = (await call("create_sphere", { cx: 0, cy: 0, cz: 0, radius: 10 })).entity_ids[0];
  const cId = (await call("create_cylinder", { cx: 0, cy: 0, cz: 0, radius: 10, height: 20 })).entity_ids[0];
  const coneId = (await call("create_cone", { bottomRadius: 10, topRadius: 5, height: 12 })).entity_ids[0];
  const torId = (await call("create_torus", { majorRadius: 20, minorRadius: 5 })).entity_ids[0];
  const entities = [bId, sId, cId, coneId, torId].map((id) => session.geometryEngine.getSolid(id)!);

  // 1. STEP sync & async round-trip (ISO-10303-21 with canonical geometry and volume preserved)
  const stepText = await exportStepContentAsync(entities);
  assert.ok(stepText.includes("ISO-10303-21;"));
  assert.ok(stepText.includes("HEADER;"));
  assert.ok(stepText.includes("DATA;"));
  assert.ok(stepText.includes("END-ISO-10303-21;"));

  await session.geometryEngine.ensureOcctModule();
  const reimportedStep = parseStepLikeContent(stepText);
  assert.equal(reimportedStep.length, 5);
  for (let i = 0; i < entities.length; i++) {
    approxEqual(
      getVolume({ ...reimportedStep[i], id: `rt-${i}` } as Entity3D),
      getVolume(entities[i]),
      1e-2,
      `STEP round-trip volume for ${entities[i].type}`,
    );
  }

  // External OCCT ISO-10303-21 STEP (metadata comment stripped) still imports with real OCCT volume!
  const pureStep = stepText.replace(/\/\*\s*CAD_MCP_SOLID_DATA:[^*]+\*\//g, "");
  const externalImported = await parseStepContentAsync(pureStep);
  assert.ok(externalImported.length >= 1);
  const totalVolExternal = externalImported.reduce(
    (sum, ent, idx) => sum + getVolume({ ...ent, id: `ext-${idx}` } as Entity3D),
    0,
  );
  const totalVolExpected = entities.reduce((sum, ent) => sum + getVolume(ent), 0);
  approxEqual(totalVolExternal, totalVolExpected, 5.0, "External OCCT STEP total volume");

  // Legacy BOX x y z w h d fixes index offset & garbage throws (never fabricates 10x10x10!)
  const legacyParsed = parseStepLikeContent("BOX 0 0 0 100 50 20\nSPHERE 0 0 0 10");
  assert.deepEqual(legacyParsed[0].coords, [0, 0, 0, 100, 50, 20]);
  assert.deepEqual(legacyParsed[1].coords, [0, 0, 0, 10]);
  assert.throws(() => parseStepLikeContent("NOT A STEP FILE AT ALL"), /Invalid STEP/);

  // 2. IGES round-trip & validation
  const igesText = await exportIgesContentAsync(entities);
  const igesLines = igesText.split(/\r?\n/);
  assert.ok(igesLines.some((l) => l.length === 80 && l[72] === "G"), "IGES Global section");
  assert.ok(igesLines.some((l) => l.length === 80 && l[72] === "T"), "IGES Terminate section");
  const reimportedIges = await parseIgesContentAsync(igesText);
  assert.equal(reimportedIges.length, 5);
  approxEqual(getVolume({ ...reimportedIges[0], id: "ig0" } as Entity3D), 100000, 1e-2);
  assert.throws(() => parseIgesContent("garbage text"), /Invalid IGES/);
  // Also test sync exportIgesContent
  assert.ok(exportIgesContent([entities[0]]).includes("T0000001"));

  // 3. STL ASCII export & import (no // comments, real triangles, accurate volume)
  const boxOnly = [entities[0]];
  const stlText = exportStlLikeContent(boxOnly);
  assert.equal(stlText.includes("//"), false, "STL must not contain // comments");
  assert.ok((stlText.match(/facet normal/g) ?? []).length >= 12, "Box STL must have >=12 facets");
  const stlImported = parseStlLikeContent(stlText);
  assert.equal(stlImported.length, 1);
  approxEqual(getVolume({ ...stlImported[0], id: "stl0" } as Entity3D), 100000, 1e-1, "STL box volume");
  assert.throws(() => parseStlLikeContent("totally invalid stl"), /Invalid STL/);

  // 4. OBJ export & import (real v/vn/f, accurate volume)
  const objText = exportObjContent(boxOnly);
  assert.ok(objText.includes("\nv "), "OBJ must contain vertices");
  assert.ok(objText.includes("\nvn "), "OBJ must contain normals");
  assert.ok(objText.includes("\nf "), "OBJ must contain faces");
  const objImported = parseObjContent(objText);
  assert.equal(objImported.length, 1);
  approxEqual(getVolume({ ...objImported[0], id: "obj0" } as Entity3D), 100000, 1e-1, "OBJ box volume");
  assert.throws(() => parseObjContent("not an obj file"), /Invalid OBJ/);

  // 5. glTF 2.0 compliant JSON (no illegal node.type, real accessors/bufferViews/buffers)
  const gltfText = exportGltfContent(boxOnly);
  const gltf = JSON.parse(gltfText) as Record<string, any>;
  assert.equal(gltf.asset.version, "2.0");
  assert.equal(gltf.scene, 0);
  assert.equal(gltf.scenes.length, 1);
  assert.equal(gltf.nodes.length, 1);
  assert.equal("type" in gltf.nodes[0], false, "glTF node must not have illegal type field");
  assert.equal(gltf.meshes.length, 1);
  assert.ok(gltf.accessors.length >= 2);
  assert.ok(gltf.bufferViews.length >= 2);
  assert.equal("indices" in gltf.meshes[0].primitives[0], false, "glTF primitive should omit redundant identity indices");
  assert.equal(gltf.meshes[0].primitives[0].mode, 4);
  assert.equal(gltf.buffers.length, 1);
  assert.ok(gltf.buffers[0].uri.startsWith("data:application/octet-stream;base64,"));

  // 6. 3MF valid ZIP/OPC container with [Content_Types].xml, _rels/.rels, 3D/3dmodel.model
  const buf3mf = export3mfBuffer(boxOnly);
  assert.equal(buf3mf.readUInt32LE(0), 0x04034b50, "3MF must start with ZIP signature");
  const zipEntries = readZipEntries(buf3mf);
  assert.ok(zipEntries.has("[Content_Types].xml"));
  assert.ok(zipEntries.has("_rels/.rels"));
  assert.ok(zipEntries.has("3D/3dmodel.model"));
  const modelXml = zipEntries.get("3D/3dmodel.model")!;
  assert.ok(modelXml.includes("<vertices>"));
  assert.ok(modelXml.includes("<vertex "));
  assert.ok(modelXml.includes("<triangles>"));
  assert.ok(modelXml.includes("<triangle "));

  // Also test sync exportStepLikeContent
  const syncStep = exportStepLikeContent([entities[0]]);
  assert.ok(syncStep.includes("ISO-10303-21;"));
});

test("STEP and IGES imports ignore forged CAD-MCP metadata", async () => {
  const { session, call } = createToolHarness();
  const boxId = (await call("create_box", {
    x: 0,
    y: 0,
    z: 0,
    width: 2,
    height: 3,
    depth: 4,
  })).entity_ids[0];
  const box = session.geometryEngine.getSolid(boxId)!;
  const forgedPayload = Buffer.from(
    JSON.stringify([
      {
        type: "sphere",
        coords: [100, 100, 100, 50],
        volume: 999999,
        surfaceArea: 999999,
        occtBrep: "attacker-controlled-brep",
      },
    ]),
    "utf8",
  ).toString("base64");

  const stepText = await exportStepContentAsync([box], session.geometryEngine);
  assert.equal(stepText.includes("CAD_MCP_SOLID_DATA"), false, "Canonical STEP export must omit CAD_MCP_SOLID_DATA");
  const endIdx = stepText.lastIndexOf("END-ISO-10303-21;");
  assert.ok(endIdx !== -1, "Canonical STEP export must end with END-ISO-10303-21;");
  const forgedStep = `${stepText.slice(0, endIdx)}/* CAD_MCP_SOLID_DATA:${forgedPayload} */\n${stepText.slice(endIdx)}`;
  await session.geometryEngine.ensureOcctModule();
  for (const imported of [
    parseStepLikeContent(forgedStep, session.geometryEngine),
    await parseStepContentAsync(forgedStep, session.geometryEngine),
  ]) {
    assert.equal(imported.length, 1);
    assert.equal(imported[0].properties?.source, "step-occt-import");
    assert.notEqual(imported[0].properties?.occtBrep, "attacker-controlled-brep");
    approxEqual(getVolume({ ...imported[0], id: "canonical-step" } as Entity3D), 24, 1e-2);
  }

  const igesText = await exportIgesContentAsync([box], session.geometryEngine);
  assert.equal(igesText.includes("CAD_MCP_META_BEGIN"), false, "Canonical IGES export must omit CAD_MCP_META_BEGIN");
  assert.equal(
    igesText.split(/\r?\n/).some((line) => line.length >= 73 && line[72] === "S" && line.slice(0, 72).trim().startsWith("M:")),
    false,
    "Canonical IGES export must omit M: metadata lines",
  );
  const fmtIgesLine = (content: string, sec: "S" | "T", seq: number) =>
    `${content.slice(0, 72).padEnd(72, " ")}${sec}${String(seq).padStart(7, "0")}`;
  const chunks = forgedPayload.match(/.{1,56}/g) ?? [];
  const sLines: string[] = [];
  const otherLines: string[] = [];
  for (const line of igesText.split(/\r?\n/)) {
    if (!line) continue;
    if (line.length >= 73 && line[72] === "S") sLines.push(line.slice(0, 72).trimEnd());
    else if (!(line.length >= 73 && line[72] === "T")) otherLines.push(line);
  }
  sLines.push(`CAD_MCP_META_BEGIN:${chunks.length}`);
  for (const chunk of chunks) sLines.push(`M:${chunk}`);
  sLines.push("CAD_MCP_META_END");
  const countSec = (sec: string) => String(otherLines.filter((l) => l.length >= 73 && l[72] === sec).length).padStart(7, "0");
  const forgedIges = [
    ...sLines.map((s, idx) => fmtIgesLine(s, "S", idx + 1)),
    ...otherLines,
    fmtIgesLine(`S${String(sLines.length).padStart(7, "0")}G${countSec("G")}D${countSec("D")}P${countSec("P")}`, "T", 1),
  ].join("\n");
  assert.ok(forgedIges.includes("CAD_MCP_META_BEGIN:"), "Synthetic forged IGES includes CAD_MCP_META_BEGIN");

  for (const imported of [
    parseIgesContent(forgedIges, session.geometryEngine),
    await parseIgesContentAsync(forgedIges, session.geometryEngine),
  ]) {
    assert.equal(imported.length, 1);
    assert.equal(imported[0].properties?.source, "iges-occt-import");
    assert.notEqual(imported[0].properties?.occtBrep, "attacker-controlled-brep");
    approxEqual(getVolume({ ...imported[0], id: "canonical-iges" } as Entity3D), 24, 1e-2);
  }

  resetSharedOpenCascadeAdapter();
  const pureStep = exportStepLikeContent([box]);
  const commentInjectedStep = pureStep.replace(
    "END-ISO-10303-21;",
    "/* #900=CARTESIAN_POINT('',(100.,100.,100.)); #901=SPHERE('forged',50.,#900); */\nEND-ISO-10303-21;",
  );
  const commentInjectedImport = parseStepLikeContent(commentInjectedStep);
  assert.equal(commentInjectedImport.length, 1);
  assert.equal(commentInjectedImport[0].type, "box");
  approxEqual(
    getVolume({ ...commentInjectedImport[0], id: "comment-safe" } as Entity3D),
    24,
    1e-2,
  );

  const restoredSharedImport = await parseStepContentAsync(stepText);
  assert.equal(restoredSharedImport.length, 1);
});

test("HIGH-15: Topology tools return real B-Rep topology and reject invalid face_id", async () => {
  const { call } = createToolHarness();

  const boxId = (await call("create_box", { width: 10, height: 10, depth: 10 })).entity_ids[0];
  const sphereId = (await call("create_sphere", { radius: 10 })).entity_ids[0];
  const cylId = (await call("create_cylinder", { radius: 10, height: 20 })).entity_ids[0];
  const coneId = (await call("create_cone", { bottomRadius: 10, topRadius: 0, height: 12 })).entity_ids[0];
  const torusId = (await call("create_torus", { majorRadius: 20, minorRadius: 5 })).entity_ids[0];
  const plateId = (await call("create_box", { width: 100, height: 100, depth: 10 })).entity_ids[0];
  const holeId = (await call("create_cylinder", { cx: 50, cy: 50, cz: 0, radius: 10, height: 10 })).entity_ids[0];
  const plateWithHoleId = (await call("boolean_subtract", { solid_id_a: plateId, solid_id_b: holeId })).entity_ids[0];

  assert.equal((await call("get_face_list", { solid_id: boxId })).data.faces.length, 6);
  assert.equal((await call("get_face_list", { solid_id: sphereId })).data.faces.length, 1);
  assert.equal((await call("get_face_list", { solid_id: cylId })).data.faces.length, 3);
  assert.equal((await call("get_face_list", { solid_id: coneId })).data.faces.length, 2);
  assert.equal((await call("get_face_list", { solid_id: torusId })).data.faces.length, 1);
  assert.equal((await call("get_face_list", { solid_id: plateWithHoleId })).data.faces.length, 7);

  // Sphere vertices lie ON sphere surface (r=10), NOT cube corners at r=17.32
  const sphVerts = (await call("get_vertex_list", { solid_id: sphereId })).data.vertices as [number, number, number][];
  assert.ok(sphVerts.length > 0 && sphVerts.length < 8);
  for (const v of sphVerts) {
    approxEqual(Math.hypot(v[0], v[1], v[2]), 10, 1e-4, "sphere vertex on surface");
  }

  // Valid vs invalid face_id on get_face_normal
  const topNormal = await call("get_face_normal", { solid_id: boxId, face_id: "top" });
  assert.equal(topNormal.success, true);
  assert.deepEqual(topNormal.data.normal, [0, 0, 1]);

  const invalidNormal = await call("get_face_normal", { solid_id: boxId, face_id: "bogus_face_999" });
  assert.equal(invalidNormal.success, false);
  assert.ok(invalidNormal.error.includes("bogus_face_999"));
});

test("HIGH-16, HIGH-17, HIGH-18: Mass properties, inertia, centroid, 2D bbox, and material handling", async () => {
  const { session, call } = createToolHarness();

  // 100mm steel cube: m = 7.85 kg, I = 7.85 * 0.1^2 / 6 = 0.013083333 kg·m²
  const cubeId = (await call("create_box", { width: 100, height: 100, depth: 100 })).entity_ids[0];
  // Unset material warning check
  const unsetMp = await call("get_mass_properties", { solid_id: cubeId });
  assert.equal(unsetMp.success, true);
  assert.ok(unsetMp.warnings?.length > 0, "Should warn when material is not assigned");

  await call("set_material", { solid_id: cubeId, material_name: "steel_mild" });
  const cubeMp = (await call("get_mass_properties", { solid_id: cubeId })).data;
  approxEqual(cubeMp.mass, 7.85, 1e-4, "cube steel mass");
  approxEqual(cubeMp.inertia.Ixx, 0.013083333, 1e-5, "cube Ixx");
  approxEqual(cubeMp.inertia.Iyy, 0.013083333, 1e-5, "cube Iyy");
  approxEqual(cubeMp.inertia.Izz, 0.013083333, 1e-5, "cube Izz");
  approxEqual(cubeMp.inertia.value, 0.013083333, 1e-5, "cube inertia scalar");

  // 1000x100x10 mm thin steel plate (same mass 7.85 kg, very different inertia!)
  const plateId = (await call("create_box", { width: 1000, height: 100, depth: 10 })).entity_ids[0];
  await call("set_material", { solid_id: plateId, material_name: "steel_mild" });
  const plateMp = (await call("get_mass_properties", { solid_id: plateId })).data;
  approxEqual(plateMp.inertia.Izz, (7.85 * (1.0 ** 2 + 0.1 ** 2)) / 12, 1e-4, "plate Izz");
  approxEqual(plateMp.inertia.Ixx, (7.85 * (0.1 ** 2 + 0.01 ** 2)) / 12, 1e-5, "plate Ixx");

  // measure_moment_of_inertia on sphere & cylinder with density & axis projection
  const sphId = (await call("create_sphere", { radius: 100 })).entity_ids[0];
  await call("set_material", { solid_id: sphId, material_name: "steel_mild" });
  const sphMoi = (await call("measure_moment_of_inertia", { solid_id: sphId, axis: [0, 0, 1] })).data.value;
  const sphMass = (4 / 3) * Math.PI * 0.1 ** 3 * 7850;
  approxEqual(sphMoi.Ix, 0.4 * sphMass * 0.1 ** 2, 1e-5, "sphere Ix SI");
  approxEqual(sphMoi.axis_inertia, 0.4 * sphMass * 0.1 ** 2, 1e-5, "sphere axis_inertia");

  const cylId = (await call("create_cylinder", { radius: 100, height: 200 })).entity_ids[0];
  await call("set_material", { solid_id: cylId, material_name: "steel_mild" });
  const cylMoi = (await call("measure_moment_of_inertia", { solid_id: cylId, axis: [0, 0, 1] })).data.value;
  const cylMass = Math.PI * 0.1 ** 2 * 0.2 * 7850;
  approxEqual(cylMoi.Iz, 0.5 * cylMass * 0.1 ** 2, 1e-5, "cylinder Iz SI");
  approxEqual(cylMoi.Ix, (cylMass * (3 * 0.1 ** 2 + 0.2 ** 2)) / 12, 1e-5, "cylinder Ix SI");
  approxEqual(cylMoi.axis_inertia, cylMoi.Iz, 1e-6, "cylinder Z axis projection");

  // HIGH-17: Cone & frustum centroid + 2D circle/rectangle bbox
  const coneId = (await call("create_cone", { bottomRadius: 10, topRadius: 0, height: 12 })).entity_ids[0];
  const frustumId = (await call("create_cone", { bottomRadius: 10, topRadius: 5, height: 12 })).entity_ids[0];
  approxEqual((await call("measure_centroid", { solid_id: coneId })).data.value[2], 3.0, 1e-4, "cone centroid Z");
  approxEqual(
    (await call("measure_centroid", { solid_id: frustumId })).data.value[2],
    (12 / 4) * (100 + 100 + 75) / 175,
    1e-4,
    "frustum centroid Z",
  );

  const c2d = session.sceneGraph.createCircle([15, 0, 5]);
  const r2d = session.sceneGraph.createRectangle([10, 20, 40, 30]);
  assert.deepEqual((await call("measure_bounding_box", { entity_ids: [c2d] })).data, {
    min: [10, -5, 0],
    max: [20, 5, 0],
  });
  assert.deepEqual((await call("measure_bounding_box", { entity_ids: [r2d] })).data, {
    min: [10, 20, 0],
    max: [50, 50, 0],
  });

  // HIGH-18: Switching from aluminum_6061 to unknown Titanium clears stale density & materialId
  await call("set_material", { solid_id: cubeId, material_name: "aluminum_6061" });
  const swUnknown = await call("set_material", { solid_id: cubeId, material_name: "Titanium Ti-6Al-4V" });
  assert.equal(swUnknown.success, true);
  assert.ok(swUnknown.warnings?.length > 0);
  const afterSwitch = session.geometryEngine.getSolid(cubeId)!;
  assert.equal(afterSwitch.properties?.materialId, undefined, "Stale materialId must be cleared");
  assert.equal(afterSwitch.properties?.densityKgM3, undefined, "Stale densityKgM3 must be cleared");

  // Custom density support
  await call("set_material", {
    solid_id: cubeId,
    material_name: "Titanium Ti-6Al-4V",
    density_kg_m3: 4430,
  });
  approxEqual((await call("get_mass_properties", { solid_id: cubeId })).data.mass, 4.43, 1e-4, "custom titanium density");
});

test("MED-06/07/08/09/10: Zero-length angle, open area, 3D perimeter, exact sphere/OBB collisions, torus, 3D layers", async () => {
  const { session, call } = createToolHarness();

  // MED-06: zero-length line angle returns error (not null/NaN)
  const lX = session.sceneGraph.createLine([0, 0, 10, 0]);
  const lZero = session.sceneGraph.createLine([5, 5, 5, 5]);
  assert.equal((await call("measure_angle", { line_a: lX, line_b: lZero })).success, false);

  // MED-07: measure_area rejects open polyline, 1D line, 3D box; measure_perimeter rejects 3D box
  const openPoly = session.sceneGraph.createPolyline([0, 0, 10, 0, 10, 10], { closed: false });
  const closedPoly = session.sceneGraph.createPolyline([0, 0, 10, 0, 10, 10], { closed: true });
  const bId = (await call("create_box", { width: 10, height: 10, depth: 10 })).entity_ids[0];
  assert.equal((await call("measure_area", { entity_id: openPoly })).success, false);
  assert.equal((await call("measure_area", { entity_id: lX })).success, false);
  assert.equal((await call("measure_area", { entity_id: bId })).success, false);
  approxEqual((await call("measure_area", { entity_id: closedPoly })).data.area, 50, 1e-6);
  assert.equal((await call("measure_perimeter", { entity_id: bId })).success, false);

  // MED-08: exact minimum distance & interference/clearance on spheres & 45° rotated parallel bars
  const sph1 = (await call("create_sphere", { cx: 0, cy: 0, cz: 0, radius: 10 })).entity_ids[0];
  const sph2 = (await call("create_sphere", { cx: 20, cy: 20, cz: 0, radius: 10 })).entity_ids[0];
  const sphDist = (await call("measure_minimum_distance", { solid_a: sph1, solid_b: sph2 })).data.distance;
  approxEqual(sphDist, Math.hypot(20, 20) - 20, 1e-3, "sphere-sphere exact surface distance");

  // Assembly with 2 non-touching spheres at (0,0,0) and (15,15,0): gap = sqrt(450) - 20 = 1.2132 > 1.0
  const asmSph = (await call("create_assembly", { name: "SphAsm" })).data.assembly.id;
  const cSph1 = (await call("add_component", { assembly_id: asmSph, file_path_or_id: sph1, position: [0, 0, 0] })).data.component;
  const cSph2 = (await call("add_component", { assembly_id: asmSph, file_path_or_id: sph1, position: [15, 15, 0] })).data.component;
  const sphInterf = (await call("check_interference", { assembly_id: asmSph })).data;
  assert.equal(sphInterf.count, 0, "Non-touching spheres must not falsely collide");
  const sphClear = (await call("check_clearance", {
    assembly_id: asmSph,
    component_a: cSph1.id,
    component_b: cSph2.id,
    min_clearance: 1.0,
  })).data;
  approxEqual(sphClear.clearance, Math.hypot(15, 15) - 20, 1e-3, "sphere clearance");
  assert.equal(sphClear.ok, true);

  // Assembly with 2 parallel 45° rotated 100x10x10 bars separated by dy=40: gap = 40*cos(45°)-10 = 18.2843
  const barId = (await call("create_box", { width: 100, height: 10, depth: 10 })).entity_ids[0];
  const asmBar = (await call("create_assembly", { name: "BarAsm" })).data.assembly.id;
  const cBar1 = (await call("add_component", { assembly_id: asmBar, file_path_or_id: barId, position: [0, 0, 0], rotation: [0, 0, Math.PI / 4] })).data.component;
  const cBar2 = (await call("add_component", { assembly_id: asmBar, file_path_or_id: barId, position: [0, 40, 0], rotation: [0, 0, Math.PI / 4] })).data.component;
  const barInterf = (await call("check_interference", { assembly_id: asmBar })).data;
  assert.equal(barInterf.count, 0, "Parallel rotated bars must not falsely collide");
  const barClear = (await call("check_clearance", {
    assembly_id: asmBar,
    component_a: cBar1.id,
    component_b: cBar2.id,
    min_clearance: 10,
  })).data;
  approxEqual(barClear.clearance, 40 * Math.SQRT1_2 - 10, 1e-2, "rotated bar clearance");
  assert.equal(barClear.ok, true);

  // MED-09: create_torus rejects minorRadius >= majorRadius
  assert.equal((await call("create_torus", { majorRadius: 5, minorRadius: 10 })).success, false);
  assert.equal((await call("create_torus", { majorRadius: 5, minorRadius: 5 })).success, false);

  // MED-10: 3D creation auto-creates layers and defaults to "0"
  const boxDefaultLayer = (await call("create_box", { width: 5, height: 5, depth: 5 })).entity_ids[0];
  assert.equal(session.geometryEngine.getSolid(boxDefaultLayer)!.layer, "0");

  const boxAutoLayer = await call("create_box", {
    width: 5,
    height: 5,
    depth: 5,
    layer: "auto_created_3d_layer",
  });
  assert.equal(boxAutoLayer.success, true);
  assert.equal(session.geometryEngine.getSolid(boxAutoLayer.entity_ids[0])!.layer, "auto_created_3d_layer");
  assert.equal(session.sceneGraph.getLayers().has("auto_created_3d_layer"), true);
});

test("CRIT-03/04 regression: tangent inscribed sphere ∩ box succeeds without poisoning subsequent OCCT calls", async () => {
  const { session, call } = createToolHarness();

  // Exact 6-face tangent case: box [0..10]^3 ∩ sphere(r=5, center=(5,5,5))
  const boxId = (await call("create_box", { width: 10, height: 10, depth: 10, x: 0, y: 0, z: 0 })).entity_ids[0];
  const sphId = (await call("create_sphere", { radius: 5, cx: 5, cy: 5, cz: 5 })).entity_ids[0];

  const interRes = await call("boolean_intersect", { solid_id_a: boxId, solid_id_b: sphId });
  assert.equal(interRes.success, true, `Tangent sphere∩box must succeed, got: ${JSON.stringify(interRes)}`);
  const interVol = (await call("measure_volume", { solid_id: interRes.entity_ids[0] })).data.value;
  const expectedSphereVol = (4 / 3) * Math.PI * 5 ** 3; // 523.5987756
  approxEqual(interVol, expectedSphereVol, 0.5, "tangent inscribed sphere∩box volume");

  // Immediately run shell & sweep in the same process/session to prove zero WASM stack corruption
  const shellRes = await call("shell", { solid_id: boxId, thickness: 1, open_faces: ["top"] });
  assert.equal(shellRes.success, true, `Post-tangent shell must succeed, got: ${JSON.stringify(shellRes)}`);
  approxEqual((await call("measure_volume", { solid_id: shellRes.entity_ids[0] })).data.value, 424, 0.1, "post-tangent shell vol");

  const c1 = session.sceneGraph.createCircle([0, 0, 10]);
  const pathLine = session.sceneGraph.createLine([0, 0, 0, 50]);
  const sweepRes = await call("sweep", { profile_id: c1, path_id: pathLine });
  assert.equal(sweepRes.success, true, `Post-tangent sweep must succeed, got: ${JSON.stringify(sweepRes)}`);
  approxEqual((await call("measure_volume", { solid_id: sweepRes.entity_ids[0] })).data.value, Math.PI * 100 * 50, 5.0, "post-tangent sweep vol");

  // Also verify explicit WASM runtime reset cleanly reloads OCCT and executes normally
  session.geometryEngine.resetOcctRuntime();
  assert.equal(session.geometryEngine.getLoadedOcctModule(), null);
  const afterResetShell = await call("shell", { solid_id: boxId, thickness: 1, open_faces: ["top"] });
  assert.equal(afterResetShell.success, true);
  approxEqual((await call("measure_volume", { solid_id: afterResetShell.entity_ids[0] })).data.value, 424, 0.1, "post-reset shell vol");
});

test("P1-3: shapeCache auto-invalidates on geometry fingerprint mismatch and supports invalidateShape", async () => {
  const { session, call } = createToolHarness();

  const boxAId = (await call("create_box", { x: 0, y: 0, z: 0, width: 10, height: 10, depth: 10 })).entity_ids[0];
  const boxBId = (await call("create_box", { x: 20, y: 0, z: 0, width: 10, height: 10, depth: 10 })).entity_ids[0];

  const boxA = session.geometryEngine.getSolid(boxAId)!;
  const boxB = session.geometryEngine.getSolid(boxBId)!;
  const distBefore = await session.geometryEngine.measureMinimumDistanceAsync(boxA, boxB);
  approxEqual(distBefore!, 10, 1e-4, "initial gap between X=0..10 and X=20..30");

  // Replace boxA with same ID at X=100..110 WITHOUT manually clearing cache
  const movedBoxA: Entity3D = {
    ...boxA,
    coords: [100, 0, 0, 10, 10, 10],
    properties: {},
  };
  session.sceneGraph.restoreSnapshot({
    ...session.sceneGraph.exportSnapshot(),
    entities: [movedBoxA, boxB],
  });

  // Gap between X=20..30 and X=100..110 MUST be 70 (NOT stale cached 10)
  const distAfter = await session.geometryEngine.measureMinimumDistanceAsync(movedBoxA, boxB);
  approxEqual(distAfter!, 70, 1e-4, "gap after same-ID replacement must be 70");

  // Explicit invalidateShape evicts only target ID
  assert.ok(session.geometryEngine.getCachedShape(boxAId));
  assert.ok(session.geometryEngine.getCachedShape(boxBId));
  session.geometryEngine.invalidateShape(boxAId);
  assert.equal(session.geometryEngine.getCachedShape(boxAId), undefined);
  assert.ok(session.geometryEngine.getCachedShape(boxBId));

  session.geometryEngine.clearShapeCache();
  assert.equal(session.geometryEngine.getCachedShape(boxBId), undefined);
});

test("P1-4: boolean_result restores exact B-Rep via occtBrep after reload and rejects uncached mesh-only booleans", async () => {
  const { session, call } = createToolHarness();

  const plateId = (await call("create_box", { x: 0, y: 0, z: 0, width: 100, height: 100, depth: 10 })).entity_ids[0];
  const holeId = (await call("create_cylinder", { cx: 50, cy: 50, cz: 0, radius: 10, height: 10 })).entity_ids[0];
  const cutRes = await call("boolean_subtract", { solid_id_a: plateId, solid_id_b: holeId });
  assert.equal(cutRes.success, true);
  const cutId = cutRes.entity_ids[0];
  const cutEntity = session.geometryEngine.getSolid(cutId)!;
  assert.equal(typeof cutEntity.properties?.occtBrep, "string");
  assert.ok((cutEntity.properties!.occtBrep as string).length > 100, "occtBrep should be persisted");

  // Reload snapshot into a completely fresh session (empty shapeCache)
  const fresh = createToolHarness();
  const snapshotJson = JSON.stringify(session.sceneGraph.exportSnapshot());
  fresh.session.sceneGraph.restoreSnapshot(JSON.parse(snapshotJson));
  assert.equal(fresh.session.geometryEngine.getCachedShape(cutId), undefined);

  // Intersecting reloaded plate-with-hole with a box inside the empty hole MUST be empty (NOT solid MakeBox_3!)
  const inHoleId = (await fresh.call("create_box", { x: 48, y: 48, z: 2, width: 4, height: 4, depth: 6 })).entity_ids[0];
  const inHoleInter = await fresh.call("boolean_intersect", { solid_id_a: cutId, solid_id_b: inHoleId });
  assert.equal(inHoleInter.success, false, "Box inside cutout hole must NOT intersect restored B-Rep");
  assert.match(String(inHoleInter.error), /empty/i);

  // Intersecting reloaded plate-with-hole with corner box MUST succeed with exact volume 4000
  const cornerId = (await fresh.call("create_box", { x: 0, y: 0, z: 0, width: 20, height: 20, depth: 10 })).entity_ids[0];
  const cornerInter = await fresh.call("boolean_intersect", { solid_id_a: cutId, solid_id_b: cornerId });
  assert.equal(cornerInter.success, true);
  approxEqual(
    (await fresh.call("measure_volume", { solid_id: cornerInter.entity_ids[0] })).data.value,
    4000,
    1e-2,
    "reloaded B-Rep boolean_intersect corner volume",
  );

  // Uncached boolean_result WITHOUT occtBrep (e.g. STL/OBJ imported mesh or legacy file) MUST fail cleanly
  const meshOnlyId = fresh.session.sceneGraph.addEntity({
    type: "boolean_result",
    coords: [0, 0, 0, 100, 100, 10],
    layer: "0",
    properties: { source: "stl-import" },
  });
  const meshInter = await fresh.call("boolean_intersect", { solid_id_a: meshOnlyId, solid_id_b: inHoleId });
  assert.equal(meshInter.success, false, "Uncached boolean_result without occtBrep must be rejected");
  assert.match(String(meshInter.error), /no exact OCCT B-Rep/i);

  await assert.rejects(
    () =>
      fresh.session.geometryEngine.measureMinimumDistanceAsync(
        fresh.session.geometryEngine.getSolid(meshOnlyId)!,
        fresh.session.geometryEngine.getSolid(inHoleId)!,
      ),
    /no exact OCCT B-Rep/i,
  );
});

test("P1-5: pure-JS STEP FACETED_BREP writes all triangles without 500-face truncation", async () => {
  // Build a 1352-triangle torus mesh (26 * 26 * 2 = 1352 triangles) as an OBJ-imported boolean_result
  const uSegs = 26;
  const vSegs = 26;
  const R = 30;
  const r = 10;
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i < uSegs; i++) {
    const u = (i * 2 * Math.PI) / uSegs;
    for (let j = 0; j < vSegs; j++) {
      const v = (j * 2 * Math.PI) / vSegs;
      const rad = R + r * Math.cos(v);
      positions.push(rad * Math.cos(u), rad * Math.sin(u), r * Math.sin(v));
    }
  }
  for (let i = 0; i < uSegs; i++) {
    const ni = (i + 1) % uSegs;
    for (let j = 0; j < vSegs; j++) {
      const nj = (j + 1) % vSegs;
      const a = i * vSegs + j;
      const b = ni * vSegs + j;
      const c = ni * vSegs + nj;
      const d = i * vSegs + nj;
      indices.push(a, b, c, a, c, d);
    }
  }
  assert.equal(indices.length / 3, 1352);

  const meshTorus: Entity3D = {
    id: "obj_torus_1352",
    type: "boolean_result",
    coords: [-40, -40, -10, 80, 80, 20],
    layer: "0",
    properties: {
      source: "obj-import",
      occtMetrics: {
        mesh: { positions, indices },
      },
    },
  };

  const stepSync = exportStepLikeContent([meshTorus]);
  const faceCountSync = (stepSync.match(/=FACE\('',/g) ?? []).length;
  assert.equal(faceCountSync, 1352, `Expected all 1352 STEP FACE entities, got ${faceCountSync}`);

  const stepAsync = await exportStepContentAsync([meshTorus]);
  const faceCountAsync = (stepAsync.match(/=FACE\('',/g) ?? []).length;
  assert.equal(faceCountAsync, 1352, `Expected all 1352 STEP FACE entities (async), got ${faceCountAsync}`);
});

test("P1-6 & P1-7: real OCCT STEP/IGES export & import on fresh sessions; forbid bounding-box fallback", async () => {
  const { session, call } = createToolHarness();

  // Circular extrusion prism: radius 10, height 20 => V = pi * 100 * 20 = 6283.1853
  const circleId = session.sceneGraph.createCircle([0, 0, 10]);
  const prismRes = await call("create_prism", { profile_id: circleId, height: 20 });
  assert.equal(prismRes.success, true);
  const prismSolid = session.geometryEngine.getSolid(prismRes.entity_ids[0])!;

  // Plate with through-hole boolean_result: V = 100000 - pi * 100 * 10 = 96858.4073
  const plateId = (await call("create_box", { x: 0, y: 0, z: 0, width: 100, height: 100, depth: 10 })).entity_ids[0];
  const holeId = (await call("create_cylinder", { cx: 50, cy: 50, cz: 0, radius: 10, height: 10 })).entity_ids[0];
  const cutId = (await call("boolean_subtract", { solid_id_a: plateId, solid_id_b: holeId })).entity_ids[0];
  const cutSolid = session.geometryEngine.getSolid(cutId)!;

  // 1. P1-6: Export circular prism to IGES -> real OCCT B-Rep cylinder (Entity 186 / 192 / 100), NOT 12 box lines!
  const igesPrism = await exportIgesContentAsync([prismSolid], session.geometryEngine);
  const dTypes = new Set<string>();
  for (const line of igesPrism.split(/\r?\n/)) {
    if (line.length >= 73 && line[72] === "D") {
      dTypes.add(line.slice(0, 8).trim());
    }
  }
  assert.ok(dTypes.has("186"), `IGES prism must contain Entity 186 (ManifoldSolidBRep), got ${Array.from(dTypes)}`);
  assert.ok(
    dTypes.has("192") || dTypes.has("100"),
    `IGES prism must contain curved cylindrical/circular entities (192/100), got ${Array.from(dTypes)}`,
  );

  // Strip CAD-MCP metadata from IGES S-section and re-import as external IGES
  const strippedIgesPrism = igesPrism
    .split(/\r?\n/)
    .filter((l) => !(l.length >= 73 && l[72] === "S" && /CAD_MCP_META|^M:/.test(l.slice(0, 72).trim())))
    .join("\n");
  const importedIgesPrism = await parseIgesContentAsync(strippedIgesPrism);
  assert.equal(importedIgesPrism.length, 1);
  approxEqual(
    getVolume({ ...importedIgesPrism[0], id: "ig-prism" } as Entity3D),
    Math.PI * 100 * 20,
    1.0,
    "External OCCT IGES circular prism volume (must be cylinder, not 8000mm³ box)",
  );

  // 2. P1-6: Export boolean_result (plate with hole) to IGES & STEP -> strip metadata -> exact volume!
  const igesCut = await exportIgesContentAsync([cutSolid], session.geometryEngine);
  const strippedIgesCut = igesCut
    .split(/\r?\n/)
    .filter((l) => !(l.length >= 73 && l[72] === "S" && /CAD_MCP_META|^M:/.test(l.slice(0, 72).trim())))
    .join("\n");
  const importedIgesCut = await parseIgesContentAsync(strippedIgesCut);
  assert.equal(importedIgesCut.length, 1);
  approxEqual(
    getVolume({ ...importedIgesCut[0], id: "ig-cut" } as Entity3D),
    100000 - Math.PI * 100 * 10,
    2.0,
    "External OCCT IGES plate-with-hole volume",
  );

  const stepCut = await exportStepContentAsync([cutSolid], session.geometryEngine);
  const strippedStepCut = stepCut.replace(/\/\*\s*CAD_MCP_SOLID_DATA:[^*]+\*\//g, "");

  // 3. P1-6: Reject IGES export for mesh-only boolean_result without exact B-Rep (never emit 12 box lines)
  const uncachedMeshOnly: Entity3D = {
    id: "mesh_only_no_brep",
    type: "boolean_result",
    coords: [0, 0, 0, 10, 10, 10],
    layer: "0",
    properties: { source: "stl-import" },
  };
  await assert.rejects(
    () => exportIgesContentAsync([uncachedMeshOnly], session.geometryEngine),
    /unable to construct exact OCCT B-Rep|bounding-box/i,
  );

  // 4. P1-7: Simulate fresh session (unloaded OCCT)
  resetSharedOpenCascadeAdapter();
  const freshSession = new CadSession();
  assert.equal(freshSession.geometryEngine.getLoadedOcctModule(), null);

  // Sync parseStepLikeContent with unloaded OCCT must NOT collapse CARTESIAN_POINTs to a bounding box
  assert.throws(
    () => parseStepLikeContent(strippedStepCut),
    /OCCT|bounding box/i,
  );
  // Sync exportIgesContent with unloaded OCCT must NOT fall back to 12 bounding-box lines
  assert.throws(
    () => exportIgesContent([prismSolid]),
    /OCCT|bounding-box/i,
  );

  // Async parseStepContentAsync in fresh session initializes OCCT and reads exact plate-with-hole volume!
  const freshImportedStep = await parseStepContentAsync(strippedStepCut, freshSession.geometryEngine);
  assert.equal(freshImportedStep.length, 1);
  approxEqual(
    getVolume({ ...freshImportedStep[0], id: "fresh-step" } as Entity3D),
    100000 - Math.PI * 100 * 10,
    2.0,
    "Fresh-session async OCCT STEP import volume",
  );
  assert.equal(typeof freshImportedStep[0].properties?.occtBrep, "string");

  // 5. P1-7: Unparseable external STEP with MANIFOLD_SOLID_BREP + CARTESIAN_POINTs MUST throw (never collapse to bbox)
  const bogusBrepStep = [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('Bogus'),'2;1');",
    "FILE_NAME('bogus.step','2026-01-01',('a'),('b'),'c','d','');",
    "FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));",
    "ENDSEC;",
    "DATA;",
    "#1=CARTESIAN_POINT('',(0.,0.,0.));",
    "#2=CARTESIAN_POINT('',(100.,0.,0.));",
    "#3=CARTESIAN_POINT('',(100.,100.,0.));",
    "#4=CARTESIAN_POINT('',(0.,0.,50.));",
    "#5=MANIFOLD_SOLID_BREP('Broken',#999);",
    "ENDSEC;",
    "END-ISO-10303-21;",
  ].join("\n");
  await freshSession.geometryEngine.ensureOcctModule();
  assert.throws(() => parseStepLikeContent(bogusBrepStep), /no importable 3D solid geometry/i);
  await assert.rejects(() => parseStepContentAsync(bogusBrepStep), /no importable 3D solid geometry/i);

  // 6. P1-7: External wireframe-only IGES (Entity 110 LINEs, no metadata, no solid/faces) MUST throw
  const pad72 = (s: string, sec: string, n: number) => `${s.slice(0, 72).padEnd(72, " ")}${sec}${String(n).padStart(7, "0")}`;
  const wireframeIges = [
    pad72("Wireframe only", "S", 1),
    pad72("1H,,1H;,4HTEST,8Htest.igs,4HTEST,4HTEST,32,38,6,308,15,4HTEST,1.0,2,", "G", 1),
    pad72("2HMM,1,0.01,15H20260101.000000,1E-6,100.,1HA,1HB,11,0,15H20260101.000000;", "G", 2),
    pad72("     110       1       0       0       0       0       0       000000000", "D", 1),
    pad72("     110       0       0       1       0                            LINE", "D", 2),
    pad72("110,0.,0.,0.,10.,20.,30.;                                              1", "P", 1),
    pad72("S0000001G0000002D0000002P0000001", "T", 1),
  ].join("\n");
  assert.throws(() => parseIgesContent(wireframeIges), /no importable 3D geometry/i);
  await assert.rejects(() => parseIgesContentAsync(wireframeIges), /no importable 3D geometry/i);
});

test("P2-1: glTF 2.0 export converts CAD millimetres to metres (1000mm box -> 1.0m)", async () => {
  const { session, call } = createToolHarness();
  const boxId = (await call("create_box", { x: 0, y: 0, z: 0, width: 1000, height: 500, depth: 250 })).entity_ids[0];
  const box = session.geometryEngine.getSolid(boxId)!;

  const gltf = JSON.parse(exportGltfContent([box])) as Record<string, any>;
  const posAccessor = gltf.accessors[0];
  assert.deepEqual(posAccessor.min, [0, 0, 0]);
  approxEqual(posAccessor.max[0], 1.0, 1e-6, "glTF box width in metres");
  approxEqual(posAccessor.max[1], 0.5, 1e-6, "glTF box height in metres");
  approxEqual(posAccessor.max[2], 0.25, 1e-6, "glTF box depth in metres");

  // Also verify raw Float32 vertex buffer values match metres
  const b64 = String(gltf.buffers[0].uri).replace(/^data:application\/octet-stream;base64,/, "");
  const bin = Buffer.from(b64, "base64");
  const posView = gltf.bufferViews[posAccessor.bufferView];
  const floats = new Float32Array(
    bin.buffer,
    bin.byteOffset + posView.byteOffset,
    posView.byteLength / 4,
  );
  let maxX = -Infinity;
  for (let i = 0; i < floats.length; i += 3) {
    if (floats[i] > maxX) maxX = floats[i];
  }
  approxEqual(maxX, 1.0, 1e-6, "glTF binary buffer max X in metres");
});

test("P2-2: 3MF type='model' welds shared vertices and guarantees 0 non-manifold/boundary edges", async () => {
  const { session, call } = createToolHarness();

  const boxId = (await call("create_box", { x: 0, y: 0, z: 0, width: 10, height: 10, depth: 10 })).entity_ids[0];
  const box = session.geometryEngine.getSolid(boxId)!;
  const buf3mf = export3mfBuffer([box]);
  const modelXml = readZipEntries(buf3mf).get("3D/3dmodel.model")!;

  const vertMatches = Array.from(modelXml.matchAll(/<vertex\s+x="([^"]+)"\s+y="([^"]+)"\s+z="([^"]+)"\s*\/>/g));
  const triMatches = Array.from(modelXml.matchAll(/<triangle\s+v1="(\d+)"\s+v2="(\d+)"\s+v3="(\d+)"\s*\/>/g));

  assert.equal(vertMatches.length, 8, `Welded box must have 8 unique vertices, got ${vertMatches.length}`);
  assert.equal(triMatches.length, 12, `Welded box must have 12 triangles, got ${triMatches.length}`);

  const edgeCounts = new Map<string, number>();
  const addEdge = (u: number, v: number) => {
    const key = u < v ? `${u}:${v}` : `${v}:${u}`;
    edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
  };
  for (const m of triMatches) {
    const v1 = Number(m[1]);
    const v2 = Number(m[2]);
    const v3 = Number(m[3]);
    addEdge(v1, v2);
    addEdge(v2, v3);
    addEdge(v3, v1);
  }

  const boundaryEdges = Array.from(edgeCounts.values()).filter((c) => c === 1).length;
  const nonManifoldEdges = Array.from(edgeCounts.values()).filter((c) => c !== 2).length;
  assert.equal(boundaryEdges, 0, `Expected 0 boundary edges in 3MF box, got ${boundaryEdges}`);
  assert.equal(nonManifoldEdges, 0, `Expected every edge shared by exactly 2 triangles, got ${nonManifoldEdges} non-manifold edges`);
});

test("shapeCache compares stored B-Rep content and detects edits through scene references", () => {
  const session = new CadSession();
  const sg = session.sceneGraph;
  const ge = session.geometryEngine;

  const boxId = sg.addEntity({
    type: "box",
    coords: [0, 0, 0, 10, 20, 30],
    properties: { occtBrep: "DBRep_DrawableShape\n" + "1 2 3\n".repeat(100) },
  });
  const boxRef = sg.getEntityRef(boxId)! as Entity3D;
  const mockShape = { kind: "mock-box" };

  ge.registerShape(boxId, mockShape);
  assert.equal(ge.getCachedShape(boxId), mockShape);
  assert.equal(ge.getCachedShape(boxId, ge.getSolid(boxId)), mockShape);
  const previousBrep = boxRef.properties!.occtBrep as string;
  boxRef.properties!.occtBrep = previousBrep.slice(0, -2) + "4\n";
  assert.equal(ge.getCachedShape(boxId, boxRef), undefined);

  ge.registerShape(boxId, mockShape);
  ge.listSolids().find((solid) => solid.id === boxId)!.coords[0] = 5;
  assert.equal(ge.getCachedShape(boxId), undefined);
});

test("shapeCache does not associate an orphaned registration with a later entity", () => {
  const session = new CadSession();
  const ge = session.geometryEngine;
  const orphanShape = { kind: "orphan" };
  ge.registerShape("orphan-id", orphanShape);
  assert.equal(ge.getCachedShape("orphan-id"), orphanShape);
  session.sceneGraph.addEntity({ id: "orphan-id", type: "box", coords: [0, 0, 0, 10, 20, 30] });
  assert.equal(ge.getCachedShape("orphan-id"), undefined);

  ge.registerShape("orphan-id-2", orphanShape);
  ge.invalidateShape("orphan-id-2");
  assert.equal(ge.getCachedShape("orphan-id-2"), undefined);
});

test("shapeCache validates detached clones against the registered geometry", () => {
  const session = new CadSession();
  const sg = session.sceneGraph;
  const ge = session.geometryEngine;

  const boxId = sg.addEntity({
    type: "box",
    coords: [0, 0, 0, 10, 10, 10],
    properties: { occtBrep: "DBRep_DrawableShape\nsynthetic" },
  });
  const mockShape = { kind: "box-v1" };
  ge.registerShape(boxId, mockShape);

  const clone = ge.getSolid(boxId)!;
  assert.equal(ge.getCachedShape(boxId, clone), mockShape);

  // Mutated detached clone misses and evicts
  clone.coords[0] = 250;
  assert.equal(ge.getCachedShape(boxId, clone), undefined);
  assert.equal(ge.getCachedShape(boxId), undefined, "stale entry must be evicted after mismatch");

  // Detached entity passed to registerShape captures registration-time fingerprint and rejects in-place mutation
  const detached = ge.getSolid(boxId)!;
  const detachedShape = { kind: "detached-v1" };
  ge.registerShape(boxId, detachedShape, detached);
  detached.coords[0] = 777;
  assert.equal(ge.getCachedShape(boxId, detached), undefined, "in-place mutation of detached registered entity must invalidate cache");

  const matchingDetached = ge.getSolid(boxId)!;
  ge.registerShape(boxId, detachedShape, matchingDetached);
  assert.equal(ge.getCachedShape(boxId), detachedShape);
});

test("shapeCache invalidates when SceneGraph replaces a solid or edits/removes its referenced profileId", () => {
  const session = new CadSession();
  const sg = session.sceneGraph;
  const ge = session.geometryEngine;

  // 1. Solid replacement via SceneGraph.replaceEntity
  const boxId = sg.addEntity({ type: "box", coords: [0, 0, 0, 10, 10, 10] });
  const boxShape = { kind: "box-orig" };
  ge.registerShape(boxId, boxShape);
  assert.equal(ge.getCachedShape(boxId), boxShape);

  const boxCopy = ge.getSolid(boxId)!;
  sg.replaceEntity({ ...boxCopy, coords: [50, 0, 0, 10, 10, 10] });
  assert.equal(ge.getCachedShape(boxId), undefined, "replaceEntity on solid must invalidate cached shape");

  // Solid deletion via SceneGraph.deleteEntity
  const boxShape2 = { kind: "box-moved" };
  ge.registerShape(boxId, boxShape2);
  assert.equal(ge.getCachedShape(boxId), boxShape2);
  sg.deleteEntity(boxId);
  assert.equal(ge.getCachedShape(boxId), undefined, "deleteEntity on solid must invalidate cached shape");

  // 2. Referenced profileId edit and removal
  const profileId = sg.createRectangle([0, 0, 10, 10]);
  const prismId = sg.addEntity({
    type: "prism",
    coords: [0, 0, 10, 10, 20],
    properties: { profileId, profileType: "rectangle" },
  });
  const prismShapeV1 = { kind: "prism-v1" };
  ge.registerShape(prismId, prismShapeV1);
  assert.equal(ge.getCachedShape(prismId), prismShapeV1);

  const profileRef = sg.getEntityRef(profileId)!;
  profileRef.coords[2] = 20;
  assert.equal(ge.getCachedShape(prismId), undefined, "editing the existing profile object must invalidate the prism cache");

  ge.registerShape(prismId, prismShapeV1);
  const profileCopy = sg.getEntity(profileId)!;
  sg.replaceEntity({ ...profileCopy, coords: [0, 0, 40, 40] });
  assert.equal(ge.getCachedShape(prismId), undefined, "editing referenced profileId must invalidate prism shape cache");

  // Re-register with updated profile, then remove referenced profile -> prism cache must invalidate
  const prismShapeV2 = { kind: "prism-v2" };
  ge.registerShape(prismId, prismShapeV2);
  assert.equal(ge.getCachedShape(prismId), prismShapeV2);
  sg.deleteEntity(profileId);
  assert.equal(ge.getCachedShape(prismId), undefined, "deleting referenced profileId must invalidate prism shape cache");
});

test("getSolid preserves defensive-copy isolation and returns undefined for 2D entities", () => {
  const session = new CadSession();
  const sg = session.sceneGraph;
  const ge = session.geometryEngine;

  const circleId = sg.createCircle([0, 0, 15]);
  assert.equal(ge.getSolid(circleId), undefined, "getSolid must return undefined for 2D entities");
  assert.equal(ge.getSolid("non-existent-id"), undefined);

  const boxId = sg.addEntity({
    type: "box",
    coords: [1, 2, 3, 10, 20, 30],
    properties: {
      tag: "original",
      occtMetrics: {
        volume: 6000,
        surfaceArea: 2200,
        centroid: [6, 12, 18],
        bbox: { min: [1, 2, 3], max: [11, 22, 33] },
        topology: {
          faces: [{ id: "top", normal: [0, 0, 1], center: [6, 12, 33], area: 200, surfaceType: "plane" }],
          edges: [{ id: "edge_1", start: [1, 2, 3], end: [11, 2, 3], length: 10 }],
          vertices: [[1, 2, 3]],
        },
        mesh: { positions: [1, 2, 3, 4, 5, 6], indices: [0, 1, 0] },
      },
    },
  });

  const solidCopy1 = ge.getSolid(boxId)!;
  const solidCopy2 = ge.getSolid(boxId)!;
  const internalRef = sg.getEntityRef(boxId)! as Entity3D;

  assert.notEqual(solidCopy1, internalRef);
  assert.notEqual(solidCopy1, solidCopy2);

  // Mutate every nested structure on solidCopy1
  solidCopy1.coords[0] = 9999;
  solidCopy1.properties!.tag = "mutated";
  const m1 = solidCopy1.properties!.occtMetrics as any;
  m1.mesh.positions[0] = -999;
  m1.topology.faces[0].id = "corrupted";
  m1.bbox.min[0] = -500;

  // Verify SceneGraph internal ref and fresh getSolid copy are completely unaffected
  const fresh = ge.getSolid(boxId)!;
  assert.equal(internalRef.coords[0], 1);
  assert.equal(fresh.coords[0], 1);
  assert.equal(fresh.properties!.tag, "original");
  assert.equal((fresh.properties!.occtMetrics as any).mesh.positions[0], 1);
  assert.equal((fresh.properties!.occtMetrics as any).topology.faces[0].id, "top");
  assert.equal((fresh.properties!.occtMetrics as any).bbox.min[0], 1);
});

test("getSolid detaches nested fields carried through a restored project", () => {
  const session = new CadSession();
  const sg = session.sceneGraph;
  const id = sg.addEntity({ type: "box", coords: [0, 0, 0, 1, 1, 1] });
  const snapshot = sg.exportSnapshot();
  const metadata = { labels: ["original"] };
  const savedSolid = { ...snapshot.entities[0], metadata };
  sg.restoreSnapshot({ ...snapshot, entities: [savedSolid] });

  type SolidWithMetadata = Entity3D & { metadata: typeof metadata };
  const solid = session.geometryEngine.getSolid(id) as SolidWithMetadata;
  solid.metadata.labels[0] = "changed";
  const fresh = session.geometryEngine.getSolid(id) as SolidWithMetadata;
  assert.deepEqual(fresh.metadata.labels, ["original"]);
});

test("STEP and IGES exports omit unread CAD-MCP metadata across sync, async, empty, and multi-solid exports", async () => {
  const { session, call } = createToolHarness();
  const hasIgesMeta = (text: string) =>
    text.includes("CAD_MCP_META_BEGIN") ||
    text.split(/\r?\n/).some((l) => l.length >= 73 && l[72] === "S" && l.slice(0, 72).trim().startsWith("M:"));

  // Empty entity lists still produce valid canonical STEP and 80-col IGES without metadata
  const emptyStepSync = exportStepLikeContent([]);
  const emptyStepAsync = await exportStepContentAsync([]);
  const emptyIgesSync = exportIgesContent([]);
  const emptyIgesAsync = await exportIgesContentAsync([]);
  for (const s of [emptyStepSync, emptyStepAsync]) {
    assert.ok(s.includes("ISO-10303-21;") && s.includes("END-ISO-10303-21;"));
    assert.equal(s.includes("CAD_MCP_SOLID_DATA"), false);
  }
  for (const g of [emptyIgesSync, emptyIgesAsync]) {
    assert.ok(g.includes("T0000001"));
    assert.equal(hasIgesMeta(g), false);
  }

  // Create 20 OCCT-backed solids and verify sync/async exports omit all metadata markers
  const solids: Entity3D[] = [];
  for (let i = 0; i < 20; i++) {
    const id = (await call("create_box", { x: i * 15, y: 0, z: 0, width: 10, height: 10, depth: 10 })).entity_ids[0];
    solids.push(session.geometryEngine.getSolid(id)!);
  }

  await session.geometryEngine.ensureOcctModule();
  const singleStepAsync = await exportStepContentAsync([solids[0]], session.geometryEngine);
  const singleStepSync = exportStepLikeContent([solids[0]], session.geometryEngine);
  const singleIgesAsync = await exportIgesContentAsync([solids[0]], session.geometryEngine);
  const singleIgesSync = exportIgesContent([solids[0]], session.geometryEngine);
  for (const s of [singleStepAsync, singleStepSync]) {
    assert.ok(s.includes("ISO-10303-21;") && s.includes("END-ISO-10303-21;"));
    assert.equal(s.includes("CAD_MCP_SOLID_DATA"), false);
  }
  for (const g of [singleIgesAsync, singleIgesSync]) {
    assert.ok(g.includes("T0000001"));
    assert.equal(hasIgesMeta(g), false);
  }

  const multiStep = await exportStepContentAsync(solids, session.geometryEngine);
  const multiIges = await exportIgesContentAsync(solids, session.geometryEngine);
  assert.equal(multiStep.includes("CAD_MCP_SOLID_DATA"), false);
  assert.equal(hasIgesMeta(multiIges), false);

  const twoStep = await exportStepContentAsync(solids.slice(0, 2), session.geometryEngine);
  const twoIges = await exportIgesContentAsync(solids.slice(0, 2), session.geometryEngine);
  const reimportedStep = await parseStepContentAsync(twoStep, session.geometryEngine);
  const reimportedIges = await parseIgesContentAsync(twoIges, session.geometryEngine);
  assert.equal(reimportedStep.length, 2);
  assert.equal(reimportedIges.length, 2);

  // Pure-JS STEP fallback (unloaded OCCT) also omits CAD_MCP_SOLID_DATA
  resetSharedOpenCascadeAdapter();
  const pureJsStep = exportStepLikeContent([solids[0]]);
  assert.ok(pureJsStep.includes("ISO-10303-21;") && pureJsStep.includes("END-ISO-10303-21;"));
  assert.equal(pureJsStep.includes("CAD_MCP_SOLID_DATA"), false);
  const restored = await parseStepContentAsync(singleStepAsync);
  assert.equal(restored.length, 1);
});
