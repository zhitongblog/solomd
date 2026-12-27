#!/usr/bin/env node
/**
 * SoloMD Live Runtime Performance Smoke Probe (Layer 3 Perf Gate)
 *
 * Samples idle CPU% (system-wide, Task Manager convention) and process-tree RAM
 * (SoloMD + its own WebView2 child processes on Windows, or host binary on macOS)
 * locally or remotely over SSH.
 *
 * Usage:
 *   node scripts/perf-smoke-probe.mjs --attach [--sample-sec 8] [--max-idle-cpu 2.0] [--max-ram-mb 360]
 *   node scripts/perf-smoke-probe.mjs --binary <path> [--settle-sec 6] [--sample-sec 10]
 *   node scripts/perf-smoke-probe.mjs --win-host Alex@DESKTOP-ACJIQDA.local [--attach | --binary "C:\\Program Files\\SoloMD\\SoloMD.exe"]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_DIR = path.resolve(__dirname, '..');

/**
 * Traverse parent -> child PID edges starting from `rootPids`, returning every
 * PID in the process tree (safe against cyclic/duplicate inputs).
 */
export function collectDescendantPids(rootPids, edges) {
  const childrenByParent = new Map();
  for (const { pid, ppid } of edges) {
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
    childrenByParent.get(ppid).push(pid);
  }
  const visited = new Set();
  const queue = [];
  for (const r of rootPids) {
    if (Number.isInteger(r) && r > 0 && !visited.has(r)) {
      visited.add(r);
      queue.push(r);
    }
  }
  while (queue.length > 0) {
    const cur = queue.shift();
    const kids = childrenByParent.get(cur) || [];
    for (const k of kids) {
      if (!visited.has(k)) {
        visited.add(k);
        queue.push(k);
      }
    }
  }
  return [...visited];
}

/**
 * Compute total CPU seconds burned across surviving/new PIDs in the tree
 * (`sum_{pid in after} max(0, after[pid] - (before[pid] ?? 0))`) so a short-lived
 * child exiting mid-window never subtracts from and masks surviving CPU usage.
 */
export function computeTreeDeltaCpuSec(beforeByPid, afterByPid) {
  let total = 0;
  for (const [pid, cpuAfter] of Object.entries(afterByPid || {})) {
    const afterVal = Number(cpuAfter);
    if (!Number.isFinite(afterVal) || afterVal < 0) continue;
    const beforeVal = Number(beforeByPid?.[pid] ?? 0);
    const delta = afterVal - (Number.isFinite(beforeVal) && beforeVal >= 0 ? beforeVal : 0);
    if (delta > 0) total += delta;
  }
  return Math.round(total * 1000) / 1000;
}

/**
 * Compute Task-Manager-equivalent system-wide CPU% over a sampling window.
 * `deltaCpuSec` is the sum of CPU seconds consumed by all processes in the tree.
 */
export function computeIdleCpuPercent(deltaCpuSec, wallSec, logicalCores) {
  if (!Number.isFinite(deltaCpuSec) || deltaCpuSec <= 0) return 0;
  if (!Number.isFinite(wallSec) || wallSec <= 0) return 0;
  const cores = Math.max(1, Number(logicalCores) || 1);
  return Math.round((deltaCpuSec / (wallSec * cores)) * 10000) / 100;
}

/**
 * Evaluate sampled idle CPU% and RAM MB against configured budgets.
 * Rejects non-finite or negative budgets loudly instead of silently passing.
 */
export function evaluatePerfBudgets(sample, budgets) {
  const violations = [];
  const maxCpu = Number(budgets?.maxIdleCpuPct ?? 2.0);
  const maxRam = Number(budgets?.maxRamMb ?? 360);
  if (!Number.isFinite(maxCpu) || maxCpu < 0) {
    violations.push(`Invalid maxIdleCpuPct budget: ${budgets?.maxIdleCpuPct}`);
  }
  if (!Number.isFinite(maxRam) || maxRam <= 0) {
    violations.push(`Invalid maxRamMb budget: ${budgets?.maxRamMb}`);
  }
  if (sample.processCount <= 0) {
    violations.push('No SoloMD process found during sampling window');
  }
  if (Number.isFinite(maxCpu) && maxCpu >= 0 && sample.idleCpuPct > maxCpu) {
    violations.push(
      `Idle CPU ${sample.idleCpuPct.toFixed(2)}% exceeded budget ${maxCpu.toFixed(2)}%`,
    );
  }
  if (Number.isFinite(maxRam) && maxRam > 0 && sample.workingSetMb > maxRam) {
    violations.push(
      `WorkingSet RAM ${sample.workingSetMb.toFixed(1)} MB exceeded budget ${maxRam.toFixed(1)} MB`,
    );
  }
  return { ok: violations.length === 0, violations };
}

