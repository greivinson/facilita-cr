import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { exportDailyPromos } from './promo-manifest.js';

const ROOT = process.env.OLD_NAVY_EXPORT_DIR || process.env.FACILITA_EXPORT_DIR ||
  'C:\\Users\\angec\\OneDrive\\Documents\\Facilita-CR';
const PAGE_URL = 'https://oldnavy.gap.com/browse/todays-deals/shop-all?cid=3039764';
const API_ORIGIN = 'https://api.gap.com';
const API_PATH = '/v2/product_search_cc_aggregations/v2';
const DEPARTMENTS = [
  ['mujer', '136'], ['hombre', '75'], ['ninos', '48'], ['ninos', '16'],
  ['ninos', '197865397'], ['ninos', '197865398'], ['bebes', '165'], ['bebes', '166'],
];
export const OLD_NAVY_DEFAULT_QUOTAS = Object.freeze({ mujer: 30, hombre: 30, ninos: 0, bebes: 0 });
const EXCLUDED_PRODUCT = new RegExp(String.raw`\b(?:socks?|gloves?|mittens?|beanies?|hats?|baseball caps?|headbands?|scrunchies?|hair|stockings?|gift ?bags?|bags?|totes?|scarf|scarves|ornaments?|christmas|accessor(?:y|ies))\b`, 'i');
const CHALLENGE = /verify (?:that )?you are (?:a human|not a robot)|security verification|access denied|captcha/i;

export function resolveOldNavyQuotas(overrides = {}) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new TypeError('Las cuotas Old Navy deben ser un objeto.');
  }
  const quotas = { ...OLD_NAVY_DEFAULT_QUOTAS };
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(quotas, key) || !Number.isInteger(value) || value < 0 || value > 1000) {
      throw new TypeError(`Cuota Old Navy inválida: ${key}.`);
    }
    quotas[key] = value;
  }
  return quotas;
}

export function parseOldNavyQuotas(value) {
  const quotas = {};
  for (const entry of String(value).split(',')) {
    const match = /^([a-z]+):(\d+)$/.exec(entry.trim());
    if (!match || Object.hasOwn(quotas, match[1])) throw new TypeError('Cuotas Old Navy inválidas.');
    quotas[match[1]] = Number(match[2]);
  }
  resolveOldNavyQuotas(quotas);
  return quotas;
}

function categoryGroup(type) {
  const text = String(type || '').toLowerCase();
  if (/\btoddler\b/.test(text)) return 'ninos';
  if (/\bbab(?:y|ies)\b/.test(text)) return 'bebes';
  if (/\b(?:girls?|boys?|kids|childrens?|children)\b/.test(text)) return 'ninos';
  if (/\b(?:womens?|women|woman|ladies)\b/.test(text)) return 'mujer';
  if (/\b(?:mens?|men|man)\b/.test(text)) return 'hombre';
  return null;
}

function price(value) {
  return typeof value === 'string' && /^\d+(?:\.\d{1,2})?$/.test(value) ? Number(value) : NaN;
}

function normalizeColor(product, color, group, minDiscount) {
  if (!/^\d+$/.test(String(color.ccId || '')) || !String(product.styleName || '').trim() ||
      color.priceType !== 'P' || !['In Stock', 'Low', 'Very Low'].includes(color.inventoryStatus)) return null;
  const originalPriceUsd = price(color.regularPrice);
  const salePriceUsd = price(color.effectivePrice);
  if (!Number.isFinite(originalPriceUsd) || !Number.isFinite(salePriceUsd) ||
      originalPriceUsd <= 0 || salePriceUsd <= 0 || salePriceUsd >= originalPriceUsd) return null;
  const discount = (originalPriceUsd - salePriceUsd) / originalPriceUsd * 100;
  if (discount < minDiscount) return null;
  const discountPercentage = Math.round(discount * 100) / 100;
  const image = color.images?.find((item) => item.type === 'P01_PRST' &&
    /^\/?webcontent\/[a-z0-9/_.-]+$/i.test(item.path || ''));
  if (!image) return null;
  const imagePath = image.path.replace(/^\/?webcontent\//, '/b/');
  return {
    id: String(color.ccId), brand: 'Old-Navy', title: product.styleName.trim(),
    category: product.webProductType, categoryGroup: group,
    color: String(color.ccName || '').trim(),
    url: `https://oldnavy.gap.com/browse/product.do?pid=${color.ccId}`,
    image: `https://content.gapinc.com${imagePath}`,
    originalPriceUsd, salePriceUsd, discountPercentage, membersOnly: false,
    sizes: [], sizeVariants: [], sizesChecked: false,
  };
}

const AVAILABLE_SKU = /^(?:IN_STOCK|LOW_STOCK|LOW|VERY_LOW)$/i;
const FIT_LABELS = { TALL: 'Tall', PETITE: 'Petite' };
const SIZE_ORDER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '2X', '3X', '4X', '5X'];

