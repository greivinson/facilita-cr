import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_SESSION_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'session.json'
);

export class AdidasSessionConfigError extends Error {
  constructor(message, code, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = 'AdidasSessionConfigError';
    this.code = code;
  }
}

export async function loadAdidasSession(sessionPath = DEFAULT_SESSION_PATH) {
  let contents;
  try {
    contents = await readFile(sessionPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new AdidasSessionConfigError(
        'No se encontró sale-hunter/session.json; actualízalo antes de ejecutar el hunter.',
        'SESSION_CONFIG_MISSING',
        err
      );
    }
    throw new AdidasSessionConfigError(
      'No se pudo leer sale-hunter/session.json; revisa el archivo y vuelve a actualizarlo.',
      'SESSION_CONFIG_READ_ERROR',
      err
    );
  }

  let config;
  try {
    config = JSON.parse(contents);
  } catch (err) {
    throw new AdidasSessionConfigError(
      'sale-hunter/session.json no contiene JSON válido; actualízalo.',
      'SESSION_CONFIG_INVALID',
      err
    );
  }

  const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const buildId = typeof config?.buildId === 'string' ? config.buildId.trim() : config?.buildId;
  const hasBuildId = buildId !== undefined && buildId !== null && buildId !== '';
  if (
    !isRecord(config) ||
    !isRecord(config.headers) ||
    (hasBuildId && (
      typeof buildId !== 'string' ||
      !/^[a-zA-Z0-9_-]+$/.test(buildId)
    )) ||
    Object.values(config.headers).some((value) => typeof value !== 'string')
  ) {
    throw new AdidasSessionConfigError(
      'sale-hunter/session.json debe incluir un objeto "headers" con valores de texto y, si se especifica, un "buildId" válido; actualízalo.',
      'SESSION_CONFIG_INVALID'
    );
  }

  try {
    const headers = new Headers(config.headers);
    if (headers.has('cookie')) {
      throw new TypeError('Las cookies no están permitidas.');
    }
  } catch (err) {
    throw new AdidasSessionConfigError(
      `Las cabeceras de sale-hunter/session.json no son válidas: ${err.message}`,
      'SESSION_CONFIG_INVALID',
      err
    );
  }

  const session = {
    headers: { ...config.headers },
  };
  if (typeof buildId === 'string' && buildId) session.buildId = buildId;
  return session;
}
