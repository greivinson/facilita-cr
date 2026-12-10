import {
  exportBrandDailyPromos, getSimonBrand, huntBrandDeals, isCliEntry,
  parseQuotas, resolveQuotas, runBrandCli, selectPromos,
} from './simon-shopify.js';

// Michael Kors: misma tienda (shop.simon.com), coleccion y provider propios.
const BRAND = 'michael-kors';

export const MICHAEL_KORS_DEFAULT_QUOTAS = getSimonBrand(BRAND).defaultQuotas;

export function resolveMichaelKorsQuotas(overrides = {}) {
  return resolveQuotas(BRAND, overrides);
}

export function parseMichaelKorsQuotas(value) {
  return parseQuotas(BRAND, value);
}

export function selectMichaelKorsPromos(deals, quotas, scanMeta) {
  return selectPromos(deals, quotas, scanMeta, BRAND);
}

export async function huntMichaelKorsDeals(options = {}) {
  return huntBrandDeals(BRAND, options);
}

export async function exportMichaelKorsDailyPromos(deals, options = {}) {
  return exportBrandDailyPromos(BRAND, deals, options);
}

if (isCliEntry(import.meta.url)) {
  runBrandCli(BRAND, { quotaFlag: '--mk-cuotas' });
}
