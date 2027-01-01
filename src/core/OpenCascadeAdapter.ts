import { readFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { Script } from "node:vm";

export type OpenCascadeModule = Record<string, unknown>;
type CommonJsWrapper = (
  exports: unknown, require: NodeRequire, module: { exports: unknown }, __filename: string, __dirname: string,
) => void;
type OpenCascadeFactory = new (options?: {
  locateFile?: (file: string, prefix?: string) => string;
  wasmBinary?: Uint8Array;
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    receiveInstance: (instance: WebAssembly.Instance, module?: WebAssembly.Module) => void,
  ) => Record<string, unknown>;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
}) => Promise<OpenCascadeModule>;

export type OpenCascadeAdapterDependencies = {
  importPackage?: () => Promise<{ initOpenCascade?: () => Promise<OpenCascadeModule> }>;
  readTextFile?: (filePath: string) => Promise<string>;
  readBinaryFile?: (filePath: string) => Promise<Uint8Array>;
  resolveFromHere?: (specifier: string) => string;
  evaluateCommonJs?: (source: string, filename: string) => CommonJsWrapper;
};

export type OpenCascadeStatus =
  | { backend: "mock"; available: false; reason: string }
  | { backend: "occt"; available: true; version?: string }
  | { backend: "occt-error"; available: false; reason: string };

