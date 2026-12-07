import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HttpAccessDeniedError, saleHunterHttpClient } from './http-client.js';
import { exportDailyPromos } from './promo-manifest.js';

const ORIGIN = 'https://shop.simon.com';
const COLLECTION = '/collections/store-coach-outlet/products.json';
const ROOT = process.env.SIMON_EXPORT_DIR || process.env.FACILITA_EXPORT_DIR ||
  'C:\\Users\\angec\\OneDrive\\Documents\\Facilita-CR';
const PAGE_SIZE = 48;

export const SIMON_DEFAULT_QUOTAS = Object.freeze({
  ropa: 20, calzado: 20, bolsos: 10, accesorios: 5, 'hogar-viaje': 3, joyeria: 10, otros: 5,
});

export function resolveSimonQuotas(overrides = {}) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new TypeError('Las cuotas de Simon deben ser un objeto.');
  }
  const quotas = { ...SIMON_DEFAULT_QUOTAS };
  for (const [group, amount] of Object.entries(overrides)) {
    if (!Object.hasOwn(quotas, group) || !Number.isSafeInteger(amount) || amount < 0) {
      throw new TypeError(`Cuota Simon inválida: ${group}.`);
    }
    quotas[group] = amount;
  }
  if (!Number.isSafeInteger(Object.values(quotas).reduce((sum, amount) => sum + amount, 0))) {
    throw new TypeError('La suma de cuotas Simon es demasiado grande.');
  }
  return quotas;
}

export function parseSimonQuotas(value) {
  if (typeof value !== 'string' || !value) throw new TypeError('Faltan cuotas de Simon.');
  const overrides = {};
  for (const item of value.split(',')) {
    const match = /^([a-z-]+):(\d+)$/.exec(item);
    if (!match || Object.hasOwn(overrides, match[1])) throw new TypeError(`Cuota Simon inválida: ${item}.`);
    overrides[match[1]] = Number(match[2]);
  }
  return resolveSimonQuotas(overrides);
}

function categoryGroup(category) {
  const parts = typeof category === 'string' ? category.trim().toLowerCase().split('/') : [];
  if (parts[0] === 'home') return 'hogar-viaje';
  if (!['men', 'women', 'kids'].includes(parts[0])) return 'otros';
  if (parts.some((part) => part.includes('watch'))) return 'joyeria';
  const groups = {
    clothing: 'ropa', shoes: 'calzado', handbags: 'bolsos',
    accessories: 'accesorios', jewelry: 'joyeria',
  };
  return Object.hasOwn(groups, parts[1]) ? groups[parts[1]] : 'otros';
}

function selectSimonPromos(deals, quotas, scanMeta) {
  const groups = Object.fromEntries(Object.entries(quotas).map(([group, quota]) =>
    [group, { quota, available: 0, selected: 0, shortfall: 0 }]));
  const ids = new Set();
  const sorted = [...deals].sort((a, b) =>
    b.discountPercentage - a.discountPercentage || a.salePriceUsd - b.salePriceUsd);
  const selected = [];
  for (const deal of sorted) {
    if (typeof deal.id !== 'string' || !deal.id || ids.has(deal.id)) {
      throw new Error(`Oferta Simon inválida o duplicada: ${String(deal.id)}.`);
    }
    ids.add(deal.id);
    const group = categoryGroup(deal.category);
    const stats = groups[group];
    stats.available++;
    if (stats.selected < stats.quota) {
      stats.selected++;
      selected.push({ ...deal, categoryGroup: group });
    }
  }
  for (const stats of Object.values(groups)) stats.shortfall = stats.quota - stats.selected;
  return {
    selected,
    categorySummary: {
      scope: 'ofertas_escaneadas',
      scanComplete: !scanMeta.blocked && !scanMeta.error && !scanMeta.failures?.length,
      groups,
    },
  };
}

function priceInCents(value) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}

function productId(value) {
  const id = String(value ?? '');
  if (!/^\d+$/.test(id) || (typeof value === 'number' && !Number.isSafeInteger(value))) {
    throw new Error('Simon devolvió un identificador de Shopify inválido.');
  }
  return id;
}

