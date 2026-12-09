import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildAutoCadScript, buildAutoCadWorkerScript } from "./autoCadScript.js";

const DEFAULT_CALL_TIMEOUT_MS = 45_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_LINE_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const DISPOSE_GRACE_MS = 2_000;
const BRIDGE_TIMEOUT_ERROR = "BRIDGE_TIMEOUT: AutoCAD did not respond within 45 seconds. A submitted command may still be running; inspect its result before retrying.";
const WINDOWS_REQUIRED_ERROR = "WINDOWS_REQUIRED: AutoCAD COM requires Windows.";

export type AutoCadStatus = {
  connected: boolean; visible: boolean; caption?: string; version?: string; windowHandle: string; processId: number;
  processStartTime: string; documentWindowHandle?: string | null; documentCount: number; hasDocument: boolean;
  documentName: string; documentPath: string; activeDocumentName: string; activeLayer: string;
  layerCount: number; modelSpaceCount: number; isQuiescent: boolean; commandActive: number | null; bound: boolean;
};
export type AutoCadTarget = Pick<AutoCadStatus, "windowHandle" | "processId" | "processStartTime" | "documentWindowHandle" | "documentName" | "documentPath">;
export type AutoCadAttachOptions = { windowHandle?: string; document?: string; activate?: boolean };
export type AutoCadCommandOptions = { waitForIdle?: boolean; timeoutMs?: number; document?: string; allowUnbound?: boolean; cancelActive?: boolean; cancel_active?: boolean };
export type AutoCadLayerInfo = { name: string; frozen: boolean; on: boolean; locked: boolean; color: number | null };
export type AutoCadEntityInfo = { handle: string; objectName: string; layer: string };
export type AutoCadListEntitiesFilter = { limit?: number; layer?: string; objectName?: string };
export type AutoCadDocumentInfo = { windowHandle: string; processId: number; name: string; path: string; active: boolean; readOnly: boolean; saved: boolean };
export type AutoCadDocuments = { applications: Array<{ windowHandle: string; processId: number; caption: string; version: string }>; documents: AutoCadDocumentInfo[] };
export type AutoCadCommandResult = { command: string; documentName: string; documentPath: string; state: "submitted" | "idle_observed" | "timeout"; commandActive: number | null; isQuiescent: boolean | null };
export type PowerShellRunner = (script: string) => Promise<string>;
export type AutoCadWorkerOptions = {
  timeoutMs?: number;
  idleTimeoutMs?: number;
  scriptBuilder?: () => string;
  spawnProcess?: (scriptFile: string) => ChildProcess;
  platform?: NodeJS.Platform;
};

export function decodeProcessOutput(raw: Buffer | Uint8Array | string | undefined): string {
  if (!raw) return "";
  if (typeof raw === "string") return raw;
  if (raw.byteLength === 0) return "";
  for (const enc of ["utf-8", "gb18030", "windows-1252"]) { try { return new TextDecoder(enc, { fatal: true }).decode(raw); } catch { /* fallback */ } }
  return new TextDecoder("utf-8", { fatal: false }).decode(raw);
}

function defaultSpawnWorker(scriptFile: string): ChildProcess {
  return spawn(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", scriptFile],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
  );
}

