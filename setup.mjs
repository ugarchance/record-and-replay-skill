#!/usr/bin/env node
/**
 * record-and-replay kurulumu (cross-platform): playwright paketi + (Chrome yoksa)
 * Chromium + self-test. macOS / Windows / Linux.
 *
 * Usage: node setup.mjs [--skip-self-test]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';
const sh = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { stdio: 'inherit', cwd: HERE, shell: IS_WIN, ...opts });

console.log('→ npm install (playwright)…');
if (sh('npm', ['install', '--no-fund', '--no-audit']).status !== 0) process.exit(1);

function hasChrome() {
  if (process.platform === 'darwin') {
    return fs.existsSync('/Applications/Google Chrome.app');
  }
  if (IS_WIN) {
    return [
      process.env['PROGRAMFILES'],
      process.env['PROGRAMFILES(X86)'],
      process.env['LOCALAPPDATA'],
    ].filter(Boolean).some((base) =>
      fs.existsSync(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    );
  }
  return ['google-chrome', 'google-chrome-stable', 'chrome'].some(
    (c) => spawnSync('which', [c], { stdio: 'ignore' }).status === 0
  );
}

if (hasChrome()) {
  console.log('→ Google Chrome bulundu; tarayıcı indirmesi atlanıyor (channel: chrome kullanılacak).');
} else {
  console.log('→ Google Chrome yok; Chromium indiriliyor…');
  if (sh('npx', ['playwright', 'install', 'chromium']).status !== 0) process.exit(1);
}

// Masaüstü kayıt motoru için minimal Python venv (pynput+mss+pillow, ~50MB).
// uv yoksa atlanır — tarayıcı modu Python'suz da tam çalışır.
const VENV = path.join(HERE, '.venv-desktop');
const venvPython = path.join(VENV, IS_WIN ? 'Scripts' : 'bin', IS_WIN ? 'python.exe' : 'python');
if (fs.existsSync(venvPython)) {
  console.log('→ Masaüstü venv mevcut (.venv-desktop).');
} else if (spawnSync('uv', ['--version'], { stdio: 'ignore', shell: IS_WIN }).status === 0) {
  console.log('→ Masaüstü kayıt venv\'i kuruluyor (pynput+mss+pillow)…');
  if (sh('uv', ['venv', '--python', '3.12', VENV]).status === 0) {
    sh('uv', ['pip', 'install', '--python', venvPython, 'pynput', 'mss', 'pillow']);
  }
} else {
  console.log('→ uv bulunamadı; masaüstü modu için: https://docs.astral.sh/uv/ kurup `node setup.mjs` tekrar çalıştırın (tarayıcı modu etkilenmez).');
}

if (!process.argv.includes('--skip-self-test')) {
  console.log('→ Self-test çalıştırılıyor…');
  if (sh('node', [path.join('scripts', 'recorder.mjs'), '--self-test']).status !== 0) process.exit(1);
}

console.log('✓ Kurulum tamam. Ajan dizinlerine bağlamak için: node install.mjs');
