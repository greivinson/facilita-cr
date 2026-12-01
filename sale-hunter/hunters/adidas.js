/**
 * Adidas Deal Hunter
 * Lee el catálogo visible con Playwright y consulta la API de inventario de tallas.
 *
 * Reglas de buen comportamiento:
 *  - Pausas entre requests y timeout que cubre tambien la lectura del cuerpo.
 *  - Un bloqueo o una pagina de verificacion detiene el escaneo.
 *  - Las imagenes no se descargan; se exportan sus URLs oficiales.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { launchBrowserContext } from '../shared/browser.js';
import { writeFailureLog } from '../failure-logger.js';
import { syncHuntedDeals } from '../../shared/d1.js';
import {
  HttpAccessDeniedError,
  HttpRequestError,
  saleHunterHttpClient,
} from './http-client.js';
import { loadAdidasSession } from './session-config.js';
import { costaRicaDate } from '../../shared/date.js';

const DEFAULT_MAX_PAGES = 4;
const DEFAULT_SIZE_CHECK_LIMIT = 30;
const DEFAULT_EXPORT_ROOT =
  process.env.ADIDAS_EXPORT_DIR || 'C:\\Users\\angec\\OneDrive\\Documents\\Facilita-CR';
const DEFAULT_SALE_URL = 'https://www.adidas.com/us/sale';
const CATALOG_PAGE_SIZE = 48;
const PRODUCT_CARD_SELECTOR = [
  '[data-auto-id*="product-card"]',
  '[data-testid*="product-card"]',
  'article',
  '[class*="product-card"]',
].join(',');
const CATALOG_ROUTE_PATTERN =
  /(?:^|\/)(?:api\/)?(?:plp(?:-app)?|catalog|search|listing|product-list|product-listing)(?:\/|$)/i;
const BROWSER_CHALLENGE_PATTERN =
  /captcha.{0,120}(?:verify|challenge|complete)|verify (?:that )?you(?: are|['’]re)(?: a)? human|verify (?:that )?you are not a robot|checking your browser|checking if the site connection is secure|just a moment\.\.\.|security verification|challenge-platform|cf-chl-/i;
const ACCESS_DENIED_PATTERN =
  /unable\s+to\s+give\s+you\s+access|security\s+issue\s+was\s+automatically\s+identified/i;

function compareDeals(a, b) {
  return b.discountPercentage - a.discountPercentage || a.salePriceUsd - b.salePriceUsd;
}

export class AdidasRequestError extends Error {
  constructor(message, { url, response, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'AdidasRequestError';
    this.url = url;
    this.response = response;
  }
}

/** Error que indica que el sitio deniega la solicitud: hay que parar. */
export class AdidasBlockedError extends AdidasRequestError {
  constructor(
    status,
    url,
    response,
    { challengeDetected = false, accessDenied = false, message } = {}
  ) {
    super(message || `Adidas respondio HTTP ${status}`, { url, response });
    this.name = 'AdidasBlockedError';
    this.status = status;
    this.challengeDetected = challengeDetected;
    this.accessDenied = accessDenied;
  }
}

/** Adapta el cliente HTTP común a los errores públicos de este provider. */
async function fetchWithTimeout(
  url,
  headers = {},
  readBody = async () => null,
  httpClient = saleHunterHttpClient
) {
  try {
    return await httpClient.request(url, { headers, readBody });
  } catch (err) {
    if (err instanceof HttpAccessDeniedError) {
      throw new AdidasBlockedError(err.status, err.url, err.response, {
        challengeDetected: err.challengeDetected,
        message: err.message,
      });
    }
    if (err instanceof HttpRequestError) {
      throw new AdidasRequestError(err.message, {
        url: err.url,
        response: err.response,
        cause: err.cause,
      });
    }
    throw new AdidasRequestError(`Fallo de solicitud a Adidas: ${err.message}`, {
      url,
      cause: err,
    });
  }
}

/**
 * Disponibilidad y tallas de un producto.
 * Devuelve { status, inStock, sizes } o lanza AdidasRequestError si falla la peticion.
 * Lanza AdidasBlockedError si detecta una página de verificación.
 */
export async function getProductAvailability(
  productId,
  { headers = {}, httpClient = saleHunterHttpClient } = {}
) {
  const url = `https://www.adidas.com/api/products/${productId}/availability?sitePath=us`;
  try {
    const { response, body: data, diagnostic } = await fetchWithTimeout(
      url,
      headers,
      (res) => res.json(),
      httpClient
    );
    if (response.status !== 200) {
      throw new AdidasRequestError(
        `No se pudieron verificar tallas de ${productId}: HTTP ${response.status}.`,
        {
          url,
          response: diagnostic,
        }
      );
    }

    if (!Array.isArray(data?.variation_list) || data.variation_list.some((variant) =>
      !variant || typeof variant.size !== 'string' || !variant.size.trim() ||
      typeof variant.availability_status !== 'string'
    )) {
      throw new AdidasRequestError(`La respuesta de tallas de ${productId} no contiene variantes válidas.`, {
        url,
        response: diagnostic,
      });
    }
    const variations = data.variation_list;
    const sizes = variations
      .filter((v) => v.availability_status === 'IN_STOCK')
      .map((v) => ({ size: v.size, stock: v.availability, sku: v.sku }));

    if (!sizes.length && (!data.availability_status || data.availability_status === 'IN_STOCK')) {
      throw new AdidasRequestError(`La disponibilidad de ${productId} no confirma que esté agotado.`, { url });
    }
    return { status: data?.availability_status, inStock: sizes.length > 0, sizes };
  } catch (err) {
    if (err instanceof AdidasRequestError) throw err;
    throw new AdidasRequestError(`No se pudieron verificar tallas de ${productId}: ${err.message}`, {
      url,
      cause: err,
    });
  }
}

