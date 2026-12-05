import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HttpAccessDeniedError, saleHunterHttpClient } from './http-client.js';
import { exportDailyPromos } from './promo-manifest.js';
import { launchBrowserContext } from '../shared/browser.js';

const WALL = 'https://api.nike.com/discover/product_wall/v1/marketplace/US/language/en/consumerChannelId/d9a5bc42-4b9c-4976-858a-f159cf99c647';
const PROXY = 'https://product-proxy-v2.adtech-prod.nikecloud.com/products';
const STOCK = 'https://api.nike.com/deliver/available_gtins/v3';
const COLLECTIONS = {
  cyber: ['/w/cyber-monday-pqs2', '10db430a-27bc-4b38-abd8-3694464f92d7'],
  'mens-sale-best': ['/w/mens-sale-best-3yaepz76m50znik1', '5b21a62a-0503-400c-8336-3ccfbff2a684,a49f8e69-ff9c-4356-89d8-d4a098fc02c2,0f64ecc7-d624-4e91-b171-b83a03dd8550'],
  'womens-best': ['/w/womens-best-5e1x6z76m50', '7baf216c-acc6-4452-9e07-39c2ca77ba32,a49f8e69-ff9c-4356-89d8-d4a098fc02c2'],
  'mens-best': ['/w/mens-best-76m50znik1', 'a49f8e69-ff9c-4356-89d8-d4a098fc02c2,0f64ecc7-d624-4e91-b171-b83a03dd8550'],
};
export const NIKE_COLLECTION_NAMES = Object.freeze(Object.keys(COLLECTIONS));
const ROOT = process.env.NIKE_EXPORT_DIR || process.env.FACILITA_EXPORT_DIR ||
  'C:\\Users\\angec\\OneDrive\\Documents\\Facilita-CR';
