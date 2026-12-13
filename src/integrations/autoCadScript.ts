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
  "WEBLOAD", "SAVEAS", "WBLOCK", "DXFOUT", "OPEN", "PLOT",
  "LEGACYCODESEARCH", "FILEDIA", "CMDDIA",
]);

export const ZERO_ARG_AUTOCAD_COMMANDS: ReadonlySet<string> = new Set([
  "REGEN", "RE", "REGENALL", "REA",
  "REDRAW", "R", "REDRAWALL",
  "REDO", "QSAVE",
  "MSPACE", "MS", "PSPACE", "PS",
]);

export const SAFE_PROMPT_OPTIONS: ReadonlySet<string> = new Set([
  "ALL", "EXTENTS", "PREVIOUS", "WINDOW", "CENTER", "OBJECT", "SCALE", "DYNAMIC",
  "YES", "NO", "Y", "N", "ON", "OFF", "MAKE", "SET", "NEW", "FREEZE", "THAW",
  "LOCK", "UNLOCK", "CLOSE", "WIDTH", "LENGTH", "DIAMETER", "RADIUS",
  "2P", "3P", "TTR", "REFERENCE", "MULTIPLE", "THROUGH", "LAST", "CROSSING",
  "FENCE", "W", "D", "K", "G", "V", "Q",
]);

// ZOOM accepts a numeric scale relative to the current view (x) or paper space (xp).
export const AUTOCAD_ZOOM_SCALE_RE = /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)xp?$/i;

function toPsStringList(values: ReadonlySet<string>): string {
  return [...values].map((v) => `'${v}'`).join(",");
}

