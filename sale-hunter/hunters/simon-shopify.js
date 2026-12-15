import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HttpAccessDeniedError, saleHunterHttpClient } from './http-client.js';
import { exportDailyPromos } from './promo-manifest.js';

const ORIGIN = 'https://shop.simon.com';
const ROOT = process.env.SIMON_EXPORT_DIR || process.env.FACILITA_EXPORT_DIR ||
  'C:\\Users\\angec\\OneDrive\\Documents\\Facilita-CR';

// Nombres de opcion que ya reconocia el hunter de Coach Outlet.
const STANDARD_SIZE_NAMES = ['size', 'shoe size', 'clothing size', "women's clothing size", "men's clothing size"];
const STRICT_SIZE_NAMES = ['waist size', 'hat size'];

export const SIMON_BRANDS = Object.freeze({
  coach: Object.freeze({
    key: 'coach',
    logLabel: 'Simon-Coach',
    provider: 'Simon-Coach',
    brand: 'Simon-Coach',
    productBrand: 'Coach Outlet',
    collection: '/collections/store-coach-outlet/products.json',
    titlePattern: /^coach outlet\b/i,
    // La marca tambien viene en el tag de Shopify por si el titulo no la repite.
    brandTag: 'brand_coach outlet',
    pageSize: 48,
    defaultQuotas: Object.freeze({
      ropa: 20, calzado: 20, bolsos: 10, accesorios: 5, 'hogar-viaje': 3, joyeria: 10, otros: 5,
    }),
    extraSizeOptions: Object.freeze([]),
    skipUnverifiableColors: false,
  }),
  aeropostale: Object.freeze({
    key: 'aeropostale',
    logLabel: 'Simon-Aeropostale',
    provider: 'Simon-Aeropostale',
    brand: 'Simon-Aeropostale',
    productBrand: 'Aeropostale',
    collection: '/collections/store-aeropostale/products.json',
    titlePattern: /^aeropostale\b/i,
    pageSize: 250,
    defaultQuotas: Object.freeze({ ropa: 50, otros: 5 }),
    extraSizeOptions: Object.freeze(["men's pants size", "women's pants size", 'pants size', 'waist size']),
    skipUnverifiableColors: true,
  }),
  fossil: Object.freeze({
    key: 'fossil',
    logLabel: 'Simon-Fossil',
    provider: 'Simon-Fossil',
    brand: 'Simon-Fossil',
    productBrand: 'Fossil',
    collection: '/collections/store-fossil/products.json',
    titlePattern: /^fossil\b/i,
    // La joyeria de Fossil no siempre empieza con la marca en el titulo; el tag la identifica.
    brandTag: 'brand_fossil',
    pageSize: 250,
    defaultQuotas: Object.freeze({ relojes: 30, joyeria: 20, bolsos: 13, accesorios: 10 }),
    extraSizeOptions: Object.freeze([]),
    skipUnverifiableColors: true,
    // Fossil no vende ropa ni calzado y su hogar/viaje son bolsos de viaje.
    groupFor(category) {
      const parts = typeof category === 'string' ? category.trim().toLowerCase().split('/') : [];
      if (parts.some((part) => part.includes('watch'))) return 'relojes';
      if (parts.some((part) => part.includes('jewel'))) return 'joyeria';
      if (parts[0] === 'home' || parts[1] === 'handbags') return 'bolsos';
      return 'accesorios';
    },
  }),
  'michael-kors': Object.freeze({
    key: 'michael-kors',
    logLabel: 'Simon-Michael-Kors',
    provider: 'Simon-Michael-Kors',
    brand: 'Simon-Michael-Kors',
    productBrand: 'Michael Kors',
    collection: '/collections/store-michael-kors/products.json',
    titlePattern: /^michael kors\b/i,
    // Los titulos de Michael Kors no llevan la marca; el tag es la unica garantia.
    brandTag: 'brand_michael kors',
    pageSize: 250,
    defaultQuotas: Object.freeze({
      bolsos: 30, calzado: 15, ropa: 10, relojes: 8, accesorios: 6, joyeria: 4,
    }),
    extraSizeOptions: Object.freeze([]),
    skipUnverifiableColors: true,
    groupFor(category) {
      const parts = typeof category === 'string' ? category.trim().toLowerCase().split('/') : [];
      if (parts.some((part) => part.includes('watch'))) return 'relojes';
      if (parts.some((part) => part.includes('jewel'))) return 'joyeria';
      const groups = { handbags: 'bolsos', shoes: 'calzado', clothing: 'ropa' };
      return Object.hasOwn(groups, parts[1]) ? groups[parts[1]] : 'accesorios';
    },
  }),
  guess: Object.freeze({
    key: 'guess',
    logLabel: 'Simon-Guess',
    provider: 'Simon-Guess',
    brand: 'Simon-Guess',
    productBrand: 'Guess',
    // La coleccion y el tag de Shopify conservan el nombre comercial "Guess Factory".
    collection: '/collections/store-guess-factory/products.json',
    titlePattern: /^guess\b/i,
    // Los titulos de Guess no llevan la marca; el tag es la unica garantia.
    brandTag: 'brand_guess factory',
    pageSize: 250,
    // Catalogo grande (mas de 20 paginas) y con muy poco inventario disponible.
    defaultQuotas: Object.freeze({ ropa: 25, accesorios: 5, calzado: 1 }),
    extraSizeOptions: Object.freeze([
      "men's pants size", 'girls size', 'boys size', 'baby & toddler size',
    ]),
    skipUnverifiableColors: true,
    // Tres grupos: la ropa domina; bolsos, joyeria y relojes caen en accesorios
    // porque hoy su precio comparativo no ofrece descuento real.
    groupFor(category) {
      const parts = typeof category === 'string' ? category.trim().toLowerCase().split('/') : [];
      const groups = { clothing: 'ropa', shoes: 'calzado' };
      if (Object.hasOwn(groups, parts[1])) return groups[parts[1]];
      if (/clothing/.test(parts[1] ?? '')) return 'ropa';
      return 'accesorios';
    },
  }),
  puma: Object.freeze({
    key: 'puma',
    logLabel: 'Simon-Puma',
    provider: 'Simon-Puma',
    brand: 'Simon-Puma',
    productBrand: 'Puma',
    collection: '/collections/store-puma/products.json',
    titlePattern: /^puma\b/i,
    brandTag: 'brand_puma',
    pageSize: 250,
    defaultQuotas: Object.freeze({ calzado: 30, ropa: 20, accesorios: 10 }),
    extraSizeOptions: Object.freeze(['kids shoe size', 'boys size', 'girls size', 'baby & toddler size']),
    skipUnverifiableColors: true,
    groupFor(category) {
      const parts = typeof category === 'string' ? category.trim().toLowerCase().split('/') : [];
      if (['men', 'women', 'kids'].includes(parts[0])) {
        if (/^(?:shoes|boys-shoes|girls-shoes)$/.test(parts[1] ?? '')) return 'calzado';
        if (/^(?:clothing|boys-clothing|girls-clothing|baby-toddler-clothing)$/.test(parts[1] ?? '')) return 'ropa';
      }
      return 'accesorios';
    },
  }),
});

