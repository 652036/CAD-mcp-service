import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SceneGraph } from "../src/core/SceneGraph.js";
import { GeometryEngine } from "../src/core/GeometryEngine.js";
import { OcctWorkerHost } from "../src/core/OcctWorkerHost.js";
import { exportStepContentAsync, parseStepContentAsync } from "../src/parsers/StepParser.js";
import { getVolume } from "../src/utils/solidMetrics.js";
import type { Entity3D } from "../src/core/types.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("OCCT worker keeps main-thread event-loop delay under 50ms during cold init, booleans, and STEP exchange", async () => {
  const host = new OcctWorkerHost();
  const sg = new SceneGraph();
  const ge = new GeometryEngine(sg, { workerHost: host });

  const expectedIntervalMs = 10;
  let lastTick = performance.now();
  let maxDelayMs = 0;
  let tickCount = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    const delay = Math.max(0, now - lastTick - expectedIntervalMs);
    if (delay > maxDelayMs) maxDelayMs = delay;
    lastTick = now;
    tickCount += 1;
  }, expectedIntervalMs);

  try {
    const status = await ge.getBackendStatus();
    assert.equal(status.backend, "occt");
    assert.equal(status.available, true);
    assert.equal(ge.getLoadedOcctModule(), null, "OCCT WASM must remain off the main thread");

    const boxId = await ge.createSolidAsync({
      type: "box",
      coords: [0, 0, 0, 40, 40, 20],
      layer: "0",
    });
    const cylId = await ge.createSolidAsync({
      type: "cylinder",
      coords: [20, 20, 0, 8, 20],
      layer: "0",
    });
    const cutId = await ge.createBooleanResultAsync("subtract", boxId, cylId);
    const cutSolid = ge.getSolid(cutId)!;
    const expectedVol = 40 * 40 * 20 - Math.PI * 8 * 8 * 20;
    assert.ok(Math.abs(getVolume(cutSolid) - expectedVol) < 2.0);

    const stepText = await exportStepContentAsync([cutSolid], ge);
    assert.ok(stepText.includes("ISO-10303-21;"));
    const reimported = await parseStepContentAsync(stepText, ge);
    assert.equal(reimported.length, 1);
    assert.ok(
      Math.abs(getVolume({ ...reimported[0], id: "reimported" } as Entity3D) - expectedVol) < 2.0,
    );
  } finally {
    clearInterval(timer);
    await host.shutdown();
  }

  assert.ok(tickCount >= 5, `Expected event-loop timer to tick during worker ops, got ${tickCount}`);
  assert.ok(
    maxDelayMs < 50,
    `Main-thread event-loop delay exceeded 50ms threshold: maxDelayMs=${maxDelayMs.toFixed(1)}ms`,
  );
});

test("OCCT worker recovers cleanly from fatal WASM errors by restarting the worker", async () => {
  const host = new OcctWorkerHost();
  const sg = new SceneGraph();
  const ge = new GeometryEngine(sg, { workerHost: host });

  try {
    const initialStatus = await ge.getBackendStatus();
    assert.equal(initialStatus.available, true);
    const restartsBefore = host.getRestartCount();

    await assert.rejects(
      () => host.call("simulateFault", { kind: "fatal", message: "memory access out of bounds" }),
      /memory access out of bounds/i,
    );
    assert.equal(host.getRestartCount(), restartsBefore + 1, "Fatal WASM error must terminate and count a restart");
    assert.equal(host.isRunning(), false, "Terminated worker should be cleared until next request");

    // Subsequent real OCCT operation must automatically spawn a fresh worker and succeed
    const boxId = await ge.createSolidAsync({
      type: "box",
      coords: [0, 0, 0, 10, 20, 30],
      layer: "0",
    });
    const box = ge.getSolid(boxId)!;
    assert.ok(Math.abs(getVolume(box) - 6000) < 1e-2);
    assert.equal(host.isRunning(), true);
  } finally {
    await host.shutdown();
  }
});

test("OCCT worker recovers cleanly from operation timeouts by terminating and restarting the worker", async () => {
  const host = new OcctWorkerHost({ timeoutMs: 20_000 });
  const sg = new SceneGraph();
  const ge = new GeometryEngine(sg, { workerHost: host });

  try {
    const statusBefore = await ge.getBackendStatus();
    assert.equal(statusBefore.available, true);
    const restartsBefore = host.getRestartCount();

    await assert.rejects(
      () => host.call("simulateFault", { kind: "hang", delayMs: 10_000 }, { timeoutMs: 150 }),
      /timed out after 150ms/i,
    );
    assert.equal(host.getRestartCount(), restartsBefore + 1, "Timeout must terminate worker and increment restartCount");

    // Next OCCT operation must succeed on a freshly spawned worker
    const sphereId = await ge.createSolidAsync({
      type: "sphere",
      coords: [0, 0, 0, 5],
      layer: "0",
    });
    const sphere = ge.getSolid(sphereId)!;
    assert.ok(Math.abs(getVolume(sphere) - (4 / 3) * Math.PI * 125) < 1.0);
  } finally {
    await host.shutdown();
  }
});

test("OCCT worker supports explicit in-process fallback when disabled", () => {
  const disabledHost = new OcctWorkerHost({ disableWorker: true });
  assert.equal(disabledHost.isEnabled(), false);
  const ge = new GeometryEngine(new SceneGraph(), { workerHost: disabledHost });
  assert.equal(ge.isWorkerEnabled(), false);
  const geExplicit = new GeometryEngine(new SceneGraph(), { disableWorker: true });
  assert.equal(geExplicit.isWorkerEnabled(), false);
});

test("Compiled ESM OCCT worker runs cleanly with zero extraneous stdout/stderr", async (t) => {
  const distCoreIndex = path.join(REPO_ROOT, "dist", "core", "index.js");
  if (!existsSync(distCoreIndex)) {
    t.skip("dist/ not built yet");
    return;
  }

  const script = `
    import { GeometryEngine, SceneGraph, shutdownSharedOcctWorkerHost } from "./dist/core/index.js";
    const ge = new GeometryEngine(new SceneGraph());
    const status = await ge.getBackendStatus();
    const boxId = await ge.createSolidAsync({ type: "box", coords: [0, 0, 0, 10, 10, 10], layer: "0" });
    const box = ge.getSolid(boxId);
    await shutdownSharedOcctWorkerHost();
    process.stdout.write(JSON.stringify({ ok: status.available && ge.getLoadedOcctModule() === null, vol: box?.properties?.occtMetrics?.volume ?? null }));
  `;

  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { cwd: REPO_ROOT, timeout: 30_000 },
  );
  assert.equal(stderr.trim(), "", `Expected zero stderr from compiled ESM worker run, got: ${stderr}`);
  const parsed = JSON.parse(stdout) as { ok: boolean; vol: number };
  assert.equal(parsed.ok, true);
  assert.ok(Math.abs(parsed.vol - 1000) < 1e-2);
});
