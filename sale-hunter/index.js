/**
 * FacilitaCR — Sale Hunter Orchestrator
 * Punto de entrada para cazar ofertas en tiendas soportadas y calcular precios en CRC.
 */

import { exportAdidasDailyPromos, huntAdidasDeals } from './hunters/adidas.js';
import { exportNikeDailyPromos, huntNikeDeals, NIKE_COLLECTION_NAMES } from './hunters/nike.js';
import { exportCoachDailyPromos, huntCoachDeals, parseCoachQuotas, resolveCoachQuotas } from './hunters/simon-coach.js';
import {
  exportAeropostaleDailyPromos, huntAeropostaleDeals, parseAeroQuotas, resolveAeroQuotas,
} from './hunters/simon-aeropostale.js';
import {
  exportFossilDailyPromos, huntFossilDeals, parseFossilQuotas, resolveFossilQuotas,
} from './hunters/simon-fossil.js';
import {
  exportMichaelKorsDailyPromos, huntMichaelKorsDeals, parseMichaelKorsQuotas, resolveMichaelKorsQuotas,
} from './hunters/simon-michael-kors.js';
import {
  exportGuessDailyPromos, huntGuessDeals, parseGuessQuotas, resolveGuessQuotas,
} from './hunters/simon-guess.js';
import {
  exportPumaDailyPromos, huntPumaDeals, parsePumaQuotas, resolvePumaQuotas,
} from './hunters/simon-puma.js';
import {
  exportOldNavyDailyPromos, huntOldNavyDeals, parseOldNavyQuotas, resolveOldNavyQuotas,
} from './hunters/old-navy.js';
import {
  exportNewBalanceDailyPromos, huntNewBalanceDeals, parseNewBalanceQuotas, resolveNewBalanceQuotas,
} from './hunters/new-balance.js';
import { loadAdidasSession } from './hunters/session-config.js';
import { randomUUID } from 'node:crypto';
import { getOperationalSettings, syncHuntedDeals } from '../shared/d1.js';
import { writeFailureLog } from './failure-logger.js';
import { reconcilePromoManifest } from './promo-reconciliation.js';
import { calculatePriceCRC } from '../shared/pricing.js';

export { calculatePriceCRC } from '../shared/pricing.js';

function sanitizeLogUrl(value) {
  if (!value) return null;
  const url = new URL(value);
  for (const key of url.searchParams.keys()) {
    if (/(token|key|auth|session|cookie|secret|signature)/i.test(key)) {
      url.searchParams.set(key, '[REDACTED]');
    }
  }
  return url.toString();
}

function summarizeResponse(response) {
  if (!response) return null;
  return {
    status: response.status,
    statusText: response.statusText,
    url: sanitizeLogUrl(response.url),
    headers: response.headers,
    bodyTruncated: response.bodyTruncated ?? null,
  };
}

/**
 * Caza ofertas de todas las tiendas configuradas y las sincroniza con Cloudflare D1
 */