function sizeRank(label) {
  const index = SIZE_ORDER.indexOf(label.toUpperCase());
  return index >= 0 ? [0, index] : [1, Number.parseFloat(label) || 0];
}

// Une las tallas con inventario de todos los ajustes (Regular/Tall/Petite) para el color ccId.
export function parseOldNavySizes(variants, ccId) {
  if (!variants || typeof variants !== 'object') throw new Error('Ficha Old Navy sin variantes.');
  const sizeVariants = [];
  const seen = new Set();
  let read = 0;
  const fits = Object.entries(variants).sort(([a], [b]) =>
    Number(a !== 'REGULAR') - Number(b !== 'REGULAR') || a.localeCompare(b));
  for (const [fit, variant] of fits) {
    const skus = variant?.customer_choices?.[ccId]?.skus;
    if (!Array.isArray(skus)) continue;
    read++;
    const found = [];
    for (const sku of skus) {
      const label = String(sku?.description || '').replace(/\s+(?:tall|petite)\s*$/i, '').trim();
      if (!label || !AVAILABLE_SKU.test(String(sku?.inventory_status?.status || ''))) continue;
      const size = FIT_LABELS[fit] ? `${FIT_LABELS[fit]} ${label}` : label;
      if (seen.has(size)) continue;
      seen.add(size);
      found.push({ size, label, sku: String(sku.sku_id || '') || undefined });
    }
    found.sort((a, b) => {
      const [ga, ra] = sizeRank(a.label);
      const [gb, rb] = sizeRank(b.label);
      return ga - gb || ra - rb || a.label.localeCompare(b.label);
    });
    sizeVariants.push(...found.map(({ size, sku }) => ({ size, sku })));
  }
  if (!read) throw new Error(`Ficha Old Navy sin inventario para ${ccId}.`);
  return sizeVariants;
}

async function openDetailReader({ concurrency = 3 } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const pages = await Promise.all(Array.from({ length: concurrency }, () => browser.newPage()));
  const free = [...pages];
  const waiting = [];
  const acquire = () => free.length ? Promise.resolve(free.pop()) : new Promise((resolve) => waiting.push(resolve));
  const release = (page) => (waiting.length ? waiting.shift()(page) : free.push(page));
  return {
    async readVariants(ccId, delayMs) {
      const page = await acquire();
      try {
        if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        const response = await page.goto(`https://oldnavy.gap.com/browse/product.do?pid=${ccId}`,
          { waitUntil: 'domcontentloaded', timeout: 45000 });
        const status = response?.status();
        if (status !== 200) {
          const error = new Error(`Ficha Old Navy respondió HTTP ${status ?? 'desconocido'}.`);
          error.blocked = [401, 403, 429].includes(status);
          throw error;
        }
        await page.waitForFunction(() => window.__PRODUCT_PAGE_STATE__?.initialProductData?.variants,
          null, { timeout: 20000 });
        return await page.evaluate(() => window.__PRODUCT_PAGE_STATE__.initialProductData.variants);
      } finally {
        release(page);
      }
    },
    close: () => browser.close(),
  };
}