/** Extrae precios y descuento de un producto del PLP. */
function parsePricing(prod, includeMembersOnly) {
  const prices = Array.isArray(prod.priceData?.prices) ? prod.priceData.prices : [];
  const isMemberPrice = (price) => /member|exclusive/i.test(String(price?.type || ''));
  const memberPriceObj = prices.find((price) => isMemberPrice(price));
  const origPriceObj = prices.find((price) => price?.type === 'original');
  const publicPrices = prices.filter((price) =>
    !isMemberPrice(price) && Number.isFinite(Number(price?.value))
  );
  const publicSalePriceObj = publicPrices.find((price) => price.type === 'sale');
  const otherPublicPriceObj = publicPrices.find((price) => price !== origPriceObj);
  const selectedPriceObj = publicSalePriceObj || otherPublicPriceObj ||
    (includeMembersOnly ? memberPriceObj : undefined);
  const salePrice = Number(selectedPriceObj?.value);
  const origPrice = Number(origPriceObj?.value) || salePrice;
  let discount = Math.abs(Number(origPriceObj?.discountPercentage) || 0);
  if (!discount && origPrice && salePrice && origPrice > salePrice) {
    discount = Math.round(((origPrice - salePrice) / origPrice) * 100);
  }

  const badgeText = (prod.badges || []).map((b) => b.text || '').join(' ');
  const membersOnly = !publicSalePriceObj && !otherPublicPriceObj &&
    Boolean(memberPriceObj || /member/i.test(badgeText));

  return {
    salePrice: Number.isFinite(salePrice) ? salePrice : undefined,
    origPrice: Number.isFinite(origPrice) ? origPrice : undefined,
    discount,
    membersOnly,
  };
}

function absoluteAdidasUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (value.startsWith('//')) return `https:${value}`;
  if (/^https?:\/\//i.test(value)) return value;
  return `https://www.adidas.com${value.startsWith('/') ? '' : '/'}${value}`;
}

function firstString(...values) {
  return values.find((value) => typeof value === 'string' && value.trim())?.trim();
}

