'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const marker = '# wechat-inbox-log-write-tolerance-v2';
const variable = 'WECHAT_INBOX_ASR_RUN_ID';

// Only the known, generated template is upgraded. SilentlyContinue alone
// does not catch terminating SetContentCommand IOExceptions in Windows PS.
function upgrade(source) {
  if (source.includes(marker)) return source;
  const anchor = /^\$RunLog = Join-Path \$Root "transcribe-last\.log"\r?$/m;
  const set = /\| Set-Content -LiteralPath \$RunLog -Encoding UTF8(?: -ErrorAction SilentlyContinue)?(?=\r?$)/gm;
  const append = /^( *)Add-Content -LiteralPath \$RunLog -Encoding UTF8(?: -ErrorAction SilentlyContinue)? -Value /gm;
  if (!anchor.test(source) || !source.includes('$NativeProcessRunnerVersion = "diagnostics-process-v2"')
    || (source.match(set) || []).length !== 2 || (source.match(append) || []).length !== 3
    || (source.match(/(?:Set|Add)-Content -LiteralPath \$RunLog/g) || []).length !== 5) return null;
  const header = [
    marker,
    '$runId = $env:WECHAT_INBOX_ASR_RUN_ID',
    'if ($runId -cmatch "^[0-9a-f]{32}$") { $RunLog = Join-Path $Root ("transcribe-run-" + $runId + ".log") }',
    '$inboxPrivate = $runId -cmatch "^[0-9a-f]{32}$"',
    'function Select-InboxRunLog {',
    '  param([object]$Lines)',
    '  foreach ($line in $Lines) {',
    '    if ($line -like "---*") { break }',
    '    if ($line -cmatch "^(time|status|mode|chunkSeconds|chunkRetrySeconds|chunkCount|recoveryTriggered|skippedRepeatChunks|ffmpegExit|whisperExit|progressStage|progressCurrent|progressTotal|progressPercent|progressStartedAt|progressHeartbeatAt|progressPid)=[0-9A-Za-z_:T+. -]{1,64}$") { $line }',
    '  }',
    '}',
    'function Add-InboxRunLog {',
    '  param([object]$Value)',
    '  if ($runId -eq "off") { return }',
    '  try { if ($inboxPrivate) { $Value = @(Select-InboxRunLog -Lines $Value) } } catch { return }',
    '  try { Add-Content -LiteralPath $RunLog -Encoding UTF8 -ErrorAction Stop -Value $Value } catch {}',
    '}',
  ].join(source.includes('\r\n') ? '\r\n' : '\n');
  return source
    .replace(set, '| & { if ($runId -ne "off") { try { if ($inboxPrivate) { $logFields = @(Select-InboxRunLog -Lines @($input)) } else { $logFields = @($input) }; $logFields | Set-Content -LiteralPath $RunLog -Encoding UTF8 -ErrorAction Stop } catch {} } }')
    .replace(append, '$1Add-InboxRunLog -Value ')
    .replace(anchor, line => line + '\n' + header);
}

// A child may survive a parent crash. Never remove a live (2h maximum)
// attempt, a linked file, or anything outside our own exact naming scheme.
function roomForLog(root) {
  const dir = fs.lstatSync(root);
  if (!dir.isDirectory() || dir.isSymbolicLink()) return false;
  let count = 0, bytes = 0, removed = 0;
  for (const name of fs.readdirSync(root)) {
    if (!/^transcribe-run-[a-f0-9]{32}\.log$/.test(name)) continue;
    const file = path.join(root, name);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) continue;
      if (removed < 16 && Date.now() - st.mtimeMs > 24 * 3600000) {
        fs.unlinkSync(file);
        removed++;
        continue;
      }
      bytes += st.size;
    } catch (_) { /* busy or disappeared */ }
    if (++count >= 16 || bytes >= 8 * 1024 * 1024) return false;
  }
  return true;
}

function createLogs(root, isolated) {
  const last = path.join(root, 'transcribe-last.log');
  let current = '', id = '';
  function discard() {
    if (current) {
      try { fs.unlinkSync(current); } catch (_) { /* best effort */ }
      current = '';
    }
    id = '';
  }
  function begin() {
    if (!isolated) return;
    discard();
    try {
      if (!roomForLog(root)) { id = 'off'; return; }
      const nonce = crypto.randomBytes(16).toString('hex');
      const file = path.join(root, 'transcribe-run-' + nonce + '.log');
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      id = nonce;
      current = file;
    } catch (_) { id = 'off'; }
  }
  return {
    begin,
    wrapper(fields) {
      if (!isolated) return { ...fields, logPath: last };
      if (!id) begin();
      // The wrapper may contain stdout (the complete transcript). This
      // private run log is strictly for status and progress, even on crash.
      return { logPath: current, status: fields.status, command: 'local-asr' };
    },
    env: () => isolated ? { [variable]: id || 'off' } : {},
    path: () => isolated ? current : last,
    publish: () => {
      if (!current) return;
      try { fs.renameSync(current, last); current = ''; } catch (_) { /* locked last log */ }
    },
    discard,
  };
}

module.exports = { marker, upgrade, createLogs };
