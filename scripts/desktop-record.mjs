#!/usr/bin/env node
/**
 * record-and-replay — masaüstü kayıt modu (OpenAdapt), cross-platform sürücü.
 *
 * Usage:
 *   node desktop-record.mjs start  <slug> [minutes] [--video]
 *   node desktop-record.mjs pause  <slug>             # duraklat (bölümü kapatır)
 *   node desktop-record.mjs resume <slug> [minutes]   # devam et (yeni bölüm)
 *   node desktop-record.mjs stop   <slug>             # kaydı durdur
 *   node desktop-record.mjs status <slug>             # durum + sayılar (JSON)
 *
 * Kayıt motorları — Codex paritesi, TÜM platformlarda aynı:
 *   VARSAYILAN (lite): desktop-lite-recorder.py — tek süreç, pynput tabanlı.
 *     Input event akışı + pencere değişimleri + TIK ANINDA yarı-çözünürlük JPEG.
 *     Video yok, sürekli ekran okuma yok → CPU ~%1-3. macOS/Windows/Linux(X11).
 *     Codex'in Record & Replay'i de video kaydetmez; doğru denge bu.
 *   --engine openadapt: OpenAdapt (çok süreçli, ağır — sadece zengin SQLite
 *     çıktısı gerekiyorsa). --video: OpenAdapt + kesintisiz video — DENEYSEL ve
 *     RİSKLİ (ham kare akışı makineyi boğabilir); kullanıcı açıkça istemedikçe verme.
 *
 * Durdurma sinyalsizdir: her iki motor da <outDir>/STOP dosyasını izler —
 * kayıt her platformda düzgün finalize olur, Windows'ta sinyal derdi yoktur.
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
const IS_MAC = process.platform === 'darwin';
const ROOT = path.join(os.homedir(), '.agents', 'recordings');
const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'desktop-runner.py');

const rawArgs = process.argv.slice(2);
const FLAG_VIDEO = rawArgs.includes('--video');
const engineIdx = rawArgs.indexOf('--engine');
const ENGINE = FLAG_VIDEO ? 'openadapt'
  : (engineIdx !== -1 ? rawArgs[engineIdx + 1] : 'lite');
const positional = rawArgs.filter((a, i) => !a.startsWith('--') && (engineIdx === -1 || i !== engineIdx + 1));
const [CMD, SLUG, MINUTES_RAW] = positional;
if (!CMD || !SLUG) {
  console.error('usage: desktop-record.mjs start|pause|resume|stop|status <slug> [minutes] [--engine lite|openadapt] [--video]');
  process.exit(2);
}
const MINUTES = Math.min(Math.max(Number(MINUTES_RAW || 30) || 30, 1), 240);
const VIDEO_MODE = FLAG_VIDEO;

const OUT_DIR = path.join(ROOT, SLUG);
const PID_FILE = path.join(OUT_DIR, 'desktop.pid');
const LOG_FILE = path.join(OUT_DIR, 'recorder.log');
const DB_FILE = path.join(OUT_DIR, 'recording.db');           // openadapt motoru
const EVENTS_FILE = path.join(OUT_DIR, 'desktop-events.jsonl'); // lite motoru
const SCREENS_DIR = path.join(OUT_DIR, 'screens');
const STOP_FILE = path.join(OUT_DIR, 'STOP');
const PAUSED_FILE = path.join(OUT_DIR, 'PAUSED');
const LOCK_FILE = path.join(ROOT, '.desktop-lock');
const LITE_RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'desktop-lite-recorder.py');

process.env.PATH = [
  path.join(os.homedir(), '.local', 'bin'),
  process.env.PATH || '',
].join(path.delimiter);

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

// openadapt'ın uv tool venv'indeki python'u bul (runner'ı onunla çalıştırırız).
function findVenvPython() {
  const r = spawnSync('uv', ['tool', 'dir'], { encoding: 'utf8', shell: IS_WIN });
  if (r.status === 0) {
    const p = path.join(r.stdout.trim(), 'openadapt', IS_WIN ? 'Scripts' : 'bin', IS_WIN ? 'python.exe' : 'python');
    if (fs.existsSync(p)) return p;
  }
  // pipx / elle kurulum: openadapt shim'inin shebang'ından çözmeyi dene
  const which = spawnSync(IS_WIN ? 'where' : 'which', ['openadapt'], { encoding: 'utf8', shell: IS_WIN });
  if (which.status === 0) {
    const shim = which.stdout.trim().split('\n')[0];
    try {
      const first = fs.readFileSync(shim, 'utf8').split('\n')[0];
      const m = first.match(/^#!(.+python[\w.]*)/);
      if (m && fs.existsSync(m[1])) return m[1];
    } catch { /* binary shim olabilir */ }
  }
  return null;
}

