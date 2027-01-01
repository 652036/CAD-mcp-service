import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { Entity, Entity3D, NewEntity3D } from "./types.js";
import type { OpenCascadeStatus } from "./OpenCascadeAdapter.js";
import { getCachedCompiledOcctWasmModule, setCachedCompiledOcctWasmModule } from "./OpenCascadeAdapter.js";
import type { SolidGeometryMetrics, SolidTopologyData } from "../utils/solidMetrics.js";
import type { Transform3D } from "./GeometryEngine.js";
import type { CadEntityLike } from "../parsers/StlParser.js";

export interface OcctEntitySnapshot {
  entity: Entity3D;
  profile?: Entity;
  fingerprint: string;
}

export interface OcctExportEntitySnapshot {
  entity: CadEntityLike;
  profile?: Entity;
  fingerprint?: string;
}

export interface OcctWorkerRequestMap {
  getStatus: {
    params: Record<string, never>;
    result: OpenCascadeStatus;
  };
  createSolid: {
    params: { snapshot: OcctEntitySnapshot; resultEntityId: string };
    result: { metrics?: SolidGeometryMetrics; cached: boolean; available: boolean };
  };
  createPrism: {
    params: { profile: Entity; heightMm: number; resultEntityId: string };
    result: { available: boolean; occtBrep?: string; metrics?: SolidGeometryMetrics };
  };
  createRevolution: {
    params: {
      profile: Entity;
      x1: number;
      y1: number;
      ux: number;
      uy: number;
      angle: number;
      resultEntityId: string;
    };
    result: { available: boolean; occtBrep?: string; metrics?: SolidGeometryMetrics };
  };
  booleanOp: {
    params: {
      operation: "union" | "subtract" | "intersect";
      entityA: OcctEntitySnapshot;
      entityB: OcctEntitySnapshot;
      perturbScale?: number;
      resultEntityId: string;
    };
    result: { available: boolean; occtBrep?: string; metrics?: SolidGeometryMetrics };
  };
  edgeModifier: {
    params: {
      kind: "fillet_3d" | "chamfer_3d";
      solid: OcctEntitySnapshot;
      size: number;
      edgeIds?: string[];
      resultEntityId: string;
    };
    result: { occtBrep?: string; metrics: SolidGeometryMetrics; edgeIds: string[] };
  };
  shell: {
    params: {
      solid: OcctEntitySnapshot;
      thickness: number;
      openFaces?: string[];
      resultEntityId: string;
    };
    result: { occtBrep?: string; metrics: SolidGeometryMetrics; openFaces: string[] };
  };
  draftAngle: {
    params: {
      solid: OcctEntitySnapshot;
      angleDegrees: number;
      faceIds?: string[];
      dirVec: [number, number, number];
      neutralPt: [number, number, number];
      resultEntityId: string;
    };
    result: { occtBrep?: string; metrics: SolidGeometryMetrics; faceIds: string[] };
  };
  loft: {
    params: {
      profiles: Entity[];
      resultEntityId: string;
    };
    result: { occtBrep?: string; metrics: SolidGeometryMetrics; autoZSpacing?: number };
  };
  sweep: {
    params: {
      profile: Entity;
      pathEntity: Entity;
      resultEntityId: string;
    };
    result: { occtBrep?: string; metrics: SolidGeometryMetrics };
  };
  getTopology: {
    params: { solid: OcctEntitySnapshot };
    result: SolidTopologyData | null;
  };
  measureMinimumDistance: {
    params: {
      entityA: OcctEntitySnapshot;
      entityB: OcctEntitySnapshot;
      transformA?: Transform3D;
      transformB?: Transform3D;
    };
    result: { available: boolean; distance: number | null; cachedA: boolean; cachedB: boolean };
  };
  exportExchange: {
    params: { format: "step" | "iges"; solids: OcctExportEntitySnapshot[] };
    result: { available: boolean; content: string | null };
  };
  importExchange: {
    params: { format: "step" | "iges"; content: string };
    result: { available: boolean; solids: NewEntity3D[] | null };
  };
  invalidateShape: {
    params: { entityId: string };
    result: boolean;
  };
  clearShapeCache: {
    params: Record<string, never>;
    result: boolean;
  };
  simulateFault: {
    params: { kind: "fatal" | "hang"; message?: string; delayMs?: number };
    result: boolean;
  };
}