async function attachSizes(selected, meta, { openDetails, delayMs }) {
  let reader;
  const sold = new Set();
  try {
    reader = await openDetails();
    let index = 0;
    const worker = async () => {
      while (index < selected.length) {
        const deal = selected[index++];
        try {
          const sizeVariants = parseOldNavySizes(await reader.readVariants(deal.id, delayMs), deal.id);
          if (!sizeVariants.length) {
            sold.add(deal.id);
            continue;
          }
          deal.sizeVariants = sizeVariants;
          deal.sizes = sizeVariants.map(({ size }) => size);
          deal.sizesChecked = true;
          deal.sizesCheckedAt = new Date().toISOString();
          deal.sizesSource = 'ficha';
          meta.sizesChecked++;
        } catch (error) {
          if (error.blocked) meta.blocked = true;
          meta.sizeWarnings.push(`Tallas no verificadas para ${deal.id}: ${error.message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: 3 }, worker));
  } catch (error) {
    meta.sizeWarnings.push(`Tallas no verificadas: ${error.message}`);
  } finally {
    if (reader) await reader.close().catch((error) => meta.failures.push({ stage: 'browser-close', message: error.message }));
  }
  return sold;
}

export function selectOldNavyPromos(deals, quotas) {
  const limits = resolveOldNavyQuotas(quotas);
  const counts = Object.fromEntries(Object.keys(limits).map((key) => [key, 0]));
  const selected = [];
  for (const deal of [...deals].sort((a, b) =>
    b.discountPercentage - a.discountPercentage || a.salePriceUsd - b.salePriceUsd || a.id.localeCompare(b.id))) {
    if (!Object.hasOwn(counts, deal.categoryGroup) || counts[deal.categoryGroup] >= limits[deal.categoryGroup]) continue;
    counts[deal.categoryGroup]++;
    selected.push(deal);
  }
  return { selected, summary: Object.fromEntries(Object.keys(limits).map((key) => [
    key, { quota: limits[key], selected: counts[key], missing: limits[key] - counts[key] },
  ])) };
}

async function openCatalog() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const responsePromise = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.origin === API_ORIGIN && url.pathname === API_PATH;
    }, { timeout: 30000 }).then((response) => ({ response }), (error) => ({ error }));
    const navigation = await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const status = navigation?.status();
    if (status !== 200) {
      const error = new Error(`Página Old Navy respondió HTTP ${status ?? 'desconocido'}.`);
      error.status = status;
      error.blocked = [401, 403, 429].includes(status);
      throw error;
    }
    const text = await page.locator('body').innerText({ timeout: 15000 });
    if (CHALLENGE.test(text)) {
      const error = new Error('Old Navy requiere verificación o denegó acceso.');
      error.blocked = true;
      error.challengeDetected = true;
      throw error;
    }
    const received = await responsePromise;
    if (received.error) throw received.error;
    const { response } = received;
    if (response.status() !== 200) {
      const error = new Error(`Catálogo Old Navy respondió HTTP ${response.status()}.`);
      error.status = response.status();
      error.blocked = [401, 403, 429].includes(response.status());
      throw error;
    }
    const apiUrl = response.url();
    const api = new URL(apiUrl);
    if (api.searchParams.get('cid') !== '3039764' || api.searchParams.get('market') !== 'us' ||
        api.searchParams.get('locale') !== 'en_US' || api.searchParams.get('brand') !== 'on') {
      throw new Error('El catálogo Old Navy no corresponde al mercado y colección esperados.');
    }
    return {
      async fetchPage(department, pageNumber) {
        return page.evaluate(async ({ base, department, pageNumber }) => {
          const url = new URL(base);
          url.searchParams.set('department', department);
          url.searchParams.set('pageNumber', String(pageNumber));
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 30000);
          try {
            const result = await fetch(url, { credentials: 'omit', signal: controller.signal });
            if (!result.ok) return { status: result.status, body: null };
            return { status: result.status, body: await result.json() };
          } finally {
            clearTimeout(timer);
          }
        }, { base: apiUrl, department, pageNumber });
      },
      close: () => browser.close(),
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

export async function huntOldNavyDeals({
  minDiscount = 5, maxPages = 30, quotas, delayMs = 500, open = openCatalog, openDetails = openDetailReader,
} = {}) {
  const limits = resolveOldNavyQuotas(quotas);
  if (!Number.isFinite(minDiscount) || minDiscount < 0 || minDiscount > 100 ||
      !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100 ||
      !Number.isInteger(delayMs) || delayMs < 0) throw new TypeError('Opciones Old Navy inválidas.');
  const meta = { blocked: false, pagesScanned: 0, sizesChecked: 0, failures: [], sizeWarnings: [],
    ambiguousTypes: {}, categorySummary: null };
  const deals = new Map();
  let catalog;
  try {
    catalog = await open();
    for (const [group, department] of DEPARTMENTS) {
      if (limits[group] === 0) continue;
      let totalPages;
      for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
        if (meta.pagesScanned && delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        const { status, body } = await catalog.fetchPage(department, pageNumber);
        if (status !== 200) {
          const error = new Error(`Catálogo Old Navy respondió HTTP ${status}.`);
          error.status = status;
          error.blocked = [401, 403, 429].includes(status);
          throw error;
        }
        const current = Number(body?.pagination?.currentPage);
        const pages = Number(body?.pagination?.pageNumberTotal);
        const list = body?.categories?.find((category) => category.categoryId === '3039764')?.ccList;
        if (!Number.isInteger(current) || current !== pageNumber || !Number.isInteger(pages) || pages < 1 ||
            !Array.isArray(list) || !Array.isArray(body?.products) ||
            (list.length > 0 && body.products.length === 0)) {
          throw new Error(`Respuesta de catálogo inválida para departamento ${department}, página ${pageNumber}.`);
        }
        if (totalPages !== undefined && totalPages !== pages) {
          throw new Error(`Cambió la paginación del departamento ${department} durante el escaneo.`);
        }
        totalPages = pages;
        meta.pagesScanned++;
        const ids = new Set(list.map((item) => String(item.ccId)));
        for (const product of body.products) {
          const classified = categoryGroup(product.webProductType);
          if (classified !== group) {
            const type = String(product.webProductType || '(sin categoría)');
            meta.ambiguousTypes[type] = (meta.ambiguousTypes[type] || 0) + 1;
            continue;
          }
          if (!Array.isArray(product.styleColors)) throw new Error('Producto Old Navy sin colores válidos.');
          if (EXCLUDED_PRODUCT.test(`${product.styleName} ${product.webProductType}`)) {
            meta.excludedProducts = (meta.excludedProducts || 0) + 1;
            continue;
          }
          for (const color of product.styleColors) {
            if (!ids.has(String(color.ccId))) continue;
            const deal = normalizeColor(product, color, group, minDiscount);
            if (deal && !deals.has(deal.id)) deals.set(deal.id, deal);
          }
        }
        if (pageNumber + 1 >= pages) break;
      }
      if (totalPages > maxPages) {
        meta.failures.push({ stage: 'pagination', message: `Departamento ${department}: límite de ${maxPages} de ${totalPages} páginas.` });
      }
    }
  } catch (error) {
    meta.blocked = error.blocked === true;
    meta.blockedStatus = error.status ?? null;
    meta.challengeDetected = error.challengeDetected === true;
    meta.error = error.message;
    meta.failures.push({ stage: 'catalog', message: error.message });
  } finally {
    if (catalog) {
      try {
        await catalog.close();
      } catch (error) {
        meta.failures.push({ stage: 'browser-close', message: error.message });
      }
    }
  }
  const { selected: ranked } = selectOldNavyPromos([...deals.values()], limits);
  let selected = ranked;
  if (ranked.length && !meta.error) {
    const sold = await attachSizes(ranked, meta, { openDetails, delayMs });
    if (sold.size) {
      selected = ranked.filter((deal) => !sold.has(deal.id));
      meta.sizeWarnings.push(`Descartadas ${sold.size} promos sin tallas disponibles.`);
    }
  }
  meta.categorySummary = selectOldNavyPromos(selected, limits).summary;
  Object.defineProperty(selected, 'meta', { value: meta });
  return selected;
}

export function exportOldNavyDailyPromos(deals, options = {}) {
  const quotas = resolveOldNavyQuotas(options.quotas);
  return exportDailyPromos(deals, {
    ...options, rootDirectory: options.rootDirectory ?? ROOT, provider: 'Old-Navy',
    limit: Object.values(quotas).reduce((sum, count) => sum + count, 0),
    categorySummary: options.scanMeta?.categorySummary ?? deals.meta?.categorySummary,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const options = {};
  try {
    for (const arg of process.argv.slice(2)) {
      const match = /^(--old-navy-pages|--old-navy-cuotas|--min-discount)=(.+)$/.exec(arg);
      if (!match) throw new TypeError(`Opción inválida: ${arg}`);
      if (match[1] === '--old-navy-cuotas') options.quotas = parseOldNavyQuotas(match[2]);
      else if (match[1] === '--old-navy-pages' && /^\d+$/.test(match[2])) options.maxPages = Number(match[2]);
      else if (match[1] === '--min-discount' && /^\d+(?:\.\d+)?$/.test(match[2])) options.minDiscount = Number(match[2]);
      else throw new TypeError(`Opción inválida: ${arg}`);
    }
    const deals = await huntOldNavyDeals(options);
    const file = await exportOldNavyDailyPromos(deals, { scanRunId: randomUUID(), quotas: options.quotas });
    console.log(`Old Navy: ${deals.length} ofertas; manifiesto: ${file}`);
    console.log(JSON.stringify(deals.meta, null, 2));
    if (deals.meta.error || deals.meta.failures.length) process.exitCode = 1;
  } catch (error) {
    console.error(`Old Navy: ${error.message}`);
    process.exitCode = 1;
  }
}
