import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { AutoCadComBridge, PersistentPowerShellWorker } from "../src/integrations/AutoCadComBridge.js";
import { buildAutoCadScript, buildAutoCadWorkerScript } from "../src/integrations/autoCadScript.js";

const windowsOnly = { skip: process.platform !== "win32", timeout: 30_000 };

function makeNodeWorkerScript(mode: "normal" | "timeout-first" | "crash-first" | "chunked-utf8" = "normal"): string {
  return `
const readline = require("node:readline");
const fs = require("node:fs");
const markerFile = process.env.CAD_TEST_MARKER_FILE;
if (markerFile) fs.appendFileSync(markerFile, "INIT:" + process.pid + "\\n", "utf8");
const mode = ${JSON.stringify(mode)};
let callIndex = 0;

function makeStatus(target) {
  return {
    connected: true,
    visible: true,
    caption: "AutoCAD 2025",
    version: "25.0",
    windowHandle: "70001",
    processId: process.pid,
    processStartTime: "2026-09-12T10:00:00.0000000Z",
    documentWindowHandle: "90001",
    documentCount: 1,
    hasDocument: true,
    documentName: "设计图.dwg",
    documentPath: "C:/cad/设计图.dwg",
    activeDocumentName: "设计图.dwg",
    activeLayer: "0",
    layerCount: 2,
    modelSpaceCount: 10,
    isQuiescent: true,
    commandActive: 0,
    bound: target !== null,
  };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  callIndex += 1;
  const req = JSON.parse(Buffer.from(trimmed, "base64").toString("utf8"));

  if (mode === "timeout-first" && process.env.CAD_TEST_FAIL_THIS_WORKER === "1") {
    // Simulate a hung COM modal dialog: never reply
    return;
  }
  if (mode === "crash-first" && process.env.CAD_TEST_FAIL_THIS_WORKER === "1") {
    process.stderr.write("Simulated fatal COM worker crash\\n");
    process.exit(42);
  }

  let response;
  if (req.action === "status" || req.action === "attach") {
    response = makeStatus(req.target);
  } else if (req.action === "layers") {
    response = [
      { name: "0", frozen: false, on: true, locked: false, color: 7 },
      { name: "地块图层", frozen: false, on: true, locked: false, color: 3 },
    ];
  } else if (req.action === "variables") {
    response = {};
    for (const name of req.params.names || []) {
      response[name] = name === "CLAYER" ? "地块图层" : 0;
    }
  } else {
    response = { ok: true, action: req.action, callIndex };
  }

  const encoded = Buffer.from(JSON.stringify(response) + "\\n", "utf8");
  if (mode === "chunked-utf8") {
    // Split right through a multi-byte UTF-8 character to verify Buffer framing
    const mid = Math.floor(encoded.length / 2);
    process.stdout.write(encoded.subarray(0, mid));
    setTimeout(() => process.stdout.write(encoded.subarray(mid)), 10);
  } else {
    process.stdout.write(encoded);
  }
});
`;
}

function createMockWorkerLauncher(options: {
  mode?: "normal" | "timeout-first" | "crash-first" | "chunked-utf8";
  failOnlyFirstWorker?: boolean;
} = {}) {
  const spawnedDirs: string[] = [];
  const spawnedChildren: ChildProcess[] = [];
  let spawnCount = 0;

  const spawnProcess = (scriptFile: string): ChildProcess => {
    spawnCount += 1;
    spawnedDirs.push(path.dirname(scriptFile));
    const failThis = Boolean(options.failOnlyFirstWorker && spawnCount === 1);
    const child = spawn(process.execPath, ["-e", makeNodeWorkerScript(options.mode ?? "normal")], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        CAD_TEST_FAIL_THIS_WORKER: failThis ? "1" : "0",
      },
    });
    spawnedChildren.push(child);
    return child;
  };

  return {
    spawnProcess,
    get spawnCount() { return spawnCount; },
    spawnedDirs,
    spawnedChildren,
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(predicate(), `Condition was not met within ${timeoutMs}ms`);
}

