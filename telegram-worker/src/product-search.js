const PRODUCT_SELECT = `
  SELECT p.id, p.proveedor, p.mercado, p.producto_id_tienda, p.titulo, p.url,
         o.observado_el, o.moneda, o.precio_oferta, o.precio_original,
         o.descuento_pct, o.tallas_verificadas, o.tallas_json, o.detalles_json
  FROM productos_tienda p
  LEFT JOIN observaciones_producto o ON o.id = (
    SELECT x.id FROM observaciones_producto x WHERE x.producto_id = p.id
    ORDER BY x.observado_el DESC, x.id DESC LIMIT 1
  )`;

export function parseProductSearch(text) {
  const command = text.match(/^\/(?:buscar|producto)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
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
  if (query.length < 2 || query.length > 100) {
    throw new Error("Escribe entre 2 y 100 caracteres del nombre o código del producto.");
  }
  const terms = query.split(/\s+/);
  if (terms.length > 8) throw new Error("Escribe hasta 8 palabras para buscar el producto.");
  const filters = terms.map(() =>
    "INSTR(LOWER(p.titulo || ' ' || p.proveedor || ' ' || p.producto_id_tienda), LOWER(?)) > 0"
  ).join(" AND ");
  const result = await db.prepare(`${PRODUCT_SELECT} WHERE ${filters}
    ORDER BY CASE WHEN LOWER(p.producto_id_tienda) = LOWER(?) THEN 0 ELSE 1 END,
      o.observado_el DESC, p.id DESC LIMIT 5`).bind(...terms, query).all();
  if (result.success === false || !Array.isArray(result.results)) {
    throw new Error("D1 no devolvió resultados válidos.");
  }
  return result.results;
}

export function formatProducts(products) {
  if (!products.length) return "No encontré productos. Prueba otro nombre o código.";
  return products.map((p) => {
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
    const checkedAt = p.tallas_verificadas && details.sizesCheckedAt
      ? `\nTallas verificadas: ${details.sizesCheckedAt}` : "";
    const price = typeof p.moneda === "string" && p.moneda.trim() &&
      typeof p.precio_oferta === "number" && Number.isFinite(p.precio_oferta)
      ? `${p.moneda} ${p.precio_oferta.toFixed(2)}` : "No disponible";
    return `${p.titulo}\nCódigo: ${p.producto_id_tienda} | ${p.proveedor} ${p.mercado}` +
      `\nPrecio observado: ${price}` +
      `\nObservado: ${p.observado_el || "No disponible"}\n${sizesLabel}: ${sizes}${checkedAt}\n${p.url}`;
  }).join("\n\n") + "\n\nEl precio y la disponibilidad pueden haber cambiado." +
    (products.length === 5 ? " Se muestran hasta 5 resultados." : "");
}