const MAX_PRICE_WARNINGS = 20;
const DEFAULT_MAX_RETRIES = 2;
const MAX_RETRY_AFTER_MS = 120_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Solo se respeta la espera que indica el servidor; no se evaden bloqueos ni verificaciones.
function retryAfterMilliseconds(response) {
  const header = response?.headers?.get('retry-after');
  if (typeof header !== 'string' || !/^\d+$/.test(header.trim())) return null;
  const milliseconds = Number(header.trim()) * 1000;
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

export function getSimonBrand(brandKey) {
  const brand = SIMON_BRANDS[brandKey];
  if (!brand) throw new TypeError(`Marca Simon desconocida: ${String(brandKey)}.`);
  return brand;
}

export function resolveQuotas(brandKey, overrides = {}) {
  const brand = getSimonBrand(brandKey);
  if (overrides === undefined || overrides === null) overrides = {};
  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new TypeError(`Las cuotas de ${brand.logLabel} deben ser un objeto.`);
  }
  const quotas = { ...brand.defaultQuotas };
  for (const [group, amount] of Object.entries(overrides)) {
    if (!Object.hasOwn(quotas, group) || !Number.isSafeInteger(amount) || amount < 0) {
      throw new TypeError(`Cuota ${brand.logLabel} inválida: ${group}.`);
    }
    quotas[group] = amount;
  }
  if (!Number.isSafeInteger(Object.values(quotas).reduce((sum, amount) => sum + amount, 0))) {
    throw new TypeError(`La suma de cuotas ${brand.logLabel} es demasiado grande.`);
  }
  return quotas;
}