export type OcctWorkerMethod = keyof OcctWorkerRequestMap;

export type OcctWorkerRequestMessage<M extends OcctWorkerMethod = OcctWorkerMethod> = {
  id: number;
  method: M;
  params: OcctWorkerRequestMap[M]["params"];
};

export type OcctWorkerResponseMessage =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { message: string; name?: string; fatal?: boolean } }
  | { type: "wasmModule"; module: WebAssembly.Module };

export interface OcctWorkerHostOptions {
  timeoutMs?: number;
  workerUrl?: URL;
  disableWorker?: boolean;
}

interface PendingRequest {
  method: OcctWorkerMethod;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_OCCT_TIMEOUT_MS = 60_000;

export function isOcctWorkerDisabled(): boolean {
  const raw = process.env.CAD_MCP_OCCT_WORKER?.trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "disabled";
}

function resolveDefaultTimeoutMs(): number {
  const raw = Number(process.env.CAD_MCP_OCCT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_OCCT_TIMEOUT_MS;
}

function resolveWorkerScriptUrl(): URL {
  const isTsSource = import.meta.url.endsWith(".ts") || import.meta.url.endsWith(".mts");
  return new URL(isTsSource ? "./occtWorker.ts" : "./occtWorker.js", import.meta.url);
}

function createWorkerInstance(workerUrl: URL): Worker {
  const cachedModule = getCachedCompiledOcctWasmModule();
  const workerData = cachedModule ? { wasmModule: cachedModule } : undefined;
  const isTsWorker = workerUrl.pathname.endsWith(".ts") || workerUrl.pathname.endsWith(".mts");
  if (isTsWorker) {
    const req = createRequire(import.meta.url);
    const tsxApiUrl = pathToFileURL(req.resolve("tsx/esm/api")).href;
    const bootstrap = `import(${JSON.stringify(tsxApiUrl)}).then(({ register }) => { register(); return import(${JSON.stringify(workerUrl.href)}); });`;
    return new Worker(bootstrap, { eval: true, execArgv: [], workerData });
  }
  return new Worker(workerUrl, { execArgv: [], workerData });
}

export class OcctWorkerHost {
  private worker: Worker | null = null;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private cachedStatus: OpenCascadeStatus | null = null;
  private restartCount = 0;
  private readonly timeoutMs: number;
  private readonly workerUrl: URL;
  private readonly disableWorkerOverride?: boolean;

  constructor(options: OcctWorkerHostOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? resolveDefaultTimeoutMs();
    this.workerUrl = options.workerUrl ?? resolveWorkerScriptUrl();
    this.disableWorkerOverride = options.disableWorker;
  }

  isEnabled(): boolean {
    if (this.disableWorkerOverride !== undefined) return !this.disableWorkerOverride;
    return !isOcctWorkerDisabled();
  }

  getRestartCount(): number {
    return this.restartCount;
  }

  isRunning(): boolean {
    return this.worker !== null;
  }

  getCachedStatus(): OpenCascadeStatus {
    if (this.cachedStatus) return this.cachedStatus;
    return {
      backend: "mock",
      available: false,
      reason: "OpenCascade WASM backend not initialized yet (lazy-loaded in worker on first 3D OCCT operation or geometry_backend_status call).",
    };
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;

    // Capture stdout/stderr inside the worker so no extraneous output can ever
    // corrupt the parent process's stdio JSON-RPC 2.0 stream.
    const worker = createWorkerInstance(this.workerUrl);
    worker.stdout?.resume();
    worker.stderr?.resume();

    worker.on("message", (msg: OcctWorkerResponseMessage) => {
      if (!msg || typeof msg !== "object") return;
      if ("type" in msg) {
        if (msg.type === "wasmModule" && msg.module instanceof WebAssembly.Module) {
          setCachedCompiledOcctWasmModule(msg.module);
        }
        return;
      }
      if (typeof msg.id !== "number") return;
      const req = this.pending.get(msg.id);
      if (!req) return;
      clearTimeout(req.timer);
      this.pending.delete(msg.id);
      this.syncWorkerRef();

      if (msg.ok) {
        if (req.method === "getStatus" && msg.result && typeof msg.result === "object") {
          this.cachedStatus = msg.result as OpenCascadeStatus;
        }
        req.resolve(msg.result);
        return;
      }

      const err = new Error(msg.error?.message || `OCCT worker operation "${req.method}" failed`);
      if (msg.error?.name) err.name = msg.error.name;
      if (msg.error?.fatal) {
        this.terminateWorker(worker, "Fatal OCCT WASM error in worker; restarting worker cleanly");
      }
      req.reject(err);
    });

    worker.on("error", (err: Error) => {
      if (this.worker !== worker) return;
      this.terminateWorker(worker, `OCCT worker error: ${err.message}`);
    });

    worker.on("exit", (code: number) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.rejectAllPending(new Error(`OCCT worker exited unexpectedly with code ${code}`));
    });

    worker.unref();
    this.worker = worker;
    return worker;
  }

  private syncWorkerRef(): void {
    if (!this.worker) return;
    if (this.pending.size > 0) this.worker.ref();
    else this.worker.unref();
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      this.pending.delete(id);
      req.reject(err);
    }
  }

