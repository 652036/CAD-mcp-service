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

test("assertPreviewSvgSize enforces MAX_PREVIEW_SVG_BYTES using UTF-8 byte length", () => {
  const prefix = '<svg xmlns="http://www.w3.org/2000/svg">';
  const suffix = "</svg>";
  const overhead = Buffer.byteLength(prefix + suffix, "utf8");

  const exactLimitSvg = prefix + "a".repeat(MAX_PREVIEW_SVG_BYTES - overhead) + suffix;
  assert.equal(Buffer.byteLength(exactLimitSvg, "utf8"), MAX_PREVIEW_SVG_BYTES);
  assert.doesNotThrow(() => assertPreviewSvgSize(exactLimitSvg));

  const overLimitAsciiSvg = prefix + "a".repeat(MAX_PREVIEW_SVG_BYTES - overhead + 1) + suffix;
  assert.equal(Buffer.byteLength(overLimitAsciiSvg, "utf8"), MAX_PREVIEW_SVG_BYTES + 1);
  assert.throws(
    () => assertPreviewSvgSize(overLimitAsciiSvg),
    /MAX_PREVIEW_SVG_BYTES|4 MiB/,
  );

  // Multibyte CJK characters (3 UTF-8 bytes each): .length is under 4 MiB, UTF-8 byte length exceeds 4 MiB
  const cjkCount = Math.floor((MAX_PREVIEW_SVG_BYTES - overhead) / 3) + 1;
  const multibyteSvg = prefix + "中".repeat(cjkCount) + suffix;
  assert.ok(multibyteSvg.length < MAX_PREVIEW_SVG_BYTES);
  assert.ok(Buffer.byteLength(multibyteSvg, "utf8") > MAX_PREVIEW_SVG_BYTES);
  assert.throws(
    () => assertPreviewSvgSize(multibyteSvg),
    /MAX_PREVIEW_SVG_BYTES|4 MiB/,
  );
});

test("Renderer.renderImagePreview rejects SVGs exceeding MAX_PREVIEW_SVG_BYTES without falling back to SVG", async (t) => {
  const renderer = new Renderer();
  const oversizedSvg = '<svg xmlns="http://www.w3.org/2000/svg">' + " ".repeat(MAX_PREVIEW_SVG_BYTES) + "</svg>";
  t.mock.method(renderer, "renderSvg", () => oversizedSvg);

  await assert.rejects(
    () => renderer.renderImagePreview(SAMPLE_ENTITIES, 256, 256, { includeSvg: false }),
    /MAX_PREVIEW_SVG_BYTES|4 MiB/,
  );
  await assert.rejects(
    () => renderer.renderImagePreview(SAMPLE_ENTITIES, 256, 256, { includeSvg: true }),
    /MAX_PREVIEW_SVG_BYTES|4 MiB/,
  );
});

test("render_preview tool and cad://preview/current reject SVGs exceeding MAX_PREVIEW_SVG_BYTES", async (t) => {
  const ctx = await createConnectedClient();
  try {
    await ctx.client.callTool({
      name: "draw_line",
      arguments: { start: { x: 0, y: 0 }, end: { x: 100, y: 50 } },
    });

    // Valid scene under 4 MiB succeeds for both render_preview and cad://preview/current
    const okPreview = await ctx.client.callTool({
      name: "render_preview",
      arguments: { width: 256, height: 256, include_svg: false },
    });
    assert.notEqual(okPreview.isError, true);
    const okPayload = JSON.parse(
      (okPreview.content as Array<{ type: string; text: string }>)[0].text,
    );
    assert.equal(okPayload.success, true);
    assert.equal(okPayload.data.mimeType, "image/png");

    const okResource = await ctx.client.readResource({ uri: "cad://preview/current" });
    const okResourceContent = okResource.contents[0] as { mimeType?: string; text: string };
    assert.equal(okResourceContent.mimeType, "image/svg+xml");
    assert.match(okResourceContent.text, /<svg\b/);

    // Oversized SVG (> 4 MiB) is rejected by both render_preview and cad://preview/current
    const oversizedSvg = '<svg xmlns="http://www.w3.org/2000/svg">' + " ".repeat(MAX_PREVIEW_SVG_BYTES) + "</svg>";
    t.mock.method(Renderer.prototype, "renderSvg", () => oversizedSvg);

    const previewRes = await ctx.client.callTool({
      name: "render_preview",
      arguments: { width: 256, height: 256, include_svg: false },
    });
    assert.equal(previewRes.isError, true);
    const previewErrPayload = JSON.parse(
      (previewRes.content as Array<{ type: string; text: string }>)[0].text,
    );
    assert.equal(previewErrPayload.success, false);
    assert.match(previewErrPayload.error, /MAX_PREVIEW_SVG_BYTES|4 MiB/);

    await assert.rejects(
      () => ctx.client.readResource({ uri: "cad://preview/current" }),
      /MAX_PREVIEW_SVG_BYTES|4 MiB/,
    );
  } finally {
    await ctx.close();
  }
});
