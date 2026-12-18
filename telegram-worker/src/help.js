import { normalizeText } from "./product-search.js";

const TRIGGERS = new Set([
  "ayuda", "help", "comandos", "menu",
  "que puedo hacer", "que puedes hacer", "que se puede hacer", "que sabes hacer",
  "que puedo hacer aqui", "como funciona", "como te uso", "como te utilizo",
]);

export function parseHelpRequest(text) {
  if (typeof text !== "string") return false;
  if (/^\/(?:ayuda|help|comandos)(?:@\w+)?\s*$/i.test(text.trim())) return true;
  return TRIGGERS.has(normalizeText(text));
}

export function helpMessage() {
  return [
    "¿Qué puedo hacer desde este chat?",
    "",
    "📦 Pedidos",
    "• Crear: Nuevo pedido para Carlos: Tenis Nike $80, peso 2, talla 9",
    "• Ver uno: Muéstrame el pedido 12",
    "• De un cliente: Pedidos de Carlos",
    "",
    "💰 Pagos y estado",
    "• Saldos: ¿Quiénes tienen saldo pendiente?",
    "• Abono: Abono de 15000 al pedido 12",
    "• Estado: Marca el pedido 12 como Enviado (Confirmado, Enviado, Entregado, Cancelado, Pagado)",
    "",
    "🔎 Buscar ofertas guardadas",
    "• Por nombre o código: /buscar chaqueta",
    "• Por marca: /marca coach  ·  busca ofertas de old navy",
    "• Por género: /genero hombre  ·  /genero mujer  ·  /genero niños (Hombre y Mujer incluyen Unisex)",
    "• Combinadas: /marca coach /genero hombre  ·  /genero mujer /marca puma",
    "• Marcas: Old Navy, New Balance, Adidas, Nike, Coach, Aeropostale, Fossil, Michael Kors, Guess, Puma",
    "• Ordenar: agrega descuento, reciente o barato → /marca puma descuento",
    "• Muestra precio, % de descuento, tallas, colores y cuándo se detectó la oferta",
    "",
    "⚙️ Configuración",
    "• Ver parámetros: ¿Cuál es el tipo de cambio actual?",
    "• Cambiar: Actualiza el tipo de cambio a 520",
    "• Modelos de IA: /modelos  ·  actualizar modelos",
    "",
    "ℹ️ /start resume los parámetros actuales y /ayuda muestra este mensaje.",
  ].join("\n");
}
