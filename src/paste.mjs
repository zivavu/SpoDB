// Appends rows by pasting them into the Spotify desktop app, because the Web
// API cannot add local files. Every write is then confirmed through the API.
import { clipboard, powershell } from './clipboard.mjs';
import { toUri } from './uri.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Opens the playlist, brings Spotify forward and presses Ctrl+V. The keys are
 * sent only if Spotify really is the foreground window, so they cannot land in
 * another app. Returns "sent", "not-running" or "not-focused".
 */
export function autoPaste(id, { processName = 'Spotify', open = true } = {}) {
  if (!/^[A-Za-z0-9]+$/.test(id) || !/^\w+$/.test(processName)) throw new Error('Unexpected playlist id or process name');
  return powershell(`
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -Namespace SpoDB -Name Win -MemberDefinition @'
      [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
      [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
'@
    function Find-App { Get-Process -Name '${processName}' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1 }
    if (-not (Find-App)) { [Console]::Write('not-running'); exit 0 }
    ${open ? `Start-Process 'spotify:playlist:${id}'; Start-Sleep -Milliseconds 2000` : ''}
    $app = Find-App
    if (-not $app) { [Console]::Write('not-running'); exit 0 }
    [void](New-Object -ComObject WScript.Shell).AppActivate($app.Id)
    Start-Sleep -Milliseconds 400
    $owner = [uint32]0
    [void][SpoDB.Win]::GetWindowThreadProcessId([SpoDB.Win]::GetForegroundWindow(), [ref]$owner)
    if ($owner -ne $app.Id) { [Console]::Write('not-focused'); exit 0 }
    [System.Windows.Forms.SendKeys]::SendWait('^v')
    [Console]::Write('sent')
  `);
}

export function pasteWriter({
  id, log, manual = false, clip = clipboard, paste = autoPaste, interval = 1500, autoTimeout = 12_000, manualTimeout = 90_000,
}) {
  /** Every look reads the whole playlist, so a big paste is checked less often. */
  const confirm = async (landed, timeout, songs) => {
    const end = Date.now() + timeout;
    do {
      await wait(Math.max(interval, songs * 2));
      if (await landed()) return true;
    } while (Date.now() < end);
    return false;
  };

  return async (rows, landed, { part = 1, parts = 1 } = {}) => {
    if (parts > 1) log(`Pasting part ${part} of ${parts}`);
    clip.write(rows.map((r) => (typeof r === 'string' ? r : toUri(r))).join('\n'));
    if (!manual) {
      const outcome = paste(id);
      if (outcome === 'sent' && await confirm(landed, autoTimeout + rows.length * 10, rows.length)) return true;
      log(outcome === 'sent' ? 'The automatic paste has not shown up.' : `Could not paste automatically (${outcome}).`);
    }
    // Pasting again after a slow automatic paste is safe: repeats are ignored.
    log('The rows are on your clipboard. Close any open question in Spotify, click inside the playlist and press Ctrl+V.');
    log('If Spotify says some are already added, choose "Add new ones". Waiting...');
    return confirm(landed, manualTimeout + rows.length * 10, rows.length);
  };
}
