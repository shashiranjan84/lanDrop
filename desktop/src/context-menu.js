'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getRpcInfoPath } = require('./local-rpc');

const WORKFLOW_NAME = 'Send via lanDrop.workflow';

function getMacWorkflowDir() {
  return path.join(os.homedir(), 'Library', 'Services', WORKFLOW_NAME);
}

function getWindowsSendToShortcutPath() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'SendTo', 'lanDrop.lnk');
}

function getQueueFilePath(dataDir) {
  return path.join(dataDir, '.finder-queue');
}

function resolveMacAppBundlePath(execPath) {
  if (execPath && execPath.includes('.app/Contents/MacOS/')) {
    return execPath.slice(0, execPath.indexOf('.app/Contents/MacOS/') + 4);
  }
  return '/Applications/lanDrop.app';
}

function buildMacInfoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>NSServices</key>
  <array>
    <dict>
      <key>NSBackgroundColorName</key>
      <string>background</string>
      <key>NSIconName</key>
      <string>NSActionTemplate</string>
      <key>NSMenuItem</key>
      <dict>
        <key>default</key>
        <string>Send via lanDrop</string>
      </dict>
      <key>NSMessage</key>
      <string>runWorkflowAsService</string>
      <key>NSSendFileTypes</key>
      <array>
        <string>public.item</string>
      </array>
    </dict>
  </array>
</dict>
</plist>
`;
}

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// macOS Quick Action script: queries lanDrop's local 127.0.0.1 RPC for live paired devices,
// shows a native macOS multi-select device picker right over Finder, and sends in the background
// without ever opening or switching to the lanDrop window!
function buildMacDocumentWflow(appBundlePath, rpcInfoPath) {
  const escApp = appBundlePath.replace(/"/g, '\\"');
  const escRpc = rpcInfoPath.replace(/"/g, '\\"');

  const shellScript = `#!/bin/zsh
RPC_FILE="${escRpc}"
APP_PATH="${escApp}"

/usr/bin/python3 - "$RPC_FILE" "$APP_PATH" "$@" <<'PYEOF'
import json, os, subprocess, sys, time, urllib.request

rpc_file = sys.argv[1]
app_path = sys.argv[2]
file_paths = [p for p in sys.argv[3:] if p and os.path.exists(p)]
if not file_paths:
    sys.exit(0)

def notify(title, msg):
    subprocess.run(["/usr/bin/osascript", "-e", "display notification " + json.dumps(msg, ensure_ascii=False) + " with title " + json.dumps(title, ensure_ascii=False)])

def load_peers():
    with open(rpc_file, "r", encoding="utf-8") as f:
        rpc = json.load(f)
    base = f"http://127.0.0.1:{rpc['port']}"
    headers = {"X-Local-Token": rpc["token"], "Content-Type": "application/json"}
    req = urllib.request.Request(f"{base}/local/peers", headers=headers)
    with urllib.request.urlopen(req, timeout=4) as r:
        data = json.loads(r.read().decode("utf-8"))
    return base, headers, data.get("peers", []), data.get("groups", [])

base = headers = peers = groups = None
try:
    base, headers, peers, groups = load_peers()
except Exception:
    if os.path.isdir(app_path):
        subprocess.run(["/usr/bin/open", "-g", "-a", app_path])
    else:
        subprocess.run(["/usr/bin/open", "-g", "-a", "lanDrop"])
    for _ in range(12):
        time.sleep(0.5)
        try:
            base, headers, peers, groups = load_peers()
            break
        except Exception:
            pass

if base is None:
    subprocess.run(["/usr/bin/osascript", "-e", 'display dialog "Could not reach lanDrop. Please open lanDrop first." buttons {"OK"} default button "OK" with title "Send via lanDrop"'])
    sys.exit(1)

if not peers:
    subprocess.run(["/usr/bin/osascript", "-e", 'display dialog "No paired devices are online right now." buttons {"OK"} default button "OK" with title "Send via lanDrop"'])
    sys.exit(0)

labels = []
label_to_ids = {}
for g in (groups or []):
    g_ids = g.get("deviceIds", [])
    if not g_ids:
        continue
    lbl = f"[Group] #{g['tag']} ({len(g_ids)} device" + ("s)" if len(g_ids) != 1 else ")")
    labels.append(lbl)
    label_to_ids[lbl] = list(g_ids)

