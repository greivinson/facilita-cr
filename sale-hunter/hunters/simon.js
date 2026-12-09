import {
  exportBrandDailyPromos, getSimonBrand, huntBrandDeals, isCliEntry,
  parseQuotas, resolveQuotas, runBrandCli, selectPromos,
} from './simon-shopify.js';

// Coach Outlet: se conserva la misma API publica para no romper index.js ni el CLI.
const BRAND = 'coach';

export const SIMON_DEFAULT_QUOTAS = getSimonBrand(BRAND).defaultQuotas;

export function resolveSimonQuotas(overrides = {}) {
  return resolveQuotas(BRAND, overrides);
}

export function parseSimonQuotas(value) {
  return parseQuotas(BRAND, value);
}

export function selectSimonPromos(deals, quotas, scanMeta) {
  return selectPromos(deals, quotas, scanMeta, BRAND);
}

export async function huntSimonDeals(options = {}) {
  return huntBrandDeals(BRAND, options);
}

export async function exportSimonDailyPromos(deals, options = {}) {
  return exportBrandDailyPromos(BRAND, deals, options);
}

if (isCliEntry(import.meta.url)) {
  runBrandCli(BRAND, { quotaFlag: '--simon-cuotas' });
}