function optionIndex(options, names) {
  const matches = options.filter((option) => names.includes(String(option?.name).trim().toLowerCase()));
  if (matches.length > 1) throw new Error('Simon devolvió opciones ambiguas.');
  if (!matches.length) return null;
  const position = matches[0].position;
  if (!Number.isInteger(position) || position < 1 || position > 3) throw new Error('Posición de opción inválida.');
  return position;
}

function checkedImage(value) {
  if (!value) return null;
  const url = new URL(value, ORIGIN);
  if (url.protocol !== 'https:' || url.hostname !== 'cdn.shopify.com' || url.username || url.password) {
    throw new Error('URL de imagen Simon inválida.');
  }
  return url.href;
}

function sizeOption(product, id, warnings) {
  const category = product.product_type || '';
  if (!/(?:^|\/)(?:clothing|shoes)(?:\/|$)/i.test(category)) return null;
  const names = ['size', 'shoe size', 'clothing size', "women's clothing size", "men's clothing size"];
  const candidates = product.options.filter((option) =>
    [...names, 'waist size', 'hat size'].includes(String(option?.name).trim().toLowerCase()));
  if (!candidates.length) return null;
  const warn = () => {
    warnings.push({ productId: id, message: 'Opción de talla ambigua o no verificable; tallas desconocidas.' });
    return null;
  };
  if (candidates.length !== 1) return warn();
  const option = candidates[0];
  const name = String(option.name).trim().toLowerCase();
  if (!Number.isInteger(option.position) || option.position < 1 || option.position > 3) return warn();
  if (names.includes(name)) return option.position;
  if (!/(?:^|\/)clothing\/(?:pants|shorts)(?:\/|$)/i.test(category)) return warn();
  const values = product.variants.map((variant) => variant[`option${option.position}`]);
  const pattern = name === 'hat size'
    ? /^(?:xxs|xs|s|m|l|xl|xxl|xxxl|[2-5]xl|extra small|small|medium|large|extra large)$/i
    : /^\d{1,2}(?:\.\d)?(?:\s*(?:"|in(?:ch(?:es)?)?))?(?:\s+waist)?$/i;
  if (!values.every((value) => typeof value === 'string' && pattern.test(value.trim()))) return warn();
  return option.position;
}

function normalizeProduct(product, minDiscount, warnings) {
  const id = productId(product.id);
  if (typeof product.title !== 'string' || !/^coach outlet\b/i.test(product.title.trim()) ||
      typeof product.handle !== 'string' || !/^[a-z0-9-]+$/.test(product.handle) ||
      !Array.isArray(product.options) || !Array.isArray(product.variants) ||
      product.variants.length === 0 || product.variants.length >= 250) {
    throw new Error(`Producto Simon ${id} inválido o con variantes posiblemente truncadas.`);
  }
  const colorPosition = optionIndex(product.options, ['color', 'colour']);
  const sizePosition = sizeOption(product, id, warnings);
  if (colorPosition && colorPosition === sizePosition) throw new Error(`Opciones ambiguas para ${id}.`);
  const groups = new Map();
  const variantIds = new Set();
  for (const variant of product.variants) {
    const variantId = productId(variant.id);
    if (variantIds.has(variantId)) throw new Error(`Variante duplicada para ${id}.`);
    variantIds.add(variantId);
    if (typeof variant.available !== 'boolean') throw new Error(`Disponibilidad inválida para ${id}.`);
    const color = colorPosition ? variant[`option${colorPosition}`] : '';
    if (typeof color !== 'string' || (colorPosition && !color.trim())) {
      throw new Error(`Color inválido para ${id}.`);
    }
    const colorKey = color.trim().toLocaleLowerCase('en-US');
    const group = groups.get(colorKey) || { color: color.trim(), variants: [] };
    if (group.color !== color.trim()) throw new Error(`Colores ambiguos para ${id}.`);
    if (variant.available) {
      const cents = priceInCents(variant.price);
      if (cents === null || cents <= 0) throw new Error(`Precio inválido para ${id}.`);
      group.variants.push({ variant, variantId, cents, original: priceInCents(variant.compare_at_price) });
    }
    groups.set(colorKey, group);
  }
  const deals = [];
  const dealIds = new Set();
  for (const [colorKey, group] of groups) {
    if (!group.variants.length) continue;
    const minimum = Math.min(...group.variants.map((item) => item.cents));
    const selected = group.variants.filter((item) => item.cents === minimum);
    if (selected.some((item) => item.original === null || item.original <= minimum)) {
      throw new Error(`Precio comparativo no verificable para ${id}, color ${group.color}.`);
    }
    const originals = new Set(selected.map((item) => item.original));
    if (originals.size !== 1) throw new Error(`Precios comparativos ambiguos para ${id}, color ${group.color}.`);
    const original = selected[0].original;
    const discount = Math.round(((original - minimum) * 10000) / original) / 100;
    if (discount < minDiscount) continue;
    const representative = selected[0];
    const colorHash = createHash('sha256').update(colorKey).digest('hex').slice(0, 20);
    const dealId = `${id}-${colorHash}`;
    if (dealIds.has(dealId)) throw new Error(`Identidad de color duplicada para ${id}.`);
    dealIds.add(dealId);
    const url = new URL(`/products/${product.handle}`, ORIGIN);
    url.searchParams.set('variant', representative.variantId);
    const sizeVariants = [];
    if (sizePosition) {
      const seen = new Set();
      for (const item of selected) {
        const size = item.variant[`option${sizePosition}`];
        if (typeof size !== 'string' || !size.trim() || size.length > 30) {
          throw new Error(`Tallas ambiguas para ${id}, color ${group.color}.`);
        }
        if (/^(?:one size|one size fits all|os)$/i.test(size.trim())) continue;
        if (seen.has(size.trim())) throw new Error(`Tallas ambiguas para ${id}, color ${group.color}.`);
        seen.add(size.trim());
        sizeVariants.push({
          size: size.trim(), variantId: item.variantId,
          ...(typeof item.variant.sku === 'string' && item.variant.sku.trim()
            ? { sku: item.variant.sku.trim() } : {}),
        });
      }
    }
    deals.push({
      id: dealId, productId: id, brand: 'Simon', productBrand: 'Coach Outlet',
      color: group.color, title: `${product.title.trim()}${group.color ? ` — ${group.color}` : ''}`,
      category: product.product_type || '', url: url.href,
      image: checkedImage(representative.variant.featured_image?.src),
      originalPriceUsd: original / 100, salePriceUsd: minimum / 100,
      discountPercentage: discount, membersOnly: false,
      sizes: sizeVariants.map((item) => item.size), sizeVariants,
      sizesChecked: sizeVariants.length > 0,
      ...(sizeVariants.length ? { sizesCheckedAt: new Date().toISOString(), sizesSource: 'precio' } : {}),
    });
  }
  return deals;
}

export async function huntSimonDeals({ minDiscount = 10, maxPages = 20, httpClient = saleHunterHttpClient } = {}) {
  if (!Number.isFinite(minDiscount) || minDiscount < 0 || minDiscount > 100 ||
      !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100) {
    throw new TypeError('Límites de Simon inválidos.');
  }
  const meta = { blocked: false, pagesScanned: 0, sizesChecked: 0, failures: [], sizeWarnings: [] };
  const products = new Map();
  const request = async (url) => {
    const result = await httpClient.request(url, { readBody: (response) => response.json() });
    if (result.response.url && new URL(result.response.url).origin !== ORIGIN) {
      throw new Error('Simon redirigió la solicitud a otro dominio.');
    }
    if (result.response.status !== 200) {
      const error = new Error(`Simon respondió HTTP ${result.response.status}.`);
      error.status = result.response.status;
      error.response = result.diagnostic;
      error.blocked = [401, 403, 429].includes(error.status);
      throw error;
    }
    if (!result.body || typeof result.body !== 'object' || Array.isArray(result.body)) {
      throw new Error('Simon devolvió JSON inválido.');
    }
    return result.body;
  };
  try {
    const metaData = await request(`${ORIGIN}/meta.json`);
    if (metaData.currency !== 'USD') throw new Error('No se pudo verificar la moneda USD de Simon.');
    let finished = false;
    for (let page = 1; page <= maxPages; page++) {
      const data = await request(`${ORIGIN}${COLLECTION}?limit=${PAGE_SIZE}&page=${page}`);
      if (!Array.isArray(data.products) || data.products.length > PAGE_SIZE) {
        throw new Error('Página de catálogo Simon inválida.');
      }
      meta.pagesScanned++;
      let newProducts = 0;
      for (const product of data.products) {
        const id = productId(product?.id);
        const serialized = JSON.stringify(product);
        if (products.has(id)) {
          if (products.get(id).serialized !== serialized) {
            throw new Error(`Datos contradictorios para el producto Simon ${id}.`);
          }
          continue;
        }
        products.set(id, { product, serialized });
        newProducts++;
      }
      if (data.products.length && !newProducts) throw new Error('Simon repitió una página completa.');
      if (data.products.length < PAGE_SIZE) {
        finished = true;
        break;
      }
    }
    if (!finished) throw new Error('Se alcanzó el límite de páginas de Simon; el catálogo está incompleto.');
  } catch (error) {
    meta.blocked = error.blocked === true || error instanceof HttpAccessDeniedError;
    meta.blockedStatus = error.status ?? null;
    meta.challengeDetected = error instanceof HttpAccessDeniedError;
    meta.error = error.message;
    meta.failures.push({ stage: 'catalog', productId: null, message: error.message, response: error.response ?? null });
  }
  const deals = [];
  for (const [id, { product }] of products) {
    try {
      deals.push(...normalizeProduct(product, minDiscount, meta.sizeWarnings));
    } catch (error) {
      meta.failures.push({ stage: 'product', productId: id, message: error.message, response: null });
    }
  }
  deals.sort((a, b) => b.discountPercentage - a.discountPercentage || a.salePriceUsd - b.salePriceUsd);
  meta.sizesChecked = deals.filter((deal) => deal.sizesChecked).length;
  for (const warning of meta.sizeWarnings) console.warn(`⚠️ Simon ${warning.productId}: ${warning.message}`);
  Object.defineProperty(deals, 'meta', { value: meta });
  return deals;
}

export async function exportSimonDailyPromos(deals, options = {}) {
  const quotas = resolveSimonQuotas(options.quotas);
  const scanMeta = options.scanMeta ?? deals.meta ?? {};
  const { selected, categorySummary } = selectSimonPromos(deals, quotas, scanMeta);
  const file = await exportDailyPromos(selected, {
    ...options,
    rootDirectory: options.rootDirectory === undefined ? ROOT : options.rootDirectory,
    provider: 'Simon',
    scanMeta,
    limit: Object.values(quotas).reduce((sum, amount) => sum + amount, 0),
    categorySummary,
  });
  for (const [group, stats] of Object.entries(categorySummary.groups)) {
    console.log(`Simon ${group}: ${stats.selected}/${stats.quota}; disponibles: ${stats.available}; faltantes: ${stats.shortfall}.`);
  }
  return file;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  Promise.resolve().then(async () => {
    let quotas;
    for (const arg of process.argv.slice(2)) {
      if (!arg.startsWith('--simon-cuotas=') || quotas) throw new TypeError(`Opción inválida: ${arg}`);
      quotas = parseSimonQuotas(arg.slice('--simon-cuotas='.length));
    }
    const deals = await huntSimonDeals();
    const file = await exportSimonDailyPromos(deals, { scanRunId: randomUUID(), quotas });
    console.log(`Simon: ${deals.length} ofertas; manifiesto: ${file}`);
    for (const failure of deals.meta.failures) console.error(`❌ ${failure.stage}: ${failure.message}`);
    if (deals.meta.failures.length) process.exitCode = 1;
  }).catch((error) => {
    console.error('Simon:', error.message);
    process.exitCode = 1;
  });
}