async function runAdidasHunter(options = {}, dependencies = {}) {
  const loadSession = dependencies.loadSession ?? loadAdidasSession;
  const getSettings = dependencies.getSettings ?? getOperationalSettings;
  const huntDeals = dependencies.huntDeals ?? huntAdidasDeals;
  const exportManifest = dependencies.exportManifest ?? exportAdidasDailyPromos;
  const persistScan = dependencies.persistScan ?? syncHuntedDeals;
  const logFailure = dependencies.logFailure ?? writeFailureLog;
  const reconcileManifest = dependencies.reconcileManifest ?? reconcilePromoManifest;
  const scanRunId = randomUUID();
  const results = {
    timestamp: new Date().toISOString(),
    scanRunId,
    errors: [],
    stores: {},
  };

  let session;
  try {
    session = await loadSession(options.sessionConfigPath);
  } catch (err) {
    results.scan = {
      provider: 'Adidas',
      blocked: false,
      blockedStatus: null,
      challengeDetected: false,
      accessDenied: false,
      errorCode: err.code ?? null,
      pagesScanned: 0,
      sizesChecked: 0,
      error: err.message,
      sessionConfigCode: err.code ?? null,
      response: null,
    };
    results.errors.push({
      step: 'adidas-session',
      message: err.message,
      cause: err.cause?.message ?? null,
    });
    console.error(`⛔ ${err.message}`);
    try {
      await persistScan([], {
        scanRunId,
        provider: 'Adidas',
        market: 'US',
        scanStatus: 'fallida',
        scanDetails: results.scan,
      });
    } catch (dbErr) {
      results.errors.push({ step: 'database', message: dbErr.message });
      console.error('❌ No se pudo registrar el fallo de session.json en D1:', dbErr.message);
    }
    try {
      results.failureLogPath = await logFailure({
        scanRunId,
        startedAt: results.timestamp,
        failures: [{
          hunter: 'Adidas',
          stage: 'session-config',
          message: err.message,
          cause: err.cause?.message ?? null,
        }],
      });
    } catch (logErr) {
      results.errors.push({ step: 'failure-log', message: logErr.message });
      console.error('❌ No se pudo guardar el log de error:', logErr.message);
    }
    return results;
  }

  let config;
  try {
    config = await getSettings();
  } catch (err) {
    results.errors.push({ step: 'configuration', message: err.message, cause: err.cause?.message ?? null });
    try {
      results.failureLogPath = await logFailure({
        scanRunId,
        startedAt: results.timestamp,
        failures: results.errors.map((error) => ({
          hunter: error.hunter || (error.step?.startsWith('adidas') ? 'Adidas' : 'Sale Hunter'),
          stage: error.step,
          ...error,
        })),
      });
      console.error(`📝 Log de error guardado en: ${results.failureLogPath}`);
    } catch (logErr) {
      console.error('❌ No se pudo guardar el log de error:', logErr.message);
    }
    return results;
  }

  console.log('🏹 =========================================');
  console.log('   FACILITACR - SALE HUNTER v1.0');
  console.log('   Monitoreo Inteligente USA -> Costa Rica');
  console.log('=========================================\n');

  // 1. Adidas Hunter
  try {
    const adidasDeals = await huntDeals({
      minDiscount: options.minDiscount ?? 10,
      maxPages: options.maxPages ?? 4,
      sort: options.sort ?? 'top-sellers',
      checkSizes: options.checkSizes !== false,
      maxSizeChecks: options.maxSizeChecks ?? 30,
      includeMembersOnly: options.includeMembersOnly === true,
      session,
    });

    results.scan = {
      provider: 'Adidas',
      blocked: adidasDeals.meta?.blocked === true,
      blockedStatus: adidasDeals.meta?.blockedStatus ?? null,
      challengeDetected: adidasDeals.meta?.challengeDetected === true,
      accessDenied: adidasDeals.meta?.accessDenied === true,
      errorCode: adidasDeals.meta?.errorCode ?? null,
      pagesScanned: adidasDeals.meta?.pagesScanned ?? 0,
      sizesChecked: adidasDeals.meta?.sizesChecked ?? 0,
      error: adidasDeals.meta?.error ?? null,
      cause: adidasDeals.meta?.cause ?? null,
      response: summarizeResponse(adidasDeals.meta?.response),
      failureUrl: adidasDeals.meta?.failureUrl ?? null,
      failures: (adidasDeals.meta?.failures ?? []).map((failure) => ({
        stage: failure.stage,
        productId: failure.productId ?? null,
        message: failure.message,
        httpStatus: failure.response?.status ?? null,
        url: sanitizeLogUrl(failure.url ?? failure.response?.url),
      })),
    };
    if (adidasDeals.meta?.blocked) {
      const message = adidasDeals.meta.accessDenied
        ? 'Adidas denegó el acceso a la página; la corrida se detuvo.'
        : adidasDeals.meta.challengeDetected
          ? 'Adidas devolvió una página de verificación; la corrida se detuvo.'
          : `Adidas bloqueó la corrida con HTTP ${adidasDeals.meta.blockedStatus}.`;
      results.errors.push({
        step: 'adidas-scan',
        code: adidasDeals.meta.errorCode ?? null,
        message,
        url: adidasDeals.meta.failureUrl,
        response: adidasDeals.meta.response,
      });
    } else if (adidasDeals.meta?.error) {
      results.errors.push({
        step: 'adidas-scan',
        message: adidasDeals.meta.error,
        url: adidasDeals.meta.failureUrl,
        response: adidasDeals.meta.response,
        cause: adidasDeals.meta.cause,
      });
    }
    for (const failure of adidasDeals.meta?.failures || []) {
      results.errors.push({
        step: `adidas-${failure.stage}`,
        hunter: 'Adidas',
        message: failure.message,
        url: failure.url ?? failure.response?.url ?? null,
        response: failure.response ?? null,
        cause: failure.cause ?? null,
      });
    }

    results.stores.adidas = adidasDeals.map(d => ({
      ...d,
      totalCrcEstimado: calculatePriceCRC(d.salePriceUsd, config),
    }));

    if (adidasDeals.meta?.blocked) {
      console.error(
        adidasDeals.meta.accessDenied
          ? '\n⛔ Adidas: acceso denegado; corrida detenida.'
          : adidasDeals.meta.challengeDetected
            ? '\n⛔ Adidas: se detectó una página de verificación; corrida detenida.'
            : `\n⛔ Adidas: corrida bloqueada (HTTP ${adidasDeals.meta.blockedStatus}); no se muestra como exitosa.`
      );
    } else if (adidasDeals.meta?.error) {
      console.error(`\n⚠️ Adidas: corrida incompleta: ${adidasDeals.meta.error}`);
    } else if (adidasDeals.meta?.failures?.length) {
      console.error(`\n⚠️ Adidas: corrida incompleta; ${adidasDeals.meta.failures.length} consulta(s) fallaron.`);
    } else {
      console.log(`\n✅ Adidas: ${adidasDeals.length} ofertas calificadas.`);
    }

    try {
      const manifestPath = await exportManifest(results.stores.adidas, {
        scanRunId,
        scanMeta: adidasDeals.meta,
      });
      results.manifestPath = manifestPath;
      console.log(`🖼️ URLs de las mejores ofertas guardadas en: ${manifestPath}`);
    } catch (err) {
      results.errors.push({ step: 'manifest', message: err.message });
      console.error('❌ No se pudo guardar el manifiesto diario de Adidas:', err.message);
    }

    try {
      console.log('💾 Sincronizando ofertas, historial y observaciones en Cloudflare D1...');
      await persistScan(results.stores.adidas, {
        scanRunId,
        provider: 'Adidas',
        market: 'US',
        scanStatus: results.scan?.blocked || adidasDeals.meta?.error || adidasDeals.meta?.failures?.length
          ? 'fallida'
          : 'completada',
        scanDetails: results.scan,
      });
      console.log(`✨ D1 actualizado para la corrida ${scanRunId}.`);
      if (results.manifestPath) {
        try {
          results.reconciliation = await reconcileManifest(results.manifestPath, { expectedScanRunId: scanRunId });
          console.log(`🔎 Manifiesto conciliado: ${results.reconciliation.compared} promociones; ${results.reconciliation.repaired} observaciones reparadas.`);
        } catch (err) {
          results.errors.push({ step: 'adidas-reconciliation', message: err.message });
          console.error('❌ No se pudo conciliar el manifiesto con D1:', err.message);
        }
      }
    } catch (err) {
      results.errors.push({ step: 'database', message: err.message });
      console.error('❌ No se pudo sincronizar Adidas con D1:', err.message);
    }

  } catch (err) {
    results.errors.push({
      step: 'adidas-scan',
      message: err.message,
      url: err.url ?? null,
      response: err.response ?? null,
      cause: err.cause?.message ?? null,
    });
    console.error('❌ Error en Adidas Hunter:', err.message);
  }

  // Resumen visual de las mejores ofertas
  const allDeals = (results.stores.adidas || []);
  if (allDeals.length > 0) {
    console.log('\n🔥 TOP MEJORES OFERTAS ENCONTRADAS:');
    console.table(
      allDeals.slice(0, 8).map(d => ({
        Tienda: d.brand,
        Producto: d.title.substring(0, 26),
        'USA $': `$${d.salePriceUsd}`,
        'Desc.': `-${d.discountPercentage}%`,
        'Total CRC': `₡${d.totalCrcEstimado.toLocaleString('es-CR')}`,
        Tallas: d.sizes.slice(0, 5).join(',') + (d.sizes.length > 5 ? '...' : ''),
      }))
    );
  }

  try {
    results.failureLogPath = await logFailure({
      scanRunId,
      startedAt: results.timestamp,
      failures: results.errors.map((error) => ({
        hunter: error.hunter || (error.step?.startsWith('adidas') ? 'Adidas' : 'Sale Hunter'),
        stage: error.step,
        ...error,
      })),
    });
    if (results.failureLogPath) {
      console.error(`📝 Log de error guardado en: ${results.failureLogPath}`);
    }
  } catch (err) {
    results.errors.push({ step: 'failure-log', message: err.message });
    console.error('❌ No se pudo guardar el log de error:', err.message);
  }

  return results;
}