for p in peers:
    net = "Tailscale" if p.get("source") == "tailscale" else "LAN"
    tag_suffix = (" #" + " #".join(p.get("tags", []))) if p.get("tags") else ""
    lbl = f"{p['name']} ({p.get('platform', 'Device')} - {net}){tag_suffix}"
    if lbl in label_to_ids:
        lbl = f"{lbl} [{p.get('host', '')}]"
    labels.append(lbl)
    label_to_ids[lbl] = [p["deviceId"]]

escaped_items = ", ".join(json.dumps(s, ensure_ascii=False) for s in labels)
count_txt = f"{len(file_paths)} item" + ("s" if len(file_paths) != 1 else "")
prompt_txt = json.dumps(f"Send {count_txt} to (Cmd-click to select multiple):", ensure_ascii=False)
apple_script = (
    "set choices to {" + escaped_items + "}\\n"
    + "set picked to choose from list choices with title \\"Send via lanDrop\\" "
    + "with prompt " + prompt_txt + " "
    + "OK button name \\"Send\\" cancel button name \\"Cancel\\" with multiple selections allowed\\n"
    + "if picked is false then return \\"\\"\\n"
    + "set AppleScript's text item delimiters to linefeed\\n"
    + "return picked as text"
)

proc = subprocess.run(["/usr/bin/osascript", "-e", apple_script], capture_output=True, text=True)
chosen_raw = (proc.stdout or "").strip()
if proc.returncode != 0 or not chosen_raw:
    sys.exit(0)

chosen_labels = [line.strip() for line in chosen_raw.splitlines() if line.strip()]
device_ids = []
for l in chosen_labels:
    for did in label_to_ids.get(l, []):
        if did not in device_ids:
            device_ids.append(did)
if not device_ids:
    sys.exit(0)

notify("lanDrop", f"Sending {count_txt} to {len(device_ids)} device(s)...")

payload = json.dumps({"deviceIds": device_ids, "filePaths": file_paths}).encode("utf-8")
req = urllib.request.Request(f"{base}/local/send", data=payload, headers=headers, method="POST")
try:
    with urllib.request.urlopen(req, timeout=3600) as r:
        res = json.loads(r.read().decode("utf-8"))
    ok_names = ", ".join(res.get("succeeded", []))
    failed = res.get("failed", [])
    if failed and ok_names:
        notify("lanDrop (Partial)", f"Sent to {ok_names}. Failed: {'; '.join(failed)}")
    elif failed:
        notify("lanDrop Send Failed", "; ".join(failed))
    else:
        notify("lanDrop ✓", f"Sent {count_txt} to {ok_names}")
except Exception as e:
    notify("lanDrop Send Failed", str(e))
