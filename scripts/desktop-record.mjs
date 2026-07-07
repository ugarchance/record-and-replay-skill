#!/usr/bin/env node
/**
 * record-and-replay — masaüstü kayıt sürücüsü (cross-platform).
 *
 * Usage:
 *   node desktop-record.mjs start  <slug> [minutes]   # kaydı arka planda başlat (varsayılan 30)
 *   node desktop-record.mjs pause  <slug>             # duraklat (bölümü kapatır)
 *   node desktop-record.mjs resume <slug> [minutes]   # devam et (yeni bölüm)
 *   node desktop-record.mjs stop   <slug>             # kaydı durdur
 *   node desktop-record.mjs status <slug>             # durum + sayılar (JSON)
 *
 * Motor: desktop-lite-recorder.py — tek süreç, pynput tabanlı (Codex paritesi:
 * video yok, sürekli ekran okuma yok). Input event akışı + pencere değişimleri
 * + TIK ANINDA yarı-çözünürlük JPEG → desktop-events.jsonl + screens/.
 * CPU ~%0-3. macOS / Windows / Linux(X11).
 *
 * Python ortamı: skill kökündeki .venv-desktop (pynput+mss+pillow; `node
 * setup.mjs` kurar). Durdurma sinyalsizdir: kaydedici <outDir>/STOP dosyasını
 * izler — her platformda düzgün finalize olur.
 *
 * Pause segment yaklaşımıyla çalışır: süreci askıya almak (SIGSTOP) macOS event
 * tap'ini sessizce düşürebilir; bu yüzden pause bölümü kapatır, resume yenisini açar.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const IS_WIN = process.platform === 'win32';
const ROOT = path.join(os.homedir(), '.agents', 'recordings');
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.dirname(SCRIPTS_DIR);
const LITE_RUNNER = path.join(SCRIPTS_DIR, 'desktop-lite-recorder.py');

const rawArgs = process.argv.slice(2);
const [CMD, SLUG, MINUTES_RAW] = rawArgs.filter((a) => !a.startsWith('--'));
if (!CMD || !SLUG) {
  console.error('usage: desktop-record.mjs start|pause|resume|stop|status <slug> [minutes]');
  process.exit(2);
}
const MINUTES = Math.min(Math.max(Number(MINUTES_RAW || 30) || 30, 1), 240);

const OUT_DIR = path.join(ROOT, SLUG);
const PID_FILE = path.join(OUT_DIR, 'desktop.pid');
const LOG_FILE = path.join(OUT_DIR, 'recorder.log');
const EVENTS_FILE = path.join(OUT_DIR, 'desktop-events.jsonl');
const SCREENS_DIR = path.join(OUT_DIR, 'screens');
const STOP_FILE = path.join(OUT_DIR, 'STOP');
const PAUSED_FILE = path.join(OUT_DIR, 'PAUSED');
const LOCK_FILE = path.join(ROOT, '.desktop-lock');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}

function readNum(file) {
  try { return parseInt(fs.readFileSync(file, 'utf8').trim(), 10); } catch { return null; }
}

function fail(obj, code = 1) {
  console.error(JSON.stringify(obj));
  process.exit(code);
}

// Lite motorun python'u: skill kökündeki minimal venv (node setup.mjs kurar).
function findVenvPython() {
  const p = path.join(SKILL_DIR, '.venv-desktop', IS_WIN ? 'Scripts' : 'bin', IS_WIN ? 'python.exe' : 'python');
  return fs.existsSync(p) ? p : null;
}

// --- sayımlar (desktop-events*.jsonl + screens/) -----------------------------
function jsonlCount(file, kind) {
  try {
    let n = 0;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (line.includes(`"kind": "${kind}"`) || line.includes(`"kind":"${kind}"`)) n += 1;
    }
    return n;
  } catch { return 0; }
}

function totalCount(kind) {
  let total = 0;
  if (fs.existsSync(OUT_DIR)) {
    for (const f of fs.readdirSync(OUT_DIR)) {
      if (/^desktop-events(-part\d+)?\.jsonl$/.test(f)) {
        total += jsonlCount(path.join(OUT_DIR, f), kind);
      }
    }
  }
  return total;
}

function screenshotCount() {
  if (!fs.existsSync(SCREENS_DIR)) return 0;
  return fs.readdirSync(SCREENS_DIR).filter((f) => f.endsWith('.jpg')).length;
}

// --- kaydedici yaşam döngüsü ---------------------------------------------------
function launchRecorder(minutes) {
  const python = findVenvPython();
  if (!python) {
    fail({ error: 'desktop_env_missing', fix: 'cd ' + SKILL_DIR + ' && node setup.mjs' });
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.rmSync(STOP_FILE, { force: true }); // bayat STOP anında durdurmasın
  const logFd = fs.openSync(LOG_FILE, 'a');
  const child = spawn(python, [LITE_RUNNER, OUT_DIR, SLUG, String(minutes)], {
    detached: !IS_WIN,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  });
  child.unref();
  fs.closeSync(logFd);
  fs.writeFileSync(PID_FILE, String(child.pid));
  fs.writeFileSync(LOCK_FILE, String(child.pid));
  return child.pid;
}

// Başlangıç doğrulaması: READY yazana ya da events dosyası oluşana kadar bekle.
async function verifyStarted(pid) {
  for (let i = 0; i < 30; i += 1) {
    if (!pidAlive(pid)) return false;
    if (fs.existsSync(EVENTS_FILE)) return true;
    try {
      if (fs.readFileSync(LOG_FILE, 'utf8').includes('READY')) return true;
    } catch {}
    await sleep(500);
  }
  return false;
}

// Nazik durdurma: STOP dosyası → kaydedici kendini finalize eder (sinyalsiz).
async function gracefulStop(pid) {
  fs.writeFileSync(STOP_FILE, 'stop\n');
  for (let i = 0; i < 30 && pidAlive(pid); i += 1) await sleep(1000);
  if (pidAlive(pid)) {
    // Son çare — POSIX'te grup öldür (yetim thread/süreç kalmasın).
    if (IS_WIN) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else {
      try { process.kill(-pid, 'SIGKILL'); }
      catch { try { process.kill(pid, 'SIGKILL'); } catch {} }
    }
    await sleep(1000);
    return false;
  }
  return true;
}

async function abortLaunch(pid) {
  if (pid && pidAlive(pid)) await gracefulStop(pid);
  fs.rmSync(PID_FILE, { force: true });
  fs.rmSync(STOP_FILE, { force: true });
}

function nextPartNumber() {
  let n = 1;
  while (fs.existsSync(path.join(OUT_DIR, `desktop-events-part${n}.jsonl`))) n += 1;
  return n;
}

// --- komutlar ------------------------------------------------------------------
const main = {
  async start() {
    if (fs.existsSync(LOCK_FILE)) {
      const val = fs.readFileSync(LOCK_FILE, 'utf8').trim();
      if (val === 'paused') fail({ error: 'recording_already_active', state: 'paused', hint: 'resume veya stop kullanın' }, 2);
      const pid = parseInt(val, 10);
      if (pid && pidAlive(pid)) fail({ error: 'recording_already_active', pid }, 2);
    }
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.rmSync(PAUSED_FILE, { force: true });
    if (fs.existsSync(EVENTS_FILE)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.renameSync(EVENTS_FILE, `${EVENTS_FILE}.${stamp}.bak`);
    }
    const pid = launchRecorder(MINUTES);
    if (await verifyStarted(pid)) {
      console.log(JSON.stringify({
        status: 'recording', pid, outDir: OUT_DIR, timeLimitMinutes: MINUTES,
        capture: 'event stream + window context + click screenshots (~0-3% CPU)',
      }));
    } else {
      await abortLaunch(pid);
      fs.rmSync(LOCK_FILE, { force: true });
      let tail = '';
      try { tail = fs.readFileSync(LOG_FILE, 'utf8').split('\n').slice(-5).join('\n'); } catch {}
      fail({ error: 'start_failed', log: LOG_FILE, tail });
    }
  },

  async pause() {
    const pid = readNum(PID_FILE);
    if (!pid) fail({ error: 'no_active_recording' });
    if (!pidAlive(pid)) fail({ error: 'recorder_not_running' });
    const clean = await gracefulStop(pid);
    fs.rmSync(PID_FILE, { force: true });
    fs.rmSync(STOP_FILE, { force: true });
    const n = nextPartNumber();
    if (fs.existsSync(EVENTS_FILE)) fs.renameSync(EVENTS_FILE, path.join(OUT_DIR, `desktop-events-part${n}.jsonl`));
    fs.writeFileSync(PAUSED_FILE, 'paused\n');
    fs.writeFileSync(LOCK_FILE, 'paused');
    console.log(JSON.stringify({ status: 'paused', parts: n, cleanStop: clean, outDir: OUT_DIR }));
  },

  async resume() {
    if (!fs.existsSync(PAUSED_FILE)) fail({ error: 'not_paused' });
    fs.rmSync(PAUSED_FILE, { force: true });
    const pid = launchRecorder(MINUTES);
    if (await verifyStarted(pid)) {
      console.log(JSON.stringify({ status: 'recording', pid, outDir: OUT_DIR, timeLimitMinutes: MINUTES }));
    } else {
      await abortLaunch(pid);
      fs.writeFileSync(PAUSED_FILE, 'paused\n');
      fs.writeFileSync(LOCK_FILE, 'paused');
      fail({ error: 'resume_failed', log: LOG_FILE });
    }
  },

  async stop() {
    const pid = readNum(PID_FILE);
    let clean = true;
    if (pid && pidAlive(pid)) clean = await gracefulStop(pid);
    else if (!pid && !fs.existsSync(PAUSED_FILE)) fail({ error: 'no_active_recording' });
    fs.rmSync(LOCK_FILE, { force: true });
    fs.rmSync(PID_FILE, { force: true });
    fs.rmSync(PAUSED_FILE, { force: true });
    fs.rmSync(STOP_FILE, { force: true });
    console.log(JSON.stringify({
      status: 'completed', outDir: OUT_DIR, cleanStop: clean,
      actionEvents: totalCount('input'),
      screenshots: screenshotCount(),
    }));
  },

  async status() {
    const pid = readNum(PID_FILE);
    console.log(JSON.stringify({
      recording: Boolean(pid && pidAlive(pid)),
      paused: fs.existsSync(PAUSED_FILE),
      actionEvents: totalCount('input'),
      windowEvents: totalCount('window'),
      screenshots: screenshotCount(),
      outDir: OUT_DIR,
    }));
  },
};

if (!main[CMD]) {
  console.error('usage: desktop-record.mjs start|pause|resume|stop|status <slug> [minutes]');
  process.exit(2);
}
await main[CMD]();
