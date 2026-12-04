import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

try {
  process.loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url)));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

export const DEFAULT_BROWSER_PROFILE_DIR = './.browser-profile';

export function getBrowserProfileDir() {
  return path.resolve(process.env.BROWSER_PROFILE_DIR || DEFAULT_BROWSER_PROFILE_DIR);
}

export async function launchBrowserContext(options = {}) {
  if (process.env.CDP_ENDPOINT !== undefined) {
    const endpoint = process.env.CDP_ENDPOINT.trim();
    if (!endpoint) throw new Error('CDP_ENDPOINT no puede estar vacío.');

    let browser;
    try {
      browser = await chromium.connectOverCDP(endpoint, { noDefaults: true });
    } catch (err) {
      throw new Error('No se pudo conectar al navegador mediante CDP_ENDPOINT.', { cause: err });
    }

    const context = browser.contexts()[0];
    if (!context) {
      await browser.close();
      throw new Error('El navegador CDP no tiene un contexto existente.');
    }

    return {
      context,
      connectedOverCdp: true,
      async close(page) {
        try {
          if (page && !page.isClosed()) await page.close();
        } finally {
          await browser.close();
        }
      },
    };
  }

  const context = await chromium.launchPersistentContext(getBrowserProfileDir(), {
    channel: 'chrome',
    headless: false,
    ...options,
  });
  return {
    context,
    connectedOverCdp: false,
    async close() {
      await context.close();
    },
  };
}