function numericPrice(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (value && typeof value === 'object') {
    return numericPrice(value.value ?? value.amount ?? value.price ?? value.formattedValue);
  }
  if (typeof value !== 'string') return undefined;
  const match = value.replace(/,/g, '').match(/-?\d+(?:\.\d{1,2})?/);
  if (!match) return undefined;
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isCatalogProduct(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const hasId = firstString(
    value.id,
    value.productId,
    value.modelNumber,
    value.productCode,
    value.articleNumber,
    value.sku
  );
  const hasTitle = firstString(value.title, value.name, value.productName, value.displayName);
  const hasPrice =
    Array.isArray(value.priceData?.prices) ||
    Array.isArray(value.prices) ||
    value.salePrice !== undefined ||
    value.currentPrice !== undefined ||
    value.price !== undefined;
  return Boolean(hasId && hasTitle && hasPrice);
}

function findCatalogProducts(payload) {
  const queue = [{ value: payload, depth: 0 }];
  const visited = new Set();
  const preferredKeys = [
    'products',
    'productList',
    'productCards',
    'articles',
    'articleList',
    'items',
    'results',
    'hits',
  ];

  while (queue.length > 0) {
    const { value, depth } = queue.shift();
    if (depth > 8 || value === null || typeof value !== 'object' || visited.has(value)) continue;
    visited.add(value);

    if (Array.isArray(value)) {
      const products = value.filter(isCatalogProduct);
      if (products.length > 0 && products.length >= Math.ceil(value.length / 2)) {
        return products.map(normalizeCatalogProduct);
      }
      for (const item of value.slice(0, 100)) queue.push({ value: item, depth: depth + 1 });
      continue;
    }

    const entries = Object.entries(value);
    entries.sort(([left], [right]) =>
      Number(preferredKeys.includes(right)) - Number(preferredKeys.includes(left))
    );
    for (const [, child] of entries.slice(0, 100)) {
      queue.push({ value: child, depth: depth + 1 });
    }
  }
  return [];
}

function normalizeCatalogProduct(product) {
  const id = firstString(
    product.id,
    product.productId,
    product.modelNumber,
    product.productCode,
    product.articleNumber,
    product.sku
  );
  const title = firstString(product.title, product.name, product.productName, product.displayName);
  const priceData = product.priceData || product.pricing || {};
  const rawPrices = Array.isArray(priceData.prices)
    ? priceData.prices
    : Array.isArray(product.prices)
      ? product.prices
      : [];
  let prices = rawPrices.filter((price) => price && typeof price === 'object').map((price) => ({
    ...price,
    type: String(price.type || ''),
    value: numericPrice(price.value ?? price.amount ?? price.price),
  })).filter((price) => price.value !== undefined);

  const originalPrice = numericPrice(
    product.originalPrice ?? product.listPrice ?? product.regularPrice ??
    priceData.originalPrice ?? priceData.listPrice
  ) ?? prices.find((price) => price.type === 'original')?.value;
  const salePrice = numericPrice(
    product.salePrice ?? product.currentPrice ?? product.finalPrice ??
    priceData.salePrice ?? priceData.currentPrice ?? product.price
  ) ?? prices.find((price) => price.type === 'sale')?.value;
  const explicitDiscount = numericPrice(
    product.discountPercentage ?? product.discountPercent ??
    priceData.discountPercentage ?? priceData.discountPercent
  );
  const hasOriginalPrice = prices.some((price) => price.type === 'original');
  const hasSalePrice = prices.some((price) => price.type === 'sale');
  if (
    (!hasOriginalPrice || !hasSalePrice) &&
    originalPrice !== undefined &&
    salePrice !== undefined
  ) {
    prices = [
      { type: 'original', value: originalPrice, discountPercentage: explicitDiscount },
      { type: 'sale', value: salePrice },
    ];
  } else if (prices.length > 1 && (!hasOriginalPrice || !hasSalePrice)) {
    const values = prices.map((price) => price.value);
    prices = [
      { type: 'original', value: Math.max(...values) },
      { type: 'sale', value: Math.min(...values) },
    ];
  } else if (prices.length === 0 && salePrice !== undefined) {
    prices = [
      ...(originalPrice !== undefined
        ? [{ type: 'original', value: originalPrice, discountPercentage: explicitDiscount }]
        : []),
      { type: 'sale', value: salePrice },
    ];
  }
  if (explicitDiscount !== undefined) {
    prices = prices.map((price) => price.type === 'original' && price.discountPercentage === undefined
      ? { ...price, discountPercentage: explicitDiscount }
      : price);
  }

  const image = typeof product.image === 'string'
    ? product.image
    : firstString(product.image?.url, product.image?.src, product.images?.[0]?.url, product.images?.[0]?.src);
  const url = firstString(product.url, product.productUrl, product.pdpUrl, product.link?.url, product.link);
  const badges = Array.isArray(product.badges)
    ? product.badges.map((badge) => typeof badge === 'string' ? { text: badge } : badge)
    : [];
  const discount = explicitDiscount ??
    (originalPrice && salePrice && originalPrice > salePrice
      ? Math.round(((originalPrice - salePrice) / originalPrice) * 100)
      : undefined);

  return {
    ...product,
    id,
    title,
    url,
    image,
    badges,
    priceData: {
      ...priceData,
      prices,
      ...(discount === undefined ? {} : { discountPercentage: discount }),
      isSoldOut: priceData.isSoldOut ?? product.isSoldOut ?? product.soldOut ?? false,
    },
  };
}

function normalizeDomProduct(product) {
  const discount = Number(product.discountPercentage);
  return {
    id: product.id,
    title: product.title,
    url: product.url,
    image: product.image,
    category: product.category || '',
    badges: [],
    priceData: {
      prices: [
        { type: 'original', value: Number(product.originalPrice), discountPercentage: discount },
        { type: 'sale', value: Number(product.salePrice) },
      ],
      isSoldOut: false,
    },
  };
}

async function extractDomProducts(page) {
  return page.evaluate((cardSelector) => {
    const pricePattern = /(?:US\$|\$)\s*([\d,]+(?:\.\d{1,2})?)/g;
    const cards = [...new Set(document.querySelectorAll(cardSelector))];

    return cards.flatMap((card) => {
      const link = card.matches('a[href]') ? card : card.querySelector('a[href]');
      const image = card.querySelector('img');
      const titleNode = card.querySelector(
        'h2, h3, [data-auto-id*="product-title"], [data-testid*="product-title"]'
      );
      if (!link || !image) return [];

      const url = new URL(link.href, location.href);
      if (!/(^|\.)adidas\.com$/i.test(url.hostname) || /\/us\/sale\/?$/i.test(url.pathname)) {
        return [];
      }
      const title = (titleNode?.textContent || image.alt || '').trim();
      const text = card.textContent || '';
      const priceValues = [...text.matchAll(pricePattern)]
        .map((match) => Number(match[1].replace(/,/g, '')))
        .filter(Number.isFinite);
      const discountMatch = text.match(/(\d+(?:\.\d+)?)\s*%/);
      const discountPercentage = discountMatch ? Number(discountMatch[1]) : 0;
      const originalNode = card.querySelector(
        'del, s, [data-auto-id*="original-price"], [class*="original-price"]'
      );
      const saleNode = card.querySelector(
        'ins, [data-auto-id*="sale-price"], [class*="sale-price"]'
      );
      const readPriceNode = (node) => {
        const match = node?.textContent?.match(/(?:US\$|\$)\s*([\d,]+(?:\.\d{1,2})?)/);
        return match ? Number(match[1].replace(/,/g, '')) : undefined;
      };
      const originalPrice = readPriceNode(originalNode) ??
        (priceValues.length > 1
          ? Math.max(...priceValues)
          : priceValues.length === 1 && discountPercentage > 0
            ? priceValues[0] / (1 - discountPercentage / 100)
            : undefined);
      const salePrice = readPriceNode(saleNode) ??
        (priceValues.length > 1 ? Math.min(...priceValues) : priceValues[0]);
      if (!title || !originalPrice || !salePrice || originalPrice <= salePrice) return [];

      const id =
        card.getAttribute('data-product-id') ||
        card.getAttribute('data-model-number') ||
        url.pathname.split('/').pop()?.replace(/\.html?$/i, '');
      if (!id) return [];

      return [{
        id,
        title,
        url: url.toString(),
        image: image.currentSrc || image.src || '',
        originalPrice,
        salePrice,
        discountPercentage: discountPercentage ||
          Math.round(((originalPrice - salePrice) / originalPrice) * 100),
      }];
    });
  }, PRODUCT_CARD_SELECTOR);
}

async function waitForProductCards(page, timeoutMs = 15_000) {
  try {
    const handle = await page.waitForFunction(
      (selector) => Boolean(document.querySelector(selector)),
      PRODUCT_CARD_SELECTOR,
      { timeout: timeoutMs }
    );
    await handle.dispose();
    return true;
  } catch (err) {
    if (err.name !== 'TimeoutError') throw err;
    return false;
  }
}

function isAdidasHost(hostname) {
  return hostname === 'adidas.com' || hostname.endsWith('.adidas.com');
}

function safeResponseUrl(value) {
  const url = new URL(value);
  url.search = '';
  url.hash = '';
  return url.toString();
}

function browserResponseDiagnostic(response) {
  return {
    status: response.status(),
    statusText: response.statusText(),
    url: safeResponseUrl(response.url()),
    headers: {},
    bodyTruncated: false,
  };
}

function getSalePageUrl(sort) {
  const url = new URL(process.env.ADIDAS_SESSION_URL || DEFAULT_SALE_URL);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !isAdidasHost(url.hostname)
  ) {
    throw new Error('La URL del catálogo debe ser HTTPS y pertenecer a adidas.com.');
  }
  if (sort) url.searchParams.set('sort', sort);
  return url.toString();
}

