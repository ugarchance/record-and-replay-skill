#!/usr/bin/env node
/**
 * Kanonik skill'i ajan skill dizinlerine bağlar (cross-platform).
 * macOS/Linux: symlink; Windows: directory junction (admin gerektirmez).
 *
 * Kanonik konum ~/.agents/skills/record-and-replay değilse (ör. repo başka
 * yere klonlandıysa) önce oraya bağlar, sonra ajan dizinlerine.
 *
 * Usage: node install.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';
const HOME = os.homedir();
const NAME = 'record-and-replay';
const CANONICAL = path.join(HOME, '.agents', 'skills', NAME);

// Ajan kökü varsa skills alt dizini oluşturulur; ajan kurulu değilse atlanır.
const TARGETS = [
  { root: path.join(HOME, '.claude'), skills: path.join(HOME, '.claude', 'skills'), agent: 'Claude Code' },
  { root: path.join(HOME, '.codex'), skills: path.join(HOME, '.codex', 'skills'), agent: 'Codex CLI' },
  { root: path.join(HOME, '.config', 'opencode'), skills: path.join(HOME, '.config', 'opencode', 'skills'), agent: 'opencode' },
];

function link(target, linkPath) {
  const type = IS_WIN ? 'junction' : 'dir';
  if (fs.existsSync(linkPath) || isLink(linkPath)) {
    const st = fs.lstatSync(linkPath);
    if (st.isSymbolicLink() || isJunction(linkPath)) {
      const current = fs.realpathSync(linkPath);
      if (current === fs.realpathSync(target)) {
        console.log(`zaten bağlı: ${linkPath}`);
        return;
      }
      fs.rmSync(linkPath, { recursive: false, force: true });
      fs.symlinkSync(target, linkPath, type);
      console.log(`yeniden bağlandı: ${linkPath} → ${target}`);
      return;
    }
    console.log(`UYARI: ${linkPath} mevcut ve link değil — elle birleştirin.`);
    return;
  }
  fs.symlinkSync(target, linkPath, type);
  console.log(`bağlandı: ${linkPath} → ${target}`);
}

function isLink(p) {
  try { fs.lstatSync(p); return true; } catch { return false; }
}
function isJunction(p) {
  try { const st = fs.lstatSync(p); return st.isSymbolicLink(); } catch { return false; }
}

// 1. Repo kanonik konumda değilse önce oraya bağla (klonlandığı yerden çalışır).
const realHere = fs.realpathSync(HERE);
if (realHere !== (fs.existsSync(CANONICAL) ? fs.realpathSync(CANONICAL) : CANONICAL)) {
  fs.mkdirSync(path.dirname(CANONICAL), { recursive: true });
  link(realHere, CANONICAL);
}

// 2. Ajan dizinlerine bağla.
for (const t of TARGETS) {
  if (!fs.existsSync(t.root)) {
    console.log(`atlandı (${t.agent} kurulu değil): ${t.root}`);
    continue;
  }
  fs.mkdirSync(t.skills, { recursive: true });
  link(fs.existsSync(CANONICAL) ? CANONICAL : realHere, path.join(t.skills, NAME));
}

console.log('Not: SKILL.md formatını destekleyen başka bir ajan için aynı linki onun skill dizinine atmanız yeterli.');
