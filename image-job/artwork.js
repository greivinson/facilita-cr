import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makePromoCopy } from './promo-copy.js';
import { readIndex, relativePath, resolveStoredPath, writeIndex, writeJson } from './local-store.js';
import { isShopifySimonProvider } from '../shared/provider-brand.js';

const requireFromHunter = createRequire(new URL('../sale-hunter/package.json', import.meta.url));
const TEMPLATE_PATH = fileURLToPath(new URL('./template.html', import.meta.url));
const RENDER_VERSION = 4;
const COPY_VERSION = 2;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const safeName = (value) => String(value).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 60) || 'producto';
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

async function exists(filePath) {
  try { return (await stat(filePath)).isFile(); } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function loadArtworkSettings(rootDirectory) {
  const brandingPath = path.join(rootDirectory, 'Templates', 'branding.json');
  let branding;
  try {
    branding = JSON.parse(await readFile(brandingPath, 'utf8'));
  } catch (error) {
    throw new Error(`No se pudo leer la configuración local de marca: ${brandingPath}.`, { cause: error });
  }
  for (const key of ['brand', 'tagline', 'cta', 'phone', 'email', 'social']) {
    if (typeof branding?.[key] !== 'string' || !branding[key].trim() || branding[key].length > 100 ||
        branding[key].startsWith('INDICAR ')) {
      throw new Error(`Configura "${key}" en ${brandingPath}.`);
    }
  }
  return { branding, template: await readFile(TEMPLATE_PATH, 'utf8') };
}

export async function createArtworkRenderer() {
  const { chromium } = requireFromHunter('playwright');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1059, height: 1280 }, deviceScaleFactor: 1 });
  await context.route('**/*', (route) => route.abort());
  return {
    async render(template, fields, filePath, sizes = []) {
      const page = await context.newPage();
      const temporary = `${filePath}.${randomUUID()}.tmp`;
      try {
        const html = template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
          if (!(key in fields)) throw new Error(`Campo desconocido en plantilla: ${key}`);
          return escapeHtml(fields[key]);
        });
        await page.setContent(html, { waitUntil: 'load' });
        const grid = page.locator('.sizes-grid');
        if (await grid.count() !== 1) throw new Error('Falta la cuadrícula de tallas en la plantilla.');
        await grid.evaluate((element, values) => {
          for (const value of values) {
            const size = document.createElement('span');
            size.className = 'size';
            size.textContent = value;
            element.appendChild(size);
          }
        }, sizes);
        await page.locator('.photo img').evaluate(async (img) => {
          if (!img.complete) await new Promise((resolve, reject) => {
            img.onload = resolve;
            img.onerror = reject;
          });
          if (!img.naturalWidth) throw new Error('No se pudo cargar la imagen del producto.');
        });
        await page.evaluate(() => {
          for (const selector of ['.title', '.business-name', '.tagline', '.price .amount', '.cta', '.contacts']) {
            const element = document.querySelector(selector);
            if (!element) throw new Error(`Falta ${selector} en la plantilla.`);
            let size = parseFloat(getComputedStyle(element).fontSize);
            while ((element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth) && size > 16) {
              element.style.fontSize = `${--size}px`;
            }
            if (element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth) {
              throw new Error(`El contenido no cabe en ${selector}.`);
            }
          }
          const grid = document.querySelector('.sizes-grid');
          const facts = document.querySelector('.facts');
          if (!facts) throw new Error('Falta .facts en la plantilla.');
          const fitsFacts = () => facts.scrollHeight <= facts.clientHeight && facts.scrollWidth <= facts.clientWidth;
          if (!fitsFacts()) {
            let size = parseFloat(getComputedStyle(facts).fontSize);
            while (!fitsFacts() && size > 16) facts.style.fontSize = `${--size}px`;
          }
          const label = facts.querySelector('.sizes-label');
          if (!fitsFacts() && label) {
            let size = parseFloat(getComputedStyle(label).fontSize);
            while (!fitsFacts() && size > 12) label.style.fontSize = `${--size}px`;
          }
          if (!fitsFacts() && grid && grid.children.length) {
            let chipSize = parseFloat(getComputedStyle(grid.children[0]).fontSize);
            while (!fitsFacts() && chipSize > 10) {
              chipSize--;
              for (const item of grid.children) {
                item.style.fontSize = `${chipSize}px`;
                item.style.padding = chipSize >= 14 ? '3px 5px' : '2px 4px';
                item.style.minWidth = 'auto';
              }
              grid.style.gap = chipSize >= 14 ? '4px' : '3px';
            }
          }
          if (!fitsFacts()) throw new Error('El contenido no cabe en .facts.');
          for (const size of grid.children) {
            const rect = size.getBoundingClientRect();
            const gridRect = grid.getBoundingClientRect();
            const factsRect = facts.getBoundingClientRect();
            if (size.scrollWidth > size.clientWidth || size.scrollHeight > size.clientHeight ||
                rect.right > gridRect.right + 0.5 || rect.bottom > factsRect.bottom + 0.5) {
              throw new Error('El contenido no cabe en la cuadrícula de tallas.');
            }
          }
        });
        await page.screenshot({ path: temporary, type: 'png' });
        await rename(temporary, filePath);
      } catch (error) {
        try { await unlink(temporary); } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') console.error('No se pudo limpiar la imagen temporal:', cleanupError.message);
        }
        throw error;
      } finally {
        await page.close();
      }
    },
    async close() { await browser.close(); },
  };
}

