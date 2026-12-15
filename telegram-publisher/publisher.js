import { open, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { readIndex, writeIndex } from '../image-job/local-store.js';
import { sha256 } from './selection.js';

const STATE_FILE = '.facilita-telegram-publisher.json';
const LOCK_FILE = '.facilita-telegram-publisher.lock';
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function verifiedBytes(item) {
  const bytes = await readFile(item.filePath);
  if (sha256(bytes) !== item.sha256 || bytes.length > MAX_PHOTO_BYTES ||
      !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    throw new Error(`${item.provider}: imagen alterada, no PNG o mayor a 10 MiB: ${item.productId}.`);
  }
  return bytes;
}

export function credentials(env = process.env) {
  const token = env.TELEGRAM_PUBLISHER_BOT_TOKEN?.trim();
  const rawChatIds = env.TELEGRAM_PUBLISHER_CHAT_ID?.trim();
  if (!token && !rawChatIds) return null;
  const chatIds = (rawChatIds || '').split(',').map((id) => id.trim());
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token) ||
      chatIds.some((id) => !/^[1-9]\d*$/.test(id)) ||
      new Set(chatIds).size !== chatIds.length) {
    throw new Error('Configura un token válido e IDs de chats privados distintos, separados por comas.');
  }
  return { token, chatIds, botId: token.split(':', 1)[0] };
}

export const stateKey = (auth, item) => sha256(JSON.stringify([auth.botId, auth.chatId, item.fingerprint]));
const chatAuth = (auth, index) => ({ token: auth.token, botId: auth.botId, chatId: auth.chatIds[index] });

export async function readState(root) {
  const entries = await readIndex(path.join(root, STATE_FILE));
  for (const [key, entry] of Object.entries(entries)) {
    if (!/^[a-f0-9]{64}$/.test(key) || !entry ||
        !['pending', 'uncertain', 'sent', 'failed'].includes(entry.status)) {
      throw new Error('El registro de envíos es inválido; no se enviarán imágenes.');
    }
  }
  return entries;
}

export function buildBatch(items, auth, state, resend = false) {
  const destinations = auth ? auth.chatIds.map((_, index) => index) : [null];
  return destinations.flatMap((chatIndex) => items.map((item) => {
    const prior = auth ? state[stateKey(chatAuth(auth, chatIndex), item)] : null;
    const delivery = !auth ? 'sin configurar' :
      prior?.status === 'pending' || prior?.status === 'uncertain' ? 'incierto' :
      prior?.status === 'sent' && !resend ? 'enviado' : 'por enviar';
    return { ...item, chatIndex, delivery };
  }));
}

export function approvalCode(date, batch, auth, resend, state = {}) {
  if (!auth) return null;
  return sha256(JSON.stringify({
    date, bot: auth.botId, chats: auth.chatIds.map((id) => sha256(id)), resend,
    uncertain: uncertainEntries(auth, state).map(({ key, chatIndex }) => [chatIndex, key]).sort(),
    items: batch.map(({ chatIndex, provider, productId, title, filePath, fingerprint, sha256: hash, delivery }) =>
      [chatIndex, provider, productId, title, filePath, fingerprint, hash, delivery]),
  }));
}

export function uncertainEntries(auth, state) {
  if (!auth) throw new Error('Configura el bot y los chats para consultar envíos inciertos.');
  return Object.entries(state).flatMap(([key, entry]) => {
    if (!['pending', 'uncertain'].includes(entry.status)) return [];
    const chatIndex = auth.chatIds.findIndex((_, index) => stateKey(chatAuth(auth, index), entry) === key);
    return chatIndex < 0 ? [] : [{ key, chatIndex, entry }];
  });
}

