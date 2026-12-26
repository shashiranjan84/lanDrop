'use strict';

const { execFile } = require('child_process');

function runExec(bin, args, timeoutMs = 45000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({ ok: !err, err, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() });
    });
  });
}

async function promptMacAuth(reason, electronSystemPreferences) {
  // 1. Prefer native Touch ID on MacBooks / Magic Keyboard with Touch ID
  if (
    electronSystemPreferences &&
    typeof electronSystemPreferences.canPromptTouchID === 'function' &&
    electronSystemPreferences.canPromptTouchID()
  ) {
    try {
      await electronSystemPreferences.promptTouchID(reason);
      return { ok: true, method: 'touchid' };
    } catch (err) {
      // If user clicked Cancel or Touch ID failed, fall through only if hardware unavailable;
      // otherwise respect cancellation
      if (/cancel/i.test(err && err.message ? err.message : '')) {
        return { ok: false, error: 'Authentication cancelled' };
      }
    }
  }

  // 2. Fallback for Mac mini / non-Touch ID Macs: native macOS SecurityAgent system password prompt
  const safePrompt = String(reason || 'unlock a shared secret').replace(/["\\]/g, '');
  const script = `do shell script "/usr/bin/true" with prompt "lanDrop wants to ${safePrompt}." with administrator privileges`;
  const res = await runExec('/usr/bin/osascript', ['-e', script]);
  if (res.ok) return { ok: true, method: 'macos-password' };
  return { ok: false, error: 'System password verification cancelled or failed' };
}

async function promptWindowsAuth(reason) {
  const safeReason = String(reason || 'Verify your identity to access this lanDrop secret').replace(/'/g, "''");
  // Try native Windows Hello (UserConsentVerifier) first; if not configured, prompt Windows credentials & validate
  const psScript = `
    $ErrorActionPreference = 'Stop'
    try {
      Add-Type -AssemblyName System.Runtime.WindowsRuntime
      $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
      Function Await($WinRtTask, $ResultType) {
        $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
        $netTask = $asTask.Invoke($null, @($WinRtTask))
        $netTask.Wait(-1) | Out-Null
        $netTask.Result
      }
      [Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime] | Out-Null
      $avail = Await ([Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])
      if ($avail -eq 'Available') {
        $res = Await ([Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync('${safeReason}')) ([Windows.Security.Credentials.UI.UserConsentVerificationResult])
        if ($res -eq 'Verified') { Write-Output 'VERIFIED'; exit 0 } else { Write-Output 'DENIED'; exit 1 }
      }
    } catch {}
    try {
      Add-Type -AssemblyName System.DirectoryServices.AccountManagement
      $cred = $Host.UI.PromptForCredential('lanDrop Authentication', '${safeReason}', "$env:USERDOMAIN\\$env:USERNAME", '')
      if (-not $cred) { exit 1 }
      $ctx = New-Object System.DirectoryServices.AccountManagement.PrincipalContext([System.DirectoryServices.AccountManagement.ContextType]::Machine)
      $valid = $ctx.ValidateCredentials($env:USERNAME, $cred.GetNetworkCredential().Password)
      if ($valid) { Write-Output 'VERIFIED'; exit 0 } else { exit 1 }
    } catch {
      exit 1
    }
  `;
  const res = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], 60000);
  if (res.ok && res.stdout.includes('VERIFIED')) {
    return { ok: true, method: 'windows-auth' };
  }
  return { ok: false, error: 'Windows identity verification cancelled or failed' };
}

async function promptLinuxAuth() {
  const res = await runExec('pkexec', ['/bin/true'], 60000);
  if (res.ok) return { ok: true, method: 'polkit' };
  return { ok: false, error: 'System password verification cancelled or failed' };
}

async function verifySystemUser(reason, electronSystemPreferences = null) {
  if (process.platform === 'darwin') {
    return promptMacAuth(reason, electronSystemPreferences);
  }
  if (process.platform === 'win32') {
    return promptWindowsAuth(reason);
  }
  return promptLinuxAuth();
}

module.exports = {
  verifySystemUser,
};