function validatePromo(promo) {
  if (
    typeof promo.title !== 'string' || !promo.title.trim() ||
    promo.title.length > 300 ||
    (promo.category != null && (typeof promo.category !== 'string' || promo.category.length > 120)) ||
    typeof promo.originalPriceUsd !== 'number' || !Number.isFinite(promo.originalPriceUsd) || promo.originalPriceUsd < 0 ||
    typeof promo.salePriceUsd !== 'number' || !Number.isFinite(promo.salePriceUsd) || promo.salePriceUsd < 0 ||
    typeof promo.sizesChecked !== 'boolean' || !Array.isArray(promo.sizes) ||
    promo.sizes.some((size) => typeof size !== 'string' || !size.trim() || size.length > 30)
  ) throw new Error('La promoción no contiene título, precios o tallas válidos.');
}

// Algunas tiendas combinan la talla con el largo ("US 6 Long", "US 6 Regular",
// "US 6 Short"). Para la tarjeta basta la talla base; el manifiesto y D1
// conservan cada variante.
const LENGTH_SUFFIX = /\s+(?:long|regular|short)$/i;

export function displaySizes(sizes) {
  if (!Array.isArray(sizes) || !sizes.length) return [];
  const bases = new Map();
  for (const size of sizes) {
    const base = size.replace(LENGTH_SUFFIX, '').trim();
    bases.set(base, (bases.get(base) ?? 0) + 1);
  }
  // Solo se agrupa cuando la misma talla aparece con más de un largo.
  const grouped = [...bases].some(([, count]) => count > 1);
  if (!grouped) return sizes;
  return [...bases.keys()];
}

