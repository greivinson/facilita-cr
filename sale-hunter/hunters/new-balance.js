import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { exportDailyPromos } from './promo-manifest.js';
import { launchBrowserContext } from '../shared/browser.js';

const ROOT = process.env.NEW_BALANCE_EXPORT_DIR || process.env.FACILITA_EXPORT_DIR ||
  'C:\\Users\\angec\\OneDrive\\Documents\\Facilita-CR';
const ORIGIN = 'https://www.joesnewbalanceoutlet.com';
const VARIATION_PATH = '/on/demandware.store/Sites-JNBO-Site/en_US/Product-Variation';
const INITIAL_PATH = '/men/deals/';
const DEALS_PATHS = ['/men/deals/', '/women/deals/'];
const PAGE_SIZE = 100;
const BLOCKED_PATTERN = /Oops! Something went wrong|verify (?:that )?you(?: are|['’]re)(?: a)? human|verify (?:that )?you are not a robot|captcha|access denied/i;

export const NEW_BALANCE_DEFAULT_QUOTAS = Object.freeze({ calzado: 60, ropa: 60, accesorios: 25 });

const KIDS_PATTERN = /\b(?:kids?|boys?|girls?|baby|toddler|infant|children|youth)\b/i;
const EXCLUDED_SPORTS_PATTERN = /\b(?:baseball|softball|football|soccer|lacrosse|track|field|cleats?|spikes?|turfs?)\b/i;
const EXCLUDED_SPORT_MODEL_PATTERN = /\b(?:freezelx|burnx|flite-?s|supercomp\s+(?:sd|md|pwr)-x)\b/i;
const EXCLUDED_SOCKS_PATTERN = /\bsocks?\b/i;
const EXCLUDED_HEADWEAR_PATTERN = /\b(?:hats?|caps?|beanies?|headwear|visors?|gloves?|mittens?)\b/i;
const EXCLUDED_UNDERWEAR_PATTERN = /\b(?:underwear|underpants|briefs?|boxers?|pant(?:y|ies)|bras?|bralettes?|lingerie|shapewear|undershirts?|camisoles?)\b/i;
const EXCLUSION_COUNTERS = Object.freeze({
  kids: 'excludedKids',
  sports: 'excludedSports',
  socks: 'excludedSocks',
  headwear: 'excludedHeadwear',
  underwear: 'excludedUnderwear',
});
const ACCESSORY_PATTERN = /\b(?:bags?|socks?|hats?|gloves?|caps?|headwear|accessor(?:y|ies)|gear|duffels?|backpacks?|belts?|wristbands?|bottles?|towels?|insoles?|laces?)\b/i;
const CLOTHING_PATTERN = /\b(?:shirts?|t-?shirts?|tees?|hoodies?|sweatshirts?|jackets?|vests?|pants?|leggings?|joggers?|shorts?|skirts?|dress(?:es)?|tops?|bottoms?|tights?|bras?|underwear|polos?|sweaters?|fleece|pullovers?|clothing|apparel|sweatpants|outerwear|base ?layers?)\b/i;
const FOOTWEAR_PATTERN = /\b(?:lifestyle|running|walking|training|basketball|tennis|soccer|baseball|softball|football|skateboarding|track|field|lacrosse|volleyball|golf|hiking|trail|cleats?|sandals?|shoes?|sneakers?|footwear|cross training|slides?|pickleball)\b/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function resolveNewBalanceQuotas(overrides = {}) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new TypeError('Las cuotas New Balance deben ser un objeto.');
  }
  const quotas = { ...NEW_BALANCE_DEFAULT_QUOTAS };
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(quotas, key) || !Number.isInteger(value) || value < 0 || value > 1000) {
      throw new TypeError(`Cuota New Balance inválida: ${key}.`);
    }
    quotas[key] = value;
  }
  return quotas;
}

export function parseNewBalanceQuotas(value) {
  const quotas = {};
  for (const entry of String(value).split(',')) {
    const match = /^([a-z]+):(\d+)$/.exec(entry.trim());
    if (!match || Object.hasOwn(quotas, match[1])) throw new TypeError('Cuotas New Balance inválidas.');
    quotas[match[1]] = Number(match[2]);
  }
  resolveNewBalanceQuotas(quotas);
  return quotas;
}

