const MAX_RESULTS = 20;
const MESSAGE_LIMIT = 4000;

export const BRANDS = [
  { provider: "old-navy", label: "Old Navy", aliases: ["old navy", "oldnavy"] },
  { provider: "adidas", label: "Adidas", aliases: ["adidas"] },
  { provider: "nike", label: "Nike", aliases: ["nike"] },
  { provider: "simon-coach", label: "Coach (Simon)", aliases: ["simon coach", "coach"] },
  { provider: "simon-aeropostale", label: "Aeropostale (Simon)", aliases: ["simon aeropostale", "aeropostale"] },
  { provider: "simon-fossil", label: "Fossil (Simon)", aliases: ["simon fossil", "fossil"] },
  { provider: "simon-michael-kors", label: "Michael Kors (Simon)", aliases: ["simon michael kors", "michael kors", "michaelkors"] },
  { provider: "simon-guess", label: "Guess (Simon)", aliases: ["simon guess", "guess"] },
  { provider: "simon-puma", label: "Puma (Simon)", aliases: ["simon puma", "puma"] },
];

const SORT_WORDS = {
  descuento: "discount", descuentos: "discount",
  reciente: "recent", recientes: "recent", nuevo: "recent", nuevos: "recent", nueva: "recent", nuevas: "recent",
  barato: "cheap", baratos: "cheap", barata: "cheap", baratas: "cheap", economico: "cheap", economicos: "cheap",
};

export function normalizeText(value) {
  return String(value).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim();
}

// D1 no incluye unaccent: se normaliza la columna con el mismo criterio que normalizeText.
function sqlNormalized(expression) {
  let sql = `LOWER(${expression})`;
  for (const [from, to] of [["á", "a"], ["é", "e"], ["í", "i"], ["ó", "o"], ["ú", "u"], ["ü", "u"], ["ñ", "n"], ["-", " "], ["_", " "]]) {
    sql = `REPLACE(${sql}, '${from}', '${to}')`;
  }
  return sql;
}

export function brandsList() {
  return "Marcas disponibles:\n" + BRANDS.map((b) => `• ${b.label}`).join("\n") +
    "\n\nEjemplos: /marca coach descuento · /buscar old navy chaqueta";
}

export function parseSearchQuery(input) {
  const normalized = normalizeText(typeof input === "string" ? input : "");
  let rest = ` ${normalized} `;
  let brand = null;
  const candidates = BRANDS.flatMap((b) => b.aliases.map((alias) => ({ b, alias })))
    .sort((x, y) => y.alias.length - x.alias.length);
  for (const { b, alias } of candidates) {
    const needle = ` ${alias} `;
    if (rest.includes(needle)) {
      brand = b;
      rest = rest.replace(needle, " ");
      break;
    }
  }
  let sort = "default";
  const terms = [];
  for (const word of rest.split(" ").filter(Boolean)) {
    if (SORT_WORDS[word]) sort = SORT_WORDS[word];
    else terms.push(word);
  }
  return { brand, sort, terms };
}

const PRODUCT_SELECT = `
  SELECT p.id, p.proveedor, p.mercado, p.producto_id_tienda, p.titulo, p.url,
         p.categoria, p.creado_el,
         (SELECT GROUP_CONCAT(color, ', ') FROM (
            SELECT DISTINCT v.color AS color FROM variantes_producto v
            WHERE v.producto_id = p.id AND v.color <> '' LIMIT 8)) AS colores,
         o.solo_miembros, o.observado_el, o.moneda, o.precio_oferta, o.precio_original,
         o.descuento_pct, o.tallas_verificadas, o.tallas_json, o.detalles_json
  FROM productos_tienda p
  LEFT JOIN observaciones_producto o ON o.id = (
    SELECT x.id FROM observaciones_producto x WHERE x.producto_id = p.id
    ORDER BY x.observado_el DESC, x.id DESC LIMIT 1
  )`;