// User strings are JSON data carried as base64, never PowerShell source.
const AUTOCAD_CORE_FUNCTIONS = String.raw`
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8NoBom; $OutputEncoding = $utf8NoBom
function Fail($code, $message) { throw ($code + ': ' + $message) }
function Format-Hwnd($raw) {
  if ($null -eq $raw) { return $null }
  $v = [Int64]$raw; if ($v -eq 0) { return $null }
  if ($v -lt 0) {
    if ($v -ge [Int32]::MinValue) { return [string]([UInt64]([BitConverter]::ToUInt32([BitConverter]::GetBytes([Int32]$v), 0))) }
    return [string]([UInt64]([BitConverter]::ToUInt64([BitConverter]::GetBytes($v), 0)))
  }
  return [string]$v
}
function Test-ComBusyError($err) {
  $ex = if ($err -is [System.Management.Automation.ErrorRecord]) { $err.Exception } else { $err }
  while ($null -ne $ex) {
    try { if ($ex.HResult -eq -2147418111 -or $ex.HResult -eq -2147417846) { return $true } } catch {}
    if ([string]$ex.Message -match '0x80010001|0x8001010A|RPC_E_CALL_REJECTED|RPC_E_SERVERCALL_RETRYLATER') { return $true }
    $ex = $ex.InnerException
  }
  return $false
}
function Test-ComUnavailableError($msg) { return ([string]$msg -match '0x800401E3|MK_E_UNAVAILABLE|0x800401F3|CO_E_CLASSSTRING') }
function Convert-ComValue($val) {
  if ($null -eq $val) { return $null }
  if ($val -is [System.Management.Automation.PSObject]) { $val = $val.PSObject.BaseObject }
  if ($val -is [System.Array]) {
    $out = New-Object System.Collections.Generic.List[object]
    foreach ($elem in $val) { $out.Add((Convert-ComValue $elem)) }
    return ,([object[]]$out.ToArray())
  }
  return $val
}
function Normalize-DocPath($p) {
  if ([string]::IsNullOrWhiteSpace($p)) { return '' }
  $s = ([string]$p).Trim().Replace('/', '\')
  if ($s.IndexOf('\') -ge 0 -or $s.IndexOf(':') -ge 0) { try { return [System.IO.Path]::GetFullPath($s) } catch { return $s } }
  return $s
}
function Get-WindowIdentity($app, $h64 = $null, $fmt = $null) {
  if ($null -eq $app) { Fail 'INVALID_WINDOW_HANDLE' 'AutoCAD COM instance is null.' }
  if ($null -eq $h64) {
    $rawHwnd = $app.HWND; if ($null -eq $rawHwnd) { Fail 'INVALID_WINDOW_HANDLE' 'AutoCAD COM instance returned a null HWND.' }
    $h64 = [Int64]$rawHwnd; if ($h64 -eq 0) { Fail 'INVALID_WINDOW_HANDLE' 'AutoCAD COM instance has HWND 0 (no active window).' }
  }
  if ($null -eq $fmt) { $fmt = Format-Hwnd $h64 }
  [uint32]$ownerId = 0
  [void][CadMcpWindow]::GetWindowThreadProcessId([IntPtr]$h64, [ref]$ownerId)
  if ($ownerId -eq 0) { Fail 'TARGET_WINDOW_NOT_FOUND' ('AutoCAD window handle ' + $fmt + ' has no accessible owning process in the current desktop session (window closed or on another desktop).') }
  $owner = Get-Process -Id $ownerId -ErrorAction Stop
  if ($owner.HasExited) { Fail 'TARGET_WINDOW_NOT_FOUND' 'AutoCAD owning process has exited.' }
  return @{ windowHandle = $fmt; rawWindowHandle = $h64; processId = [int]$ownerId; processStartTime = $owner.StartTime.ToUniversalTime().ToString('o') }
}
$script:cachedAutoCadProgIds = $null
function Get-RegisteredAutoCadProgIds([switch]$ForceRefresh) {
  if (-not $ForceRefresh -and $null -ne $script:cachedAutoCadProgIds) { return $script:cachedAutoCadProgIds }
  $cands = New-Object System.Collections.Generic.List[string]; $baseKey = $null
  try {
    $baseKey = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey('AutoCAD.Application')
    if ($null -ne $baseKey) { $cv = $baseKey.OpenSubKey('CurVer'); if ($null -ne $cv) { $v = [string]$cv.GetValue(''); if ($v) { $cands.Add($v) }; $cv.Dispose() } }
  } catch {} finally { if ($null -ne $baseKey) { $baseKey.Dispose() } }
  foreach ($p in @('AutoCAD.Application','AutoCAD.Application.26.1','AutoCAD.Application.26','AutoCAD.Application.25.1','AutoCAD.Application.25','AutoCAD.Application.24.3','AutoCAD.Application.24.2','AutoCAD.Application.24.1','AutoCAD.Application.24','AutoCAD.Application.23.1','AutoCAD.Application.23','AutoCAD.Application.22','AutoCAD.Application.21','AutoCAD.Application.20.1','AutoCAD.Application.20','AutoCAD.Application.19.1','AutoCAD.Application.19','AutoCAD.Application.18.2','AutoCAD.Application.18.1','AutoCAD.Application.18')) {
    if (!$cands.Contains($p)) { $cands.Add($p) }
  }
  $progIds = New-Object System.Collections.Generic.List[string]; $clsids = New-Object System.Collections.Generic.List[string]
  foreach ($pid0 in $cands) {
    $sub = $null
    try {
      $sub = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey($pid0)
      if ($null -ne $sub) {
        $progIds.Add($pid0); $ck = $sub.OpenSubKey('CLSID')
        if ($null -ne $ck) { $c = [string]$ck.GetValue(''); if ($c -and !$clsids.Contains($c)) { $clsids.Add($c) }; $ck.Dispose() }
      }
    } catch {} finally { if ($null -ne $sub) { $sub.Dispose() } }
  }
  if ($progIds.Count -eq 0) { foreach ($p in @('AutoCAD.Application','AutoCAD.Application.25','AutoCAD.Application.24')) { $progIds.Add($p) } }
  $script:cachedAutoCadProgIds = @{ progIds = [string[]]$progIds.ToArray(); clsids = [string[]]$clsids.ToArray() }
  return $script:cachedAutoCadProgIds
}
function Find-AutoCadAppsWithRegistry($reg) {
  $seen = @{}; $apps = New-Object System.Collections.Generic.List[object]
  $winErrs = New-Object System.Collections.Generic.List[string]; $comErrs = New-Object System.Collections.Generic.List[string]; $unErrs = New-Object System.Collections.Generic.List[string]
  $recErr = {
    param($l, $m)
    if ($m -match '0x800401F3|CO_E_CLASSSTRING') { return }
    if ($m -match '^(INVALID_WINDOW_HANDLE|TARGET_WINDOW_NOT_FOUND):') { $winErrs.Add($l + ': ' + $m) }
    elseif (Test-ComUnavailableError $m) { $unErrs.Add($l + ': ' + $m) }
    else { $comErrs.Add($l + ': ' + $m) }
  }
  $tryAdd = {
    param($l, $cand)
    if ($null -eq $cand) { return }; $script:rotFoundCount += 1
    try {
      $rawHwnd = $cand.HWND
      if ($null -eq $rawHwnd) { Fail 'INVALID_WINDOW_HANDLE' 'AutoCAD COM instance returned a null HWND.' }
      $h64 = [Int64]$rawHwnd
      if ($h64 -eq 0) { Fail 'INVALID_WINDOW_HANDLE' 'AutoCAD COM instance has HWND 0 (no active window).' }
      $fmt = Format-Hwnd $h64
      if ($seen.ContainsKey($fmt)) { return }
      $id = Get-WindowIdentity $cand $h64 $fmt
      try { $null = $cand.Visible } catch { if (!(Test-ComBusyError $_)) { throw } }
      $seen[$id.windowHandle] = $true; $apps.Add(@{ app = $cand; identity = $id })
    } catch { & $recErr $l $_.Exception.Message }
  }
  $script:rotFoundCount = 0
  try {
    foreach ($entry in [CadMcpWindow]::EnumerateRotObjects($reg.clsids)) {
      if ($entry.Error) { & $recErr ('ROT:' + $entry.DisplayName) $entry.Error; continue }
      if ($null -eq $entry.Instance) { continue }
      $cand = $entry.Instance
      if ($entry.Kind -eq 'document') {
        try { $cand = $cand.Application } catch { & $recErr ('ROT:' + $entry.DisplayName) $_.Exception.Message; continue }
        if ($null -eq $cand) { continue }
      }
      & $tryAdd ('ROT:' + $entry.DisplayName) $cand
    }
  } catch { & $recErr 'ROT' $_.Exception.Message }
  foreach ($pid0 in $reg.progIds) {
    try { & $tryAdd $pid0 ([Runtime.InteropServices.Marshal]::GetActiveObject($pid0)) } catch { & $recErr $pid0 $_.Exception.Message }
  }
  return @{ apps = $apps; winErrs = $winErrs; comErrs = $comErrs; unErrs = $unErrs }
}
function Get-AutoCadApps {
  $usedCachedReg = ($null -ne $script:cachedAutoCadProgIds)
  $reg = Get-RegisteredAutoCadProgIds
  $probe = Find-AutoCadAppsWithRegistry $reg
  if ($probe.apps.Count -eq 0 -and $usedCachedReg) {
    $reg = Get-RegisteredAutoCadProgIds -ForceRefresh
    $probe = Find-AutoCadAppsWithRegistry $reg
  }
  $apps = $probe.apps; $winErrs = $probe.winErrs; $comErrs = $probe.comErrs; $unErrs = $probe.unErrs
  if ($apps.Count -eq 0) {
    if (@(Get-Process -Name acad -ErrorAction SilentlyContinue).Count -gt 0) {
      $uCom = @($comErrs | Select-Object -Unique); $uWin = @($winErrs | Select-Object -Unique); $uUn = @($unErrs | Select-Object -Unique)
      if ($script:rotFoundCount -gt 0 -and $uWin.Count -gt 0 -and $uCom.Count -eq 0) {
        Fail 'TARGET_WINDOW_NOT_FOUND' ('AutoCAD COM responded, but no running instance exposed an accessible active window in this desktop session. ' + (($uWin | Select-Object -First 3) -join '; '))
      }
      $pri = @($uCom + $uWin | Select-Object -Unique); if ($pri.Count -eq 0) { $pri = $uUn }
      Fail 'AUTOCAD_UNAVAILABLE' ('AutoCAD is running but COM is unavailable. Wait for startup, close modal dialogs, and run the MCP host in the same Windows desktop session and privilege level. ' + (($pri | Select-Object -First 3) -join '; '))
    }
    Fail 'NO_RUNNING_AUTOCAD' 'Open desktop AutoCAD and a drawing first. This bridge does not launch or create documents automatically.'
  }
  return ,$apps
}
function Test-SameDocument($a, $b) {
  if ($null -eq $a -or $null -eq $b) { return $false }
  $hA = Format-Hwnd $a.HWND; $hB = Format-Hwnd $b.HWND
  if (($hA -or $hB) -and $hA -ne $hB) { return $false }
  $pA = Normalize-DocPath ([string]$a.FullName); $pB = Normalize-DocPath ([string]$b.FullName)
  if (($pA -or $pB) -and $pA -ne $pB) { return $false }
  return ([string]$a.Name -eq [string]$b.Name)
}
function Find-Document($app, $name, $target) {
  $matches = New-Object System.Collections.Generic.List[object]
  $normT = if ($null -ne $target -and $target.documentPath) { Normalize-DocPath $target.documentPath } else { '' }
  $normQ = if ($name) { Normalize-DocPath $name } else { '' }
  foreach ($item in $app.Documents) {
    $ok = $false; $full = Normalize-DocPath ([string]$item.FullName)
    if ($null -ne $target) {
      $ok = if ($normT) { $full -eq $normT } else { [string]$item.Name -eq [string]$target.documentName }
      if ($ok -and $target.documentWindowHandle) {
        $th = Format-Hwnd $target.documentWindowHandle; if ($null -eq $th) { $th = [string]$target.documentWindowHandle }
        $ok = ((Format-Hwnd $item.HWND) -eq $th)
      }
    } else { $ok = ([string]$item.Name -eq [string]$name -or ($full -and $full -eq $normQ)) }
    if ($ok) { $matches.Add($item) }
  }
  if ($matches.Count -ne 1) { Fail 'TARGET_DOCUMENT_NOT_FOUND' 'The requested drawing is closed, renamed, or ambiguous. List documents and attach again; no other drawing was selected.' }
  return $matches[0]
}
function Clear-BoundComCache {
  $script:boundAppCache = $null
  $script:boundDocCache = $null
}
function Update-BoundComCache($app, $identity, $doc) {
  if ($null -eq $app -or $null -eq $identity) { return }
  $script:boundAppCache = @{ app = $app; identity = $identity }
  if ($null -ne $doc) {
    $script:boundDocCache = @{ windowHandle = $identity.windowHandle; doc = $doc }
  } elseif ($null -ne $script:boundDocCache -and $script:boundDocCache.windowHandle -ne $identity.windowHandle) {
    $script:boundDocCache = $null
  }
}
function Resolve-BoundAppFromCache($target) {
  if ($null -eq $target -or $null -eq $script:boundAppCache) { return $null }
  $cachedApp = $script:boundAppCache.app
  $cachedId = $script:boundAppCache.identity
  if ($null -eq $cachedApp -or $null -eq $cachedId) { Clear-BoundComCache; return $null }
  if ($cachedId.windowHandle -ne $target.windowHandle -or
      [int]$cachedId.processId -ne [int]$target.processId -or
      $cachedId.processStartTime -cne $target.processStartTime) {
    Clear-BoundComCache; return $null
  }
  try {
    [uint32]$ownerId = 0
    [void][CadMcpWindow]::GetWindowThreadProcessId([IntPtr]$cachedId.rawWindowHandle, [ref]$ownerId)
    if ($ownerId -eq 0 -or [int]$ownerId -ne [int]$target.processId) { Clear-BoundComCache; return $null }
    $owner = Get-Process -Id $ownerId -ErrorAction Stop
    if ($owner.HasExited -or $owner.StartTime.ToUniversalTime().ToString('o') -cne $target.processStartTime) {
      Clear-BoundComCache; return $null
    }
  } catch { Clear-BoundComCache; return $null }
  $rawHwnd = $null; $hwndBusy = $false
  try { $rawHwnd = $cachedApp.HWND } catch {
    if (Test-ComBusyError $_) { $hwndBusy = $true } else { Clear-BoundComCache; return $null }
  }
  if (-not $hwndBusy) {
    if ($null -eq $rawHwnd) { Clear-BoundComCache; return $null }
    $h64 = [Int64]$rawHwnd
    if ($h64 -eq 0 -or (Format-Hwnd $h64) -ne $target.windowHandle) { Clear-BoundComCache; return $null }
    try { $null = $cachedApp.Visible } catch {
      if (!(Test-ComBusyError $_)) { Clear-BoundComCache; return $null }
    }
  }
  return @{ app = $cachedApp; identity = $cachedId }
}
function Resolve-BoundDocFromCache($windowHandle, $target) {
  if ($null -eq $target -or $null -eq $script:boundDocCache) { return $null }
  if ($script:boundDocCache.windowHandle -ne $windowHandle) { $script:boundDocCache = $null; return $null }
  $cachedDoc = $script:boundDocCache.doc
  if ($null -eq $cachedDoc) { $script:boundDocCache = $null; return $null }
  $normT = if ($target.documentPath) { Normalize-DocPath $target.documentPath } else { '' }
  $targetDocHwnd = if ($target.documentWindowHandle) {
    $th = Format-Hwnd $target.documentWindowHandle
    if ($null -eq $th) { [string]$target.documentWindowHandle } else { $th }
  } else { $null }
  if (-not $targetDocHwnd -and -not $normT) { return $null }
  try {
    $docName = [string]$cachedDoc.Name
    $docFull = Normalize-DocPath ([string]$cachedDoc.FullName)
    $docHwnd = Format-Hwnd $cachedDoc.HWND
  } catch {
    if (Test-ComBusyError $_) { throw }
    $script:boundDocCache = $null; return $null
  }
  if ($targetDocHwnd -and $docHwnd -ne $targetDocHwnd) { $script:boundDocCache = $null; return $null }
  if ($normT) {
    if ($docFull -ne $normT) { $script:boundDocCache = $null; return $null }
  } elseif ($docName -ne [string]$target.documentName) {
    $script:boundDocCache = $null; return $null
  }
  if ($target.documentName -and $docName -ne [string]$target.documentName) { $script:boundDocCache = $null; return $null }
  return $cachedDoc
}
function Test-DocumentParamMatchesBound($app, $doc, $docParam) {
  $normQ = Normalize-DocPath $docParam
  $docFull = Normalize-DocPath ([string]$doc.FullName)
  $isPathQuery = ($normQ.IndexOf('\') -ge 0 -or $normQ.IndexOf(':') -ge 0)
  if ($isPathQuery -and $docFull -and $docFull -eq $normQ) { return $true }
  if (-not $isPathQuery -and [string]$doc.Name -eq [string]$docParam -and [int]$app.Documents.Count -eq 1) { return $true }
  return $false
}
function Get-Status($app, $doc, $identity) {
  $hasDoc = $null -ne $doc; $script:busyDeg = $false
  $tryVal = { param($fb, $fn) try { & $fn } catch { if (Test-ComBusyError $_) { $script:busyDeg = $true; return $fb } throw } }
  $visible = & $tryVal $false { [bool]$app.Visible }; $caption = & $tryVal '' { [string]$app.Caption }; $version = & $tryVal '' { [string]$app.Version }
  $docCount = 0; $active = $null
  try { $docCount = [int]$app.Documents.Count; if ($docCount -gt 0) { $active = $app.ActiveDocument } } catch { if (Test-ComBusyError $_) { $script:busyDeg = $true } else { throw } }
  $docHwnd = if ($hasDoc) { & $tryVal $null { Format-Hwnd $doc.HWND } } else { $null }
  $docName = if ($hasDoc) { & $tryVal '' { [string]$doc.Name } } else { '' }
  $docPath = if ($hasDoc) { & $tryVal '' { [string]$doc.FullName } } else { '' }
  $activeLayer = if ($hasDoc) { & $tryVal '' { [string]$doc.ActiveLayer.Name } } else { '' }
  $layerCount = if ($hasDoc) { & $tryVal 0 { [int]$doc.Layers.Count } } else { 0 }
  $modelSpaceCount = if ($hasDoc) { & $tryVal 0 { [int]$doc.ModelSpace.Count } } else { 0 }
  $activeDocName = if ($null -ne $active) { & $tryVal '' { [string]$active.Name } } else { '' }
  $isQuiescent = & $tryVal $false { [bool]$app.GetAcadState().IsQuiescent }
  $commandActive = if ($hasDoc) { & $tryVal $null { [int]$doc.GetVariable('CMDACTIVE') } } else { $null }
  if ($script:busyDeg) { $isQuiescent = $false }
  return [pscustomobject]@{
    connected = $true; visible = $visible; caption = $caption; version = $version
    windowHandle = $identity.windowHandle; processId = $identity.processId; processStartTime = $identity.processStartTime
    documentWindowHandle = $docHwnd; documentCount = $docCount; hasDocument = $hasDoc
    documentName = $docName; documentPath = $docPath; activeDocumentName = $activeDocName
    activeLayer = $activeLayer; layerCount = $layerCount; modelSpaceCount = $modelSpaceCount
    isQuiescent = $isQuiescent; commandActive = $commandActive; bound = $null -ne $request.target
  }
}
function Assert-SafeAutoCadCommand($raw) {
  if ([string]::IsNullOrWhiteSpace($raw)) { Fail 'INVALID_ARGUMENT' 'AutoCAD command must not be empty.' }
  $allowed = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($c in @(${toPsStringList(ALLOWED_AUTOCAD_COMMANDS)})) { [void]$allowed.Add($c) }
  $blocked = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($c in @(${toPsStringList(BLOCKED_AUTOCAD_COMMANDS)})) { [void]$blocked.Add($c) }
  $zeroArg = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($c in @(${toPsStringList(ZERO_ARG_AUTOCAD_COMMANDS)})) { [void]$zeroArg.Add($c) }
  $safeOpts = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($c in @(${toPsStringList(SAFE_PROMPT_OPTIONS)})) { [void]$safeOpts.Add($c) }
  if ($env:CAD_MCP_AUTOCAD_EXTRA_COMMANDS) {
    foreach ($part in ($env:CAD_MCP_AUTOCAD_EXTRA_COMMANDS -split ',')) {
      $en = ($part.Trim() -replace "^['_.-]+", '').ToUpperInvariant()
      if ($en -and $en -cmatch '^[A-Z0-9_-]+$' -and -not $blocked.Contains($en)) { [void]$allowed.Add($en) }
    }
  }
  $coordRe = '^[@#]?[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[,<][-+]?(?:\d+(?:\.\d+)?|\.\d+)){0,2}$'
  $zoomScaleRe = '${AUTOCAD_ZOOM_SCALE_RE.source}'
  $explicitCmdRe = "^(?:'|_[.-]|[.-]_|\.[A-Za-z_]|-[A-Za-z]|_[A-Za-z])"
  $lines = New-Object 'System.Collections.Generic.List[object]'
  $cur = New-Object 'System.Collections.Generic.List[object]'
  $lines.Add($cur)
  $i = 0
  while ($i -lt $raw.Length) {
    $ch = $raw[$i]
    if ($ch -eq [char]13 -or $ch -eq [char]10) {
      if ($ch -eq [char]13 -and ($i + 1) -lt $raw.Length -and $raw[$i + 1] -eq [char]10) { $i += 1 }
      $cur = New-Object 'System.Collections.Generic.List[object]'
      $lines.Add($cur)
      $i += 1
      continue
    }
    if ($ch -eq ' ' -or $ch -eq [char]9) { $i += 1; continue }
    if ($ch -eq [char]3 -or $ch -eq [char]27 -or $ch -eq ';') {
      $cur.Add(@{ kind = 'boundary'; raw = '' })
      $i += 1
      continue
    }
    if ($ch -eq '(' -or $ch -eq ')') { Fail 'INVALID_ARGUMENT' 'AutoLISP expressions are not permitted in AutoCAD commands.' }
    if ($ch -eq '"') {
      $start = $i; $i += 1; $closed = $false
      while ($i -lt $raw.Length) {
        $qch = $raw[$i]
        $qcode = [int][char]$qch
        if ($qch -eq ' ' -or $qch -eq [char]9) {
          Fail 'INVALID_ARGUMENT' 'Whitespace is not permitted inside quoted AutoCAD command arguments.'
        }
        if ($qcode -lt 32 -or $qcode -eq 127) {
          Fail 'INVALID_ARGUMENT' 'Control or newline characters are not permitted inside quoted AutoCAD command arguments.'
        }
        if ($qch -eq '(' -or $qch -eq ')') {
          Fail 'INVALID_ARGUMENT' 'AutoLISP expressions are not permitted inside quoted AutoCAD command arguments.'
        }
        if ($qch -eq ';') {
          Fail 'INVALID_ARGUMENT' 'Command separators are not permitted inside quoted AutoCAD command arguments.'
        }
        if ($qch -eq '"') { $i += 1; $closed = $true; break }
        $i += 1
      }
      if (-not $closed) { Fail 'INVALID_ARGUMENT' 'Unterminated double-quoted string in AutoCAD command.' }
      $quotedRaw = $raw.Substring($start, $i - $start)
      $quotedInner = $quotedRaw.Substring(1, $quotedRaw.Length - 2)
      if ($quotedInner.Length -eq 0) {
        Fail 'INVALID_ARGUMENT' 'Empty double-quoted strings are not permitted in AutoCAD commands.'
      }
      if ($quotedInner -match '(?i)\^c') {
        Fail 'INVALID_ARGUMENT' 'Cancel sequences (^C) are not permitted inside quoted AutoCAD command arguments.'
      }
      $cur.Add(@{ kind = 'quoted'; raw = $quotedRaw; value = $quotedInner })
      continue
    }
    $start = $i
    while ($i -lt $raw.Length) {
      $uch = $raw[$i]
      if ($uch -eq ' ' -or $uch -eq [char]9 -or $uch -eq [char]13 -or $uch -eq [char]10 -or $uch -eq [char]3 -or $uch -eq [char]27 -or $uch -eq ';' -or $uch -eq '"') { break }
      if ($uch -eq '(' -or $uch -eq ')') { Fail 'INVALID_ARGUMENT' 'AutoLISP expressions are not permitted in AutoCAD commands.' }
      $i += 1
    }
    $tokRaw = $raw.Substring($start, $i - $start)
    $parts = [regex]::Split($tokRaw, '(?i)\^c')
    for ($p = 0; $p -lt $parts.Length; $p++) {
      if ($p -gt 0) { $cur.Add(@{ kind = 'boundary'; raw = '' }) }
      if ($parts[$p].Length -gt 0) { $cur.Add(@{ kind = 'unquoted'; raw = $parts[$p] }) }
    }
  }
  $expectCommand = $true
  $zoomPrompt = $null
  foreach ($tokens in $lines) {
    if ($tokens.Count -eq 0) { $expectCommand = $true; continue }
    foreach ($tok in $tokens) {
      if ($tok.kind -eq 'boundary') { $expectCommand = $true; continue }
      if ($expectCommand) {
        if ($tok.kind -ne 'unquoted') { Fail 'INVALID_ARGUMENT' ("Expected an allowlisted AutoCAD command name, got " + $tok.raw + ".") }
        $norm = ($tok.raw -replace "^['_.-]+", '').ToUpperInvariant()
        if ($blocked.Contains($norm)) { Fail 'INVALID_ARGUMENT' ("AutoCAD command '" + $tok.raw + "' is blocked for security reasons.") }
        if (-not $norm -or -not $allowed.Contains($norm)) {
          Fail 'INVALID_ARGUMENT' ("AutoCAD command '" + $tok.raw + "' is not permitted by the drafting command allowlist.")
        }
        $expectCommand = $zeroArg.Contains($norm)
        $zoomPrompt = if ($norm -eq 'ZOOM' -or $norm -eq 'Z') { 'option' } else { $null }
        continue
      }
      $previousPrompt = $zoomPrompt
      $zoomPrompt = $null
      $tokVal = if ($tok.kind -eq 'quoted') { $tok.value } else { $tok.raw }
      if ($previousPrompt -eq 'option' -and $tokVal -match '^_?S(?:CALE)?$') {
        $zoomPrompt = 'scale'
        continue
      }
      if ($tokVal -match $coordRe -or $tokVal -eq '*' -or $tokVal -eq '@' -or ($previousPrompt -and $tokVal -match $zoomScaleRe)) { continue }
      $norm = ($tokVal -replace "^['_.-]+", '').ToUpperInvariant()
      if ($blocked.Contains($norm)) { Fail 'INVALID_ARGUMENT' ("AutoCAD command '" + $tok.raw + "' is blocked for security reasons.") }
      if ($tokVal -match $explicitCmdRe) {
        $isUnderscoreOpt = ($tokVal -match '^_[A-Za-z]+$') -and $safeOpts.Contains($norm)
        if (-not $isUnderscoreOpt -and (-not $norm -or -not $allowed.Contains($norm))) {
          Fail 'INVALID_ARGUMENT' ("AutoCAD command '" + $tok.raw + "' is not permitted by the drafting command allowlist.")
        }
      } elseif (-not $allowed.Contains($norm) -and -not $safeOpts.Contains($norm)) {
        Fail 'INVALID_ARGUMENT' ("AutoCAD command '" + $tok.raw + "' is not permitted by the drafting command allowlist.")
      }
      if ($norm -eq 'ZOOM' -or $norm -eq 'Z') { $zoomPrompt = 'option' }
    }
  }
}
`;