const FATAL_RE = /memory access out of bounds|___cxa_|unreachable|RuntimeError|Aborted\(|wasm-function/;
const CXA_POLYFILL =
  "var ___cxa_can_catch = function(caughtType, thrownType) { return (caughtType === 0 || caughtType === thrownType) ? 1 : 0; };\n";

let sharedInitPromise: Promise<OpenCascadeStatus> | null = null;
let sharedModule: OpenCascadeModule | null = null;
let sharedCachedStatus: OpenCascadeStatus | null = null;
let sharedAdapterInstance: OpenCascadeAdapter | null = null;
let sharedCompiledWasmPath: string | null = null;
let sharedCompiledWasmModule: WebAssembly.Module | null = null;
let sharedCompiledWasmModulePromise: Promise<WebAssembly.Module> | null = null;

export const getCachedCompiledOcctWasmModule = (): WebAssembly.Module | null => sharedCompiledWasmModule;
export function setCachedCompiledOcctWasmModule(mod: WebAssembly.Module): void {
  sharedCompiledWasmModule = mod;
  sharedCompiledWasmModulePromise = Promise.resolve(mod);
}

export const getSharedOpenCascadeAdapter = (): OpenCascadeAdapter => (sharedAdapterInstance ??= new OpenCascadeAdapter());
export const getLoadedOcctModuleSync = (): OpenCascadeModule | null => sharedModule;
export function resetSharedOpenCascadeAdapter(): void {
  sharedInitPromise = null;
  sharedModule = null;
  sharedCachedStatus = null;
  sharedAdapterInstance?.reset();
}
export function isOcctWasmFatalError(err: unknown): boolean {
  return typeof err === "number" || err instanceof WebAssembly.RuntimeError || FATAL_RE.test(err instanceof Error ? err.message : String(err));
}

export class OpenCascadeAdapter {
  private readonly require = createRequire(import.meta.url);
  private readonly useSharedCache: boolean;
  private initPromise: Promise<OpenCascadeStatus> | null = null;
  private module: OpenCascadeModule | null = null;
  private cachedStatus: OpenCascadeStatus | null = null;

  constructor(private readonly deps: OpenCascadeAdapterDependencies = {}) {
    this.useSharedCache = Object.keys(deps).length === 0;
    if (this.useSharedCache && sharedModule) this.module = sharedModule;
    if (this.useSharedCache && sharedCachedStatus) this.cachedStatus = sharedCachedStatus;
  }

  async getStatus(): Promise<OpenCascadeStatus> {
    if (!this.useSharedCache) {
      this.initPromise ??= this.initialize().then((status) => {
        this.cachedStatus = status;
        return status;
      });
      return this.initPromise;
    }
    sharedInitPromise ??= this.initialize().then((status) => {
      if (status.available && this.module) sharedModule = this.module;
      sharedCachedStatus = status;
      return status;
    });
    const status = await sharedInitPromise;
    if (sharedModule) this.module = sharedModule;
    this.cachedStatus = status;
    return status;
  }

  getCachedStatus(): OpenCascadeStatus {
    if (this.useSharedCache && sharedCachedStatus) {
      this.cachedStatus = sharedCachedStatus;
      return sharedCachedStatus;
    }
    if (this.cachedStatus) return this.cachedStatus;
    const loaded = this.getLoadedModule();
    if (loaded) {
      const v = (loaded as { OCC_VERSION_COMPLETE?: unknown }).OCC_VERSION_COMPLETE;
      return { backend: "occt", available: true, version: typeof v === "string" ? v : undefined };
    }
    return {
      backend: "mock",
      available: false,
      reason: "OpenCascade WASM backend not initialized yet (lazy-loaded on first 3D OCCT operation or geometry_backend_status call).",
    };
  }

  getLoadedModule(): OpenCascadeModule | null {
    if (!this.module && this.useSharedCache && sharedModule) this.module = sharedModule;
    return this.module;
  }

  reset(): void {
    this.initPromise = null;
    this.module = null;
    this.cachedStatus = null;
    if (this.useSharedCache) { sharedInitPromise = null; sharedModule = null; sharedCachedStatus = null; }
  }

  private async initialize(): Promise<OpenCascadeStatus> {
    let pkgErr: unknown;
    try {
      const pkg = await (this.deps.importPackage?.() ?? import("opencascade.js"));
      if (typeof pkg.initOpenCascade !== "function") throw new Error("opencascade.js did not expose initOpenCascade");
      return this.setLoadedModule(await pkg.initOpenCascade());
    } catch (err) {
      pkgErr = err;
    }
    try {
      return this.setLoadedModule(await this.loadFromLegacyBundle());
    } catch (legacyErr) {
      const fmt = (e: unknown) => (e instanceof Error ? e.message : String(e));
      return { backend: "occt-error", available: false, reason: `Package entrypoint failed: ${fmt(pkgErr)}; legacy Node compatibility loader failed: ${fmt(legacyErr)}` };
    }
  }

  private async loadFromLegacyBundle(): Promise<OpenCascadeModule> {
    const pkgJson = this.deps.resolveFromHere?.("opencascade.js/package.json") ?? this.require.resolve("opencascade.js/package.json");
    const distDir = path.join(path.dirname(pkgJson), "dist");
    const bundlePath = path.join(distDir, "opencascade.wasm.js");
    const wasmPath = path.join(distDir, "opencascade.wasm.wasm");

    let patched = (await (this.deps.readTextFile?.(bundlePath) ?? readFile(bundlePath, "utf8")))
      .replace(/export default opencascade;\s*$/m, "module.exports = opencascade;")
      .replace(
        'process["on"]("uncaughtException",function(ex){if(!(ex instanceof ExitStatus)){throw ex}});process["on"]("unhandledRejection",abort);',
        "",
      );
    // opencascade.js@1.1.1 (Emscripten 1.39) calls ___cxa_can_catch without defining it.
    if (patched.includes("___cxa_can_catch") && !/(?:function|var)\s+___cxa_can_catch\b/.test(patched)) {
      patched = CXA_POLYFILL + patched;
    }
    const evaluate = this.deps.evaluateCommonJs ?? ((src: string, fn: string) =>
      new Script(`(function (exports, require, module, __filename, __dirname) {\n${src}\n})`, { filename: fn }).runInThisContext() as CommonJsWrapper);
    const mod = { exports: {} as unknown };
    evaluate(patched, bundlePath)(mod.exports, this.require, mod, bundlePath, path.dirname(bundlePath));
    if (typeof mod.exports !== "function") throw new Error("Legacy OpenCascade bundle did not evaluate to a factory");
    const locateFile = (file: string) => (file.endsWith(".wasm") ? wasmPath : path.join(distDir, file));
    if (this.useSharedCache && !this.deps.readBinaryFile) {
      let compiledModule = sharedCompiledWasmModule;
      if (!compiledModule) {
        if (sharedCompiledWasmPath !== wasmPath || !sharedCompiledWasmModulePromise) {
          sharedCompiledWasmPath = wasmPath;
          sharedCompiledWasmModulePromise = readFile(wasmPath)
            .then((bin) => WebAssembly.compile(bin))
            .then((compiled) => {
              sharedCompiledWasmModule = compiled;
              return compiled;
            });
        }
        compiledModule = await sharedCompiledWasmModulePromise;
      }
      return new (mod.exports as OpenCascadeFactory)({
        print: () => undefined,
        printErr: () => undefined,
        locateFile,
        instantiateWasm: (imports, receiveInstance) => {
          void WebAssembly.instantiate(compiledModule, imports).then((instance) => {
            receiveInstance(instance, compiledModule);
          });
          return {};
        },
      });
    }
    const wasmBinary = await (this.deps.readBinaryFile?.(wasmPath) ?? readFile(wasmPath));
    return new (mod.exports as OpenCascadeFactory)({
      wasmBinary, print: () => undefined, printErr: () => undefined,
      locateFile,
    });
  }

  private setLoadedModule(oc: OpenCascadeModule): OpenCascadeStatus {
    this.module = oc;
    if (this.useSharedCache) sharedModule = oc;
    const v = (oc as { OCC_VERSION_COMPLETE?: unknown }).OCC_VERSION_COMPLETE;
    return { backend: "occt", available: true, version: typeof v === "string" ? v : undefined };
  }
}
