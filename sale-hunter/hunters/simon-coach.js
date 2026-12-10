import {
  exportBrandDailyPromos, getSimonBrand, huntBrandDeals, isCliEntry,
  parseQuotas, resolveQuotas, runBrandCli, selectPromos,
} from './simon-shopify.js';

// Coach Outlet: misma tienda (shop.simon.com), coleccion y provider propios.
const BRAND = 'coach';

export const COACH_DEFAULT_QUOTAS = getSimonBrand(BRAND).defaultQuotas;

export function resolveCoachQuotas(overrides = {}) {
  return resolveQuotas(BRAND, overrides);
}

export function parseCoachQuotas(value) {
  return parseQuotas(BRAND, value);
}

export function selectCoachPromos(deals, quotas, scanMeta) {
  return selectPromos(deals, quotas, scanMeta, BRAND);
}

export async function huntCoachDeals(options = {}) {
  return huntBrandDeals(BRAND, options);
}

export async function exportCoachDailyPromos(deals, options = {}) {
  return exportBrandDailyPromos(BRAND, deals, options);
}

if (isCliEntry(import.meta.url)) {
  // Acepta la bandera historica `--simon-cuotas` y la estandarizada `--coach-cuotas`.
  const quotaFlag = process.argv.some((arg) => arg.startsWith('--simon-cuotas='))
    ? '--simon-cuotas' : '--coach-cuotas';
  runBrandCli(BRAND, { quotaFlag });
}
