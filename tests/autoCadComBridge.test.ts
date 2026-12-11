import test from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_AUTOCAD_COMMANDS,
  AutoCadComBridge,
  BLOCKED_AUTOCAD_COMMANDS,
  validateAutoCadCommand,
} from "../src/integrations/AutoCadComBridge.js";
import { buildAutoCadScript, buildAutoCadWorkerScript } from "../src/integrations/autoCadScript.js";

type Request = {
  action: string;
  params: Record<string, unknown>;
  target: Record<string, unknown> | null;
};

function requestFromScript(script: string): Request {
  const match = script.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/);
  assert.ok(match, "PowerShell request must use UTF-8 JSON encoded as base64");
  return JSON.parse(Buffer.from(match[1], "base64").toString("utf8"));
}

function status(documentName = "demo.dwg", windowHandle = "12345") {
  return {
    visible: true,
    caption: "AutoCAD 2024",
    version: "24.3s",
    documentName,
    documentPath: "C:/绘图/" + documentName,
    activeDocumentName: documentName,
    activeLayer: "0",
    layerCount: 35,
    modelSpaceCount: 47435,
    windowHandle,
    processId: 456,
    processStartTime: "2026-09-12T10:00:00.0000000Z",
    documentCount: 2,
    hasDocument: true,
    isQuiescent: true,
    commandActive: 0,
    bound: false,
  };
}

function bindingFor(data: ReturnType<typeof status>) {
  return {
    windowHandle: data.windowHandle,
    processId: data.processId,
    processStartTime: data.processStartTime,
    documentName: data.documentName,
    documentPath: data.documentPath,
  };
}

test("AutoCadComBridge parses status without implicitly binding the document", async () => {
  const requests: Request[] = [];
  const bridge = new AutoCadComBridge(async (script) => {
    requests.push(requestFromScript(script));
    return JSON.stringify(status());
  });

  const result = await bridge.getStatus();
  await bridge.getStatus();

  assert.equal(result.documentName, "demo.dwg");
  assert.equal(result.layerCount, 35);
  assert.equal(result.windowHandle, "12345");
  assert.deepEqual(requests.map((request) => request.target), [null, null]);
});

test("AutoCadComBridge attaches to a window/document and explicitly detaches", async () => {
  const requests: Request[] = [];
  const selected = status("设计图.dwg", "70001");
  const bridge = new AutoCadComBridge(async (script) => {
    const request = requestFromScript(script);
    requests.push(request);
    return JSON.stringify(request.action === "layers" ? [] : selected);
  });

  await bridge.attach({ windowHandle: selected.windowHandle, document: selected.documentName, activate: true });
  await bridge.listLayers(5);
  assert.deepEqual(requests[0].params, {
    windowHandle: selected.windowHandle,
    document: selected.documentName,
    activate: true,
  });
  assert.deepEqual(requests[1].target, bindingFor(selected));

  assert.deepEqual(await bridge.detach(), { detached: true });
  await bridge.getStatus();
  assert.equal(requests.length, 3, "detaching must not close a drawing or call AutoCAD");
  assert.equal(requests[2].target, null);
});

test("a failed reattach preserves the previous drawing binding", async () => {
  const requests: Request[] = [];
  const selected = status();
  const bridge = new AutoCadComBridge(async (script) => {
    const request = requestFromScript(script);
    requests.push(request);
    if (requests.length === 2) throw new Error("requested drawing is not open");
    return JSON.stringify(selected);
  });

  await bridge.attach();
  await assert.rejects(bridge.attach({ document: "missing.dwg" }), /not open/);
  await bridge.getStatus();

  assert.deepEqual(requests[2].target, bindingFor(selected));
});

test("an incomplete attach response cannot replace an existing binding", async () => {
  const requests: Request[] = [];
  const selected = status();
  const bridge = new AutoCadComBridge(async (script) => {
    requests.push(requestFromScript(script));
    return JSON.stringify(requests.length === 2 ? { ...selected, windowHandle: "" } : selected);
  });

  await bridge.attach();
  await assert.rejects(bridge.attach({ document: "other.dwg" }));
  await bridge.getStatus();

  assert.deepEqual(requests[2].target, bindingFor(selected));
});