PYEOF
`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>AMApplicationBuild</key>
  <string>523</string>
  <key>AMApplicationVersion</key>
  <string>2.10</string>
  <key>AMDocumentVersion</key>
  <string>2</string>
  <key>actions</key>
  <array>
    <dict>
      <key>action</key>
      <dict>
        <key>AMAccepts</key>
        <dict>
          <key>Container</key>
          <string>List</string>
          <key>Optional</key>
          <true/>
          <key>Types</key>
          <array>
            <string>com.apple.cocoa.path</string>
          </array>
        </dict>
        <key>AMActionVersion</key>
        <string>2.0.3</string>
        <key>AMApplication</key>
        <array>
          <string>Automator</string>
        </array>
        <key>AMParameterProperties</key>
        <dict>
          <key>COMMAND_STRING</key>
          <dict/>
          <key>CheckedForUserDefaultShell</key>
          <dict/>
          <key>inputMethod</key>
          <dict/>
          <key>shell</key>
          <dict/>
          <key>source</key>
          <dict/>
        </dict>
        <key>AMProvides</key>
        <dict>
          <key>Container</key>
          <string>List</string>
          <key>Types</key>
          <array>
            <string>com.apple.cocoa.string</string>
          </array>
        </dict>
        <key>ActionBundlePath</key>
        <string>/System/Library/Automator/Run Shell Script.action</string>
        <key>ActionName</key>
        <string>Run Shell Script</string>
        <key>ActionParameters</key>
        <dict>
          <key>COMMAND_STRING</key>
          <string>${xmlEscape(shellScript)}</string>
          <key>CheckedForUserDefaultShell</key>
          <true/>
          <key>inputMethod</key>
          <integer>1</integer>
          <key>shell</key>
          <string>/bin/zsh</string>
          <key>source</key>
          <string></string>
        </dict>
        <key>BundleIdentifier</key>
        <string>com.apple.RunShellScript</string>
        <key>CFBundleVersion</key>
        <string>2.0.3</string>
        <key>CanShowSelectedItemsWhenRun</key>
        <false/>
        <key>CanShowWhenRun</key>
        <false/>
        <key>Category</key>
        <array>
          <string>AMCategoryUtilities</string>
        </array>
        <key>Class Name</key>
        <string>RunShellScriptAction</string>
        <key>InputUUID</key>
        <string>A1F4B2C0-1111-4444-8888-000000000001</string>
        <key>Keywords</key>
        <array>
          <string>Shell</string>
          <string>Script</string>
        </array>
        <key>OutputUUID</key>
        <string>A1F4B2C0-1111-4444-8888-000000000002</string>
        <key>UUID</key>
        <string>A1F4B2C0-1111-4444-8888-000000000003</string>
        <key>UnlocalizedApplications</key>
        <array>
          <string>Automator</string>
        </array>
      </dict>
    </dict>
  </array>
  <key>connectors</key>
  <dict/>
  <key>workflowMetaData</key>
  <dict>
    <key>applicationBundleIDsByPath</key>
    <dict/>
    <key>applicationPaths</key>
    <array/>
    <key>inputTypeIdentifier</key>
    <string>com.apple.Automator.fileSystemObject</string>
    <key>outputTypeIdentifier</key>
    <string>com.apple.Automator.nothing</string>
    <key>presentationMode</key>
    <integer>15</integer>
    <key>processesInput</key>
    <false/>
    <key>serviceInputTypeIdentifier</key>
    <string>com.apple.Automator.fileSystemObject</string>
    <key>serviceOutputTypeIdentifier</key>
    <string>com.apple.Automator.nothing</string>
    <key>serviceProcessesInput</key>
    <false/>
    <key>systemImageName</key>
    <string>NSActionTemplate</string>
    <key>useAutomaticInputType</key>
    <false/>
    <key>workflowTypeIdentifier</key>
    <string>com.apple.Automator.servicesMenu</string>
  </dict>
</dict>
</plist>
`;
}