const API_STORES = Object.freeze({
  'old-navy': {
    provider: 'Old-Navy',
    hunt: huntOldNavyDeals,
    huntDependency: 'huntOldNavyDeals',
    export: exportOldNavyDailyPromos,
    exportDependency: 'exportOldNavyManifest',
    buildOptions: (options) => ({
      minDiscount: options.minDiscount ?? 5, maxPages: options.oldNavyMaxPages ?? 30,
      quotas: options.oldNavyQuotas,
    }),
    extraManifestOptions: (options) => ({ quotas: options.oldNavyQuotas }),
  },
  nike: {
    provider: 'Nike',
    hunt: huntNikeDeals,
    huntDependency: 'huntNikeDeals',
    export: exportNikeDailyPromos,
    exportDependency: 'exportNikeManifest',
    buildOptions: (options) => ({
      minDiscount: options.minDiscount ?? 10, maxPages: options.nikeMaxPages ?? 4,
      maxSizeChecks: options.nikeMaxSizeChecks ?? 30, collections: options.nikeCollections,
    }),
    extraManifestOptions: () => ({}),
  },
  'new-balance': {
    provider: 'New-Balance',
    hunt: huntNewBalanceDeals,
    huntDependency: 'huntNewBalanceDeals',
    export: exportNewBalanceDailyPromos,
    exportDependency: 'exportNewBalanceManifest',
    buildOptions: (options) => ({
      minDiscount: options.minDiscount ?? 5, maxPages: options.newBalanceMaxPages ?? 10,
      quotas: options.newBalanceQuotas, delayMs: options.newBalanceDelayMs ?? 1000,
      incluirGifts: options.newBalanceIncluirGifts === true,
    }),
    extraManifestOptions: (options) => ({ quotas: options.newBalanceQuotas }),
  },
  'simon-coach': {
    provider: 'Simon-Coach',
    hunt: huntCoachDeals,
    huntDependency: 'huntCoachDeals',
    export: exportCoachDailyPromos,
    exportDependency: 'exportCoachManifest',
    buildOptions: (options) => ({
      minDiscount: options.minDiscount ?? 10, maxPages: options.coachMaxPages ?? 20,
    }),
    extraManifestOptions: (options) => ({ quotas: options.coachQuotas }),
  },
  'simon-aeropostale': {
    provider: 'Simon-Aeropostale',
    hunt: huntAeropostaleDeals,
    huntDependency: 'huntAeropostaleDeals',
    export: exportAeropostaleDailyPromos,
    exportDependency: 'exportAeropostaleManifest',
    buildOptions: (options) => ({
      minDiscount: options.minDiscount ?? 10, maxPages: options.aeroMaxPages ?? 20,
    }),
    extraManifestOptions: (options) => ({ quotas: options.aeroQuotas }),
  },
  'simon-fossil': {
    provider: 'Simon-Fossil',
    hunt: huntFossilDeals,
    huntDependency: 'huntFossilDeals',
    export: exportFossilDailyPromos,
    exportDependency: 'exportFossilManifest',
    buildOptions: (options) => ({
      minDiscount: options.minDiscount ?? 10, maxPages: options.fossilMaxPages ?? 20,
    }),
    extraManifestOptions: (options) => ({ quotas: options.fossilQuotas }),
  },
  'simon-michael-kors': {
    provider: 'Simon-Michael-Kors',
    hunt: huntMichaelKorsDeals,
    huntDependency: 'huntMichaelKorsDeals',
    export: exportMichaelKorsDailyPromos,
    exportDependency: 'exportMichaelKorsManifest',
    buildOptions: (options) => ({
      minDiscount: options.minDiscount ?? 10, maxPages: options.mkMaxPages ?? 20,
    }),
    extraManifestOptions: (options) => ({ quotas: options.mkQuotas }),
  },
  'simon-guess': {
    provider: 'Simon-Guess',
    hunt: huntGuessDeals,
    huntDependency: 'huntGuessDeals',
    export: exportGuessDailyPromos,
    exportDependency: 'exportGuessManifest',
    buildOptions: (options) => ({
      // Guess tiene inventario de sala muy limitado: 5% recupera ofertas que el 10% descarta.
      minDiscount: options.minDiscount ?? 5, maxPages: options.guessMaxPages ?? 25,
    }),
    extraManifestOptions: (options) => ({ quotas: options.guessQuotas }),
  },
  'simon-puma': {
    provider: 'Simon-Puma',
    hunt: huntPumaDeals,
    huntDependency: 'huntPumaDeals',
    export: exportPumaDailyPromos,
    exportDependency: 'exportPumaManifest',
    buildOptions: (options) => ({
      minDiscount: options.minDiscount ?? 5, maxPages: options.pumaMaxPages ?? 20,
    }),
    extraManifestOptions: (options) => ({ quotas: options.pumaQuotas }),
  },
});

