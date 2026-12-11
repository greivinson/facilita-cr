-- ==============================================================================
-- Renombra el proveedor Guess: `simon-guess-factory` -> `simon-guess`.
--
-- La marca se llamaba Simon-Guess-Factory y ahora es Simon-Guess. La coleccion de
-- Shopify (`store-guess-factory`) y el tag (`brand_Guess Factory`) conservan ese
-- nombre porque son datos del sitio, no identidad interna.
--
-- obligatorio para la conciliacion: compara lower(ofertas.tienda) con
-- corridas_escaneo.proveedor.
--
-- variantes_producto y observaciones_producto cuelgan de productos_tienda.id y
-- ofertas_historial_precios de ofertas.id, por lo que el historial se conserva.
-- Reversion: repetir los UPDATE con 'simon-guess' -> 'simon-guess-factory'
-- y 'Simon-Guess' -> 'Simon-Guess-Factory'.
-- ==============================================================================

UPDATE productos_tienda
SET proveedor = 'simon-guess',
    actualizado_el = datetime('now')
WHERE lower(proveedor) = 'simon-guess-factory';

UPDATE corridas_escaneo
SET proveedor = 'simon-guess'
WHERE lower(proveedor) = 'simon-guess-factory';

UPDATE ofertas
SET tienda = 'Simon-Guess'
WHERE lower(tienda) = 'simon-guess-factory';

-- Detalle guardado: el productBrand anterior queda dentro de detalles_json.
UPDATE ofertas
SET detalles_json = REPLACE(detalles_json, 'Guess Factory', 'Guess')
WHERE lower(tienda) = 'simon-guess'
  AND detalles_json LIKE '%Guess Factory%';

-- Verificacion: debe devolver 0.
SELECT 'pendientes_guess_factory' AS control,
       (SELECT COUNT(*) FROM productos_tienda WHERE lower(proveedor) = 'simon-guess-factory') +
       (SELECT COUNT(*) FROM corridas_escaneo WHERE lower(proveedor) = 'simon-guess-factory') +
       (SELECT COUNT(*) FROM ofertas WHERE lower(tienda) = 'simon-guess-factory') AS total;