// Hidden VBScript launcher for Windows Explorer Right-Click & "Send to -> lanDrop".
// Writes all selected file/folder paths to a UTF-16LE temp list so paths with spaces,
// brackets, Unicode, quotes, or large multi-file selections pass cleanly with zero
// black PowerShell console flash.
function buildWindowsLauncherVbs(psPath) {
  const escPs = String(psPath || '').replace(/"/g, '""');
  return [
    'Option Explicit',
    'Dim fso, sh, tmpDir, tmpFile, ts, i, arg, cmd',
    'If WScript.Arguments.Count = 0 Then WScript.Quit 0',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set sh = CreateObject("WScript.Shell")',
    'tmpDir = fso.GetSpecialFolder(2)',
    'Randomize',
    'tmpFile = tmpDir & "\\landrop-send-" & Int((999999 - 100000 + 1) * Rnd + 100000) & ".txt"',
    'Set ts = fso.CreateTextFile(tmpFile, True, True)',
    'For i = 0 To WScript.Arguments.Count - 1',
    '  arg = WScript.Arguments(i)',
    '  If Len(arg) > 0 Then ts.WriteLine arg',
    'Next',
    'ts.Close',
    `cmd = "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ""${escPs}"" -FilesList """ & tmpFile & """"`,
    'sh.Run cmd, 0, False',
    '',
  ].join('\r\n');
}

// Windows helper script written to dataDir so Explorer Right-Click & "Send to -> lanDrop"
// opens a native Windows multi-select checklist dialog right over Explorer and sends directly
// via 127.0.0.1 RPC without opening or switching to the main lanDrop window.
function buildWindowsPickerPs1(rpcInfoPath, execPath) {
  const escRpc = String(rpcInfoPath || '').replace(/'/g, "''");
  const escExe = String(execPath || '').replace(/'/g, "''");
  return `param(
  [string]$FilesList = '',
  [Parameter(ValueFromRemainingArguments=$true)][string[]]$Files
)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$allPaths = @()
if ($FilesList -and (Test-Path -LiteralPath $FilesList)) {
  try {
    $allPaths += @(Get-Content -LiteralPath $FilesList -Encoding Unicode | Where-Object { $_ -and $_.Trim().Length -gt 0 })
  } finally {
    Remove-Item -LiteralPath $FilesList -Force -ErrorAction SilentlyContinue
  }
}
if ($Files) {
  $allPaths += @($Files)
}

$validFiles = @()
foreach ($p in $allPaths) {
  $clean = $p.Trim().Trim('"')
  if ($clean -and (Test-Path -LiteralPath $clean)) {
    $validFiles += $clean
  }
}
if ($validFiles.Count -eq 0) { exit 0 }

$rpcFile = '${escRpc}'
$appExe = '${escExe}'

function Get-LanDropPeers {
  if (-not (Test-Path -LiteralPath $rpcFile)) { return $null }
  $rpc = Get-Content -LiteralPath $rpcFile -Raw -Encoding UTF8 | ConvertFrom-Json
  $headers = @{ 'X-Local-Token' = $rpc.token }
  $base = "http://127.0.0.1:$($rpc.port)"
  $resp = Invoke-RestMethod -Uri "$base/local/peers" -Headers $headers -TimeoutSec 4
  return @{ Base = $base; Headers = $headers; Peers = @($resp.peers); Groups = @($resp.groups) }
}

$conn = $null
try {
  $conn = Get-LanDropPeers
} catch {
  $conn = $null
}

if ($null -eq $conn) {
  if ($appExe -and (Test-Path -LiteralPath $appExe)) {
    try { Start-Process -FilePath $appExe -WindowStyle Minimized | Out-Null } catch {}
    for ($try = 0; $try -lt 14; $try++) {
      Start-Sleep -Milliseconds 500
      try {
        $conn = Get-LanDropPeers
        if ($null -ne $conn) { break }
      } catch {
        $conn = $null
      }
    }
  }
}

if ($null -eq $conn) {
  [System.Windows.Forms.MessageBox]::Show('Could not reach lanDrop. Please open lanDrop first.', 'Send via lanDrop') | Out-Null
  exit 1
}

$peers = @($conn.Peers)
if ($peers.Count -eq 0) {
  [System.Windows.Forms.MessageBox]::Show('No paired devices are online right now.', 'Send via lanDrop') | Out-Null
  exit 0
}

$countTxt = if ($validFiles.Count -eq 1) { '1 item' } else { "$($validFiles.Count) items" }

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Send via lanDrop'
$form.Size = New-Object System.Drawing.Size(380, 300)
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false

$lbl = New-Object System.Windows.Forms.Label
$lbl.Text = "Select device(s) to send \${countTxt}:"
$lbl.Location = New-Object System.Drawing.Point(14, 12)
$lbl.Size = New-Object System.Drawing.Size(340, 20)
$form.Controls.Add($lbl)

$clb = New-Object System.Windows.Forms.CheckedListBox
$clb.Location = New-Object System.Drawing.Point(14, 38)
$clb.Size = New-Object System.Drawing.Size(336, 168)
$clb.CheckOnClick = $true
$itemTargetMap = @()
$groups = @($conn.Groups)
foreach ($g in $groups) {
  $gIds = @($g.deviceIds)
  if ($gIds.Count -gt 0) {
    $suffix = if ($gIds.Count -eq 1) { 'device' } else { 'devices' }
    $clb.Items.Add("[Group] #$($g.tag) ($($gIds.Count) $suffix)") | Out-Null
    $itemTargetMap += ,@($gIds)
  }
}
foreach ($p in $peers) {
  $net = if ($p.source -eq 'tailscale') { 'Tailscale' } else { 'LAN' }
  $tList = @($p.tags)
  $tTxt = if ($tList.Count -gt 0) { ' #' + ($tList -join ' #') } else { '' }
  $clb.Items.Add("$($p.name) ($($p.platform) - $net)$tTxt") | Out-Null
  $itemTargetMap += ,@([string]$p.deviceId)
}
if ($clb.Items.Count -eq 1) { $clb.SetItemChecked(0, $true) }
$form.Controls.Add($clb)

if ($peers.Count -gt 1) {
  $btnAll = New-Object System.Windows.Forms.Button
  $btnAll.Text = 'Select All'
  $btnAll.Location = New-Object System.Drawing.Point(14, 218)
  $btnAll.Size = New-Object System.Drawing.Size(88, 28)
  $btnAll.Add_Click({
    $allChecked = $true
    for ($k = 0; $k -lt $clb.Items.Count; $k++) {
      if (-not $clb.GetItemChecked($k)) { $allChecked = $false; break }
    }
    for ($k = 0; $k -lt $clb.Items.Count; $k++) {
      $clb.SetItemChecked($k, -not $allChecked)
    }
  })
  $form.Controls.Add($btnAll)
}

$btnSend = New-Object System.Windows.Forms.Button
$btnSend.Text = 'Send'
$btnSend.DialogResult = [System.Windows.Forms.DialogResult]::OK
$btnSend.Location = New-Object System.Drawing.Point(184, 218)
$btnSend.Size = New-Object System.Drawing.Size(80, 28)
$form.AcceptButton = $btnSend
$form.Controls.Add($btnSend)

$btnCancel = New-Object System.Windows.Forms.Button
$btnCancel.Text = 'Cancel'
$btnCancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
$btnCancel.Location = New-Object System.Drawing.Point(270, 218)
$btnCancel.Size = New-Object System.Drawing.Size(80, 28)
$form.CancelButton = $btnCancel
$form.Controls.Add($btnCancel)

if ($form.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { exit 0 }

$selectedIds = @()
for ($i = 0; $i -lt $itemTargetMap.Count; $i++) {
  if ($clb.GetItemChecked($i)) {
    foreach ($did in $itemTargetMap[$i]) {
      if ($selectedIds -notcontains [string]$did) { $selectedIds += [string]$did }
    }
  }
}
if ($selectedIds.Count -eq 0) { exit 0 }

$payload = @{
  deviceIds = [string[]]@($selectedIds)
  filePaths = [string[]]@($validFiles)
}
$json = $payload | ConvertTo-Json -Depth 4 -Compress
$bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($json)

try {
  $res = Invoke-RestMethod -Uri "$($conn.Base)/local/send" -Method Post -Headers $conn.Headers -ContentType 'application/json; charset=utf-8' -Body $bodyBytes -TimeoutSec 3600
  $okNames = (@($res.succeeded) -join ', ')
  $failedList = @($res.failed)
  if ($failedList.Count -gt 0 -and $okNames) {
    [System.Windows.Forms.MessageBox]::Show("Sent to: $okNames\`nFailed: $($failedList -join '; ')", 'lanDrop') | Out-Null
  } elseif ($failedList.Count -gt 0) {
    [System.Windows.Forms.MessageBox]::Show("Send failed: $($failedList -join '; ')", 'lanDrop') | Out-Null
  }
} catch {
  [System.Windows.Forms.MessageBox]::Show("Send failed: $($_.Exception.Message)", 'lanDrop') | Out-Null
}
`;
}

function getContextMenuStatus() {
  if (process.platform === 'darwin') {
    const wfPath = path.join(getMacWorkflowDir(), 'Contents', 'document.wflow');
    return {
      supported: true,
      platform: 'macOS',
      label: 'Finder Quick Action',
      installed: fs.existsSync(wfPath),
    };
  }
  if (process.platform === 'win32') {
    let regInstalled = false;
    try {
      execFileSync('reg.exe', ['query', 'HKCU\\Software\\Classes\\*\\shell\\SendViaLanDrop'], { stdio: 'ignore' });
      regInstalled = true;
    } catch {
      regInstalled = false;
    }
    const sendToInstalled = fs.existsSync(getWindowsSendToShortcutPath());
    return {
      supported: true,
      platform: 'Windows',
      label: 'Explorer Right-Click & Send To',
      installed: regInstalled || sendToInstalled,
      sendToInstalled,
      regInstalled,
    };
  }
  return {
    supported: false,
    platform: process.platform,
    label: 'Context Menu',
    installed: false,
  };
}

function installContextMenu({ execPath, dataDir }) {
  if (process.platform === 'darwin') {
    const wfDir = getMacWorkflowDir();
    const contentsDir = path.join(wfDir, 'Contents');
    fs.mkdirSync(contentsDir, { recursive: true });
    const appBundle = resolveMacAppBundlePath(execPath);
    const rpcInfoPath = getRpcInfoPath(dataDir);
    fs.writeFileSync(path.join(contentsDir, 'Info.plist'), buildMacInfoPlist(), 'utf8');
    fs.writeFileSync(path.join(contentsDir, 'document.wflow'), buildMacDocumentWflow(appBundle, rpcInfoPath), 'utf8');
    try {
      execFileSync('/System/Library/CoreServices/pbs', ['-flush'], { timeout: 5000, stdio: 'ignore' });
    } catch {}
    return getContextMenuStatus();
  }

  if (process.platform === 'win32') {
    const exe = execPath;
    const psPath = path.join(dataDir, 'quick-send.ps1');
    const vbsPath = path.join(dataDir, 'quick-send.vbs');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(psPath, buildWindowsPickerPs1(getRpcInfoPath(dataDir), exe), 'utf8');
    fs.writeFileSync(vbsPath, buildWindowsLauncherVbs(psPath), 'utf8');

    // 1. Explorer direct right-click for files & folders (no console flash via wscript.exe)
    const cmd = `wscript.exe //B //Nologo "${vbsPath}" "%1"`;
    const keys = [
      'HKCU\\Software\\Classes\\*\\shell\\SendViaLanDrop',
      'HKCU\\Software\\Classes\\Directory\\shell\\SendViaLanDrop',
    ];
    for (const key of keys) {
      execFileSync('reg.exe', ['add', key, '/ve', '/d', 'Send via lanDrop', '/f'], { stdio: 'ignore' });
      execFileSync('reg.exe', ['add', key, '/v', 'Icon', '/d', exe, '/f'], { stdio: 'ignore' });
      execFileSync('reg.exe', ['add', `${key}\\command`, '/ve', '/d', cmd, '/f'], { stdio: 'ignore' });
    }

    // 2. Windows "Send to -> lanDrop" shortcut (natively supports multi-file & folder selection in 1 dialog!)
    const lnkPath = getWindowsSendToShortcutPath();
    fs.mkdirSync(path.dirname(lnkPath), { recursive: true });
    const esc = (s) => String(s).replace(/'/g, "''");
    const createLnkPs = [
      `$ws = New-Object -ComObject WScript.Shell`,
      `$s = $ws.CreateShortcut('${esc(lnkPath)}')`,
      `$s.TargetPath = 'wscript.exe'`,
      `$s.Arguments = '//B //Nologo "${esc(vbsPath)}"'`,
      `$s.IconLocation = '${esc(exe)},0'`,
      `$s.Description = 'Send files via lanDrop'`,
      `$s.Save()`,
    ].join('; ');
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', createLnkPs],
      { stdio: 'ignore', timeout: 10000 }
    );

    return getContextMenuStatus();
  }

  throw new Error('Right-click integration is currently supported on macOS and Windows');
}

function uninstallContextMenu(dataDir) {
  if (process.platform === 'darwin') {
    const wfDir = getMacWorkflowDir();
    if (fs.existsSync(wfDir)) {
      fs.rmSync(wfDir, { recursive: true, force: true });
    }
    try {
      execFileSync('/System/Library/CoreServices/pbs', ['-flush'], { timeout: 5000, stdio: 'ignore' });
    } catch {}
    return getContextMenuStatus();
  }

  if (process.platform === 'win32') {
    const keys = [
      'HKCU\\Software\\Classes\\*\\shell\\SendViaLanDrop',
      'HKCU\\Software\\Classes\\Directory\\shell\\SendViaLanDrop',
    ];
    for (const key of keys) {
      try {
        execFileSync('reg.exe', ['delete', key, '/f'], { stdio: 'ignore' });
      } catch {}
    }
    try {
      const lnkPath = getWindowsSendToShortcutPath();
      if (fs.existsSync(lnkPath)) fs.unlinkSync(lnkPath);
    } catch {}
    if (dataDir) {
      for (const f of ['quick-send.ps1', 'quick-send.vbs']) {
        try {
          const p = path.join(dataDir, f);
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch {}
      }
    }
    return getContextMenuStatus();
  }

  return getContextMenuStatus();
}

function consumeFinderQueue(dataDir) {
  const queueFile = getQueueFilePath(dataDir);
  if (!fs.existsSync(queueFile)) return [];
  try {
    const raw = fs.readFileSync(queueFile, 'utf8');
    fs.unlinkSync(queueFile);
    return raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((p) => p && fs.existsSync(p));
  } catch {
    return [];
  }
}

function extractSendPathsFromArgv(argv) {
  const paths = [];
  if (!Array.isArray(argv)) return paths;
  let collecting = false;
  for (let i = 1; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg === '--send') {
      collecting = true;
      continue;
    }
    if (collecting) {
      if (arg.startsWith('--')) break;
      if (fs.existsSync(arg)) paths.push(arg);
    }
  }
  return paths;
}

module.exports = {
  getContextMenuStatus,
  installContextMenu,
  uninstallContextMenu,
  getQueueFilePath,
  consumeFinderQueue,
  extractSendPathsFromArgv,
  buildMacInfoPlist,
  buildMacDocumentWflow,
  buildWindowsLauncherVbs,
  buildWindowsPickerPs1,
};