test("document activation changes the bound drawing while preserving application identity", async () => {
  const requests: Request[] = [];
  const first = status();
  const second = { ...status("另一个图纸.dwg"), documentWindowHandle: "98002" };
  const bridge = new AutoCadComBridge(async (script) => {
    const request = requestFromScript(script);
    requests.push(request);
    return JSON.stringify(request.action === "attach" ? first : second);
  });

  await bridge.attach();
  const activated = await bridge.activateDocument(second.documentName);
  await bridge.getStatus();

  assert.equal(activated.bound, true);
  assert.deepEqual(requests[1].target, bindingFor(first));
  assert.deepEqual(requests[1].params, { document: second.documentName });
  assert.deepEqual(requests[2].target, { ...bindingFor(second), documentWindowHandle: second.documentWindowHandle });
});

test("document discovery ignores a previous binding to allow recovery from a closed target", async () => {
  const requests: Request[] = [];
  const documents = { applications: [], documents: [] };
  const bridge = new AutoCadComBridge(async (script) => {
    const request = requestFromScript(script);
    requests.push(request);
    return JSON.stringify(request.action === "attach" ? status() : documents);
  });

  await bridge.attach();
  assert.deepEqual(await bridge.listDocuments(), documents);
  assert.equal(requests[1].action, "documents");
  assert.equal(requests[1].target, null);
});

test("queued calls wait for attach and resolve the binding when they execute", async () => {
  const requests: Request[] = [];
  const selected = status("queued.dwg");
  let finishAttach!: (result: string) => void;
  const attached = new Promise<string>((resolve) => { finishAttach = resolve; });
  const bridge = new AutoCadComBridge(async (script) => {
    const request = requestFromScript(script);
    requests.push(request);
    if (request.action === "attach") return attached;
    return JSON.stringify(selected);
  });

  const pendingAttach = bridge.attach();
  const pendingStatus = bridge.getStatus();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 1, "COM calls must not overlap");
  finishAttach(JSON.stringify(selected));
  await Promise.all([pendingAttach, pendingStatus]);

  assert.deepEqual(requests.map((request) => request.action), ["attach", "status"]);
  assert.deepEqual(requests[1].target, bindingFor(selected));
});

test("detach participates in the queue so later calls cannot revive a pending attachment", async () => {
  const requests: Request[] = [];
  let finishAttach!: (result: string) => void;
  const attached = new Promise<string>((resolve) => { finishAttach = resolve; });
  const bridge = new AutoCadComBridge(async (script) => {
    const request = requestFromScript(script);
    requests.push(request);
    return request.action === "attach" ? attached : JSON.stringify(status());
  });

  const pendingAttach = bridge.attach();
  const pendingDetach = bridge.detach();
  const pendingStatus = bridge.getStatus();
  finishAttach(JSON.stringify(status()));
  await Promise.all([pendingAttach, pendingDetach, pendingStatus]);

  assert.deepEqual(requests.map((request) => request.action), ["attach", "status"]);
  assert.equal(requests[1].target, null);
});

test("AutoCadComBridge preserves Chinese, quotes and newlines in command parameters", async () => {
  const command = '_-LAYER _M "中文 \'quoted\' $(Write-Output injected)" \r\n_.ZOOM _E\n';
  let capturedScript = "";
  const bridge = new AutoCadComBridge(async (script) => {
    capturedScript = script;
    return JSON.stringify({ command, documentName: "设计图.dwg", completed: true });
  });

  await bridge.sendCommand(command, { waitForIdle: true, timeoutMs: 5000 });

  const request = requestFromScript(capturedScript);
  assert.equal(request.action, "command");
  assert.equal(request.params.command, command);
  assert.equal(request.params.waitForIdle, true);
  assert.equal(request.params.timeoutMs, 5000);
  assert.ok(!capturedScript.includes(command), "caller text must never be interpolated into PowerShell source");
});

