import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Entity2D } from "../src/core/types.js";
import { parseProjectFileJson } from "../src/project/codec.js";
import { createCadMcpServer } from "../src/server/CadMcpServer.js";
import { entitiesToSvg } from "../src/tools/preview/svgPreview.js";
import { TABLE_LIMITS, TABLE_RENDER_LIMITS } from "../src/utils/tableLimits.js";

type ToolPayload = {
  success: boolean;
  error?: string;
  entity_ids?: string[];
  data?: Record<string, unknown>;
};

async function withMcpClient(
  fn: (call: (name: string, args?: Record<string, unknown>) => Promise<ToolPayload>) => Promise<void>,
): Promise<void> {
  const server = await createCadMcpServer();
  const client = new Client({ name: "table-preview-limits-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const call = async (
      name: string,
      args: Record<string, unknown> = {},
    ): Promise<ToolPayload> => {
      const response = await client.callTool({ name, arguments: args });
      const [content] = response.content as Array<{ text?: string }>;
      if (response.isError) {
        return { success: false, error: content?.text ?? "Tool error" };
      }
      return JSON.parse(content?.text ?? "{}") as ToolPayload;
    };
    await fn(call);
  } finally {
    await client.close();
    await server.close();
  }
}

function projectWithTable(properties: Record<string, unknown>): string {
  return JSON.stringify({
    format: "cad-mcp-project",
    formatVersion: 1,
    savedAt: "2026-12-02T00:00:00.000Z",
    snapshot: {
      version: 1,
      projectName: "table-limits",
      updatedAt: "2026-12-02T00:00:00.000Z",
      layers: [{ name: "0", visible: true, locked: false }],
      entities: [{ id: "table-1", type: "table", coords: [0, 0], properties }],
    },
  });
}

function tableEntity(properties: Record<string, unknown>): Entity2D {
  return { id: "table-1", type: "table", coords: [0, 0], properties };
}

test("project parsing rejects over-budget table dimensions", () => {
  assert.throws(
    () =>
      parseProjectFileJson(
        projectWithTable({ rows: TABLE_LIMITS.maxRows + 1, cols: 1, cells: [] }),
      ),
    /rows must not exceed/,
  );
  assert.throws(
    () =>
      parseProjectFileJson(
        projectWithTable({
          rows: TABLE_LIMITS.maxRows,
          cols: TABLE_LIMITS.maxColumns,
          cells: [],
        }),
      ),
    /row-by-column cell count must not exceed/,
  );
});

test("SVG rendering rejects table work and output amplification", () => {
  assert.throws(
    () =>
      entitiesToSvg([
        tableEntity({ rows: TABLE_LIMITS.maxRows + 1, cols: 1, cells: [] }),
      ]),
    /rows must not exceed/,
  );

  const populatedCells = Array.from({ length: 100 }, () =>
    Array.from({ length: 49 }, () => "x"),
  );
  assert.throws(
    () => entitiesToSvg([tableEntity({ rows: 100, cols: 49, cells: populatedCells })]),
    /rendered primitive count must not exceed/,
  );

  const oversizedText = "x".repeat(Math.floor(TABLE_LIMITS.maxSvgBytes / 6) + 1);
  assert.throws(
    () =>
      entitiesToSvg([
        tableEntity({ rows: 1, cols: 1, cells: [[oversizedText]] }),
      ]),
    /estimated SVG output must not exceed/,
  );

  const compactTables = Array.from(
    { length: Math.floor(TABLE_RENDER_LIMITS.maxLogicalCells / TABLE_LIMITS.maxCells) + 1 },
    (_, index): Entity2D => ({
      id: `table-${index}`,
      type: "table",
      coords: [index, 0],
      properties: { rows: 100, cols: 50, cells: [] },
    }),
  );
  assert.throws(
    () => entitiesToSvg(compactTables),
    /logical cell count must not exceed/,
  );
});