const SIZE_SELECTOR = '[data-testid="pdp-grid-selector-item"]';
const CHALLENGE_PATTERN = /captcha.{0,120}(?:verify|challenge|complete)|verify (?:that )?you(?: are|['’]re)(?: a)? human|verify (?:that )?you are not a robot|checking your browser|checking if the site connection is secure|just a moment\.\.\.|security verification|challenge-platform|cf-chl-|unable\s+to\s+give\s+you\s+access|security\s+issue\s+was\s+automatically\s+identified/i;

class NikeRequestError extends Error {
  constructor(message, { status, response, blocked = false, challengeDetected = false } = {}) {
    super(message);
    this.status = status;
    this.response = response;
    this.blocked = blocked;
    this.challengeDetected = challengeDetected;
  }
}

async function requestJson(client, url, options = {}) {
  let result;
  try {
    result = await client.request(url, { ...options, readBody: (response) => response.json() });
  } catch (error) {
    if (error instanceof HttpAccessDeniedError) {
      throw new NikeRequestError(error.message, {
        status: error.status, response: error.response, blocked: true, challengeDetected: true,
      });
    }
    throw error;
  }
  if (result.response.status !== 200) {
    const status = result.response.status;
    throw new NikeRequestError(`Nike respondió HTTP ${status}.`, {
      status, response: result.diagnostic, blocked: [401, 403, 429].includes(status),
    });
  }
  if (!result.body || typeof result.body !== 'object' || Array.isArray(result.body)) {
    throw new NikeRequestError('Nike devolvió una respuesta JSON inválida.');
  }
  return result.body;
}

function wallUrl(collection, anchor) {
  const url = new URL(WALL);
  url.search = new URLSearchParams({
    path: collection[0], attributeIds: collection[1], queryType: 'PRODUCTS',
    anchor: String(anchor), count: '24',
  }).toString();
  return url.toString();
}

function mapProduct(product) {
  const prices = product?.prices;
  if (typeof product?.productCode !== 'string' || !/^[a-z0-9-]+$/i.test(product.productCode) ||
      typeof product.merchProductId !== 'string' || !product.merchProductId ||
      typeof product.copy?.title !== 'string' || !product.copy.title.trim() ||
      typeof product.pdpUrl?.url !== 'string' ||
      !Number.isFinite(prices?.initialPrice) || !Number.isFinite(prices?.currentPrice) ||
      !Number.isFinite(prices?.discountPercentage) || prices.currency !== 'USD' ||
      prices.initialPrice <= 0 || prices.currentPrice < 0 || prices.currentPrice > prices.initialPrice ||
      prices.discountPercentage < 0 || prices.discountPercentage > 100) {
    throw new NikeRequestError('El catálogo Nike contiene un producto o precio inválido.');
  }
  const productUrl = new URL(product.pdpUrl.url);
  if (productUrl.origin !== 'https://www.nike.com' || productUrl.username || productUrl.password) {
    throw new NikeRequestError('El catálogo Nike contiene una URL de producto inválida.');
  }
  const promotion = product.promotions?.visibilities?.find((item) =>
    typeof item.title === 'string' && item.title.trim() &&
    (!item.visibilityStartDate || Date.parse(item.visibilityStartDate) <= Date.now()) &&
    (!item.visibilityEndDate || Date.parse(item.visibilityEndDate) > Date.now()));
  return {
    id: product.productCode, cloudProductId: product.merchProductId,
    brand: 'Nike', title: product.copy.title, category: product.copy.subTitle || product.productType || '',
    url: productUrl.toString(), image: product.colorwayImages?.squarishURL || product.colorwayImages?.portraitURL || null,
    originalPriceUsd: prices.initialPrice, salePriceUsd: prices.currentPrice,
    discountPercentage: prices.discountPercentage, badge: promotion?.title || '',
    membersOnly: false, sizes: [], sizeVariants: [], sizesChecked: false,
  };
}

function verifiedSizes(skus, objects, productId) {
  if (!Array.isArray(skus) || !skus.length || !Array.isArray(objects)) {
    throw new NikeRequestError(`Faltan datos de tallas o stock para ${productId}.`);
  }
  const stock = new Map();
  for (const item of objects) {
    if (item?.method !== 'SHIP') continue;
    if (typeof item.gtin !== 'string' || typeof item.available !== 'boolean' ||
        !['HIGH', 'LOW', 'OOS'].includes(item.level) ||
        (item.level === 'OOS') === item.available || stock.has(item.gtin)) {
      throw new NikeRequestError(`Stock ambiguo para ${productId}.`);
    }
    stock.set(item.gtin, item);
  }
  const seenSizes = new Set();
  const seenGtins = new Set();
  const sizes = [];
  for (const sku of skus) {
    if (typeof sku?.size !== 'string' || !sku.size.trim() || sku.size.length > 30 ||
        typeof sku.sku !== 'string' || !sku.sku || typeof sku.gtin !== 'string' || !sku.gtin ||
        seenSizes.has(sku.size) || seenGtins.has(sku.gtin) || !stock.has(sku.gtin)) {
      throw new NikeRequestError(`Cruce incompleto o ambiguo de tallas y GTIN para ${productId}.`);
    }
    seenSizes.add(sku.size);
    seenGtins.add(sku.gtin);
    const availability = stock.get(sku.gtin);
    if (availability.available) {
      sizes.push({ size: sku.size, sku: sku.sku, gtin: sku.gtin, stock: availability.level });
    }
  }
  return sizes;
}

async function pageSizes(deal, browserSession) {
  const page = await browserSession.context.newPage();
  let pageError;
  try {
    const response = await page.goto(deal.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const status = response?.status();
    if (status !== 200) {
      throw new NikeRequestError(`Página Nike respondió HTTP ${status ?? 'desconocido'}.`, {
        status, blocked: [401, 403, 429].includes(status),
      });
    }
    const checkPage = async () => {
      const text = await page.locator('body').innerText({ timeout: 10_000 });
      if (CHALLENGE_PATTERN.test(text)) {
        throw new NikeRequestError('Nike requiere verificación o denegó el acceso a la página.', {
          blocked: true, challengeDetected: true,
        });
      }
      const current = new URL(page.url());
      const finalCode = current.pathname.split('/').filter(Boolean).at(-1);
      if (current.origin !== 'https://www.nike.com' || finalCode?.toUpperCase() !== deal.id.toUpperCase()) {
        throw new NikeRequestError(`La página Nike no corresponde al producto ${deal.id}.`);
      }
    };
    await checkPage();
    try {
      await page.locator(SIZE_SELECTOR).first().waitFor({ state: 'visible', timeout: 15_000 });
    } catch (error) {
      await checkPage();
      throw new NikeRequestError(`No se pudo encontrar el selector de tallas de ${deal.id}: ${error.message}`);
    }
    const readRows = () => page.locator(SIZE_SELECTOR).evaluateAll((items) => items.map((item) => {
      const controls = item.querySelectorAll('input[type="radio"]');
      const input = controls[0];
      const label = input && item.querySelector('label');
      const visible = (element) => {
        if (!element) return false;
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== 'none' && style.visibility === 'visible' && rect.width > 0 && rect.height > 0;
      };
      return {
        controls: controls.length,
        validLabel: Boolean(input && label && label.htmlFor === input.id),
        visible: visible(item) && visible(label),
        size: label?.innerText.trim() || '',
        disabled: Boolean(input?.matches(':disabled') || item.classList.contains('disabled') ||
          item.closest('[aria-disabled="true"], fieldset[disabled]')),
        ariaDisabled: input?.getAttribute('aria-disabled') ?? null,
      };
    }));
    await page.waitForTimeout(1_000);
    const first = await readRows();
    await page.waitForTimeout(1_000);
    const rows = await readRows();
    await checkPage();
    if (!rows.length || JSON.stringify(first) !== JSON.stringify(rows)) {
      throw new NikeRequestError(`El selector de tallas de ${deal.id} está vacío o cambiando.`);
    }
    const seen = new Set();
    const sizes = [];
    for (const row of rows) {
      if (row.controls !== 1 || !row.validLabel || !row.visible || !row.size ||
          row.size.length > 30 || seen.has(row.size) ||
          ![null, 'true', 'false'].includes(row.ariaDisabled)) {
        throw new NikeRequestError(`El selector de tallas de ${deal.id} es incompleto o ambiguo.`);
      }
      seen.add(row.size);
      if (!row.disabled && row.ariaDisabled !== 'true') sizes.push({ size: row.size });
    }
    if (!sizes.length) throw new NikeRequestError(`No hay tallas visibles verificables para ${deal.id}.`);
    return sizes;
  } catch (error) {
    pageError = error;
    throw error;
  } finally {
    try {
      if (!page.isClosed()) await page.close();
    } catch (error) {
      if (!pageError) throw error;
      console.error(`❌ No se pudo cerrar la pestaña Nike de ${deal.id}: ${error.message}`);
    }
  }
}

export async function huntNikeDeals({
  minDiscount = 10, maxPages = 4, maxSizeChecks = 30,
  collections = NIKE_COLLECTION_NAMES,
  httpClient = saleHunterHttpClient,
  browserLauncher = launchBrowserContext,
} = {}) {
  if (!Number.isFinite(minDiscount) || minDiscount < 0 || minDiscount > 100 ||
      !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100 ||
      !Number.isInteger(maxSizeChecks) || maxSizeChecks < 0 || maxSizeChecks > 1000 ||
      !Array.isArray(collections) || !collections.length ||
      new Set(collections).size !== collections.length ||
      collections.some((name) => !Object.hasOwn(COLLECTIONS, name))) {
    throw new TypeError('Límites de Nike inválidos.');
  }
  const meta = { blocked: false, pagesScanned: 0, sizesChecked: 0, failures: [] };
  let browserSession;
  let browserPromise;
  const getBrowserSession = () => {
    if (!browserPromise) {
      browserPromise = (async () => {
        if (!process.env.CDP_ENDPOINT?.trim()) {
          throw new NikeRequestError('Configura CDP_ENDPOINT para consultar tallas en la página Nike.');
        }
        const session = await browserLauncher();
        if (!session.connectedOverCdp) {
          await session.close();
          throw new NikeRequestError('La consulta de tallas Nike requiere una conexión CDP.');
        }
        browserSession = session;
        return session;
      })();
    }
    return browserPromise;
  };
  const products = new Map();
  const recordFailure = (stage, error, productId = null) => {
    meta.failures.push({ stage, productId, message: error.message, response: error.response ?? null });
    if (error.blocked) {
      meta.blocked = true;
      meta.blockedStatus = error.status ?? null;
      meta.challengeDetected = error.challengeDetected === true;
    }
  };
  try {
    for (const name of collections) {
      const collection = COLLECTIONS[name];
      for (let page = 0; page < maxPages; page++) {
        const data = await requestJson(httpClient, wallUrl(collection, page * 24), {
          headers: { 'nike-api-caller-id': 'com.nike:dotcom' },
        });
        if (!Array.isArray(data.productGroupings) || !data.pages ||
            typeof data.pages.next !== 'string' || !Number.isInteger(data.pages.totalResources)) {
          throw new NikeRequestError('La respuesta del catálogo Nike no contiene paginación válida.');
        }
        meta.pagesScanned++;
        if (!data.productGroupings.length && data.pages.totalResources > page * 24) {
          throw new NikeRequestError('La página de catálogo Nike está vacía inesperadamente.');
        }
        let productsOnPage = 0;
        for (const group of data.productGroupings) {
          if (group.products == null) continue;
          if (!Array.isArray(group.products)) throw new NikeRequestError('Agrupación Nike inválida.');
          productsOnPage += group.products.length;
          for (const product of group.products) {
            const deal = mapProduct(product);
            if (deal.discountPercentage >= minDiscount && deal.salePriceUsd < deal.originalPriceUsd) {
              const previous = products.get(deal.id);
              if (!previous) products.set(deal.id, deal);
              else if (previous.cloudProductId !== deal.cloudProductId ||
                  previous.salePriceUsd !== deal.salePriceUsd ||
                  previous.originalPriceUsd !== deal.originalPriceUsd ||
                  previous.discountPercentage !== deal.discountPercentage) {
                recordFailure('catalog', new NikeRequestError(`Datos contradictorios para ${deal.id}.`), deal.id);
              }
            }
          }
        }
        if (!productsOnPage && data.pages.totalResources > page * 24) {
          throw new NikeRequestError('La página de catálogo Nike no contiene productos.');
        }
        if (!data.pages.next) {
          if (data.pages.totalResources > (page + 1) * 24) {
            throw new NikeRequestError('La paginación Nike terminó antes de lo esperado.');
          }
          break;
        }
        const next = new URL(data.pages.next, WALL);
        const expectedAttributes = collection[1].split(',').sort().join(',');
        if (next.origin !== 'https://api.nike.com' || next.pathname !== new URL(WALL).pathname ||
            next.searchParams.get('path') !== collection[0] ||
            next.searchParams.get('attributeIds')?.split(',').sort().join(',') !== expectedAttributes ||
            next.searchParams.get('queryType') !== 'PRODUCTS' ||
            next.searchParams.get('anchor') !== String((page + 1) * 24) ||
            next.searchParams.get('count') !== '24') {
          throw new NikeRequestError('Paginación Nike inesperada; se detuvo el catálogo.');
        }
      }
    }
  } catch (error) {
    recordFailure('catalog', error);
    meta.error = error.message;
  }
  const deals = [...products.values()].sort((a, b) =>
    b.discountPercentage - a.discountPercentage || a.salePriceUsd - b.salePriceUsd);
  if (!meta.error) {
    try {
      const candidates = deals.slice(0, maxSizeChecks);
      for (let offset = 0; offset < candidates.length && !meta.blocked; offset += 24) {
        const batch = candidates.slice(offset, offset + 24);
        let hydrated;
        let hydrationError;
        try {
          const data = await requestJson(httpClient, PROXY, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: 'https://www.nike.com', referer: 'https://www.nike.com/' },
            body: JSON.stringify({
              experienceProducts: batch.map((deal) => ({
                cloudProductId: deal.cloudProductId, productCode: deal.id, currentPrice: deal.salePriceUsd,
              })),
              country: 'us',
            }),
          });
          if (!Array.isArray(data.hydratedProducts)) throw new NikeRequestError('Hidratación Nike inválida.');
          hydrated = data.hydratedProducts;
        } catch (error) {
          if (error.blocked) {
            recordFailure('hydration', error);
            break;
          }
          hydrationError = error;
        }
        for (const deal of batch) {
          try {
            if (hydrationError) throw hydrationError;
            const matches = hydrated.filter((item) => item?.cloudProductId === deal.cloudProductId);
            if (matches.length !== 1) throw new NikeRequestError(`Hidratación incompleta o ambigua para ${deal.id}.`);
            const url = `${STOCK}?filter=styleColor(${deal.id})&filter=merchGroup(US)`;
            const data = await requestJson(httpClient, url, {});
            const variants = verifiedSizes(matches[0].skuData, data.objects, deal.id);
            deal.sizeVariants = variants;
            deal.sizes = variants.map((variant) => variant.size);
            deal.sizesChecked = true;
            deal.sizesCheckedAt = new Date().toISOString();
            deal.sizesSource = 'api';
            meta.sizesChecked++;
          } catch (error) {
            if (error.blocked) {
              recordFailure('availability', error, deal.id);
              break;
            }
            try {
              const variants = await pageSizes(deal, await getBrowserSession());
              deal.sizeVariants = variants;
              deal.sizes = variants.map((variant) => variant.size);
              deal.sizesChecked = true;
              deal.sizesCheckedAt = new Date().toISOString();
              deal.sizesSource = 'pagina';
              meta.sizesChecked++;
              console.warn(`⚠️ Nike ${deal.id}: API incompleta; se usaron las tallas visibles de la página.`);
            } catch (pageError) {
              const failure = new NikeRequestError(
                `API: ${error.message}; página: ${pageError.message}`,
                { status: pageError.status, blocked: pageError.blocked, challengeDetected: pageError.challengeDetected }
              );
              recordFailure('availability', failure, deal.id);
              if (meta.blocked) break;
            }
          }
        }
      }
    } finally {
      if (browserSession) {
        try {
          await browserSession.close();
        } catch (error) {
          recordFailure('browser-close', error);
        }
      }
    }
  }
  Object.defineProperty(deals, 'meta', { value: meta });
  return deals;
}

export function exportNikeDailyPromos(deals, options = {}) {
  return exportDailyPromos(deals, {
    ...options,
    rootDirectory: options.rootDirectory === undefined ? ROOT : options.rootDirectory,
    provider: 'Nike',
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const scanRunId = randomUUID();
  huntNikeDeals({ maxPages: 1, maxSizeChecks: 30 }).then(async (deals) => {
    const file = await exportNikeDailyPromos(deals, { scanRunId });
    console.log(`Nike: ${deals.length} ofertas; manifiesto: ${file}`);
    if (deals.meta.error || deals.meta.failures.length) {
      for (const failure of deals.meta.failures) console.error(`❌ ${failure.stage}: ${failure.message}`);
      process.exitCode = 1;
    }
  }).catch((error) => {
    console.error('Nike:', error.message);
    process.exitCode = 1;
  });
}
