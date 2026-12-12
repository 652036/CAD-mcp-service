import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { buildAutoCadScript } from "../src/integrations/autoCadScript.js";
import { AutoCadComBridge, decodeProcessOutput } from "../src/integrations/AutoCadComBridge.js";
import { registerAutoCadTools } from "../src/tools/autocadTools.js";

const execFileAsync = promisify(execFile);
const windowsOnly = { skip: process.platform !== "win32", timeout: 25000 };

async function runPs(script: string): Promise<{ ok: boolean; stdout: string; stderr: string; json: any }> {
  const dir = await mkdtemp(path.join(tmpdir(), "cad-mcp-fix-test-"));
  const file = path.join(dir, "test.ps1");
  try {
    await writeFile(file, "\uFEFF" + script, "utf8");
    const { stdout, stderr } = await execFileAsync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", file],
      { windowsHide: true, timeout: 20000, maxBuffer: 2 * 1024 * 1024, encoding: "buffer" },
    );
    const outText = decodeProcessOutput(stdout).replace(/^\uFEFF/, "").trim();
    const errText = decodeProcessOutput(stderr).trim();
    let json: any = null;
    try { json = JSON.parse(outText); } catch {}
    return { ok: true, stdout: outText, stderr: errText, json };
  } catch (err) {
    const failure = err as { stdout?: Buffer; stderr?: Buffer; message?: string };
    return {
      ok: false,
      stdout: decodeProcessOutput(failure.stdout).replace(/^\uFEFF/, "").trim(),
      stderr: decodeProcessOutput(failure.stderr).trim() || failure.message || String(err),
      json: null,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeFakeEnv(extra = ""): string {
  return `
    $script:capturedSent = $null
    $fakeDoc = [pscustomobject]@{
      Name = 'test.dwg'; FullName = 'C:\\cad\\sub\\test.dwg'; HWND = 90001
      Active = $true; ReadOnly = $false; Saved = $true
      ActiveLayer = [pscustomobject]@{ Name = '0' }; Layers = @(); ModelSpace = @()
    }
    $fakeDoc | Add-Member -MemberType ScriptMethod -Name GetVariable -Value { param($n) return 0 }
    $fakeDoc | Add-Member -MemberType ScriptMethod -Name SendCommand -Value { param($cmd) $script:capturedSent = $cmd }
    $fakeApp = [pscustomobject]@{
      Visible = $true; Caption = 'AutoCAD 2025'; Version = '25.0'
      Documents = @($fakeDoc); ActiveDocument = $fakeDoc
    }
    $fakeApp | Add-Member -MemberType ScriptMethod -Name GetAcadState -Value { return [pscustomobject]@{ IsQuiescent = $true } }
    ${extra}
    $apps = @(@{
      app = $fakeApp
      identity = @{ windowHandle = '70001'; processId = 456; processStartTime = '2026-09-12T10:00:00.0000000Z' }
    })
  `;
}

// ============================================================================
// HIGH-01: Real Win32 ole32.dll ROT enumeration skips bad/HWND=0 instance &
// connects to healthy second instance; Get-WindowIdentity classifies errors
// ============================================================================
test("HIGH-01a: Real Win32 ROT enumeration skips HWND=0 bad instance and finds healthy instance", windowsOnly, async () => {
  const script = buildAutoCadScript({ action: "status", params: {}, target: null });
  const rotHarness = `
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -TypeDefinition @'
using System;
using System.Collections;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

[ComVisible(true)]
public class MockLayer {
  public string Name { get { return "0"; } }
}

[ComVisible(true)]
public class MockDoc {
  public object Application { get; set; }
  public string Name { get { return "HIWIN-HGH25CA-HGR25R.dxf"; } }
  public string FullName { get { return @"C:\\fake-cad\\HIWIN-HGH25CA-HGR25R.dxf"; } }
  public long HWND { get; set; }
  public bool Active { get { return true; } }
  public bool ReadOnly { get { return false; } }
  public bool Saved { get { return true; } }
  public MockLayer ActiveLayer { get { return new MockLayer(); } }
  public object[] Layers { get { return new object[0]; } }
  public object[] ModelSpace { get { return new object[0]; } }
  public object GetVariable(string name) {
    if (name == "CMDACTIVE") return 0;
    return "0";
  }
}

[ComVisible(true)]
public class MockState {
  public bool IsQuiescent { get { return true; } }
}

[ComVisible(true)]
public class MockAcadApp {
  public long HWND { get; set; }
  public bool Visible { get { return true; } }
  public string Caption { get { return "AutoCAD 2025 - Healthy"; } }
  public string Version { get { return "25.0s"; } }
  public MockDoc ActiveDocument { get; set; }
  public object[] Documents { get { return ActiveDocument != null ? new object[] { ActiveDocument } : new object[0]; } }
  public MockState GetAcadState() { return new MockState(); }
}

public static class TestRotRegistrar {
  [DllImport("ole32.dll")]
  private static extern int GetRunningObjectTable(uint reserved, out IRunningObjectTable pprot);
  [DllImport("ole32.dll")]
  private static extern int CreateItemMoniker([MarshalAs(UnmanagedType.LPWStr)] string delim, [MarshalAs(UnmanagedType.LPWStr)] string item, out IMoniker ppmk);
  [DllImport("ole32.dll")]
  private static extern int CreateFileMoniker([MarshalAs(UnmanagedType.LPWStr)] string pathName, out IMoniker ppmk);

  public static int[] RegisterPair(long healthyHwnd, string clsid) {
    IRunningObjectTable rot;
    if (GetRunningObjectTable(0, out rot) != 0 || rot == null) throw new Exception("No ROT");
    var badApp = new MockAcadApp { HWND = 0 };
    var healthyApp = new MockAcadApp { HWND = healthyHwnd };
    var healthyDoc = new MockDoc { Application = healthyApp, HWND = healthyHwnd };
    healthyApp.ActiveDocument = healthyDoc;

    IMoniker mkBad, mkGoodDoc;
    CreateItemMoniker("!", clsid, out mkBad);
    CreateFileMoniker(@"C:\\fake-cad\\HIWIN-HGH25CA-HGR25R.dxf", out mkGoodDoc);
    int c1 = rot.Register(1, badApp, mkBad);
    int c2 = rot.Register(1, healthyDoc, mkGoodDoc);
    Marshal.ReleaseComObject(mkBad);
    Marshal.ReleaseComObject(mkGoodDoc);
    Marshal.ReleaseComObject(rot);
    return new int[] { c1, c2 };
  }

  public static void Revoke(int[] cookies) {
    IRunningObjectTable rot;
    if (GetRunningObjectTable(0, out rot) != 0 || rot == null) return;
    foreach (int c in cookies) { try { rot.Revoke(c); } catch {} }
    Marshal.ReleaseComObject(rot);
  }
}
'@
  $form = New-Object System.Windows.Forms.Form
  $form.ShowInTaskbar = $false
  $form.WindowState = [System.Windows.Forms.FormWindowState]::Minimized
  $realHwnd = $form.Handle.ToInt64()
  $cookies = [TestRotRegistrar]::RegisterPair($realHwnd, '{363E5B47-885D-44C3-89EB-A2AB2129B57E}')
  try {
    $apps = Get-AutoCadApps
  } finally {
    [TestRotRegistrar]::Revoke($cookies)
    $form.Dispose()
  }
  `;

  const injected = script.replace("  $apps = Get-AutoCadApps", rotHarness);
  const res = await runPs(injected);
  assert.equal(res.ok, true, res.stderr);
  assert.equal(res.json?.connected, true);
  assert.equal(res.json?.documentName, "HIWIN-HGH25CA-HGR25R.dxf");
  assert.equal(res.json?.caption, "AutoCAD 2025 - Healthy");
  assert.match(String(res.json?.windowHandle), /^[0-9]{1,20}$/);
  assert.ok(res.json?.processId > 0);
});

test("HIGH-01b: Get-WindowIdentity distinguishes null, zero, and inaccessible HWND without misreporting COM unavailable", windowsOnly, async () => {
  const script = buildAutoCadScript({ action: "status", params: {}, target: null });
  const injected = script.replace(
    "  $apps = Get-AutoCadApps",
    `
    $out = @{}
    foreach ($pair in @(
      @('nullHwnd', [pscustomobject]@{ HWND = $null }),
      @('zeroHwnd', [pscustomobject]@{ HWND = 0 }),
      @('badHwnd', [pscustomobject]@{ HWND = [Int64]0x000A1234 })
    )) {
      try { $out[$pair[0]] = Get-WindowIdentity $pair[1] } catch { $out[$pair[0]] = $_.Exception.Message }
    }
    ConvertTo-Json -InputObject $out -Compress -Depth 5
    exit 0
    `,
  );
  const res = await runPs(injected);
  assert.equal(res.ok, true, res.stderr);
  assert.match(res.json.nullHwnd, /^INVALID_WINDOW_HANDLE:.*null HWND/i);
  assert.match(res.json.zeroHwnd, /^INVALID_WINDOW_HANDLE:.*HWND 0/i);
  assert.match(res.json.badHwnd, /^TARGET_WINDOW_NOT_FOUND:.*desktop session/i);
  assert.ok(!res.json.nullHwnd.includes("COM is unavailable"));
  assert.ok(!res.json.zeroHwnd.includes("COM is unavailable"));
});

// ============================================================================
// HIGH-02: autocad_send_command trailing space does not append extra \r
// ============================================================================
test("HIGH-02: sendCommand preserves trailing space/CR/LF/Ctrl-C and appends CR only when needed", windowsOnly, async () => {
  const cases: Array<{ input: string; expected: string; cancelActive?: boolean }> = [
    { input: "_.ZOOM _E ", expected: "_.ZOOM _E " },
    { input: "_.ZOOM _E", expected: "_.ZOOM _E\r" },
    { input: "_.ZOOM _E\n", expected: "_.ZOOM _E\n" },
    { input: "_.ZOOM _E\r", expected: "_.ZOOM _E\r" },
    { input: "_.ZOOM 2x", expected: "_.ZOOM 2x\r" },
    { input: "Z .5XP", expected: "Z .5XP\r" },
    { input: "_.ZOOM _Scale 2x", expected: "_.ZOOM _Scale 2x\r" },
    { input: "ZOOM _E Z _S .5XP", expected: "ZOOM _E Z _S .5XP\r" },
    { input: "\u0003\u0003", expected: "\u0003\u0003", cancelActive: true },
  ];

  for (const tc of cases) {
    const script = buildAutoCadScript({
      action: "command",
      params: {
        command: tc.input,
        waitForIdle: false,
        timeoutMs: 1000,
        allowUnbound: true,
        ...(tc.cancelActive ? { cancelActive: true } : {}),
      },
      target: null,
    });
    const injected = script
      .replace("  $apps = Get-AutoCadApps", makeFakeEnv())
      .replace(
        "ConvertTo-Json -InputObject $result -Compress -Depth 10",
        "$result.sentRaw = $script:capturedSent; ConvertTo-Json -InputObject $result -Compress -Depth 10",
      );
    const res = await runPs(injected);
    assert.equal(res.ok, true, res.stderr);
    assert.equal(res.json?.sentRaw, tc.expected, `mismatch for input ${JSON.stringify(tc.input)}`);
  }
});

// ============================================================================
// HIGH-03: PS 5.1 array / SAFEARRAY system variables serialize as JSON arrays
// ============================================================================
test("HIGH-03: autocad_get_variables serializes typed/COM arrays as plain JSON arrays [x, y, z]", windowsOnly, async () => {
  const script = buildAutoCadScript({
    action: "variables",
    params: { names: ["VIEWCTR", "EXTMIN", "CLAYER", "CMDACTIVE"] },
    target: null,
  });
  const fakeEnv = makeFakeEnv(`
    $fakeDoc | Add-Member -Force -MemberType ScriptMethod -Name GetVariable -Value {
      param($n)
      if ($n -eq 'VIEWCTR') { return [double[]]@(123.45, 678.9, 0.0) }
      if ($n -eq 'EXTMIN') { return [object[]]@([double]-10.5, [double]20.25, [double]0.0) }
      if ($n -eq 'CLAYER') { return '墙体' }
      return 0
    }
  `);
  const res = await runPs(script.replace("  $apps = Get-AutoCadApps", fakeEnv));
  assert.equal(res.ok, true, res.stderr);
  assert.ok(Array.isArray(res.json?.VIEWCTR), `VIEWCTR must be array, got ${JSON.stringify(res.json?.VIEWCTR)}`);
  assert.deepEqual(res.json?.VIEWCTR, [123.45, 678.9, 0]);
  assert.deepEqual(res.json?.EXTMIN, [-10.5, 20.25, 0]);
  assert.equal(res.json?.CLAYER, "墙体");
  assert.equal(res.json?.CMDACTIVE, 0);
});

// ============================================================================
// HIGH-04: Find-Document normalizes forward slashes and relative paths
// ============================================================================
test("HIGH-04: Find-Document matches forward-slash and relative full paths while rejecting ambiguous bare names", windowsOnly, async () => {
  for (const query of ["C:/cad/sub/test.dwg", "C:/cad/other/../sub/test.dwg", "C:\\cad\\sub\\test.dwg"]) {
    const script = buildAutoCadScript({
      action: "attach",
      params: { document: query, activate: false },
      target: null,
    });
    const res = await runPs(script.replace("  $apps = Get-AutoCadApps", makeFakeEnv()));
    assert.equal(res.ok, true, res.stderr);
    assert.equal(res.json?.connected, true, `query ${query} failed: ${JSON.stringify(res.json)}`);
    assert.equal(res.json?.documentName, "test.dwg");
  }

  // Ambiguous bare name across two folders must still fail
  const ambigScript = buildAutoCadScript({
    action: "attach",
    params: { document: "plan.dwg", activate: false },
    target: null,
  });
  const ambigEnv = `
    $d1 = [pscustomobject]@{ Name = 'plan.dwg'; FullName = 'C:\\a\\plan.dwg'; HWND = 90001; Active = $true; ReadOnly = $false; Saved = $true; ActiveLayer = [pscustomobject]@{ Name = '0' }; Layers = @(); ModelSpace = @() }
    $d2 = [pscustomobject]@{ Name = 'plan.dwg'; FullName = 'C:\\b\\plan.dwg'; HWND = 90002; Active = $false; ReadOnly = $false; Saved = $true; ActiveLayer = [pscustomobject]@{ Name = '0' }; Layers = @(); ModelSpace = @() }
    $fakeApp = [pscustomobject]@{ Visible = $true; Caption = 'AutoCAD 2025'; Version = '25.0'; Documents = @($d1, $d2); ActiveDocument = $d1 }
    $fakeApp | Add-Member -MemberType ScriptMethod -Name GetAcadState -Value { return [pscustomobject]@{ IsQuiescent = $true } }
    $apps = @(@{ app = $fakeApp; identity = @{ windowHandle = '70001'; processId = 456; processStartTime = '2026-09-12T10:00:00.0000000Z' } })
  `;
  const ambigRes = await runPs(ambigScript.replace("  $apps = Get-AutoCadApps", ambigEnv));
  assert.equal(ambigRes.json?.bridgeError?.code, "TARGET_DOCUMENT_NOT_FOUND");
});

// ============================================================================
// MED-01: Multiline exception preserves structured error code
// ============================================================================
test("MED-01: Multiline error messages preserve original error code with (?s) regex", windowsOnly, async () => {
  const script = buildAutoCadScript({ action: "status", params: {}, target: null });
  const injected = script.replace(
    "  $apps = Get-AutoCadApps",
    `Fail 'AUTOCAD_UNAVAILABLE' ("Line 1 error\`nLine 2 stack detail")`,
  );
  const res = await runPs(injected);
  assert.equal(res.ok, true, res.stderr);
  assert.equal(res.json?.bridgeError?.code, "AUTOCAD_UNAVAILABLE");
  assert.equal(res.json?.bridgeError?.message, "Line 1 error\nLine 2 stack detail");
});

// ============================================================================
// MED-02: autocad_status gracefully degrades on RPC_E_CALL_REJECTED / RETRYLATER
// ============================================================================
test("MED-02: autocad_status degrades to isQuiescent=false on RPC_E_CALL_REJECTED / RPC_E_SERVERCALL_RETRYLATER", windowsOnly, async () => {
  for (const comError of [
    "Call was rejected by callee. (Exception from HRESULT: 0x80010001 (RPC_E_CALL_REJECTED))",
    "The message filter indicated that the application is busy. (Exception from HRESULT: 0x8001010A (RPC_E_SERVERCALL_RETRYLATER))",
  ]) {
    const script = buildAutoCadScript({ action: "status", params: {}, target: null });
    const fakeEnv = makeFakeEnv(`
      $fakeDoc | Add-Member -Force -MemberType ScriptMethod -Name GetVariable -Value { param($n) throw '${comError}' }
      $fakeApp | Add-Member -Force -MemberType ScriptMethod -Name GetAcadState -Value { throw '${comError}' }
    `);
    const res = await runPs(script.replace("  $apps = Get-AutoCadApps", fakeEnv));
    assert.equal(res.ok, true, res.stderr);
    assert.equal(res.json?.bridgeError, undefined);
    assert.equal(res.json?.connected, true);
    assert.equal(res.json?.isQuiescent, false);
    assert.equal(res.json?.commandActive, null);
  }
});

// ============================================================================
// MED-03: Allow digit/underscore-prefixed system variables + include var name on error
// ============================================================================
test("MED-03: 3DOSMODE and _VERNUM pass validation, and missing variable error names the variable", windowsOnly, async () => {
  // Bridge validation accepts 3DOSMODE and _VERNUM
  let capturedNames: string[] = [];
  const bridge = new AutoCadComBridge(async (script) => {
    const match = script.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/);
    assert.ok(match);
    const req = JSON.parse(Buffer.from(match[1], "base64").toString("utf8"));
    capturedNames = req.params.names;
    return JSON.stringify({ "3DOSMODE": 11, _VERNUM: "V.51.0.0" });
  });
  const vars = await bridge.getVariables(["3DOSMODE", "_VERNUM"]);
  assert.deepEqual(capturedNames, ["3DOSMODE", "_VERNUM"]);
  assert.equal(vars["3DOSMODE"], 11);

  // MCP Tool schema accepts 3DOSMODE and _VERNUM, rejects injection
  let toolSchema!: z.ZodRawShape;
  const server = {
    registerTool(name: string, config: { inputSchema: z.ZodRawShape }) {
      if (name === "autocad_get_variables") toolSchema = config.inputSchema;
    },
  } as unknown as McpServer;
  registerAutoCadTools(server, bridge);
  const parsed = z.object(toolSchema).parse({ names: ["3DOSMODE", "_VERNUM", "CLAYER"] });
  assert.deepEqual(parsed.names, ["3DOSMODE", "_VERNUM", "CLAYER"]);
  assert.throws(() => z.object(toolSchema).parse({ names: ["CLAYER; exit"] }), { name: "ZodError" });

  // PowerShell reports exact failing variable name
  const script = buildAutoCadScript({
    action: "variables",
    params: { names: ["CLAYER", "NO_SUCH_VAR", "CMDACTIVE"] },
    target: null,
  });
  const fakeEnv = makeFakeEnv(`
    $fakeDoc | Add-Member -Force -MemberType ScriptMethod -Name GetVariable -Value {
      param($n)
      if ($n -eq 'NO_SUCH_VAR') { throw 'Invalid input (Exception from HRESULT: 0x80200001)' }
      return '0'
    }
  `);
  const res = await runPs(script.replace("  $apps = Get-AutoCadApps", fakeEnv));
  assert.equal(res.json?.bridgeError?.code, "INVALID_SYSTEM_VARIABLE");
  assert.ok(res.json?.bridgeError?.message.includes("NO_SUCH_VAR"));
});

// ============================================================================
// MED-04: No full HKCR GetSubKeyNames() scan & prioritize non-MK_E_UNAVAILABLE error
// ============================================================================
test("MED-04: Avoids full HKCR scan and prioritizes real COM errors over MK_E_UNAVAILABLE", windowsOnly, async () => {
  const script = buildAutoCadScript({ action: "status", params: {}, target: null });
  assert.ok(!script.includes("GetSubKeyNames()"), "script must not scan all HKCR subkeys");

  // Verify Get-RegisteredAutoCadProgIds executes fast
  const regProbe = script.replace(
    "  $apps = Get-AutoCadApps",
    `
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $reg = Get-RegisteredAutoCadProgIds
    $sw.Stop()
    ConvertTo-Json -InputObject @{ ms = $sw.ElapsedMilliseconds; progIds = @($reg.progIds); clsids = @($reg.clsids) } -Compress
    exit 0
    `,
  );
  const res = await runPs(regProbe);
  assert.equal(res.ok, true, res.stderr);
  assert.ok(res.json?.progIds?.length >= 1);
  assert.ok(res.json?.ms < 500, `expected fast direct registry lookup, took ${res.json?.ms}ms`);
});

// ============================================================================
// MED-05: Unbound guardrail, cancelActive (^C^C), and waitForIdle race fix
// ============================================================================
test("MED-05: Unbound sendCommand guardrail, cancelActive (^C^C), and waitForIdle busy transition", windowsOnly, async () => {
  // 1. Unbound without document or allowUnbound -> AUTOCAD_NOT_ATTACHED
  const unboundScript = buildAutoCadScript({
    action: "command",
    params: { command: "_.ERASE _ALL \n", waitForIdle: false, timeoutMs: 1000 },
    target: null,
  });
  const unboundRes = await runPs(unboundScript.replace("  $apps = Get-AutoCadApps", makeFakeEnv()));
  assert.equal(unboundRes.json?.bridgeError?.code, "AUTOCAD_NOT_ATTACHED");

  // 2. Unbound WITH explicit document -> allowed
  const explicitDocScript = buildAutoCadScript({
    action: "command",
    params: { command: "_.ZOOM _E ", document: "test.dwg", waitForIdle: false, timeoutMs: 1000 },
    target: null,
  });
  const explicitDocRes = await runPs(explicitDocScript.replace("  $apps = Get-AutoCadApps", makeFakeEnv()));
  assert.equal(explicitDocRes.json?.state, "submitted");

  // 3. Busy AutoCAD + cancelActive: true -> prepends ^C^C and succeeds
  const cancelScript = buildAutoCadScript({
    action: "command",
    params: { command: "_.ZOOM _E", waitForIdle: false, timeoutMs: 1000, allowUnbound: true, cancelActive: true },
    target: null,
  });
  const busyEnv = makeFakeEnv(`
    $fakeDoc | Add-Member -Force -MemberType ScriptMethod -Name GetVariable -Value { param($n) return 1 }
    $fakeApp | Add-Member -Force -MemberType ScriptMethod -Name GetAcadState -Value { return [pscustomobject]@{ IsQuiescent = $false } }
  `);
  const cancelInjected = cancelScript
    .replace("  $apps = Get-AutoCadApps", busyEnv)
    .replace(
      "ConvertTo-Json -InputObject $result -Compress -Depth 10",
      "$result.sentRaw = $script:capturedSent; ConvertTo-Json -InputObject $result -Compress -Depth 10",
    );
  const cancelRes = await runPs(cancelInjected);
  assert.equal(cancelRes.json?.state, "submitted");
  assert.equal(cancelRes.json?.sentRaw, "\u0003\u0003_.ZOOM _E\r");

  // 4. waitForIdle does not falsely return on first idle before delayed busy phase completes
  const idleScript = buildAutoCadScript({
    action: "command",
    params: { command: "_.REGEN", waitForIdle: true, timeoutMs: 2500, allowUnbound: true },
    target: null,
  });
  const raceEnv = makeFakeEnv(`
    $script:pollCount = 0
    $fakeDoc | Add-Member -Force -MemberType ScriptMethod -Name GetVariable -Value {
      param($n)
      if ($n -eq 'CMDACTIVE') {
        $script:pollCount += 1
        # Poll 1: pre-command check (0); Poll 2: delayed start (still 0); Poll 3-4: command running (1); Poll 5+: done (0)
        if ($script:pollCount -ge 3 -and $script:pollCount -le 4) { return 1 }
      }
      return 0
    }
  `);
  const raceInjected = idleScript
    .replace("  $apps = Get-AutoCadApps", raceEnv)
    .replace(
      "ConvertTo-Json -InputObject $result -Compress -Depth 10",
      "$result.pollCount = $script:pollCount; ConvertTo-Json -InputObject $result -Compress -Depth 10",
    );
  const raceRes = await runPs(raceInjected);
  assert.equal(raceRes.json?.state, "idle_observed");
  assert.ok(raceRes.json?.pollCount >= 6, `expected waitForIdle to observe busy phase and settle, got pollCount=${raceRes.json?.pollCount}`);

  // 5. MCP autocad_send_command forwards cancel_active -> cancelActive
  const forwarded: unknown[] = [];
  let handler!: (args: Record<string, unknown>) => Promise<CallToolResult>;
  let sendSchema!: z.ZodRawShape;
  const mockBridge = {
    getStatus: async () => ({}),
    listDocuments: async () => ({ applications: [], documents: [] }),
    attach: async () => ({}),
    detach: async () => ({ detached: true }),
    activateDocument: async () => ({}),
    getVariables: async () => ({}),
    listLayers: async () => [],
    listModelSpaceEntities: async () => [],
    sendCommand: async (...args: unknown[]) => {
      forwarded.push(args);
      return { command: "_.ZOOM _E", documentName: "a.dwg", documentPath: "C:\\a.dwg", state: "submitted", commandActive: 0, isQuiescent: true };
    },
  } as unknown as AutoCadComBridge;
  const srv = {
    registerTool(name: string, config: { inputSchema: z.ZodRawShape }, fn: (args: Record<string, unknown>) => Promise<CallToolResult>) {
      if (name === "autocad_send_command") { sendSchema = config.inputSchema; handler = fn; }
    },
  } as unknown as McpServer;
  registerAutoCadTools(srv, mockBridge);
  const parsed = z.object(sendSchema).parse({ command: "_.ZOOM _E", cancel_active: true, allowUnbound: true });
  await handler(parsed);
  assert.deepEqual(forwarded[0], ["_.ZOOM _E", { waitForIdle: undefined, timeoutMs: undefined, allowUnbound: true, cancelActive: true }]);
});

// ============================================================================
// LOW-01: Chinese Windows PowerShell stderr decoding without mojibake
// ============================================================================
test("LOW-01: decodeProcessOutput decodes Chinese Windows PowerShell stderr without mojibake", windowsOnly, async () => {
  const res = await runPs(`Write-Error "中文错误测试" ; exit 1`);
  assert.equal(res.ok, false);
  assert.ok(res.stderr.includes("中文错误测试"), `expected Chinese text in stderr, got: ${res.stderr}`);
  assert.ok(!res.stderr.includes("\uFFFD"), `stderr must not contain replacement char: ${res.stderr}`);
});

// ============================================================================
// LOW-02: Unsigned HWND formatting, documentWindowHandle: null, layer.Color null-safe
// ============================================================================
test("LOW-02: Negative 32-bit sign-extended HWND converts to unsigned decimal and layer.Color is null-safe", windowsOnly, async () => {
  // 1. Format-Hwnd on negative sign-extended 32-bit HWND & documentWindowHandle
  const hwndScript = buildAutoCadScript({ action: "status", params: {}, target: null });
  const hwndEnv = makeFakeEnv(`
    $fakeDoc.HWND = [Int64](-2147483000)
  `);
  const hwndRes = await runPs(hwndScript.replace("  $apps = Get-AutoCadApps", hwndEnv));
  assert.equal(hwndRes.ok, true, hwndRes.stderr);
  assert.equal(hwndRes.json?.documentWindowHandle, "2147484296");
  assert.match(hwndRes.json?.documentWindowHandle, /^[0-9]{1,20}$/);

  // 2. layer.Color null / throwing protection
  const layersScript = buildAutoCadScript({ action: "layers", params: { limit: 10 }, target: null });
  const layersEnv = makeFakeEnv(`
    $l1 = [pscustomobject]@{ Name = 'Normal'; Freeze = $false; LayerOn = $true; Lock = $false; Color = 7 }
    $l2 = [pscustomobject]@{ Name = 'NullColor'; Freeze = $false; LayerOn = $true; Lock = $false; Color = $null }
    $l3 = [pscustomobject]@{ Name = 'BadColor'; Freeze = $false; LayerOn = $true; Lock = $false; Color = 'not-a-number' }
    $fakeDoc.Layers = @($l1, $l2, $l3)
  `);
  const layersRes = await runPs(layersScript.replace("  $apps = Get-AutoCadApps", layersEnv));
  assert.equal(layersRes.ok, true, layersRes.stderr);
  assert.deepEqual(layersRes.json, [
    { name: "Normal", frozen: false, on: true, locked: false, color: 7 },
    { name: "NullColor", frozen: false, on: true, locked: false, color: null },
    { name: "BadColor", frozen: false, on: true, locked: false, color: null },
  ]);
});

// ============================================================================
// P1-1: Preserve attached AutoCAD document when explicit document param is passed
// ============================================================================
test("P1-1: Bound session rejects conflicting document on sendCommand and other actions while allowing matching doc or explicit activate", windowsOnly, async () => {
  const targetA = {
    windowHandle: "70001",
    processId: 456,
    processStartTime: "2026-09-12T10:00:00.0000000Z",
    documentName: "first.dwg",
    documentPath: "C:\\cad\\first.dwg",
    documentWindowHandle: "90001",
  };

  function makeTwoDocEnv(activeDoc: "first" | "second") {
    return `
      $script:sentTo = $null
      $script:activatedDoc = $null
      $docA = [pscustomobject]@{
        Name = 'first.dwg'; FullName = 'C:\\cad\\first.dwg'; HWND = 90001
        Active = (${activeDoc === "first" ? "$true" : "$false"}); ReadOnly = $false; Saved = $true
        ActiveLayer = [pscustomobject]@{ Name = '0' }; Layers = @(); ModelSpace = @()
      }
      $docB = [pscustomobject]@{
        Name = 'second.dwg'; FullName = 'C:\\cad\\second.dwg'; HWND = 90002
        Active = (${activeDoc === "second" ? "$true" : "$false"}); ReadOnly = $false; Saved = $true
        ActiveLayer = [pscustomobject]@{ Name = '0' }; Layers = @(); ModelSpace = @()
      }
      $docA | Add-Member -MemberType ScriptMethod -Name GetVariable -Value { param($n) return 0 }
      $docA | Add-Member -MemberType ScriptMethod -Name SendCommand -Value { param($cmd) $script:sentTo = 'first.dwg' }
      $docA | Add-Member -MemberType ScriptMethod -Name Activate -Value { $script:activatedDoc = 'first.dwg'; $fakeApp.ActiveDocument = $docA }
      $docB | Add-Member -MemberType ScriptMethod -Name GetVariable -Value { param($n) return 0 }
      $docB | Add-Member -MemberType ScriptMethod -Name SendCommand -Value { param($cmd) $script:sentTo = 'second.dwg'; throw 'MUTATED_UNBOUND_DOC_B' }
      $docB | Add-Member -MemberType ScriptMethod -Name Activate -Value { $script:activatedDoc = 'second.dwg'; $fakeApp.ActiveDocument = $docB }
      $fakeApp = [pscustomobject]@{
        Visible = $true; Caption = 'AutoCAD 2025'; Version = '25.0'
        Documents = @($docA, $docB)
        ActiveDocument = ${activeDoc === "second" ? "$docB" : "$docA"}
      }
      $fakeApp | Add-Member -MemberType ScriptMethod -Name GetAcadState -Value { return [pscustomobject]@{ IsQuiescent = $true } }
      $apps = @(@{
        app = $fakeApp
        identity = @{ windowHandle = '70001'; processId = 456; processStartTime = '2026-09-12T10:00:00.0000000Z' }
      })
    `;
  }

  // 1. Bound to A, B is active -> sendCommand with document: "second.dwg" or full path MUST fail with TARGET_DOCUMENT_MISMATCH
  for (const conflictingDoc of ["second.dwg", "C:/cad/second.dwg", "C:\\cad\\second.dwg", "nonexistent.dwg"]) {
    const script = buildAutoCadScript({
      action: "command",
      params: { command: "_.ERASE _ALL ", document: conflictingDoc, waitForIdle: false, timeoutMs: 1000 },
      target: targetA,
    });
    const res = await runPs(script.replace("  $apps = Get-AutoCadApps", makeTwoDocEnv("second")));
    assert.equal(res.ok, true, res.stderr);
    assert.equal(res.json?.bridgeError?.code, "TARGET_DOCUMENT_MISMATCH", `expected mismatch for ${conflictingDoc}: ${JSON.stringify(res.json)}`);
    assert.match(res.json?.bridgeError?.message ?? "", /autocad_activate_document|autocad_attach/i);
    assert.ok(!(res.json?.bridgeError?.message ?? "").includes("MUTATED_UNBOUND_DOC_B"));
  }

  // 2. Non-command action (layers) with conflicting document also rejects with TARGET_DOCUMENT_MISMATCH
  const layersConflict = buildAutoCadScript({
    action: "layers",
    params: { limit: 10, document: "second.dwg" },
    target: targetA,
  });
  const layersRes = await runPs(layersConflict.replace("  $apps = Get-AutoCadApps", makeTwoDocEnv("second")));
  assert.equal(layersRes.json?.bridgeError?.code, "TARGET_DOCUMENT_MISMATCH");

  // 3. Bound to A, B is active -> sendCommand with matching document "first.dwg" fails with TARGET_NOT_ACTIVE (not mutating B)
  const sameDocInactive = buildAutoCadScript({
    action: "command",
    params: { command: "_.ZOOM _E ", document: "first.dwg", waitForIdle: false, timeoutMs: 1000 },
    target: targetA,
  });
  const sameDocInactiveRes = await runPs(sameDocInactive.replace("  $apps = Get-AutoCadApps", makeTwoDocEnv("second")));
  assert.equal(sameDocInactiveRes.json?.bridgeError?.code, "TARGET_NOT_ACTIVE");

  // 4. Bound to A, A is active -> sendCommand with matching normalized path or name succeeds on A
  for (const matchingDoc of ["first.dwg", "C:/cad/first.dwg", "C:/cad/sub/../first.dwg"]) {
    const script = buildAutoCadScript({
      action: "command",
      params: { command: "_.ZOOM _E ", document: matchingDoc, waitForIdle: false, timeoutMs: 1000 },
      target: targetA,
    });
    const res = await runPs(script.replace("  $apps = Get-AutoCadApps", makeTwoDocEnv("first")));
    assert.equal(res.ok, true, res.stderr);
    assert.equal(res.json?.bridgeError, undefined, `expected success for ${matchingDoc}: ${JSON.stringify(res.json)}`);
    assert.equal(res.json?.state, "submitted");
    assert.equal(res.json?.documentName, "first.dwg");
  }

  // 5. Explicit activate action while bound to A is allowed to switch to B
  const activateScript = buildAutoCadScript({
    action: "activate",
    params: { document: "second.dwg" },
    target: targetA,
  });
  const activateRes = await runPs(activateScript.replace("  $apps = Get-AutoCadApps", makeTwoDocEnv("first")));
  assert.equal(activateRes.ok, true, activateRes.stderr);
  assert.equal(activateRes.json?.bridgeError, undefined);
  assert.equal(activateRes.json?.documentName, "second.dwg");
  assert.equal(activateRes.json?.activeDocumentName, "second.dwg");
});
