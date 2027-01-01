import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCadMcpServer } from "../src/server/CadMcpServer.js";
import { REGISTERED_TOOL_NAMES, TOOL_ANNOTATIONS, type RegisteredToolName } from "../src/tools/register.js";
import { DEFAULT_RESOURCE_ENTITY_LIMIT } from "../src/resources/register.js";
import { DEFAULT_ENTITY_IDS_LIMIT, capSkippedIds } from "../src/utils/common.js";

async function withConnectedClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const server = await createCadMcpServer();
  const client = new Client({ name: "mcp-compliance-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

test("tools/list exposes all 225 tools with 100% described properties, zero untyped schemas, and zero top-level $ref aliases", async () => {
  await withConnectedClient(async (client) => {
    const { tools } = await client.listTools();
    assert.equal(tools.length, REGISTERED_TOOL_NAMES.length);
    assert.equal(tools.length, 225);

    const missingDescriptions: string[] = [];
    const topLevelRefs: string[] = [];
    const untypedSchemas: string[] = [];

    const checkNestedDescriptions = (schema: Record<string, unknown>, pathPrefix: string) => {
      if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
        for (const [childName, childSchema] of Object.entries(schema.properties as Record<string, Record<string, unknown>>)) {
          if (!childSchema || typeof childSchema !== "object") continue;
          const childPath = `${pathPrefix}.${childName}`;
          if (typeof childSchema.description !== "string" || childSchema.description.trim().length === 0) {
            missingDescriptions.push(childPath);
          }
          checkNestedDescriptions(childSchema, childPath);
        }
      }
      if (schema.items && typeof schema.items === "object") {
        if (Array.isArray(schema.items)) {
          schema.items.forEach((item, idx) => {
            if (item && typeof item === "object") {
              checkNestedDescriptions(item as Record<string, unknown>, `${pathPrefix}[${idx}]`);
            }
          });
        } else {
          checkNestedDescriptions(schema.items as Record<string, unknown>, `${pathPrefix}[]`);
        }
      }
      for (const unionKey of ["anyOf", "oneOf"] as const) {
        const branches = schema[unionKey];
        if (Array.isArray(branches)) {
          branches.forEach((branch, idx) => {
            if (branch && typeof branch === "object") {
              checkNestedDescriptions(branch as Record<string, unknown>, `${pathPrefix}.${unionKey}[${idx}]`);
            }
          });
        }
      }
    };

    for (const tool of tools) {
      const props = (tool.inputSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
      for (const [propName, schema] of Object.entries(props)) {
        if (typeof schema.description !== "string" || schema.description.trim().length === 0) {
          missingDescriptions.push(`${tool.name}.${propName}`);
        }
        checkNestedDescriptions(schema, `${tool.name}.${propName}`);
        if ("$ref" in schema) {
          topLevelRefs.push(`${tool.name}.${propName} -> ${String(schema.$ref)}`);
        }
        const structuralKeys = Object.keys(schema).filter((k) => k !== "description" && k !== "default");
        if (structuralKeys.length === 0) {
          untypedSchemas.push(`${tool.name}.${propName} (empty schema)`);
        }
        if (
          schema.type === "object" &&
          schema.additionalProperties &&
          typeof schema.additionalProperties === "object" &&
          Object.keys(schema.additionalProperties as Record<string, unknown>).length === 0
        ) {
          untypedSchemas.push(`${tool.name}.${propName} (additionalProperties: {})`);
        }
      }
    }

    assert.deepEqual(missingDescriptions, [], `Missing descriptions: ${missingDescriptions.join(", ")}`);
    assert.deepEqual(topLevelRefs, [], `Top-level $ref aliases found: ${topLevelRefs.join(", ")}`);
    assert.deepEqual(untypedSchemas, [], `Untyped schemas found: ${untypedSchemas.join(", ")}`);

    // Spot-check explicitly typed schemas
    const byName = new Map(tools.map((t) => [t.name, t]));
    const listEntitiesProps = byName.get("list_entities")!.inputSchema.properties as Record<string, Record<string, unknown>>;
    assert.equal(listEntitiesProps.filter.type, "object");
    const filterProps = listEntitiesProps.filter.properties as Record<string, Record<string, unknown>>;
    const typeAnyOf = filterProps.type.anyOf as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(typeAnyOf), "list_entities.filter.type should be an anyOf union of single enum or enum array");
    const singleEnum = typeAnyOf.find((s) => Array.isArray(s.enum));
    assert.ok(singleEnum, "list_entities.filter.type should include an EntityType enum branch");
    assert.equal((singleEnum.enum as string[]).length, 25);
    assert.equal(listEntitiesProps.limit.type, "integer");
    assert.equal(listEntitiesProps.offset.type, "integer");

    for (const toolName of ["find_entities_by_property", "set_entity_property"]) {
      const props = byName.get(toolName)!.inputSchema.properties as Record<string, Record<string, unknown>>;
      assert.ok(Array.isArray(props.value.anyOf), `${toolName}.value should be an explicit JSON union`);
    }

    for (const [toolName, propName] of [
      ["add_surface_finish_symbol", "options"],
      ["add_weld_symbol", "options"],
      ["add_gdt_frame", "options"],
      ["add_center_mark", "options"],
      ["add_center_line", "options"],
      ["create_sampling_point", "attributes"],
      ["create_monitoring_well", "attributes"],
      ["create_profile_line", "attributes"],
      ["create_boundary_polygon", "attributes"],
    ] as const) {
      const props = byName.get(toolName)!.inputSchema.properties as Record<string, Record<string, unknown>>;
      assert.equal(props[propName].type, "object");
      assert.ok(
        typeof props[propName].additionalProperties === "object" &&
          Object.keys(props[propName].additionalProperties as Record<string, unknown>).length > 0,
        `${toolName}.${propName} should have typed additionalProperties`,
      );
    }
  });
});

test("mcpJson sets isError: true on success: false and omits isError on success: true", async () => {
  await withConnectedClient(async (client) => {
    // Error paths must set isError: true AND success: false
    const missingProps = await client.callTool({
      name: "get_entity_properties",
      arguments: { entity_id: "nonexistent-entity-1" },
    });
    assert.equal(missingProps.isError, true);
    assert.equal(JSON.parse((missingProps.content as Array<{ text: string }>)[0].text).success, false);

    const missingType = await client.callTool({
      name: "get_entity_type",
      arguments: { entity_id: "nonexistent-entity-2" },
    });
    assert.equal(missingType.isError, true);
    assert.equal(JSON.parse((missingType.content as Array<{ text: string }>)[0].text).success, false);

    const invalidSpline = await client.callTool({
      name: "create_spline",
      arguments: { controlPoints: [{ x: 0, y: 0 }, { x: 10, y: 10 }], degree: 3 },
    });
    assert.equal(invalidSpline.isError, true);
    assert.equal(JSON.parse((invalidSpline.content as Array<{ text: string }>)[0].text).success, false);

    // Success paths must leave isError undefined AND success: true
    const layersRes = await client.callTool({ name: "list_layers", arguments: {} });
    assert.equal(layersRes.isError, undefined);
    assert.equal(JSON.parse((layersRes.content as Array<{ text: string }>)[0].text).success, true);

    const pointRes = await client.callTool({ name: "create_point", arguments: { x: 1, y: 2 } });
    assert.equal(pointRes.isError, undefined);
    assert.equal(JSON.parse((pointRes.content as Array<{ text: string }>)[0].text).success, true);
  });
});

test("tools/list exposes exhaustive MCP annotations for all 225 tools and omits unused axis on solid measure tools", async () => {
  await withConnectedClient(async (client) => {
    const { tools } = await client.listTools();
    assert.equal(tools.length, REGISTERED_TOOL_NAMES.length);
    assert.equal(tools.length, 225);

    const byName = new Map(tools.map((t) => [t.name, t]));
    const openWorldExpected = new Set<string>([
      "import_dwg",
      "export_dwg",
      "dwg_tools_status",
      "autocad_status",
      "autocad_list_documents",
      "autocad_attach",
      "autocad_detach",
      "autocad_activate_document",
      "autocad_get_variables",
      "autocad_list_layers",
      "autocad_list_modelspace_entities",
      "autocad_send_command",
    ]);

    for (const name of REGISTERED_TOOL_NAMES) {
      const tool = byName.get(name);
      assert.ok(tool, `Registered tool missing from tools/list: ${name}`);
      const ann = tool.annotations;
      assert.ok(ann, `Tool ${name} is missing MCP annotations`);
      assert.equal(typeof ann.readOnlyHint, "boolean", `${name}.annotations.readOnlyHint must be boolean`);
      assert.equal(typeof ann.destructiveHint, "boolean", `${name}.annotations.destructiveHint must be boolean`);
      assert.equal(typeof ann.idempotentHint, "boolean", `${name}.annotations.idempotentHint must be boolean`);
      assert.equal(typeof ann.openWorldHint, "boolean", `${name}.annotations.openWorldHint must be boolean`);
      assert.deepEqual(
        {
          readOnlyHint: ann.readOnlyHint,
          destructiveHint: ann.destructiveHint,
          idempotentHint: ann.idempotentHint,
          openWorldHint: ann.openWorldHint,
        },
        TOOL_ANNOTATIONS[name as RegisteredToolName],
        `${name} annotations mismatch TOOL_ANNOTATIONS`,
      );
      if (ann.readOnlyHint) {
        assert.equal(ann.destructiveHint, false, `Read-only tool ${name} must have destructiveHint: false`);
      }
      assert.equal(
        ann.openWorldHint,
        openWorldExpected.has(name),
        `${name}.annotations.openWorldHint should be ${openWorldExpected.has(name)}`,
      );
    }

    // Spot-check read-only vs destructive/disk-writing vs host tools
    for (const ro of ["list_entities", "list_blocks", "get_bounding_box", "compute_section_area", "generate_svg", "measure_volume", "get_project_info"]) {
      assert.equal(byName.get(ro)!.annotations!.readOnlyHint, true, `${ro} should be readOnlyHint: true`);
      assert.equal(byName.get(ro)!.annotations!.destructiveHint, false, `${ro} should be destructiveHint: false`);
    }
    for (const dest of ["delete_entity", "delete_layer", "export_dxf", "save_project", "render_preview", "new_project", "autocad_send_command"]) {
      assert.equal(byName.get(dest)!.annotations!.readOnlyHint, false, `${dest} should be readOnlyHint: false`);
      assert.equal(byName.get(dest)!.annotations!.destructiveHint, true, `${dest} should be destructiveHint: true`);
    }

    // Unused axis removed from measure_volume, measure_surface_area, measure_centroid; kept on measure_moment_of_inertia
    for (const name of ["measure_volume", "measure_surface_area", "measure_centroid"]) {
      const props = byName.get(name)!.inputSchema.properties as Record<string, unknown>;
      assert.equal("axis" in props, false, `${name} should not declare unused axis input property`);
    }
    const inertiaProps = byName.get("measure_moment_of_inertia")!.inputSchema.properties as Record<string, unknown>;
    assert.equal("axis" in inertiaProps, true, "measure_moment_of_inertia must retain axis input property");
  });
});

test("list_blocks, cad://blocks/library, bulk entity_ids, and compute_section_area return bounded payloads by default", async () => {
  await withConnectedClient(async (client) => {
    const callJson = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name, arguments: args });
      const [content] = res.content as Array<{ text: string }>;
      return JSON.parse(content.text) as Record<string, unknown>;
    };

    // 1. Bulk import_csv_points (> 200 points) caps entity_ids with truncation metadata
    const csvRows = ["id,x,y,elevation"];
    for (let i = 0; i < 250; i++) {
      csvRows.push(`p${i},${i * 2},0,${10 + (i % 5)}`);
    }
    const csvRes = await callJson("import_csv_points", { content: csvRows.join("\n"), layer: "survey_pts" });
    assert.equal(csvRes.success, true);
    assert.equal((csvRes.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(csvRes.entity_ids_truncated, true);
    assert.equal(csvRes.entity_ids_total, 250);
    assert.equal((csvRes.data as Record<string, unknown>).imported, 250);

    // 2. get_bounding_box caps entity_ids while keeping exact entity_count
    const bboxRes = await callJson("get_bounding_box", {});
    assert.equal(bboxRes.success, true);
    assert.equal((bboxRes.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(bboxRes.entity_ids_truncated, true);
    assert.equal(bboxRes.entity_ids_total, 250);
    assert.equal((bboxRes.data as Record<string, unknown>).entity_count, 250);

    // 3. export_geojson caps entity_ids while preserving exported_count
    const gjExport = await callJson("export_geojson", {});
    assert.equal(gjExport.success, true);
    assert.equal((gjExport.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(gjExport.entity_ids_truncated, true);
    assert.equal(gjExport.entity_ids_total, 250);
    assert.equal((gjExport.data as Record<string, unknown>).exported_count, 250);

    // 4. rename_layer and delete_layer cap entity_ids while preserving exact counts
    const renameRes = await callJson("rename_layer", { old_name: "survey_pts", new_name: "survey_renamed" });
    assert.equal(renameRes.success, true);
    assert.equal((renameRes.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(renameRes.entity_ids_truncated, true);
    assert.equal(renameRes.entity_ids_total, 250);
    assert.equal((renameRes.data as Record<string, unknown>).updated_entity_count, 250);

    const deleteLayerRes = await callJson("delete_layer", { name: "survey_renamed" });
    assert.equal(deleteLayerRes.success, true);
    assert.equal((deleteLayerRes.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(deleteLayerRes.entity_ids_truncated, true);
    assert.equal(deleteLayerRes.entity_ids_total, 250);
    assert.equal((deleteLayerRes.data as Record<string, unknown>).moved_entity_count, 250);

    // 5. compute_section_area omits samples by default while preserving exact area & sample_count, and caps when include_samples: true
    const profRes = await callJson("create_polyline", {
      points: [{ x: 0, y: 0 }, { x: 500, y: 0 }],
      closed: false,
    });
    const profId = (profRes.entity_ids as string[])[0];

    const secDefault = await callJson("compute_section_area", {
      profile_line_id: profId,
      baseline_elevation: 0,
    });
    assert.equal(secDefault.success, true);
    const secDefaultData = secDefault.data as Record<string, unknown>;
    assert.equal(secDefaultData.sample_count, 250);
    assert.equal("samples" in secDefaultData, false);
    assert.ok(typeof secDefaultData.area === "number" && (secDefaultData.area as number) > 0);

    const secCapped = await callJson("compute_section_area", {
      profile_line_id: profId,
      baseline_elevation: 0,
      include_samples: true,
      max_samples: 25,
    });
    assert.equal(secCapped.success, true);
    const secCappedData = secCapped.data as Record<string, unknown>;
    assert.equal(secCappedData.sample_count, 250);
    assert.equal((secCappedData.samples as unknown[]).length, 25);
    assert.equal(secCappedData.samples_truncated, true);
    assert.equal(secCappedData.area, secDefaultData.area);

    // 6. list_blocks omits entityTemplates by default, paginates, and supports include_templates: true
    const sampleIds = (csvRes.entity_ids as string[]).slice(0, 5);
    for (let i = 0; i < 3; i++) {
      const bRes = await callJson("create_block", {
        name: `blk_${i}`,
        entities: sampleIds,
        base_point: { x: 0, y: 0 },
      });
      assert.equal(bRes.success, true);
    }

    const blocksPage1 = await callJson("list_blocks", { limit: 2, offset: 0 });
    assert.equal(blocksPage1.success, true);
    const p1Data = blocksPage1.data as Record<string, unknown>;
    assert.equal(p1Data.count, 2);
    assert.equal(p1Data.total_count, 3);
    assert.equal(p1Data.has_more, true);
    const p1Blocks = p1Data.blocks as Array<Record<string, unknown>>;
    assert.equal("entityTemplates" in p1Blocks[0], false);
    assert.equal(p1Blocks[0].template_count, 5);

    const blocksWithTemplates = await callJson("list_blocks", { limit: 1, offset: 0, include_templates: true });
    assert.equal(blocksWithTemplates.success, true);
    const wtBlocks = (blocksWithTemplates.data as Record<string, unknown>).blocks as Array<Record<string, unknown>>;
    assert.equal((wtBlocks[0].entityTemplates as unknown[]).length, 5);
    assert.equal(wtBlocks[0].template_count, 5);

    // 7. cad://blocks/library returns compact summaries omitting entityTemplates and caps at DEFAULT_RESOURCE_ENTITY_LIMIT
    const libRes = await client.readResource({ uri: "cad://blocks/library" });
    const libJson = JSON.parse((libRes.contents[0] as { text: string }).text) as Record<string, unknown>;
    const libBlocks = libJson.blocks as Array<Record<string, unknown>>;
    assert.ok(libBlocks.length <= DEFAULT_RESOURCE_ENTITY_LIMIT);
    const blk0 = libBlocks.find((b) => b.name === "blk_0");
    assert.ok(blk0);
    assert.equal("entityTemplates" in blk0, false);
    assert.equal(blk0.template_count, 5);

    for (let i = 3; i < DEFAULT_RESOURCE_ENTITY_LIMIT + 5; i++) {
      await callJson("create_block", {
        name: `blk_${i}`,
        entities: [sampleIds[0]],
        base_point: { x: 0, y: 0 },
      });
    }
    const libTruncRes = await client.readResource({ uri: "cad://blocks/library" });
    const libTruncJson = JSON.parse((libTruncRes.contents[0] as { text: string }).text) as Record<string, unknown>;
    assert.equal((libTruncJson.blocks as unknown[]).length, DEFAULT_RESOURCE_ENTITY_LIMIT);
    assert.equal(libTruncJson.truncated, true);
    assert.equal(libTruncJson.limit, DEFAULT_RESOURCE_ENTITY_LIMIT);
    assert.ok(Number(libTruncJson.total_count) > DEFAULT_RESOURCE_ENTITY_LIMIT);
    assert.match(String(libTruncJson.note), /list_blocks/);
  });
});

function buildBinaryStlBuffer(triangleCount: number): Buffer {
  const buf = Buffer.alloc(84 + triangleCount * 50);
  buf.write("synthetic-binary-stl-50k", 0, "ascii");
  buf.writeUInt32LE(triangleCount, 80);
  let off = 84;
  for (let i = 0; i < triangleCount; i++) {
    const x = (i % 250) * 0.5;
    const y = Math.floor(i / 250) * 0.5;
    // normal (0, 0, 1)
    buf.writeFloatLE(0, off);
    buf.writeFloatLE(0, off + 4);
    buf.writeFloatLE(1, off + 8);
    // v1
    buf.writeFloatLE(x, off + 12);
    buf.writeFloatLE(y, off + 16);
    buf.writeFloatLE(0, off + 20);
    // v2
    buf.writeFloatLE(x + 0.4, off + 24);
    buf.writeFloatLE(y, off + 28);
    buf.writeFloatLE(0, off + 32);
    // v3
    buf.writeFloatLE(x, off + 36);
    buf.writeFloatLE(y + 0.4, off + 40);
    buf.writeFloatLE(0.25, off + 44);
    // attr byte count = 0
    buf.writeUInt16LE(0, off + 48);
    off += 50;
  }
  return buf;
}

test("3D STL and OCCT entities are sanitized at MCP boundaries (< 5 KB) while preserving full export and topology fidelity", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "cad-mcp-3d-sanitize-"));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;
  try {
    await withConnectedClient(async (client) => {
      const callRaw = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await client.callTool({ name, arguments: args });
        const text = (res.content as Array<{ type: string; text: string }>)[0].text;
        return { text, bytes: Buffer.byteLength(text, "utf8"), json: JSON.parse(text) as Record<string, unknown> };
      };

      // 1. Import a 50,000-triangle binary STL (~2.5 MB)
      const triangleCount = 50_000;
      const stlPath = path.join(tmpDir, "mesh_50k.stl");
      await writeFile(stlPath, buildBinaryStlBuffer(triangleCount));

      const importRes = await callRaw("import_stl", { path: stlPath });
      assert.equal(importRes.json.success, true);
      const stlId = (importRes.json.entity_ids as string[])[0];
      assert.ok(stlId);

      const assertSanitizedStlEntity = (entity: Record<string, unknown>, label: string) => {
        const props = entity.properties as Record<string, unknown>;
        assert.ok(props, `${label}: properties should exist`);
        assert.equal("occtBrep" in props, false, `${label}: occtBrep must be stripped`);
        const metrics = props.occtMetrics as Record<string, unknown>;
        assert.ok(metrics, `${label}: occtMetrics should exist`);
        assert.equal("mesh" in metrics, false, `${label}: raw mesh arrays must be stripped`);
        assert.equal("topology" in metrics, false, `${label}: raw topology arrays must be stripped`);
        assert.equal(typeof metrics.surfaceArea, "number", `${label}: scalar surfaceArea preserved`);
        assert.ok(metrics.bbox, `${label}: bbox preserved`);
        const meshSummary = metrics.meshSummary as { vertexCount: number; triangleCount: number };
        assert.deepEqual(meshSummary, { vertexCount: triangleCount * 3, triangleCount }, `${label}: meshSummary counts match`);
      };

      // Check list_entities (limit=1)
      const listRes = await callRaw("list_entities", { include_3d: true, limit: 1 });
      assert.equal(listRes.json.success, true);
      assert.ok(listRes.bytes < 5_000, `list_entities response too large: ${listRes.bytes} bytes`);
      assert.equal(listRes.text.includes('"positions"'), false);
      assert.equal(listRes.text.includes('"indices"'), false);
      assertSanitizedStlEntity(((listRes.json.data as Record<string, unknown>).entities as Array<Record<string, unknown>>)[0], "list_entities");

      // Check cad://entities/list resource
      const resEntities = await client.readResource({ uri: "cad://entities/list" });
      const resText = (resEntities.contents[0] as { text: string }).text;
      const resBytes = Buffer.byteLength(resText, "utf8");
      assert.ok(resBytes < 5_000, `cad://entities/list response too large: ${resBytes} bytes`);
      const resJson = JSON.parse(resText) as Array<Record<string, unknown>>;
      assertSanitizedStlEntity(resJson[0], "cad://entities/list");

      // Check get_entity_properties
      const propRes = await callRaw("get_entity_properties", { entity_id: stlId });
      assert.equal(propRes.json.success, true);
      assert.ok(propRes.bytes < 5_000, `get_entity_properties response too large: ${propRes.bytes} bytes`);
      assertSanitizedStlEntity((propRes.json.data as Record<string, unknown>).entity as Record<string, unknown>, "get_entity_properties");

      // Check find_entities_by_layer (limit=1)
      const byLayerRes = await callRaw("find_entities_by_layer", { layer_name: "0", limit: 1 });
      assert.equal(byLayerRes.json.success, true);
      assert.ok(byLayerRes.bytes < 5_000, `find_entities_by_layer response too large: ${byLayerRes.bytes} bytes`);
      assertSanitizedStlEntity(((byLayerRes.json.data as Record<string, unknown>).entities as Array<Record<string, unknown>>)[0], "find_entities_by_layer");

      // Check set_entity_property (tag with domain kind so we can also test find_entities_by_property and list_entities_by_domain_kind)
      const setPropRes = await callRaw("set_entity_property", { entity_id: stlId, property: "kind", value: "sampling_point" });
      assert.equal(setPropRes.json.success, true);
      assert.ok(setPropRes.bytes < 5_000, `set_entity_property response too large: ${setPropRes.bytes} bytes`);
      assertSanitizedStlEntity((setPropRes.json.data as Record<string, unknown>).entity as Record<string, unknown>, "set_entity_property");

      // Check find_entities_by_property
      const byPropRes = await callRaw("find_entities_by_property", { property: "kind", value: "sampling_point", limit: 1 });
      assert.equal(byPropRes.json.success, true);
      assert.ok(byPropRes.bytes < 5_000, `find_entities_by_property response too large: ${byPropRes.bytes} bytes`);
      assertSanitizedStlEntity(((byPropRes.json.data as Record<string, unknown>).entities as Array<Record<string, unknown>>)[0], "find_entities_by_property");

      // Check find_entities_in_region
      const inRegionRes = await callRaw("find_entities_in_region", { x1: -10, y1: -10, x2: 500, y2: 500, limit: 1 });
      assert.equal(inRegionRes.json.success, true);
      assert.ok(inRegionRes.bytes < 5_000, `find_entities_in_region response too large: ${inRegionRes.bytes} bytes`);
      const regionEntities = (inRegionRes.json.data as Record<string, unknown>).entities as Array<Record<string, unknown>>;
      if (regionEntities.length > 0) {
        assertSanitizedStlEntity(regionEntities[0], "find_entities_in_region");
      }

      // Check list_entities_by_domain_kind & cad://domain/sampling_points
      const byDomainRes = await callRaw("list_entities_by_domain_kind", { kind: "sampling_point", limit: 1 });
      assert.equal(byDomainRes.json.success, true);
      assert.ok(byDomainRes.bytes < 5_000, `list_entities_by_domain_kind response too large: ${byDomainRes.bytes} bytes`);
      assertSanitizedStlEntity(((byDomainRes.json.data as Record<string, unknown>).entities as Array<Record<string, unknown>>)[0], "list_entities_by_domain_kind");

      const domainRes = await client.readResource({ uri: "cad://domain/sampling_points" });
      const domainText = (domainRes.contents[0] as { text: string }).text;
      assert.ok(Buffer.byteLength(domainText, "utf8") < 5_000, "cad://domain/sampling_points response too large");
      assertSanitizedStlEntity((JSON.parse(domainText) as Array<Record<string, unknown>>)[0], "cad://domain/sampling_points");

      // Check summarizeBlockDefinition default (omits entityTemplates) and include_templates: true on a 3D STL block
      const blkCreateDefault = await callRaw("create_block", { name: "blk_3d_stl_default", entities: [stlId], base_point: { x: 0, y: 0, z: 0 } });
      assert.equal(blkCreateDefault.json.success, true);
      assert.ok(blkCreateDefault.bytes < 5_000, "create_block should not echo the full STL mesh");
      const createdBlockDefault = (blkCreateDefault.json.data as Record<string, unknown>).block as Record<string, unknown>;
      assert.equal("entityTemplates" in createdBlockDefault, false, "create_block must omit entityTemplates by default");
      assert.equal(createdBlockDefault.template_count, 1);
      assert.equal(createdBlockDefault.entity_count, 1);

      const blkCreate = await callRaw("create_block", { name: "blk_3d_stl", entities: [stlId], base_point: { x: 0, y: 0, z: 0 }, include_templates: true });
      assert.equal(blkCreate.json.success, true);
      assert.ok(blkCreate.bytes < 5_000, "create_block(include_templates=true) should not echo the full STL mesh");
      const createdBlock = (blkCreate.json.data as Record<string, unknown>).block as Record<string, unknown>;
      assertSanitizedStlEntity((createdBlock.entityTemplates as Array<Record<string, unknown>>)[0], "create_block.entityTemplates");
      const blkList = await callRaw("list_blocks", { limit: 1, include_templates: true });
      assert.equal(blkList.json.success, true);
      assert.ok(blkList.bytes < 5_000, `list_blocks(include_templates=true) response too large: ${blkList.bytes} bytes`);
      const blkTemplates = (((blkList.json.data as Record<string, unknown>).blocks as Array<Record<string, unknown>>)[0].entityTemplates) as Array<Record<string, unknown>>;
      assertSanitizedStlEntity(blkTemplates[0], "list_blocks.entityTemplates");

      // 2. Verify STL export round-trip preserves all 50,000 triangles after sanitized queries
      const exportedStlPath = path.join(tmpDir, "exported_50k.stl");
      const exportStlRes = await callRaw("export_stl", { entity_ids: [stlId], path: exportedStlPath });
      assert.equal(exportStlRes.json.success, true);
      const exportedStlText = await readFile(exportedStlPath, "utf8");
      const exportedFacets = (exportedStlText.match(/\bfacet normal\b/g) ?? []).length;
      assert.equal(exportedFacets, triangleCount, "Exported STL must preserve all 50,000 triangles");

      // 3. Verify OCCT 3D solid strips occtBrep and topology/mesh arrays while preserving STEP export & get_topology fidelity
      const boxRes = await callRaw("create_box", { width: 20, height: 15, depth: 10 });
      assert.equal(boxRes.json.success, true);
      const boxId = (boxRes.json.entity_ids as string[])[0];

      const boxPropRes = await callRaw("get_entity_properties", { entity_id: boxId });
      assert.equal(boxPropRes.json.success, true);
      assert.ok(boxPropRes.bytes < 5_000, `OCCT box get_entity_properties too large: ${boxPropRes.bytes} bytes`);
      const boxEntity = (boxPropRes.json.data as Record<string, unknown>).entity as Record<string, unknown>;
      const boxProps = boxEntity.properties as Record<string, unknown>;
      assert.equal("occtBrep" in boxProps, false, "occtBrep must be stripped");
      if ("hasOcctBrep" in boxProps) {
        assert.equal(boxProps.hasOcctBrep, true);
        assert.ok(typeof boxProps.occtBrepBytes === "number" && (boxProps.occtBrepBytes as number) > 0);
      }
      if (boxProps.occtMetrics && typeof boxProps.occtMetrics === "object") {
        const boxMetrics = boxProps.occtMetrics as Record<string, unknown>;
        assert.equal("mesh" in boxMetrics, false);
        assert.equal("topology" in boxMetrics, false);
        if (boxMetrics.topologySummary) {
          const topoSum = boxMetrics.topologySummary as { faceCount: number; edgeCount: number; vertexCount: number };
          assert.ok(topoSum.faceCount >= 6);
          assert.ok(topoSum.edgeCount >= 12);
          assert.ok(topoSum.vertexCount >= 8);
        }
      }

      // get_topology must still return full face/edge/vertex topology
      const topoRes = await callRaw("get_topology", { solid_id: boxId });
      assert.equal(topoRes.json.success, true);
      const topoData = topoRes.json.data as Record<string, unknown>;
      assert.ok((topoData.faces as unknown[]).length >= 6);
      assert.ok((topoData.edges as unknown[]).length >= 12);

      // STEP export + re-import round-trip preserves exact volume (20*15*10 = 3000)
      const exportedStepPath = path.join(tmpDir, "box.step");
      const exportStepRes = await callRaw("export_step", { entity_ids: [boxId], path: exportedStepPath });
      assert.equal(exportStepRes.json.success, true);
      const reimportStepRes = await callRaw("import_step", { path: exportedStepPath });
      assert.equal(reimportStepRes.json.success, true);
      const reimportedId = (reimportStepRes.json.entity_ids as string[])[0];
      const reimportedProps = await callRaw("get_entity_properties", { entity_id: reimportedId });
      assert.equal(reimportedProps.json.success, true);
      assert.ok(reimportedProps.bytes < 5_000);
      const reimportedMetrics = ((reimportedProps.json.data as Record<string, unknown>).entity as { properties?: { occtMetrics?: { volume?: number } } }).properties?.occtMetrics;
      if (reimportedMetrics?.volume !== undefined) {
        assert.ok(Math.abs(reimportedMetrics.volume - 3000) < 1e-2, `Expected volume ~3000, got ${reimportedMetrics.volume}`);
      }
    });
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Bulk array, styling, block, group, and grid tools cap entity_ids at 200 without duplicating UUID lists", async () => {
  await withConnectedClient(async (client) => {
    const callJson = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name, arguments: args });
      return JSON.parse((res.content as Array<{ type: string; text: string }>)[0].text) as Record<string, unknown>;
    };

    const seedRes = await callJson("create_line", { x1: 0, y1: 0, x2: 1, y2: 0 });
    assert.equal(seedRes.success, true);
    const seedId = (seedRes.entity_ids as string[])[0];

    // 1. array_rectangular (100x100 -> 9,999 created)
    const rectRes = await callJson("array_rectangular", {
      entity_ids: [seedId],
      rows: 100,
      cols: 100,
      dx: 2,
      dy: 2,
    });
    assert.equal(rectRes.success, true);
    assert.equal((rectRes.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(rectRes.entity_ids_truncated, true);
    assert.equal(rectRes.entity_ids_total, 9999);
    assert.equal((rectRes.data as Record<string, unknown>).created_count, 9999);

    // Collect 250 entity IDs via paginated list_entities for subsequent bulk tests
    const page1 = await callJson("list_entities", { limit: 250, offset: 0 });
    assert.equal(page1.success, true);
    const bulkIds = ((page1.data as Record<string, unknown>).entities as Array<{ id: string }>).map((e) => e.id);
    assert.equal(bulkIds.length, 250);

    // 2. array_polar (250 instances -> 249 created)
    const polarRes = await callJson("array_polar", {
      entity_ids: [seedId],
      center: { x: 0, y: 0 },
      count: 250,
    });
    assert.equal(polarRes.success, true);
    assert.equal((polarRes.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(polarRes.entity_ids_truncated, true);
    assert.equal(polarRes.entity_ids_total, 249);
    assert.equal((polarRes.data as Record<string, unknown>).created_count, 249);

    // 3. mirror_2d (250 source entities -> 250 created)
    const mirrorRes = await callJson("mirror_2d", {
      entity_ids: bulkIds,
      axis_start: { x: 0, y: -10 },
      axis_end: { x: 0, y: 10 },
    });
    assert.equal(mirrorRes.success, true);
    assert.equal((mirrorRes.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(mirrorRes.entity_ids_truncated, true);
    assert.equal(mirrorRes.entity_ids_total, 250);
    assert.equal((mirrorRes.data as Record<string, unknown>).created_count, 250);

    // 4. set_entity_layer (250 valid + 250 unknown IDs)
    await callJson("create_layer", { name: "BULK_LAYER" });
    const unknownIds = Array.from({ length: 250 }, (_, i) => `missing-id-${i}`);
    const layerRes = await callJson("set_entity_layer", {
      entity_ids: [...bulkIds, ...unknownIds],
      layer_name: "BULK_LAYER",
    });
    assert.equal(layerRes.success, true);
    assert.equal((layerRes.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(layerRes.entity_ids_truncated, true);
    assert.equal(layerRes.entity_ids_total, 250);
    const layerData = layerRes.data as Record<string, unknown>;
    assert.equal(layerData.updated_count, 250);
    assert.equal("updated" in layerData, false);
    assert.equal((layerData.not_found as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(layerData.not_found_truncated, true);
    assert.equal(layerData.not_found_total, 250);

    // 5-7. set_entity_color, set_entity_linetype, set_entity_lineweight
    for (const [toolName, extraArg] of [
      ["set_entity_color", { color: "#ff0000" }],
      ["set_entity_linetype", { linetype: "DASHED" }],
      ["set_entity_lineweight", { lineweight: 0.35 }],
    ] as const) {
      const styleRes = await callJson(toolName, {
        entity_ids: [...bulkIds, ...unknownIds],
        ...extraArg,
      });
      assert.equal(styleRes.success, true, `${toolName} should succeed`);
      assert.equal((styleRes.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT, `${toolName} entity_ids capped`);
      assert.equal(styleRes.entity_ids_truncated, true, `${toolName} entity_ids_truncated`);
      assert.equal(styleRes.entity_ids_total, 250, `${toolName} entity_ids_total`);
      const styleData = styleRes.data as Record<string, unknown>;
      assert.equal(styleData.updated_count, 250, `${toolName} updated_count`);
      assert.equal("updated" in styleData, false, `${toolName} must not duplicate data.updated`);
      assert.equal((styleData.not_found as string[]).length, DEFAULT_ENTITY_IDS_LIMIT, `${toolName} not_found capped`);
      assert.equal(styleData.not_found_truncated, true, `${toolName} not_found_truncated`);
      assert.equal(styleData.not_found_total, 250, `${toolName} not_found_total`);
    }

    // 8-9. insert_block and explode_block (250 entities)
    const blkRes = await callJson("create_block", {
      name: "bulk_block_250",
      entities: bulkIds,
      base_point: { x: 0, y: 0 },
    });
    assert.equal(blkRes.success, true);

    const insRes = await callJson("insert_block", {
      block_name: "bulk_block_250",
      position: { x: 1000, y: 1000 },
    });
    assert.equal(insRes.success, true);
    assert.equal((insRes.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(insRes.entity_ids_truncated, true);
    assert.equal(insRes.entity_ids_total, 250);
    const insData = insRes.data as Record<string, unknown>;
    assert.equal(insData.entity_count, 250);
    const instanceId = insData.group_id as string;

    const expRes = await callJson("explode_block", { instance_id: instanceId });
    assert.equal(expRes.success, true);
    assert.equal((expRes.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(expRes.entity_ids_truncated, true);
    assert.equal(expRes.entity_ids_total, 250);
    assert.equal((expRes.data as Record<string, unknown>).entity_count, 250);

    // 10. select_group (250 entities) omits duplicated data.group.entityIds
    const grpCreateRes = await callJson("create_group", { entity_ids: bulkIds, name: "bulk_group_250" });
    assert.equal(grpCreateRes.success, true);
    const groupId = ((grpCreateRes.data as Record<string, unknown>).group as { id: string }).id;

    const selRes = await callJson("select_group", { group_id: groupId });
    assert.equal(selRes.success, true);
    assert.equal((selRes.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(selRes.entity_ids_truncated, true);
    assert.equal(selRes.entity_ids_total, 250);
    const selGroup = (selRes.data as Record<string, unknown>).group as Record<string, unknown>;
    assert.equal(selGroup.id, groupId);
    assert.equal(selGroup.entity_count, 250);
    assert.equal("entityIds" in selGroup, false, "select_group must not duplicate group.entityIds");

    // Keep the existing response shape for small selections.
    const smallIds = bulkIds.slice(0, 2);
    const smallColor = await callJson("set_entity_color", { entity_ids: smallIds, color: "#0000ff" });
    assert.deepEqual((smallColor.data as Record<string, unknown>).updated, smallIds);
    const smallGroup = await callJson("create_group", { entity_ids: smallIds, name: "pair" });
    const pairId = ((smallGroup.data as Record<string, unknown>).group as { id: string }).id;
    const selected = await callJson("select_group", { group_id: pairId });
    assert.deepEqual(((selected.data as Record<string, unknown>).group as { entityIds: string[] }).entityIds, smallIds);

    // 11. add_coordinate_grid (> 200 entities: 101 x-lines + 101 y-lines + 202 labels = 404 entities)
    const layoutRes = await callJson("create_map_layout", { name: "grid_test_layout" });
    assert.equal(layoutRes.success, true);
    const drawingId = ((layoutRes.data as Record<string, unknown>).drawing as { id: string }).id;

    const gridRes = await callJson("add_coordinate_grid", {
      drawing_id: drawingId,
      extent: { minX: 0, minY: 0, maxX: 100, maxY: 100 },
      spacing: 1,
    });
    assert.equal(gridRes.success, true);
    assert.equal((gridRes.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
    assert.equal(gridRes.entity_ids_truncated, true);
    assert.equal(gridRes.entity_ids_total, 404);
    const gridData = gridRes.data as Record<string, unknown>;
    assert.equal(gridData.count, 404);
    assert.equal(gridData.line_count, 202);
    assert.equal(gridData.label_count, 202);
  });
});

test("Topology, interference, block/group, and exporter responses are paginated and bounded", async () => {
  // Unit check for shared capSkippedIds helper
  const smallSkipped = capSkippedIds(["a", "b"]);
  assert.deepEqual(smallSkipped.skipped_ids, ["a", "b"]);
  assert.equal(smallSkipped.skipped_count, 2);
  assert.equal("skipped_ids_truncated" in smallSkipped, false);

  const largeSkippedInput = Array.from({ length: 250 }, (_, i) => `id_${i}`);
  const largeSkipped = capSkippedIds(largeSkippedInput);
  assert.equal(largeSkipped.skipped_ids.length, DEFAULT_ENTITY_IDS_LIMIT);
  assert.equal(largeSkipped.skipped_count, 250);
  assert.equal(largeSkipped.skipped_ids_truncated, true);
  assert.equal(largeSkipped.skipped_ids_total, 250);

  const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-mcp-bounds-")));
  const prevWorkspaceRoot = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = tmpDir;

  try {
    await withConnectedClient(async (client) => {
      const callJson = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await client.callTool({ name, arguments: args });
        return JSON.parse((res.content as Array<{ type: string; text: string }>)[0].text) as Record<string, unknown>;
      };

      // 1. Topology pagination & get_face_normal error capping
      const boxRes = await callJson("create_box", { width: 20, height: 20, depth: 20 });
      assert.equal(boxRes.success, true);
      const boxId = (boxRes.entity_ids as string[])[0];

      const edgePage = await callJson("get_edge_list", { solid_id: boxId, limit: 5, offset: 2 });
      assert.equal(edgePage.success, true);
      const edgeData = edgePage.data as Record<string, unknown>;
      assert.equal(edgeData.count, 5);
      assert.ok((edgeData.total_count as number) >= 12);
      assert.equal(edgeData.offset, 2);
      assert.equal(edgeData.limit, 5);
      assert.equal(edgeData.has_more, true);
      assert.equal((edgeData.edges as unknown[]).length, 5);
      assert.equal("edge_details" in edgeData, false, "get_edge_list must not duplicate edge_details");

      const facePage = await callJson("get_face_list", { solid_id: boxId, limit: 2, offset: 0 });
      assert.equal(facePage.success, true);
      const faceData = facePage.data as Record<string, unknown>;
      assert.equal(faceData.count, 2);
      assert.ok((faceData.total_count as number) >= 6);
      assert.equal(faceData.has_more, true);
      assert.equal((faceData.faces as unknown[]).length, 2);
      assert.equal("face_details" in faceData, false, "get_face_list must not duplicate face_details");

      const vertPage = await callJson("get_vertex_list", { solid_id: boxId, limit: 3, offset: 0 });
      assert.equal(vertPage.success, true);
      const vertData = vertPage.data as Record<string, unknown>;
      assert.equal(vertData.count, 3);
      assert.ok((vertData.total_count as number) >= 8);
      assert.equal(vertData.has_more, true);
      assert.equal((vertData.vertices as unknown[]).length, 3);

      const topoPage = await callJson("get_topology", { solid_id: boxId, limit: 4, offset: 0 });
      assert.equal(topoPage.success, true);
      const topoData = topoPage.data as Record<string, unknown>;
      assert.equal((topoData.faces as unknown[]).length, 4);
      assert.equal((topoData.edges as unknown[]).length, 4);
      assert.equal((topoData.vertices as unknown[]).length, 4);
      assert.ok((topoData.face_count as number) >= 6);
      assert.ok((topoData.edge_count as number) >= 12);
      assert.ok((topoData.vertex_count as number) >= 8);
      assert.equal(topoData.has_more, true);

      const badFace = await callJson("get_face_normal", { solid_id: boxId, face_id: "nonexistent_face" });
      assert.equal(badFace.success, false);
      assert.match(String(badFace.error), /Valid faces \(6\)/i);

      // 2. check_interference pagination (5 overlapping boxes in an assembly -> 10 collisions)
      const asmRes = await callJson("create_assembly", { name: "interference_asm" });
      assert.equal(asmRes.success, true);
      const assemblyId = ((asmRes.data as Record<string, unknown>).assembly as { id: string }).id;
      const overlapIds: string[] = [boxId];
      for (let i = 1; i < 5; i++) {
        const b = await callJson("create_box", { x: i * 2, y: 0, z: 0, width: 20, height: 20, depth: 20 });
        overlapIds.push((b.entity_ids as string[])[0]);
      }
      for (let i = 0; i < overlapIds.length; i++) {
        const compRes = await callJson("add_component", {
          assembly_id: assemblyId,
          file_path_or_id: overlapIds[i],
          position: [0, 0, 0],
        });
        assert.equal(compRes.success, true);
      }
      const interferencePage = await callJson("check_interference", { assembly_id: assemblyId, limit: 3, offset: 2 });
      assert.equal(interferencePage.success, true);
      const intData = interferencePage.data as Record<string, unknown>;
      assert.equal(intData.count, 3);
      assert.equal(intData.total_count, 10);
      assert.equal(intData.offset, 2);
      assert.equal(intData.limit, 3);
      assert.equal(intData.has_more, true);
      assert.equal((intData.collisions as unknown[]).length, 3);

      // 3. Block & group payload caps + cad://blocks/library
      const seedLine = await callJson("create_line", { x1: 0, y1: 0, x2: 10, y2: 0 });
      const seedLineId = (seedLine.entity_ids as string[])[0];
      await callJson("array_rectangular", {
        entity_ids: [seedLineId],
        rows: 16,
        cols: 16,
        dx: 2,
        dy: 2,
      });
      const entitiesPage = await callJson("list_entities", { type: "line", limit: 250, offset: 0 });
      const lineIds = ((entitiesPage.data as Record<string, unknown>).entities as Array<{ id: string }>).map((e) => e.id);
      assert.equal(lineIds.length, 250);

      const blkCreate = await callJson("create_block", {
        name: "capped_block_250",
        entities: lineIds,
        base_point: { x: 0, y: 0 },
      });
      assert.equal(blkCreate.success, true);
      const blkObj = (blkCreate.data as Record<string, unknown>).block as Record<string, unknown>;
      assert.equal((blkObj.entities as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
      assert.equal(blkObj.entity_count, 250);
      assert.equal(blkObj.entities_truncated, true);
      assert.equal("entityTemplates" in blkObj, false);

      const blkEdit = await callJson("edit_block", { block_name: "capped_block_250", entities: lineIds });
      assert.equal(blkEdit.success, true);
      const blkEditObj = (blkEdit.data as Record<string, unknown>).block as Record<string, unknown>;
      assert.equal((blkEditObj.entities as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
      assert.equal("entityTemplates" in blkEditObj, false);

      const blkAttr = await callJson("define_attribute", {
        block_name: "capped_block_250",
        tag: "PART_NO",
        prompt: "Part number",
        default_value: "P-001",
      });
      assert.equal(blkAttr.success, true);
      const blkAttrObj = (blkAttr.data as Record<string, unknown>).block as Record<string, unknown>;
      assert.equal("entityTemplates" in blkAttrObj, false);

      const blocksResource = await client.readResource({ uri: "cad://blocks/library" });
      const blocksPayload = JSON.parse((blocksResource.contents[0] as { text: string }).text) as {
        blocks: Array<Record<string, unknown>>;
      };
      const libBlock = blocksPayload.blocks.find((b) => b.name === "capped_block_250")!;
      assert.ok(libBlock);
      assert.equal((libBlock.entities as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
      assert.equal(libBlock.entity_count, 250);
      assert.equal(libBlock.entities_truncated, true);

      const grpBig = await callJson("create_group", { entity_ids: lineIds, name: "capped_group_250" });
      assert.equal(grpBig.success, true);
      assert.equal((grpBig.entity_ids as string[]).length, DEFAULT_ENTITY_IDS_LIMIT);
      assert.equal(grpBig.entity_ids_truncated, true);
      assert.equal(grpBig.entity_ids_total, 250);
      const grpBigObj = (grpBig.data as Record<string, unknown>).group as Record<string, unknown>;
      assert.equal(grpBigObj.entity_count, 250);
      assert.equal("entityIds" in grpBigObj, false);

      // 4. Exporter skipped-ID caps (export_dxf, export_geojson, export_shapefile)
      // Create 205 boxes (skipped by 2D-only exporters)
      const boxIdsForSkip: string[] = [...overlapIds];
      while (boxIdsForSkip.length < 205) {
        const b = await callJson("create_box", { x: boxIdsForSkip.length * 25, y: 100, z: 0, width: 5, height: 5, depth: 5 });
        boxIdsForSkip.push((b.entity_ids as string[])[0]);
      }

      const dxfRes = await callJson("export_dxf", {
        path: path.join(tmpDir, "skipped_cap.dxf"),
        entity_ids: [seedLineId, ...boxIdsForSkip],
      });
      assert.equal(dxfRes.success, true);
      const dxfData = dxfRes.data as Record<string, unknown>;
      assert.equal((dxfData.skipped_entities as unknown[]).length, DEFAULT_ENTITY_IDS_LIMIT);
      assert.equal(dxfData.skipped_count, 205);
      assert.equal(dxfData.skipped_entities_truncated, true);
      assert.equal(dxfData.skipped_entities_total, 205);

      // Create 205 2D circle entities (skipped by GeoJSON/Shapefile exporters)
      const seedCircle = await callJson("create_circle", { cx: 0, cy: 0, radius: 5 });
      assert.equal(seedCircle.success, true);
      const seedCircleId = (seedCircle.entity_ids as string[])[0];
      await callJson("array_rectangular", {
        entity_ids: [seedCircleId],
        rows: 15,
        cols: 15,
        dx: 12,
        dy: 12,
      });
      const circlesPage = await callJson("list_entities", { filter: { type: "circle" }, limit: 205, offset: 0 });
      const circleIdsForSkip = ((circlesPage.data as Record<string, unknown>).entities as Array<{ id: string }>).map((e) => e.id);
      assert.equal(circleIdsForSkip.length, 205);

      const geoRes = await callJson("export_geojson", {
        path: path.join(tmpDir, "skipped_cap.geojson"),
        entity_ids: [seedLineId, ...circleIdsForSkip],
      });
      assert.equal(geoRes.success, true);
      const geoData = geoRes.data as Record<string, unknown>;
      assert.equal((geoData.skipped_ids as unknown[]).length, DEFAULT_ENTITY_IDS_LIMIT);
      assert.equal(geoData.skipped_count, 205);
      assert.equal(geoData.skipped_ids_truncated, true);
      assert.equal(geoData.skipped_ids_total, 205);

      const shpRes = await callJson("export_shapefile", {
        path: path.join(tmpDir, "skipped_cap.shp"),
        entity_ids: [seedLineId, ...circleIdsForSkip],
      });
      assert.equal(shpRes.success, true);
      const shpData = shpRes.data as Record<string, unknown>;
      assert.equal((shpData.skipped_ids as unknown[]).length, DEFAULT_ENTITY_IDS_LIMIT);
      assert.equal(shpData.skipped_count, 205);
      assert.equal(shpData.skipped_ids_truncated, true);
      assert.equal(shpData.skipped_ids_total, 205);
    });
  } finally {
    if (prevWorkspaceRoot === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = prevWorkspaceRoot;
    await rm(tmpDir, { recursive: true, force: true });
  }
});
