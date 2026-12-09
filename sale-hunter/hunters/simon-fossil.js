import {
  exportBrandDailyPromos, getSimonBrand, huntBrandDeals, isCliEntry,
  parseQuotas, resolveQuotas, runBrandCli, selectPromos,
} from './simon-shopify.js';

// Fossil: misma tienda (shop.simon.com), coleccion y provider propios.
const BRAND = 'fossil';

export const FOSSIL_DEFAULT_QUOTAS = getSimonBrand(BRAND).defaultQuotas;

export function resolveFossilQuotas(overrides = {}) {
  return resolveQuotas(BRAND, overrides);
}

export function parseFossilQuotas(value) {
  return parseQuotas(BRAND, value);
}

export function selectFossilPromos(deals, quotas, scanMeta) {
  return selectPromos(deals, quotas, scanMeta, BRAND);
}

export async function huntFossilDeals(options = {}) {
  return huntBrandDeals(BRAND, options);
}

export async function exportFossilDailyPromos(deals, options = {}) {
  return exportBrandDailyPromos(BRAND, deals, options);
}

if (isCliEntry(import.meta.url)) {
  runBrandCli(BRAND, { quotaFlag: '--fossil-cuotas' });
}