async function runApiHunter(store, options = {}, dependencies = {}) {
  const definition = API_STORES[store];
  if (!definition) throw new TypeError(`Tienda API desconocida: ${store}.`);
  const { provider } = definition;
  const isNike = store === 'nike';
  const getSettings = dependencies.getSettings ?? getOperationalSettings;
  const huntDeals = dependencies[definition.huntDependency] ?? definition.hunt;
  const exportManifest = dependencies[definition.exportDependency] ?? definition.export;
  const persistScan = dependencies.persistScan ?? syncHuntedDeals;
  const reconcileManifest = dependencies.reconcileManifest ?? reconcilePromoManifest;
  const logFailure = dependencies.logFailure ?? writeFailureLog;
  const scanRunId = randomUUID();
  const results = { timestamp: new Date().toISOString(), scanRunId, errors: [], stores: {} };
  try {
    const config = await getSettings();
    const deals = await huntDeals(definition.buildOptions(options));
    const meta = deals.meta ?? {};
    results.scan = {
      provider, blocked: meta.blocked === true, blockedStatus: meta.blockedStatus ?? null,
      challengeDetected: meta.challengeDetected === true, pagesScanned: meta.pagesScanned ?? 0,
      sizesChecked: meta.sizesChecked ?? 0, error: meta.error ?? null, failures: meta.failures ?? [],
      ...(!isNike ? {
        sizeWarnings: meta.sizeWarnings ?? [],
        ...(meta.priceWarnings?.length ? { priceWarnings: meta.priceWarnings } : {}),
        ...(meta.imageWarnings?.length ? { imageWarnings: meta.imageWarnings } : {}),
      } : {}),
    };
    for (const failure of meta.failures ?? []) {
      results.errors.push({ step: `${store}-${failure.stage}`, hunter: provider, ...failure });
    }
    if (meta.error && !meta.failures?.length) {
      results.errors.push({ step: `${store}-scan`, hunter: provider, message: meta.error });
    }
    results.stores[store] = deals.map((deal) => ({
      ...deal, totalCrcEstimado: calculatePriceCRC(deal.salePriceUsd, config),
    }));
    try {
      results.manifestPath = await exportManifest(results.stores[store], {
        scanRunId, scanMeta: meta, ...definition.extraManifestOptions(options),
      });
      console.log(`🖼️ Manifiesto ${provider}: ${results.manifestPath}`);
    } catch (error) {
      results.errors.push({ step: `${store}-manifest`, hunter: provider, message: error.message });
      console.error(`❌ No se pudo guardar el manifiesto ${provider}:`, error.message);
    }
    if ((store === 'old-navy' || store === 'new-balance') && (meta.blocked || meta.error || meta.failures?.length)) {
      console.error(`❌ ${provider}: escaneo incompleto; no se sincroniza ni concilia D1.`);
    } else try {
      await persistScan(results.stores[store], {
        scanRunId, provider, market: 'US',
        scanStatus: meta.blocked || meta.error || meta.failures?.length ? 'fallida' : 'completada',
        scanDetails: results.scan,
      });
      if (results.manifestPath) {
        try {
          results.reconciliation = await reconcileManifest(results.manifestPath, { expectedScanRunId: scanRunId });
        } catch (error) {
          results.errors.push({ step: `${store}-reconciliation`, hunter: provider, message: error.message });
          console.error(`❌ No se pudo conciliar ${provider}:`, error.message);
        }
      }
    } catch (error) {
      results.errors.push({ step: `${store}-database`, hunter: provider, message: error.message });
      console.error(`❌ No se pudo sincronizar ${provider} con D1:`, error.message);
    }
    console.log(`${provider}: ${deals.length} ofertas; ${meta.sizesChecked ?? 0} con tallas verificadas.`);
  } catch (error) {
    results.errors.push({ step: `${store}-scan`, hunter: provider, message: error.message });
    console.error(`❌ Error en ${provider} Hunter:`, error.message);
  }
  try {
    results.failureLogPath = await logFailure({
      scanRunId, startedAt: results.timestamp,
      failures: results.errors.map((error) => ({ ...error, stage: error.step })),
    });
    if (results.failureLogPath) console.error(`📝 Log de ${provider}: ${results.failureLogPath}`);
  } catch (error) {
    results.errors.push({ step: `${store}-failure-log`, hunter: provider, message: error.message });
    console.error(`❌ No se pudo guardar el log de ${provider}:`, error.message);
  }
  return results;
}

