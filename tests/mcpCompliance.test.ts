import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCadMcpServer } from "../src/server/CadMcpServer.js";
import { REGISTERED_TOOL_NAMES } from "../src/tools/register.js";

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
