import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AdidasBlockedError, AdidasRequestError, getAvailabilityWithFallback } from '../hunters/adidas.js';
import { loadAdidasSession } from '../hunters/session-config.js';
import { saleHunterHttpClient } from '../hunters/http-client.js';
import { persistPromoSizes } from '../promo-sizes.js';
import { launchBrowserContext } from '../shared/browser.js';

async function loadManifest(manifestPath) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.manifestVersion !== 1 || typeof manifest.scanRunId !== 'string' ||
      manifest.provider?.toLowerCase() !== 'adidas' || manifest.market?.toUpperCase() !== 'US' ||
      !Array.isArray(manifest.promos)) throw new Error('El manifiesto no corresponde a Adidas US.');
  const ids = new Set();
  for (const promo of manifest.promos) {
    if (!promo || typeof promo.id !== 'string' || !/^[a-z0-9_-]+$/i.test(promo.id) || ids.has(promo.id) ||
        typeof promo.sizesChecked !== 'boolean' || typeof promo.productUrl !== 'string') {
      throw new Error(`Promoción inválida o duplicada: ${String(promo?.id)}.`);
    }
    ids.add(promo.id);
  }
  return manifest;
}

export async function updatePromoSizes(manifestPath, { firstProductId, pageOnly = false } = {}) {
  const file = path.resolve(manifestPath);
  let manifest = await loadManifest(file);
  let updated = 0;
  let failed = 0;
  let stopped = null;
  let totalPending = manifest.promos.filter((promo) => !promo.sizesChecked).length;
  let browserSession;
  try {
    let journal;
    try {
      journal = JSON.parse(await readFile(`${file}.sizes-pending.json`, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (journal) {
      await persistPromoSizes(file, journal.productId, journal.result);
      console.log(`Actualización pendiente recuperada: ${journal.productId}.`);
      updated++;
      manifest = await loadManifest(file);
      totalPending = manifest.promos.filter((promo) => !promo.sizesChecked).length + updated;
    }
    const pending = manifest.promos.filter((promo) => !promo.sizesChecked);
    if (firstProductId) {
      if (!manifest.promos.some((promo) => promo.id === firstProductId)) {
        throw new Error(`El producto ${firstProductId} no está en el manifiesto.`);
      }
      pending.sort((a, b) => Number(b.id === firstProductId) - Number(a.id === firstProductId));
    }
    if (!pending.length) return { updated, failed, stopped };
    const session = await loadAdidasSession();
    const getBrowserSession = async () => {
      if (!browserSession) browserSession = await launchBrowserContext();
      return browserSession;
    };
    const availabilityState = { pageOnly };
    if (process.env.CDP_ENDPOINT !== undefined) await getBrowserSession();
    for (const promo of pending) {
      let availability;
      try {
        availability = await getAvailabilityWithFallback(
          { id: promo.id, url: promo.productUrl },
          { headers: session.headers, httpClient: saleHunterHttpClient, getBrowserSession, availabilityState }
        );
      } catch (error) {
        const status = error.status ?? error.response?.status;
        if (error instanceof AdidasBlockedError || [401, 403, 429].includes(status)) {
          stopped = error.message;
          console.error(`⛔ ${promo.id}: ${error.message}. Se detiene la actualización.`);
          break;
        }
        if (!(error instanceof AdidasRequestError)) throw error;
        failed++;
        console.error(`❌ ${promo.id}: ${error.message}`);
        continue;
      }
      const result = {
        source: availability.source,
        checkedAt: new Date().toISOString(),
        sizes: availability.sizes.map((item) => ({
          size: item.size, sku: item.sku ?? null, stock: item.stock ?? null,
        })),
      };
      const saved = await persistPromoSizes(file, promo.id, result);
      updated++;
      console.log(`${promo.id}: ${result.sizes.length} tallas verificadas (${result.source}).` +
        (saved.variantsUpdated ? '' : ' Variantes no actualizadas por observaciones posteriores.') +
        (saved.variantsUpdated && saved.previousVariantsPreserved
          ? ' No se marcaron agotadas las variantes anteriores no visibles.' : ''));
    }
    return { updated, failed, stopped };
  } finally {
    if (browserSession) await browserSession.close();
    console.log(`Tallas: ${updated} actualizadas; ${totalPending - updated} sin verificar (${failed} con error).` +
      ' El snapshot ofertas no se modificó porque no identifica mercado.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [manifestPath, ...args] = process.argv.slice(2);
  let firstProductId;
  let pageOnly = false;
  let invalid = !manifestPath;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--first' && !firstProductId && args[i + 1] && !args[i + 1].startsWith('--')) {
      firstProductId = args[++i];
    } else if (args[i] === '--page-only' && !pageOnly) {
      pageOnly = true;
    } else {
      invalid = true;
    }
  }
  if (invalid) {
    console.error('Uso: npm run sizes:update -- "C:\\ruta\\promos.json" [--first ID] [--page-only]');
    process.exitCode = 1;
  } else {
    updatePromoSizes(manifestPath, { firstProductId, pageOnly })
      .then(({ failed, stopped }) => { if (failed || stopped) process.exitCode = 1; })
      .catch((error) => {
        console.error(`No se pudo actualizar el manifiesto: ${error.message}`);
        process.exitCode = 1;
      });
  }
}
