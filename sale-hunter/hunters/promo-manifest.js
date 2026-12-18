import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { costaRicaDate } from '../../shared/date.js';
import { isShopifySimonProvider } from '../../shared/provider-brand.js';

export async function exportDailyPromos(deals, {
  provider,
  rootDirectory,
  date = new Date(),
  limit = 30,
  scanRunId = randomUUID(),
  scanMeta = deals.meta || {},
  categorySummary,
} = {}) {
  const outputDirectory = path.join(rootDirectory, provider.toLowerCase(), costaRicaDate(date));
  const outputFile = path.join(outputDirectory, 'promos.json');
  const isSimonFamily = isShopifySimonProvider(provider);
  const isOldNavy = provider === 'Old-Navy';
  const isNewBalance = provider === 'New-Balance';
  const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 30;
  const promos = deals.slice(0, safeLimit).map((deal) => ({
    id: deal.id,
    title: deal.title,
    category: deal.category,
    productUrl: deal.url,
    imageUrl: deal.image || null,
    originalPriceUsd: deal.originalPriceUsd,
    salePriceUsd: deal.salePriceUsd,
    discountPercentage: deal.discountPercentage,
    membersOnly: deal.membersOnly,
    sizes: deal.sizes,
    sizeVariants: deal.sizeVariants || [],
    sizesChecked: deal.sizesChecked,
    ...(deal.sizesChecked ? { sizesCheckedAt: deal.sizesCheckedAt, sizesSource: deal.sizesSource } : {}),
    ...(provider === 'Nike' && deal.badge ? { badge: deal.badge } : {}),
    ...(isOldNavy ? { categoryGroup: deal.categoryGroup, color: deal.color } : {}),
    ...(isNewBalance ? {
      categoryGroup: deal.categoryGroup, gender: deal.gender || null, color: deal.color,
      badge: deal.badge || '', promotions: Array.isArray(deal.promotions) ? deal.promotions : [],
    } : {}),
    ...(isSimonFamily ? {
      productId: deal.productId, productBrand: deal.productBrand, color: deal.color,
      ...(deal.categoryGroup ? { categoryGroup: deal.categoryGroup } : {}),
    } : {}),
  }));
  const scanStatus = {
    status: scanMeta.blocked
      ? scanMeta.challengeDetected ? 'verificacion_requerida' : 'bloqueada'
      : scanMeta.error || scanMeta.failures?.length
        ? 'incompleta'
        : 'completada',
    blockedStatus: scanMeta.blockedStatus ?? null,
    challengeDetected: scanMeta.challengeDetected ?? false,
    accessDenied: scanMeta.accessDenied ?? false,
    errorCode: scanMeta.errorCode ?? null,
    pagesScanned: scanMeta.pagesScanned ?? 0,
    sizesChecked: scanMeta.sizesChecked ?? 0,
    error: scanMeta.error ?? null,
    failures: scanMeta.failures ?? [],
    ...(isSimonFamily || isOldNavy || isNewBalance ? { sizeWarnings: scanMeta.sizeWarnings ?? [] } : {}),
    ...(isSimonFamily ? { priceWarnings: scanMeta.priceWarnings ?? [] } : {}),
    ...(isSimonFamily && scanMeta.imageWarnings ? { imageWarnings: scanMeta.imageWarnings } : {}),
    ...(isOldNavy || isNewBalance ? { ambiguousTypes: scanMeta.ambiguousTypes ?? {} } : {}),
    ...(isNewBalance ? {
      excludedKids: scanMeta.excludedKids ?? 0,
      excludedSports: scanMeta.excludedSports ?? 0,
      excludedSocks: scanMeta.excludedSocks ?? 0,
      excludedHeadwear: scanMeta.excludedHeadwear ?? 0,
      excludedUnderwear: scanMeta.excludedUnderwear ?? 0,
    } : {}),
  };
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(outputFile, `${JSON.stringify({
    manifestVersion: 1,
    scanRunId,
    generatedAt: date.toISOString(),
    provider,
    market: 'US',
    scanStatus,
    ...((isSimonFamily || isOldNavy || isNewBalance) && categorySummary ? { categorySummary } : {}),
    promos,
  }, null, 2)}\n`, 'utf8');
  return outputFile;
}