const STORE_KEYS = Object.freeze([
  'all', 'adidas', 'nike', 'old-navy', 'new-balance',
  'simon-coach', 'simon-aeropostale', 'simon-fossil', 'simon-michael-kors', 'simon-guess', 'simon-puma',
]);
// Nombres cortos anteriores a la normalizacion; siguen aceptandose.
const STORE_ALIASES = Object.freeze({
  coach: 'simon-coach',
  simon: 'simon-coach',
  aero: 'simon-aeropostale',
  fossil: 'simon-fossil',
  mk: 'simon-michael-kors',
  guess: 'simon-guess',
  gf: 'simon-guess',
  puma: 'simon-puma',
  nb: 'new-balance',
  newbalance: 'new-balance',
  joes: 'new-balance',
  jnbo: 'new-balance',
  // Nombre anterior de Guess, cuando se llamaba Simon-Guess-Factory.
  'simon-guess-factory': 'simon-guess',
});
const STORE_ALIAS_HINT = 'coach/simon, aero, fossil, mk, guess/gf, puma, nb/newbalance/joes/jnbo siguen aceptandose como alias';

function invalidStoreMessage() {
  return 'Tienda inválida: use all, adidas, nike, old-navy, new-balance, simon-coach, simon-aeropostale, simon-fossil, '
    + `simon-michael-kors, simon-guess o simon-puma (${STORE_ALIAS_HINT}).`;
}

