import { costaRicaDate } from './date.js';
import { executeSql, recordDailyExchangeRate } from './d1.js';

const SOURCE = 'Hacienda CR';
const ENDPOINT = 'https://api.hacienda.go.cr/indicadores/tc/dolar';

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export async function ensureDailyExchangeRate({
  now = new Date(),
  query = executeSql,
  fetchImpl = globalThis.fetch,
  record = recordDailyExchangeRate,
} = {}) {
  const today = costaRicaDate(now);
  const keys = ['tipo_cambio_crc', 'tipo_cambio_ultima_fecha', 'tipo_cambio_fecha_fuente', 'tipo_cambio_fuente'];
  const rows = await query([
    `SELECT clave, valor,`,
    `(SELECT tipo_cambio_crc FROM tipo_cambio_diario WHERE fecha='${today}') AS diario_valor,`,
    `(SELECT fecha_fuente FROM tipo_cambio_diario WHERE fecha='${today}') AS diario_fecha_fuente,`,
    `(SELECT fuente FROM tipo_cambio_diario WHERE fecha='${today}') AS diario_fuente`,
    `FROM configuracion WHERE clave IN (${keys.map((key) => `'${key}'`).join(', ')})`,
  ].join(' '));
  const values = new Map(rows.map(({ clave, valor }) => [clave, valor]));
  const savedRate = Number(values.get('tipo_cambio_crc'));
  const sourceDate = values.get('tipo_cambio_fecha_fuente');
  if (
    values.get('tipo_cambio_ultima_fecha') === today && values.get('tipo_cambio_fuente') === SOURCE &&
    validDate(sourceDate) && sourceDate <= today && Number.isFinite(savedRate) && savedRate > 0 &&
    rows[0]?.diario_valor === savedRate && rows[0]?.diario_fecha_fuente === sourceDate &&
    rows[0]?.diario_fuente === SOURCE
  ) {
    if (sourceDate < today) console.warn(`⚠️ Hacienda publicó la última cotización el ${sourceDate}.`);
    return { config: { tipo_cambio_crc: savedRate }, fechaConsulta: today, fechaFuente: sourceDate, fuente: SOURCE };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  let data;
  try {
    const response = await fetchImpl(ENDPOINT, { signal: controller.signal, headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`Hacienda respondió HTTP ${response.status}.`);
    data = await response.json();
  } catch (error) {
    throw new Error(`No se pudo actualizar el tipo de cambio de Hacienda: ${error.message}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
  const rate = data?.venta?.valor;
  const date = data?.venta?.fecha;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || !validDate(date) || date > today) {
    throw new Error('Hacienda devolvió una cotización de venta inválida o futura.');
  }
  if (date < today) console.warn(`⚠️ Hacienda publicó la última cotización el ${date}.`);
  await record(rate, SOURCE, { fechaConsulta: today, fechaFuente: date });
  return { config: { tipo_cambio_crc: rate }, fechaConsulta: today, fechaFuente: date, fuente: SOURCE };
}