async function checkPageForDenial(page, response) {
  const pageSignals = await page.evaluate((patterns) => {
    const text = document.body?.innerText || '';
    return {
      accessDenied: new RegExp(patterns.accessDenied, 'i').test(text),
      challengeDetected: new RegExp(patterns.challenge, 'i').test(text),
    };
  }, {
    accessDenied: ACCESS_DENIED_PATTERN.source,
    challenge: BROWSER_CHALLENGE_PATTERN.source,
  });
  if (pageSignals.accessDenied) {
    throw new AdidasBlockedError(response.status(), safeResponseUrl(page.url()), browserResponseDiagnostic(response), {
      accessDenied: true,
      message: 'Adidas denegó el acceso a la página; la corrida se detuvo.',
    });
  }
  if (pageSignals.challengeDetected) {
    throw new AdidasBlockedError(response.status(), safeResponseUrl(page.url()), browserResponseDiagnostic(response), {
      challengeDetected: true,
      message: 'Se detectó una página de verificación; se detuvo el hunter.',
    });
  }
}

const SIZE_CONTAINER_SELECTOR = [
  '[data-auto-id*="size-selector"]',
  '[data-testid*="size-selector"]',
  '[data-auto-id*="size-picker"]',
  '[data-testid*="size-picker"]',
].join(',');
const SIZE_OPTION_SELECTOR = 'button, [role="option"], [role="radio"]';
const SIZE_ITEM_SELECTOR = SIZE_CONTAINER_SELECTOR.split(',').flatMap((selector) => [
  `${selector}:is(${SIZE_OPTION_SELECTOR})`,
  `${selector} :is(${SIZE_OPTION_SELECTOR})`,
]).join(',');
const SIZE_VALUE_PATTERN = /^(?:\d+(?:[.,]\d+)?(?:\s+\d+\/\d+)?(?:\s*[-–]\s*\d+(?:[.,]\d+)?)?|(?:\d+)?X{0,3}[SML](?:\/(?:\d+)?(?:TP|P|M|G|TG))?|ONE SIZE|OSFM)$/i;

export async function readVisibleProductSizes(page, { timeoutMs = 15_000 } = {}) {
  const container = page.locator(SIZE_CONTAINER_SELECTOR).filter({ visible: true }).first();
  await container.waitFor({ state: 'visible', timeout: timeoutMs });
  const options = page.locator(SIZE_ITEM_SELECTOR);
  const hasSize = await options.evaluateAll((elements, pattern) => elements.some((element) =>
    element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden' &&
    new RegExp(pattern, 'i').test((element.getAttribute('data-size') || element.textContent || '').trim())
  ), SIZE_VALUE_PATTERN.source);
  if (!hasSize) {
    const trigger = await container.evaluate((element) => element.matches('button, [role="button"]'))
      ? container : container.locator('button, [role="button"]').first();
    if (await trigger.count() && await trigger.isEnabled()) await trigger.click();
  }
  await page.waitForFunction(({ options, pattern }) =>
    [...document.querySelectorAll(options)].some((option) => {
      const label = (option.getAttribute('data-size') || option.textContent || '').trim();
      return option.getClientRects().length && getComputedStyle(option).visibility !== 'hidden' &&
        new RegExp(pattern, 'i').test(label);
    }), { options: SIZE_ITEM_SELECTOR, pattern: SIZE_VALUE_PATTERN.source },
  { timeout: timeoutMs });
  const found = await options.evaluateAll((elements, pattern) => elements.map((element) => {
    const label = (element.getAttribute('data-size') || element.textContent || '').trim();
    const style = getComputedStyle(element);
    const visible = Boolean(element.getClientRects().length) &&
      style.visibility !== 'hidden' && style.display !== 'none';
    let disabled = element.matches(':disabled') || Boolean(element.closest('[aria-disabled="true"], [disabled]')) ||
      /\b(?:unavailable|out of stock|sold out)\b/i.test(element.getAttribute('aria-label') || '');
    for (let ancestor = element; ancestor && !disabled; ancestor = ancestor.parentElement) {
      disabled = [...ancestor.classList].some((name) =>
        /disabled|sold[-_]?out|out[-_]?of[-_]?stock|unavailable/i.test(name));
    }
    return {
      label, visible, disabled, size: new RegExp(pattern, 'i').test(label),
      labeledSize: /^size:\s*/i.test(element.getAttribute('aria-label') || ''),
    };
  }), SIZE_VALUE_PATTERN.source);
  if (found.some((option) => option.visible && option.labeledSize && !option.size)) {
    throw new Error('La página contiene un formato de talla no reconocido.');
  }
  const recognized = found.filter((option) => option.visible && option.size);
  if (!recognized.length) throw new Error('No se pudo identificar la lista visible de tallas.');
  const sizes = recognized.filter((option) => !option.disabled).map((option) => option.label);
  if (!sizes.length && found.some((option) => option.size && !option.visible)) {
    throw new Error('La página contiene tallas ocultas; no se puede confirmar agotamiento.');
  }
  if (new Set(sizes).size !== sizes.length) throw new Error('La página contiene tallas duplicadas.');
  return sizes.map((size) => ({ size, sku: null, stock: null }));
}

