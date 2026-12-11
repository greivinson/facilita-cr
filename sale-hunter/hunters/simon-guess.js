import {
  exportBrandDailyPromos, getSimonBrand, huntBrandDeals, isCliEntry,
  parseQuotas, resolveQuotas, runBrandCli, selectPromos,
} from './simon-shopify.js';

// Guess: misma tienda (shop.simon.com), coleccion y provider propios.
// La coleccion de Shopify conserva el nombre comercial "Guess Factory".
const BRAND = 'guess';

export const GUESS_DEFAULT_QUOTAS = getSimonBrand(BRAND).defaultQuotas;

export function resolveGuessQuotas(overrides = {}) {
  return resolveQuotas(BRAND, overrides);
}

export function parseGuessQuotas(value) {
  return parseQuotas(BRAND, value);
}

export function selectGuessPromos(deals, quotas, scanMeta) {
  return selectPromos(deals, quotas, scanMeta, BRAND);
}

export async function huntGuessDeals(options = {}) {
  return huntBrandDeals(BRAND, options);
}

export async function exportGuessDailyPromos(deals, options = {}) {
  return exportBrandDailyPromos(BRAND, deals, options);
}

if (isCliEntry(import.meta.url)) {
  runBrandCli(BRAND, { quotaFlag: '--guess-cuotas' });
}