  private terminateWorker(target: Worker | null, reason: string): void {
    if (!target) return;
    if (this.worker === target) {
      this.worker = null;
      this.restartCount += 1;
    }
    this.rejectAllPending(new Error(reason));
    target.removeAllListeners();
    void target.terminate().catch(() => undefined);
  }

  call<M extends OcctWorkerMethod>(
    method: M,
    params: OcctWorkerRequestMap[M]["params"],
    options?: { timeoutMs?: number },
  ): Promise<OcctWorkerRequestMap[M]["result"]> {
    const worker = this.ensureWorker();
    const id = this.nextRequestId++;
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;

    return new Promise<OcctWorkerRequestMap[M]["result"]>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        const timeoutErr = new Error(`OCCT worker operation "${method}" timed out after ${timeoutMs}ms`);
        this.terminateWorker(worker, `OCCT worker restarted after timeout on "${method}"`);
        reject(timeoutErr);
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.syncWorkerRef();

      const request: OcctWorkerRequestMessage<M> = { id, method, params };
      try {
        worker.postMessage(request);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.syncWorkerRef();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notifyCacheInvalidation(entityId: string): void {
    if (!this.worker) return;
    void this.call("invalidateShape", { entityId }).catch(() => undefined);
  }

  notifyClearCache(): void {
    if (!this.worker) return;
    void this.call("clearShapeCache", {}).catch(() => undefined);
  }

  reset(): void {
    const current = this.worker;
    this.cachedStatus = null;
    if (current) {
      this.terminateWorker(current, "OCCT worker runtime reset");
    }
  }

  async shutdown(): Promise<void> {
    const current = this.worker;
    this.worker = null;
    this.cachedStatus = null;
    this.rejectAllPending(new Error("OCCT worker host shut down"));
    if (current) {
      current.removeAllListeners();
      await current.terminate();
    }
  }
}

let sharedWorkerHost: OcctWorkerHost | null = null;

export function getSharedOcctWorkerHost(): OcctWorkerHost {
  return (sharedWorkerHost ??= new OcctWorkerHost());
}

export async function shutdownSharedOcctWorkerHost(): Promise<void> {
  if (!sharedWorkerHost) return;
  const host = sharedWorkerHost;
  sharedWorkerHost = null;
  await host.shutdown();
}
