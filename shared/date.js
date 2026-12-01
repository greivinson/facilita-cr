export function costaRicaDate(date = new Date()) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) throw new Error('Fecha inválida.');
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Costa_Rica', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function catalogDate(value) {
  if (!value) return null;
  const utc = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? `${value.replace(' ', 'T')}Z` : value;
  const date = new Date(utc);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function formatCatalogDate(value) {
  if (!value) return 'sin registro';
  const date = catalogDate(value);
  if (!date) return 'fecha inválida';
  return `${new Intl.DateTimeFormat('es-CR', {
    timeZone: 'America/Costa_Rica', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(date)} (Costa Rica)`;
}

export function catalogRefreshReminder(value, now = Date.now()) {
  const date = catalogDate(value);
  if (!date) return 'sin éxito registrado; revisar el catálogo';
  const days = (now - date.getTime()) / (24 * 60 * 60 * 1000);
  if (days >= 15) return 'supera 15 días; revisar el catálogo';
  if (days >= 8) return 'revisión recomendada (cada 8–15 días)';
  return '';
}

export function catalogAttemptRecent(value, now = Date.now()) {
  const date = catalogDate(value);
  return date !== null && now >= date.getTime() && now - date.getTime() < 8 * 24 * 60 * 60 * 1000;
}
