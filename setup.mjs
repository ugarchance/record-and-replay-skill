#!/usr/bin/env node
/**
 * record-and-replay setup (cross-platform): playwright package + (Chromium only
 * when Chrome is missing) + self-tests. macOS / Windows / Linux.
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
    return ['/Applications/Google Chrome.app',
      path.join(process.env.HOME || '', 'Applications', 'Google Chrome.app')]
      .some((p) => fs.existsSync(p));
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
  console.log('→ Google Chrome found; skipping browser download (recorder uses channel: chrome).');
} else {
  console.log('→ No Google Chrome; downloading Chromium…');
  if (sh('npx', ['playwright', 'install', 'chromium']).status !== 0) process.exit(1);
}

// Minimal Python venv for the desktop engine (pynput+mss+pillow, ~50 MB).
// Skipped without uv — browser mode works fine without Python.
const VENV = path.join(HERE, '.venv-desktop');
const venvPython = path.join(VENV, IS_WIN ? 'Scripts' : 'bin', IS_WIN ? 'python.exe' : 'python');
let desktopReady = fs.existsSync(venvPython);
if (desktopReady) {
  console.log('→ Desktop venv already present (.venv-desktop).');
} else if (spawnSync('uv', ['--version'], { stdio: 'ignore', shell: IS_WIN }).status === 0) {
  console.log('→ Installing desktop recording venv (pynput+mss+pillow)…');
  if (sh('uv', ['venv', '--python', '3.12', VENV]).status === 0) {
    desktopReady = sh('uv', ['pip', 'install', '--python', venvPython, 'pynput', 'mss', 'pillow']).status === 0;
  }
} else {
  console.log('→ uv not found; for desktop mode install https://docs.astral.sh/uv/ and rerun `node setup.mjs` (browser mode is unaffected).');
}

if (!process.argv.includes('--skip-self-test')) {
  console.log('→ Running browser self-test…');
  if (sh('node', [path.join('scripts', 'recorder.mjs'), '--self-test']).status !== 0) process.exit(1);
  if (desktopReady) {
    console.log('→ Running desktop self-test…');
    if (sh(venvPython, [path.join('scripts', 'desktop-selftest.py')]).status !== 0) process.exit(1);
  }
}

if (desktopReady && process.platform === 'darwin') {
  // Desktop capture silently records nothing without TCC permission, so report
  // it here rather than letting the first real recording come back empty.
  const r = spawnSync(venvPython, [path.join(HERE, 'scripts', 'desktop-permissions.py')], { encoding: 'utf8' });
  try {
    const perms = JSON.parse((r.stdout || '{}').trim());
    if (perms.inputMonitoring === false || perms.screenRecording === false) {
      console.log('→ macOS permissions still missing for desktop mode. Grant them with:');
      console.log('    node scripts/desktop-record.mjs permissions');
    }
  } catch { /* ignore */ }
}

console.log('✓ Setup complete. Link into agent directories with: node install.mjs');