export async function generateArtworks({
  rootDirectory, manifestPath, imageResults, exchange, artworkSettings, renderer,
  copy = makePromoCopy,
}) {
  const root = path.resolve(rootDirectory);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (imageResults.length !== manifest.promos.length) throw new Error('Las imágenes no corresponden al manifiesto.');
  const rate = exchange?.config?.tipo_cambio_crc;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
    throw new Error('El tipo de cambio para la imagen debe ser un número positivo.');
  }
  const destination = path.join(path.dirname(manifestPath), 'promocionales');
  const indexPath = path.join(root, '.facilita-artworks.json');
  const entries = await readIndex(indexPath);
  await mkdir(destination, { recursive: true });
  const results = [];

  for (const [index, promo] of manifest.promos.entries()) {
    try {
      validatePromo(promo);
      const original = imageResults[index];
      if (!original?.filePath || original.status === 'error') throw new Error('No hay imagen original disponible.');
      const originalPath = path.resolve(original.filePath);
      relativePath(root, originalPath);
      const imageBytes = await readFile(originalPath);
      const priceCrc = Math.round(promo.salePriceUsd * rate);
      if (!Number.isSafeInteger(priceCrc)) throw new Error('El precio convertido no es válido.');
      const input = {
        provider: manifest.provider, market: manifest.market, id: promo.id, title: promo.title, category: promo.category || '',
        originalPriceUsd: promo.originalPriceUsd, salePriceUsd: promo.salePriceUsd,
        discountPercentage: promo.discountPercentage, sizesChecked: promo.sizesChecked, sizes: promo.sizes,
        ...(manifest.provider?.toLowerCase() === 'nike' && promo.sizesSource === 'pagina'
          ? { sizesSource: 'pagina' } : {}),
        ...(isShopifySimonProvider(manifest.provider) && promo.sizesSource === 'precio'
          ? { sizesSource: 'precio' } : {}),
        priceCrc, tipoCambioCrc: rate, branding: artworkSettings.branding,
        originalHash: hash(imageBytes), templateHash: hash(artworkSettings.template),
        renderVersion: RENDER_VERSION, copyVersion: COPY_VERSION,
      };
      const fingerprint = hash(JSON.stringify(input));
      const filePath = path.join(destination, `${safeName(promo.id)}-${fingerprint.slice(0, 20)}.png`);
      const prior = entries[fingerprint];
      let copyData;
      let status;
      if (prior) {
        const previousPath = resolveStoredPath(root, prior.ruta);
        if (await exists(previousPath) && hash(await readFile(previousPath)) === prior.sha256) {
          if (previousPath !== filePath) {
            try { await copyFile(previousPath, filePath, constants.COPYFILE_EXCL); } catch (error) {
              if (error.code !== 'EEXIST' || hash(await readFile(filePath)) !== prior.sha256) throw error;
            }
          }
          copyData = prior.texto;
          status = 'reutilizada';
        }
      }
      if (!status) {
        copyData = await copy(promo);
        const discount = `Descuento registrado: ${promo.discountPercentage}%`;
        const verifiedSizes = displaySizes(promo.sizesChecked ? promo.sizes : []);
        const sizes = verifiedSizes.length
          ? isShopifySimonProvider(manifest.provider) && promo.sizesSource === 'precio'
            ? 'Tallas a este precio:'
            : manifest.provider?.toLowerCase() === 'nike' && promo.sizesSource === 'pagina'
              ? 'Tallas visibles:'
              : 'Tallas disponibles:'
          : 'Consultar tallas';
        const fields = {
          ...artworkSettings.branding,
          provider: manifest.provider, title: promo.title, phrase: copyData.phrase,
          original: promo.originalPriceUsd > promo.salePriceUsd
            ? `Original: $${promo.originalPriceUsd.toFixed(2)} · Oferta: $${promo.salePriceUsd.toFixed(2)}`
            : `Original no verificado · Oferta: $${promo.salePriceUsd.toFixed(2)}`,
          discount, sizes, price: `₡${priceCrc.toLocaleString('es-CR')}`,
          image: `data:image/${path.extname(originalPath).toLowerCase() === '.png' ? 'png' : 'jpeg'};base64,${imageBytes.toString('base64')}`,
        };
        await renderer.render(artworkSettings.template, fields, filePath, verifiedSizes);
        status = 'generada';
      }
      const imageHash = hash(await readFile(filePath));
      entries[fingerprint] = { ruta: relativePath(root, filePath), sha256: imageHash, texto: copyData };
      results.push({
        productId: promo.id, status, revision: 'pendiente', filePath,
        originalPath, priceCrc, tipoCambio: exchange, texto: copyData, fingerprint,
      });
    } catch (error) {
      console.error(`❌ No se pudo crear el diseño de ${promo?.id ?? 'producto'}: ${error.message}`);
      results.push({ productId: promo?.id ?? null, status: 'error', error: error.message });
    }
  }
  const reportPath = path.join(path.dirname(manifestPath), `artwork-results-${safeName(manifest.scanRunId)}.json`);
  try {
    await writeIndex(indexPath, entries);
  } catch (error) {
    await writeJson(reportPath, { scanRunId: manifest.scanRunId, results, indexError: error.message });
    throw new Error(`No se pudo guardar el índice de diseños: ${error.message}. Reporte: ${reportPath}`);
  }
  await writeJson(reportPath, {
    scanRunId: manifest.scanRunId, scanStatus: manifest.scanStatus, generatedAt: new Date().toISOString(),
    results,
  });
  return { reportPath, results, failed: results.filter((result) => result.status === 'error').length };
}
