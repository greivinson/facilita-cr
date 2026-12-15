import { createHash } from 'node:crypto';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { readIndex } from '../image-job/local-store.js';

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const safeName = (value) => String(value).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 60) || 'producto';
const hexHash = /^[a-f0-9]{64}$/;

export function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

async function json(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error(`No se pudo leer o interpretar ${file}: ${error.message}`, { cause: error });
  }
}

export async function selectArtworks({ rootDirectory, date, providers }) {
  if (!validDate(date)) throw new Error('La fecha debe ser válida y tener el formato YYYY-MM-DD.');
  if (!Array.isArray(providers) || !providers.length || providers.some((name) =>
    typeof name !== 'string' || !name.trim() || name !== path.basename(name) || name === '.' || name === '..')) {
    throw new Error('Indica nombres explícitos de carpetas de proveedores.');
  }
  const names = providers.map((name) => name.toLowerCase());
  if (new Set(names).size !== names.length) throw new Error('Hay proveedores repetidos.');
  const root = await realpath(rootDirectory);
  const folders = (await readdir(root, { withFileTypes: true })).filter((item) => item.isDirectory());
  const index = await readIndex(path.join(root, '.facilita-artworks.json'));
  const selections = [];
  const fingerprints = new Set();
  for (const requested of providers) {
    const matches = folders.filter((entry) => entry.name.toLowerCase() === requested.toLowerCase());
    if (matches.length !== 1) throw new Error(`Proveedor no encontrado o ambiguo: ${requested}.`);
    const provider = matches[0].name;
    const day = path.join(root, provider, date);
    const manifest = await json(path.join(day, 'promos.json'));
    if (manifest?.manifestVersion !== 1 || typeof manifest.scanRunId !== 'string' ||
        !manifest.scanRunId || !Array.isArray(manifest.promos) || manifest.scanStatus?.status !== 'completada') {
      throw new Error(`${provider}: manifiesto inválido o escaneo no completado.`);
    }
    const report = await json(path.join(day, `artwork-results-${safeName(manifest.scanRunId)}.json`));
    if (report?.scanRunId !== manifest.scanRunId || report.indexError || !Array.isArray(report.results) ||
        report.results.length !== manifest.promos.length) {
      throw new Error(`${provider}: el reporte no corresponde al manifiesto vigente.`);
    }
    const ids = new Set();
    const promoDirectory = await realpath(path.join(day, 'promocionales'));
    const realDay = await realpath(day);
    if (!isWithin(root, realDay) || !isWithin(realDay, promoDirectory)) {
      throw new Error(`${provider}: la carpeta promocionales está fuera de la raíz permitida.`);
    }
    for (const [position, promo] of manifest.promos.entries()) {
      const item = report.results[position];
      const id = String(promo?.id ?? '');
      if (!id || ids.has(id) || String(item?.productId ?? '') !== id) {
        throw new Error(`${provider}: producto inválido, repetido o distinto del reporte: ${id}.`);
      }
      ids.add(id);
      if (!['generada', 'reutilizada'].includes(item.status) || !hexHash.test(item.fingerprint || '') ||
          typeof item.filePath !== 'string' || !path.isAbsolute(item.filePath)) {
        throw new Error(`${provider}: diseño inválido o fallido para ${id}.`);
      }
      const entry = index[item.fingerprint];
      if (!entry || !hexHash.test(entry.sha256 || '')) throw new Error(`${provider}: falta la huella de ${id} en el índice.`);
      if (fingerprints.has(item.fingerprint)) throw new Error(`${provider}: diseño repetido para ${id}.`);
      fingerprints.add(item.fingerprint);
      const file = await realpath(item.filePath);
      if (!isWithin(promoDirectory, file) || path.extname(file).toLowerCase() !== '.png' ||
          !(await stat(file)).isFile()) {
        throw new Error(`${provider}: archivo promocional fuera de la carpeta o inválido para ${id}.`);
      }
      const bytes = await readFile(file);
      if (sha256(bytes) !== entry.sha256) throw new Error(`${provider}: la imagen de ${id} fue modificada.`);
      if (bytes.length > 10 * 1024 * 1024 || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
        throw new Error(`${provider}: imagen no PNG o mayor a 10 MiB: ${id}.`);
      }
      selections.push({
        provider, productId: id, title: String(promo.title || id), filePath: file,
        fingerprint: item.fingerprint, sha256: entry.sha256,
      });
    }
  }
  return selections;
}