function normalizeStore(value) {
  const key = String(value ?? 'all').trim().toLowerCase();
  return STORE_ALIASES[key] ?? key;
}

export async function runSaleHunter(options = {}, dependencies = {}) {
  const store = normalizeStore(options.store);
  if (!STORE_KEYS.includes(store)) throw new TypeError(invalidStoreMessage());
  if (options.oldNavyQuotas !== undefined) {
    if (store !== 'old-navy') throw new TypeError('Las cuotas de Old Navy requieren --store=old-navy.');
    resolveOldNavyQuotas(options.oldNavyQuotas);
  }
  if (options.coachQuotas !== undefined) {
    if (store !== 'simon-coach') throw new TypeError('Las cuotas de Coach requieren --store=simon-coach.');
    resolveCoachQuotas(options.coachQuotas);
  }
  if (options.aeroQuotas !== undefined) {
    if (store !== 'simon-aeropostale') {
      throw new TypeError('Las cuotas de Aeropostale requieren --store=simon-aeropostale.');
    }
    resolveAeroQuotas(options.aeroQuotas);
  }
  if (options.fossilQuotas !== undefined) {
    if (store !== 'simon-fossil') throw new TypeError('Las cuotas de Fossil requieren --store=simon-fossil.');
    resolveFossilQuotas(options.fossilQuotas);
  }
  if (options.mkQuotas !== undefined) {
    if (store !== 'simon-michael-kors') {
      throw new TypeError('Las cuotas de Michael Kors requieren --store=simon-michael-kors.');
    }
    resolveMichaelKorsQuotas(options.mkQuotas);
  }
  if (options.guessQuotas !== undefined) {
    if (store !== 'simon-guess') {
      throw new TypeError('Las cuotas de Guess requieren --store=simon-guess.');
    }
    resolveGuessQuotas(options.guessQuotas);
  }
  if (options.pumaQuotas !== undefined) {
    if (store !== 'simon-puma') throw new TypeError('Las cuotas de Puma requieren --store=simon-puma.');
    resolvePumaQuotas(options.pumaQuotas);
  }
  if (options.newBalanceQuotas !== undefined) {
    if (store !== 'new-balance') {
      throw new TypeError('Las cuotas de New Balance requieren --store=new-balance.');
    }
    resolveNewBalanceQuotas(options.newBalanceQuotas);
  }
  const runs = {};
  const runStore = async (name, runner) => {
    try {
      return await runner(options, dependencies);
    } catch (error) {
      console.error(`❌ Falló ${name}:`, error.message);
      const failed = {
        timestamp: new Date().toISOString(), scanRunId: randomUUID(), stores: {},
        errors: [{ step: `${name}-unexpected`, hunter: name, message: error.message }],
      };
      try {
        failed.failureLogPath = await (dependencies.logFailure ?? writeFailureLog)({
          scanRunId: failed.scanRunId,
          startedAt: failed.timestamp,
          failures: [{ hunter: name, stage: 'unexpected', message: error.message }],
        });
      } catch (logError) {
        failed.errors.push({ step: `${name}-failure-log`, hunter: name, message: logError.message });
        console.error(`❌ No se pudo guardar el log de ${name}:`, logError.message);
      }
      return failed;
    }
  };
  if (store === 'all' || store === 'adidas') runs.adidas = await runStore('adidas', runAdidasHunter);
  if (store === 'all' || store === 'nike') runs.nike = await runStore('nike', (opts, deps) => runApiHunter('nike', opts, deps));
  if (store === 'all' || store === 'old-navy') runs['old-navy'] = await runStore('old-navy', (opts, deps) => runApiHunter('old-navy', opts, deps));
  if (store === 'all' || store === 'new-balance') runs['new-balance'] = await runStore('new-balance', (opts, deps) => runApiHunter('new-balance', opts, deps));
  if (store === 'simon-coach') runs['simon-coach'] = await runStore('simon-coach', (opts, deps) => runApiHunter('simon-coach', opts, deps));
  if (store === 'simon-aeropostale') runs['simon-aeropostale'] = await runStore('simon-aeropostale', (opts, deps) => runApiHunter('simon-aeropostale', opts, deps));
  if (store === 'simon-fossil') runs['simon-fossil'] = await runStore('simon-fossil', (opts, deps) => runApiHunter('simon-fossil', opts, deps));
  if (store === 'simon-michael-kors') runs['simon-michael-kors'] = await runStore('simon-michael-kors', (opts, deps) => runApiHunter('simon-michael-kors', opts, deps));
  if (store === 'simon-guess') runs['simon-guess'] = await runStore('simon-guess', (opts, deps) => runApiHunter('simon-guess', opts, deps));
  if (store === 'simon-puma') runs['simon-puma'] = await runStore('simon-puma', (opts, deps) => runApiHunter('simon-puma', opts, deps));
  if (store !== 'all') return runs[store];
  return {
    timestamp: runs.adidas.timestamp,
    scanRunId: runs.adidas.scanRunId,
    scan: runs.adidas.scan,
    manifestPath: runs.adidas.manifestPath,
    stores: { ...runs.adidas.stores, ...runs.nike.stores, ...runs['old-navy'].stores, ...runs['new-balance'].stores },
    errors: [...runs.adidas.errors, ...runs.nike.errors, ...runs['old-navy'].errors, ...runs['new-balance'].errors],
    runs,
  };
}

