-- ==============================================================================
-- Estandariza Coach Outlet como marca de shop.simon.com: `simon` -> `simon-coach`.
--
-- El hunter de Coach pasa a usar provider `Simon-Coach` y tienda `Simon-Coach`
-- (mismo patron que Simon-Aeropostale, Simon-Fossil y Simon-Michael-Kors).
-- Sin esta migracion, la conciliacion falla porque compara
-- `lower(ofertas.tienda)` con `corridas_escaneo.proveedor`.
--
-- variantes_producto y observaciones_producto cuelgan de productos_tienda.id y
-- ofertas_historial_precios de ofertas.id, por lo que el historial se conserva.
-- Reversion: repetir los UPDATE con 'simon-coach' -> 'simon' y 'Simon-Coach' -> 'Simon'.
-- ==============================================================================

UPDATE productos_tienda
SET proveedor = 'simon-coach',
    actualizado_el = datetime('now')
WHERE lower(proveedor) = 'simon';

UPDATE corridas_escaneo
SET proveedor = 'simon-coach'
WHERE lower(proveedor) = 'simon';

UPDATE ofertas
SET tienda = 'Simon-Coach'
WHERE lower(tienda) = 'simon';

-- Verificacion: debe devolver 0 filas con el nombre anterior.
SELECT 'pendientes_simon' AS control,
       (SELECT COUNT(*) FROM productos_tienda WHERE lower(proveedor) = 'simon') +
       (SELECT COUNT(*) FROM corridas_escaneo WHERE lower(proveedor) = 'simon') +
       (SELECT COUNT(*) FROM ofertas WHERE lower(tienda) = 'simon') AS total;
