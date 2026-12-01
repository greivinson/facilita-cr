import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { processImageManifest } from './index.js';
import { createImageRegistry } from './registry.js';
import { createArtworkRenderer, generateArtworks, loadArtworkSettings } from './artwork.js';
import { ensureDailyExchangeRate } from '../shared/exchange-rate.js';
import { costaRicaDate } from '../shared/date.js';

const DEFAULT_ROOT = 'C:\\Users\\angec\\OneDrive\\Documents\\Facilita-CR';

export async function processDailyImages({
  rootDirectory = process.env.FACILITA_EXPORT_DIR || DEFAULT_ROOT,
  date = new Date(),
  format = 'jpg',
  refresh = false,
  registry,
  processManifest = processImageManifest,
  ensureExchange = ensureDailyExchangeRate,
  loadSettings = loadArtworkSettings,
  createRenderer = createArtworkRenderer,
  generate = generateArtworks,
} = {}) {
  if (!['jpg', 'png'].includes(format)) throw new Error('El formato debe ser jpg o png.');
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) throw new Error('La fecha no es válida.');

  const root = path.resolve(rootDirectory);
  const dateStamp = costaRicaDate(date);
  const entries = await readdir(root, { withFileTypes: true });
  const imageRegistry = registry || createImageRegistry(root, { refresh });
  const results = [];
  const errors = [];
  const manifests = [];
  for (const entry of entries.filter((item) => item.isDirectory())) {
    const manifestPath = path.join(root, entry.name, dateStamp, 'promos.json');
    let info;
    try {
      info = await stat(manifestPath);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      errors.push({ hunter: entry.name, message: error.message });
      continue;
    }
    if (!info.isFile()) {
      errors.push({ hunter: entry.name, message: `El manifiesto no es un archivo: ${manifestPath}` });
      continue;
    }
    manifests.push({ hunter: entry.name, manifestPath });
  }
  if (!manifests.length && !errors.length) {
    throw new Error(`No se encontraron manifiestos para ${dateStamp} en ${root}.`);
  }
  if (!manifests.length) return { date: dateStamp, results, errors };
  const artworkSettings = await loadSettings(root);
  const exchange = await ensureExchange({ now: date });
  const renderer = await createRenderer();
  try {
    for (const { hunter, manifestPath } of manifests) {
      try {
        const images = await processManifest(manifestPath, { format, registry: imageRegistry, refresh });
        const artworks = await generate({
          rootDirectory: root, manifestPath, imageResults: images.results, exchange, artworkSettings, renderer,
        });
        results.push({ hunter, manifestPath, images, artworks });
      } catch (error) {
        errors.push({ hunter, message: error.message });
      }
    }
  } finally {
    await renderer.close();
  }
  return { date: dateStamp, results, errors };
}

async function main(args) {
  const refresh = args.includes('--refresh');
  const positional = args.filter((arg) => arg !== '--refresh');
  const [rootDirectory, format = 'jpg'] = positional;
  if (positional.length > 2) throw new Error('Uso: npm run daily -- [carpeta-raiz] [jpg|png] [--refresh]');
  const outcome = await processDailyImages({ rootDirectory, format, refresh });
  for (const result of outcome.results) {
    console.log(`${result.hunter}: ${result.artworks.results.length} diseños; reporte: ${result.artworks.reportPath}`);
    console.log(`Reporte de originales: ${result.images.reportPath}`);
    if (result.images.failed || result.images.incompleteScan || result.artworks.failed) process.exitCode = 1;
  }
  for (const error of outcome.errors) {
    console.error(`❌ ${error.hunter}: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`No se pudo procesar el día: ${error.message}`);
    process.exitCode = 1;
  });
}