async function getVisibleProductAvailability(deal, browserSession) {
  const url = new URL(deal.url);
  if (url.protocol !== 'https:' || !isAdidasHost(url.hostname) || url.username || url.password ||
      !url.pathname.toUpperCase().endsWith(`/${deal.id.toUpperCase()}.HTML`)) {
    throw new AdidasRequestError('La URL de producto no coincide con el ID de Adidas.');
  }
  const page = await browserSession.context.newPage();
  try {
    const response = await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: 15_000 });
    if (!response) throw new AdidasRequestError('La página de producto no devolvió respuesta.');
    if ([403, 429].includes(response.status())) {
      throw new AdidasBlockedError(response.status(), safeResponseUrl(response.url()), browserResponseDiagnostic(response));
    }
    const finalUrl = new URL(page.url());
    if (response.status() !== 200 || finalUrl.protocol !== 'https:' ||
        !isAdidasHost(finalUrl.hostname) || finalUrl.username || finalUrl.password ||
        !finalUrl.pathname.toUpperCase().endsWith(`/${deal.id.toUpperCase()}.HTML`)) {
      throw new AdidasRequestError('La página de producto no devolvió el producto esperado.', {
        response: browserResponseDiagnostic(response),
      });
    }
    await checkPageForDenial(page, response);
    await page.waitForLoadState('load', { timeout: 15_000 });
    await checkPageForDenial(page, response);
    let sizes;
    try {
      sizes = await readVisibleProductSizes(page);
    } catch (error) {
      await checkPageForDenial(page, response);
      throw new AdidasRequestError(`No se pudieron leer las tallas visibles de ${deal.id}: ${error.message}`, { cause: error });
    }
    await checkPageForDenial(page, response);
    return { inStock: sizes.length > 0, sizes, source: 'pagina' };
  } catch (error) {
    if (error instanceof AdidasRequestError) throw error;
    throw new AdidasRequestError(`No se pudo consultar la página de ${deal.id}: ${error.message}`, { cause: error });
  } finally {
    if (!page.isClosed()) await page.close();
  }
}

async function waitForRetryAfter(error) {
  const value = error.response?.headers?.['retry-after'];
  if (!value) return;
  const duration = /^\d+$/.test(value)
    ? Number(value) * 1_000
    : /^[A-Za-z]/.test(value) ? Date.parse(value) - Date.now() : NaN;
  if (!Number.isFinite(duration)) {
    throw new AdidasBlockedError(429, error.url, error.response, {
      message: 'Adidas devolvió un Retry-After inválido; se detiene la consulta.',
    });
  }
  if (duration > 60_000) {
    throw new AdidasBlockedError(429, error.url, error.response, {
      message: 'El límite de Adidas sigue vigente; se detiene la consulta.',
    });
  }
  if (duration > 0) await new Promise((resolve) => setTimeout(resolve, duration));
}

export async function getAvailabilityWithFallback(deal, {
  headers, httpClient, getBrowserSession, availabilityState = { pageOnly: false },
}) {
  const readPage = async () => {
    await new Promise((resolve) => setTimeout(resolve, 2_000 + Math.random() * 3_000));
    try {
      return await getVisibleProductAvailability(deal, await getBrowserSession());
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 2_000 + Math.random() * 3_000));
    }
  };
  if (availabilityState.pageOnly) return readPage();
  try {
    return { ...await getProductAvailability(deal.id, { headers, httpClient }), source: 'api' };
  } catch (error) {
    if (!(error instanceof AdidasRequestError) || error instanceof AdidasBlockedError) throw error;
    const status = error.response?.status;
    if (status === 401 || (status >= 400 && status < 500 && ![403, 404, 429].includes(status))) throw error;
    if ([403, 429].includes(status)) {
      availabilityState.pageOnly = true;
      if (status === 429) await waitForRetryAfter(error);
      console.warn(`⚠️ API de tallas respondió HTTP ${status}; no se volverán a enviar consultas directas en esta ejecución.`);
    }
    console.warn(`⚠️ API de tallas no disponible para ${deal.id}; se revisará la página pública.`);
    return readPage();
  }
}