test("buildAutoCadWorkerScript compiles Add-Type once outside loop, caches ProgIDs with refresh, and isolates stdout", () => {
  const workerScript = buildAutoCadWorkerScript();
  const oneShotScript = buildAutoCadScript({ action: "status", params: {}, target: null });

  const addTypeIdx = workerScript.indexOf("Add-Type -TypeDefinition");
  const loopIdx = workerScript.indexOf("while ($null -ne ($line = [Console]::In.ReadLine()))");
  assert.ok(addTypeIdx > 0, "worker script must compile CadMcpWindow via Add-Type");
  assert.ok(loopIdx > addTypeIdx, "Add-Type compilation must run once before the request loop");
  assert.equal(workerScript.split("Add-Type -TypeDefinition").length, 2, "Add-Type must appear only once");

  assert.ok(workerScript.includes("$script:cachedAutoCadProgIds"), "worker must cache Registry ProgIDs");
  assert.ok(workerScript.includes("Get-RegisteredAutoCadProgIds -ForceRefresh"), "worker must refresh Registry cache on zero apps");
  assert.ok(workerScript.includes("$script:boundAppCache = $null"), "worker must initialize script-scoped boundAppCache");
  assert.ok(workerScript.includes("$script:boundDocCache = $null"), "worker must initialize script-scoped boundDocCache");
  assert.ok(workerScript.indexOf("$script:boundAppCache = $null") < loopIdx, "boundAppCache must be initialized before the request loop");
  assert.ok(workerScript.indexOf("$script:boundDocCache = $null") < loopIdx, "boundDocCache must be initialized before the request loop");
  assert.ok(workerScript.includes("*>$null"), "worker must redirect extraneous PowerShell output away from stdout");
  assert.ok(workerScript.includes("[Console]::Out.WriteLine($script:responseJson)"), "worker must write protocol frame to Console.Out");
  assert.ok(workerScript.includes("[Console]::Out.Flush()"), "worker must flush stdout immediately");
  assert.equal(oneShotScript.split("  $apps = Get-AutoCadApps").length, 2, "one-shot script keeps single compatibility marker");
  assert.equal(workerScript.split("  $apps = Get-AutoCadApps").length, 2, "worker script keeps single compatibility marker");
  for (const script of [workerScript, oneShotScript]) {
    assert.ok(script.includes("function Assert-SafeAutoCadCommand($raw)"));
    assert.ok(script.includes("Assert-SafeAutoCadCommand $txt"));
    assert.ok(script.includes("function Resolve-BoundAppFromCache($target)"));
    assert.ok(script.includes("function Resolve-BoundDocFromCache($windowHandle, $target)"));
    assert.ok(script.includes("function Test-DocumentParamMatchesBound($app, $doc, $docParam)"));
    assert.ok(script.includes("if ($null -ne $target -and $request.action -ne 'documents')"));
    const seenIdx = script.indexOf("if ($seen.ContainsKey($fmt)) { return }");
    const getWinIdCallIdx = script.indexOf("$id = Get-WindowIdentity $cand $h64 $fmt");
    const visibleProbeIdx = script.indexOf("try { $null = $cand.Visible }");
    assert.ok(seenIdx > 0 && getWinIdCallIdx > seenIdx && visibleProbeIdx > getWinIdCallIdx, "Find-AutoCadAppsWithRegistry must deduplicate by HWND before Get-WindowIdentity and Visible probe");
  }
});

test("cached AutoCAD window ownership is verified before tolerating a busy COM handle", () => {
  const script = buildAutoCadWorkerScript();
  const appResolver = script.slice(script.indexOf("function Resolve-BoundAppFromCache"), script.indexOf("function Resolve-BoundDocFromCache"));
  const ownerCheck = appResolver.indexOf("GetWindowThreadProcessId([IntPtr]$cachedId.rawWindowHandle");
  const startTimeCheck = appResolver.indexOf("$owner.StartTime.ToUniversalTime()");
  const busyComProbe = appResolver.indexOf("$cachedApp.HWND");
  assert.ok(ownerCheck >= 0 && startTimeCheck > ownerCheck && busyComProbe > startTimeCheck);
  assert.match(appResolver, /\$ownerId -eq 0 -or \[int\]\$ownerId -ne \[int\]\$target\.processId/);
});