type PendingCall = {
  resolve: (line: string) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

export class PersistentPowerShellWorker {
  private readonly timeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly scriptBuilder: () => string;
  private readonly spawnProcess: (scriptFile: string) => ChildProcess;
  private readonly platform: NodeJS.Platform;

  private child: ChildProcess | null = null;
  private tempDir: string | null = null;
  private stdoutBuf: Buffer = Buffer.alloc(0);
  private stderrChunks: Buffer[] = [];
  private stderrBytes = 0;
  private pending: PendingCall | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private exitHook: (() => void) | null = null;
  private readonly pendingCleanups = new Set<Promise<void>>();

  constructor(options: AutoCadWorkerOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.scriptBuilder = options.scriptBuilder ?? buildAutoCadWorkerScript;
    this.spawnProcess = options.spawnProcess ?? defaultSpawnWorker;
    this.platform = options.platform ?? process.platform;
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0 || !this.child) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.pending && this.child) {
        void this.stopWorker(false);
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private unregisterExitHook(): void {
    if (this.exitHook) {
      process.removeListener("exit", this.exitHook);
      this.exitHook = null;
    }
  }

  private registerExitHook(): void {
    if (this.exitHook) return;
    this.exitHook = () => {
      const child = this.child;
      const dir = this.tempDir;
      this.child = null;
      this.tempDir = null;
      if (child && child.exitCode === null) {
        try { child.kill(); } catch { /* ignore */ }
      }
      if (dir) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    };
    process.once("exit", this.exitHook);
  }

  private scheduleDirCleanup(dir: string | null): Promise<void> {
    if (!dir) return Promise.resolve();
    const p = rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      .catch(() => undefined)
      .finally(() => { this.pendingCleanups.delete(p); });
    this.pendingCleanups.add(p);
    return p;
  }

  private formatStderr(fallback: string): string {
    const errText = decodeProcessOutput(this.stderrChunks.length ? Buffer.concat(this.stderrChunks) : undefined).trim();
    return errText || fallback;
  }

  private async ensureWorker(): Promise<ChildProcess> {
    if (
      this.child &&
      this.child.exitCode === null &&
      !this.child.killed &&
      this.child.stdin &&
      !this.child.stdin.destroyed &&
      this.child.stdout &&
      !this.child.stdout.destroyed
    ) {
      return this.child;
    }

    const dir = await mkdtemp(path.join(tmpdir(), "cad-mcp-worker-"));
    const scriptFile = path.join(dir, "worker.ps1");
    let child: ChildProcess;
    try {
      await writeFile(scriptFile, "\uFEFF" + this.scriptBuilder(), "utf8");
      child = this.spawnProcess(scriptFile);
      if (!child.stdin || !child.stdout) {
        try { child.kill(); } catch { /* ignore */ }
        throw new Error("Worker process was spawned without piped stdin/stdout.");
      }
    } catch (error) {
      await this.scheduleDirCleanup(dir);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`POWERSHELL_FAILED: ${message}`);
    }

    this.child = child;
    this.tempDir = dir;
    this.stdoutBuf = Buffer.alloc(0);
    this.stderrChunks = [];
    this.stderrBytes = 0;
    this.registerExitHook();

    child.stdout.on("data", (chunk: Buffer | string) => {
      this.onStdout(child, typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (child !== this.child) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      this.stderrChunks.push(buf);
      this.stderrBytes += buf.byteLength;
      while (this.stderrBytes > MAX_STDERR_BYTES && this.stderrChunks.length > 1) {
        const removed = this.stderrChunks.shift()!;
        this.stderrBytes -= removed.byteLength;
      }
    });
    child.stdin.on("error", (err: Error) => {
      this.onWorkerFailure(child, err.message);
    });
    child.on("error", (err: Error) => {
      this.onWorkerFailure(child, err.message);
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      this.onWorkerClose(child, code, signal);
    });

    return child;
  }

  private onStdout(child: ChildProcess, chunk: Buffer): void {
    if (child !== this.child) return;
    this.stdoutBuf = this.stdoutBuf.byteLength === 0 ? chunk : Buffer.concat([this.stdoutBuf, chunk]);

    let nlIdx: number;
    while ((nlIdx = this.stdoutBuf.indexOf(0x0a)) !== -1) {
      const end = nlIdx > 0 && this.stdoutBuf[nlIdx - 1] === 0x0d ? nlIdx - 1 : nlIdx;
      const lineBuf = this.stdoutBuf.subarray(0, end);
      this.stdoutBuf = this.stdoutBuf.subarray(nlIdx + 1);
      const line = decodeProcessOutput(lineBuf);

      if (this.pending) {
        const active = this.pending;
        this.pending = null;
        clearTimeout(active.timer);
        this.stderrChunks = [];
        this.stderrBytes = 0;
        this.armIdleTimer();
        active.resolve(line);
      }
    }

    if (this.stdoutBuf.byteLength > MAX_LINE_BUFFER_BYTES) {
      this.onWorkerFailure(child, "Worker stdout exceeded maximum line buffer size.");
    }
  }

  private detachCurrentWorker(): { child: ChildProcess | null; dir: string | null } {
    const child = this.child;
    const dir = this.tempDir;
    this.child = null;
    this.tempDir = null;
    this.stdoutBuf = Buffer.alloc(0);
    this.clearIdleTimer();
    this.unregisterExitHook();
    return { child, dir };
  }

  private terminateDetached(child: ChildProcess | null, dir: string | null, graceful: boolean): Promise<void> {
    if (!child) return this.scheduleDirCleanup(dir);
    return new Promise<void>((resolve) => {
      let settled = false;
      let killTimer: NodeJS.Timeout | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (killTimer) clearTimeout(killTimer);
        void this.scheduleDirCleanup(dir).finally(resolve);
      };

      if (child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }

      child.once("close", finish);
      child.once("error", finish);

      if (graceful) {
        try { child.stdin?.end(); } catch { /* ignore */ }
        killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try { child.kill(); } catch { /* ignore */ }
          }
          const forceFinish = setTimeout(finish, 1_000);
          forceFinish.unref();
        }, DISPOSE_GRACE_MS);
        killTimer.unref();
      } else {
        try { child.kill(); } catch { /* ignore */ }
        killTimer = setTimeout(finish, 1_000);
        killTimer.unref();
      }
    });
  }

  private onWorkerFailure(child: ChildProcess, fallbackMessage: string): void {
    if (child !== this.child) return;
    const detail = this.formatStderr(fallbackMessage);
    const { dir } = this.detachCurrentWorker();
    const active = this.pending;
    this.pending = null;
    if (active) {
      clearTimeout(active.timer);
      active.reject(new Error(`POWERSHELL_FAILED: ${detail}`));
    }
    const p = this.terminateDetached(child, dir, false).finally(() => { this.pendingCleanups.delete(p); });
    this.pendingCleanups.add(p);
  }

  private onWorkerClose(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (child !== this.child) return;
    const detail = this.formatStderr(`Worker process exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"}).`);
    const { dir } = this.detachCurrentWorker();
    const active = this.pending;
    this.pending = null;
    if (active) {
      clearTimeout(active.timer);
      active.reject(new Error(`POWERSHELL_FAILED: ${detail}`));
    }
    void this.scheduleDirCleanup(dir);
  }

  private async stopWorker(rejectPending: boolean): Promise<void> {
    const { child, dir } = this.detachCurrentWorker();
    if (rejectPending && this.pending) {
      const active = this.pending;
      this.pending = null;
      clearTimeout(active.timer);
      active.reject(new Error("POWERSHELL_FAILED: AutoCAD worker was disposed."));
    }
    await this.terminateDetached(child, dir, true);
  }

  async send(request: object): Promise<string> {
    if (this.platform !== "win32") throw new Error(WINDOWS_REQUIRED_ERROR);
    this.clearIdleTimer();
    const child = await this.ensureWorker();
    const payload = Buffer.from(JSON.stringify(request), "utf8").toString("base64") + "\n";

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.timer !== timer) return;
        this.pending = null;
        const { child: stuckChild, dir } = this.detachCurrentWorker();
        const cleanup = this.terminateDetached(stuckChild ?? child, dir, false)
          .finally(() => { this.pendingCleanups.delete(cleanup); });
        this.pendingCleanups.add(cleanup);
        reject(new Error(BRIDGE_TIMEOUT_ERROR));
      }, this.timeoutMs);

      this.pending = { resolve, reject, timer };
      try {
        child.stdin!.write(payload, "utf8", (err) => {
          if (err) this.onWorkerFailure(child, err.message);
        });
      } catch (err) {
        this.onWorkerFailure(child, err instanceof Error ? err.message : String(err));
      }
    });
  }

  async dispose(): Promise<void> {
    await this.stopWorker(true);
    if (this.pendingCleanups.size > 0) {
      await Promise.allSettled([...this.pendingCleanups]);
    }
  }
}