test("AutoCadComBridge lists modelspace entities with encoded filters", async () => {
  let capturedScript = "";
  const layer = "地块'@\n$(test)";
  const bridge = new AutoCadComBridge(async (script) => {
    capturedScript = script;
    return JSON.stringify([
      { handle: "1A", objectName: "AcDbPolyline", layer },
      { handle: "1B", objectName: "AcDbPolyline", layer },
    ]);
  });

  const entities = await bridge.listModelSpaceEntities({ limit: 2, layer, objectName: "AcDbPolyline" });

  assert.equal(entities.length, 2);
  assert.equal(entities[0]?.layer, layer);
  assert.deepEqual(requestFromScript(capturedScript).params, { limit: 2, layer, objectName: "AcDbPolyline" });
});

test("AutoCadComBridge keeps empty collections as arrays", async () => {
  const bridge = new AutoCadComBridge(async () => "[]");
  assert.deepEqual(await bridge.listLayers(), []);
  assert.deepEqual(await bridge.listModelSpaceEntities(), []);
});

test("AutoCadComBridge reports empty and malformed output as errors", async () => {
  const empty = new AutoCadComBridge(async () => "  \r\n");
  const malformed = new AutoCadComBridge(async () => "not json");

  await assert.rejects(empty.listLayers(5), /AutoCAD bridge returned no output/);
  await assert.rejects(malformed.getStatus());
});

test("AutoCadComBridge accepts a UTF-8 BOM but rejects scalar JSON output", async () => {
  const bom = new AutoCadComBridge(async () => "\uFEFF" + JSON.stringify(status()));
  assert.equal((await bom.getStatus()).documentName, "demo.dwg");

  for (const output of ["null", "42", "true", JSON.stringify("text")]) {
    const bridge = new AutoCadComBridge(async () => output);
    await assert.rejects(bridge.getStatus(), /INVALID_BRIDGE_OUTPUT/);
  }
});

test("structured PowerShell failures reject and do not poison the next queued call", async () => {
  let callCount = 0;
  const bridge = new AutoCadComBridge(async () => {
    callCount += 1;
    return JSON.stringify(callCount === 1
      ? { bridgeError: { code: "AUTOCAD_BUSY", message: "AutoCAD is awaiting input" } }
      : status());
  });

  const failed = bridge.getStatus();
  const recovered = bridge.getStatus();
  await assert.rejects(failed, /AutoCAD is awaiting input/);
  assert.equal((await recovered).documentName, "demo.dwg");
});

test("AutoCadComBridge rejects invalid direct-call arguments before invoking PowerShell", async () => {
  let callCount = 0;
  const bridge = new AutoCadComBridge(async () => {
    callCount += 1;
    return "{}";
  });

  for (const invoke of [
    () => bridge.listLayers(0),
    () => bridge.listLayers(501),
    () => bridge.listModelSpaceEntities({ limit: 1001 }),
    () => bridge.listModelSpaceEntities({ limit: 1.5 }),
    () => bridge.sendCommand("   "),
    () => bridge.sendCommand("x".repeat(16001)),
    () => bridge.sendCommand("_.REGEN", { timeoutMs: 999 }),
    () => bridge.getVariables([]),
    () => bridge.getVariables(["CMDACTIVE; exit"]),
    () => bridge.activateDocument("   "),
  ]) {
    await assert.rejects(async () => invoke());
  }
  assert.equal(callCount, 0);
});