test("regression: 10 sequential calls reuse a single persistent worker process and preserve FIFO binding order", async () => {
  const launcher = createMockWorkerLauncher({ mode: "normal" });
  const bridge = new AutoCadComBridge(undefined, {
    platform: "win32",
    idleTimeoutMs: 0,
    spawnProcess: launcher.spawnProcess,
  });

  try {
    const pids = new Set<number>();
    const attached = await bridge.attach();
    pids.add(attached.processId);

    for (let i = 0; i < 3; i += 1) {
      const s = await bridge.getStatus();
      assert.equal(s.bound, true);
      pids.add(s.processId);

      const layers = await bridge.listLayers(50);
      assert.equal(layers.length, 2);
      assert.equal(layers[1]?.name, "地块图层");

      const vars = await bridge.getVariables(["CLAYER", "CMDACTIVE"]);
      assert.equal(vars.CLAYER, "地块图层");
      assert.equal(vars.CMDACTIVE, 0);
    }

    assert.equal(launcher.spawnCount, 1, "10 sequential calls must spawn the worker exactly once");
    assert.equal(pids.size, 1, "all status calls must execute inside the same worker PID");
  } finally {
    await bridge.dispose();
  }

  for (const dir of launcher.spawnedDirs) {
    assert.equal(existsSync(dir), false, `temp dir should be removed on dispose: ${dir}`);
  }
});

test("chunked multi-byte UTF-8 responses decode cleanly without corruption", async () => {
  const launcher = createMockWorkerLauncher({ mode: "chunked-utf8" });
  const bridge = new AutoCadComBridge(undefined, {
    platform: "win32",
    idleTimeoutMs: 0,
    spawnProcess: launcher.spawnProcess,
  });

  try {
    const s = await bridge.getStatus();
    assert.equal(s.documentName, "设计图.dwg");
    const layers = await bridge.listLayers(10);
    assert.equal(layers[1]?.name, "地块图层");
    assert.equal(launcher.spawnCount, 1);
  } finally {
    await bridge.dispose();
  }
});

test("failure recovery: timed-out worker rejects only active call with BRIDGE_TIMEOUT, kills child, cleans temp dir, and recovers on next queued call", async () => {
  const launcher = createMockWorkerLauncher({ mode: "timeout-first", failOnlyFirstWorker: true });
  const bridge = new AutoCadComBridge(undefined, {
    platform: "win32",
    // The first child deliberately never replies. The replacement needs time to start under CI load.
    timeoutMs: 3_000,
    idleTimeoutMs: 0,
    spawnProcess: launcher.spawnProcess,
  });

  try {
    const timedOut = bridge.getStatus();
    const nextQueued = bridge.listLayers(10);

    await assert.rejects(
      timedOut,
      /^Error: BRIDGE_TIMEOUT: AutoCAD did not respond within 45 seconds\. A submitted command may still be running; inspect its result before retrying\.$/,
    );

    const layers = await nextQueued;
    assert.equal(layers.length, 2);
    assert.equal(launcher.spawnCount, 2, "next queued call must start a fresh worker after timeout");

    const firstChild = launcher.spawnedChildren[0]!;
    await waitForCondition(() => firstChild.exitCode !== null || firstChild.signalCode !== null);
    await waitForCondition(() => !existsSync(launcher.spawnedDirs[0]!));
  } finally {
    await bridge.dispose();
  }

  for (const dir of launcher.spawnedDirs) {
    assert.equal(existsSync(dir), false, `temp dir must be cleaned up: ${dir}`);
  }
});

test("failure recovery: crashed worker rejects only active call with POWERSHELL_FAILED, cleans temp dir, and recovers on next queued call", async () => {
  const launcher = createMockWorkerLauncher({ mode: "crash-first", failOnlyFirstWorker: true });
  const bridge = new AutoCadComBridge(undefined, {
    platform: "win32",
    timeoutMs: 5_000,
    idleTimeoutMs: 0,
    spawnProcess: launcher.spawnProcess,
  });

  try {
    const crashed = bridge.getStatus();
    const nextQueued = bridge.getVariables(["CLAYER"]);

    await assert.rejects(crashed, /POWERSHELL_FAILED:.*Simulated fatal COM worker crash/);

    const vars = await nextQueued;
    assert.equal(vars.CLAYER, "地块图层");
    assert.equal(launcher.spawnCount, 2, "next queued call must start a fresh worker after crash");
    await waitForCondition(() => !existsSync(launcher.spawnedDirs[0]!));
  } finally {
    await bridge.dispose();
  }

  for (const dir of launcher.spawnedDirs) {
    assert.equal(existsSync(dir), false, `temp dir must be cleaned up: ${dir}`);
  }
});