const nonempty = (v: string | undefined, name: string, max = 1024) => { if (v !== undefined && (!v.trim() || v.length > max || v.includes("\0"))) throw new Error(`INVALID_ARGUMENT: ${name} must contain 1..${max} characters and no NUL.`); };
const intRange = (v: number, name: string, min: number, max: number) => { if (!Number.isInteger(v) || v < min || v > max) throw new Error(`INVALID_ARGUMENT: ${name} must be ${min}..${max}.`); };

export class AutoCadComBridge {
  private target: AutoCadTarget | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly customRunner: PowerShellRunner | null;
  private readonly worker: PersistentPowerShellWorker | null;

  constructor(runner?: PowerShellRunner, workerOptions?: AutoCadWorkerOptions) {
    if (runner) {
      this.customRunner = runner;
      this.worker = null;
    } else {
      this.customRunner = null;
      this.worker = new PersistentPowerShellWorker(workerOptions);
    }
  }

  dispose(): Promise<void> {
    return this.worker ? this.worker.dispose() : Promise.resolve();
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const res = this.queue.then(work); this.queue = res.catch(() => undefined); return res;
  }
  private bindRun(action: string, params: object, validate: () => void, target?: AutoCadTarget | null): Promise<AutoCadStatus> {
    return this.enqueue(async () => {
      validate();
      const s = await this.runJson<AutoCadStatus>(action, params, target);
      if (!s.windowHandle || !Number.isInteger(s.processId) || s.processId <= 0 || !s.processStartTime || !s.hasDocument || !s.documentName) {
        throw new Error("INVALID_ATTACHMENT: AutoCAD did not return a complete window and document identity.");
      }
      this.target = {
        windowHandle: s.windowHandle, processId: s.processId, processStartTime: s.processStartTime,
        documentName: s.documentName, documentPath: s.documentPath,
        ...(s.documentWindowHandle ? { documentWindowHandle: s.documentWindowHandle } : {}),
      };
      return { ...s, bound: true };
    });
  }
  getStatus(): Promise<AutoCadStatus> { return this.enqueue(() => this.runJson("status")); }
  listDocuments(): Promise<AutoCadDocuments> { return this.enqueue(() => this.runJson("documents", {}, null)); }
  detach(): Promise<{ detached: true }> { return this.enqueue(async () => { this.target = null; return { detached: true }; }); }
  activateDocument(document: string): Promise<AutoCadStatus> {
    return this.bindRun("activate", { document }, () => nonempty(document, "document", 4096));
  }
  attach(options: AutoCadAttachOptions = {}): Promise<AutoCadStatus> {
    return this.bindRun("attach", { ...options, activate: options.activate ?? true }, () => {
      nonempty(options.document, "document", 4096);
      if (options.windowHandle !== undefined && !/^\d{1,20}$/.test(options.windowHandle)) throw new Error("INVALID_ARGUMENT: windowHandle must be a decimal HWND from autocad_list_documents.");
    }, null);
  }
  getVariables(names: string[]): Promise<Record<string, unknown>> {
    return this.enqueue(() => {
      if (!names.length || names.length > 50 || names.some((n) => !/^[A-Za-z0-9_]{1,64}$/.test(n))) throw new Error("INVALID_ARGUMENT: Supply 1..50 valid AutoCAD system variable names.");
      return this.runJson("variables", { names });
    });
  }
  listLayers(limit = 500): Promise<AutoCadLayerInfo[]> {
    return this.enqueue(() => { intRange(limit, "limit", 1, 500); return this.runJson("layers", { limit }); });
  }
  listModelSpaceEntities(filter: AutoCadListEntitiesFilter = {}): Promise<AutoCadEntityInfo[]> {
    return this.enqueue(() => {
      const limit = filter.limit ?? 50; intRange(limit, "limit", 1, 1000);
      nonempty(filter.layer, "layer", 255); nonempty(filter.objectName, "objectName", 256);
      return this.runJson("entities", { ...filter, limit });
    });
  }
  sendCommand(command: string, options: AutoCadCommandOptions = {}): Promise<AutoCadCommandResult> {
    return this.enqueue(() => {
      nonempty(command, "command", 16000); nonempty(options.document, "document", 4096);
      const timeoutMs = options.timeoutMs ?? 10000; intRange(timeoutMs, "timeoutMs", 1000, 30000);
      const cancelActive = options.cancelActive ?? options.cancel_active;
      return this.runJson("command", {
        command, waitForIdle: options.waitForIdle ?? false, timeoutMs,
        ...(options.document !== undefined ? { document: options.document } : {}),
        ...(options.allowUnbound !== undefined ? { allowUnbound: options.allowUnbound } : {}),
        ...(cancelActive !== undefined ? { cancelActive } : {}),
      });
    });
  }
  private async runJson<T>(action: string, params: object = {}, target = this.target): Promise<T> {
    const request = { action, params, target };
    const raw = this.customRunner
      ? await this.customRunner(buildAutoCadScript(request))
      : await this.worker!.send(request);
    const output = raw.replace(/^\uFEFF/, "").trim();
    if (!output) throw new Error("AutoCAD bridge returned no output");
    let result: unknown;
    try { result = JSON.parse(output); } catch { throw new Error("INVALID_BRIDGE_OUTPUT: AutoCAD bridge returned malformed JSON."); }
    if (result === null || typeof result !== "object") throw new Error("INVALID_BRIDGE_OUTPUT: Expected an object or array.");
    if ("bridgeError" in result) {
      const f = result.bridgeError as { code?: string; message?: string };
      throw new Error(`${f.code ?? "AUTOCAD_ERROR"}: ${f.message ?? "Unknown COM error"}`);
    }
    return result as T;
  }
}