function requireFiniteNumber(flag, raw, { min = 0, max = 1e6 } = {}) {
  if (raw === undefined || raw.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`Invalid value for ${flag}: "${raw}" (expected finite number in [${min}, ${max}])`);
  }
  return n;
}

function requireString(flag, raw) {
  if (!raw || raw.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  if (/[\r\n\0]/.test(raw)) {
    throw new Error(`Invalid control characters in ${flag}`);
  }
  return raw;
}

export function parseCliArgs(argv) {
  const opts = {
    attach: false,
    binary: '',
    winHost: '',
    settleSec: 6,
    sampleSec: 8,
    maxIdleCpuPct: 2.0,
    maxRamMb: 360,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--attach') opts.attach = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--binary') {
      const val = requireString('--binary', argv[++i]);
      if (/[‘’‚‛]/.test(val)) throw new Error('Invalid smart-quote character in --binary');
      opts.binary = val;
    } else if (a === '--win-host') {
      const val = requireString('--win-host', argv[++i]);
      if (val.startsWith('-')) throw new Error(`Invalid --win-host starting with '-': ${val}`);
      opts.winHost = val;
    } else if (a === '--settle-sec') {
      opts.settleSec = requireFiniteNumber('--settle-sec', argv[++i], { min: 1, max: 300 });
    } else if (a === '--sample-sec') {
      opts.sampleSec = requireFiniteNumber('--sample-sec', argv[++i], { min: 1, max: 600 });
    } else if (a === '--max-idle-cpu') {
      opts.maxIdleCpuPct = requireFiniteNumber('--max-idle-cpu', argv[++i], { min: 0, max: 100 });
    } else if (a === '--max-ram-mb') {
      opts.maxRamMb = requireFiniteNumber('--max-ram-mb', argv[++i], { min: 1, max: 65536 });
    } else {
      throw new Error(`Unknown CLI flag: ${a}`);
    }
  }
  return opts;
}

function detectLocalBinary() {
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(REPO_DIR, 'app', 'src-tauri', 'target', 'release', 'SoloMD.exe'),
          path.join(REPO_DIR, 'app', 'src-tauri', 'target', 'debug', 'SoloMD.exe'),
          'C:\\Program Files\\SoloMD\\SoloMD.exe',
        ]
      : [
          path.join(REPO_DIR, 'app', 'src-tauri', 'target', 'release', 'SoloMD'),
          path.join(REPO_DIR, 'app', 'src-tauri', 'target', 'debug', 'SoloMD'),
        ];
  return candidates.find((p) => fs.existsSync(p)) || '';
}

function encodePowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function buildWindowsProbePowerShell(opts) {
  const binaryEscaped = (opts.binary || '').replace(/'/g, "''");
  return `
$ErrorActionPreference = 'Stop'
$attach = ${opts.attach ? '$true' : '$false'}
$bin = '${binaryEscaped}'
$settleSec = ${Math.round(opts.settleSec)}
$sampleSec = ${Math.round(opts.sampleSec)}
$spawned = $null

function Get-TreeSnapshot([int[]]$rootPids) {
  $allCim = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId
  $byParent = @{}
  foreach ($row in $allCim) {
    $pp = [int]$row.ParentProcessId
    if (-not $byParent.ContainsKey($pp)) { $byParent[$pp] = New-Object System.Collections.Generic.List[int] }
    $byParent[$pp].Add([int]$row.ProcessId)
  }
  $visited = New-Object 'System.Collections.Generic.HashSet[int]'
  $q = New-Object 'System.Collections.Generic.Queue[int]'
  foreach ($r in $rootPids) {
    if ($r -gt 0 -and $visited.Add($r)) { $q.Enqueue($r) }
  }
  while ($q.Count -gt 0) {
    $cur = $q.Dequeue()
    if ($byParent.ContainsKey($cur)) {
      foreach ($k in $byParent[$cur]) {
        if ($visited.Add($k)) { $q.Enqueue($k) }
      }
    }
  }
  $cpuByPid = @{}
  $ws = 0.0
  $priv = 0.0
  $count = 0
  foreach ($pidItem in $visited) {
    $p = Get-Process -Id $pidItem -ErrorAction SilentlyContinue
    if ($p) {
      $count++
      $cVal = if ($p.CPU -ne $null) { [double]$p.CPU } else { 0.0 }
      $cpuByPid[[string]$pidItem] = $cVal
      $ws += [double]$p.WorkingSet64
      $priv += [double]$p.PrivateMemorySize64
    }
  }
  return @{ cpuByPid = $cpuByPid; wsMb = ($ws / 1MB); privMb = ($priv / 1MB); count = $count }
}

try {
  $roots = @()
  if ($attach) {
    $roots = @(Get-Process -Name 'SoloMD' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
    if ($roots.Count -eq 0) {
      @{ platform = 'windows'; logicalCores = [Environment]::ProcessorCount; wallSec = 0; deltaCpuSec = 0; idleCpuPct = 0; workingSetMb = 0; privateMb = 0; processCount = 0 } | ConvertTo-Json -Compress
      exit 0
    }
  } else {
    if (-not $bin) {
      foreach ($cand in @('C:\\Program Files\\SoloMD\\SoloMD.exe', 'D:\\code\\notebook\\app\\src-tauri\\target\\release\\SoloMD.exe')) {
        if (Test-Path $cand) { $bin = $cand; break }
      }
    }
    if (-not $bin -or -not (Test-Path $bin)) {
      throw "SoloMD.exe not found (pass --binary or --attach)"
    }
    $spawned = Start-Process -FilePath $bin -PassThru
    Start-Sleep -Seconds $settleSec
    $roots = @($spawned.Id)
  }
  $t0 = Get-Date
  $s0 = Get-TreeSnapshot $roots
  if ($s0.count -eq 0) {
    @{ platform = 'windows'; logicalCores = [Environment]::ProcessorCount; wallSec = 0; deltaCpuSec = 0; idleCpuPct = 0; workingSetMb = 0; privateMb = 0; processCount = 0 } | ConvertTo-Json -Compress
    exit 0
  }
  Start-Sleep -Seconds $sampleSec
  $t1 = Get-Date
  $s1 = Get-TreeSnapshot $roots
  $wall = ($t1 - $t0).TotalSeconds
  $cores = [Environment]::ProcessorCount
  $deltaCpu = 0.0
  foreach ($k in $s1.cpuByPid.Keys) {
    $after = [double]$s1.cpuByPid[$k]
    $before = if ($s0.cpuByPid.ContainsKey($k)) { [double]$s0.cpuByPid[$k] } else { 0.0 }
    if ($after -gt $before) { $deltaCpu += ($after - $before) }
  }
  $cpuPct = if ($wall -gt 0 -and $cores -gt 0) { [Math]::Round(($deltaCpu / ($wall * $cores)) * 100.0, 2) } else { 0.0 }
  @{
    platform = 'windows'
    hostOnly = $false
    logicalCores = $cores
    wallSec = [Math]::Round($wall, 2)
    deltaCpuSec = [Math]::Round($deltaCpu, 3)
    idleCpuPct = $cpuPct
    workingSetMb = [Math]::Round($s1.wsMb, 1)
    privateMb = [Math]::Round($s1.privMb, 1)
    processCount = $s1.count
  } | ConvertTo-Json -Compress
} finally {
  if ($spawned -and -not $spawned.HasExited) {
    & taskkill /PID $spawned.Id /T /F 2>$null | Out-Null
  }
}
`;
}

function runWindowsProbe(opts) {
  const encoded = encodePowerShell(buildWindowsProbePowerShell(opts));
  let res;
  if (opts.winHost) {
    res = spawnSync(
      'ssh',
      [
        '-o',
        'ConnectTimeout=5',
        '-o',
        'BatchMode=yes',
        '--',
        opts.winHost,
        `powershell -NoProfile -EncodedCommand ${encoded}`,
      ],
      { encoding: 'utf8', timeout: (opts.settleSec + opts.sampleSec + 30) * 1000 },
    );
  } else {
    res = spawnSync(
      'powershell',
      ['-NoProfile', '-EncodedCommand', encoded],
      { encoding: 'utf8', timeout: (opts.settleSec + opts.sampleSec + 30) * 1000 },
    );
  }
  if (res.error) {
    throw new Error(`Windows probe spawn failed: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`Windows probe failed (exit ${res.status}): ${(res.stderr || res.stdout || '').trim()}`);
  }
  const jsonLine = (res.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .reverse()
    .find((l) => l.startsWith('{') && l.endsWith('}'));
  if (!jsonLine) {
    throw new Error(`Windows probe produced no JSON output: ${res.stdout}`);
  }
  return JSON.parse(jsonLine);
}

function parsePsTimeToSec(str) {
  const trimmed = (str || '').trim().replace(',', '.');
  if (!trimmed) return 0;
  let days = 0;
  let rest = trimmed;
  if (rest.includes('-')) {
    const [d, r] = rest.split('-');
    days = Number(d) || 0;
    rest = r;
  }
  const parts = rest.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1];
  if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function snapshotPosixTree(rootPids) {
  const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,rss=,time=,comm='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (ps.status !== 0) return { cpuByPid: {}, rssMb: 0, count: 0 };
  const rows = [];
  for (const line of (ps.stdout || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([0-9:.,-]+)\s+(.+)$/.exec(line);
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      rssKb: Number(m[3]),
      cpuSec: parsePsTimeToSec(m[4]),
      comm: m[5].trim(),
    });
  }
  const effectiveRoots =
    rootPids.length > 0
      ? rootPids
      : rows.filter((r) => /(?:^|\/)SoloMD$/.test(r.comm)).map((r) => r.pid);
  const treePids = new Set(collectDescendantPids(effectiveRoots, rows));
  const cpuByPid = {};
  let rssKb = 0;
  let count = 0;
  for (const r of rows) {
    if (!treePids.has(r.pid)) continue;
    count++;
    cpuByPid[String(r.pid)] = r.cpuSec;
    rssKb += r.rssKb;
  }
  return { cpuByPid, rssMb: Math.round((rssKb / 1024) * 10) / 10, count };
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

function terminatePosixChild(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {}
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  }, 500);
  timer.unref?.();
}

async function runPosixProbe(opts) {
  let child = null;
  const rootPids = [];
  const onSignal = (sig) => {
    terminatePosixChild(child);
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    if (!opts.attach) {
      const bin = opts.binary || detectLocalBinary();
      if (!bin || !fs.existsSync(bin)) {
        throw new Error('SoloMD binary not found (pass --binary <path> or --attach)');
      }
      child = spawn(bin, [], { stdio: 'ignore', detached: false });
      if (child.pid) rootPids.push(child.pid);
      await sleep(opts.settleSec * 1000);
    }
    const t0 = performance.now();
    const s0 = snapshotPosixTree(rootPids);
    if (s0.count === 0) {
      return {
        platform: process.platform,
        hostOnly: process.platform === 'darwin',
        logicalCores: Math.max(1, os.cpus().length),
        wallSec: 0,
        deltaCpuSec: 0,
        idleCpuPct: 0,
        workingSetMb: 0,
        privateMb: 0,
        processCount: 0,
      };
    }
    await sleep(opts.sampleSec * 1000);
    const t1 = performance.now();
    const s1 = snapshotPosixTree(rootPids);
    const wallSec = (t1 - t0) / 1000;
    const cores = Math.max(1, os.cpus().length);
    const deltaCpuSec = computeTreeDeltaCpuSec(s0.cpuByPid, s1.cpuByPid);
    return {
      platform: process.platform,
      // On macOS, WKWebView XPC helpers (WebContent/GPU/Networking) are spawned
      // by launchd (ppid=1), so ppid traversal measures the Rust host process only.
      hostOnly: process.platform === 'darwin',
      logicalCores: cores,
      wallSec: Math.round(wallSec * 100) / 100,
      deltaCpuSec,
      idleCpuPct: computeIdleCpuPercent(deltaCpuSec, wallSec, cores),
      workingSetMb: s1.rssMb,
      privateMb: s1.rssMb,
      processCount: s1.count,
    };
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    terminatePosixChild(child);
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const sample =
    opts.winHost || process.platform === 'win32'
      ? runWindowsProbe(opts)
      : await runPosixProbe(opts);

  const verdict = evaluatePerfBudgets(sample, {
    maxIdleCpuPct: opts.maxIdleCpuPct,
    maxRamMb: opts.maxRamMb,
  });

  if (opts.json) {
    console.log(
      JSON.stringify(
        { sample, budgets: { maxIdleCpuPct: opts.maxIdleCpuPct, maxRamMb: opts.maxRamMb }, verdict },
        null,
        2,
      ),
    );
  } else {
    const scopeTag = sample.hostOnly ? ' [macOS host-only: WKWebView XPC helpers run under launchd]' : '';
    console.log(
      `[perf-smoke] platform=${sample.platform} procs=${sample.processCount} cores=${sample.logicalCores} window=${sample.wallSec}s | idleCPU=${sample.idleCpuPct}% (budget <= ${opts.maxIdleCpuPct}%) | RAM=${sample.workingSetMb} MB (budget <= ${opts.maxRamMb} MB)${scopeTag}`,
    );
    if (!verdict.ok) {
      for (const v of verdict.violations) console.error(`  ❌ ${v}`);
    } else {
      console.log('  ✅ Runtime idle CPU & RAM within budget');
    }
  }
  process.exit(verdict.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(`[perf-smoke] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