test("SVG rendering preserves ordinary tables and inferred dimensions", () => {
  const svg = entitiesToSvg([
    tableEntity({ cells: [["Name", "Value"], ["A", 1]] }),
  ]);

  assert.match(svg, /class="cad-table"/);
  assert.match(svg, />Name<\/text>/);
  assert.match(svg, />Value<\/text>/);
  assert.match(svg, />A<\/text>/);
  assert.match(svg, />1<\/text>/);
});

test("set_entity_property rejects invalid table layouts and preserves preview/save", async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "cad-mcp-table-limits-")));
  const projectPath = path.join(dir, "project.cad.json");
  const previousWorkspace = process.env.CAD_MCP_WORKSPACE_ROOT;
  process.env.CAD_MCP_WORKSPACE_ROOT = dir;
  try {
    await withMcpClient(async (call) => {
      const created = await call("create_table", {
        rows: 1,
        cols: 1,
        position: { x: 0, y: 0 },
      });
      assert.equal(created.success, true);
      const tableId = created.entity_ids?.[0];
      assert.ok(tableId, "expected created table id");

      const badRows = await call("set_entity_property", {
        entity_id: tableId,
        property: "rows",
        value: 999999,
      });
      assert.equal(badRows.success, false);
      assert.match(badRows.error ?? "", /rows must not exceed/);

      const badCols = await call("set_entity_property", {
        entity_id: tableId,
        property: "cols",
        value: TABLE_LIMITS.maxColumns + 1,
      });
      assert.equal(badCols.success, false);
      assert.match(badCols.error ?? "", /columns must not exceed/);

      const badCellsType = await call("set_entity_property", {
        entity_id: tableId,
        property: "cells",
        value: "invalid-cells",
      });
      assert.equal(badCellsType.success, false);
      assert.match(badCellsType.error ?? "", /cells must be an array/);

      const badCellsEntry = await call("set_entity_property", {
        entity_id: tableId,
        property: "cells",
        value: [[{ unsupported: true }]],
      });
      assert.equal(badCellsEntry.success, false);
      assert.match(badCellsEntry.error ?? "", /cells must contain only/);

      const badPropsReplacement = await call("set_entity_property", {
        entity_id: tableId,
        property: "properties",
        value: { rows: 999999, cols: 1, cells: [] },
      });
      assert.equal(badPropsReplacement.success, false);
      assert.match(badPropsReplacement.error ?? "", /rows must not exceed/);

      const preview = await call("render_preview_svg", {});
      assert.equal(preview.success, true);

      const saved = await call("save_project", { path: projectPath });
      assert.equal(saved.success, true, saved.error);
    });
  } finally {
    if (previousWorkspace === undefined) delete process.env.CAD_MCP_WORKSPACE_ROOT;
    else process.env.CAD_MCP_WORKSPACE_ROOT = previousWorkspace;
    await rm(dir, { recursive: true, force: true });
  }
});

test("set_entity_property allows valid metadata updates and empty properties on table entities", async () => {
  await withMcpClient(async (call) => {
    const created = await call("create_table", {
      rows: 2,
      cols: 2,
      position: { x: 0, y: 0 },
    });
    assert.equal(created.success, true);
    const tableId = created.entity_ids?.[0];
    assert.ok(tableId, "expected created table id");

    const setColor = await call("set_entity_property", {
      entity_id: tableId,
      property: "color",
      value: "#1f6feb",
    });
    assert.equal(setColor.success, true);

    const setCustom = await call("set_entity_property", {
      entity_id: tableId,
      property: "note",
      value: "BOM table",
    });
    assert.equal(setCustom.success, true);

    const clearProps = await call("set_entity_property", {
      entity_id: tableId,
      property: "properties",
      value: {},
    });
    assert.equal(clearProps.success, true);

    const preview = await call("render_preview_svg", {});
    assert.equal(preview.success, true);
  });
});