// --- SQLite sayımı: sqlite3 CLI → node:sqlite → python ----------------------
async function dbCount(db, table) {
  if (!fs.existsSync(db)) return 0;
  const cli = spawnSync('sqlite3', [db, `SELECT count(*) FROM ${table}`], { encoding: 'utf8' });
  if (cli.status === 0) return parseInt(cli.stdout.trim(), 10) || 0;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const d = new DatabaseSync(db);
    const row = d.prepare(`SELECT count(*) AS c FROM ${table}`).get();
    d.close();
    return Number(row.c) || 0;
  } catch { /* eski Node ya da kilitli DB — python'a düş */ }
  for (const py of IS_WIN ? ['python', 'py'] : ['python3', 'python']) {
    const r = spawnSync(py, ['-c',
      `import sqlite3;print(sqlite3.connect(r"${db.replace(/\\/g, '\\\\')}").execute("SELECT count(*) FROM ${table}").fetchone()[0])`,
    ], { encoding: 'utf8' });
    if (r.status === 0) return parseInt(r.stdout.trim(), 10) || 0;
  }
  return 0;
}

// Motor-bilinçsiz toplam sayım: hem SQLite (openadapt) hem JSONL (lite) bölümleri.
const JSONL_KIND = { action_event: 'input', window_event: 'window' };
function jsonlCount(file, kind) {
  try {
    let n = 0;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (line.includes(`"kind":"${kind}"`) || line.includes(`"kind": "${kind}"`)) n += 1;
    }
    return n;
  } catch { return 0; }
}

async function totalCount(table) {
  let total = 0;
  if (fs.existsSync(OUT_DIR)) {
    for (const f of fs.readdirSync(OUT_DIR)) {
      if (/^recording(-part\d+)?\.db$/.test(f)) {
        total += await dbCount(path.join(OUT_DIR, f), table);
      } else if (/^desktop-events(-part\d+)?\.jsonl$/.test(f) && JSONL_KIND[table]) {
        total += jsonlCount(path.join(OUT_DIR, f), JSONL_KIND[table]);
      }
    }
  }
  if (table === 'screenshot' && fs.existsSync(SCREENS_DIR)) {
    total += fs.readdirSync(SCREENS_DIR).filter((f) => f.endsWith('.jpg')).length;
  }
  return total;
}

function listVideos() {
  if (!fs.existsSync(OUT_DIR)) return [];
  return fs.readdirSync(OUT_DIR)
    .filter((f) => f.endsWith('.mp4'))
    .map((f) => path.join(OUT_DIR, f));
}

