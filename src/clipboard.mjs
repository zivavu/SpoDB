// Windows clipboard, text only.
import { spawnSync } from 'node:child_process';

export function powershell(script, input = '') {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
    input, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`PowerShell failed: ${r.stderr.trim()}`);
  return r.stdout;
}

export const clipboard = {
  // Everything we write is percent-encoded ASCII, so console encoding is moot.
  write: (text) => void powershell('Set-Clipboard -Value ([Console]::In.ReadToEnd())', text),
  read: () => powershell('[Console]::OutputEncoding=[Text.Encoding]::UTF8; $t = Get-Clipboard -Raw; if ($t) { [Console]::Write($t) }'),
};
