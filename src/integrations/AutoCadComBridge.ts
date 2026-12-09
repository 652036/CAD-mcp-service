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

export const ALLOWED_AUTOCAD_COMMANDS: ReadonlySet<string> = new Set([
  // View / navigation / display
  "ZOOM", "Z", "PAN", "P", "REGEN", "RE", "REGENALL", "REA",
  "REDRAW", "R", "REDRAWALL", "VIEW", "VPOINT", "PLAN", "UCS", "VPORTS",
  // Drawing / geometry
  "LINE", "L", "PLINE", "PL", "POLYLINE", "LWPOLYLINE",
  "CIRCLE", "C", "ARC", "A", "RECTANG", "RECTANGLE", "REC",
  "POLYGON", "POL", "ELLIPSE", "EL", "SPLINE", "SPL", "POINT", "PO",
  "XLINE", "XL", "RAY", "HATCH", "H", "BHATCH",
  "TEXT", "DTEXT", "MTEXT", "T", "MT",
  "DONUT", "DO", "SOLID", "REGION", "BOUNDARY", "BO",
  "3DPOLY", "BOX", "SPHERE", "CYLINDER", "CONE", "WEDGE", "TORUS",
  "EXTRUDE", "REVOLVE", "SWEEP", "LOFT", "UNION", "SUBTRACT", "INTERSECT",
  // Modify / editing
  "ERASE", "E", "MOVE", "M", "COPY", "CO", "CP",
  "ROTATE", "RO", "SCALE", "SC", "MIRROR", "MI",
  "OFFSET", "O", "TRIM", "TR", "EXTEND", "EX",
  "FILLET", "F", "CHAMFER", "CHA", "STRETCH", "S",
  "BREAK", "BR", "JOIN", "J", "EXPLODE", "X",
  "ARRAY", "AR", "PEDIT", "PE", "ALIGN", "AL",
  "LENGTHEN", "LEN", "DIVIDE", "DIV", "MEASURE", "ME", "OVERKILL",
  // Layers / properties / blocks / dimensions
  "LAYER", "LA", "CLAYER", "COLOR", "COL",
  "LINETYPE", "LTYPE", "LT", "LWEIGHT", "LW",
  "CHPROP", "CHANGE", "MATCHPROP", "MA", "PROPERTIES",
  "BLOCK", "B", "INSERT", "I",
  "DIM", "DIMLINEAR", "DIMALIGNED", "DIMRADIUS", "DIMDIAMETER", "DIMANGULAR",
  "DIMARC", "DIMCONTINUE", "DIMBASELINE", "QDIM", "LEADER", "MLEADER",
  // History / maintenance / inquiry / settings
  "UNDO", "U", "REDO", "MREDO", "PURGE", "PU", "AUDIT",
  "DIST", "DI", "AREA", "AA", "ID", "LIST", "LI",
  "UNITS", "UN", "LIMITS", "GRID", "SNAP", "ORTHO", "OSNAP", "OS",
  "QSAVE", "SAVE", "MSPACE", "MS", "PSPACE", "PS", "LAYOUT", "MVIEW", "MV",
]);

export const BLOCKED_AUTOCAD_COMMANDS: ReadonlySet<string> = new Set([
  "SHELL", "SH", "STARTAPP", "AI_STARTAPP",
  "APPLOAD", "AP", "NETLOAD", "ARX", "SCRIPT", "SCR",
  "VBARUN", "VBAIDE", "VBALOAD", "VBASTMT", "VBAMAN", "VBAUNLOAD",
  "CUI", "CUILOAD", "CUIUNLOAD", "MENULOAD", "MENUUNLOAD", "MENU",
  "SYSWINDOWS", "VLISP", "VLIDE",
  "BROWSER", "GOTOURL", "OPENURL", "INSERTURL",
  "SETVAR", "REINIT", "SECURELOAD", "TRUSTEDPATHS", "TRUSTEDDOMAINS",
  "QUIT", "EXIT", "DOS",
]);

const SAFE_PROMPT_OPTIONS: ReadonlySet<string> = new Set([
  "ALL", "EXTENTS", "PREVIOUS", "WINDOW", "CENTER", "OBJECT", "SCALE", "DYNAMIC",
  "YES", "NO", "Y", "N", "ON", "OFF", "MAKE", "SET", "NEW", "FREEZE", "THAW",
  "LOCK", "UNLOCK", "CLOSE", "WIDTH", "LENGTH", "DIAMETER", "RADIUS",
  "2P", "3P", "TTR", "REFERENCE", "MULTIPLE", "THROUGH", "LAST", "CROSSING",
  "FENCE", "W", "D", "K", "G", "V", "Q",
]);