// --- runner yaşam döngüsü -----------------------------------------------------
function launchRecorder(minutes) {
  const python = findVenvPython();
  if (!python) {
    fail({ error: 'openadapt_not_installed', fix: 'uv tool install --python 3.12 "openadapt[capture]" --with matplotlib' });
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.rmSync(STOP_FILE, { force: true }); // bayat STOP anında durdurmasın
  const logFd = fs.openSync(LOG_FILE, 'a');
  const script = ENGINE === 'openadapt'
    ? [RUNNER, OUT_DIR, SLUG, String(minutes), VIDEO_MODE ? 'video' : 'images']
    : [LITE_RUNNER, OUT_DIR, SLUG, String(minutes)];
  const child = spawn(python, script, {
    detached: !IS_WIN,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
    env: {
      ...process.env,
      // openadapt motoru için ayarlar (lite bunları okumaz):
      RECORD_VIDEO: VIDEO_MODE ? 'true' : 'false',
      RECORD_FULL_VIDEO: VIDEO_MODE ? 'true' : 'false',
      RECORD_IMAGES: VIDEO_MODE ? 'false' : 'true',
      // Ham kare akışını frenle — makinenin boğulmasını engellemenin anahtarı.
      SCREEN_CAPTURE_FPS: '2',
      ...(IS_MAC && VIDEO_MODE
        ? { VIDEO_ENCODING: 'h264_videotoolbox', VIDEO_PIXEL_FORMAT: 'nv12' }
        : {}),
    },
  });
  child.unref();
  fs.closeSync(logFd);
  fs.writeFileSync(PID_FILE, String(child.pid));
  fs.writeFileSync(LOCK_FILE, String(child.pid));
  return child.pid;
}

// Başlangıç doğrulaması: runner READY yazana ya da çıktı dosyası oluşana kadar
// bekle (soğuk python importu 5-10 sn sürebilir).
async function verifyStarted(pid) {
  for (let i = 0; i < 50; i += 1) {
    if (!pidAlive(pid)) return false;
    if (fs.existsSync(ENGINE === 'openadapt' ? DB_FILE : EVENTS_FILE)) return true;
    try {
      if (fs.readFileSync(LOG_FILE, 'utf8').includes('READY')) return true;
    } catch {}
    await sleep(600);
  }
  return false;
}

// Nazik durdurma: STOP dosyası → runner drain edip mp4'ü finalize eder.
async function gracefulStop(pid) {
  fs.writeFileSync(STOP_FILE, 'stop\n');
  for (let i = 0; i < 120 && pidAlive(pid); i += 1) await sleep(1000);
  if (pidAlive(pid)) {
    // Son çare — veri SQLite'ta güvende ama video finalize edilmemiş olabilir.
    // POSIX'te runner detached (grup lideri) başlar: -pid tüm multiprocessing
    // worker'larını da öldürür (yetim süreç kalmasın).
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
  while (
    fs.existsSync(path.join(OUT_DIR, `recording-part${n}.db`)) ||
    fs.existsSync(path.join(OUT_DIR, `desktop-events-part${n}.jsonl`))
  ) n += 1;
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
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const old of [DB_FILE, EVENTS_FILE]) {
      if (fs.existsSync(old)) fs.renameSync(old, `${old}.${stamp}.bak`);
    }
    const pid = launchRecorder(MINUTES);
    if (await verifyStarted(pid)) {
      console.log(JSON.stringify({
        status: 'recording', pid, outDir: OUT_DIR, timeLimitMinutes: MINUTES,
        engine: ENGINE,
        capture: ENGINE === 'lite'
          ? 'lite: event stream + window context + click screenshots (~1-3% CPU)'
          : VIDEO_MODE
            ? (IS_MAC ? 'EXPERIMENTAL video (h264_videotoolbox)' : 'EXPERIMENTAL video (libx264)')
            : 'openadapt: event stream + per-action screenshots (heavy)',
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
    if (fs.existsSync(DB_FILE)) fs.renameSync(DB_FILE, path.join(OUT_DIR, `recording-part${n}.db`));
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
      actionEvents: await totalCount('action_event'),
      videos: listVideos(),
    }));
  },

  async status() {
    const pid = readNum(PID_FILE);
    console.log(JSON.stringify({
      recording: Boolean(pid && pidAlive(pid)),
      paused: fs.existsSync(PAUSED_FILE),
      actionEvents: await totalCount('action_event'),
      windowEvents: await totalCount('window_event'),
      screenshots: await totalCount('screenshot'),
      videos: listVideos(),
      outDir: OUT_DIR,
    }));
  },
};

if (!main[CMD]) {
  console.error('usage: desktop-record.mjs start|pause|resume|stop|status <slug> [minutes] [--light|--video]');
  process.exit(2);
}
await main[CMD]();