test("AutoCadComBridge rejects AutoLISP, shell escapes, and non-allowlisted commands before invoking runner", async () => {
  let callCount = 0;
  const bridge = new AutoCadComBridge(async () => {
    callCount += 1;
    return JSON.stringify({ command: "", documentName: "demo.dwg", documentPath: "C:/demo.dwg", state: "submitted", commandActive: 0, isQuiescent: true });
  });

  // Allowlist and blocklist must remain strictly disjoint
  for (const blocked of BLOCKED_AUTOCAD_COMMANDS) {
    assert.ok(!ALLOWED_AUTOCAD_COMMANDS.has(blocked), `blocked command ${blocked} must not be in allowlist`);
  }

  const maliciousPayloads = [
    '(princ "CAD_MCP_LISP_MARKER") ',
    '(startapp "calc.exe")',
    "_.ZOOM '(princ 1)",
    '_.LINE 0,0 (startapp "cmd")',
    "_.SHELL echo CAD_MCP_SHELL_MARKER",
    "SHELL echo pwned",
    "SH dir",
    "_.-SH dir",
    "APPLOAD evil.lsp",
    "_.APPLOAD evil.lsp",
    "NETLOAD evil.dll",
    "_.NETLOAD evil.dll",
    "ARX L evil.arx",
    "SCRIPT evil.scr",
    "VBARUN EvilMacro",
    "VBAIDE",
    "VBALOAD evil.dvb",
    "CUI",
    "SYSWINDOWS",
    "_.ZOOM _E\nSHELL echo pwned",
    "_.ZOOM _E\r\n_.SHELL echo pwned",
    "_.ZOOM _E _.SHELL echo pwned",
    "_.ZOOM _E ^C^CSHELL echo pwned",
    "_.ZOOM _E\x03\x03SHELL echo pwned",
    "_.ZOOM _E;SHELL echo pwned",
    "_.LINE\n0,0\n10,10\n\nAPPLOAD evil.lsp",
    '_-LAYER _M "unterminated\nSHELL calc"',
    '_-LAYER _M "unterminated',
    "_.ZOOM _E\nUNKNOWN_CUSTOM_CMD",
    "NOT_A_SAFE_COMMAND",
  ];

  for (const payload of maliciousPayloads) {
    await assert.rejects(
      bridge.sendCommand(payload, { allowUnbound: true }),
      /INVALID_ARGUMENT/,
      `expected rejection for payload: ${JSON.stringify(payload)}`,
    );
  }
  assert.equal(callCount, 0, "runner must never be invoked for rejected commands");
});

test("AutoCadComBridge permits safe drafting commands, multi-step geometry, cancel sequences, and opt-in extra commands", async () => {
  const sent: string[] = [];
  const bridge = new AutoCadComBridge(async (script) => {
    const req = requestFromScript(script);
    sent.push(String(req.params.command));
    return JSON.stringify({
      command: req.params.command,
      documentName: "demo.dwg",
      documentPath: "C:/demo.dwg",
      state: "submitted",
      commandActive: 0,
      isQuiescent: true,
    });
  });

  const safePayloads = [
    "_.ZOOM _E ",
    "_.REGEN",
    "_.LINE\n0,0\n10,10\n\n",
    "_.CIRCLE 0,0 10",
    "_.PLINE 0,0 10,0 10,10 _C\r\n_.ZOOM _E\n",
    "^C^C",
    "\u0003\u0003",
    "^C^C_.ZOOM _E ",
    "_.LINE 0,0 '_.ZOOM _E 10,10\n\n",
    "_-PURGE _ALL * _N\n_.AUDIT _Y\n",
  ];

  for (const cmd of safePayloads) {
    await bridge.sendCommand(cmd, { allowUnbound: true });
  }
  assert.deepEqual(sent, safePayloads);

  // Explicit opt-in environment variable allows custom commands while still blocking dangerous ones
  const prev = process.env.CAD_MCP_AUTOCAD_EXTRA_COMMANDS;
  try {
    process.env.CAD_MCP_AUTOCAD_EXTRA_COMMANDS = "MY_CUSTOM_DRAFT, SHELL, APPLOAD";
    assert.doesNotThrow(() => validateAutoCadCommand("_.MY_CUSTOM_DRAFT 0,0"));
    assert.throws(() => validateAutoCadCommand("_.SHELL echo no"), /INVALID_ARGUMENT/);
    assert.throws(() => validateAutoCadCommand("APPLOAD evil.lsp"), /INVALID_ARGUMENT/);
  } finally {
    if (prev === undefined) delete process.env.CAD_MCP_AUTOCAD_EXTRA_COMMANDS;
    else process.env.CAD_MCP_AUTOCAD_EXTRA_COMMANDS = prev;
  }

  // Defense-in-depth guard is embedded in generated PowerShell script
  const script = buildAutoCadScript({ action: "command", params: { command: "_.REGEN" }, target: null });
  assert.ok(script.includes("function Assert-SafeAutoCadCommand"), "PowerShell script must contain defense-in-depth command guard");
  assert.ok(script.includes("Assert-SafeAutoCadCommand $txt"), "command branch must invoke Assert-SafeAutoCadCommand before SendCommand");
});