test("lifecycle: dispose() closes worker cleanly and removes temp directory", async () => {
  const launcher = createMockWorkerLauncher({ mode: "normal" });
  const worker = new PersistentPowerShellWorker({
    platform: "win32",
    idleTimeoutMs: 0,
    spawnProcess: launcher.spawnProcess,
  });

  const raw = await worker.send({ action: "status", params: {}, target: null });
  assert.equal(JSON.parse(raw).connected, true);
  assert.equal(worker.isRunning, true);
  assert.equal(existsSync(launcher.spawnedDirs[0]!), true);

  await worker.dispose();
  assert.equal(worker.isRunning, false);
  assert.equal(launcher.spawnedChildren[0]!.exitCode, 0);
  assert.equal(existsSync(launcher.spawnedDirs[0]!), false);
});

test("lifecycle: disposing during startup stops the request without launching a child", async () => {
  const launcher = createMockWorkerLauncher({ mode: "normal" });
  const worker = new PersistentPowerShellWorker({ platform: "win32", spawnProcess: launcher.spawnProcess });
  const request = { action: "status", params: {}, target: null };

  const rejected = assert.rejects(worker.send(request), /worker was disposed/);
  await worker.dispose();
  await rejected;

  await assert.rejects(worker.send(request), /worker was disposed/);
  assert.equal(launcher.spawnCount, 0);
  assert.equal(worker.isRunning, false);
});

test("lifecycle: idle timer closes worker cleanly, removes temp directory, and lazily respawns on next call", async () => {
  const launcher = createMockWorkerLauncher({ mode: "normal" });
  const worker = new PersistentPowerShellWorker({
    platform: "win32",
    idleTimeoutMs: 80,
    spawnProcess: launcher.spawnProcess,
  });

  try {
    await worker.send({ action: "status", params: {}, target: null });
    assert.equal(worker.isRunning, true);
    assert.equal(launcher.spawnCount, 1);

    await waitForCondition(() => !worker.isRunning);
    await waitForCondition(() => launcher.spawnedChildren[0]!.exitCode !== null);
    await waitForCondition(() => !existsSync(launcher.spawnedDirs[0]!));

    const secondRaw = await worker.send({ action: "layers", params: { limit: 5 }, target: null });
    assert.equal(JSON.parse(secondRaw).length, 2);
    assert.equal(launcher.spawnCount, 2, "subsequent call after idle expiration must spawn a fresh worker");
  } finally {
    await worker.dispose();
  }

  for (const dir of launcher.spawnedDirs) {
    assert.equal(existsSync(dir), false);
  }
});

test("non-Windows platform rejects immediately with WINDOWS_REQUIRED without spawning", async () => {
  const launcher = createMockWorkerLauncher({ mode: "normal" });
  const bridge = new AutoCadComBridge(undefined, {
    platform: "linux",
    spawnProcess: launcher.spawnProcess,
  });

  await assert.rejects(bridge.getStatus(), /WINDOWS_REQUIRED: AutoCAD COM requires Windows\./);
  assert.equal(launcher.spawnCount, 0);
  await bridge.dispose();
});