const CAD_MCP_WINDOW_ADD_TYPE = String.raw`  if (-not ('CadMcpWindow' -as [type])) {
    Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Runtime.InteropServices.ComTypes;
public sealed class CadMcpRotEntry { public string DisplayName, Kind, Error; public object Instance; }
public static class CadMcpWindow {
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("ole32.dll")] private static extern int GetRunningObjectTable(uint reserved, out IRunningObjectTable pprot);
  [DllImport("ole32.dll")] private static extern int CreateBindCtx(uint reserved, out IBindCtx ppbc);
  private static bool IsDrawing(string n) {
    if (string.IsNullOrEmpty(n)) return false;
    foreach (var ext in new[] { ".dwg", ".dxf", ".dwt", ".dws" })
      if (n.EndsWith(ext, StringComparison.OrdinalIgnoreCase) || n.IndexOf(ext + "!", StringComparison.OrdinalIgnoreCase) >= 0) return true;
    return false;
  }
  public static List<CadMcpRotEntry> EnumerateRotObjects(string[] clsids) {
    var res = new List<CadMcpRotEntry>(); IRunningObjectTable rot = null; IEnumMoniker em = null; IBindCtx ctx = null;
    try {
      if (GetRunningObjectTable(0, out rot) != 0 || rot == null || CreateBindCtx(0, out ctx) != 0 || ctx == null) return res;
      rot.EnumRunning(out em); if (em == null) return res;
      var mks = new IMoniker[1];
      while (em.Next(1, mks, IntPtr.Zero) == 0) {
        var mk = mks[0]; if (mk == null) continue;
        try {
          string dn = null; try { mk.GetDisplayName(ctx, null, out dn); } catch {}
          if (string.IsNullOrEmpty(dn)) continue;
          string kind = null;
          if (clsids != null) foreach (var c in clsids) if (!string.IsNullOrEmpty(c) && dn.IndexOf(c, StringComparison.OrdinalIgnoreCase) >= 0) { kind = "clsid"; break; }
          if (kind == null && IsDrawing(dn)) kind = "document";
          if (kind == null) continue;
          var e = new CadMcpRotEntry { DisplayName = dn, Kind = kind };
          try {
            object inst; int hr = rot.GetObject(mk, out inst);
            if (hr == 0 && inst != null) e.Instance = inst; else e.Error = "ROT GetObject failed (HRESULT: 0x" + hr.ToString("X8") + ")";
          } catch (Exception ex) { e.Error = ex.Message; }
          res.Add(e);
        } finally { try { Marshal.ReleaseComObject(mk); } catch {} mks[0] = null; }
      }
    } finally {
      if (em != null) try { Marshal.ReleaseComObject(em); } catch {}
      if (ctx != null) try { Marshal.ReleaseComObject(ctx); } catch {}
      if (rot != null) try { Marshal.ReleaseComObject(rot); } catch {}
    }
    return res;
  }
}
'@
  }`;