export function parseQuotas(brandKey, value) {
  const brand = getSimonBrand(brandKey);
  if (typeof value !== 'string' || !value) throw new TypeError(`Faltan cuotas de ${brand.logLabel}.`);
  const overrides = {};
  for (const item of value.split(',')) {
    const match = /^([a-z-]+):(\d+)$/.exec(item);
    if (!match || Object.hasOwn(overrides, match[1])) {
      throw new TypeError(`Cuota ${brand.logLabel} inválida: ${item}.`);
    }
    overrides[match[1]] = Number(match[2]);
  }
  return resolveQuotas(brandKey, overrides);
}

export function categoryGroup(category, brandKey) {
  const groupFor = SIMON_BRANDS[String(brandKey ?? '').trim().toLowerCase()]?.groupFor;
  if (groupFor) return groupFor(category);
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

export function selectPromos(deals, quotas, scanMeta, brandKey) {
  const groups = Object.fromEntries(Object.entries(quotas).map(([group, quota]) =>
    [group, { quota, available: 0, selected: 0, shortfall: 0 }]));
  const ids = new Set();
  const sorted = [...deals].sort((a, b) =>
    b.discountPercentage - a.discountPercentage || a.salePriceUsd - b.salePriceUsd);
  const selected = [];
  const fallbackCategories = {};
  for (const deal of sorted) {
    if (typeof deal.id !== 'string' || !deal.id || ids.has(deal.id)) {
      throw new Error(`Oferta inválida o duplicada: ${String(deal.id)}.`);
    }
    ids.add(deal.id);
    const group = categoryGroup(deal.category, brandKey);
    if (brandKey === 'puma' && group === 'accesorios') {
      const category = typeof deal.category === 'string' && deal.category.trim() ? deal.category.trim() : '(sin categoría)';
      fallbackCategories[category] = (fallbackCategories[category] ?? 0) + 1;
    }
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
      ...(brandKey === 'puma' ? { accessoryCategories: fallbackCategories } : {}),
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

// Algunas variantes no traen imagen propia; se usa la del producto (preferimos la asociada a la variante).
function dealImage(product, representative, requireAssociatedImage = false) {
  const direct = representative.variant.featured_image?.src;
  if (direct) return checkedImage(direct);
  const images = Array.isArray(product.images) ? product.images : [];
  const variantId = Number(representative.variantId);
  const matching = images.find((image) =>
    Array.isArray(image?.variant_ids) && image.variant_ids.includes(variantId));
  return checkedImage((matching ?? (requireAssociatedImage ? null : images[0]))?.src);
}

function genericSizeValues(values) {
  return values.every((value) =>
    typeof value === 'string' && value.trim() !== '' && value.trim().length <= 30);
}

// Algunas marcas de Simon no repiten el nombre en el titulo; su tag de marca es la garantia.
function matchesBrand(product, brand) {
  if (typeof product.title !== 'string') return false;
  if (brand.titlePattern.test(product.title.trim())) return true;
  if (!brand.brandTag) return false;
  return Array.isArray(product.tags) &&
    product.tags.some((tag) => String(tag).trim().toLowerCase() === brand.brandTag);
}

function sizeOption(product, id, warnings, brand) {
  const category = product.product_type || '';
  const sizeCategory = brand.key === 'puma'
    ? /(?:^|\/)(?:clothing|shoes|boys-clothing|girls-clothing|baby-toddler-clothing|boys-shoes|girls-shoes)(?:\/|$)/i
    : /(?:^|\/)(?:clothing|shoes)(?:\/|$)/i;
  if (!sizeCategory.test(category)) return null;
  const extraNames = brand.extraSizeOptions ?? [];
  const candidates = product.options.filter((option) =>
    [...STANDARD_SIZE_NAMES, ...STRICT_SIZE_NAMES, ...extraNames]
      .includes(String(option?.name).trim().toLowerCase()));
  if (!candidates.length) return null;
  const warn = () => {
    warnings.push({ productId: id, message: 'Opción de talla ambigua o no verificable; tallas desconocidas.' });
    return null;
  };
  if (candidates.length !== 1) return warn();
  const option = candidates[0];
  const name = String(option.name).trim().toLowerCase();
  if (!Number.isInteger(option.position) || option.position < 1 || option.position > 3) return warn();
  if (STANDARD_SIZE_NAMES.includes(name)) return option.position;

  const values = product.variants.map((variant) => variant[`option${option.position}`]);
  if (extraNames.includes(name)) return genericSizeValues(values) ? option.position : warn();

  if (!/(?:^|\/)clothing\/(?:pants|shorts)(?:\/|$)/i.test(category)) return warn();
  const pattern = name === 'hat size'
    ? /^(?:xxs|xs|s|m|l|xl|xxl|xxxl|[2-5]xl|extra small|small|medium|large|extra large)$/i
    : /^\d{1,2}(?:\.\d)?(?:\s*(?:"|in(?:ch(?:es)?)?))?(?:\s+waist)?$/i;
  if (!values.every((value) => typeof value === 'string' && pattern.test(value.trim()))) return warn();
  return option.position;
}

export function normalizeProduct(product, brand, minDiscount, warnings, priceWarnings = [], imageWarnings = []) {
  const id = productId(product.id);
  const validHandle = brand.key === 'puma' ? /^[a-z0-9_-]+$/ : /^[a-z0-9-]+$/;
  if (!matchesBrand(product, brand) ||
      typeof product.handle !== 'string' || !validHandle.test(product.handle) ||
      !Array.isArray(product.options) || !Array.isArray(product.variants) ||
      product.variants.length === 0 || product.variants.length >= 250) {
    throw new Error(`Producto Simon ${id} inválido o con variantes posiblemente truncadas.`);
  }
  const colorPosition = optionIndex(product.options, ['color', 'colour']);
  const sizePosition = sizeOption(product, id, warnings, brand);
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
    const unverifiable = selected.some((item) => item.original === null || item.original <= minimum);
    const originals = new Set(selected.map((item) => item.original));
    if (unverifiable || originals.size !== 1) {
      const message = unverifiable
        ? `Precio comparativo no verificable para ${id}, color ${group.color}.`
        : `Precios comparativos ambiguos para ${id}, color ${group.color}.`;
      if (!brand.skipUnverifiableColors) throw new Error(message);
      if (priceWarnings.length < MAX_PRICE_WARNINGS) {
        priceWarnings.push({ productId: id, color: group.color, message });
      }
      continue;
    }
    const original = selected[0].original;
    const discount = Math.round(((original - minimum) * 10000) / original) / 100;
    if (discount < minDiscount) continue;
    const representative = selected[0];
    const image = dealImage(product, representative, brand.key === 'puma' && groups.size > 1);
    if (brand.key === 'puma' && !image) {
      if (imageWarnings.length < MAX_PRICE_WARNINGS) {
        imageWarnings.push({ productId: id, color: group.color, message: 'Imagen del color no verificable; oferta omitida.' });
      }
      continue;
    }
    const colorHash = createHash('sha256').update(colorKey).digest('hex').slice(0, 20);
    const dealId = `${id}-${colorHash}`;
    if (dealIds.has(dealId)) throw new Error(`Identidad de color duplicada para ${id}.`);
    dealIds.add(dealId);
    const url = new URL(`/products/${product.handle}`, ORIGIN);
    url.searchParams.set('variant', representative.variantId);
    const sizeVariants = [];
    const widthPosition = brand.key === 'puma' ? optionIndex(product.options, ['width']) : null;
    const ambiguousWidths = widthPosition && new Set(selected.map((item) => item.variant[`option${widthPosition}`])).size > 1;
    if (ambiguousWidths) warnings.push({ productId: id, message: 'Anchos múltiples al mismo precio; tallas desconocidas.' });
    if (sizePosition && !ambiguousWidths) {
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
      id: dealId, productId: id, brand: brand.brand, productBrand: brand.productBrand,
      color: group.color, title: `${product.title.trim()}${group.color ? ` — ${group.color}` : ''}`,
      category: product.product_type || '', url: url.href,
      image,
      originalPriceUsd: original / 100, salePriceUsd: minimum / 100,
      discountPercentage: discount, membersOnly: false,
      sizes: sizeVariants.map((item) => item.size), sizeVariants,
      sizesChecked: sizeVariants.length > 0,
      ...(sizeVariants.length ? { sizesCheckedAt: new Date().toISOString(), sizesSource: 'precio' } : {}),
    });
  }
  return deals;
}

export async function huntBrandDeals(brandKey, {
  minDiscount = 10, maxPages = 20, httpClient = saleHunterHttpClient,
  maxRetries = DEFAULT_MAX_RETRIES, sleepImpl = sleep,
} = {}) {
  const brand = getSimonBrand(brandKey);
  if (!Number.isFinite(minDiscount) || minDiscount < 0 || minDiscount > 100 ||
      !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100 ||
      !Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
    throw new TypeError(`Límites de ${brand.logLabel} inválidos.`);
  }
  const meta = {
    blocked: false, pagesScanned: 0, sizesChecked: 0, failures: [],
    sizeWarnings: [], priceWarnings: [], ...(brandKey === 'puma' ? { imageWarnings: [] } : {}),
  };
  const products = new Map();
  const request = async (url) => {
    for (let attempt = 0; ; attempt++) {
      const result = await httpClient.request(url, { readBody: (response) => response.json() });
      if (result.response.url && new URL(result.response.url).origin !== ORIGIN) {
        throw new Error('Simon redirigió la solicitud a otro dominio.');
      }
      if (result.response.status === 429 && attempt < maxRetries) {
        const waitMs = retryAfterMilliseconds(result.response);
        if (waitMs !== null && waitMs <= MAX_RETRY_AFTER_MS) {
          console.warn(`⏳ ${brand.logLabel}: HTTP 429; reintento ${attempt + 1}/${maxRetries} en ${waitMs / 1000} s.`);
          await sleepImpl(waitMs);
          continue;
        }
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
    }
  };
  try {
    const metaData = await request(`${ORIGIN}/meta.json`);
    if (metaData.currency !== 'USD') throw new Error('No se pudo verificar la moneda USD de Simon.');
    let finished = false;
    for (let page = 1; page <= maxPages; page++) {
      const data = await request(`${ORIGIN}${brand.collection}?limit=${brand.pageSize}&page=${page}`);
      if (!Array.isArray(data.products) || data.products.length > brand.pageSize) {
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
      if (data.products.length < brand.pageSize) {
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
      deals.push(...normalizeProduct(product, brand, minDiscount, meta.sizeWarnings, meta.priceWarnings, meta.imageWarnings));
    } catch (error) {
      meta.failures.push({ stage: 'product', productId: id, message: error.message, response: null });
    }
  }
  deals.sort((a, b) => b.discountPercentage - a.discountPercentage || a.salePriceUsd - b.salePriceUsd);
  meta.sizesChecked = deals.filter((deal) => deal.sizesChecked).length;
  for (const warning of meta.sizeWarnings) {
    console.warn(`⚠️ ${brand.logLabel} ${warning.productId}: ${warning.message}`);
  }
  for (const warning of meta.priceWarnings) {
    console.warn(`⚠️ ${brand.logLabel} ${warning.productId} (${warning.color}): ${warning.message}`);
  }
  for (const warning of meta.imageWarnings ?? []) {
    console.warn(`⚠️ ${brand.logLabel} ${warning.productId} (${warning.color}): ${warning.message}`);
  }
  Object.defineProperty(deals, 'meta', { value: meta });
  return deals;
}

export async function exportBrandDailyPromos(brandKey, deals, options = {}) {
  const brand = getSimonBrand(brandKey);
  const quotas = resolveQuotas(brandKey, options.quotas);
  const scanMeta = options.scanMeta ?? deals.meta ?? {};
  const { selected, categorySummary } = selectPromos(deals, quotas, scanMeta, brandKey);
  const file = await exportDailyPromos(selected, {
    ...options,
    rootDirectory: options.rootDirectory === undefined ? ROOT : options.rootDirectory,
    provider: brand.provider,
    scanMeta,
    limit: Object.values(quotas).reduce((sum, amount) => sum + amount, 0),
    categorySummary,
  });
  for (const [group, stats] of Object.entries(categorySummary.groups)) {
    console.log(`${brand.logLabel} ${group}: ${stats.selected}/${stats.quota}; disponibles: ${stats.available}; faltantes: ${stats.shortfall}.`);
  }
  if (brandKey === 'puma') {
    for (const [category, count] of Object.entries(categorySummary.accessoryCategories)) {
      console.log(`${brand.logLabel} accesorios (${category}): ${count} ofertas escaneadas.`);
    }
  }
  return file;
}

// Entrada CLI compartida por las marcas de Simon.
export async function runBrandCli(brandKey, { quotaFlag, pageFlag, defaultMinDiscount, defaultMaxPages }) {
  const brand = getSimonBrand(brandKey);
  return Promise.resolve().then(async () => {
    let quotas;
    let minDiscount;
    let maxPages;
    for (const arg of process.argv.slice(2)) {
      if (arg.startsWith(`${quotaFlag}=`)) {
        if (quotas) throw new TypeError(`Opción inválida: ${arg}`);
        quotas = parseQuotas(brandKey, arg.slice(quotaFlag.length + 1));
      } else if (arg.startsWith('--min-discount=')) {
        if (minDiscount !== undefined) throw new TypeError(`Opción inválida: ${arg}`);
        const value = Number(arg.slice('--min-discount='.length));
        if (!Number.isFinite(value) || value < 0 || value > 100) throw new TypeError(`Opción inválida: ${arg}`);
        minDiscount = value;
      } else if (pageFlag && arg.startsWith(`${pageFlag}=`) && maxPages === undefined) {
        const value = arg.slice(pageFlag.length + 1);
        if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100) throw new TypeError(`Opción inválida: ${arg}`);
        maxPages = Number(value);
      } else {
        throw new TypeError(`Opción inválida: ${arg}`);
      }
    }
    const deals = await huntBrandDeals(brandKey, {
      ...(minDiscount !== undefined || defaultMinDiscount !== undefined ? { minDiscount: minDiscount ?? defaultMinDiscount } : {}),
      ...(maxPages !== undefined || defaultMaxPages !== undefined ? { maxPages: maxPages ?? defaultMaxPages } : {}),
    });
    const file = await exportBrandDailyPromos(brandKey, deals, { scanRunId: randomUUID(), quotas });
    console.log(`${brand.logLabel}: ${deals.length} ofertas; manifiesto: ${file}`);
    for (const failure of deals.meta.failures) console.error(`❌ ${failure.stage}: ${failure.message}`);
    if (deals.meta.failures.length) process.exitCode = 1;
  }).catch((error) => {
    console.error(`${brand.logLabel}: ${error.message}`);
    process.exitCode = 1;
  });
}

export function isCliEntry(metaUrl) {
  return Boolean(process.argv[1]) && metaUrl === pathToFileURL(path.resolve(process.argv[1])).href;
}
