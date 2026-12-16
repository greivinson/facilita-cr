// ============================================================
// FacilitaCR — Cloudflare Worker + Telegram + D1 + Gemini AI
// Sistema de compras por encargo USA -> Costa Rica
// Cascada de modelos gratuitos aprobados en D1
// ============================================================

import {
  OPERATIONAL_CONFIG_KEYS,
  parseOperationalSetting,
  parseOperationalSettings,
} from "../../shared/config.js";
import {
  selectRankedFreeTextModels,
} from "../../shared/model-catalog.js";
import { createCascadeProviders, runProviderCascade } from "../../ai-fallback/provider-cascade.js";
import { deepSeekModelId } from "../../ai-fallback/providers/deepseek.js";
import { catalogAttemptRecent, catalogRefreshReminder, formatCatalogDate } from "../../shared/date.js";
import { helpMessage, parseHelpRequest } from "./help.js";
import { formatProducts, parseProductSearch, searchProducts } from "./product-search.js";

async function getAvailableCatalogModels(db) {
  const rows = await db
    .prepare(
      `SELECT * FROM cascada_modelos
       ORDER BY CASE provider WHEN 'google' THEN 1 WHEN 'groq' THEN 2 ELSE 3 END,
                priority_rank, model_id`
    )
    .all();
  return rows.results || [];
}

async function getModelCatalogStatus(db) {
  const rows = await db
    .prepare(
      `SELECT provider, status, last_attempt_at, last_success_at, model_count, error_code, error_message,
              ranking_status, ranker_provider, ranker_model_id, ranking_error
       FROM estado_catalogo_modelos_ia ORDER BY provider`
    )
    .all();
  return rows.results || [];
}

// ── Leer configuración de D1 ──────────────────────────────────────────────
async function getConfig(db) {
  const keys = OPERATIONAL_CONFIG_KEYS.map((key) => `'${key}'`).join(", ");
  const rows = await db
    .prepare(`SELECT clave, valor FROM configuracion WHERE clave IN (${keys})`)
    .all();
  return parseOperationalSettings(rows.results || []);
}

// ── Construir System Prompt dinámico ──────────────────────────────────────
function buildSystemPrompt(config) {
  const tc = config.tipo_cambio_crc;
  const flete = config.flete_libra_usd;
  const margen = config.margen_ganancia;
  const pesoDefault = config.peso_default_lbs;
  const margenPct = (margen * 100).toFixed(0);

  return `Eres el asistente inteligente de FacilitaCR, especializado en compras por encargo USA 🇺🇸 -> Costa Rica 🇨🇷.
Tu función es registrar pedidos, cotizar precios en colones (CRC) y gestionar clientes.

PARÁMETROS DEL NEGOCIO (D1):
- Tipo de Cambio: 1 USD = ${tc} CRC
- Flete USA -> CR: $${flete} USD por libra
- Margen Comercial: ${margenPct}% (${margen})
- Peso predeterminado: ${pesoDefault} lbs

CÁLCULO DEL TOTAL EN CRC:
  peso_libras = peso proporcionado o ${pesoDefault}
  costo_usd = precio_usd + (peso_libras × ${flete})
  total_crc = Math.round(costo_usd × (1 + ${margen}) × ${tc})

REGLAS:
- Responde SIEMPRE en español, directo, profesional y claro.
- Para NUEVO PEDIDO: solicita los datos faltantes (cliente, producto, tienda, talla, precio USD). Si no se indica el peso, usa ${pesoDefault} lbs.
- El tipo de cambio aplicado al pedido se toma de la configuración validada en D1; nunca lo incluyas ni lo solicites como dato de la acción.
- Si el usuario te pide actualizar tipo de cambio, flete, margen o peso predeterminado, ejecuta la acción "update_config".
- Si el usuario pregunta qué modelos hay disponibles, ejecuta "query_models". El catálogo se actualiza desde el proceso programado externo.
- Para ejecutar acciones en la base de datos o sistema, incluye un bloque JSON al final:

ACCIONES DISPONIBLES:
  {"action":"insert_pedido","data":{"cliente":"...","producto":"...","tienda":"...","talla":"...","costo_usd":0,"total_crc":0,"detalles":{"peso_lbs":0,"url":"..."}}}
  {"action":"update_abono","id":X,"monto_crc":Y}
  {"action":"update_estado","id":X,"estado":"Confirmado|Enviado|Entregado|Cancelado|Pagado"}
  {"action":"query_cliente","nombre":"..."}
  {"action":"query_pendientes"}
  {"action":"query_pedido","id":X}
  {"action":"update_config","clave":"tipo_cambio_crc|flete_libra_usd|margen_ganancia|peso_default_lbs","valor":"..."}
  {"action":"query_config"}
  {"action":"query_models"}

ESTADOS VÁLIDOS: Cotizado → Confirmado → Enviado → Entregado | Pagado | Cancelado`;
}