const COORD_OR_NUMBER_RE = /^[@#]?[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[,<][-+]?(?:\d+(?:\.\d+)?|\.\d+)){0,2}$/;
const EXPLICIT_CMD_PREFIX_RE = /^(?:'|_[.-]|[.-]_|\.[A-Za-z_])/;

function normalizeCommandToken(raw: string): string {
  return raw.replace(/^['_.-]+/, "").toUpperCase();
}

function getExtraAllowedCommands(): Set<string> {
  const extra = new Set<string>();
  const raw = process.env.CAD_MCP_AUTOCAD_EXTRA_COMMANDS;
  if (!raw) return extra;
  for (const part of raw.split(",")) {
    const norm = normalizeCommandToken(part.trim());
    if (norm && /^[A-Z0-9_-]+$/.test(norm) && !BLOCKED_AUTOCAD_COMMANDS.has(norm)) {
      extra.add(norm);
    }
  }
  return extra;
}

type ParsedToken =
  | { kind: "quoted"; raw: string }
  | { kind: "unquoted"; raw: string }
  | { kind: "boundary" };

export function validateAutoCadCommand(command: string): void {
  nonempty(command, "command", 16000);

  const lines: ParsedToken[][] = [[]];
  let i = 0;
  while (i < command.length) {
    const ch = command[i];
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && command[i + 1] === "\n") i += 1;
      lines.push([]);
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === "\x03" || ch === "\x1b" || ch === ";") {
      lines[lines.length - 1].push({ kind: "boundary" });
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")") {
      throw new Error("INVALID_ARGUMENT: AutoLISP expressions are not permitted in AutoCAD commands.");
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      let closed = false;
      while (i < command.length) {
        const qch = command[i];
        if (qch === "\r" || qch === "\n" || qch === "\x03" || qch === "\x1b") {
          throw new Error("INVALID_ARGUMENT: Control or newline characters are not permitted inside quoted AutoCAD command arguments.");
        }
        if (qch === '"') {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new Error("INVALID_ARGUMENT: Unterminated double-quoted string in AutoCAD command.");
      }
      lines[lines.length - 1].push({ kind: "quoted", raw: command.slice(start, i) });
      continue;
    }

    // Unquoted token: scan until whitespace, newline, quote, paren, or boundary char
    const start = i;
    while (i < command.length) {
      const uch = command[i];
      if (uch === " " || uch === "\t" || uch === "\r" || uch === "\n" || uch === "\x03" || uch === "\x1b" || uch === ";" || uch === '"') {
        break;
      }
      if (uch === "(" || uch === ")") {
        throw new Error("INVALID_ARGUMENT: AutoLISP expressions are not permitted in AutoCAD commands.");
      }
      i += 1;
    }
    const raw = command.slice(start, i);
    // Split on ^C cancel sequences (case-insensitive) so ^C^CSHELL resets to command-start
    const parts = raw.split(/\^c/i);
    for (let p = 0; p < parts.length; p++) {
      if (p > 0) lines[lines.length - 1].push({ kind: "boundary" });
      if (parts[p].length > 0) {
        lines[lines.length - 1].push({ kind: "unquoted", raw: parts[p] });
      }
    }
  }

  const extraAllowed = getExtraAllowedCommands();
  const isAllowed = (cmd: string) =>
    !BLOCKED_AUTOCAD_COMMANDS.has(cmd) && (ALLOWED_AUTOCAD_COMMANDS.has(cmd) || extraAllowed.has(cmd));

  let expectCommand = true;
  for (const tokens of lines) {
    if (tokens.length === 0) {
      // Blank line terminates an active multi-step command
      expectCommand = true;
      continue;
    }
    for (let idx = 0; idx < tokens.length; idx++) {
      const tok = tokens[idx];
      if (tok.kind === "boundary") {
        expectCommand = true;
        continue;
      }
      if (expectCommand) {
        if (tok.kind !== "unquoted") {
          throw new Error(`INVALID_ARGUMENT: Expected an allowlisted AutoCAD command name, got ${tok.raw}.`);
        }
        const norm = normalizeCommandToken(tok.raw);
        if (!norm || !isAllowed(norm)) {
          throw new Error(`INVALID_ARGUMENT: AutoCAD command '${tok.raw}' is not permitted by the drafting command allowlist.`);
        }
        expectCommand = false;
        continue;
      }

      if (tok.kind === "quoted") continue;

      const norm = normalizeCommandToken(tok.raw);
      if (BLOCKED_AUTOCAD_COMMANDS.has(norm)) {
        throw new Error(`INVALID_ARGUMENT: AutoCAD command '${tok.raw}' is blocked for security reasons.`);
      }
      if (EXPLICIT_CMD_PREFIX_RE.test(tok.raw)) {
        if (!norm || !isAllowed(norm)) {
          throw new Error(`INVALID_ARGUMENT: AutoCAD command '${tok.raw}' is not permitted by the drafting command allowlist.`);
        }
        continue;
      }
      if (idx === 0) {
        // First token on a continuation line must be an allowlisted command, coordinate/number, or safe prompt option
        if (!isAllowed(norm) && !COORD_OR_NUMBER_RE.test(tok.raw) && !SAFE_PROMPT_OPTIONS.has(norm)) {
          throw new Error(`INVALID_ARGUMENT: AutoCAD command '${tok.raw}' is not permitted by the drafting command allowlist.`);
        }
      }
    }
  }
}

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
      validateAutoCadCommand(command); nonempty(options.document, "document", 4096);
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