async function loadVisibleCatalog({ pageLimit, saleUrl = DEFAULT_SALE_URL }) {
  const browserSession = await launchBrowserContext();
  const { context } = browserSession;
  let page;
  const jsonResponses = [];
  const responseErrors = [];
  const jsonProducts = new Map();
  const responseDiagnostics = [];
  let responseIndex = 0;

  const addProducts = (products) => {
    for (const product of products) {
      const normalized = normalizeCatalogProduct(product);
      if (!normalized.id || !normalized.title) continue;
      jsonProducts.set(normalized.id, normalized);
    }
  };

  const processJsonResponses = async () => {
    while (responseIndex < jsonResponses.length) {
      const { response, catalogRoute } = jsonResponses[responseIndex++];
      try {
        addProducts(findCatalogProducts(await response.json()));
      } catch (err) {
        if (!catalogRoute) continue;
        const diagnostic = browserResponseDiagnostic(response);
        responseErrors.push(new AdidasRequestError(
          `No se pudo leer una respuesta JSON del catálogo (${err.name}).`,
          { url: diagnostic.url, response: diagnostic, cause: err }
        ));
      }
    }
  };

  try {
    page = await context.newPage();
    page.on('response', (response) => {
      let url;
      try {
        url = new URL(response.url());
      } catch {
        return;
      }
      if (!isAdidasHost(url.hostname)) return;
      const catalogRoute = CATALOG_ROUTE_PATTERN.test(url.pathname);
      const contentType = response.headers()['content-type'] || '';

      if (response.status() !== 200) {
        if (catalogRoute) {
          responseDiagnostics.push({
            status: response.status(),
            statusText: response.statusText(),
            url: safeResponseUrl(response.url()),
            headers: {},
            bodyTruncated: false,
          });
        }
        return;
      }
      if (!/json/i.test(contentType)) return;
      jsonResponses.push({ response, catalogRoute });
    });

    let response;
    try {
      response = await page.goto(saleUrl, {
        waitUntil: browserSession.connectedOverCdp ? 'domcontentloaded' : 'networkidle',
      });
    } catch (err) {
      throw new AdidasRequestError(`No se pudo cargar el catálogo de Adidas: ${err.name}.`, {
        url: safeResponseUrl(saleUrl),
        cause: err,
      });
    }
    if (!response) {
      throw new AdidasRequestError(
        'La página del catálogo no devolvió una respuesta HTTP.',
        { url: safeResponseUrl(saleUrl) }
      );
    }

    await checkPageForDenial(page, response);
    if (response.status() !== 200) {
      const diagnostic = browserResponseDiagnostic(response);
      throw new AdidasRequestError(
        `La página del catálogo devolvió HTTP ${response.status()}.`,
        { url: diagnostic.url, response: diagnostic }
      );
    }
    await processJsonResponses();
    if (responseDiagnostics.length > 0) {
      throw new AdidasRequestError(
        `Una respuesta del catálogo devolvió HTTP ${responseDiagnostics[0].status}.`,
        { url: responseDiagnostics[0].url, response: responseDiagnostics[0] }
      );
    }

    const products = new Map(jsonProducts);
    if (products.size === 0) {
      await waitForProductCards(page);
      await checkPageForDenial(page, response);
      if (responseDiagnostics.length > 0) {
        throw new AdidasRequestError(
          `Una respuesta del catálogo devolvió HTTP ${responseDiagnostics[0].status}.`,
          { url: responseDiagnostics[0].url, response: responseDiagnostics[0] }
        );
      }
      await processJsonResponses();
      for (const [id, product] of jsonProducts) products.set(id, product);
    }
    for (const product of await extractDomProducts(page)) {
      const normalized = normalizeDomProduct(product);
      products.set(normalized.id, normalized);
    }
    let pagesScanned = products.size > 0
      ? Math.min(pageLimit, Math.max(1, Math.ceil(products.size / CATALOG_PAGE_SIZE)))
      : 0;
    for (let pageIndex = 1; pageIndex < pageLimit; pageIndex++) {
      const previousCount = products.size;
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(1_000);
      await checkPageForDenial(page, response);
      if (responseDiagnostics.length > 0) {
        throw new AdidasRequestError(
          `Una respuesta del catálogo devolvió HTTP ${responseDiagnostics[0].status}.`,
          { url: responseDiagnostics[0].url, response: responseDiagnostics[0] }
        );
      }
      await processJsonResponses();

      for (const product of await extractDomProducts(page)) {
        const normalized = normalizeDomProduct(product);
        products.set(normalized.id, normalized);
      }
      for (const [id, product] of jsonProducts) products.set(id, product);
      if (products.size === previousCount) break;
      pagesScanned = Math.min(pageLimit, Math.ceil(products.size / CATALOG_PAGE_SIZE));
    }
    if (products.size === 0) {
      if (responseErrors.length > 0) throw responseErrors[0];
      throw new AdidasRequestError(
        'La página pública no expuso productos en JSON ni en el DOM; se detuvo el escaneo.'
      );
    }

    return { products: [...products.values()], pagesScanned };
  } finally {
    await browserSession.close(page);
  }
}

function localDateStamp(date) {
  return costaRicaDate(date);
}

/**
 * Guarda un manifiesto de las mejores ofertas y sus URLs oficiales, sin copiar imagenes.
 */
export async function exportAdidasDailyPromos(
  deals,
  {
    rootDirectory = DEFAULT_EXPORT_ROOT,
    date = new Date(),
    limit = DEFAULT_SIZE_CHECK_LIMIT,
    scanRunId = randomUUID(),
    scanMeta = deals.meta || {},
  } = {}
) {
  const outputDirectory = path.join(rootDirectory, 'adidas', localDateStamp(date));
  const outputFile = path.join(outputDirectory, 'promos.json');
  const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DEFAULT_SIZE_CHECK_LIMIT;
  const promos = deals.slice(0, safeLimit).map((deal) => ({
    id: deal.id,
    title: deal.title,
    category: deal.category,
    productUrl: deal.url,
    imageUrl: deal.image || null,
    originalPriceUsd: deal.originalPriceUsd,
    salePriceUsd: deal.salePriceUsd,
    discountPercentage: deal.discountPercentage,
    membersOnly: deal.membersOnly,
    sizes: deal.sizes,
    sizeVariants: deal.sizeVariants || [],
    sizesChecked: deal.sizesChecked,
    ...(deal.sizesChecked ? { sizesCheckedAt: deal.sizesCheckedAt, sizesSource: deal.sizesSource } : {}),
  }));
  const scanStatus = {
    status: scanMeta.blocked
      ? scanMeta.challengeDetected ? 'verificacion_requerida' : 'bloqueada'
      : scanMeta.error || scanMeta.failures?.length
        ? 'incompleta'
        : 'completada',
    blockedStatus: scanMeta.blockedStatus ?? null,
    challengeDetected: scanMeta.challengeDetected ?? false,
    accessDenied: scanMeta.accessDenied ?? false,
    errorCode: scanMeta.errorCode ?? null,
    pagesScanned: scanMeta.pagesScanned ?? 0,
    sizesChecked: scanMeta.sizesChecked ?? 0,
    error: scanMeta.error ?? null,
    failures: scanMeta.failures ?? [],
  };

  await mkdir(outputDirectory, { recursive: true });
  await writeFile(
    outputFile,
    `${JSON.stringify({
      manifestVersion: 1,
      scanRunId,
      generatedAt: date.toISOString(),
      provider: 'Adidas',
      market: 'US',
      scanStatus,
      promos,
    }, null, 2)}\n`,
    'utf8'
  );
  return outputFile;
}