test("Windows PowerShell STA worker executes 10 sequential requests with 1 spawn, 1 Add-Type, and isolated stdout", windowsOnly, async () => {
  let spawnCount = 0;
  const fakeDiscovery = String.raw`
  Write-Output "NOISE_ON_STDOUT_MUST_NOT_CORRUPT_PROTOCOL"
  Write-Warning "NOISE_ON_WARNING_STREAM"
  $fakeLayer = [pscustomobject]@{ Name = '地块'; Freeze = $false; LayerOn = $true; Lock = $false; Color = 7 }
  $fakeDoc = [pscustomobject]@{
    Name = 'bench.dwg'; FullName = 'C:\cad\bench.dwg'; HWND = 90001
    Active = $true; ReadOnly = $false; Saved = $true
    ActiveLayer = [pscustomobject]@{ Name = '0' }; Layers = @($fakeLayer); ModelSpace = @()
  }
  $fakeDoc | Add-Member -MemberType ScriptMethod -Name GetVariable -Value {
    param($n)
    if ($n -eq 'CLAYER') { return '地块' }
    return 0
  }
  $fakeApp = [pscustomobject]@{
    Visible = $true; Caption = 'Fake AutoCAD'; Version = '25.0'
    Documents = @($fakeDoc); ActiveDocument = $fakeDoc
  }
  $fakeApp | Add-Member -MemberType ScriptMethod -Name GetAcadState -Value {
    return [pscustomobject]@{ IsQuiescent = $true }
  }
  $apps = @(@{
    app = $fakeApp
    identity = @{ windowHandle = '70001'; processId = $PID; processStartTime = '2026-09-12T10:00:00.0000000Z' }
  })
`;

  const bridge = new AutoCadComBridge(undefined, {
    idleTimeoutMs: 0,
    scriptBuilder: () => {
      const base = buildAutoCadWorkerScript();
      return base.replace("  $apps = Get-AutoCadApps", fakeDiscovery);
    },
    spawnProcess: (scriptFile) => {
      spawnCount += 1;
      return spawn(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", scriptFile],
        { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
      );
    },
  });

  try {
    const pids = new Set<number>();
    for (let i = 0; i < 4; i += 1) {
      const s = await bridge.getStatus();
      assert.equal(s.connected, true);
      assert.equal(s.documentName, "bench.dwg");
      pids.add(s.processId);

      const layers = await bridge.listLayers(10);
      assert.equal(layers.length, 1);
      assert.equal(layers[0]?.name, "地块");

      if (i < 2) {
        const vars = await bridge.getVariables(["CLAYER", "CMDACTIVE"]);
        assert.equal(vars.CLAYER, "地块");
        assert.equal(vars.CMDACTIVE, 0);
      }
    }
    assert.equal(spawnCount, 1);
    assert.equal(pids.size, 1);
  } finally {
    await bridge.dispose();
  }
});

test("Windows PowerShell STA worker caches bound COM handles with zero steady-state discovery, handles invalidation, busy probes, and bypasses", windowsOnly, async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const stateDir = await mkdtemp(path.join(tmpdir(), "cad-mcp-cache-state-"));
  const stateFile = path.join(stateDir, "state.json");
  const writeState = async (state: Record<string, unknown>) => {
    await writeFile(stateFile, JSON.stringify(state), "utf8");
  };
  await writeState({
    closed: false,
    restarted: false,
    docClosed: false,
    docRenamed: false,
    activeDoc: "first",
    busyProbe: false,
    secondWindow: false,
    singleDoc: false,
  });

  const workerHarness = String.raw`
Add-Type -AssemblyName System.Windows.Forms
$script:mockForm1 = New-Object System.Windows.Forms.Form
$script:mockForm1.ShowInTaskbar = $false
$script:mockForm1.WindowState = [System.Windows.Forms.FormWindowState]::Minimized
$script:mockHwnd1 = $script:mockForm1.Handle.ToInt64()
$script:mockForm2 = New-Object System.Windows.Forms.Form
$script:mockForm2.ShowInTaskbar = $false
$script:mockForm2.WindowState = [System.Windows.Forms.FormWindowState]::Minimized
$script:mockHwnd2 = $script:mockForm2.Handle.ToInt64()
$script:realProc = Microsoft.PowerShell.Management\Get-Process -Id $PID
$script:origStartTime = $script:realProc.StartTime
$script:origStartIso = $script:origStartTime.ToUniversalTime().ToString('o')
$script:restartedStartTime = $script:origStartTime.AddMinutes(5)
$script:restartedStartIso = $script:restartedStartTime.ToUniversalTime().ToString('o')
$script:getAppsCalls = 0
$script:findDocCalls = 0
$script:origFindDocument = (Get-Command Find-Document).ScriptBlock
function Get-MockState {
  return (Get-Content -Raw -Path $env:CAD_TEST_STATE_FILE | ConvertFrom-Json)
}
function Get-Process {
  param([int]$Id, [string[]]$Name, [string]$ErrorAction)
  $st = Get-MockState
  if ($Id -eq $PID) {
    if ($st.closed) { throw 'Cannot find a process with the process identifier.' }
    if ($st.restarted) {
      return [pscustomobject]@{ Id = $PID; HasExited = $false; StartTime = $script:restartedStartTime }
    }
  }
  Microsoft.PowerShell.Management\Get-Process @PSBoundParameters
}
function Find-Document($app, $name, $target) {
  $script:findDocCalls += 1
  return (& $script:origFindDocument $app $name $target)
}
$script:mockLayer = [pscustomobject]@{ Name = '0'; Freeze = $false; LayerOn = $true; Lock = $false; Color = 7 }
$script:mockEntity = [pscustomobject]@{ Handle = 'A1'; ObjectName = 'AcDbLine'; Layer = '0' }
$script:mockDoc1 = [pscustomobject]@{
  Active = $true; ReadOnly = $false; Saved = $true
  ActiveLayer = [pscustomobject]@{ Name = '0' }; Layers = @($script:mockLayer); ModelSpace = @($script:mockEntity)
}
$script:mockDoc1 | Add-Member -MemberType ScriptProperty -Name Name -Value {
  $st = Get-MockState
  if ($st.docClosed) { throw 'RPC_E_DISCONNECTED: document closed' }
  if ($st.docRenamed) { return 'renamed.dwg' }
  return 'first.dwg'
}
$script:mockDoc1 | Add-Member -MemberType ScriptProperty -Name FullName -Value {
  $st = Get-MockState
  if ($st.docClosed) { throw 'RPC_E_DISCONNECTED: document closed' }
  if ($st.docRenamed) { return 'C:\cad\renamed.dwg' }
  return 'C:\cad\first.dwg'
}
$script:mockDoc1 | Add-Member -MemberType ScriptProperty -Name HWND -Value {
  $st = Get-MockState
  if ($st.docClosed) { throw 'RPC_E_DISCONNECTED: document closed' }
  return 90001
}
$script:mockDoc2 = [pscustomobject]@{
  Name = 'second.dwg'; FullName = 'C:\cad\second.dwg'; HWND = 90002
  Active = $false; ReadOnly = $false; Saved = $true
  ActiveLayer = [pscustomobject]@{ Name = '0' }; Layers = @(); ModelSpace = @()
}
foreach ($d in @($script:mockDoc1, $script:mockDoc2)) {
  $d | Add-Member -MemberType ScriptMethod -Name Activate -Value { }
  $d | Add-Member -MemberType ScriptMethod -Name SendCommand -Value { param($cmd) }
  $d | Add-Member -MemberType ScriptMethod -Name GetVariable -Value {
    param($n)
    $st = Get-MockState
    if ($st.busyProbe) { throw 'Call was rejected by callee. (Exception from HRESULT: 0x80010001 (RPC_E_CALL_REJECTED))' }
    if ($n -eq 'TEST_GET_APPS_CALLS') { return $script:getAppsCalls }
    if ($n -eq 'TEST_FIND_DOC_CALLS') { return $script:findDocCalls }
    if ($n -eq 'CLAYER') { return '0' }
    return 0
  }
}
$script:mockApp1 = [pscustomobject]@{ Caption = 'AutoCAD 2025'; Version = '25.0' }
$script:mockApp1 | Add-Member -MemberType ScriptProperty -Name HWND -Value {
  $st = Get-MockState
  if ($st.closed) { throw 'RPC_E_DISCONNECTED: AutoCAD closed' }
  if ($st.busyProbe) { throw 'Call was rejected by callee. (Exception from HRESULT: 0x80010001 (RPC_E_CALL_REJECTED))' }
  return $script:mockHwnd1
}
$script:mockApp1 | Add-Member -MemberType ScriptProperty -Name Visible -Value {
  $st = Get-MockState
  if ($st.busyProbe) { throw 'Call was rejected by callee. (Exception from HRESULT: 0x80010001 (RPC_E_CALL_REJECTED))' }
  return $true
} -SecondValue { param($v) }
$script:mockApp1 | Add-Member -MemberType ScriptProperty -Name Documents -Value {
  $st = Get-MockState
  if ($st.docClosed) { return @($script:mockDoc2) }
  if ($st.singleDoc) { return @($script:mockDoc1) }
  return @($script:mockDoc1, $script:mockDoc2)
}
$script:mockApp1 | Add-Member -MemberType ScriptProperty -Name ActiveDocument -Value {
  $st = Get-MockState
  if ($st.docClosed -or $st.activeDoc -eq 'second') { return $script:mockDoc2 }
  return $script:mockDoc1
}
$script:mockApp1 | Add-Member -MemberType ScriptMethod -Name GetAcadState -Value {
  $st = Get-MockState
  if ($st.busyProbe) { throw 'Call was rejected by callee. (Exception from HRESULT: 0x80010001 (RPC_E_CALL_REJECTED))' }
  return [pscustomobject]@{ IsQuiescent = $true }
}
$script:mockApp2 = [pscustomobject]@{
  HWND = $script:mockHwnd2; Visible = $true; Caption = 'AutoCAD 2025 #2'; Version = '25.0'
  Documents = @($script:mockDoc2); ActiveDocument = $script:mockDoc2
}
$script:mockApp2 | Add-Member -MemberType ScriptMethod -Name GetAcadState -Value { return [pscustomobject]@{ IsQuiescent = $true } }
function Get-AutoCadApps {
  $script:getAppsCalls += 1
  $st = Get-MockState
  if ($st.closed) { Fail 'NO_RUNNING_AUTOCAD' 'Open desktop AutoCAD and a drawing first.' }
  $startIso = if ($st.restarted) { $script:restartedStartIso } else { $script:origStartIso }
  $list = New-Object System.Collections.Generic.List[object]
  $list.Add(@{
    app = $script:mockApp1
    identity = @{ windowHandle = (Format-Hwnd $script:mockHwnd1); rawWindowHandle = $script:mockHwnd1; processId = $PID; processStartTime = $startIso }
  })
  if ($st.secondWindow) {
    $list.Add(@{
      app = $script:mockApp2
      identity = @{ windowHandle = (Format-Hwnd $script:mockHwnd2); rawWindowHandle = $script:mockHwnd2; processId = $PID; processStartTime = $startIso }
    })
  }
  return ,$list
}
`;

  const bridge = new AutoCadComBridge(undefined, {
    idleTimeoutMs: 0,
    scriptBuilder: () => {
      const base = buildAutoCadWorkerScript();
      const loopMarker = "while ($null -ne ($line = [Console]::In.ReadLine())) {";
      return base.replace(loopMarker, workerHarness + "\n" + loopMarker);
    },
    spawnProcess: (scriptFile) => spawn(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", scriptFile],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CAD_TEST_STATE_FILE: stateFile } },
    ),
  });

  try {
    // 1. Initial attach populates worker-scoped cache (1 Get-AutoCadApps, 1 Find-Document)
    const attached = await bridge.attach({ document: "first.dwg", activate: false });
    assert.equal(attached.bound, true);
    assert.equal(attached.documentName, "first.dwg");

    const afterAttach = await bridge.getVariables(["TEST_GET_APPS_CALLS", "TEST_FIND_DOC_CALLS"]);
    assert.equal(afterAttach.TEST_GET_APPS_CALLS, 1);
    assert.equal(afterAttach.TEST_FIND_DOC_CALLS, 1);

    // 2. Repeated bound calls across status, layers, entities, variables, command invoke Get-AutoCadApps & Find-Document 0 times
    const status = await bridge.getStatus();
    assert.equal(status.documentName, "first.dwg");
    assert.equal(status.activeDocumentName, "first.dwg");

    const layers = await bridge.listLayers(10);
    assert.equal(layers.length, 1);

    const entities = await bridge.listModelSpaceEntities({ limit: 10 });
    assert.equal(entities.length, 1);

    const cmdFullPath = await bridge.sendCommand("_.REGEN", { document: "C:/cad/first.dwg", waitForIdle: false });
    assert.equal(cmdFullPath.state, "submitted");

    await writeState({ closed: false, restarted: false, docClosed: false, docRenamed: false, activeDoc: "first", busyProbe: false, secondWindow: false, singleDoc: true });
    const cmdSingleDoc = await bridge.sendCommand("_.REGEN", { document: "first.dwg", waitForIdle: false });
    assert.equal(cmdSingleDoc.state, "submitted");

    const steadyStats = await bridge.getVariables(["TEST_GET_APPS_CALLS", "TEST_FIND_DOC_CALLS"]);
    assert.equal(steadyStats.TEST_GET_APPS_CALLS, 1, "steady-state bound calls must not invoke Get-AutoCadApps");
    assert.equal(steadyStats.TEST_FIND_DOC_CALLS, 1, "steady-state bound calls must not invoke Find-Document");

    // 3. COM busy error during probe must NOT discard valid cache and must preserve graceful status / AUTOCAD_BUSY
    await writeState({ closed: false, restarted: false, docClosed: false, docRenamed: false, activeDoc: "first", busyProbe: true, secondWindow: false, singleDoc: false });
    const busyStatus = await bridge.getStatus();
    assert.equal(busyStatus.connected, true);
    assert.equal(busyStatus.isQuiescent, false);
    await assert.rejects(bridge.sendCommand("_.REGEN", { waitForIdle: false }), /AUTOCAD_BUSY/);

    await writeState({ closed: false, restarted: false, docClosed: false, docRenamed: false, activeDoc: "first", busyProbe: false, secondWindow: false, singleDoc: false });
    const postBusyStats = await bridge.getVariables(["TEST_GET_APPS_CALLS", "TEST_FIND_DOC_CALLS"]);
    assert.equal(postBusyStats.TEST_GET_APPS_CALLS, 1, "COM busy probe must not invalidate cached app handle");
    assert.equal(postBusyStats.TEST_FIND_DOC_CALLS, 1, "COM busy probe must not invalidate cached doc handle");

    // 4. Switched active drawing: read tools still target bound doc via cache, command returns TARGET_NOT_ACTIVE
    await writeState({ closed: false, restarted: false, docClosed: false, docRenamed: false, activeDoc: "second", busyProbe: false, secondWindow: false, singleDoc: false });
    const switchedStatus = await bridge.getStatus();
    assert.equal(switchedStatus.documentName, "first.dwg");
    assert.equal(switchedStatus.activeDocumentName, "second.dwg");
    await assert.rejects(bridge.sendCommand("_.REGEN", { waitForIdle: false }), /TARGET_NOT_ACTIVE/);
    const postSwitchStats = await bridge.getVariables(["TEST_GET_APPS_CALLS", "TEST_FIND_DOC_CALLS"]);
    assert.equal(postSwitchStats.TEST_GET_APPS_CALLS, 1);
    assert.equal(postSwitchStats.TEST_FIND_DOC_CALLS, 1);

    // 5. Renamed drawing (SaveAs) -> invalidates doc cache -> TARGET_DOCUMENT_NOT_FOUND
    await writeState({ closed: false, restarted: false, docClosed: false, docRenamed: true, activeDoc: "first", busyProbe: false, secondWindow: false, singleDoc: false });
    await assert.rejects(bridge.listLayers(10), /TARGET_DOCUMENT_NOT_FOUND/);

    // 6. Closed drawing -> invalidates doc cache -> TARGET_DOCUMENT_NOT_FOUND
    await writeState({ closed: false, restarted: false, docClosed: false, docRenamed: false, activeDoc: "first", busyProbe: false, secondWindow: false, singleDoc: false });
    await bridge.listLayers(10); // re-warm doc cache
    await writeState({ closed: false, restarted: false, docClosed: true, docRenamed: false, activeDoc: "first", busyProbe: false, secondWindow: false, singleDoc: false });
    await assert.rejects(bridge.listLayers(10), /TARGET_DOCUMENT_NOT_FOUND/);

    // 7. AutoCAD restarted with new processStartTime -> invalidates app cache -> TARGET_WINDOW_NOT_FOUND
    await writeState({ closed: false, restarted: false, docClosed: false, docRenamed: false, activeDoc: "first", busyProbe: false, secondWindow: false, singleDoc: false });
    await bridge.listLayers(10);
    await writeState({ closed: false, restarted: true, docClosed: false, docRenamed: false, activeDoc: "first", busyProbe: false, secondWindow: false, singleDoc: false });
    await assert.rejects(bridge.getStatus(), /TARGET_WINDOW_NOT_FOUND/);

    // 8. AutoCAD closed -> invalidates app cache -> NO_RUNNING_AUTOCAD
    await writeState({ closed: false, restarted: false, docClosed: false, docRenamed: false, activeDoc: "first", busyProbe: false, secondWindow: false, singleDoc: false });
    await bridge.getStatus();
    await writeState({ closed: true, restarted: false, docClosed: false, docRenamed: false, activeDoc: "first", busyProbe: false, secondWindow: false, singleDoc: false });
    await assert.rejects(bridge.getStatus(), /NO_RUNNING_AUTOCAD/);

    // 9. listDocuments and unbound attach always bypass bound cache and detect AMBIGUOUS_AUTOCAD
    await writeState({ closed: false, restarted: false, docClosed: false, docRenamed: false, activeDoc: "first", busyProbe: false, secondWindow: true, singleDoc: false });
    const docs = await bridge.listDocuments();
    assert.equal(docs.applications.length, 2, "listDocuments must bypass bound cache and return fresh discovery");
    await assert.rejects(bridge.attach({ activate: false }), /AMBIGUOUS_AUTOCAD/);
  } finally {
    await bridge.dispose();
    await rm(stateDir, { recursive: true, force: true });
  }
});