const AUTOCAD_REQUEST_DISPATCH_BODY = String.raw`  $params = $request.params; $target = $request.target
  $acad = $null; $identity = $null; $usedAppCache = $false
  if ($null -ne $target -and $request.action -ne 'documents') {
    $cachedEntry = Resolve-BoundAppFromCache $target
    if ($null -ne $cachedEntry) {
      $acad = $cachedEntry.app; $identity = $cachedEntry.identity; $usedAppCache = $true
    }
  }
  if (-not $usedAppCache) {
  $apps = Get-AutoCadApps
  }
  if ($request.action -eq 'documents') {
    $appInfos = New-Object System.Collections.Generic.List[object]; $docInfos = New-Object System.Collections.Generic.List[object]
    foreach ($e in $apps) {
      $a = $e.app
      $appInfos.Add([pscustomobject]@{ windowHandle = $e.identity.windowHandle; processId = $e.identity.processId; caption = [string]$a.Caption; version = [string]$a.Version })
      foreach ($it in $a.Documents) { $docInfos.Add([pscustomobject]@{ windowHandle = $e.identity.windowHandle; processId = $e.identity.processId; name = [string]$it.Name; path = [string]$it.FullName; active = [bool]$it.Active; readOnly = [bool]$it.ReadOnly; saved = [bool]$it.Saved }) }
    }
    $result = @{ applications = @($appInfos.ToArray()); documents = @($docInfos.ToArray()) }
  } else {
    if (-not $usedAppCache) {
      $wanted = if ($null -ne $target) { $target.windowHandle } else { $params.windowHandle }
      $choices = @($apps | Where-Object { !$wanted -or $_.identity.windowHandle -eq $wanted })
      if ($choices.Count -eq 0) { Fail 'TARGET_WINDOW_NOT_FOUND' 'The attached AutoCAD window is no longer reachable through COM. List documents and attach again.' }
      if ($choices.Count -gt 1) { Fail 'AMBIGUOUS_AUTOCAD' ('Multiple AutoCAD windows are reachable. Attach with windowHandle: ' + (($choices | ForEach-Object { $_.identity.windowHandle }) -join ', ')) }
      $acad = $choices[0].app; $identity = $choices[0].identity
      if ($null -ne $target -and ($target.processId -ne $identity.processId -or $target.processStartTime -cne $identity.processStartTime)) {
        Fail 'TARGET_WINDOW_NOT_FOUND' 'AutoCAD process identity changed. Attach again before operating.'
      }
    }
    $doc = $null
    try {
      if ($null -ne $target -and $request.action -notin @('attach', 'activate')) {
        $doc = Resolve-BoundDocFromCache $identity.windowHandle $target
        if ($null -eq $doc) { $doc = Find-Document $acad $null $target }
        if ($params.document) {
          if (!(Test-DocumentParamMatchesBound $acad $doc $params.document)) {
            $reqDoc = $null; try { $reqDoc = Find-Document $acad $params.document $null } catch { if (Test-ComBusyError $_) { throw } }
            if ($null -eq $reqDoc -or !(Test-SameDocument $doc $reqDoc)) {
              $lbl = if ($doc.FullName) { [string]$doc.FullName } else { [string]$doc.Name }
              Fail 'TARGET_DOCUMENT_MISMATCH' ("Requested document '" + [string]$params.document + "' does not match the bound drawing '" + $lbl + "'. Call autocad_activate_document or autocad_attach explicitly to switch drawings.")
            }
          }
        }
      } elseif ($params.document) { $doc = Find-Document $acad $params.document $null }
      elseif ($null -ne $target) { $doc = Find-Document $acad $null $target }
      elseif ($acad.Documents.Count -gt 0) { $doc = $acad.ActiveDocument }
    } catch { if ($request.action -eq 'status' -and (Test-ComBusyError $_)) { $doc = $null } else { throw } }
    if ($null -eq $doc -and $request.action -ne 'status') { Fail 'NO_DOCUMENT' 'AutoCAD is connected but has no open drawing. Open a drawing, then attach.' }
    if ($null -ne $target -and $request.action -notin @('attach', 'activate')) { Update-BoundComCache $acad $identity $doc }
    switch ($request.action) {
      'status' { $result = Get-Status $acad $doc $identity }
      { $_ -in 'attach', 'activate' } {
        if ($request.action -eq 'activate' -or $params.activate) {
          $canAct = $false
          try { $canAct = [bool]$acad.GetAcadState().IsQuiescent } catch { if (Test-ComBusyError $_) { Fail 'AUTOCAD_BUSY' 'AutoCAD rejected the COM call while checking idle state (a modal dialog or active command may be open).' }; throw }
          if (!$canAct) { Fail 'AUTOCAD_BUSY' 'Finish the current command or modal dialog before switching drawings.' }
          $acad.Visible = $true; $doc.Activate()
        }
        Update-BoundComCache $acad $identity $doc
        $result = Get-Status $acad $doc $identity
      }
      'layers' {
        $items = New-Object System.Collections.Generic.List[object]
        foreach ($l in $doc.Layers) {
          $col = $null; try { $rc = $l.Color; if ($null -ne $rc -and [string]$rc -ne '') { $col = [int]$rc } } catch {}
          $items.Add([pscustomobject]@{ name = [string]$l.Name; frozen = [bool]$l.Freeze; on = [bool]$l.LayerOn; locked = [bool]$l.Lock; color = $col })
          if ($items.Count -ge $params.limit) { break }
        }
        $result = @($items.ToArray())
      }
      'entities' {
        $items = New-Object System.Collections.Generic.List[object]
        $filterLayer = $params.layer
        $filterObjName = $params.objectName
        $limit = [int]$params.limit
        if ($limit -gt 0) {
          foreach ($e in $doc.ModelSpace) {
            if ($filterLayer) {
              $layer = [string]$e.Layer
              if ($layer -ne $filterLayer) { continue }
            }
            if ($filterObjName) {
              $objName = [string]$e.ObjectName
              if ($objName -ne $filterObjName) { continue }
            }
            $handle = [string]$e.Handle
            if (-not $filterObjName) { $objName = [string]$e.ObjectName }
            if (-not $filterLayer) { $layer = [string]$e.Layer }
            $items.Add([pscustomobject]@{ handle = $handle; objectName = $objName; layer = $layer })
            if ($items.Count -ge $limit) { break }
          }
        }
        $result = @($items.ToArray())
      }
      'variables' {
        $result = @{}
        foreach ($n in $params.names) {
          $vn = [string]$n
          try { $result[$vn] = Convert-ComValue ($doc.GetVariable($vn)) } catch {
            if (Test-ComBusyError $_) { Fail 'AUTOCAD_BUSY' ("AutoCAD is busy while reading system variable '" + $vn + "': " + $_.Exception.Message) }
            Fail 'INVALID_SYSTEM_VARIABLE' ("Failed to read system variable '" + $vn + "': " + $_.Exception.Message)
          }
        }
      }
      'command' {
        if ($null -eq $target -and !$params.document -and !$params.allowUnbound) { Fail 'AUTOCAD_NOT_ATTACHED' 'No AutoCAD drawing is attached. Call autocad_attach first, or explicitly pass document or allowUnbound: true before sending commands.' }
        if ((Format-Hwnd $acad.ActiveDocument.HWND) -ne (Format-Hwnd $doc.HWND)) { Fail 'TARGET_NOT_ACTIVE' 'The bound drawing is not active. Use autocad_activate_document explicitly before sending commands.' }
        $cancel = [bool]$params.cancelActive
        if (!$cancel) {
          try { $ready = [bool]$acad.GetAcadState().IsQuiescent; $cmdB = [int]$doc.GetVariable('CMDACTIVE') } catch { if (Test-ComBusyError $_) { Fail 'AUTOCAD_BUSY' 'AutoCAD rejected the COM call (a modal dialog or active command may be blocking input).' }; throw }
          if (!$ready -or $cmdB -ne 0) { Fail 'AUTOCAD_BUSY' 'AutoCAD is busy or awaiting input. Finish or cancel the current command in AutoCAD (or pass cancelActive: true) before sending another.' }
        }
        $txt = [string]$params.command
        Assert-SafeAutoCadCommand $txt
        if (!$txt.EndsWith([string][char]13) -and !$txt.EndsWith([string][char]10) -and !$txt.EndsWith(' ') -and !$txt.EndsWith([string][char]3) -and !$txt.EndsWith([string][char]27)) { $txt += [char]13 }
        if ($cancel -and !$txt.StartsWith([string][char]3)) { $txt = ([string][char]3 + [string][char]3) + $txt }
        try { $doc.SendCommand($txt) } catch { if (Test-ComBusyError $_) { Fail 'AUTOCAD_BUSY' ('AutoCAD rejected SendCommand (a modal dialog may be blocking input): ' + $_.Exception.Message) }; throw }
        $state = 'submitted'; $idle = $null; $commandActive = $null
        if ($params.waitForIdle) {
          $w = [Diagnostics.Stopwatch]::StartNew(); $state = 'timeout'; $sawBusy = $false; $consec = 0
          $minSettle = [Math]::Min(300, [int]($params.timeoutMs / 2)); $initDelay = [Math]::Min(150, [int]($params.timeoutMs / 4))
          if ($initDelay -gt 0) { Start-Sleep -Milliseconds $initDelay }
          while ($w.ElapsedMilliseconds -lt $params.timeoutMs) {
            try {
              $idle = [bool]$acad.GetAcadState().IsQuiescent; $commandActive = [int]$doc.GetVariable('CMDACTIVE')
              if ($idle -and $commandActive -eq 0) {
                $consec += 1
                if (($sawBusy -and $consec -ge 2) -or (!$sawBusy -and $consec -ge 3 -and $w.ElapsedMilliseconds -ge $minSettle)) { $state = 'idle_observed'; break }
              } else { $sawBusy = $true; $consec = 0 }
            } catch { $sawBusy = $true; $consec = 0; $idle = $null; $commandActive = $null }
            if ($w.ElapsedMilliseconds -ge $params.timeoutMs) { break }
            Start-Sleep -Milliseconds 50
          }
        }
        $result = @{ command = $params.command; documentName = [string]$doc.Name; documentPath = [string]$doc.FullName; state = $state; commandActive = $commandActive; isQuiescent = $idle }
      }
      default { Fail 'INVALID_ACTION' 'Unknown bridge action.' }
    }
  }`;