export function genderFromCategory(categoryName) {
  const text = String(categoryName || '').trim();
  if (KIDS_PATTERN.test(text)) return 'ninos';
  if (/\b(?:women'?s?|women|woman|ladies)\b/i.test(text)) return 'mujer';
  if (/\b(?:men'?s?|men|man)\b/i.test(text)) return 'hombre';
  if (/\b(?:unisex|gender neutral)\b/i.test(text)) return 'unisex';
  return null;
}

export function classifyNewBalanceCategory(categoryName) {
  const text = String(categoryName || '').trim();
  if (!text) return null;
  if (ACCESSORY_PATTERN.test(text)) return 'accesorios';
  if (CLOTHING_PATTERN.test(text)) return 'ropa';
  if (FOOTWEAR_PATTERN.test(text)) return 'calzado';
  return null;
}

export function getNewBalanceExclusionReason(categoryName, title) {
  const category = String(categoryName || '').trim();
  const name = String(title || '').trim();
  if (genderFromCategory(category) === 'ninos') return 'kids';
  const searchable = `${category} ${name}`;
  if (EXCLUDED_SPORTS_PATTERN.test(searchable) || EXCLUDED_SPORT_MODEL_PATTERN.test(searchable)) return 'sports';
  if (EXCLUDED_SOCKS_PATTERN.test(searchable)) return 'socks';
  if (EXCLUDED_HEADWEAR_PATTERN.test(searchable)) return 'headwear';
  if (EXCLUDED_UNDERWEAR_PATTERN.test(searchable)) return 'underwear';
  return null;
}

function toAmount(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const match = String(value ?? '').replace(/,/g, '').match(/(\d+(?:\.\d{1,2})?)/);
  return match ? Number(match[1]) : NaN;
}

export function parseNewBalanceTilePrice({ saleContent, listContent, priceText } = {}) {
  let sale = toAmount(saleContent);
  let list = toAmount(listContent);
  const text = String(priceText || '').replace(/\s+/g, ' ');
  if (!Number.isFinite(sale) || !Number.isFinite(list)) {
    const reduced = text.match(/Price reduced to \$\s*([\d,]+(?:\.\d{1,2})?)\s+from \$\s*([\d,]+(?:\.\d{1,2})?)/i);
    if (reduced) {
      sale = toAmount(reduced[1]);
      list = toAmount(reduced[2]);
    }
  }
  if (!Number.isFinite(sale) || !Number.isFinite(list) || !(sale > 0) || !(list > sale)) return null;
  return {
    salePriceUsd: sale,
    originalPriceUsd: list,
    discountPercentage: Math.round((list - sale) / list * 10000) / 100,
  };
}

function discountBetween(original, sale) {
  if (typeof original !== 'number' || typeof sale !== 'number' ||
      !Number.isFinite(original) || !Number.isFinite(sale)) return null;
  if (!(original > 0) || !(sale > 0) || !(original > sale)) return null;
  return Math.round((original - sale) / original * 10000) / 100;
}

function productIdFromHref(href) {
  const match = /^\/pd\/[^/?#]+\/([A-Za-z0-9_.-]+)\.html(?:\?|#|$)/i.exec(String(href || '').trim());
  return match ? match[1] : null;
}

export function parseNewBalanceVariation(payload) {
  const product = payload?.product;
  if (!product || typeof product !== 'object') throw new Error('Variación New Balance sin producto.');
  const attributes = Array.isArray(product.variationAttributes) ? product.variationAttributes : [];
  const valuesFor = (id) => attributes.find((attribute) => attribute.id === id)?.values || [];
  const styles = valuesFor('style');
  const sizes = valuesFor('size');
  const widths = valuesFor('width');
  const selectedStyle = styles.find((value) => value.selected === true) || styles[0] || null;
  const selectedWidth = widths.find((value) => value.selected === true) || widths[0] || null;
  const widthSuffix = widths.length > 1 && selectedWidth &&
    String(selectedWidth.displayValue || '').trim().toLowerCase() !== 'standard'
    ? ` (${String(selectedWidth.displayValue || selectedWidth.id).trim()})` : '';
  const sizeVariants = [];
  const seen = new Set();
  for (const item of sizes) {
    if (item?.selectable !== true) continue;
    const label = String(item.displayValue || item.id || '').replace(/\s+/g, ' ').trim();
    if (!label || label.length > 40) continue;
    const size = `${label}${widthSuffix}`;
    if (seen.has(size)) continue;
    seen.add(size);
    sizeVariants.push({ size });
  }
  const sale = Number(product.price?.sales?.value);
  const list = Number(product.price?.list?.value);
  const promotions = Array.isArray(product.promotions)
    ? product.promotions.map((promotion) => ({
      id: String(promotion?.id || '').trim(),
      callout: String(promotion?.calloutMsg || '').replace(/\s+/g, ' ').trim(),
    })).filter((promotion) => promotion.id || promotion.callout)
    : [];
  return {
    id: String(product.id || '').trim(),
    name: String(product.productName || '').trim(),
    gender: String(product.genderEnum || product.gender || '').trim(),
    available: product.available === true && product.isMasterFullyOOS !== true,
    salePriceUsd: Number.isFinite(sale) && sale > 0 ? sale : null,
    originalPriceUsd: Number.isFinite(list) && list > sale ? list : null,
    color: selectedStyle ? String(selectedStyle.displayValue || selectedStyle.id || '').replace(/\s+/g, ' ').trim().slice(0, 160) : '',
    sizes: sizeVariants,
    promotions,
  };
}

export function selectNewBalancePromos(deals, quotas) {
  const limits = resolveNewBalanceQuotas(quotas);
  const counts = Object.fromEntries(Object.keys(limits).map((key) => [key, 0]));
  const selected = [];
  for (const deal of [...deals].sort((a, b) =>
    b.discountPercentage - a.discountPercentage || a.salePriceUsd - b.salePriceUsd || a.id.localeCompare(b.id))) {
    if (!Object.hasOwn(counts, deal.categoryGroup) || counts[deal.categoryGroup] >= limits[deal.categoryGroup]) continue;
    counts[deal.categoryGroup]++;
    selected.push(deal);
  }
  return {
    selected,
    summary: Object.fromEntries(Object.keys(limits).map((key) => [
      key, { quota: limits[key], selected: counts[key], missing: limits[key] - counts[key] },
    ])),
  };
}

function normalizeTile(tile, meta, minDiscount) {
  const id = productIdFromHref(tile.href);
  if (!id) {
    const key = '(sin enlace de producto)';
    meta.ambiguousTypes[key] = (meta.ambiguousTypes[key] || 0) + 1;
    return null;
  }
  const title = String(tile.name || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const category = String(tile.category || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!title || !category) return null;
  const gender = genderFromCategory(category);
  const exclusion = getNewBalanceExclusionReason(category, title);
  if (exclusion) {
    meta[EXCLUSION_COUNTERS[exclusion]]++;
    return null;
  }
  const categoryGroup = classifyNewBalanceCategory(category);
  if (!categoryGroup) {
    meta.ambiguousTypes[category] = (meta.ambiguousTypes[category] || 0) + 1;
    return null;
  }
  const price = parseNewBalanceTilePrice(tile);
  if (!price || price.discountPercentage < minDiscount) return null;
  const image = typeof tile.imageUrl === 'string' && /^https:\/\//i.test(tile.imageUrl) ? tile.imageUrl : '';
  if (!image) return null;
  return {
    id, brand: 'New-Balance', title, category, categoryGroup, gender: gender || null,
    color: '', url: `${ORIGIN}${tile.href.startsWith('/') ? tile.href : `/${tile.href}`}`, image,
    ...price, membersOnly: false,
    badge: (Array.isArray(tile.badges) ? tile.badges : []).join(', ').slice(0, 120),
    promotions: [...new Set(Array.isArray(tile.promotions) ? tile.promotions : [])],
    sizes: [], sizeVariants: [], sizesChecked: false,
  };
}

function priceFor(info, deal, minDiscount) {
  const jsonDiscount = discountBetween(info.originalPriceUsd, info.salePriceUsd);
  if (jsonDiscount !== null && jsonDiscount >= minDiscount) {
    return {
      salePriceUsd: info.salePriceUsd,
      originalPriceUsd: info.originalPriceUsd,
      discountPercentage: jsonDiscount,
    };
  }
  const tileDiscount = discountBetween(deal.originalPriceUsd, deal.salePriceUsd);
  if (tileDiscount !== null && tileDiscount >= minDiscount &&
      (info.salePriceUsd === null || Math.abs(info.salePriceUsd - deal.salePriceUsd) < 0.005)) {
    return {
      salePriceUsd: deal.salePriceUsd,
      originalPriceUsd: deal.originalPriceUsd,
      discountPercentage: tileDiscount,
    };
  }
  return null;
}

function variationError(deal, response) {
  const status = response?.status ?? null;
  const detail = response?.error ? `: ${response.error}` : '';
  const error = new Error(`Variación New Balance de ${deal.id} respondió HTTP ${status ?? 'desconocido'}${detail}.`);
  error.status = status;
  error.blocked = response?.blocked === true || [401, 403, 429].includes(status);
  return error;
}

async function openCatalog() {
  const session = await launchBrowserContext();
  let page;
  try {
    page = await session.context.newPage();
    const navigation = await page.goto(`${ORIGIN}${INITIAL_PATH}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const status = navigation?.status();
    if (status !== 200) {
      const error = new Error(`Página New Balance respondió HTTP ${status ?? 'desconocido'}.`);
      error.status = status;
      error.blocked = [401, 403, 429].includes(status);
      throw error;
    }
    let ready = false;
    for (let attempt = 0; attempt < 15; attempt++) {
      const state = await page.evaluate(() => ({
        blocked: /Oops! Something went wrong/i.test(document.body?.innerText || ''),
        tiles: document.querySelectorAll('.product-tile').length,
        text: String(document.body?.innerText || '').slice(0, 400),
      })).catch(() => ({ blocked: false, tiles: 0, text: '' }));
      if (state.blocked) {
        const error = new Error('Joe\'s New Balance Outlet bloqueó el acceso o devolvió una página de error.');
        error.blocked = true;
        error.challengeDetected = /captcha|verify/i.test(state.text);
        throw error;
      }
      if (BLOCKED_PATTERN.test(state.text) && !state.tiles) {
        const error = new Error('Joe\'s New Balance Outlet exige verificación.');
        error.blocked = true;
        error.challengeDetected = true;
        throw error;
      }
      if (state.tiles > 0) {
        ready = true;
        break;
      }
      await sleep(1000);
    }
    if (!ready) throw new Error('No se pudo cargar el listado de ofertas de New Balance.');
    return {
      async fetchCategory(pathname, start, size) {
        return page.evaluate(async ({ origin, pathname, start, size }) => {
          const response = await fetch(`${origin}${pathname}?start=${start}&sz=${size}`, { credentials: 'include' });
          if (response.status !== 200) {
            return { status: response.status, blocked: [401, 403, 429].includes(response.status) };
          }
          const html = await response.text();
          if (/Oops! Something went wrong/i.test(html)) {
            return { status: response.status, blocked: true, error: 'Página de error New Balance' };
          }
          const doc = new DOMParser().parseFromString(html, 'text/html');
          const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
          const countText = clean(doc.querySelector('.result-count.text-center')?.textContent);
          const totalMatch = countText.match(/\(([\d,]+)\)/);
          const total = totalMatch ? Number(totalMatch[1].replace(/,/g, '')) : null;
          const tiles = [...doc.querySelectorAll('.product-tile')].map((tile) => {
            const link = tile.querySelector("a[href*='/pd/']");
            const href = link?.getAttribute('href') || '';
            const priceEl = tile.querySelector('.price');
            const image = tile.querySelector('img');
            let imageUrl = image?.getAttribute('data-src') || image?.getAttribute('src') || '';
            if (!imageUrl || imageUrl.startsWith('data:')) {
              const srcset = image?.getAttribute('data-srcset') ||
                tile.querySelector('source')?.getAttribute('data-srcset') || '';
              imageUrl = srcset.split(',')[0]?.trim().split(/\s+/)[0] || '';
            }
            const badges = [...new Set([...tile.querySelectorAll('.tile-badges .sub-badges, .tile-badges [class*="badge"]')]
              .map((element) => clean(element.textContent)).filter(Boolean))];
            let promotions = [...new Set([...tile.querySelectorAll('.promotions .callout')]
              .map((element) => clean(element.textContent)).filter(Boolean))];
            if (!promotions.length) {
              promotions = [...new Set([...tile.querySelectorAll('.promotions')]
                .map((element) => clean(element.textContent)).filter(Boolean))];
            }
            return {
              href, imageUrl,
              name: clean(tile.querySelector('.pname')?.textContent),
              category: clean(tile.querySelector('.category-name')?.textContent),
              priceText: clean(priceEl?.textContent),
              saleContent: priceEl?.querySelector('.sales [content]')?.getAttribute('content') ?? null,
              listContent: priceEl?.querySelector('.list [content], .strike-through [content]')?.getAttribute('content') ?? null,
              badges, promotions,
            };
          }).filter((tile) => tile.href);
          return { status: 200, total, tiles };
        }, { origin: ORIGIN, pathname, start, size });
      },
      async fetchVariation(pid, style) {
        return page.evaluate(async ({ variationUrl, pid, style }) => {
          const url = `${variationUrl}?pid=${encodeURIComponent(pid)}&quantity=1` +
            (style ? `&dwvar_${encodeURIComponent(pid)}_style=${encodeURIComponent(style)}` : '');
          const response = await fetch(url, {
            credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' },
          });
          const text = await response.text();
          if (response.status !== 200) {
            return {
              status: response.status,
              blocked: [401, 403, 429].includes(response.status) || /Oops! Something went wrong/i.test(text),
            };
          }
          try {
            const payload = JSON.parse(text);
            if (!payload || typeof payload !== 'object' || !payload.product) {
              return { status: 200, blocked: false, error: 'Respuesta de variación sin producto' };
            }
            return { status: 200, payload };
          } catch {
            return { status: 200, blocked: /Oops! Something went wrong/i.test(text), error: 'Respuesta de variación no JSON' };
          }
        }, { variationUrl: `${ORIGIN}${VARIATION_PATH}`, pid, style: style || null });
      },
      async close() {
        try {
          await session.close(page);
        } catch (error) {
          console.error('No se pudo cerrar la sesión de New Balance:', error.message);
        }
      },
    };
  } catch (error) {
    try {
      await session.close(page);
    } catch (closeError) {
      console.error('No se pudo cerrar la sesión de New Balance:', closeError.message);
    }
    throw error;
  }
}

async function verifySelectedDeals(catalog, ranked, { minDiscount, delayMs }, meta) {
  const verified = [];
  let blocked = false;
  for (const deal of ranked) {
    if (blocked) {
      verified.push(deal);
      continue;
    }
    if (delayMs) await sleep(delayMs);
    try {
      const response = await catalog.fetchVariation(deal.id, null);
      if (response.blocked || response.status !== 200) throw variationError(deal, response);
      let info = parseNewBalanceVariation(response.payload);
      let price = priceFor(info, deal, minDiscount);
      if (!price) {
        const styleValues = response.payload?.product?.variationAttributes
          ?.find((attribute) => attribute.id === 'style')?.values || [];
        const selectedStyle = styleValues.find((value) => value.selected === true)?.id;
        const alternatives = styleValues
          .filter((value) => value.selectable === true && value.id !== selectedStyle).slice(0, 3);
        for (const style of alternatives) {
          if (delayMs) await sleep(delayMs);
          const altResponse = await catalog.fetchVariation(deal.id, style.id);
          if (altResponse.blocked || altResponse.status !== 200) throw variationError(deal, altResponse);
          const altInfo = parseNewBalanceVariation(altResponse.payload);
          const altPrice = priceFor(altInfo, deal, minDiscount);
          if (altPrice) {
            info = altInfo;
            price = altPrice;
            break;
          }
        }
      }
      if (!price) {
        meta.dropped++;
        meta.sizeWarnings.push(`Oferta descartada ${deal.id}: el precio de la variación no coincide con el listado.`);
        continue;
      }
      if (!info.available) {
        meta.dropped++;
        meta.sizeWarnings.push(`Oferta descartada ${deal.id}: sin inventario disponible.`);
        continue;
      }
      if (!info.sizes.length) {
        meta.dropped++;
        meta.sizeWarnings.push(`Oferta descartada ${deal.id}: sin tallas disponibles.`);
        continue;
      }
      deal.salePriceUsd = price.salePriceUsd;
      deal.originalPriceUsd = price.originalPriceUsd;
      deal.discountPercentage = price.discountPercentage;
      deal.color = info.color || '';
      const jsonPromotions = info.promotions.map((promotion) => promotion.callout).filter(Boolean);
      deal.promotions = [...new Set([...deal.promotions, ...jsonPromotions])];
      deal.sizeVariants = info.sizes;
      deal.sizes = info.sizes.map(({ size }) => size);
      deal.sizesChecked = true;
      deal.sizesCheckedAt = new Date().toISOString();
      deal.sizesSource = 'ficha';
      meta.sizesChecked++;
      verified.push(deal);
    } catch (error) {
      if (error.blocked) {
        meta.blocked = true;
        meta.blockedStatus = error.status ?? null;
        meta.error = error.message;
        meta.failures.push({ stage: 'variation', message: error.message });
        meta.sizeWarnings.push(`Tallas no verificadas desde ${deal.id}: ${error.message}`);
        blocked = true;
        verified.push(deal);
      } else {
        meta.sizeWarnings.push(`Tallas no verificadas para ${deal.id}: ${error.message}`);
        verified.push(deal);
      }
    }
  }
  return verified;
}

export async function huntNewBalanceDeals({
  minDiscount = 5, maxPages = 10, pageSize = PAGE_SIZE, quotas, delayMs = 1000,
  incluirGifts = false, open = openCatalog,
} = {}) {
  const limits = resolveNewBalanceQuotas(quotas);
  if (typeof minDiscount !== 'number' || !Number.isFinite(minDiscount) || minDiscount < 0 || minDiscount > 100) {
    throw new TypeError('Descuento mínimo New Balance inválido.');
  }
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100) {
    throw new TypeError('Límite de páginas New Balance inválido.');
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) {
    throw new TypeError('Tamaño de página New Balance inválido.');
  }
  if (!Number.isInteger(delayMs) || delayMs < 0) {
    throw new TypeError('Pausa New Balance inválida.');
  }
  const meta = {
    blocked: false, blockedStatus: null, challengeDetected: false, pagesScanned: 0, sizesChecked: 0,
    failures: [], sizeWarnings: [], ambiguousTypes: {}, excludedKids: 0, excludedSports: 0,
    excludedSocks: 0, excludedHeadwear: 0, excludedUnderwear: 0, dropped: 0, categorySummary: null,
  };
  const deals = new Map();
  const sources = DEALS_PATHS.map((pathname) => ({ path: pathname }));
  if (incluirGifts) sources.push({ path: '/top-gifts/' });
  let catalog;
  let selected = [];
  try {
    catalog = await open();
    for (const source of sources) {
      let expectedPages = null;
      for (let page = 0; page < maxPages; page++) {
        if (expectedPages !== null && page >= expectedPages) break;
        if (meta.pagesScanned && delayMs) await sleep(delayMs);
        const result = await catalog.fetchCategory(source.path, page * pageSize, pageSize);
        if (result.blocked || result.status !== 200) {
          const error = new Error(`Listado New Balance ${source.path} respondió HTTP ${result.status ?? 'desconocido'}.`);
          error.status = result.status ?? null;
          error.blocked = result.blocked === true || [401, 403, 429].includes(result.status);
          throw error;
        }
        if (result.error) throw new Error(`Listado New Balance ${source.path}: ${result.error}.`);
        if (page === 0 && !Number.isInteger(result.total)) {
          throw new Error(`Listado New Balance ${source.path} sin total de productos.`);
        }
        const tiles = Array.isArray(result.tiles) ? result.tiles : [];
        if (!tiles.length) {
          if (expectedPages !== null && page < expectedPages) {
            throw new Error(`Listado New Balance ${source.path} devolvió una página vacía antes del total.`);
          }
          break;
        }
        if (page === 0 && Number.isInteger(result.total) && result.total > 0) {
          expectedPages = Math.ceil(result.total / pageSize);
          if (expectedPages > maxPages) {
            meta.failures.push({
              stage: 'pagination',
              message: `${source.path}: límite de ${maxPages} de ${expectedPages} páginas.`,
            });
            expectedPages = maxPages;
          }
        }
        meta.pagesScanned++;
        for (const tile of tiles) {
          const deal = normalizeTile(tile, meta, minDiscount);
          if (!deal) continue;
          const existing = deals.get(deal.id);
          if (existing) {
            existing.promotions = [...new Set([...existing.promotions, ...deal.promotions])];
            if (!existing.badge && deal.badge) existing.badge = deal.badge;
            continue;
          }
          deals.set(deal.id, deal);
        }
        if (tiles.length < pageSize) {
          if (expectedPages !== null && page + 1 < expectedPages) {
            throw new Error(`Listado New Balance ${source.path} devolvió menos productos de los esperados.`);
          }
          break;
        }
        if (page + 1 >= maxPages && expectedPages === null) {
          meta.failures.push({
            stage: 'pagination',
            message: `${source.path}: límite de ${maxPages} páginas alcanzado.`,
          });
        }
      }
    }
    selected = selectNewBalancePromos([...deals.values()], limits).selected;
    if (selected.length) {
      selected = await verifySelectedDeals(catalog, selected, { minDiscount, delayMs }, meta);
    }
  } catch (error) {
    meta.blocked = error.blocked === true;
    meta.blockedStatus = error.status ?? null;
    meta.challengeDetected = error.challengeDetected === true;
    meta.error = error.message;
    meta.failures.push({ stage: 'catalog', message: error.message });
    selected = selectNewBalancePromos([...deals.values()], limits).selected;
  } finally {
    if (catalog) {
      try {
        await catalog.close();
      } catch (error) {
        meta.failures.push({ stage: 'browser-close', message: error.message });
      }
    }
  }
  meta.categorySummary = selectNewBalancePromos(selected, limits).summary;
  Object.defineProperty(selected, 'meta', { value: meta });
  return selected;
}

export function exportNewBalanceDailyPromos(deals, options = {}) {
  const quotas = resolveNewBalanceQuotas(options.quotas);
  return exportDailyPromos(deals, {
    ...options, rootDirectory: options.rootDirectory ?? ROOT, provider: 'New-Balance',
    limit: Object.values(quotas).reduce((sum, count) => sum + count, 0),
    categorySummary: options.scanMeta?.categorySummary ?? deals.meta?.categorySummary,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const options = {};
  try {
    for (const arg of process.argv.slice(2)) {
      const match = /^(--new-balance-pages|--new-balance-cuotas|--new-balance-delay|--min-discount|--new-balance-gifts)=(.+)$/.exec(arg);
      if (!match) throw new TypeError(`Opción inválida: ${arg}`);
      if (match[1] === '--new-balance-cuotas') options.quotas = parseNewBalanceQuotas(match[2]);
      else if (match[1] === '--new-balance-pages' && /^\d+$/.test(match[2])) options.maxPages = Number(match[2]);
      else if (match[1] === '--new-balance-delay' && /^\d+$/.test(match[2])) options.delayMs = Number(match[2]);
      else if (match[1] === '--min-discount' && /^\d+(?:\.\d+)?$/.test(match[2])) options.minDiscount = Number(match[2]);
      else if (match[1] === '--new-balance-gifts' && ['0', '1', 'true', 'false'].includes(match[2])) {
        options.incluirGifts = match[2] === '1' || match[2] === 'true';
      } else throw new TypeError(`Opción inválida: ${arg}`);
    }
    const deals = await huntNewBalanceDeals(options);
    const file = await exportNewBalanceDailyPromos(deals, { scanRunId: randomUUID(), quotas: options.quotas });
    console.log(`New Balance: ${deals.length} ofertas; manifiesto: ${file}`);
    console.log(JSON.stringify(deals.meta, null, 2));
    if (deals.meta.error || deals.meta.failures.length) process.exitCode = 1;
  } catch (error) {
    console.error(`New Balance: ${error.message}`);
    process.exitCode = 1;
  }
}