/**
 * Caza ofertas en Adidas US.
 * @param {Object} options
 * @param {number}  options.minDiscount - Descuento minimo en % (default: 10)
 * @param {number}  options.maxPages    - Paginas a consultar (48 items c/u)
 * @param {string}  options.sort        - 'top-sellers' (default) | 'price-low-to-high' | ...
 * @param {boolean} options.checkSizes  - Verificar tallas en tiempo real
 * @param {number}  options.maxSizeChecks - Maximo de productos con consulta de tallas
 * @param {boolean} options.includeMembersOnly - Incluir precios solo-miembros (default false)
 * @returns {Promise<Array>} ofertas; el arreglo trae `.meta` con { blocked, blockedStatus, pagesScanned }
 */
export async function huntAdidasDeals(options = {}) {
  const {
    minDiscount = 10,
    maxPages = DEFAULT_MAX_PAGES,
    sort = 'top-sellers',
    checkSizes = true,
    maxSizeChecks = DEFAULT_SIZE_CHECK_LIMIT,
    includeMembersOnly = false,
    sessionConfigPath,
    httpClient = saleHunterHttpClient,
  } = options;
  const pageLimit = Number.isFinite(maxPages) ? Math.max(0, Math.floor(maxPages)) : DEFAULT_MAX_PAGES;
  const sizeCheckLimit = Number.isFinite(maxSizeChecks)
    ? Math.max(0, Math.floor(maxSizeChecks))
    : DEFAULT_SIZE_CHECK_LIMIT;

  console.log(`🔍 [Adidas Hunter] Iniciando escaneo... (Minimo: -${minDiscount}%, Paginas: ${pageLimit})`);

  const meta = {
    blocked: false,
    blockedStatus: null,
    pagesScanned: 0,
    sizesChecked: 0,
    failures: [],
  };
  const candidates = [];
  const seen = new Set();

  let session;
  try {
    session = options.session || await loadAdidasSession(sessionConfigPath);
  } catch (err) {
    meta.error = err.message;
    meta.errorCode = err.code ?? null;
    meta.response = err.response ?? null;
    meta.failureUrl = err.url ?? null;
    meta.cause = err.cause?.message ?? null;
    candidates.meta = meta;
    return candidates;
  }
  const requestHeaders = { ...session.headers };
  if (pageLimit === 0) {
    candidates.meta = meta;
    return candidates;
  }

  try {
    const listing = await loadVisibleCatalog({
      pageLimit,
      saleUrl: getSalePageUrl(sort),
    });
    meta.pagesScanned = listing.pagesScanned;

    for (const prod of listing.products) {
      const productId = String(prod?.id || '');
      if (!productId || seen.has(productId)) continue;
      seen.add(productId);

      const { salePrice, origPrice, discount, membersOnly } = parsePricing(prod, includeMembersOnly);
      if (discount < minDiscount || prod.priceData?.isSoldOut) continue;
      if (membersOnly && !includeMembersOnly) continue;
      if (!Number.isFinite(salePrice)) {
        console.warn(`⚠️ Se omite ${productId}: el listado no incluye un precio publico valido.`);
        continue;
      }

      const productUrl = absoluteAdidasUrl(prod.url);
      if (!productUrl) {
        console.warn(`⚠️ Se omite ${productId}: el listado no incluye URL de producto.`);
        continue;
      }

      candidates.push({
        id: productId,
        brand: 'Adidas',
        title: prod.title,
        subtitle: prod.subTitle || '',
        category: prod.category || '',
        url: productUrl,
        image: absoluteAdidasUrl(prod.image),
        originalPriceUsd: origPrice,
        salePriceUsd: salePrice,
        discountPercentage: discount,
        badge: prod.badges?.[0]?.text || '',
        membersOnly,
        sizes: [],
        sizesChecked: false,
      });
    }
  } catch (err) {
    if (err instanceof AdidasBlockedError) {
      meta.blocked = true;
      meta.blockedStatus = err.status;
      meta.challengeDetected = err.challengeDetected;
      meta.accessDenied = err.accessDenied;
      if (err.accessDenied) meta.errorCode = 'access_denied';
    } else {
      meta.error = err.message;
      meta.cause = err.cause?.message ?? null;
    }
    meta.response = err.response ?? null;
    meta.failureUrl = err.url ?? null;
    console.error(`❌ No se pudo obtener el catálogo de Adidas: ${err.message}`);
  }

  candidates.sort(compareDeals);

  const unavailableIds = new Set();
  const sizeCheckCandidates = checkSizes && !meta.blocked && !meta.error
    ? candidates.slice(0, sizeCheckLimit)
    : [];
  let sizeBrowserSession;
  const availabilityState = { pageOnly: false };
  const getBrowserSession = async () => {
    if (!sizeBrowserSession) sizeBrowserSession = await launchBrowserContext();
    return sizeBrowserSession;
  };
  try {
  for (const deal of sizeCheckCandidates) {
    try {
      const availability = await getAvailabilityWithFallback(deal, {
        headers: requestHeaders,
        httpClient,
        getBrowserSession,
        availabilityState,
      });
      meta.sizesChecked++;
      if (!availability.inStock) {
        unavailableIds.add(deal.id);
        continue;
      }
      deal.sizes = availability.sizes.map((size) => size.size);
      deal.sizeVariants = availability.sizes.map(({ size, sku, stock }) => ({ size, sku, stock }));
      deal.availableSizesCount = availability.sizes.length;
      deal.sizesChecked = true;
      deal.sizesCheckedAt = new Date().toISOString();
      deal.sizesSource = availability.source;
    } catch (err) {
      if (err instanceof AdidasBlockedError) {
        meta.blocked = true;
        meta.blockedStatus = err.status;
        meta.challengeDetected = err.challengeDetected;
        meta.accessDenied = err.accessDenied;
        if (err.accessDenied) meta.errorCode = 'access_denied';
        meta.response = err.response ?? null;
        meta.failureUrl = err.url ?? null;
        meta.failures.push({
          stage: 'availability',
          productId: deal.id,
          message: err.message,
          challengeDetected: err.challengeDetected,
          response: err.response ?? null,
        });
        console.error(
          err.challengeDetected
            ? '⛔ [Adidas Hunter] Verificacion detectada al consultar tallas; se detiene.'
            : `⛔ [Adidas Hunter] Tallas bloqueadas (HTTP ${err.status}). Se detiene la corrida.`
        );
        break;
      }
      if (err instanceof AdidasRequestError) {
        meta.failures.push({
          stage: 'availability',
          productId: deal.id,
          message: err.message,
          url: err.url ?? null,
          response: err.response ?? null,
          cause: err.cause?.message ?? null,
        });
        console.warn(`⚠️ Tallas de ${deal.id} sin verificar: ${err.message}`);
        if (err.response?.status !== undefined && err.response.status !== 200) {
          meta.error = err.message;
          meta.response = err.response;
          meta.failureUrl = err.url ?? null;
          break;
        }
        continue;
      }
      throw err;
    }
  }
  } finally {
    if (sizeBrowserSession) await sizeBrowserSession.close();
  }

  const deals = candidates.filter((deal) => !unavailableIds.has(deal.id));
  deals.sort(compareDeals);
  deals.meta = meta;
  return deals;
}

