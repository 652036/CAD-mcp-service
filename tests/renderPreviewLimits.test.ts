import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import sharp from "sharp";
import {
  assertPreviewSvgSize,
  MAX_PREVIEW_DIMENSION,
  MAX_PREVIEW_PIXELS,
  MAX_PREVIEW_SVG_BYTES,
  PREVIEW_LIMITS,
  Renderer,
} from "../src/core/Renderer.js";
import type { Entity2D } from "../src/core/types.js";
import { createCadMcpServer } from "../src/server/CadMcpServer.js";

const SAMPLE_ENTITIES: readonly Entity2D[] = [
  { id: "line-1", type: "line", coords: [0, 0, 100, 50], layer: "0" },
];

async function createConnectedClient() {
  const server = await createCadMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "render-preview-limits-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    async close() {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

test("PREVIEW_LIMITS exports frozen dimension and pixel bounds", () => {
  assert.equal(Object.isFrozen(PREVIEW_LIMITS), true);
  assert.equal(MAX_PREVIEW_DIMENSION, 4096);
  assert.equal(MAX_PREVIEW_PIXELS, 16_777_216);
  assert.equal(PREVIEW_LIMITS.maxDimension, MAX_PREVIEW_DIMENSION);
  assert.equal(PREVIEW_LIMITS.maxPixels, MAX_PREVIEW_PIXELS);
});

test("Renderer.renderImagePreview accepts valid 512x512 and boundary 4096x4096 dimensions", async () => {
  const renderer = new Renderer();

  const defaultPreview = await renderer.renderImagePreview(SAMPLE_ENTITIES);
  assert.equal(defaultPreview.mimeType, "image/png");
  const defaultMeta = await sharp(Buffer.from(defaultPreview.imageBase64, "base64")).metadata();
  assert.equal(defaultMeta.width, 512);
  assert.equal(defaultMeta.height, 512);

  const boundaryPreview = await renderer.renderImagePreview(
    SAMPLE_ENTITIES,
    MAX_PREVIEW_DIMENSION,
    MAX_PREVIEW_DIMENSION,
  );
  assert.equal(boundaryPreview.mimeType, "image/png");
  const boundaryMeta = await sharp(Buffer.from(boundaryPreview.imageBase64, "base64")).metadata();
  assert.equal(boundaryMeta.width, MAX_PREVIEW_DIMENSION);
  assert.equal(boundaryMeta.height, MAX_PREVIEW_DIMENSION);
});

test("Renderer.renderImagePreview rejects oversized and invalid dimensions without falling back to SVG", async () => {
  const renderer = new Renderer();

  const invalidCases: Array<[number, number, RegExp]> = [
    [10_000, 10_000, /exceeds maximum dimension/],
    [MAX_PREVIEW_DIMENSION + 1, 512, /exceeds maximum dimension/],
    [512, MAX_PREVIEW_DIMENSION + 1, /exceeds maximum dimension/],
    [0, 512, /positive safe integer/],
    [512, 0, /positive safe integer/],
    [-10, 512, /positive safe integer/],
    [512, -10, /positive safe integer/],
    [128.5, 512, /positive safe integer/],
    [Number.NaN, 512, /positive safe integer/],
    [Number.POSITIVE_INFINITY, 512, /positive safe integer/],
    [Number.MAX_SAFE_INTEGER + 1, 512, /positive safe integer/],
    [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, /exceeds maximum dimension/],
  ];

  for (const [width, height, pattern] of invalidCases) {
    await assert.rejects(
      () => renderer.renderImagePreview(SAMPLE_ENTITIES, width, height),
      pattern,
      `Expected ${width}x${height} to reject`,
    );
  }
});

test("render_preview MCP tool accepts valid dimensions and rejects oversized dimensions", async () => {
  const ctx = await createConnectedClient();
  try {
    await ctx.client.callTool({
      name: "draw_line",
      arguments: { start: { x: 0, y: 0 }, end: { x: 50, y: 50 } },
    });

    // Default 512x512 response structure remains intact
    const defaultRes = await ctx.client.callTool({
      name: "render_preview",
      arguments: {},
    });
    assert.notEqual(defaultRes.isError, true);
    const defaultPayload = JSON.parse(
      (defaultRes.content as Array<{ type: string; text: string }>)[0].text,
    );
    assert.equal(defaultPayload.success, true);
    assert.equal(defaultPayload.data.width, 512);
    assert.equal(defaultPayload.data.height, 512);
    assert.equal(defaultPayload.data.mimeType, "image/png");
    assert.equal(typeof defaultPayload.data.imageBase64, "string");
    assert.equal(defaultPayload.data.svg, undefined, "default PNG render_preview should omit raw svg");

    const withSvgRes = await ctx.client.callTool({
      name: "render_preview",
      arguments: { include_svg: true },
    });
    assert.notEqual(withSvgRes.isError, true);
    const withSvgPayload = JSON.parse(
      (withSvgRes.content as Array<{ type: string; text: string }>)[0].text,
    );
    assert.equal(withSvgPayload.success, true);
    assert.equal(typeof withSvgPayload.data.svg, "string");

    // Boundary 4096x4096 succeeds
    const maxRes = await ctx.client.callTool({
      name: "render_preview",
      arguments: { width: MAX_PREVIEW_DIMENSION, height: MAX_PREVIEW_DIMENSION },
    });
    assert.notEqual(maxRes.isError, true);
    const maxPayload = JSON.parse(
      (maxRes.content as Array<{ type: string; text: string }>)[0].text,
    );
    assert.equal(maxPayload.success, true);
    assert.equal(maxPayload.data.width, MAX_PREVIEW_DIMENSION);
    assert.equal(maxPayload.data.height, MAX_PREVIEW_DIMENSION);
    assert.equal(maxPayload.data.mimeType, "image/png");

    // Oversized and invalid dimensions fail at the MCP boundary
    const rejectedInputs = [
      { width: 10_000, height: 10_000 },
      { width: MAX_PREVIEW_DIMENSION + 1, height: 512 },
      { width: 512, height: MAX_PREVIEW_DIMENSION + 1 },
      { width: 0, height: 512 },
      { width: -100, height: 512 },
      { width: 512.5, height: 512 },
    ];

    for (const args of rejectedInputs) {
      let rejected = false;
      try {
        const res = await ctx.client.callTool({
          name: "render_preview",
          arguments: args,
        });
        if (res.isError === true) {
          rejected = true;
        }
      } catch {
        rejected = true;
      }
      assert.equal(
        rejected,
        true,
        `Expected render_preview with ${JSON.stringify(args)} to fail with an error`,
      );
    }
  } finally {
    await ctx.close();
  }
});

test("Renderer.renderImagePreview enforces MAX_PREVIEW_SVG_BYTES including multibyte UTF-8 without falling back to SVG", async (t) => {
  const renderer = new Renderer();

  // Exact boundary passes assertPreviewSvgSize
  const atLimit = "a".repeat(MAX_PREVIEW_SVG_BYTES);
  assert.equal(assertPreviewSvgSize(atLimit), MAX_PREVIEW_SVG_BYTES);

  // Multibyte UTF-8: each CJK char is 3 UTF-8 bytes, so length < 4 MiB while byteLength > 4 MiB
  const multibyteSvg = `<svg xmlns="http://www.w3.org/2000/svg">${"图".repeat(Math.floor(MAX_PREVIEW_SVG_BYTES / 3) + 10)}</svg>`;
  assert.ok(multibyteSvg.length < MAX_PREVIEW_SVG_BYTES, "UTF-16 length should be under 4 MiB");
  assert.ok(Buffer.byteLength(multibyteSvg, "utf8") > MAX_PREVIEW_SVG_BYTES, "UTF-8 byteLength should exceed 4 MiB");

  t.mock.method(renderer, "renderSvg", () => multibyteSvg);
  await assert.rejects(
    () => renderer.renderImagePreview(SAMPLE_ENTITIES, 256, 256),
    /MAX_PREVIEW_SVG_BYTES|exceeds/i,
  );
});

test("render_preview tool and cad://preview/current reject scenes exceeding MAX_PREVIEW_SVG_BYTES while accepting valid scenes", async (t) => {
  const ctx = await createConnectedClient();
  try {
    await ctx.client.callTool({
      name: "draw_line",
      arguments: { start: { x: 0, y: 0 }, end: { x: 50, y: 50 } },
    });

    // Valid scene under 4 MiB succeeds for cad://preview/current
    const okRes = await ctx.client.readResource({ uri: "cad://preview/current" });
    assert.equal(okRes.contents.length, 1);
    assert.equal(okRes.contents[0].mimeType, "image/svg+xml");

    // Mock oversized SVG (> 4 MiB)
    const oversizedSvg = `<svg xmlns="http://www.w3.org/2000/svg">${" ".repeat(MAX_PREVIEW_SVG_BYTES + 16)}</svg>`;
    t.mock.method(Renderer.prototype, "renderSvg", () => oversizedSvg);

    const previewRes = await ctx.client.callTool({
      name: "render_preview",
      arguments: { width: 256, height: 256, include_svg: false },
    });
    assert.equal(previewRes.isError, true);
    const previewPayload = JSON.parse(
      (previewRes.content as Array<{ type: string; text: string }>)[0].text,
    );
    assert.equal(previewPayload.success, false);
    assert.match(previewPayload.error, /MAX_PREVIEW_SVG_BYTES|exceeds/i);

    await assert.rejects(
      () => ctx.client.readResource({ uri: "cad://preview/current" }),
      /MAX_PREVIEW_SVG_BYTES|exceeds/i,
    );
  } finally {
    await ctx.close();
  }
});