export function parseProductSearch(text) {
  const command = text.match(/^\/(?:buscar|producto|marca)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  if (command) return command[1] || "";

  const verb = text.match(/^(?:buscar|busca|busque|busqué)(?:\s+([\s\S]*))?$/i);
  if (verb) {
    const query = verb[1] || "";
    const introduction = query.match(/^(?:(?:el|la|los|las|un|una|este|esta|estos|estas)\s+)?(?:ofertas?|productos?)(?:\s+([\s\S]*))?$/i);
    if (!introduction) return query;
    return (introduction[1] || "").replace(/^(?:de|del)(?:\s+|$)/i, "");
  }

  const offer = text.match(/^(?:(?:dame|deme|déme|muestrame|muéstrame)\s+(?:(?:el|la|los|las|un|una|este|esta|estos|estas)\s+)?(?:ofertas?|productos?)|ofertas?)(?:\s+([\s\S]*))?$/i);
  if (offer) return (offer[1] || "").replace(/^(?:de|del)(?:\s+|$)/i, "");
  return null;
}

export async function searchProducts(db, input) {
  const query = typeof input === "string" ? input.trim() : "";
  if (query.length > 100) throw new Error("Escribe hasta 100 caracteres para buscar el producto.");
  const { brand, sort, terms } = parseSearchQuery(query);
  if (!brand && !terms.length) {
    throw new Error("Escribe ≥ 2 caracteres del nombre, código o marca.\n\n" + brandsList());
  }
  if (terms.length > 8) throw new Error("Escribe hasta 8 palabras para buscar el producto.");
  const haystack = sqlNormalized(
    "p.titulo || ' ' || p.proveedor || ' ' || p.producto_id_tienda || ' ' || COALESCE(p.categoria, '') || ' ' || " +
    "COALESCE((SELECT GROUP_CONCAT(v.color, ' ') FROM variantes_producto v WHERE v.producto_id = p.id), '')"
  );
  const where = [];
  const params = [];
  if (brand) {
    where.push("LOWER(p.proveedor) = ?");
    params.push(brand.provider);
  }
  for (const term of terms) {
    where.push(`${haystack} LIKE ?`);
    params.push(`%${term.replace(/[\\%_]/g, "")}%`);
  }
  const orderBy = {
    discount: "COALESCE(o.descuento_pct, 0) DESC, o.observado_el DESC",
    recent: "p.creado_el DESC, o.observado_el DESC",
    cheap: "CASE WHEN o.precio_oferta IS NULL THEN 1 ELSE 0 END, o.precio_oferta ASC",
    default: "o.observado_el DESC",
  }[sort];
  const exact = terms.length === 1 ? terms[0] : query;
  const result = await db.prepare(`${PRODUCT_SELECT} WHERE ${where.join(" AND ")}
    ORDER BY CASE WHEN LOWER(p.producto_id_tienda) = LOWER(?) THEN 0 ELSE 1 END,
      ${orderBy}, p.id DESC LIMIT ${MAX_RESULTS}`).bind(...params, exact).all();
  if (result.success === false || !Array.isArray(result.results)) {
    throw new Error("D1 no devolvió resultados válidos.");
  }
  return result.results;
}

function money(currency, value) {
  return typeof currency === "string" && currency.trim() && typeof value === "number" && Number.isFinite(value)
    ? `${currency} ${value.toFixed(2)}` : null;
}

function formatProduct(p) {
  let sizes = "Consultar tallas";
  if (p.tallas_verificadas) {
    const values = JSON.parse(p.tallas_json);
    if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
      throw new Error("Las tallas guardadas en D1 no son válidas.");
    }
    if (values.length) sizes = values.join(", ");
  }
  const details = JSON.parse(p.detalles_json || "{}");
  const sizesLabel = details.sizesSource === "precio" ? "Tallas a este precio" : "Tallas";
  const offer = money(p.moneda, p.precio_oferta);
  const original = money(p.moneda, p.precio_original);
  const discount = typeof p.descuento_pct === "number" && p.descuento_pct > 0 ? ` (-${Math.round(p.descuento_pct)}%)` : "";
  const price = offer
    ? (original && original !== offer ? `${offer} (antes ${original})` : offer) + discount : "No disponible";
  const crc = typeof details.totalCrcEstimado === "number" && Number.isFinite(details.totalCrcEstimado)
    ? `\nTotal estimado: ₡${Math.round(details.totalCrcEstimado).toLocaleString("en-US")}` : "";
  const lines = [
    p.titulo,
    `Código: ${p.producto_id_tienda} | ${p.proveedor} ${p.mercado}`,
    ...(p.categoria ? [`Categoría: ${p.categoria}`] : []),
    ...(p.colores ? [`Colores: ${p.colores}`] : []),
    `Precio observado: ${price}${crc}`,
    ...(p.solo_miembros ? ["Solo miembros: sí"] : []),
    `Detectada: ${p.creado_el || "No disponible"}`,
    `Visto por última vez: ${p.observado_el || "No disponible"}`,
    `${sizesLabel}: ${sizes}`,
    p.url,
  ];
  return lines.join("\n");
}

// Devuelve una lista de mensajes, cada uno dentro del límite de Telegram.
export function formatProducts(products) {
  if (!products.length) return ["No encontré productos. Prueba otro nombre, código o marca."];
  const messages = [];
  let current = "";
  for (const text of products.map(formatProduct)) {
    if (current && current.length + text.length + 2 > MESSAGE_LIMIT) {
      messages.push(current);
      current = "";
    }
    current += (current ? "\n\n" : "") + text;
  }
  messages.push(current);
  const footer = "El precio y la disponibilidad pueden haber cambiado." +
    (products.length === MAX_RESULTS ? ` Se muestran hasta ${MAX_RESULTS} resultados.` : "");
  const last = messages.length - 1;
  messages[last] = messages[last].length + footer.length + 2 > 4096
    ? (messages.push(footer), messages[last]) : `${messages[last]}\n\n${footer}`;
  return messages;
}