type ComPropertyCounts = { Layer: number; ObjectName: number; Handle: number; total: number };
type MockComEntity = {
  readonly Layer: string;
  readonly ObjectName: string;
  readonly Handle: string;
  readonly reads: ComPropertyCounts;
};

function createCountingMockEntity(handle: string, objectName: string, layer: string): MockComEntity {
  const reads: ComPropertyCounts = { Layer: 0, ObjectName: 0, Handle: 0, total: 0 };
  return {
    get Layer() {
      reads.Layer += 1;
      reads.total += 1;
      return layer;
    },
    get ObjectName() {
      reads.ObjectName += 1;
      reads.total += 1;
      return objectName;
    },
    get Handle() {
      reads.Handle += 1;
      reads.total += 1;
      return handle;
    },
    reads,
  };
}

function extractEntitiesSwitchBlock(script: string): string {
  const start = script.indexOf("      'entities' {");
  assert.ok(start >= 0, "generated script must contain an 'entities' switch branch");
  const end = script.indexOf("      'variables' {", start);
  assert.ok(end > start, "generated script must terminate 'entities' before 'variables'");
  return script.slice(start, end);
}

/**
 * Evaluates the generated PowerShell `'entities'` switch branch against mock COM entity
 * objects with getter spies so every `$e.<Prop>` access in the generated script is counted.
 */
