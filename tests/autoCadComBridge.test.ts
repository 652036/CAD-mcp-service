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

test("AutoCadComBridge preserves quotes and newlines in command parameters without PowerShell interpolation", async () => {
  const command = '_.ZOOM "_E"\r\n_.LINE "0,0" "10,10"\n';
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

test("AutoCadComBridge rejects space-chained non-allowlisted commands while preserving valid drafting arguments", async () => {
  let callCount = 0;
  const sent: string[] = [];
  const bridge = new AutoCadComBridge(async (script) => {
    callCount += 1;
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

  const spaceChainedRejects = [
    "REGEN WEBLOAD",
    "REGEN SAVEAS",
    "REGEN _WEBLOAD",
    "REGEN -SAVEAS",
    "_.ZOOM _E WEBLOAD",
    "_.LINE 0,0 10,10  SAVEAS",
    "_.ZOOM _E UNKNOWN_CMD",
    "_.ZOOM _E _UNKNOWN_CMD",
    "_.ZOOM _E -UNKNOWN_CMD",
    "_.ZOOM _E .OPEN",
    "_.ZOOM _E 'PLOT",
    "REDRAW _ALL",
    "REDO _N",
    "QSAVE WBLOCK",
    "MSPACE DXFOUT",
    "PSPACE FILEDIA",
    "_.REGEN LEGACYCODESEARCH",
    "_.REDRAW CMDDIA",
    "_.LINE 0,0 2x",
    "_.ZOOM _E .5XP",
    "_.ZOOM 2x .5XP",
    "_.ZOOM _Scale _Scale 2x",
    "_.ZOOM _Scale 2x .5XP",
    "_.SCALE 2x",
    "_.ZOOM _Scale;2x",
  ];

  for (const payload of spaceChainedRejects) {
    await assert.rejects(
      bridge.sendCommand(payload, { allowUnbound: true }),
      /INVALID_ARGUMENT/,
      `expected rejection for space-chained payload: ${JSON.stringify(payload)}`,
    );
  }
  assert.equal(callCount, 0, "runner must never be invoked for rejected space-chained commands");

  // Newly blocked commands must remain blocked even when listed in CAD_MCP_AUTOCAD_EXTRA_COMMANDS
  const newlyBlocked = [
    "WEBLOAD", "SAVEAS", "WBLOCK", "DXFOUT", "OPEN", "PLOT",
    "LEGACYCODESEARCH", "FILEDIA", "CMDDIA",
  ];
  const prev = process.env.CAD_MCP_AUTOCAD_EXTRA_COMMANDS;
  try {
    process.env.CAD_MCP_AUTOCAD_EXTRA_COMMANDS = newlyBlocked.join(",");
    for (const cmd of newlyBlocked) {
      assert.ok(BLOCKED_AUTOCAD_COMMANDS.has(cmd), `${cmd} must be in BLOCKED_AUTOCAD_COMMANDS`);
      assert.throws(() => validateAutoCadCommand(cmd), /INVALID_ARGUMENT/);
      assert.throws(() => validateAutoCadCommand(`REGEN ${cmd}`), /INVALID_ARGUMENT/);
      assert.throws(() => validateAutoCadCommand(`_.ZOOM _E _${cmd}`), /INVALID_ARGUMENT/);
      assert.throws(() => validateAutoCadCommand(`_.ZOOM _E -${cmd}`), /INVALID_ARGUMENT/);
    }
  } finally {
    if (prev === undefined) delete process.env.CAD_MCP_AUTOCAD_EXTRA_COMMANDS;
    else process.env.CAD_MCP_AUTOCAD_EXTRA_COMMANDS = prev;
  }

  // Valid unquoted drafting arguments, safe quoted tokens, negative coordinates/numbers, prompt options, and chained allowlisted commands must pass
  const validPayloads = [
    '_.ZOOM "_E"',
    '_.CIRCLE "0,0" "10"',
    "_.LINE -10,5 20,-30",
    "_.CIRCLE 0,0 -45",
    "_.CIRCLE @ 10",
    "_.CIRCLE _2P 0,0 10,0",
    "_.REGEN _.ZOOM _E",
    "_.ZOOM 2x",
    "Z .5XP",
    "_.ZOOM _Scale 2x",
    "Z _S .5XP",
    "ZOOM SCALE 0.75x",
    "ZOOM _E Z 2x",
    "_.LINE 0,0 '_.ZOOM 2x 10,10",
    "_-PURGE _ALL * _N\n_.AUDIT _Y\n",
  ];
  for (const cmd of validPayloads) {
    await bridge.sendCommand(cmd, { allowUnbound: true });
  }
  assert.deepEqual(sent, validPayloads);

  // PowerShell defense-in-depth guard mirrors expanded blocklist and token-level allowlist
  const script = buildAutoCadScript({ action: "command", params: { command: "_.REGEN" }, target: null });
  for (const cmd of newlyBlocked) {
    assert.ok(script.includes(`'${cmd}'`), `PowerShell guard must block ${cmd}`);
  }
  assert.ok(script.includes("$allowed = New-Object"), "PowerShell guard must enforce command allowlist");
  assert.ok(script.includes("$zeroArg = New-Object"), "PowerShell guard must track zero-argument commands");
  assert.ok(script.includes("$safeOpts = New-Object"), "PowerShell guard must validate prompt options");
});

test("one-shot and worker scripts share the ModelSpace entities dispatch", () => {
  function entitiesDispatch(script: string): string {
    const start = script.indexOf("      'entities' {");
    const end = script.indexOf("      'variables' {", start);
    assert.ok(start >= 0 && end > start, "generated script must contain the entities dispatch");
    return script.slice(start, end);
  }

  const oneShot = buildAutoCadScript({ action: "entities", params: { limit: 1 }, target: null });
  assert.equal(entitiesDispatch(buildAutoCadWorkerScript()), entitiesDispatch(oneShot));
});

test("AutoCadComBridge rejects quoted AutoLISP markers, quoted blocked commands, empty/whitespace quotes, and quoted whitespace-delimited tokens", async () => {
  let callCount = 0;
  const bridge = new AutoCadComBridge(async () => {
    callCount += 1;
    return JSON.stringify({ command: "", documentName: "demo.dwg", documentPath: "C:/demo.dwg", state: "submitted", commandActive: 0, isQuiescent: true });
  });

  const quotedMaliciousPayloads = [
    'ZOOM E " (marker) "',
    'ZOOM E "(princ 1)"',
    'ZOOM E " SETVAR "',
    'ZOOM E "SETVAR"',
    'ZOOM E "_SHELL"',
    'ZOOM E ";SHELL"',
    'ZOOM E "foo;bar"',
    'ZOOM E "^C^CSHELL"',
    'ZOOM E "^c^cSHELL"',
    'ZOOM E ""',
    'ZOOM E "   "',
    'ZOOM E "\t"',
    'ZOOM E "\x07"',
    'ZOOM E "UNKNOWN_CMD"',
    '_-LAYER _M "MyLayer"',
    '_.TEXT 0,0 2.5 0 "Hello World"',
    '_-LAYER _M "中文 \'quoted\' $(Write-Output injected)" \r\n_.ZOOM _E\n',
  ];

  for (const payload of quotedMaliciousPayloads) {
    assert.throws(
      () => validateAutoCadCommand(payload),
      /INVALID_ARGUMENT/,
      `validateAutoCadCommand must reject quoted payload: ${JSON.stringify(payload)}`,
    );
    await assert.rejects(
      bridge.sendCommand(payload, { allowUnbound: true }),
      /INVALID_ARGUMENT/,
      `sendCommand must reject quoted payload: ${JSON.stringify(payload)}`,
    );
  }
  assert.equal(callCount, 0, "runner must never be invoked for rejected quoted payloads");

  // PowerShell defense-in-depth guard must mirror quoted-token restrictions with no bypass
  const script = buildAutoCadScript({ action: "command", params: { command: "_.REGEN" }, target: null });
  assert.ok(!script.includes("if ($tok.kind -eq 'quoted') { continue }"), "PowerShell guard must not skip quoted tokens");
  assert.ok(script.includes("Whitespace is not permitted inside quoted AutoCAD command arguments."), "PowerShell guard must reject whitespace inside quotes");
  assert.ok(script.includes("AutoLISP expressions are not permitted inside quoted AutoCAD command arguments."), "PowerShell guard must reject parentheses inside quotes");
  assert.ok(script.includes("Command separators are not permitted inside quoted AutoCAD command arguments."), "PowerShell guard must reject semicolons inside quotes");
  assert.ok(script.includes("Empty double-quoted strings are not permitted in AutoCAD commands."), "PowerShell guard must reject empty quotes");
  assert.ok(script.includes("Cancel sequences (^C) are not permitted inside quoted AutoCAD command arguments."), "PowerShell guard must reject ^C inside quotes");
});