function parseArguments(args) {
  const options = {};
  for (const arg of args) {
    const [key, value, ...extra] = arg.split('=');
    if (extra.length || !value) throw new TypeError(`Opción inválida: ${arg}`);
    if (key === '--store') {
      const normalized = normalizeStore(value);
      if (!STORE_KEYS.includes(normalized)) throw new TypeError(invalidStoreMessage());
      options.store = normalized;
    } else if (key === '--old-navy-cuotas' && options.oldNavyQuotas === undefined) {
      options.oldNavyQuotas = parseOldNavyQuotas(value);
    } else if (key === '--old-navy-pages' && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100) {
      options.oldNavyMaxPages = Number(value);
    } else if (key === '--new-balance-cuotas' && options.newBalanceQuotas === undefined) {
      options.newBalanceQuotas = parseNewBalanceQuotas(value);
    } else if (key === '--new-balance-pages' && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100) {
      options.newBalanceMaxPages = Number(value);
    } else if (key === '--new-balance-delay' && /^\d+$/.test(value) && Number(value) >= 0 && Number(value) <= 60000) {
      options.newBalanceDelayMs = Number(value);
    } else if (key === '--new-balance-gifts' && ['0', '1', 'true', 'false'].includes(value)) {
      options.newBalanceIncluirGifts = value === '1' || value === 'true';
    } else if (key === '--coach-cuotas' && options.coachQuotas === undefined) {
      options.coachQuotas = parseCoachQuotas(value);
    } else if (key === '--simon-cuotas' && options.coachQuotas === undefined) {
      options.coachQuotas = parseCoachQuotas(value);
    } else if (key === '--aero-cuotas' && options.aeroQuotas === undefined) {
      options.aeroQuotas = parseAeroQuotas(value);
    } else if (key === '--fossil-cuotas' && options.fossilQuotas === undefined) {
      options.fossilQuotas = parseFossilQuotas(value);
    } else if (key === '--mk-cuotas' && options.mkQuotas === undefined) {
      options.mkQuotas = parseMichaelKorsQuotas(value);
    } else if (key === '--guess-cuotas' && options.guessQuotas === undefined) {
      options.guessQuotas = parseGuessQuotas(value);
    } else if (key === '--puma-cuotas' && options.pumaQuotas === undefined) {
      options.pumaQuotas = parsePumaQuotas(value);
    } else if (key === '--puma-pages' && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100) {
      options.pumaMaxPages = Number(value);
    } else if (key === '--aero-pages' && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100) {
      options.aeroMaxPages = Number(value);
    } else if (key === '--guess-pages' && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100) {
      options.guessMaxPages = Number(value);
    } else if (key === '--fossil-pages' && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100) {
      options.fossilMaxPages = Number(value);
    } else if (key === '--mk-pages' && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100) {
      options.mkMaxPages = Number(value);
    } else if (key === '--coach-pages' && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100) {
      options.coachMaxPages = Number(value);
    } else if (key === '--simon-pages' && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100) {
      options.coachMaxPages = Number(value);
    } else if (key === '--nike-pages' && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100) {
      options.nikeMaxPages = Number(value);
    } else if (key === '--nike-size-checks' && /^\d+$/.test(value) && Number(value) <= 1000) {
      options.nikeMaxSizeChecks = Number(value);
    } else if (key === '--nike-collections') {
      options.nikeCollections = value.split(',');
      if (new Set(options.nikeCollections).size !== options.nikeCollections.length ||
          options.nikeCollections.some((name) => !NIKE_COLLECTION_NAMES.includes(name))) {
        throw new TypeError(`Colecciones Nike inválidas: ${value}`);
      }
    } else if (key === '--min-discount' && /^\d+(?:\.\d+)?$/.test(value) && Number(value) <= 100) {
      options.minDiscount = Number(value);
    } else throw new TypeError(`Opción inválida: ${arg}`);
  }
  return options;
}

// Ejecución directa si se llama con `node index.js`
if (process.argv[1]?.endsWith('index.js')) {
  Promise.resolve().then(() => runSaleHunter(parseArguments(process.argv.slice(2))))
    .then((results) => {
      if (results.errors.length > 0) process.exitCode = 1;
    })
    .catch((err) => {
      console.error('❌ Error ejecutando Sale Hunter:', err.message);
      process.exitCode = 1;
    });
}