async function withLock(root, operation) {
  const lockPath = path.join(root, LOCK_FILE);
  let lock;
  try {
    lock = await open(lockPath, 'wx');
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Otra ejecución tiene el bloqueo ${lockPath}; consulta la documentación antes de retirarlo.`);
    throw error;
  }
  try {
    await lock.writeFile(`${process.pid}\n`, 'utf8');
    return await operation();
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}

export async function resolveUncertain({ root, auth, key, resolution }) {
  if (!auth || !/^[a-f0-9]{64}$/.test(key) || !['sent', 'not-sent'].includes(resolution)) {
    throw new Error('Indica credenciales, clave de envío y resolución sent o not-sent válidas.');
  }
  return withLock(root, async () => {
    const state = await readState(root);
    const entry = state[key];
    const chatIndex = entry && auth.chatIds.findIndex((_, index) => stateKey(chatAuth(auth, index), entry) === key);
    if (!entry || !['pending', 'uncertain'].includes(entry.status) || chatIndex < 0) {
      throw new Error('El envío incierto no existe para el bot y chats configurados.');
    }
    state[key] = resolution === 'sent'
      ? { ...entry, status: 'sent', error: undefined, previousSent: undefined, manuallyResolved: true }
      : entry.previousSent || { ...entry, status: 'failed', error: 'No recibido; confirmado manualmente.' };
    state[key].updatedAt = new Date().toISOString();
    await writeIndex(path.join(root, STATE_FILE), state);
    return { provider: entry.provider, productId: entry.productId, chatIndex };
  });
}

async function telegramPhoto(auth, bytes, fileName, { fetchImpl, wait }) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const form = new FormData();
    form.set('chat_id', auth.chatId);
    form.set('photo', new Blob([bytes], { type: 'image/png' }), fileName);
    let response;
    try {
      response = await fetchImpl(`https://api.telegram.org/bot${auth.token}/sendPhoto`, {
        method: 'POST', body: form, signal: AbortSignal.timeout(60000),
      });
    } catch {
      return { status: 'uncertain', error: 'Sin respuesta confirmada de Telegram.' };
    }
    let body;
    try {
      body = await response.json();
    } catch {
      return { status: 'uncertain', error: `Respuesta no interpretable de Telegram (HTTP ${response.status}).` };
    }
    if (response.ok && body?.ok === true && Number.isSafeInteger(body.result?.message_id)) {
      return { status: 'sent', messageId: body.result.message_id };
    }
    if (response.status === 429 && body?.ok === false) {
      const seconds = body.parameters?.retry_after;
      if (attempt < 3 && Number.isInteger(seconds) && seconds >= 0 && seconds <= 120) {
        await wait(seconds * 1000);
        continue;
      }
      return { status: 'failed', error: 'Límite de Telegram; reintenta más tarde.' };
    }
    if (response.status >= 400 && response.status < 500 && body?.ok === false) {
      return { status: 'failed', error: `Telegram rechazó la imagen (HTTP ${response.status}).` };
    }
    return { status: 'uncertain', error: `Respuesta no confirmada de Telegram (HTTP ${response.status}).` };
  }
  throw new Error('Se agotaron los intentos de envío.');
}

export async function publish({ root, date, items, auth, code, resend = false, fetchImpl = fetch, wait = sleep }) {
  if (!auth) throw new Error('Configura el bot y el chat antes de enviar.');
  return withLock(root, async () => {
    const state = await readState(root);
    const batch = buildBatch(items, auth, state, resend);
    if (approvalCode(date, batch, auth, resend, state) !== code) {
      throw new Error('El lote o su estado cambió; genera una nueva vista previa antes de enviar.');
    }
    const results = [];
    const blockedChats = [...new Set(uncertainEntries(auth, state).map((item) => item.chatIndex))];
    const pending = batch.filter((entry) => entry.delivery === 'por enviar' && !blockedChats.includes(entry.chatIndex));
    for (const item of pending) await verifiedBytes(item);
    for (const item of pending) {
      if (blockedChats.includes(item.chatIndex)) continue;
      const bytes = await verifiedBytes(item);
      const destination = chatAuth(auth, item.chatIndex);
      const key = stateKey(destination, item);
      const previousSent = state[key]?.status === 'sent' ? state[key] : undefined;
      state[key] = {
        status: 'pending', provider: item.provider, productId: item.productId,
        fingerprint: item.fingerprint, previousSent, updatedAt: new Date().toISOString(),
      };
      await writeIndex(path.join(root, STATE_FILE), state);
      const outcome = await telegramPhoto(destination, bytes, path.basename(item.filePath), { fetchImpl, wait });
      state[key] = outcome.status === 'failed' && previousSent
        ? { ...previousSent, lastError: outcome.error, updatedAt: new Date().toISOString() }
        : { ...state[key], ...outcome, previousSent: outcome.status === 'uncertain' ? previousSent : undefined, updatedAt: new Date().toISOString() };
      await writeIndex(path.join(root, STATE_FILE), state);
      results.push({ chatIndex: item.chatIndex, provider: item.provider, productId: item.productId, key, ...outcome });
      if (outcome.status !== 'sent') blockedChats.push(item.chatIndex);
      await wait(1100);
    }
    return { results, blockedChats };
  });
}
