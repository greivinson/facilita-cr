import {
  exportBrandDailyPromos, getSimonBrand, huntBrandDeals, isCliEntry,
  parseQuotas, resolveQuotas, runBrandCli, selectPromos,
} from './simon-shopify.js';

// Aeropostale: misma tienda (shop.simon.com), coleccion y provider propios.
const BRAND = 'aeropostale';

export const AERO_DEFAULT_QUOTAS = getSimonBrand(BRAND).defaultQuotas;

export function resolveAeroQuotas(overrides = {}) {
  return resolveQuotas(BRAND, overrides);
}

export function parseAeroQuotas(value) {
  return parseQuotas(BRAND, value);
}

export function selectAeroPromos(deals, quotas, scanMeta) {
  return selectPromos(deals, quotas, scanMeta, BRAND);
}

export async function huntAeropostaleDeals(options = {}) {
  return huntBrandDeals(BRAND, options);
}

export async function exportAeropostaleDailyPromos(deals, options = {}) {
  return exportBrandDailyPromos(BRAND, deals, options);
}

if (isCliEntry(import.meta.url)) {
  runBrandCli(BRAND, { quotaFlag: '--aero-cuotas' });
}
