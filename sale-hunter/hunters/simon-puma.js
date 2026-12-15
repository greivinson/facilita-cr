import {
  exportBrandDailyPromos, getSimonBrand, huntBrandDeals, isCliEntry,
  parseQuotas, resolveQuotas, runBrandCli, selectPromos,
} from './simon-shopify.js';

const BRAND = 'puma';

export const PUMA_DEFAULT_QUOTAS = getSimonBrand(BRAND).defaultQuotas;

export function resolvePumaQuotas(overrides = {}) {
  return resolveQuotas(BRAND, overrides);
}

export function parsePumaQuotas(value) {
  return parseQuotas(BRAND, value);
}

export function selectPumaPromos(deals, quotas, scanMeta) {
  return selectPromos(deals, quotas, scanMeta, BRAND);
}

export async function huntPumaDeals(options = {}) {
  return huntBrandDeals(BRAND, { minDiscount: 5, maxPages: 20, ...options });
}

export async function exportPumaDailyPromos(deals, options = {}) {
  return exportBrandDailyPromos(BRAND, deals, options);
}

if (isCliEntry(import.meta.url)) {
  runBrandCli(BRAND, {
    quotaFlag: '--puma-cuotas', pageFlag: '--puma-pages', defaultMinDiscount: 5, defaultMaxPages: 20,
  });
}
