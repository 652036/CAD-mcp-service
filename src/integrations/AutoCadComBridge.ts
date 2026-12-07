import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildAutoCadScript } from "./autoCadScript.js";
const execFileAsync = promisify(execFile);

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

export function decodeProcessOutput(raw: Buffer | Uint8Array | string | undefined): string {
  if (!raw) return "";
  if (typeof raw === "string") return raw;
  if (raw.byteLength === 0) return "";
  for (const enc of ["utf-8", "gb18030", "windows-1252"]) { try { return new TextDecoder(enc, { fatal: true }).decode(raw); } catch { /* fallback */ } }
  return new TextDecoder("utf-8", { fatal: false }).decode(raw);
}
async function defaultRunner(script: string): Promise<string> {
  if (process.platform !== "win32") throw new Error("WINDOWS_REQUIRED: AutoCAD COM requires Windows.");
  const dir = await mkdtemp(path.join(tmpdir(), "cad-mcp-"));
  const file = path.join(dir, "bridge.ps1");
  try {
    await writeFile(file, "\uFEFF" + script, "utf8");
    const { stdout } = await execFileAsync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", file], { windowsHide: true, timeout: 45000, maxBuffer: 4 * 1024 * 1024, encoding: "buffer" });
    return decodeProcessOutput(stdout);
  } catch (error) {
    const f = error as { killed?: boolean; stderr?: Buffer | string; message?: string };
    if (f.killed) throw new Error("BRIDGE_TIMEOUT: AutoCAD did not respond within 45 seconds. A submitted command may still be running; inspect its result before retrying.");
    throw new Error(`POWERSHELL_FAILED: ${decodeProcessOutput(f.stderr).trim() || f.message || String(error)}`);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
const nonempty = (v: string | undefined, name: string, max = 1024) => { if (v !== undefined && (!v.trim() || v.length > max || v.includes("\0"))) throw new Error(`INVALID_ARGUMENT: ${name} must contain 1..${max} characters and no NUL.`); };
const intRange = (v: number, name: string, min: number, max: number) => { if (!Number.isInteger(v) || v < min || v > max) throw new Error(`INVALID_ARGUMENT: ${name} must be ${min}..${max}.`); };

export class AutoCadComBridge {
  private target: AutoCadTarget | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly runner: PowerShellRunner = defaultRunner) {}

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
    const output = (await this.runner(buildAutoCadScript({ action, params, target }))).replace(/^\uFEFF/, "").trim();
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
