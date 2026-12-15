import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { costaRicaDate } from '../shared/date.js';
import { selectArtworks } from './selection.js';
import { approvalCode, buildBatch, credentials, publish, readState, resolveUncertain, uncertainEntries } from './publisher.js';

const DEFAULT_ROOT = 'C:\\Users\\angec\\OneDrive\\Documents\\Facilita-CR';

function parseArgs(args) {
  const options = { root: process.env.FACILITA_EXPORT_DIR || DEFAULT_ROOT, date: costaRicaDate(), resend: false };
  const seen = new Set();
  for (const arg of args) {
    const [flag] = arg.split('=');
    if (seen.has(flag)) throw new Error(`Opción repetida: ${flag}.`);
    seen.add(flag);
    if (arg === '--resend') options.resend = true;
    else if (arg === '--list-uncertain') options.listUncertain = true;
    else if (arg.startsWith('--root=')) options.root = arg.slice(7);
    else if (arg.startsWith('--date=')) options.date = arg.slice(7);
    else if (arg.startsWith('--only=')) options.providers = arg.slice(7).split(',').map((value) => value.trim());
    else if (arg.startsWith('--send=')) options.code = arg.slice(7);
    else if (arg.startsWith('--resolve=')) options.resolve = arg.slice(10);
    else if (arg.startsWith('--resolution=')) options.resolution = arg.slice(13);
    else throw new Error(`Opción desconocida: ${arg}.`);
  }
  if (!options.root) throw new Error('--root requiere una ruta.');
  if (options.listUncertain) {
    if (options.resolve || options.resolution || options.providers || options.code || options.resend || seen.has('--date')) {
      throw new Error('Usa --list-uncertain sin opciones de lote.');
    }
  } else if (options.resolve || options.resolution) {
    if (!options.resolve || !options.resolution || options.providers || options.code || options.resend || seen.has('--date')) {
      throw new Error('Usa --resolve=CLAVE --resolution=sent|not-sent, sin opciones de lote.');
    }
  } else {
    if (!options.providers && process.env.TELEGRAM_PUBLISHER_PROVIDERS) {
      options.providers = process.env.TELEGRAM_PUBLISHER_PROVIDERS.split(',').map((value) => value.trim());
    }
    if (!options.providers || options.providers.some((name) => !name)) {
      throw new Error('Indica proveedores con --only=proveedor1,proveedor2 o TELEGRAM_PUBLISHER_PROVIDERS.');
    }
  }
  if (seen.has('--send') && !/^[a-f0-9]{64}$/.test(options.code || '')) throw new Error('--send requiere el código completo de la vista previa.');
  return options;
}

export async function main(args) {
  const options = parseArgs(args);
  const root = await realpath(options.root);
  const auth = credentials();
  if (options.listUncertain) {
    if (!auth) throw new Error('Configura el bot y el chat para consultar envíos inciertos.');
    const uncertain = uncertainEntries(auth, await readState(root));
    for (const { key, chatIndex, entry } of uncertain) console.log(`Chat ${chatIndex + 1} | ${entry.provider} | ${entry.productId} | ${key}`);
    console.log(`Envíos inciertos: ${uncertain.length}.`);
    return;
  }
  if (options.resolve) {
    const resolved = await resolveUncertain({ root, auth, key: options.resolve, resolution: options.resolution });
    console.log(`Resultado incierto resuelto: chat ${resolved.chatIndex + 1}, ${resolved.provider}, producto ${resolved.productId}.`);
    return;
  }
  const items = await selectArtworks({ rootDirectory: root, date: options.date, providers: options.providers });
  const state = auth ? await readState(root) : {};
  const batch = buildBatch(items, auth, state, options.resend);
  const code = approvalCode(options.date, batch, auth, options.resend, state);
  if (options.code) {
    const { results, blockedChats } = await publish({ root, date: options.date, items, auth, code: options.code, resend: options.resend });
    for (const result of results) {
      console.log(`Chat ${result.chatIndex + 1} | ${result.provider} | ${result.productId} | ${result.status}${result.error ? ` | ${result.error}` : ''}`);
      if (result.status === 'uncertain') console.error(`Clave para resolver: ${result.key}`);
    }
    for (const [chatIndex] of auth.chatIds.entries()) {
      const sent = results.filter((result) => result.chatIndex === chatIndex && result.status === 'sent').length;
      console.log(`Chat ${chatIndex + 1}: ${sent} confirmados${blockedChats.includes(chatIndex) ? '; detenido por fallo o incertidumbre' : ''}.`);
    }
    if (blockedChats.length) process.exitCode = 1;
    return;
  }
  console.log(`Vista previa: ${options.date}; ${items.length} diseños; ${auth ? auth.chatIds.length : 0} chats configurados.`);
  for (const item of batch) {
    console.log(`${auth ? `Chat ${item.chatIndex + 1} | ` : ''}${item.provider} | ${item.productId} | ${item.title} | ${item.delivery} | ${item.filePath}`);
  }
  if (!auth) console.log('Configura el bot y los chats para comprobar envíos anteriores y obtener un código de envío.');
  else {
    const uncertain = uncertainEntries(auth, state);
    for (const [chatIndex] of auth.chatIds.entries()) {
      const counts = Object.groupBy(batch.filter((item) => item.chatIndex === chatIndex), (item) => item.delivery);
      const blocked = uncertain.some((item) => item.chatIndex === chatIndex);
      console.log(`Chat ${chatIndex + 1}: pendientes ${counts['por enviar']?.length || 0}; enviados ${counts.enviado?.length || 0}; inciertos ${counts.incierto?.length || 0}${blocked ? '; bloqueado por incertidumbre' : ''}.`);
    }
    for (const { key, chatIndex, entry } of uncertain) {
      console.log(`Chat ${chatIndex + 1}: incierto ${entry.provider} | ${entry.productId} | clave ${key}`);
    }
    console.log(`Código de envío: ${code}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`No se pudo completar la operación: ${error.message}`);
    process.exitCode = 1;
  });
}