function executeGeneratedEntitiesBranch(
  script: string,
  modelSpace: MockComEntity[],
): Array<{ handle: string; objectName: string; layer: string }> {
  const req = requestFromScript(script);
  assert.equal(req.action, "entities");
  const block = extractEntitiesSwitchBlock(script);

  const vars: Record<string, unknown> = {
    params: req.params,
    doc: { ModelSpace: modelSpace },
  };
  const items: Array<{ handle: string; objectName: string; layer: string }> = [];

  const psTruthy = (val: unknown): boolean => {
    if (val === null || val === undefined || val === false || val === 0 || val === "") return false;
    return true;
  };

  const evalExpr = (raw: string): unknown => {
    const expr = raw.trim();
    if (expr.startsWith("[string]")) {
      const inner = evalExpr(expr.slice("[string]".length));
      return inner === null || inner === undefined ? "" : String(inner);
    }
    if (expr.startsWith("[int]")) {
      return Number.parseInt(String(evalExpr(expr.slice("[int]".length))), 10);
    }
    const propMatch = expr.match(/^\$([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/);
    if (propMatch) {
      const target = vars[propMatch[1]] as Record<string, unknown> | undefined;
      return target ? target[propMatch[2]] : undefined;
    }
    const varMatch = expr.match(/^\$([A-Za-z_]\w*)$/);
    if (varMatch) return vars[varMatch[1]];
    if (/^-?\d+$/.test(expr)) return Number.parseInt(expr, 10);
    throw new Error(`Unsupported PowerShell expression in test evaluator: ${expr}`);
  };

  const evalCond = (raw: string): boolean => {
    const cond = raw.trim();
    const andParts = cond.split(/\s+-and\s+/);
    if (andParts.length > 1) return andParts.every((part) => evalCond(part));
    if (cond.startsWith("-not ")) return !evalCond(cond.slice(5));
    const neMatch = cond.match(/^(.+?)\s+-ne\s+(.+)$/);
    if (neMatch) {
      return String(evalExpr(neMatch[1])).toLowerCase() !== String(evalExpr(neMatch[2])).toLowerCase();
    }
    const gtMatch = cond.match(/^(.+?)\s+-gt\s+(.+)$/);
    if (gtMatch) return Number(evalExpr(gtMatch[1])) > Number(evalExpr(gtMatch[2]));
    const geMatch = cond.match(/^(.+?)\s+-ge\s+(.+)$/);
    if (geMatch) return Number(evalExpr(geMatch[1])) >= Number(evalExpr(geMatch[2]));
    return psTruthy(evalExpr(cond));
  };

  const lines = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  // Pre-loop assignments ($filterLayer, $filterObjName, $limit)
  const foreachIdx = lines.findIndex((l) => l.startsWith("foreach ($e in $doc.ModelSpace)"));
  assert.ok(foreachIdx >= 0, "'entities' branch must iterate $doc.ModelSpace");
  for (let i = 1; i < foreachIdx; i += 1) {
    const line = lines[i]!;
    if (line.startsWith("$items =") || line.startsWith("if ($limit -gt 0)")) continue;
    const assign = line.match(/^\$([A-Za-z_]\w*)\s*=\s*(.+)$/);
    if (assign) vars[assign[1]] = evalExpr(assign[2]);
  }
  if (lines.some((l) => l.startsWith("if ($limit -gt 0)")) && !evalCond("$limit -gt 0")) {
    return items;
  }

  // Extract body statements of `foreach ($e in $doc.ModelSpace) { ... }`
  const bodyLines: string[] = [];
  let depth = 1;
  for (let i = foreachIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    for (const ch of line) {
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
    }
    if (depth === 0) break;
    bodyLines.push(line);
  }

  const runBody = (): "continue" | "break" | "ok" => {
    let i = 0;
    while (i < bodyLines.length) {
      const line = bodyLines[i]!;
      // Single-line `if (<cond>) { <stmt> }`
      const singleIf = line.match(/^if \((.+)\)\s*\{\s*(.+?)\s*\}$/);
      if (singleIf) {
        if (evalCond(singleIf[1])) {
          const stmt = singleIf[2].trim();
          if (stmt === "continue") return "continue";
          if (stmt === "break") return "break";
          const assign = stmt.match(/^\$([A-Za-z_]\w*)\s*=\s*(.+)$/);
          if (!assign) throw new Error(`Unsupported inline statement: ${stmt}`);
          vars[assign[1]] = evalExpr(assign[2]);
        }
        i += 1;
        continue;
      }
      // Multi-line `if (<cond>) { ... }`
      const blockIf = line.match(/^if \((.+)\)\s*\{$/);
      if (blockIf) {
        const inner: string[] = [];
        i += 1;
        while (i < bodyLines.length && bodyLines[i] !== "}") {
          inner.push(bodyLines[i]!);
          i += 1;
        }
        i += 1; // skip closing '}'
        if (evalCond(blockIf[1])) {
          for (const stmt of inner) {
            const innerIf = stmt.match(/^if \((.+)\)\s*\{\s*(continue|break)\s*\}$/);
            if (innerIf) {
              if (evalCond(innerIf[1])) return innerIf[2] as "continue" | "break";
              continue;
            }
            const assign = stmt.match(/^\$([A-Za-z_]\w*)\s*=\s*(.+)$/);
            if (!assign) throw new Error(`Unsupported block statement: ${stmt}`);
            vars[assign[1]] = evalExpr(assign[2]);
          }
        }
        continue;
      }
      // `$items.Add([pscustomobject]@{ handle = ...; objectName = ...; layer = ... })`
      const addMatch = line.match(/^\$items\.Add\(\[pscustomobject\]@\{\s*handle\s*=\s*([^;]+);\s*objectName\s*=\s*([^;]+);\s*layer\s*=\s*([^}]+)\}\)$/);
      if (addMatch) {
        items.push({
          handle: String(evalExpr(addMatch[1])),
          objectName: String(evalExpr(addMatch[2])),
          layer: String(evalExpr(addMatch[3])),
        });
        vars.items = { Count: items.length };
        i += 1;
        continue;
      }
      throw new Error(`Unsupported statement in 'entities' loop: ${line}`);
    }
    return "ok";
  };

  for (const entity of modelSpace) {
    vars.e = entity;
    vars.items = { Count: items.length };
    const signal = runBody();
    if (signal === "break") break;
  }
  return items;
}

test("listModelSpaceEntities avoids redundant COM property reads across filter and limit combinations", async () => {
  // Both one-shot and persistent worker scripts must share the exact same optimized 'entities' branch
  const oneShotEntities = extractEntitiesSwitchBlock(
    buildAutoCadScript({ action: "entities", params: { limit: 10 }, target: null }),
  );
  const workerEntities = extractEntitiesSwitchBlock(buildAutoCadWorkerScript());
  assert.equal(workerEntities, oneShotEntities, "worker and one-shot scripts must share the same 'entities' logic");

  const dataset: Array<[handle: string, objectName: string, layer: string]> = [
    ["10", "AcDbLine", "0"],
    ["11", "AcDbCircle", "Walls"],
    ["12", "AcDbLine", "Walls"],
    ["13", "AcDbPolyline", "Doors"],
    ["14", "AcDbLine", "walls"], // different case to verify case-insensitive matching & casing preservation
    ["15", "AcDbLine", "Walls"],
  ];

  const runCase = async (filter: { limit?: number; layer?: string; objectName?: string }) => {
    const mocks = dataset.map(([h, o, l]) => createCountingMockEntity(h, o, l));
    const bridge = new AutoCadComBridge(async (script) =>
      JSON.stringify(executeGeneratedEntitiesBranch(script, mocks)),
    );
    const entities = await bridge.listModelSpaceEntities(filter);
    const totals = mocks.reduce(
      (acc, m) => ({
        Layer: acc.Layer + m.reads.Layer,
        ObjectName: acc.ObjectName + m.reads.ObjectName,
        Handle: acc.Handle + m.reads.Handle,
        total: acc.total + m.reads.total,
      }),
      { Layer: 0, ObjectName: 0, Handle: 0, total: 0 },
    );
    return { entities, mocks, totals };
  };

  // 1. Both layer + objectName filter: matched entities read 3 properties (not 5); unmatched short-circuit
  {
    const { entities, mocks, totals } = await runCase({ layer: "Walls", objectName: "AcDbLine" });
    assert.deepEqual(entities, [
      { handle: "12", objectName: "AcDbLine", layer: "Walls" },
      { handle: "14", objectName: "AcDbLine", layer: "walls" },
      { handle: "15", objectName: "AcDbLine", layer: "Walls" },
    ]);
    // Entity 10 (wrong layer): 1 Layer, 0 ObjectName, 0 Handle
    assert.deepEqual(mocks[0]!.reads, { Layer: 1, ObjectName: 0, Handle: 0, total: 1 });
    // Entity 11 (right layer, wrong objectName): 1 Layer, 1 ObjectName, 0 Handle
    assert.deepEqual(mocks[1]!.reads, { Layer: 1, ObjectName: 1, Handle: 0, total: 2 });
    // Entity 12 (matched): 1 Layer, 1 ObjectName, 1 Handle (no redundant re-reads)
    assert.deepEqual(mocks[2]!.reads, { Layer: 1, ObjectName: 1, Handle: 1, total: 3 });
    // Entity 13 (wrong layer): 1 Layer, 0 ObjectName, 0 Handle
    assert.deepEqual(mocks[3]!.reads, { Layer: 1, ObjectName: 0, Handle: 0, total: 1 });
    // Entities 14 & 15 (matched): 3 reads each
    assert.deepEqual(mocks[4]!.reads, { Layer: 1, ObjectName: 1, Handle: 1, total: 3 });
    assert.deepEqual(mocks[5]!.reads, { Layer: 1, ObjectName: 1, Handle: 1, total: 3 });
    assert.deepEqual(totals, { Layer: 6, ObjectName: 4, Handle: 3, total: 13 });
  }

  // 2. Both filters + limit=1: stops immediately after first match; later entities have 0 COM reads
  {
    const { entities, mocks, totals } = await runCase({ layer: "Walls", objectName: "AcDbLine", limit: 1 });
    assert.deepEqual(entities, [{ handle: "12", objectName: "AcDbLine", layer: "Walls" }]);
    assert.deepEqual(mocks[0]!.reads, { Layer: 1, ObjectName: 0, Handle: 0, total: 1 });
    assert.deepEqual(mocks[1]!.reads, { Layer: 1, ObjectName: 1, Handle: 0, total: 2 });
    assert.deepEqual(mocks[2]!.reads, { Layer: 1, ObjectName: 1, Handle: 1, total: 3 });
    assert.deepEqual(mocks[3]!.reads, { Layer: 0, ObjectName: 0, Handle: 0, total: 0 });
    assert.deepEqual(mocks[4]!.reads, { Layer: 0, ObjectName: 0, Handle: 0, total: 0 });
    assert.deepEqual(mocks[5]!.reads, { Layer: 0, ObjectName: 0, Handle: 0, total: 0 });
    assert.deepEqual(totals, { Layer: 3, ObjectName: 2, Handle: 1, total: 6 });
  }

  // 3. Layer-only filter (including default layer "0"): matched reads 3 (not 4), unmatched reads 1
  {
    const { entities, mocks, totals } = await runCase({ layer: "0" });
    assert.deepEqual(entities, [{ handle: "10", objectName: "AcDbLine", layer: "0" }]);
    assert.deepEqual(mocks[0]!.reads, { Layer: 1, ObjectName: 1, Handle: 1, total: 3 });
    for (let i = 1; i < mocks.length; i += 1) {
      assert.deepEqual(mocks[i]!.reads, { Layer: 1, ObjectName: 0, Handle: 0, total: 1 });
    }
    assert.deepEqual(totals, { Layer: 6, ObjectName: 1, Handle: 1, total: 8 });
  }

  // 4. ObjectName-only filter: matched reads 3 (not 4), unmatched reads ONLY ObjectName (1)
  {
    const { entities, mocks, totals } = await runCase({ objectName: "AcDbCircle" });
    assert.deepEqual(entities, [{ handle: "11", objectName: "AcDbCircle", layer: "Walls" }]);
    assert.deepEqual(mocks[0]!.reads, { Layer: 0, ObjectName: 1, Handle: 0, total: 1 });
    assert.deepEqual(mocks[1]!.reads, { Layer: 1, ObjectName: 1, Handle: 1, total: 3 });
    for (let i = 2; i < mocks.length; i += 1) {
      assert.deepEqual(mocks[i]!.reads, { Layer: 0, ObjectName: 1, Handle: 0, total: 1 });
    }
    assert.deepEqual(totals, { Layer: 1, ObjectName: 6, Handle: 1, total: 8 });
  }

  // 5. Unfiltered with limit=2: preserves stable order and reads 3 properties per returned entity only
  {
    const { entities, mocks, totals } = await runCase({ limit: 2 });
    assert.deepEqual(entities, [
      { handle: "10", objectName: "AcDbLine", layer: "0" },
      { handle: "11", objectName: "AcDbCircle", layer: "Walls" },
    ]);
    assert.deepEqual(mocks[0]!.reads, { Layer: 1, ObjectName: 1, Handle: 1, total: 3 });
    assert.deepEqual(mocks[1]!.reads, { Layer: 1, ObjectName: 1, Handle: 1, total: 3 });
    for (let i = 2; i < mocks.length; i += 1) {
      assert.deepEqual(mocks[i]!.reads, { Layer: 0, ObjectName: 0, Handle: 0, total: 0 });
    }
    assert.deepEqual(totals, { Layer: 2, ObjectName: 2, Handle: 2, total: 6 });
  }

  // 6. Zero matches: never reads ObjectName or Handle when layer mismatches
  {
    const { entities, totals } = await runCase({ layer: "NonExistent" });
    assert.deepEqual(entities, []);
    assert.deepEqual(totals, { Layer: 6, ObjectName: 0, Handle: 0, total: 6 });
  }
});
