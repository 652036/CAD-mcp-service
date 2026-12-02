import assert from "node:assert/strict";
import test from "node:test";
import type { Entity2D } from "../src/core/types.js";
import { parseProjectFileJson } from "../src/project/codec.js";
import { entitiesToSvg } from "../src/tools/preview/svgPreview.js";
import { TABLE_LIMITS, TABLE_RENDER_LIMITS } from "../src/utils/tableLimits.js";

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
