#!/usr/bin/env node
/**
 * record-and-replay — replay şablonu.
 *
 * Kayıttan skill üretirken UI-replay gerekiyorsa bu iskeleti kopyalayıp
 * adım listesini doldurun. Kurallar:
 *   - Koordinat DEĞİL, semantik locator kullanın: getByTestId > getByRole > getByLabel > getByText.
 *   - Her kritik adımdan sonra doğrulama yapın (expect / waitFor).
 *   - Hassas değerleri (şifre, token) env değişkeninden alın, koda gömmeyin.
 *   - Kaydedicinin kalıcı profili (login oturumları) yeniden kullanılır.
 */

import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright';

const PROFILE_DIR = path.join(os.homedir(), '.agents', 'recordings', '.browser-profile');

const context = await chromium
  .launchPersistentContext(PROFILE_DIR, { headless: false, viewport: null, channel: 'chrome' })
  .catch(() => chromium.launchPersistentContext(PROFILE_DIR, { headless: false, viewport: null }));

const page = context.pages()[0] || (await context.newPage());

try {
  // === ADIMLAR — kayıttan üretilen aksiyonlarla değiştirin =================
  await page.goto('https://example.com');

  // Örnek: await page.getByRole('button', { name: 'Add expense' }).click();
  // Örnek: await page.getByLabel('Amount').fill(process.env.AMOUNT ?? '100');
  // Örnek doğrulama:
  // await page.getByText('Expense saved').waitFor({ timeout: 10_000 });
  // ==========================================================================

  console.log(JSON.stringify({ status: 'ok' }));
} catch (error) {
  console.error(JSON.stringify({ status: 'failed', message: String(error && error.message) }));
  process.exitCode = 1;
} finally {
  await context.close();
}