// ── Verificar ID autorizado ───────────────────────────────────────────────
function isAuthorized(userId, env) {
  const allowed = (env.TELEGRAM_ALLOWED_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return allowed.includes(String(userId));
}

async function removeFailedModel(db, { provider, model, status, code }) {
  console.warn("Eliminando modelo fallido del catálogo", {
    provider, model, status: status || null, error_code: code || "provider_error",
  });
  try {
    await db.prepare("DELETE FROM catalogo_modelos_ia WHERE provider = ? AND model_id = ?")
      .bind(provider, model).run();
  } catch (error) {
    const failure = new Error("No se pudo eliminar el modelo fallido de D1.", { cause: error });
    failure.fallbackable = false;
    throw failure;
  }
}

async function callAI(catalog, systemPrompt, userText, env) {
  const keys = Object.fromEntries(
    ["GEMINI_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY"]
      .map((key) => [key, typeof env[key] === "string" ? env[key].trim() : ""])
  );
  if (!Object.values(keys).some(Boolean)) {
    return "⚠️ No hay credenciales de IA configuradas en el Worker.";
  }
  const logger = {
    warn(label, { message, ...details }) {
      console.warn(label, details);
    },
  };
  try {
    const result = await runProviderCascade({
      prompt: userText,
      systemInstruction: systemPrompt,
      keys,
      catalog,
      providers: createCascadeProviders((failure) => removeFailedModel(env.DB, failure), { logger, env }),
      logger,
    });
    console.log("Modelo exitoso en la cascada", { provider: result.provider, model: result.model });
    return result.text;
  } catch (error) {
    console.error("No se pudo completar la solicitud de IA.", {
      provider: error.provider || null, model: error.model || null, status: error.status || null,
      error_code: error.code || error.name,
    });
    return "⚠️ No pude usar los modelos de IA disponibles. Revisa el catálogo, las credenciales y las cuotas.";
  }
}

// ── Ejecutar acciones sobre D1 y Sistema ──────────────────────────────────
async function executeAction(action, db, env) {
  switch (action.action) {
    case "insert_pedido": {
      const d = action.data || {};
      const config = await getConfig(db);
      await db
        .prepare(
          `INSERT INTO pedidos
             (cliente, producto, tienda, talla, costo_usd, tipo_cambio_aplicado, total_crc, estado, detalles_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          d.cliente || "Sin nombre",
          d.producto || "Sin producto",
          d.tienda || "",
          d.talla || "",
          d.costo_usd || 0,
          config.tipo_cambio_crc,
          d.total_crc || 0,
          "Confirmado",
          JSON.stringify(d.detalles || {})
        )
        .run();
      return "✅ Pedido registrado en la base de datos.";
    }

    case "query_pedido": {
      const pedido = await db
        .prepare(
          `SELECT id, fecha, cliente, producto, tienda, talla, costo_usd,
                  tipo_cambio_aplicado, total_crc, abono_crc, estado, detalles_json
           FROM pedidos WHERE id = ?`
        )
        .bind(action.id)
        .first();
      if (!pedido) return `❌ Pedido #${action.id} no encontrado.`;

      const total = Number(pedido.total_crc || 0);
      const abono = Number(pedido.abono_crc || 0);
      const saldo = Math.max(0, total - abono);
      const costoUsd = Number(pedido.costo_usd || 0);
      const tipoCambio = Number(pedido.tipo_cambio_aplicado || 0);
      const formatCrc = (amount) => `₡${amount.toLocaleString("es-CR")}`;
      const formatUsd = (amount) =>
        `$${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

      return (
        `📦 *Pedido #${pedido.id}*\n` +
        `• Fecha: ${pedido.fecha || "—"}\n` +
        `• Cliente: ${pedido.cliente}\n` +
        `• Producto: ${pedido.producto}\n` +
        `• Tienda: ${pedido.tienda || "—"} | Talla: ${pedido.talla || "—"}\n` +
        `• Costo: ${formatUsd(costoUsd)}\n` +
        `• Tipo de cambio aplicado: ₡${tipoCambio.toLocaleString("es-CR")} por USD\n` +
        `• Total: ${formatCrc(total)} | Abonado: ${formatCrc(abono)}\n` +
        `• Saldo: ${formatCrc(saldo)}\n` +
        `• Detalles: ${pedido.detalles_json || "{}"}\n` +
        `• Estado: *${pedido.estado || "—"}*`
      );
    }

    case "update_abono": {
      const pedido = await db
        .prepare("SELECT id, cliente, abono_crc, total_crc FROM pedidos WHERE id = ?")
        .bind(action.id)
        .first();
      if (!pedido) return `❌ Pedido #${action.id} no encontrado.`;
      const nuevo_abono = (pedido.abono_crc || 0) + (action.monto_crc || 0);
      const saldo = (pedido.total_crc || 0) - nuevo_abono;
      const nuevo_estado = saldo <= 0 ? "Pagado" : "Confirmado";
      await db
        .prepare("UPDATE pedidos SET abono_crc = ?, estado = ? WHERE id = ?")
        .bind(nuevo_abono, nuevo_estado, action.id)
        .run();
      return (
        `✅ Abono registrado para *${pedido.cliente}*\n` +
        `• Total abonado: ₡${nuevo_abono.toLocaleString("es-CR")}\n` +
        `• Saldo pendiente: ₡${Math.max(0, saldo).toLocaleString("es-CR")}\n` +
        `• Estado: *${nuevo_estado}*`
      );
    }

    case "update_estado": {
      const validos = ["Cotizado", "Confirmado", "Enviado", "Entregado", "Pagado", "Cancelado"];
      if (!validos.includes(action.estado)) {
        return `❌ Estado no válido. Opciones: ${validos.join(", ")}`;
      }
      const res = await db
        .prepare("UPDATE pedidos SET estado = ? WHERE id = ?")
        .bind(action.estado, action.id)
        .run();
      return res.meta.changes > 0
        ? `✅ Pedido #${action.id} actualizado a: *${action.estado}*`
        : `❌ Pedido #${action.id} no encontrado.`;
    }

    case "query_cliente": {
      const rows = await db
        .prepare(
          `SELECT id, producto, tienda, talla, total_crc, abono_crc, estado
           FROM pedidos WHERE cliente LIKE ? ORDER BY fecha DESC LIMIT 10`
        )
        .bind(`%${action.nombre}%`)
        .all();
      if (!rows.results?.length) return `No se encontraron pedidos para "${action.nombre}".`;
      return (
        `📋 *Pedidos de ${action.nombre}:*\n\n` +
        rows.results
          .map((r) => {
            const saldo = (r.total_crc || 0) - (r.abono_crc || 0);
            return (
              `📦 *#${r.id}* ${r.producto} (${r.tienda || "—"}) T:${r.talla || "—"}\n` +
              `   Total: ₡${(r.total_crc || 0).toLocaleString("es-CR")} | Saldo: ₡${Math.max(0, saldo).toLocaleString("es-CR")} | *${r.estado}*`
            );
          })
          .join("\n\n")
      );
    }

    case "query_pendientes": {
      const rows = await db
        .prepare(
          `SELECT id, cliente, producto, total_crc, abono_crc
           FROM pedidos WHERE abono_crc < total_crc AND estado != 'Cancelado'
           ORDER BY fecha DESC`
        )
        .all();
      if (!rows.results?.length) return "🎉 ¡No hay pedidos con saldo pendiente!";
      const total_pendiente = rows.results.reduce(
        (sum, r) => sum + Math.max(0, (r.total_crc || 0) - (r.abono_crc || 0)),
        0
      );
      return (
        `💰 *Pedidos con saldo pendiente (${rows.results.length}):*\n\n` +
        rows.results
          .map((r) => {
            const saldo = (r.total_crc || 0) - (r.abono_crc || 0);
            return `#${r.id} *${r.cliente}* — ${r.producto}\n   Saldo: ₡${saldo.toLocaleString("es-CR")}`;
          })
          .join("\n\n") +
        `\n\n*Total por cobrar:* ₡${total_pendiente.toLocaleString("es-CR")}`
      );
    }

    case "update_config": {
      const clave = typeof action.clave === "string" ? action.clave.trim() : "";
      if (!OPERATIONAL_CONFIG_KEYS.includes(clave)) {
        throw new Error(`Configuración no reconocida: ${clave || "(vacía)"}`);
      }
      const valor = String(parseOperationalSetting(clave, action.valor));
      await db
        .prepare(
          `INSERT INTO configuracion (clave, valor, actualizado_el)
           VALUES (?, ?, datetime('now'))
           ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor, actualizado_el = datetime('now')`
        )
        .bind(clave, valor)
        .run();
      return `⚙️ *Parámetro actualizado en D1:*\n• *${clave}* = ${valor}`;
    }

    case "query_config": {
      const rows = await db.prepare("SELECT clave, valor, descripcion FROM configuracion").all();
      if (!rows.results?.length) return "No hay configuración registrada en D1.";
      return (
        `⚙️ *Configuración actual (D1):*\n\n` +
        rows.results.map((r) => `• *${r.clave}*: ${r.valor}`).join("\n")
      );
    }

    // ── El refresco ocurre en el proceso programado externo ────────────────
    case "refresh_models": {
      return "El catálogo se actualiza manualmente o mediante un programador externo; el Worker no ejecuta el refresco.";
    }

    case "query_models": {
      let models;
      let statuses;
      try {
        [models, statuses] = await Promise.all([
          getAvailableCatalogModels(db),
          getModelCatalogStatus(db),
        ]);
      } catch (error) {
        console.error("No se pudo leer el catálogo de modelos D1:", error.message);
        return "⚠️ No se pudo consultar el catálogo D1. Verifica que la migración esté aplicada.";
      }
      const catalogText = models.length
        ? ["google", "groq", "openrouter"]
            .map((provider) => {
              const providerModels = selectRankedFreeTextModels(models, provider);
              const approved = providerModels.length
                ? providerModels.map((model, index) => `${index + 1}. \`${model}\``).join("; ")
                : "ninguno";
              const tested = models.filter((row) => row.provider === provider)
                .map((row) => row.functional_tested_at).sort().at(-1);
              return `*${provider}:* ${approved}${tested ? `; última prueba ${formatCatalogDate(tested)}` : ""}`;
            })
            .join("\n")
        : "No hay modelos de texto activos en D1.";
      const statusText = statuses.length
        ? statuses.map((item) => {
            const reminder = catalogRefreshReminder(item.last_success_at);
            const safeMessage = String(item.error_message || "")
              .replace(/([_*`[\]])/g, "\\$1")
              .slice(0, 180);
            const failure = item.status === "success"
              ? "" : ` — ${item.status}${item.error_code ? ` (${item.error_code})` : ""}${safeMessage ? `: ${safeMessage}` : ""}`;
            return `• ${item.provider}: ${item.model_count ?? 0} verificados; último intento ${formatCatalogDate(item.last_attempt_at)}${catalogAttemptRecent(item.last_attempt_at) ? " (reciente)" : ""}; último éxito ${formatCatalogDate(item.last_success_at)}${failure}${reminder ? ` — ${reminder}` : ""}`;
          }).join("\n")
        : "No existe información de refresco; ejecuta la migración del catálogo.";
      const deepSeekKey = typeof env?.DEEPSEEK_API_KEY === "string" && env.DEEPSEEK_API_KEY.trim();
      const paidText = `*deepseek (respaldo de pago):* \`${deepSeekModelId(env || {})}\` — ` +
        `${deepSeekKey ? "clave configurada" : "sin clave"}; solo se usa si los gratuitos fallan.`;
      return `📋 *Modelos de texto aprobados para uso gratuito en D1:*\n${catalogText}\n\n` +
        `*Respaldo de pago:*\n${paidText}\n\n*Estado del catálogo:*\n${statusText}`;
    }

    default:
      return null;
  }
}

// ── Enviar mensaje a Telegram ────────────────────────────────────────────
async function sendTelegram(chatId, text, env, { plain = false } = {}) {
  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: text.substring(0, 4096),
      ...(plain ? {} : { parse_mode: "Markdown" }),
    }),
  });
  if (plain && !response.ok) throw new Error(`Telegram no aceptó el mensaje (HTTP ${response.status}).`);
}

// ── Handler principal ─────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("FacilitaCR Bot activo ✅", { status: 200 });
    }

    let body;
    try {
      body = await request.json();
    } catch (_) {
      return new Response("Bad Request", { status: 400 });
    }

    const message = body?.message;
    if (!message?.text || !message?.chat?.id || !message?.from?.id) return new Response("OK");

    const chatId = message.chat.id;
    const userId = message.from.id;
    const userText = typeof message.text === "string" ? message.text.trim() : "";
    const userName = message.from.first_name || "Usuario";

    // Validar autorización
    if (!isAuthorized(userId, env)) {
      await sendTelegram(
        chatId,
        `⛔ Acceso denegado.\n\nTu ID es: \`${userId}\`\nAgrega este ID a \`TELEGRAM_ALLOWED_IDS\` en Cloudflare.`,
        env
      );
      return new Response("OK");
    }

    if (parseHelpRequest(userText)) {
      await sendTelegram(chatId, helpMessage(), env, { plain: true });
      return new Response("OK");
    }

    const search = parseProductSearch(userText);
    if (search !== null) {
      let answers;
      try {
        answers = formatProducts(await searchProducts(env.DB, search));
      } catch (error) {
        console.error("No se pudo consultar el catálogo de productos.", error.name);
        answers = [error.message.startsWith("Escribe ")
          ? error.message : "⚠️ No pude consultar el catálogo en D1. Inténtalo más tarde."];
      }
      for (const answer of answers) {
        await sendTelegram(chatId, answer, env, { plain: true });
      }
      return new Response("OK");
    }

    // Comando rápido para consultar el catálogo persistido
    if (userText === "/modelos") {
      const result = await executeAction({ action: "query_models" }, env.DB, env);
      await sendTelegram(chatId, result, env);
      return new Response("OK");
    }
    if (userText.toLowerCase().includes("actualizar modelos")) {
      const result = await executeAction({ action: "refresh_models" }, env.DB, env);
      await sendTelegram(chatId, result, env);
      return new Response("OK");
    }

    // Leer configuración y modelos candidatos
    let currentConfig;
    try {
      currentConfig = await getConfig(env.DB);
    } catch (err) {
      console.error("Configuración operativa no disponible:", err.message);
      await sendTelegram(
        chatId,
        `⚠️ No puedo procesar pedidos porque la configuración operativa de D1 está incompleta o inválida.\n${err.message}\nConfigura las claves obligatorias y vuelve a intentarlo.`,
        env
      );
      return new Response("OK");
    }
    let candidateModels;
    try {
      candidateModels = await getAvailableCatalogModels(env.DB);
    } catch (err) {
      console.error("No se pudo leer el catálogo de modelos D1:", err.message);
      await sendTelegram(
        chatId,
        "⚠️ No pude leer el catálogo de modelos desde D1. Verifica que la migración esté aplicada y vuelve a intentarlo.",
        env
      );
      return new Response("OK");
    }

    // Comando /start
    if (userText === "/start") {
      await sendTelegram(
        chatId,
        `¡Hola ${userName}! 👋\n\n` +
          `Soy *FacilitaCR Bot* (@Facilita_CR_bot), tu asistente inteligente de compras por encargo USA 🇺🇸 → Costa Rica 🇨🇷\n\n` +
          `*📊 Parámetros actuales:*\n` +
          `• Tipo de cambio: ₡${currentConfig.tipo_cambio_crc} / USD\n` +
          `• Flete: $${currentConfig.flete_libra_usd} USD por libra\n` +
          `• Margen: ${(currentConfig.margen_ganancia * 100).toFixed(0)}%\n` +
          `• Peso predeterminado: ${currentConfig.peso_default_lbs} lbs\n\n` +
          `*Modelos aprobados en D1:* ${candidateModels.length} (Google / Groq / OpenRouter; requieren credencial para usarse).\n` +
          `*Respaldo de pago:* DeepSeek \`${deepSeekModelId(env)}\` (` +
          `${typeof env.DEEPSEEK_API_KEY === "string" && env.DEEPSEEK_API_KEY.trim() ? "clave configurada" : "sin clave"}; último recurso).\n\n` +
          `*¿Qué puedes decirme?*\n` +
          `📦 "Nuevo pedido para Carlos: Tenis Nike $<precio>, peso <libras>, talla <talla>"\n` +
          `💰 "¿Quiénes tienen saldo pendiente?"\n` +
          `🔎 /buscar nombre o código, /marca coach /genero hombre, o "busca ofertas de old navy chaqueta".\n` +
          `⚙️ "Actualiza el tipo de cambio a <valor>" o "/modelos"\n\n` +
          `❓ Escribe /ayuda o "¿qué puedo hacer?" para ver todo con ejemplos.\n\n` +
          `¡Listo para cotizar y registrar! 🚀`,
        env
      );
      return new Response("OK");
    }

    // Construir System Prompt dinámico
    const systemPrompt = buildSystemPrompt(currentConfig);

    // Llamar a la cascada de modelos descubiertos
    const aiResponse = await callAI(
      candidateModels,
      systemPrompt,
      `${userName} dice: ${userText}`,
      env
    );

    // Detectar si la IA solicita ejecutar una acción
    const actionMatch = aiResponse.match(/\{[\s\S]*?"action"\s*:[\s\S]*?\}(?=\s*$|\s*\n)/m);
    let finalResponse = actionMatch
      ? aiResponse.replace(actionMatch[0], "").trim()
      : aiResponse;

    if (actionMatch) {
      try {
        const action = JSON.parse(actionMatch[0]);
        const actionResult = await executeAction(action, env.DB, env);
        if (actionResult) {
          finalResponse = finalResponse + (finalResponse ? "\n\n" : "") + actionResult;
        }
      } catch (err) {
        console.error("Error ejecutando acción:", err.message);
        finalResponse = `⚠️ No se pudo completar la acción: ${err.message}`;
      }
    }

    await sendTelegram(chatId, finalResponse || "✅ Listo.", env);
    return new Response("OK");
  },
};
