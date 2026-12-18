import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCadMcpServer } from "../src/server/CadMcpServer.js";
import { REGISTERED_TOOL_NAMES, TOOL_ANNOTATIONS, type RegisteredToolName } from "../src/tools/register.js";
import { DEFAULT_RESOURCE_ENTITY_LIMIT } from "../src/resources/register.js";
import { DEFAULT_ENTITY_IDS_LIMIT } from "../src/utils/common.js";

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