// Ejecucion directa de prueba
if (process.argv[1]?.endsWith('adidas.js')) {
  const startedAt = new Date().toISOString();
  const scanRunId = randomUUID();
  console.log('⚡ Ejecutando prueba directa de Adidas Deal Hunter...\n');
  huntAdidasDeals({ minDiscount: 10, maxPages: 1, checkSizes: true })
    .then(async (deals) => {
      const meta = deals.meta || {};
      const failures = [];
      if (meta.blocked) {
        const message = meta.accessDenied
          ? 'Adidas denegó el acceso a la página.'
          : meta.challengeDetected
            ? 'Se detectó una página de verificación.'
            : `Adidas respondió HTTP ${meta.blockedStatus}.`;
        console.error(`⛔ Corrida incompleta: ${message}`);
        failures.push({
          hunter: 'Adidas',
          stage: meta.accessDenied ? 'access_denied' : 'scan',
          message,
          url: meta.failureUrl,
          response: meta.response,
        });
      } else if (meta.error) {
        console.error(`❌ Corrida incompleta: ${meta.error}`);
        failures.push({
          hunter: 'Adidas',
          stage: 'scan',
          message: meta.error,
          url: meta.failureUrl,
          response: meta.response,
          cause: meta.cause,
        });
      }
      for (const failure of meta.failures || []) {
        failures.push({
          hunter: 'Adidas',
          stage: failure.stage,
          message: failure.message,
          url: failure.url ?? failure.response?.url,
          response: failure.response,
          cause: failure.cause,
        });
      }
      if (failures.length > 0) {
        process.exitCode = 1;
        try {
          await syncHuntedDeals([], {
            scanRunId,
            provider: 'Adidas',
            market: 'US',
            scanStatus: 'fallida',
            scanDetails: {
              error: meta.error ?? null,
              errorCode: meta.errorCode ?? (meta.accessDenied ? 'access_denied' : null),
              status: meta.response?.status ?? meta.blockedStatus ?? null,
              accessDenied: meta.accessDenied === true,
              failures: failures.map(({ stage, message }) => ({ stage, message })),
            },
          });
        } catch (dbErr) {
          console.error('❌ No se pudo registrar el fallo de Adidas en D1:', dbErr.message);
        }
        const logPath = await writeFailureLog({ scanRunId, startedAt, failures });
        console.error(`📝 Log de error guardado en: ${logPath}`);
      } else {
        console.log(`\n🎉 ${deals.length} ofertas con 10%+ OFF\n`);
      }
      const manifestPath = await exportAdidasDailyPromos(deals, { scanRunId, scanMeta: meta });
      console.log(`🖼️ URLs de las mejores ofertas guardadas en: ${manifestPath}`);
      console.table(
        deals.slice(0, 10).map((d) => ({
          Producto: d.title.substring(0, 24),
          'Original $': `$${d.originalPriceUsd}`,
          'Sale $': `$${d.salePriceUsd}`,
          'Desc.': `-${d.discountPercentage}%`,
          Tallas: d.sizesChecked ? d.sizes.slice(0, 6).join(', ') + (d.sizes.length > 6 ? '...' : '') : '(sin verificar)',
        }))
      );
    })
    .catch(async (err) => {
      console.error('❌ Error ejecutando Adidas Deal Hunter:', err.message);
      process.exitCode = 1;
      try {
        const logPath = await writeFailureLog({
          scanRunId,
          startedAt,
          failures: [{
            hunter: 'Adidas',
            stage: 'scan',
            message: err.message,
            url: err.url,
            response: err.response,
            cause: err.cause?.message,
          }],
        });
        console.error(`📝 Log de error guardado en: ${logPath}`);
      } catch (logErr) {
        console.error('❌ No se pudo guardar el log de error:', logErr.message);
      }
    });
}
