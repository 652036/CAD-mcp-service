import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Entity2D } from "../src/core/types.js";
import { parseGeoJsonObjectToEntities, parseGeoJsonToEntities } from "../src/parsers/GeoJsonParser.js";
import { parseProjectFileJson, serializeProjectFile } from "../src/project/codec.js";
import { CadSession } from "../src/session/CadSession.js";
import {
  BATCH_DRAWING_LIMITS,
  MAX_BATCH_DRAWINGS,
  registerMapDrawingTools,
} from "../src/tools/mapDrawingTools.js";
import { registerOrganizationTools } from "../src/tools/organizationTools.js";
import { patchEntityProperties, registerQueryTools } from "../src/tools/queryTools.js";
import { registerTerrainAnalysisTools } from "../src/tools/terrainAnalysisTools.js";
import {
  fastClone,
  hasUnsafePropertyKeyDeep,
  isUnsafePropertyKey,
  safeJsonParse,
} from "../src/utils/common.js";
import {
  getEntityPlanarArea,
  POLYGON_AREA_LIMITS,
} from "../src/utils/terrainMath.js";

async function withMcpClient(
  register: (server: McpServer, session: CadSession) => void,
  fn: (client: Client, session: CadSession) => Promise<void>,
): Promise<void> {
  const session = new CadSession();
  const server = new McpServer({ name: "defensive-bounds-test", version: "1.0.0" });
  const client = new Client({ name: "defensive-bounds-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  register(server, session);
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await fn(client, session);
  } finally {
    await client.close();
    await server.close();
  }
}

function makeRegularPolygonCoords(vertexCount: number, radius = 100): number[] {
  const coords: number[] = [];
  for (let i = 0; i < vertexCount; i++) {
    const angle = (2 * Math.PI * i) / vertexCount;
    coords.push(Math.cos(angle) * radius, Math.sin(angle) * radius);
  }
  return coords;
}

function makeSelfIntersectingZigZagCoords(vertexCount: number): number[] {
  const coords: number[] = [];
  for (let i = 0; i < vertexCount; i++) {
    const x = i % 2 === 0 ? i : vertexCount - i;
    const y = (i % 4) * 10 + (i * 0.01);
    coords.push(x, y);
  }
  return coords;
}

function makeHighIntersectionStarCoords(vertexCount: number): number[] {
  const coords: number[] = [];
  const step = Math.floor(vertexCount / 2) - 1;
  for (let i = 0; i < vertexCount; i++) {
    const idx = (i * step) % vertexCount;
    const angle = (2 * Math.PI * idx) / vertexCount;
    coords.push(Math.cos(angle) * 100, Math.sin(angle) * 100);
  }
  return coords;
}

test("batch_generate_svg and batch_generate_pdf enforce MAX_BATCH_DRAWINGS at the MCP validation boundary", async () => {
  assert.equal(Object.isFrozen(BATCH_DRAWING_LIMITS), true);
  assert.equal(BATCH_DRAWING_LIMITS.maxDrawings, MAX_BATCH_DRAWINGS);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cad-batch-limit-"));
  const prevRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  try {
    await withMcpClient(registerMapDrawingTools, async (client, session) => {
      session.sceneGraph.createRectangle([0, 0, 10, 10]);
      const drawing = session.drawingManager.createDrawing("Sheet");

      // Valid batch within limit succeeds
      const okDir = path.join(tmpDir, "ok");
      const okRes = await client.callTool({
        name: "batch_generate_svg",
        arguments: { drawing_ids: [drawing.id], output_dir: okDir },
      });
      assert.equal(okRes.isError, undefined);
      const okPayload = JSON.parse((okRes.content as Array<{ text: string }>)[0].text);
      assert.equal(okPayload.success, true);
      assert.equal(okPayload.data.count, 1);

      // Oversized batch is rejected before creating output directory or writing files
      const oversizedIds = Array.from({ length: MAX_BATCH_DRAWINGS + 1 }, () => drawing.id);
      for (const toolName of ["batch_generate_svg", "batch_generate_pdf"] as const) {
        const blockedDir = path.join(tmpDir, `blocked-${toolName}`);
        let rejected = false;
        try {
          const res = await client.callTool({
            name: toolName,
            arguments: { drawing_ids: oversizedIds, output_dir: blockedDir },
          });
          rejected = res.isError === true;
        } catch {
          rejected = true;
        }
        assert.equal(rejected, true, `${toolName} should reject ${oversizedIds.length} drawings`);
        await assert.rejects(fs.access(blockedDir));
      }
    });
  } finally {
    if (prevRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevRoot;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("getEntityPlanarArea preserves simple polygons and bounds self-intersecting polygon complexity", () => {
  assert.equal(Object.isFrozen(POLYGON_AREA_LIMITS), true);

  // Large simple (non-self-intersecting) polygon uses O(N) shoelace and remains supported
  const largeSimple: Entity2D = {
    id: "simple-large",
    type: "polygon",
    layer: "0",
    coords: makeRegularPolygonCoords(POLYGON_AREA_LIMITS.maxSelfIntersectingVertices + 100, 10),
    properties: { closed: true },
  };
  const simpleArea = getEntityPlanarArea(largeSimple);
  assert.ok(Math.abs(simpleArea - Math.PI * 100) < 0.1);

  // Small self-intersecting bowtie polygon still computes exact unsigned area
  const bowtie: Entity2D = {
    id: "bowtie",
    type: "polygon",
    layer: "0",
    coords: [0, 0, 10, 10, 10, 0, 0, 10],
    properties: { closed: true },
  };
  assert.ok(Math.abs(getEntityPlanarArea(bowtie) - 50) < 1e-6);

  // Self-intersecting polygon exceeding vertex limit is rejected cleanly
  const oversizedSelfIntersecting: Entity2D = {
    id: "self-intersect-too-many-verts",
    type: "polygon",
    layer: "0",
    coords: makeSelfIntersectingZigZagCoords(POLYGON_AREA_LIMITS.maxSelfIntersectingVertices + 2),
    properties: { closed: true },
  };
  assert.throws(
    () => getEntityPlanarArea(oversizedSelfIntersecting),
    /exceeds maximum supported limit/,
  );

  // Self-intersecting star within vertex limit but exceeding intersection budget is rejected cleanly
  const denseStar: Entity2D = {
    id: "self-intersect-dense-star",
    type: "polygon",
    layer: "0",
    coords: makeHighIntersectionStarCoords(201),
    properties: { closed: true },
  };
  assert.throws(
    () => getEntityPlanarArea(denseStar),
    /intersection count exceeds maximum supported limit/,
  );
});

test("measure_polygon_area_stats enforces batch limit and safe group_by handling", async () => {
  await withMcpClient(registerTerrainAnalysisTools, async (client, session) => {
    const id1 = session.sceneGraph.createPolygon([0, 0, 10, 0, 10, 10, 0, 10], {
      properties: { closed: true, zone: "north" },
    });
    const id2 = session.sceneGraph.createPolygon([20, 0, 30, 0, 30, 10, 20, 10], {
      properties: { closed: true, zone: "toString" },
    });

    // Valid grouping including a group value named "toString" accumulates numerically
    const okRes = await client.callTool({
      name: "measure_polygon_area_stats",
      arguments: { entity_ids: [id1, id2], group_by: "zone" },
    });
    assert.equal(okRes.isError, undefined);
    const okPayload = JSON.parse((okRes.content as Array<{ text: string }>)[0].text);
    assert.equal(okPayload.success, true);
    assert.equal(okPayload.data.grouped.north, 100);
    assert.equal(okPayload.data.grouped.toString, 100);

    const duplicateRes = await client.callTool({
      name: "measure_polygon_area_stats",
      arguments: { entity_ids: [id1, id1], group_by: "zone" },
    });
    const duplicatePayload = JSON.parse((duplicateRes.content as Array<{ text: string }>)[0].text);
    assert.equal(duplicatePayload.data.rows.length, 2);
    assert.equal(duplicatePayload.data.grouped.north, 200);

    // Unsafe group_by key is rejected
    const badGroup = await client.callTool({
      name: "measure_polygon_area_stats",
      arguments: { entity_ids: [id1], group_by: "constructor" },
    });
    assert.equal(badGroup.isError, true);
    const badGroupPayload = JSON.parse((badGroup.content as Array<{ text: string }>)[0].text);
    assert.equal(badGroupPayload.success, false);
    assert.match(badGroupPayload.error, /Unsafe group_by property key/);

    // Oversized entity_ids batch is rejected at the validation boundary
    const tooManyIds = Array.from(
      { length: POLYGON_AREA_LIMITS.maxPolygonBatchEntities + 1 },
      () => id1,
    );
    let batchRejected = false;
    try {
      const res = await client.callTool({
        name: "measure_polygon_area_stats",
        arguments: { entity_ids: tooManyIds },
      });
      batchRejected = res.isError === true;
    } catch {
      batchRejected = true;
    }
    assert.equal(batchRejected, true);
  });
});

test("safeJsonParse, fastClone, GeoJSON parser, and project codec strip unsafe property keys", () => {
  assert.equal(isUnsafePropertyKey("__proto__"), true);
  assert.equal(isUnsafePropertyKey("constructor"), true);
  assert.equal(isUnsafePropertyKey("prototype"), true);
  assert.equal(isUnsafePropertyKey("color"), false);

  const parsed = safeJsonParse<Record<string, unknown>>(
    '{"name":"parcel","__proto__":{"polluted":true},"nested":{"constructor":{"x":1},"ok":42}}',
  );
  assert.equal(parsed.name, "parcel");
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, "__proto__"), false);
  assert.equal((parsed as { polluted?: unknown }).polluted, undefined);
  assert.equal(({} as { polluted?: unknown }).polluted, undefined);
  assert.deepEqual(parsed.nested, { ok: 42 });

  // Direct object with own __proto__ property is sanitized by fastClone
  const rawWithProto = JSON.parse('{"label":"A","__proto__":{"injected":true},"prototype":{"bad":1}}');
  assert.equal(hasUnsafePropertyKeyDeep(rawWithProto), true);
  const cloned = fastClone(rawWithProto) as Record<string, unknown>;
  assert.equal(cloned.label, "A");
  assert.equal(Object.prototype.hasOwnProperty.call(cloned, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cloned, "prototype"), false);
  assert.equal((cloned as { injected?: unknown }).injected, undefined);

  // GeoJSON text and object parsing strip unsafe keys while preserving normal attributes
  const geoJsonText = JSON.stringify({
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        id: "f1",
        properties: JSON.parse('{"layer":"parcels","name":"Lot 1","__proto__":{"bad":1},"constructor":"x"}'),
        geometry: { type: "Point", coordinates: [10, 20] },
      },
    ],
  });
  const fromText = parseGeoJsonToEntities(geoJsonText);
  assert.equal(fromText.length, 1);
  assert.equal(fromText[0].layer, "parcels");
  assert.equal(fromText[0].properties?.name, "Lot 1");
  assert.equal(Object.prototype.hasOwnProperty.call(fromText[0].properties, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(fromText[0].properties, "constructor"), false);

  const fromObj = parseGeoJsonObjectToEntities({
    type: "Feature",
    id: "f2",
    properties: JSON.parse('{"name":"Lot 2","__proto__":{"bad":2}}'),
    geometry: { type: "Point", coordinates: [1, 2] },
  });
  assert.equal(fromObj[0].properties?.name, "Lot 2");
  assert.equal(Object.prototype.hasOwnProperty.call(fromObj[0].properties, "__proto__"), false);

  // Project JSON parsing strips unsafe keys from entity properties
  const session = new CadSession();
  const id = session.sceneGraph.createPoint([5, 6], { properties: { tag: "valid" } });
  const rawProject = JSON.parse(serializeProjectFile(session.exportSnapshot()));
  rawProject.snapshot.scene.entities[0].properties = JSON.parse(
    '{"tag":"valid","__proto__":{"bad":3},"prototype":"drop"}',
  );
  const loaded = parseProjectFileJson(JSON.stringify(rawProject));
  const entities = "scene" in loaded.snapshot ? loaded.snapshot.scene.entities : loaded.snapshot.entities;
  assert.equal(entities[0].id, id);
  assert.equal(entities[0].properties?.tag, "valid");
  assert.equal(Object.prototype.hasOwnProperty.call(entities[0].properties, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(entities[0].properties, "prototype"), false);
});

test("safeJsonParse strips Unicode-escaped unsafe keys at any depth while preserving Unicode strings and numeric arrays", () => {
  const payload =
    '{"\\u005f\\u005fproto\\u005f\\u005f":{"polluted":true},' +
    '"label":"\\u4e2d\\u6587",' +
    '"coords":[1,2.5,-3,0],' +
    '"items":[{"\\u0063onstructor":{"bad":1},"\\u0070rototype":"drop","ok":true},[10,20,30]]}';
  const parsed = safeJsonParse<Record<string, unknown>>(payload);
  assert.equal(parsed.label, "中文");
  assert.deepEqual(parsed.coords, [1, 2.5, -3, 0]);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, "__proto__"), false);
  assert.equal(({} as { polluted?: unknown }).polluted, undefined);
  const items = parsed.items as Array<unknown>;
  assert.equal(items.length, 2);
  const first = items[0] as Record<string, unknown>;
  assert.deepEqual(first, { ok: true });
  assert.equal(Object.prototype.hasOwnProperty.call(first, "constructor"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(first, "prototype"), false);
  assert.deepEqual(items[1], [10, 20, 30]);

  // Primitive JSON values pass through unchanged
  assert.equal(safeJsonParse("42"), 42);
  assert.equal(safeJsonParse("null"), null);
  assert.equal(safeJsonParse('"__proto__"'), "__proto__");
});

test("set_entity_property, patchEntityProperties, and insert_block reject unsafe property keys", async () => {
  await withMcpClient(
    (server, session) => {
      registerQueryTools(server, session);
      registerOrganizationTools(server, session);
    },
    async (client, session) => {
      const entityId = session.sceneGraph.createLine([0, 0, 10, 0], { properties: { color: "#111111" } });
      const entity = session.sceneGraph.getEntity(entityId)!;

      assert.throws(
        () => patchEntityProperties(entity, JSON.parse('{"__proto__":{"x":1}}')),
        /unsafe property key/i,
      );

      // Valid property update still works
      const okSet = await client.callTool({
        name: "set_entity_property",
        arguments: { entity_id: entityId, property: "note", value: "ok" },
      });
      assert.equal(JSON.parse((okSet.content as Array<{ text: string }>)[0].text).success, true);

      // Unsafe direct property key is rejected
      for (const badKey of ["__proto__", "constructor", "prototype"]) {
        const res = await client.callTool({
          name: "set_entity_property",
          arguments: { entity_id: entityId, property: badKey, value: "x" },
        });
        const payload = JSON.parse((res.content as Array<{ text: string }>)[0].text);
        assert.equal(payload.success, false);
        assert.match(payload.error, /unsafe property key/i);
      }

      // Nested unsafe key inside properties object is rejected
      const badNested = await client.callTool({
        name: "set_entity_property",
        arguments: {
          entity_id: entityId,
          property: "properties",
          value: JSON.parse('{"color":"#222222","nested":{"constructor":{"x":1}}}'),
        },
      });
      const badNestedPayload = JSON.parse((badNested.content as Array<{ text: string }>)[0].text);
      assert.equal(badNestedPayload.success, false);
      assert.match(badNestedPayload.error, /unsafe property key/i);

      // find_entities_by_property ignores prototype-chain properties
      const findRes = await client.callTool({
        name: "find_entities_by_property",
        arguments: { property: "toString", value: "anything" },
      });
      const findPayload = JSON.parse((findRes.content as Array<{ text: string }>)[0].text);
      assert.equal(findPayload.success, true);
      assert.equal(findPayload.data.count, 0);

      // insert_block rejects unsafe attribute keys and accepts normal ones
      session.organizationManager.createBlock({
        name: "marker",
        entities: [entityId],
        entityTemplates: [session.sceneGraph.getEntity(entityId)!],
        basePoint: { x: 0, y: 0 },
      });
      const badInsert = await client.callTool({
        name: "insert_block",
        arguments: {
          block_name: "marker",
          position: { x: 1, y: 2 },
          attributes: JSON.parse('{"constructor":"bad"}'),
        },
      });
      const badInsertPayload = JSON.parse((badInsert.content as Array<{ text: string }>)[0].text);
      assert.equal(badInsertPayload.success, false);
      assert.match(badInsertPayload.error, /Unsafe attribute key/i);

      const okInsert = await client.callTool({
        name: "insert_block",
        arguments: {
          block_name: "marker",
          position: { x: 1, y: 2 },
          attributes: { label: "M1" },
        },
      });
      const okInsertPayload = JSON.parse((okInsert.content as Array<{ text: string }>)[0].text);
      assert.equal(okInsertPayload.success, true);
      assert.equal(okInsertPayload.data.attributes.label, "M1");
    },
  );
});
