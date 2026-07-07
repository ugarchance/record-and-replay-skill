#!/usr/bin/env node
/**
 * record-and-replay — masaüstü kayıt modu (OpenAdapt), cross-platform sürücü.
 *
 * Usage:
 *   node desktop-record.mjs start  <slug> [minutes]   # kaydı arka planda başlat (varsayılan 30)
 *   node desktop-record.mjs pause  <slug>             # duraklat (bölümü kapatır: recording-partN.db)
 *   node desktop-record.mjs resume <slug> [minutes]   # devam et (yeni bölüm)
 *   node desktop-record.mjs stop   <slug>             # kaydı durdur
 *   node desktop-record.mjs status <slug>             # durum + event sayıları (JSON)
 *
 * Platformlar: macOS ve Windows (OpenAdapt'ın desteklediği yerler; Linux'ta OpenAdapt yok).
 * macOS/Linux'ta durdurma nazik (üçlü SIGINT — OpenAdapt "Ctrl x3" ister); Windows'ta
 * best-effort (taskkill; OpenAdapt SQLite'a sürekli yazdığı için veri genelde korunur).
 *
 * Pause segment yaklaşımıyla çalışır: süreci askıya almak (SIGSTOP) macOS event
 * tap'ini sessizce düşürebilir; bu yüzden pause bölümü kapatır, resume yenisini açar.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const IS_WIN = process.platform === 'win32';
const ROOT = path.join(os.homedir(), '.agents', 'recordings');

const rawArgs = process.argv.slice(2);
// --video: sürekli video encode (ağır). Varsayılan: aksiyon-başına screenshot
// (RECORD_IMAGES) — CPU dostu ve skill üretimi için yeterli.
const USE_VIDEO = rawArgs.includes('--video');
const [CMD, SLUG, MINUTES_RAW] = rawArgs.filter((a) => !a.startsWith('--'));
if (!CMD || !SLUG) {
  console.error('usage: desktop-record.mjs start|pause|resume|stop|status <slug> [minutes] [--video]');
  process.exit(2);
}
const MINUTES = Math.min(Math.max(Number(MINUTES_RAW || 30) || 30, 1), 240);

const OUT_DIR = path.join(ROOT, SLUG);
const PID_FILE = path.join(OUT_DIR, 'desktop.pid');
const LOG_FILE = path.join(OUT_DIR, 'recorder.log');
const DB_FILE = path.join(OUT_DIR, 'recording.db');
const PAUSED_FILE = path.join(OUT_DIR, 'PAUSED');
const LOCK_FILE = path.join(ROOT, '.desktop-lock');

// uv/pipx shim'leri PATH'te olmayabilir; bilinen konumları ekle.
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

// --- SQLite sayımı: sqlite3 CLI → node:sqlite → python, hangisi varsa -------
// (CLI önce: node:sqlite hâlâ deneysel uyarı basıyor; macOS/Linux'ta CLI hep var.)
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

async function totalCount(table) {
  let total = 0;
  if (fs.existsSync(OUT_DIR)) {
    for (const f of fs.readdirSync(OUT_DIR)) {
      if (/^recording(-part\d+)?\.db$/.test(f)) {
        total += await dbCount(path.join(OUT_DIR, f), table);
      }
    }
  }
  return total;
}

// --- süreç kontrolü ----------------------------------------------------------
async function stopProcess(pid) {
  if (!pidAlive(pid)) return;
  if (IS_WIN) {
    // Windows'ta konsol dışı sürece CTRL_C iletmek güvenilir değil; taskkill best-effort.
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    await sleep(2000);
    return;
  }
  for (let i = 0; i < 3; i += 1) {
    try { process.kill(pid, 'SIGINT'); } catch {}
    await sleep(1000);
  }
  for (let i = 0; i < 15 && pidAlive(pid); i += 1) await sleep(1000);
  if (pidAlive(pid)) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
    await sleep(2000);
  }
}

function launchRecorder(minutes) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const logFd = fs.openSync(LOG_FILE, 'a');
  const captureArgs = ['capture', 'start', '--name', SLUG, '--no-audio',
    USE_VIDEO ? '--video' : '--no-video'];
  const child = spawn('openadapt', captureArgs, {
    cwd: ROOT, // OpenAdapt kayıt dizinini CWD altına <slug>/ olarak yazar
    detached: !IS_WIN,
    stdio: ['ignore', logFd, logFd],
    shell: IS_WIN, // Windows'ta .exe/PATHEXT çözümü için
    windowsHide: true,
    env: {
      ...process.env,
      // Varsayılan hafif mod: video encode yok, event anında screenshot var.
      RECORD_VIDEO: USE_VIDEO ? 'true' : 'false',
      RECORD_IMAGES: USE_VIDEO ? 'false' : 'true',
    },
  });
  child.unref();
  fs.closeSync(logFd);
  const pid = child.pid;
  fs.writeFileSync(PID_FILE, String(pid));
  fs.writeFileSync(LOCK_FILE, String(pid));

  // Süre limiti bekçisi: ayrık bir mini Node süreci — ana script hemen çıkar.
  const watchdog = `
    const ms=${minutes * 60 * 1000}, pid=${pid}, isWin=${IS_WIN};
    const { spawnSync } = require('child_process'); const fs=require('fs');
    setTimeout(async()=>{
      const alive=p=>{try{process.kill(p,0);return true;}catch(e){return e.code==='EPERM';}};
      if(alive(pid)){
        if(isWin){ spawnSync('taskkill',['/PID',String(pid),'/T','/F'],{stdio:'ignore'}); }
        else { for(let i=0;i<3;i++){ try{process.kill(pid,'SIGINT');}catch{} await new Promise(r=>setTimeout(r,1000)); } }
      }
      await new Promise(r=>setTimeout(r,5000));
      try{ if(fs.readFileSync(${JSON.stringify(LOCK_FILE)},'utf8').trim()===String(pid) && !alive(pid)) fs.unlinkSync(${JSON.stringify(LOCK_FILE)}); }catch{}
      process.exit(0);
    }, ms);
  `;
  spawn(process.execPath, ['-e', watchdog], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  return pid;
}

// Başlangıç doğrulaması: süreç canlı VE DB oluştu (soğuk python başlangıcı
// yavaş olabilir → 12 sn'ye kadar bekle; süreç öldüyse hemen pes et).
async function verifyStarted(pid) {
  for (let i = 0; i < 20; i += 1) {
    if (!pidAlive(pid)) return false;
    if (fs.existsSync(DB_FILE)) return true;
    await sleep(600);
  }
  return false;
}

// Başarısız start/resume çalışan süreç bırakmasın.
async function abortLaunch(pid) {
  if (pid && pidAlive(pid)) await stopProcess(pid);
  fs.rmSync(PID_FILE, { force: true });
}

function nextPartNumber() {
  let n = 1;
  while (fs.existsSync(path.join(OUT_DIR, `recording-part${n}.db`))) n += 1;
  return n;
}

function fail(obj, code = 1) {
  console.error(JSON.stringify(obj));
  process.exit(code);
}

// --- komutlar ------------------------------------------------------------------
const main = {
  async start() {
    const probe = spawnSync('openadapt', ['version'], { encoding: 'utf8', shell: IS_WIN });
    if (probe.error || probe.status !== 0) {
      fail({ error: 'openadapt_not_installed', fix: 'uv tool install --python 3.12 "openadapt[capture]" --with matplotlib' });
    }
    if (fs.existsSync(LOCK_FILE)) {
      const val = fs.readFileSync(LOCK_FILE, 'utf8').trim();
      if (val === 'paused') fail({ error: 'recording_already_active', state: 'paused', hint: 'resume veya stop kullanın' }, 2);
      const pid = parseInt(val, 10);
      if (pid && pidAlive(pid)) fail({ error: 'recording_already_active', pid }, 2);
    }
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.rmSync(PAUSED_FILE, { force: true });
    if (fs.existsSync(DB_FILE)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.renameSync(DB_FILE, `${DB_FILE}.${stamp}.bak`);
    }
    const pid = launchRecorder(MINUTES);
    if (await verifyStarted(pid)) {
      console.log(JSON.stringify({ status: 'recording', pid, outDir: OUT_DIR, timeLimitMinutes: MINUTES }));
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
    await stopProcess(pid);
    fs.rmSync(PID_FILE, { force: true });
    const n = nextPartNumber();
    if (fs.existsSync(DB_FILE)) fs.renameSync(DB_FILE, path.join(OUT_DIR, `recording-part${n}.db`));
    fs.writeFileSync(PAUSED_FILE, 'paused\n');
    fs.writeFileSync(LOCK_FILE, 'paused');
    console.log(JSON.stringify({ status: 'paused', parts: n, outDir: OUT_DIR }));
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
    if (pid) await stopProcess(pid);
    else if (!fs.existsSync(PAUSED_FILE)) fail({ error: 'no_active_recording' });
    fs.rmSync(LOCK_FILE, { force: true });
    fs.rmSync(PID_FILE, { force: true });
    fs.rmSync(PAUSED_FILE, { force: true });
    console.log(JSON.stringify({ status: 'completed', outDir: OUT_DIR, actionEvents: await totalCount('action_event') }));
  },

  async status() {
    const pid = readNum(PID_FILE);
    console.log(JSON.stringify({
      recording: Boolean(pid && pidAlive(pid)),
      paused: fs.existsSync(PAUSED_FILE),
      actionEvents: await totalCount('action_event'),
      windowEvents: await totalCount('window_event'),
      screenshots: await totalCount('screenshot'),
      outDir: OUT_DIR,
    }));
  },
};

if (!main[CMD]) {
  console.error('usage: desktop-record.mjs start|pause|resume|stop|status <slug> [minutes]');
  process.exit(2);
}
await main[CMD]();