export function buildAutoCadScript(request: object): string {
  const payload = Buffer.from(JSON.stringify(request), "utf8").toString("base64");
  return `$request = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')))\n` +
    AUTOCAD_CORE_FUNCTIONS +
    `try {\n` +
    CAD_MCP_WINDOW_ADD_TYPE + `\n` +
    AUTOCAD_REQUEST_DISPATCH_BODY + `\n` +
    `  ConvertTo-Json -InputObject $result -Compress -Depth 10\n` +
    `} catch {\n` +
    `  $message = $_.Exception.Message; $code = 'AUTOCAD_ERROR'\n` +
    `  if ($message -match '(?s)^([A-Z_]+): (.*)$') { $code = $Matches[1]; $message = $Matches[2] }\n` +
    `  @{ bridgeError = @{ code = $code; message = $message } } | ConvertTo-Json -Compress -Depth 5\n` +
    `}\n`;
}

export function buildAutoCadWorkerScript(): string {
  return AUTOCAD_CORE_FUNCTIONS +
    `[Console]::InputEncoding = $utf8NoBom\n` +
    `try {\n` +
    `  $null = & {\n` +
    CAD_MCP_WINDOW_ADD_TYPE + `\n` +
    `  } *>$null\n` +
    `} catch {\n` +
    `  [Console]::Error.WriteLine($_.Exception.Message)\n` +
    `  exit 1\n` +
    `}\n` +
    `$script:boundAppCache = $null\n` +
    `$script:boundDocCache = $null\n` +
    `while ($null -ne ($line = [Console]::In.ReadLine())) {\n` +
    `  $trimmed = $line.Trim()\n` +
    `  if ([string]::IsNullOrEmpty($trimmed)) { continue }\n` +
    `  $script:responseJson = $null\n` +
    `  $script:request = $null\n` +
    `  $null = & {\n` +
    `    try {\n` +
    `      $script:request = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($trimmed)))\n` +
    `      $request = $script:request\n` +
    AUTOCAD_REQUEST_DISPATCH_BODY + `\n` +
    `      $script:responseJson = ConvertTo-Json -InputObject $result -Compress -Depth 10\n` +
    `    } catch {\n` +
    `      $message = $_.Exception.Message; $code = 'AUTOCAD_ERROR'\n` +
    `      if ($message -match '(?s)^([A-Z_]+): (.*)$') { $code = $Matches[1]; $message = $Matches[2] }\n` +
    `      $script:responseJson = (@{ bridgeError = @{ code = $code; message = $message } } | ConvertTo-Json -Compress -Depth 5)\n` +
    `    } finally {\n` +
    `      $script:request = $null\n` +
    `    }\n` +
    `  } *>$null\n` +
    `  if ($null -eq $script:responseJson) {\n` +
    `    $script:responseJson = '{"bridgeError":{"code":"AUTOCAD_ERROR","message":"Worker produced no response."}}'\n` +
    `  }\n` +
    `  [Console]::Out.WriteLine($script:responseJson)\n` +
    `  [Console]::Out.Flush()\n` +
    `}\n`;
}
