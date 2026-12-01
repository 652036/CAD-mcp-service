// User strings are JSON data carried as base64, never PowerShell source.
export function buildAutoCadScript(request: object): string {
  const payload = Buffer.from(JSON.stringify(request), "utf8").toString("base64");
  return `$request = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')))\n` + String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
function Fail($code, $message) { throw ($code + ': ' + $message) }
function Format-Hwnd($raw) {
  if ($null -eq $raw) { return $null }
  $val = [Int64]$raw
  if ($val -eq 0) { return $null }
  if ($val -lt 0) {
    if ($val -ge [Int32]::MinValue) {
      return [string]([UInt64]([BitConverter]::ToUInt32([BitConverter]::GetBytes([Int32]$val), 0)))
    }
    return [string]([UInt64]([BitConverter]::ToUInt64([BitConverter]::GetBytes($val), 0)))
  }
  return [string]$val
}
function Test-ComBusyError($err) {
  $ex = if ($err -is [System.Management.Automation.ErrorRecord]) { $err.Exception } else { $err }
  while ($null -ne $ex) {
    try {
      $hr = $ex.HResult
      if ($hr -eq -2147418111 -or $hr -eq -2147417846) { return $true }
    } catch {}
    if ([string]$ex.Message -match '0x80010001|0x8001010A|RPC_E_CALL_REJECTED|RPC_E_SERVERCALL_RETRYLATER') { return $true }
    $ex = $ex.InnerException
  }
  return $false
}
function Test-ComUnavailableError($msg) {
  return ([string]$msg -match '0x800401E3|MK_E_UNAVAILABLE|0x800401F3|CO_E_CLASSSTRING')
}
function Convert-ComValue($val) {
  if ($null -eq $val) { return $null }
  if ($val -is [System.Management.Automation.PSObject]) {
    $val = $val.PSObject.BaseObject
  }
  if ($val -is [System.Array]) {
    $out = New-Object System.Collections.Generic.List[object]
    foreach ($elem in $val) {
      $out.Add((Convert-ComValue $elem))
    }
    return ,([object[]]$out.ToArray())
  }
  return $val
}
function Normalize-DocPath($p) {
  if ([string]::IsNullOrWhiteSpace($p)) { return '' }
  $s = ([string]$p).Trim().Replace('/', '\')
  if ($s.IndexOf('\') -ge 0 -or $s.IndexOf(':') -ge 0) {
    try { return [System.IO.Path]::GetFullPath($s) } catch { return $s }
  }
  return $s
}
function Get-WindowIdentity($app) {
  if ($null -eq $app) { Fail 'INVALID_WINDOW_HANDLE' 'AutoCAD COM instance is null.' }
  $rawHwnd = $app.HWND
  if ($null -eq $rawHwnd) { Fail 'INVALID_WINDOW_HANDLE' 'AutoCAD COM instance returned a null HWND.' }
  $handleInt64 = [Int64]$rawHwnd
  if ($handleInt64 -eq 0) { Fail 'INVALID_WINDOW_HANDLE' 'AutoCAD COM instance has HWND 0 (no active window).' }
  $formattedHwnd = Format-Hwnd $handleInt64
  [uint32]$ownerId = 0
  [void][CadMcpWindow]::GetWindowThreadProcessId([IntPtr]$handleInt64, [ref]$ownerId)
  if ($ownerId -eq 0) {
    Fail 'TARGET_WINDOW_NOT_FOUND' ('AutoCAD window handle ' + $formattedHwnd + ' has no accessible owning process in the current desktop session (window closed or on another desktop).')
  }
  $owner = Get-Process -Id $ownerId -ErrorAction Stop
  if ($owner.HasExited) { Fail 'TARGET_WINDOW_NOT_FOUND' 'AutoCAD owning process has exited.' }
  return @{ windowHandle = $formattedHwnd; processId = [int]$ownerId; processStartTime = $owner.StartTime.ToUniversalTime().ToString('o') }
}
function Get-RegisteredAutoCadProgIds {
  $candidates = New-Object System.Collections.Generic.List[string]
  $baseKey = $null
  try {
    $baseKey = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey('AutoCAD.Application')
    if ($null -ne $baseKey) {
      $curVerKey = $baseKey.OpenSubKey('CurVer')
      if ($null -ne $curVerKey) {
        $curVer = [string]$curVerKey.GetValue('')
        if ($curVer) { $candidates.Add($curVer) }
        $curVerKey.Dispose()
      }
    }
  } catch {} finally {
    if ($null -ne $baseKey) { $baseKey.Dispose() }
  }
  $known = @(
    'AutoCAD.Application',
    'AutoCAD.Application.26.1', 'AutoCAD.Application.26',
    'AutoCAD.Application.25.1', 'AutoCAD.Application.25',
    'AutoCAD.Application.24.3', 'AutoCAD.Application.24.2', 'AutoCAD.Application.24.1', 'AutoCAD.Application.24',
    'AutoCAD.Application.23.1', 'AutoCAD.Application.23',
    'AutoCAD.Application.22', 'AutoCAD.Application.21',
    'AutoCAD.Application.20.1', 'AutoCAD.Application.20',
    'AutoCAD.Application.19.1', 'AutoCAD.Application.19',
    'AutoCAD.Application.18.2', 'AutoCAD.Application.18.1', 'AutoCAD.Application.18'
  )
  foreach ($p in $known) {
    if (!$candidates.Contains($p)) { $candidates.Add($p) }
  }
  $progIds = New-Object System.Collections.Generic.List[string]
  $clsids = New-Object System.Collections.Generic.List[string]
  foreach ($progId in $candidates) {
    $sub = $null
    try {
      $sub = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey($progId)
      if ($null -ne $sub) {
        $progIds.Add($progId)
        $clsidKey = $sub.OpenSubKey('CLSID')
        if ($null -ne $clsidKey) {
          $clsid = [string]$clsidKey.GetValue('')
          if ($clsid -and !$clsids.Contains($clsid)) { $clsids.Add($clsid) }
          $clsidKey.Dispose()
        }
      }
    } catch {} finally {
      if ($null -ne $sub) { $sub.Dispose() }
    }
  }
  if ($progIds.Count -eq 0) {
    foreach ($p in @('AutoCAD.Application', 'AutoCAD.Application.25', 'AutoCAD.Application.24')) {
      $progIds.Add($p)
    }
  }
  return @{ progIds = [string[]]$progIds.ToArray(); clsids = [string[]]$clsids.ToArray() }
}
function Get-AutoCadApps {
  $reg = Get-RegisteredAutoCadProgIds
  $seen = @{}
  $apps = New-Object System.Collections.Generic.List[object]
  $comObjectsFound = 0
  $windowErrors = New-Object System.Collections.Generic.List[string]
  $comErrors = New-Object System.Collections.Generic.List[string]
  $unavailableErrors = New-Object System.Collections.Generic.List[string]

  $recordError = {
    param($label, $msg)
    if ($msg -match '0x800401F3|CO_E_CLASSSTRING') { return }
    if ($msg -match '^(INVALID_WINDOW_HANDLE|TARGET_WINDOW_NOT_FOUND):') {
      $windowErrors.Add($label + ': ' + $msg)
    } elseif (Test-ComUnavailableError $msg) {
      $unavailableErrors.Add($label + ': ' + $msg)
    } else {
      $comErrors.Add($label + ': ' + $msg)
    }
  }

  $tryAddCandidate = {
    param($label, $candidate)
    if ($null -eq $candidate) { return }
    $script:rotFoundCount += 1
    try {
      $identity = Get-WindowIdentity $candidate
      try {
        $null = $candidate.Visible
      } catch {
        if (!(Test-ComBusyError $_)) { throw }
      }
      if (!$seen.ContainsKey($identity.windowHandle)) {
        $seen[$identity.windowHandle] = $true
        $apps.Add(@{ app = $candidate; identity = $identity })
      }
    } catch {
      & $recordError $label $_.Exception.Message
    }
  }

  $script:rotFoundCount = 0
  try {
    $rotEntries = [CadMcpWindow]::EnumerateRotObjects($reg.clsids)
    foreach ($entry in $rotEntries) {
      if ($entry.Error) {
        & $recordError ('ROT:' + $entry.DisplayName) $entry.Error
        continue
      }
      if ($null -eq $entry.Instance) { continue }
      $candidate = $entry.Instance
      if ($entry.Kind -eq 'document') {
        $docApp = $null
        try { $docApp = $candidate.Application } catch {
          & $recordError ('ROT:' + $entry.DisplayName) $_.Exception.Message
          continue
        }
        if ($null -eq $docApp) { continue }
        $candidate = $docApp
      }
      & $tryAddCandidate ('ROT:' + $entry.DisplayName) $candidate
    }
  } catch {
    & $recordError 'ROT' $_.Exception.Message
  }

  foreach ($progId in $reg.progIds) {
    try {
      $candidate = [Runtime.InteropServices.Marshal]::GetActiveObject($progId)
      & $tryAddCandidate $progId $candidate
    } catch {
      & $recordError $progId $_.Exception.Message
    }
  }

  $comObjectsFound = $script:rotFoundCount
  if ($apps.Count -eq 0) {
    if (@(Get-Process -Name acad -ErrorAction SilentlyContinue).Count -gt 0) {
      $uniqCom = @($comErrors | Select-Object -Unique)
      $uniqWin = @($windowErrors | Select-Object -Unique)
      $uniqUnavail = @($unavailableErrors | Select-Object -Unique)
      if ($comObjectsFound -gt 0 -and $uniqWin.Count -gt 0 -and $uniqCom.Count -eq 0) {
        Fail 'TARGET_WINDOW_NOT_FOUND' ('AutoCAD COM responded, but no running instance exposed an accessible active window in this desktop session. ' + (($uniqWin | Select-Object -First 3) -join '; '))
      }
      $prioritized = @($uniqCom + $uniqWin | Select-Object -Unique)
      if ($prioritized.Count -eq 0) { $prioritized = $uniqUnavail }
      Fail 'AUTOCAD_UNAVAILABLE' ('AutoCAD is running but COM is unavailable. Wait for startup, close modal dialogs, and run the MCP host in the same Windows desktop session and privilege level. ' + (($prioritized | Select-Object -First 3) -join '; '))
    }
    Fail 'NO_RUNNING_AUTOCAD' 'Open desktop AutoCAD and a drawing first. This bridge does not launch or create documents automatically.'
  }
  return ,$apps
}
function Test-SameDocument($docA, $docB) {
  if ($null -eq $docA -or $null -eq $docB) { return $false }
  $hwndA = Format-Hwnd $docA.HWND
  $hwndB = Format-Hwnd $docB.HWND
  if ($hwndA -or $hwndB) {
    if ($hwndA -ne $hwndB) { return $false }
  }
  $pathA = Normalize-DocPath ([string]$docA.FullName)
  $pathB = Normalize-DocPath ([string]$docB.FullName)
  if ($pathA -or $pathB) {
    if ($pathA -ne $pathB) { return $false }
  }
  return ([string]$docA.Name -eq [string]$docB.Name)
}
function Find-Document($app, $name, $target) {
  $matches = New-Object System.Collections.Generic.List[object]
  $normTargetPath = if ($null -ne $target -and $target.documentPath) { Normalize-DocPath $target.documentPath } else { '' }
  $normQuery = if ($name) { Normalize-DocPath $name } else { '' }
  foreach ($item in $app.Documents) {
    $matchesTarget = $false
    $itemFullNorm = Normalize-DocPath ([string]$item.FullName)
    if ($null -ne $target) {
      if ($normTargetPath) { $matchesTarget = ($itemFullNorm -eq $normTargetPath) }
      else { $matchesTarget = ([string]$item.Name -eq [string]$target.documentName) }
      if ($matchesTarget -and $target.documentWindowHandle) {
        $itemHwnd = Format-Hwnd $item.HWND
        $targetDocHwnd = Format-Hwnd $target.documentWindowHandle
        if ($null -eq $targetDocHwnd) { $targetDocHwnd = [string]$target.documentWindowHandle }
        $matchesTarget = ($itemHwnd -eq $targetDocHwnd)
      }
    } else {
      $matchesTarget = ([string]$item.Name -eq [string]$name -or ($itemFullNorm -and $itemFullNorm -eq $normQuery))
    }
    if ($matchesTarget) { $matches.Add($item) }
  }
  if ($matches.Count -ne 1) { Fail 'TARGET_DOCUMENT_NOT_FOUND' 'The requested drawing is closed, renamed, or ambiguous. List documents and attach again; no other drawing was selected.' }
  return $matches[0]
}
function Get-Status($app, $doc, $identity) {
  $hasDoc = $null -ne $doc
  $busyDegraded = $false
  $visible = $false
  try { $visible = [bool]$app.Visible } catch { if (Test-ComBusyError $_) { $busyDegraded = $true } else { throw } }
  $caption = ''
  try { $caption = [string]$app.Caption } catch { if (Test-ComBusyError $_) { $busyDegraded = $true } else { throw } }
  $version = ''
  try { $version = [string]$app.Version } catch { if (Test-ComBusyError $_) { $busyDegraded = $true } else { throw } }
  $docCount = 0
  $active = $null
  try {
    $docCount = [int]$app.Documents.Count
    if ($docCount -gt 0) { $active = $app.ActiveDocument }
  } catch {
    if (Test-ComBusyError $_) { $busyDegraded = $true } else { throw }
  }
  $docHwnd = $null
  $docName = ''
  $docPath = ''
  $activeLayer = ''
  $layerCount = 0
  $modelSpaceCount = 0
  if ($hasDoc) {
    try { $docHwnd = Format-Hwnd $doc.HWND } catch { if (Test-ComBusyError $_) { $busyDegraded = $true } else { throw } }
    try { $docName = [string]$doc.Name } catch { if (Test-ComBusyError $_) { $busyDegraded = $true } else { throw } }
    try { $docPath = [string]$doc.FullName } catch { if (Test-ComBusyError $_) { $busyDegraded = $true } else { throw } }
    try { $activeLayer = [string]$doc.ActiveLayer.Name } catch { if (Test-ComBusyError $_) { $busyDegraded = $true } else { throw } }
    try { $layerCount = [int]$doc.Layers.Count } catch { if (Test-ComBusyError $_) { $busyDegraded = $true } else { throw } }
    try { $modelSpaceCount = [int]$doc.ModelSpace.Count } catch { if (Test-ComBusyError $_) { $busyDegraded = $true } else { throw } }
  }
  $activeDocName = ''
  if ($null -ne $active) {
    try { $activeDocName = [string]$active.Name } catch { if (Test-ComBusyError $_) { $busyDegraded = $true } else { throw } }
  }
  $isQuiescent = $false
  try {
    $isQuiescent = [bool]$app.GetAcadState().IsQuiescent
  } catch {
    if (Test-ComBusyError $_) { $isQuiescent = $false; $busyDegraded = $true } else { throw }
  }
  $commandActive = $null
  if ($hasDoc) {
    try {
      $commandActive = [int]$doc.GetVariable('CMDACTIVE')
    } catch {
      if (Test-ComBusyError $_) { $commandActive = $null; $isQuiescent = $false; $busyDegraded = $true } else { throw }
    }
  }
  if ($busyDegraded) { $isQuiescent = $false }
  return [pscustomobject]@{
    connected = $true; visible = $visible; caption = $caption; version = $version
    windowHandle = $identity.windowHandle; processId = $identity.processId; processStartTime = $identity.processStartTime
    documentWindowHandle = $docHwnd
    documentCount = $docCount; hasDocument = $hasDoc
    documentName = $docName
    documentPath = $docPath
    activeDocumentName = $activeDocName
    activeLayer = $activeLayer
    layerCount = $layerCount
    modelSpaceCount = $modelSpaceCount
    isQuiescent = $isQuiescent
    commandActive = $commandActive
    bound = $null -ne $request.target
  }
}
try {
  if (-not ('CadMcpWindow' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

public sealed class CadMcpRotEntry {
  public string DisplayName;
  public string Kind;
  public object Instance;
  public string Error;
}

public static class CadMcpWindow {
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);

  [DllImport("ole32.dll")]
  private static extern int GetRunningObjectTable(uint reserved, out IRunningObjectTable pprot);

  [DllImport("ole32.dll")]
  private static extern int CreateBindCtx(uint reserved, out IBindCtx ppbc);

  private static bool IsDrawingDisplayName(string name) {
    if (string.IsNullOrEmpty(name)) return false;
    string[] exts = new string[] { ".dwg", ".dxf", ".dwt", ".dws" };
    for (int i = 0; i < exts.Length; i++) {
      string ext = exts[i];
      if (name.EndsWith(ext, StringComparison.OrdinalIgnoreCase)) return true;
      if (name.IndexOf(ext + "!", StringComparison.OrdinalIgnoreCase) >= 0) return true;
    }
    return false;
  }

  public static List<CadMcpRotEntry> EnumerateRotObjects(string[] clsids) {
    var results = new List<CadMcpRotEntry>();
    IRunningObjectTable rot = null;
    IEnumMoniker enumMoniker = null;
    IBindCtx ctx = null;
    try {
      if (GetRunningObjectTable(0, out rot) != 0 || rot == null) return results;
      if (CreateBindCtx(0, out ctx) != 0 || ctx == null) return results;
      rot.EnumRunning(out enumMoniker);
      if (enumMoniker == null) return results;
      IMoniker[] monikers = new IMoniker[1];
      while (enumMoniker.Next(1, monikers, IntPtr.Zero) == 0) {
        IMoniker moniker = monikers[0];
        if (moniker == null) continue;
        try {
          string displayName = null;
          try { moniker.GetDisplayName(ctx, null, out displayName); } catch {}
          if (string.IsNullOrEmpty(displayName)) continue;
          string kind = null;
          if (clsids != null) {
            for (int i = 0; i < clsids.Length; i++) {
              string clsid = clsids[i];
              if (!string.IsNullOrEmpty(clsid) && displayName.IndexOf(clsid, StringComparison.OrdinalIgnoreCase) >= 0) {
                kind = "clsid";
                break;
              }
            }
          }
          if (kind == null && IsDrawingDisplayName(displayName)) {
            kind = "document";
          }
          if (kind == null) continue;
          var entry = new CadMcpRotEntry();
          entry.DisplayName = displayName;
          entry.Kind = kind;
          try {
            object instance;
            int hr = rot.GetObject(moniker, out instance);
            if (hr == 0 && instance != null) {
              entry.Instance = instance;
            } else {
              entry.Error = "ROT GetObject failed (HRESULT: 0x" + hr.ToString("X8") + ")";
            }
          } catch (Exception ex) {
            entry.Error = ex.Message;
          }
          results.Add(entry);
        } finally {
          try { Marshal.ReleaseComObject(moniker); } catch {}
          monikers[0] = null;
        }
      }
    } finally {
      if (enumMoniker != null) { try { Marshal.ReleaseComObject(enumMoniker); } catch {} }
      if (ctx != null) { try { Marshal.ReleaseComObject(ctx); } catch {} }
      if (rot != null) { try { Marshal.ReleaseComObject(rot); } catch {} }
    }
    return results;
  }
}
'@
  }
  $apps = Get-AutoCadApps
  $params = $request.params
  $target = $request.target
  if ($request.action -eq 'documents') {
    $applicationInfos = New-Object System.Collections.Generic.List[object]
    $documentInfos = New-Object System.Collections.Generic.List[object]
    foreach ($entry in $apps) {
      $app = $entry.app
      $applicationInfos.Add([pscustomobject]@{ windowHandle = $entry.identity.windowHandle; processId = $entry.identity.processId; caption = [string]$app.Caption; version = [string]$app.Version })
      foreach ($item in $app.Documents) {
        $documentInfos.Add([pscustomobject]@{ windowHandle = $entry.identity.windowHandle; processId = $entry.identity.processId; name = [string]$item.Name; path = [string]$item.FullName; active = [bool]$item.Active; readOnly = [bool]$item.ReadOnly; saved = [bool]$item.Saved })
      }
    }
    $result = @{ applications = @($applicationInfos.ToArray()); documents = @($documentInfos.ToArray()) }
  } else {
    $wantedHandle = if ($null -ne $target) { $target.windowHandle } else { $params.windowHandle }
    $choices = @($apps | Where-Object { !$wantedHandle -or $_.identity.windowHandle -eq $wantedHandle })
    if ($choices.Count -eq 0) { Fail 'TARGET_WINDOW_NOT_FOUND' 'The attached AutoCAD window is no longer reachable through COM. List documents and attach again.' }
    if ($choices.Count -gt 1) { Fail 'AMBIGUOUS_AUTOCAD' ('Multiple AutoCAD windows are reachable. Attach with windowHandle: ' + (($choices | ForEach-Object { $_.identity.windowHandle }) -join ', ')) }
    $acad = $choices[0].app
    $identity = $choices[0].identity
    if ($null -ne $target -and ($target.processId -ne $identity.processId -or $target.processStartTime -cne $identity.processStartTime)) {
      Fail 'TARGET_WINDOW_NOT_FOUND' 'AutoCAD process identity changed. Attach again before operating.'
    }
    $doc = $null
    try {
      if ($null -ne $target -and $request.action -notin @('attach', 'activate')) {
        $doc = Find-Document $acad $null $target
        if ($params.document) {
          $requestedDoc = $null
          try {
            $requestedDoc = Find-Document $acad $params.document $null
          } catch {
            if (Test-ComBusyError $_) { throw }
            $requestedDoc = $null
          }
          if ($null -eq $requestedDoc -or !(Test-SameDocument $doc $requestedDoc)) {
            $boundLabel = if ($doc.FullName) { [string]$doc.FullName } else { [string]$doc.Name }
            Fail 'TARGET_DOCUMENT_MISMATCH' ("Requested document '" + [string]$params.document + "' does not match the bound drawing '" + $boundLabel + "'. Call autocad_activate_document or autocad_attach explicitly to switch drawings.")
          }
        }
      } elseif ($params.document) {
        $doc = Find-Document $acad $params.document $null
      } elseif ($null -ne $target) {
        $doc = Find-Document $acad $null $target
      } elseif ($acad.Documents.Count -gt 0) {
        $doc = $acad.ActiveDocument
      }
    } catch {
      if ($request.action -eq 'status' -and (Test-ComBusyError $_)) { $doc = $null }
      else { throw }
    }
    if ($null -eq $doc -and $request.action -ne 'status') { Fail 'NO_DOCUMENT' 'AutoCAD is connected but has no open drawing. Open a drawing, then attach.' }
    switch ($request.action) {
      'status' { $result = Get-Status $acad $doc $identity }
      { $_ -in 'attach', 'activate' } {
        if ($request.action -eq 'activate' -or $params.activate) {
          $canActivate = $false
          try { $canActivate = [bool]$acad.GetAcadState().IsQuiescent } catch {
            if (Test-ComBusyError $_) { Fail 'AUTOCAD_BUSY' 'AutoCAD rejected the COM call while checking idle state (a modal dialog or active command may be open).' }
            throw
          }
          if (!$canActivate) { Fail 'AUTOCAD_BUSY' 'Finish the current command or modal dialog before switching drawings.' }
          $acad.Visible = $true
          $doc.Activate()
        }
        $result = Get-Status $acad $doc $identity
      }
      'layers' {
        $items = New-Object System.Collections.Generic.List[object]
        foreach ($layer in $doc.Layers) {
          $layerColor = $null
          try {
            $rawColor = $layer.Color
            if ($null -ne $rawColor -and [string]$rawColor -ne '') { $layerColor = [int]$rawColor }
          } catch { $layerColor = $null }
          $items.Add([pscustomobject]@{ name = [string]$layer.Name; frozen = [bool]$layer.Freeze; on = [bool]$layer.LayerOn; locked = [bool]$layer.Lock; color = $layerColor })
          if ($items.Count -ge $params.limit) { break }
        }
        $result = @($items.ToArray())
      }
      'entities' {
        $items = New-Object System.Collections.Generic.List[object]
        foreach ($entity in $doc.ModelSpace) {
          if ($params.layer -and [string]$entity.Layer -ne $params.layer) { continue }
          if ($params.objectName -and [string]$entity.ObjectName -ne $params.objectName) { continue }
          $items.Add([pscustomobject]@{ handle = [string]$entity.Handle; objectName = [string]$entity.ObjectName; layer = [string]$entity.Layer })
          if ($items.Count -ge $params.limit) { break }
        }
        $result = @($items.ToArray())
      }
      'variables' {
        $result = @{}
        foreach ($name in $params.names) {
          $varName = [string]$name
          try {
            $rawVal = $doc.GetVariable($varName)
            $result[$varName] = Convert-ComValue $rawVal
          } catch {
            if (Test-ComBusyError $_) {
              Fail 'AUTOCAD_BUSY' ("AutoCAD is busy while reading system variable '" + $varName + "': " + $_.Exception.Message)
            }
            Fail 'INVALID_SYSTEM_VARIABLE' ("Failed to read system variable '" + $varName + "': " + $_.Exception.Message)
          }
        }
      }
      'command' {
        if ($null -eq $target -and !$params.document -and !$params.allowUnbound) {
          Fail 'AUTOCAD_NOT_ATTACHED' 'No AutoCAD drawing is attached. Call autocad_attach first, or explicitly pass document or allowUnbound: true before sending commands.'
        }
        if ((Format-Hwnd $acad.ActiveDocument.HWND) -ne (Format-Hwnd $doc.HWND)) {
          Fail 'TARGET_NOT_ACTIVE' 'The bound drawing is not active. Use autocad_activate_document explicitly before sending commands.'
        }
        $cancelActive = [bool]$params.cancelActive
        if (!$cancelActive) {
          $isReady = $false
          $cmdActiveBefore = 0
          try {
            $isReady = [bool]$acad.GetAcadState().IsQuiescent
            $cmdActiveBefore = [int]$doc.GetVariable('CMDACTIVE')
          } catch {
            if (Test-ComBusyError $_) { Fail 'AUTOCAD_BUSY' 'AutoCAD rejected the COM call (a modal dialog or active command may be blocking input).' }
            throw
          }
          if (!$isReady -or $cmdActiveBefore -ne 0) {
            Fail 'AUTOCAD_BUSY' 'AutoCAD is busy or awaiting input. Finish or cancel the current command in AutoCAD (or pass cancelActive: true) before sending another.'
          }
        }
        $text = [string]$params.command
        if (!$text.EndsWith([string][char]13) -and !$text.EndsWith([string][char]10) -and !$text.EndsWith(' ') -and !$text.EndsWith([string][char]3) -and !$text.EndsWith([string][char]27)) {
          $text += [char]13
        }
        if ($cancelActive -and !$text.StartsWith([string][char]3)) {
          $text = ([string][char]3 + [string][char]3) + $text
        }
        # A mutation is submitted exactly once. Never retry after an ambiguous COM failure.
        try {
          $doc.SendCommand($text)
        } catch {
          if (Test-ComBusyError $_) { Fail 'AUTOCAD_BUSY' ('AutoCAD rejected SendCommand (a modal dialog may be blocking input): ' + $_.Exception.Message) }
          throw
        }
        $state = 'submitted'
        $idle = $null
        $commandActive = $null
        if ($params.waitForIdle) {
          $watch = [Diagnostics.Stopwatch]::StartNew()
          $state = 'timeout'
          $sawBusy = $false
          $consecutiveIdle = 0
          $minSettleMs = [Math]::Min(300, [int]($params.timeoutMs / 2))
          $initialDelayMs = [Math]::Min(150, [int]($params.timeoutMs / 4))
          if ($initialDelayMs -gt 0) { Start-Sleep -Milliseconds $initialDelayMs }
          while ($watch.ElapsedMilliseconds -lt $params.timeoutMs) {
            try {
              $idle = [bool]$acad.GetAcadState().IsQuiescent
              $commandActive = [int]$doc.GetVariable('CMDACTIVE')
              if ($idle -and $commandActive -eq 0) {
                $consecutiveIdle += 1
                if (($sawBusy -and $consecutiveIdle -ge 2) -or (!$sawBusy -and $consecutiveIdle -ge 3 -and $watch.ElapsedMilliseconds -ge $minSettleMs)) {
                  $state = 'idle_observed'
                  break
                }
              } else {
                $sawBusy = $true
                $consecutiveIdle = 0
              }
            } catch {
              $sawBusy = $true
              $consecutiveIdle = 0
              $idle = $null
              $commandActive = $null
            }
            if ($watch.ElapsedMilliseconds -ge $params.timeoutMs) { break }
            Start-Sleep -Milliseconds 50
          }
        }
        $result = @{ command = $params.command; documentName = [string]$doc.Name; documentPath = [string]$doc.FullName; state = $state; commandActive = $commandActive; isQuiescent = $idle }
      }
      default { Fail 'INVALID_ACTION' 'Unknown bridge action.' }
    }
  }
  ConvertTo-Json -InputObject $result -Compress -Depth 10
} catch {
  $message = $_.Exception.Message
  $code = 'AUTOCAD_ERROR'
  if ($message -match '(?s)^([A-Z_]+): (.*)$') { $code = $Matches[1]; $message = $Matches[2] }
  @{ bridgeError = @{ code = $code; message = $message } } | ConvertTo-Json -Compress -Depth 5
}
`;
}
