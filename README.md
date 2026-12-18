# FacilitaCR — Ofertas y compras por encargo 🛍️

Sistema para **buscar ofertas en tiendas de EE.UU., registrar pedidos y asistir a clientes de Costa Rica**.

El proyecto combina un bot de Telegram en Cloudflare Workers, una base de datos compartida D1,
herramientas locales de búsqueda de ofertas y un módulo de IA con selección explícita de modelos.
Los costos y límites dependen de los planes vigentes de Cloudflare y de cada proveedor externo.

---

## 🏗️ Arquitectura

```text
Adidas US, Nike US y Simon US (Coach Outlet, Aeropostale, Fossil, Michael Kors y Guess)
   │ catálogo y disponibilidad
   ▼
Sale Hunter ──────► promos.json local ──────► Job de imágenes
   │                    ▲                         │
   │                    │ comparación             ├─► fotos y reportes locales
   ▼                    │                         └─► plantilla → diseños PNG
Cloudflare D1 ──────────┘                               pendientes de revisión
   ▲       ▲
   │       ├── tipo de cambio diario ◄── API de Hacienda, si hace falta
   │       └── catálogo de modelos ◄── descubrimiento y pruebas funcionales
   │
   ├──► ai-fallback local: Google → Groq → OpenRouter → DeepSeek → texto del diseño
   └──► Worker de Telegram: consultas, pedidos y configuración; misma cascada IA
```

Adidas, Nike, Old Navy y New Balance se ejecutan por defecto; las marcas de Simon (Coach Outlet, Aeropostale,
Fossil, Michael Kors, Guess y Puma) se ejecutan explícitamente.
Otros proveedores no deben asumirse implementados. El hunter, el job de imágenes y el refresco del catálogo son procesos locales
separados. No hay un encadenamiento ni un horario automático configurado en el repositorio:
se ejecutan manualmente o mediante un programador externo. El Worker recibe mensajes por
webhook y comparte D1, pero no inicia esos procesos locales.

### Flujo de ofertas y persistencia

1. **Búsqueda.** [`sale-hunter/index.js`](sale-hunter/index.js) consulta la configuración
   operativa en D1 y ejecuta Adidas, Nike, Old Navy y New Balance por separado. Adidas usa sesión local y Playwright;
   Nike consulta sus API públicas; Old Navy obtiene el catálogo público desde el navegador;
   New Balance lee el HTML de sus categorías de ofertas y la API JSON `Product-Variation` desde Chrome
   (CDP o perfil persistente; el sitio bloquea peticiones sin navegador).
   Simon consulta Shopify para Coach Outlet, Aeropostale, Fossil, Michael Kors, Guess y Puma
   cuando se seleccionan explícitamente.
   Filtran y ordenan ofertas, eliminan IDs repetidos y verifican las tallas disponibles cuando es posible.
   No descargan imágenes.
2. **Archivo local.** El orquestador escribe hasta 30 promociones de Adidas o Nike, o hasta
   la suma de las cuotas de Old Navy, New Balance o de cada marca de Simon, con precios, tallas,
   enlaces, `scanRunId` y estado en `<raíz>\<tienda>\YYYY-MM-DD\promos.json`, usando la
   fecha de Costa Rica. La ruta diaria es compartida por las corridas del mismo día, por
   lo que una corrida posterior reemplaza el manifiesto anterior. El archivo incluye URLs,
   no las fotos.
3. **D1.** [`shared/d1.js`](shared/d1.js) sincroniza las ofertas encontradas, no solo las
   incluidas en el manifiesto. `ofertas` mantiene el snapshot por tienda e ID externo;
   sus triggers registran el inicio y los cambios de precio en `ofertas_historial_precios`.
   `corridas_escaneo` conserva el estado de cada corrida; `productos_tienda` identifica el
   producto por proveedor, mercado e ID externo; `variantes_producto` guarda tallas, SKU y GTIN;
   y `observaciones_producto` guarda precios y disponibilidad por corrida y producto.
   El precio no forma parte de la identidad del producto.
4. **Conciliación.** Después de sincronizar, [`promo-reconciliation.js`](sale-hunter/promo-reconciliation.js)
   compara cada promoción del manifiesto con observaciones previas del mismo producto y
   agrega `comparacion`. Una coincidencia de precio y descuento identifica una oferta
   observada anteriormente, pero **no demuestra que se haya publicado ni impide crear un
   diseño**. La conciliación puede reparar observaciones faltantes cuando hay datos suficientes;
   rechaza conflictos o reparaciones ambiguas.

El manifiesto se escribe antes de sincronizar y conciliar D1; archivo y base de datos no
comparten una transacción. Los errores se registran y la corrida puede quedar incompleta;
consulta el estado y los reportes antes de continuar. La ejecución independiente
`hunt:adidas`, `hunt:nike`, `hunt:old-navy`, `hunt:new-balance`, `hunt:coach` (o `hunt:simon`),
`hunt:aero`, `hunt:fossil`, `hunt:mk`, `hunt:guess` y `hunt:puma` no sincronizan ni concilian las
promociones; ver [Sale Hunter de Adidas](#sale-hunter-de-adidas),
[Nike](#sale-hunter-de-nike), [New Balance](#sale-hunter-de-new-balance) y
[Simon](#sale-hunter-de-simon).

### Flujo de imágenes y diseños

[`image-job/`](image-job) se ejecuta después y no vuelve a escanear los catálogos:

1. `download` recibe un manifiesto explícito y usa
   [`image-downloader.js`](sale-hunter/image-downloader.js) para descargar y convertir
   las fotos. Guarda las imágenes y un reporte local; no consulta D1 ni genera diseños.
2. `daily` busca los manifiestos del día de Costa Rica bajo la raíz local, carga la marca
   y asegura el tipo de cambio en D1. Después descarga o reutiliza fotos y genera diseños
   a partir del manifiesto, las fotos, la configuración de marca, el tipo de cambio y
   [`template.html`](image-job/template.html), renderizado localmente con Chrome.
3. El índice local `.facilita-originals.json` identifica fotos por proveedor, mercado,
   producto, URL y formato y verifica su huella. `.facilita-artworks.json` identifica
   diseños por una huella de sus entradas, incluida la foto, precios, tallas, marca,
   plantilla y tipo de cambio. Esto permite reutilizar archivos entre días, no comprobar
   si se publicaron. `--refresh` fuerza una nueva descarga de la foto.
4. Las fotos y reportes quedan junto al manifiesto; los PNG quedan en `promocionales\`
   y pendientes de revisión. No se publican automáticamente. Los fallos de descarga o
   diseño se reflejan en los reportes y en el código de salida; una corrida incompleta
   tampoco se presenta como exitosa.

El diseño muestra el precio de oferta en USD convertido a CRC y «+ Envío», sin sumar
flete ni margen. Es distinto del estimado del hunter, que incluye peso, flete y margen.
Para detalles y comandos, ver [Job de imágenes para AGY](#job-de-imágenes-para-agy).

### Procesos auxiliares

- **Texto IA y respaldo:** el job de diseños envía únicamente título y categoría a
  [`ai-fallback/`](ai-fallback), que consulta en D1 modelos aprobados y prueba Google,
  Groq y OpenRouter en ese orden. Si los tres fallan y `DEEPSEEK_API_KEY` está configurada,
  usa DeepSeek (`deepseek-flash`, de pago) como último recurso. Si la IA falla o no
  devuelve una frase válida, el diseño usa texto básico e informa el respaldo en su reporte.
  La descarga de fotos y el escaneo no dependen de la IA.
- **Actualización de modelos:** [`refresh-model-catalog.js`](ai-fallback/refresh-model-catalog.js)
  consulta los catálogos externos, filtra candidatos gratuitos de chat y los prueba
  secuencialmente. Ordena hasta cinco modelos funcionales por latencia en cada proveedor.
  Guarda catálogo y estado en D1 e historial local; no se ejecuta automáticamente.
  Las condiciones y el comando están en
  [Catálogo de modelos IA](#-catálogo-de-modelos-ia).
- **Tipo de cambio:** al ejecutar `daily`, [`shared/exchange-rate.js`](shared/exchange-rate.js)
  comprueba si la cotización de venta de Hacienda ya está verificada para la fecha de
  consulta; si no, consulta la API y actualiza `configuracion` y `tipo_cambio_diario`.
  Si falla la consulta o persistencia, no se generan diseños. El bot también permite
  actualizar la configuración por solicitud de un usuario autorizado; esa acción no es
  el refresco diario de Hacienda.
- **Telegram:** [`telegram-worker/`](telegram-worker) consulta el catálogo y los pedidos
  en D1. Las búsquedas de productos no usan IA; las conversaciones y acciones asistidas
  usan la misma cascada Google → Groq → OpenRouter → DeepSeek, con credenciales propias del Worker.
  Los mensajes y las instrucciones de atención se envían al proveedor usado. Al crear un
  pedido se guarda el tipo de cambio aplicado, independiente de futuras actualizaciones.

## 📁 Estructura del Repositorio

```
facilita-cr/
├── telegram-worker/
│   ├── src/index.js              # Webhook y comandos de Telegram
│   ├── wrangler.toml             # Worker y binding D1
│   └── package.json              # Wrangler local
├── sale-hunter/
│   ├── hunters/adidas.js         # Búsqueda PLP, precios y disponibilidad
│   ├── hunters/nike.js           # Catálogo público y disponibilidad por GTIN
│   ├── hunters/simon-coach.js    # Coach Outlet por color y precio
│   ├── hunters/simon-shopify.js  # Motor Shopify de Simon por marca
│   ├── hunters/simon-aeropostale.js # Aeropostale por color y precio
│   ├── hunters/simon-fossil.js   # Fossil por color y precio
│   ├── hunters/simon-michael-kors.js # Michael Kors por color y precio
│   ├── hunters/simon-guess.js    # Guess por color y precio
│   ├── scripts/refresh-session.js # Actualiza buildId/cabeceras con navegador visible
│   ├── image-downloader.js       # Descarga y conversión individual/en lote
│   ├── index.js                  # Orquestación y sincronización D1
│   ├── promo-reconciliation.js   # Compara manifiesto e historial
│   └── package.json              # Node, Playwright y Sharp
├── image-job/
│   ├── index.js                  # Descarga de fotos desde un manifiesto
│   ├── daily.js                  # Procesamiento diario y tipo de cambio
│   ├── artwork.js                # Generación y reutilización de diseños
│   ├── registry.js               # Índice local de fotos originales
│   └── template.html             # Plantilla de diseño promocional
├── ai-fallback/
│   ├── providers/                # Adaptadores Google, Groq, OpenRouter y DeepSeek
│   ├── refresh-model-catalog.js  # Descubre y verifica modelos de chat
│   └── index.js                  # Cascada de inferencia
├── database/
│   ├── schema.sql                # Esquema oficial D1
│   ├── migrations/               # Evolución del esquema
│   └── package.json              # Comandos de administración D1
├── shared/
│   ├── d1.js                     # Adaptador D1 para los procesos locales
│   ├── config.js                 # Validación de configuración operativa
│   ├── exchange-rate.js          # Tipo de cambio de Hacienda y persistencia
│   ├── pricing.js                # Cálculo del precio estimado en CRC
│   └── model-catalog.js          # Selección compartida de modelos IA
├── .env.example                  # Plantilla sin credenciales
├── .nvmrc                        # Versión local recomendada: 22.23.5
└── README.md
```

`database/` se reserva para estructura y mantenimiento de D1. La lógica reutilizada por el Worker,
Sale Hunter y ai-fallback está en `shared/`; `shared/d1.js` contiene el adaptador de ejecución,
no definiciones de esquema.

## 🚀 Setup Rápido

### Prerrequisitos
- Node.js **22.12 o superior** para las herramientas locales. `.nvmrc` fija `22.23.5`.
- npm y una cuenta Cloudflare con acceso al D1 `facilita-cr`.
- Wrangler se instala como dependencia local de `telegram-worker`; no hace falta instalarlo globalmente.

En Windows con NVM for Windows:

```powershell
nvm use 22.23.5
node --version
```

El entorno de desarrollo usado para estos cambios ya tiene Node `22.23.5`. El Worker desplegado
se ejecuta en el runtime de Cloudflare; el requisito de Node aplica a las herramientas locales.

### Instalar dependencias locales

Instala dependencias en los subproyectos que declaran dependencias npm:

```powershell
cd telegram-worker
npm ci
cd ..\sale-hunter
npm ci
npx playwright install chromium
cd ..
```

`ai-fallback` y `database` no declaran dependencias npm propias. El cliente D1 de `database`
invoca Wrangler desde la instalación local de `telegram-worker`.

### Configurar Cloudflare D1

El D1 compartido se llama `facilita-cr`; sus identificadores están en
[`telegram-worker/wrangler.toml`](telegram-worker/wrangler.toml) y
[`database/wrangler.toml`](database/wrangler.toml). No crees otra base de datos si vas a usar
la existente. Ejecuta los comandos de Wrangler desde `telegram-worker` para usar la dependencia
local:

```powershell
cd telegram-worker
npx wrangler login
```

El esquema oficial está en [`database/schema.sql`](database/schema.sql). Para una base nueva,
revísalo y aplícalo una vez:

```powershell
npx wrangler d1 execute facilita-cr --remote --config=..\database\wrangler.toml --file=..\database\schema.sql
```

`database/schema.sql` es el esquema completo que usa Sale Hunter y la tabla de modelos IA.
Los comandos `db:init` y `db:local` de `telegram-worker` también usan este esquema.

Para instalaciones existentes, aplica una sola vez las migraciones en orden:
`20261124_ai_model_ranking.sql`, `20261124_model_eligibility.sql` y, al final,
`20261127_catalogo_ia_nombres_es_y_observaciones.sql`. Las dos primeras conservan los nombres
anteriores porque son migraciones históricas; la última renombra las tablas IA sin perder sus
datos y crea las tablas de corridas/productos/observaciones. No vuelvas a ejecutar una migración
ya aplicada.
La migración deja vistas de solo lectura con los nombres IA anteriores para mantener compatibilidad
con versiones del Worker aún no desplegadas; las tablas reales quedan en español.

Desde `telegram-worker`, el orden para una base que aún no ha recibido esas migraciones es:

```powershell
npx wrangler d1 execute facilita-cr --remote --config=..\database\wrangler.toml --file=..\database\migrations\20261124_ai_model_ranking.sql
npx wrangler d1 execute facilita-cr --remote --config=..\database\wrangler.toml --file=..\database\migrations\20261124_model_eligibility.sql
npx wrangler d1 execute facilita-cr --remote --config=..\database\wrangler.toml --file=..\database\migrations\20261127_catalogo_ia_nombres_es_y_observaciones.sql
```

Aplica la última migración antes de desplegar el código que consulta los nombres nuevos.

Si `pedidos` todavía no tiene `tipo_cambio_aplicado` y está vacía, aplica también
[`20261130_pedidos_tipo_cambio_aplicado.sql`](database/migrations/20261130_pedidos_tipo_cambio_aplicado.sql).
Si ya existen pedidos, detente y revisa sus tipos de cambio históricos antes de migrar;
la migración no inventa valores para ellos.

El bot y Sale Hunter requieren estas claves en la tabla `configuracion`:
`tipo_cambio_crc`, `flete_libra_usd`, `margen_ganancia` y `peso_default_lbs`.
Provisiónalas con valores vigentes; el código no usa valores de respaldo cuando faltan o no
son válidos. Sustituye los marcadores antes de ejecutar:

```powershell
npx wrangler d1 execute facilita-cr --remote --config=..\database\wrangler.toml --command="INSERT INTO configuracion (clave, valor) VALUES ('tipo_cambio_crc', '<valor>'), ('flete_libra_usd', '<valor>'), ('margen_ganancia', '<valor>'), ('peso_default_lbs', '<valor>') ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor, actualizado_el = datetime('now');"
```

Los valores deben ser números positivos, excepto el flete y el margen, que pueden ser cero.
El margen se almacena como proporción decimal.

### Desplegar el bot de Telegram

Para desarrollo local, usa [`telegram-worker/.dev.vars.example`](telegram-worker/.dev.vars.example)
como guía para completar `telegram-worker/.dev.vars` sin subir credenciales al repositorio.
Ese archivo solo configura `wrangler dev`: no agrega secretos en Cloudflare ni despliega el Worker.
El `.env` de la raíz configura los procesos locales y tampoco configura el Worker desplegado.

Desde `telegram-worker`, configura secretos con Wrangler y despliega:

```powershell
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_ALLOWED_IDS
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put GROQ_API_KEY
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put DEEPSEEK_API_KEY
npm run deploy
```

Las claves de IA son alternativas: configura las que vayas a utilizar. Groq y OpenRouter
solo funcionarán como respaldo si el Worker tiene su secreto y D1 contiene modelos aprobados
para ese proveedor. DeepSeek no necesita catálogo: usa `deepseek-flash` y solo se llama
después de los tres gratuitos. Configurar el nombre en `.dev.vars` no garantiza que el
secreto remoto exista.

Después de desplegar, registra en Telegram el webhook `https://api.telegram.org/bot<TU_TOKEN>/setWebhook?url=<URL_DEL_WORKER>`.

Los usuarios autorizados pueden escribir `/ayuda`, `/help` o "¿qué puedo hacer?" para recibir
la lista de funciones del chat con un ejemplo de cada una (respuesta fija, sin IA).

Los usuarios autorizados pueden consultar productos con `/buscar Galaxy`,
`/producto IE0552`, `buscar Galaxy`, `busca Galaxy`, `busque Galaxy`,
`busca ofertas de Galaxy`, `dame esta oferta Galaxy`, `oferta Galaxy` o
`muéstrame la oferta de Galaxy` (también `muestrame`, sin tilde). Las frases se
reconocen al comienzo del mensaje; si falta el producto, código o marca, el bot lo solicita
y lista las marcas. La consulta acepta hasta 100 caracteres y hasta ocho palabras.

La búsqueda ignora mayúsculas, acentos y guiones, y exige que todas las palabras aparezcan
(en cualquier orden) en el título, código, marca, categoría o colores. Se reconocen alias de
marca (`old navy`, `oldnavy`, `new balance`, `newbalance`, `jnbo`, `nb`, `adidas`, `nike`, `coach`,
`aeropostale`, `fossil`, `michael kors`, `guess`, `puma`) y el comando `/marca <nombre>`
(p. ej. `/marca coach chaqueta`). El comando
`/genero <mujer|hombre|niños|unisex>` filtra por género; al buscar `mujer` u `hombre` se incluyen
también los productos `Unisex` (los `gender neutral` cuentan como Unisex), y ambos filtros se pueden
combinar en cualquier orden con texto (`/marca coach /genero hombre`, `/genero mujer /marca puma`,
`/marca old navy mujer descuento`). Las palabras
`descuento`, `reciente` y `barato` ordenan por mayor descuento, más recientes o menor precio.

El bot consulta el catálogo ya guardado en D1, no busca ofertas nuevas en las tiendas,
y devuelve hasta 20 coincidencias (en varios mensajes si hace falta) con título, código,
marca, categoría, género (inferido de categoría y título), colores, precio de oferta vs. original, % de descuento, total estimado en
colones, solo miembros, fecha de primera detección, última vez visto y tallas. Son datos
históricos y pueden haber cambiado; la consulta no necesita IA. Las fotos no se utilizan
para buscar productos.

### Sale Hunter de Adidas

**Orden de ejecución:** primero actualiza la sesión (`npm run session:refresh`, genera
`session.json`) y después ejecuta el hunter. `npm start` ejecuta Adidas, Nike, Old Navy y New Balance; para ejecutar
solo Adidas usa `npm start -- --store=adidas`. Sin un `session.json` válido Adidas falla y
registra el fallo en D1, pero Nike puede continuar.

```powershell
cd sale-hunter
npm run session:refresh
npm start
cd ..
```

`npm start` es la corrida orquestada con configuración y sincronización a D1.
`npm run hunt:adidas` ejecuta la prueba independiente del provider
(10% de descuento mínimo, una página) y guarda el manifiesto; no sincroniza ofertas, pero sí
registra fallos de sesión/HTTP en D1.

Para una consulta independiente:

```powershell
cd sale-hunter
npm run hunt:adidas
cd ..
```

El hunter abre la página pública con Playwright visible (`headless: false`), intercepta JSON HTTP
200 de rutas del catálogo o payloads que contengan listas de productos, e ignora JSON ajeno como
telemetría. Si no obtiene productos, espera hasta 15 segundos por tarjetas renderizadas antes de
usar el DOM como respaldo. No depende de una ruta `/_next/data/{buildId}`. `session.json` sigue
guardando cabeceras para las consultas HTTP de disponibilidad y no se versiona; el `buildId` es
opcional para el hunter.

Puedes actualizar las cabeceras con Playwright:

```powershell
cd sale-hunter
# Opcional; por defecto abre https://www.adidas.com/us/sale
$env:ADIDAS_SESSION_URL = 'https://www.adidas.com/us/sale'
npm run session:refresh
```

El script espera `networkidle` (o `domcontentloaded` con CDP), requiere HTTP 200 y espera
hasta 30 segundos adicionales por contenido visible antes de reemplazar el JSON; incluye el
`buildId` solo si la página lo expone. Si falla, conserva el archivo previo.
El `Referer` guardado es la URL final sin credenciales, query ni fragmento; no se copian cookies
ni estado del navegador.

Por defecto, el hunter y `session:refresh` abren Chrome con un perfil persistente en
`.browser-profile` (personalizable con `BROWSER_PROFILE_DIR`) y cierran ese contexto al terminar.
Para usar Chrome con depuración remota en `127.0.0.1:9222` y el perfil separado
`C:\chrome-debug`, agrega `CDP_ENDPOINT=http://127.0.0.1:9222` a `sale-hunter\.env`.
El archivo es local y está excluido de Git; no reemplaza variables ya definidas en la
terminal. Luego ejecuta:

```powershell
cd sale-hunter
npm run cdp:start
# Inicia sesión en Adidas en la ventana abierta, si corresponde.
npm run session:refresh
npm start
```

Para volver al perfil persistente administrado por Sale Hunter, elimina `CDP_ENDPOINT`
de `sale-hunter\.env` y, si también está definida en la terminal, ejecuta
`Remove-Item Env:CDP_ENDPOINT`.

El comando reutiliza un Chrome CDP que ya responde en ese puerto; no sustituye ni cierra el
navegador existente. Inicia sesión manualmente en ese perfil si corresponde. Chrome puede exigir un directorio
distinto del perfil predeterminado para activar depuración remota. Con CDP se usa el primer
contexto existente y se abre una pestaña nueva; al terminar solo se cierra esa pestaña y se
desconecta Playwright, sin cerrar Chrome ni otras pestañas. Si la conexión falla, el comando
termina con error sin iniciar otro navegador. `session:refresh` también usa CDP cuando está
definida la variable. El endpoint de depuración permite controlar el navegador y acceder a su
sesión: mantenlo únicamente en loopback y no lo compartas.

`session.json` sigue siendo necesario para las cabeceras de disponibilidad. Las consultas
HTTP separadas no heredan automáticamente las cookies de Chrome. La conexión CDP no garantiza
que Adidas permita el acceso ni un valor específico de `navigator.webdriver`.
Las tallas se consultan en `https://www.adidas.com/api/products/<ID>/availability?sitePath=us`:
solo se incluyen las variantes marcadas `IN_STOCK`. Ante un error no bloqueante de esa API,
el hunter intenta leer las tallas visibles y habilitadas de la página pública del producto en
Chrome. Si la API devuelve 403 o 429, el hunter pasa a las páginas públicas y deja de emitir
solicitudes directas a ese endpoint durante la ejecución; la página podría generar sus propias
solicitudes. Se respeta `Retry-After` si está presente; si exige una espera mayor de 60 segundos
o es inválido, se detiene. Si la página pública devuelve 403 o 429, o solicita una verificación,
se detiene. Si no se reconoce la interfaz, las tallas quedan sin verificar; eso no significa
que el producto esté agotado.

```json
{
  "headers": {
    "User-Agent": "FacilitaCR-SaleHunter/1.0 (+https://github.com/greivinson/facilita-cr)",
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.adidas.com/us/sale",
    "x-nextjs-data": "1"
  },
  "buildId": "valor-vigente"
}
```

Incluye solo cabeceras permitidas; el cliente rechaza cookies y no automatiza páginas de
verificación. Si falta o es inválido, `session.json` debe incluir `headers` válidos; `buildId`
puede omitirse. Una respuesta no-200 de la navegación principal o una ruta reconocida del
catálogo detiene el hunter; los JSON de rutas ajenas al catálogo se ignoran. Los fallos
se guardan como corrida `fallida` en `corridas_escaneo`; el código HTTP y la causa quedan en
`detalles_json`. No se reintentan respuestas de bloqueo. Las consultas de disponibilidad
conservan timeout de 10 segundos y pausa aleatoria de 2–5 segundos.

Las páginas con mensajes como `unable to give you access` o `security issue was automatically
identified` se detienen antes del respaldo DOM y se registran con `estado: "fallida"` y
`detalles_json.errorCode: "access_denied"`.

La corrida orquestada usa `top-sellers`, cuatro páginas por defecto (48 artículos por página,
hasta 192 productos) y un descuento mínimo de 10%. El provider deduplica y ordena por mayor
descuento primero, usando el precio más bajo como desempate, antes de consultar disponibilidad;
verifica tallas solo para las 30 mejores ofertas. La ejecución
independiente usa sus valores de prueba: una página y 10% mínimo. Las fallas de tallas se conservan
como `sizesChecked: false`; los precios exclusivos para miembros se omiten por defecto. El filtro
`sale_percentage_en_us` no está habilitado porque falta confirmar que el endpoint actual lo acepte.

Si una etapa falla, Sale Hunter crea un JSON por corrida en `sale-hunter/logs/`, indicando
hunter, etapa, mensaje, URL saneada y, cuando existe, estado HTTP y encabezados diagnósticos
seleccionados. Puede incluir hasta 4 KB del cuerpo de una página de verificación; las respuestas
HTTP distintas de 200 del cliente de disponibilidad se registran sin cuerpo. No registra encabezados de solicitud,
cookies ni credenciales. La carpeta está excluida de Git.

Las ofertas se sincronizan con D1 en `ofertas`; los triggers registran cambios de precio en
`ofertas_historial_precios`. Cada corrida también se guarda en `corridas_escaneo`; la identidad
estable es proveedor + mercado + ID externo en `productos_tienda`, sus tallas/SKU se registran en
`variantes_producto` y cada precio visto se conserva en `observaciones_producto`. Así se puede
consultar el mínimo histórico sin usar el precio como identidad del producto. `membersOnly`,
`sizesChecked`, tallas y el precio se guardan por observación; un valor de disponibilidad nulo
significa que no se pudo verificar el inventario.

La corrida escribe un manifiesto de hasta 30 promociones, incluyendo `scanRunId`, `scanStatus`,
URL de producto y URL de imagen, en la ruta siguiente. Un estado HTTP distinto de 200 se refleja
como fallo y el comando termina con código de error; no se presenta como una corrida exitosa:

```text
C:\Users\angec\OneDrive\Documents\Facilita-CR\adidas\YYYY-MM-DD\promos.json
```

Define `ADIDAS_EXPORT_DIR` para cambiar la carpeta raíz. El escaneo **no descarga imágenes
automáticamente**: la descarga queda desacoplada para que un error o timeout de imágenes no
interrumpa la consulta de tiendas.

Tras sincronizar D1, la corrida orquestada agrega `comparacion` a cada promoción del manifiesto:

- `observacionAnterior` contiene el precio, precio original, descuento, moneda, fecha y corrida
  de la última observación previa; `null` significa que no se conoce, no que sea igual al precio
  original publicado. `fechaAproximada` identifica una observación recuperada.
- `coincideUltimaPromocion` compara precio final y porcentaje con esa observación (`null` si no
  existe). `coincideHistorial` indica si alguna observación anterior coincide para el mismo
  proveedor, mercado y producto. Esto no demuestra que la oferta haya sido publicada.
- `historialAntiguoSinMercado` es solo una referencia no verificada: la tabla antigua no guarda
  mercado. `porcentajeCalculado` permite contrastar el descuento anunciado con los precios;
  `porcentajeDifiere` señala diferencias mayores a 0,5 puntos porcentuales, sin afirmar cuál es
  correcto. No se modifican los valores originales ni se cuenta con nombre o código de promoción.

La conciliación repara observaciones faltantes sin repetir incrementos ni sobrescribir snapshots;
si falta el producto, también lo crea cuando el manifiesto contiene los datos necesarios. La fecha
de una observación recuperada se aproxima al inicio de la corrida. Si falta el snapshot de oferta,
hay tallas verificadas que requieren reconstruir variantes, o existe un conflicto, falla
explícitamente sin intentar una reparación ambigua. El historial y estado de una corrida incompleta
se conservan; el manifiesto solo contiene hasta 30 promociones y no reconstruye las restantes.

Si la sincronización o conciliación falla, se registra el error y el comando termina con código
distinto de cero. D1 y el archivo no forman una transacción conjunta: si falla la escritura del
archivo después de reparar D1, se puede reintentar sin duplicar la reparación.

Para verificar las tallas aún desconocidas de un manifiesto Adidas existente y actualizar sus
observaciones históricas, desde `sale-hunter`:

```powershell
# Con CDP_ENDPOINT configurado en sale-hunter\.env:
npm run sizes:update -- "C:\ruta\promos.json"
# Opcional: empezar por un producto del manifiesto.
npm run sizes:update -- "C:\ruta\promos.json" --first IE0552
# Si una ejecución anterior ya recibió un bloqueo de la API, reanudar sin consultarla.
npm run sizes:update -- "C:\ruta\promos.json" --page-only
```

La fecha y origen reales de la verificación se guardan por separado de la fecha de precios;
el estado original de la corrida no cambia. No se actualiza `ofertas`, pues esa tabla no
identifica el mercado. Si las tallas vienen de la página, las variantes anteriores no visibles
no se marcan agotadas, ya que el DOM podría no mostrar la lista completa. Si falla después de escribir en D1, el archivo
`promos.json.sizes-pending.json` permite reanudar con el mismo comando; no lo elimines antes
de resolver la actualización pendiente. La operación se detiene ante un bloqueo y conserva
los resultados ya verificados.

Para conciliar un manifiesto existente con D1, desde la raíz:

```powershell
node --input-type=module -e "import { reconcilePromoManifest } from './sale-hunter/promo-reconciliation.js'; console.log(await reconcilePromoManifest(process.argv[1]));" "C:\ruta\promos.json"
```

La operación modifica D1 si hay registros recuperables y actualiza el manifiesto indicado. No
ejecutes otra corrida que escriba el mismo archivo diario simultáneamente: la comprobación de
cambio de corrida no es un bloqueo entre procesos. La ejecución independiente `hunt:adidas`
no sincroniza ni concilia promociones.

### Sale Hunter de Nike

Desde `sale-hunter`, ejecuta las tiendas predeterminadas con `npm start` o solo Nike con:

```powershell
# Para permitir el respaldo de tallas en la página, configura CDP_ENDPOINT
# en sale-hunter\.env e inicia Chrome si no está abierto:
npm run cdp:start
npm start -- --store=nike
# Ejemplo: acotar colecciones, páginas por colección y consultas de tallas.
npm start -- --store=nike --nike-collections=cyber,mens-sale-best --nike-pages=2 --nike-size-checks=10
```

Nike no necesita `session.json`. Por defecto consulta `cyber`, `mens-sale-best`,
`womens-best` y `mens-best`, hasta 4 páginas de 24 por colección, y verifica las
tallas de hasta 30 ofertas. `--nike-pages` acepta 1–100 y `--nike-size-checks` 0–1000;
`--min-discount=10` configura el descuento mínimo para las tiendas seleccionadas.
Las API de Nike son externas y pueden cambiar. Ante un cruce de tallas incompleto, el
hunter consulta la página pública mediante CDP; si CDP no está disponible o el contenido
no es confiable, registra el fallo y conserva las tallas desconocidas. Un bloqueo o
verificación detiene Nike, sin intentar evadirlo. El perfil de Chrome puede enviar sus
cookies normales a Nike; no se copian al manifiesto.
Las tallas con `sizesSource: "pagina"` son solo las visibles y habilitadas; la página
podría no mostrar todas las variantes. El diseño las identifica como tallas visibles y
no se marcan como agotadas las variantes anteriores que no aparecen.
Los códigos promocionales se guardan como texto informativo, sin aplicarlos al precio.

La corrida escribe hasta 30 promociones en `<raíz>\nike\YYYY-MM-DD\promos.json` y
sincroniza y concilia D1 con un ID propio. Configura `NIKE_EXPORT_DIR` o
`FACILITA_EXPORT_DIR` para cambiar la raíz; usa la misma raíz en `image-job`.
`npm run hunt:nike` consulta una página por colección y verifica hasta 30 tallas, pero
no sincroniza ni concilia D1. Ambos comandos escriben en la misma ruta diaria: una
corrida posterior reemplaza el manifiesto anterior. `sizes:update` solo admite
manifiestos de Adidas.

### Sale Hunter de Old Navy

Desde `sale-hunter`, la primera opción consulta el catálogo y escribe únicamente el
manifiesto; no consulta ni modifica D1 ni descarga imágenes:

```powershell
npm run hunt:old-navy
npm run hunt:old-navy -- --old-navy-pages=5 "--old-navy-cuotas=mujer:20,hombre:15,ninos:15,bebes:10"
# Flujo orquestado: consulta configuración y sincroniza D1 si el escaneo terminó completo.
npm start -- --store=old-navy
# Después de autorizar D1 e imágenes, desde image-job:
npm run daily -- --only=old-navy
```

La carpeta es `<raíz>\old-navy\YYYY-MM-DD`; `OLD_NAVY_EXPORT_DIR` o
`FACILITA_EXPORT_DIR` cambian la raíz. Cada corrida puede reemplazar el manifiesto
del mismo día. Por defecto selecciona hasta 30 ofertas de mujer y 30 de hombre
(niños y bebés quedan en 0, pero se pueden activar con `--old-navy-cuotas`); no rellena
faltantes con otra categoría. Se excluyen medias, guantes, gorros, headbands,
stockings, bolsas, bufandas, decoración navideña y accesorios. `--min-discount=5` es el mínimo predeterminado y `--old-navy-pages`
limita las páginas por departamento (30 por defecto, máximo 100).

La página pública solicita el catálogo JSON de Gap desde un navegador Chrome
aislado; el hunter utiliza el ID de color para asociar precios e imagen y excluye
tipos de precio no verificados. No suma códigos, membresías ni descuentos sujetos
a un mínimo de compra. Las tallas se leen de la ficha pública de cada promo
(`window.__PRODUCT_PAGE_STATE__`, SKUs con inventario por color), uniendo los
ajustes Regular, Tall y Petite (p. ej. `Tall M`); las agotadas se omiten y las
promos sin ninguna talla disponible se descartan. Si una ficha no se puede leer,
la promo queda con `sizesChecked: false` y una advertencia en
`scanStatus.sizeWarnings`. Los tipos de producto ambiguos o incompatibles
con el departamento se omiten y se registran en `scanStatus.ambiguousTypes`.
Si hay bloqueo, error o se alcanza el límite de páginas, el manifiesto queda
incompleto y el orquestador no sincroniza ni concilia Old Navy en D1.
La disponibilidad y los precios pueden cambiar después del escaneo.

### Sale Hunter de New Balance

Joe's New Balance Outlet (`www.joesnewbalanceoutlet.com`, Salesforce Commerce Cloud) se
registra como proveedor `New-Balance` con carpeta `new-balance`. La página `/idme/idme.html`
solo muestra el descuento de ID.me; las ofertas se leen de `/men/deals/` y `/women/deals/`.
El sitio bloquea peticiones sin navegador (HTTP 403), por lo que el hunter usa Chrome real
(`launchBrowserContext`: CDP si `CDP_ENDPOINT` está disponible, como Adidas/Nike, o perfil
persistente) y hace pausas entre peticiones. Ante 403, error o límite de páginas marca el
escaneo como incompleto y el orquestador no sincroniza ni concilia New Balance en D1.

```powershell
npm run hunt:new-balance
npm run hunt:new-balance -- --new-balance-pages=5 "--new-balance-cuotas=calzado:20,ropa:10,accesorios:5"
npm start -- --store=new-balance
npm run daily -- --only=new-balance
```

Cada corrida escribe en `<raíz>\new-balance\YYYY-MM-DD\promos.json`
(`NEW_BALANCE_EXPORT_DIR` o `FACILITA_EXPORT_DIR` cambian la raíz). El catálogo se pagina con
`?start=<inicio>&sz=100` (hasta 10 páginas por categoría con `--new-balance-pages`); las
tarjetas se leen del HTML (nombre, categoría/género, precio original y de oferta, badges,
aviso de promoción e imagen) y el detalle se verifica con la API JSON
`/on/demandware.store/Sites-JNBO-Site/en_US/Product-Variation?pid=<id>&quantity=1`.

- **Cuotas:** `calzado:60, ropa:60, accesorios:25` (máx. 145; `--new-balance-cuotas=clave:n,...`).
  No se rellenan faltantes con otro grupo. No hay categoría ni cuota para niños/kids: no se
  escanean `/kids/deals/` y se descartan los productos infantiles. También se excluyen los
  zapatos de deportes específicos: béisbol/sóftbol, fútbol americano, soccer, lacrosse, track &
  field, cleats, spikes y turfs, además de los modelos de rendimiento `FreezeLX`, `BurnX`,
  `SuperComp SD-X/MD-X/PWR-X` y `Flite-S` aunque la web los clasifique en otra categoría; las
  medias (`socks`), los accesorios de cabeza y manos (`hats`, `caps`, `beanies`, `headwear`,
  `visors`, `gloves`, `mittens`) y la ropa interior amplia (`underwear`, `underpants`, `briefs`,
  `boxers`, `panties`, `bras`, `bralettes`, `lingerie`, `shapewear`, `undershirts`, `camisoles`),
  con contadores `excludedKids`, `excludedSports`, `excludedSocks`, `excludedHeadwear` y
  `excludedUnderwear` en `scanStatus`.
  `/top-gifts/` es opcional (`--new-balance-gifts=1`). Final Sale no se usa como fuente.
- **Género:** se guarda como dato por oferta (`Hombre`, `Mujer`, `Unisex`) desde la categoría
  de la tarjeta (incluye `Gender Neutral` como Unisex); no es una cuota.
- **Tallas:** se leen de `variationAttributes.size` (`selectable: true`) de la variación del
  estilo/color seleccionado (o de un estilo alternativo si el precio no coincide), con
  `sizesSource: "ficha"`; las promos sin tallas disponibles se descartan y las fichas que
  fallan quedan con `sizesChecked: false` y aviso en `scanStatus.sizeWarnings`. Si el producto
  tiene varios anchos, la talla conserva el ancho seleccionado cuando no es «Standard».
- **Descuento:** precio de lista frente a precio de oferta vigente; mínimo `--min-discount=5`.
  Las promociones extra en bolsa («Extra 40% off…», «Extra 50% off…») y el 10 % de ID.me se
  guardan como texto informativo (`badge`/`promotions`) y **no** se suman al precio ni al
  descuento.
- **Bloqueo:** un 403 o la página «Oops! Something went wrong» detienen el escaneo; no se
  reintenta evadiendo la protección.

### Sale Hunter de Simon

Simon (shop.simon.com) soporta seis marcas: Coach Outlet, Aeropostale, Fossil,
Michael Kors, Guess (la colección de Shopify se llama `store-guess-factory`) y Puma.
Cada una escribe su propio manifiesto y usa un `provider` distinto en D1,
por lo que pueden correr el mismo día sin sobrescribirse. Desde `sale-hunter`:

El valor de `--store` usa el nombre del proveedor. Los nombres cortos siguen aceptándose:

| `--store` canónico | Alias aceptados | `provider` en D1 |
|---|---|---|
| `simon-coach` | `coach`, `simon` | `Simon-Coach` |
| `simon-aeropostale` | `aero` | `Simon-Aeropostale` |
| `simon-fossil` | `fossil` | `Simon-Fossil` |
| `simon-michael-kors` | `mk` | `Simon-Michael-Kors` |
| `simon-guess` | `guess`, `gf` | `Simon-Guess` |
| `simon-puma` | `puma` | `Simon-Puma` |

Las banderas de cuotas y páginas conservan el nombre corto de cada marca
(`--coach-cuotas`, `--aero-cuotas`, `--fossil-cuotas`, `--mk-cuotas`, `--guess-cuotas`, `--puma-cuotas`
y sus `-pages`).

Puma consulta `store-puma` con descuento mínimo de 5 % y cuotas máximas de 30
ofertas de calzado, 20 de ropa y 10 de accesorios. Incluye productos infantiles
en ropa y calzado; las demás categorías se agrupan en accesorios y el manifiesto
registra su procedencia. No se rellenan cuotas faltantes con otras categorías.
Se omiten colores con precio comparativo o imagen no verificable y se reportan
las advertencias; tallas ambiguas no se presentan como verificadas.

```powershell
# Solo manifiesto local, sin D1 ni descarga de imágenes:
npm run hunt:puma
npm run hunt:puma -- --puma-pages=30 "--puma-cuotas=calzado:30,ropa:20,accesorios:10"
# Flujo completo con un nuevo escaneo, sincronización y conciliación D1:
npm start -- --store=simon-puma
# Posteriormente, desde image-job:
npm run daily -- --only=simon-puma
```

El límite inicial de 20 páginas se puede modificar con `--puma-pages` en ambos
comandos; si se alcanza antes del fin del catálogo, el escaneo se marca incompleto.
Ejecutar el flujo completo vuelve a escanear y puede reemplazar el manifiesto diario.

```powershell
# Solo manifiesto local; no sincroniza ni concilia promociones en D1.
npm run hunt:coach
# Corrida completa con sincronización y conciliación D1 (provider Simon-Coach).
npm start -- --store=simon-coach
# Limitar páginas o cambiar el descuento mínimo.
npm start -- --store=simon-coach --coach-pages=10 --min-discount=15
# Cambiar solo algunas cuotas; las demás conservan sus valores predeterminados.
npm run hunt:coach -- "--coach-cuotas=ropa:10,bolsos:15"
npm start -- --store=simon-coach "--coach-cuotas=ropa:10,bolsos:15"
```

Los nombres anteriores de Coach siguen funcionando como alias: `hunt:simon` ejecuta el
mismo `hunters/simon-coach.js`, y `--store=simon`, `--store=coach`, `--simon-cuotas` y
`--simon-pages` apuntan a la misma marca y al mismo `provider` `Simon-Coach`.

Aeropostale tiene sus propios comandos y cuotas:

```powershell
# Solo manifiesto local; no sincroniza ni concilia promociones en D1.
npm run hunt:aero
# Corrida completa con sincronización y conciliación D1 (provider Simon-Aeropostale).
npm start -- --store=simon-aeropostale
# Limitar páginas o cambiar el descuento mínimo.
npm start -- --store=simon-aeropostale --aero-pages=5 --min-discount=20
# Cuotas propias de Aeropostale.
npm run hunt:aero -- "--aero-cuotas=ropa:20"
npm start -- --store=simon-aeropostale "--aero-cuotas=ropa:20,otros:2"
```

Fossil tiene los suyos, con grupos adaptados a su catálogo:

```powershell
# Solo manifiesto local; no sincroniza ni concilia promociones en D1.
npm run hunt:fossil
# Corrida completa con sincronización y conciliación D1 (provider Simon-Fossil).
npm start -- --store=simon-fossil
# Limitar páginas o cambiar el descuento mínimo.
npm start -- --store=simon-fossil --fossil-pages=2 --min-discount=20
# Cuotas propias de Fossil.
npm run hunt:fossil -- "--fossil-cuotas=joyeria:20"
npm start -- --store=simon-fossil "--fossil-cuotas=joyeria:20,bolsos:10"
```

Michael Kors tiene sus propios comandos y seis grupos:

```powershell
# Solo manifiesto local; no sincroniza ni concilia promociones en D1.
npm run hunt:mk
# Corrida completa con sincronización y conciliación D1 (provider Simon-Michael-Kors).
npm start -- --store=simon-michael-kors
# Limitar páginas o cambiar el descuento mínimo.
npm start -- --store=simon-michael-kors --mk-pages=3 --min-discount=20
# Cuotas propias de Michael Kors.
npm run hunt:mk -- "--mk-cuotas=bolsos:20"
npm start -- --store=simon-michael-kors "--mk-cuotas=bolsos:20,calzado:10"
```

Guess usa tres grupos y un umbral propio de 5 % (el resto de marcas sigue en 10 %),
porque su inventario disponible es muy limitado:

```powershell
# Solo manifiesto local; no sincroniza ni concilia promociones en D1.
npm run hunt:guess
# Corrida completa con sincronización y conciliación D1 (provider Simon-Guess).
npm start -- --store=simon-guess
# Limitar páginas o volver al umbral de 10 %.
npm start -- --store=simon-guess --guess-pages=10 --min-discount=10
# Cuotas propias de Guess.
npm run hunt:guess -- "--guess-cuotas=ropa:15"
npm start -- --store=simon-guess "--guess-cuotas=ropa:15,accesorios:3"
```

`npm start` sin opciones ejecuta Adidas, Nike, Old Navy y New Balance; las marcas de Simon se
ejecutan solo de forma explícita. El catálogo
público Shopify se consulta sin clave ni sesión; se verifica la moneda USD en
`meta.json`. Coach Outlet consulta hasta 20 páginas de 48 productos; Aeropostale,
Fossil y Michael Kors usan páginas de 250; Guess también usa 250, pero su catálogo
ocupa unas 20 páginas (4 888 productos), así que el valor por defecto es 25. Si se
alcanza el límite con una página llena, la corrida queda incompleta. Los productos
repetidos se deduplican, pero un catálogo que cambia durante la paginación puede
omitir productos. Ante un bloqueo, desafío, moneda distinta o datos ambiguos se
registra el error y no se intenta eludir la restricción. Un `429` con `Retry-After` de
hasta 120 s se reintenta como máximo dos veces por solicitud, respetando la espera
indicada; si el límite persiste, o no indica un tiempo válido, la corrida se detiene.
Simon puede cambiar o limitar el acceso en cualquier momento.

Cada oferta representa un producto y color, con el menor precio disponible.
Las tallas mostradas son solo las disponibles para ese precio y precio original,
no todas las del color; las variantes no mostradas no se marcan agotadas en D1.
Las dimensiones de bolsos y `One Size` no se presentan como tallas de vestimenta.
En pantalones y shorts se reconoce `Waist Size`; `Hat Size` se acepta solo si
es la única opción de talla y sus valores parecen tallas de vestimenta.
Las opciones ambiguas se reportan en consola y en `scanStatus.sizeWarnings` y
se mantienen como tallas desconocidas.
La URL selecciona una variante y la imagen corresponde al color cuando está
disponible. Precio y disponibilidad pueden cambiar antes de comprar.

Las cuotas predeterminadas de **Coach Outlet** son `ropa:20`, `calzado:20`, `bolsos:10`,
`accesorios:5`, `hogar-viaje:3`, `joyeria:10` y `otros:5` (máximo 73). Las de
**Aeropostale** son `ropa:50` y `otros:5` (máximo 55), porque su catálogo actual es
solo de ropa. Las de **Fossil** son `relojes:30`, `joyeria:20`, `bolsos:13` y
`accesorios:10` (máximo 73): su catálogo es de relojes, joyería, bolsos y accesorios,
sin ropa, calzado ni hogar. Las de **Michael Kors** son `bolsos:30`, `calzado:15`,
`ropa:10`, `relojes:8`, `accesorios:6` y `joyeria:4` (máximo 73): su grueso son bolsos
y calzado, con moda, relojes y joyería. Las de **Guess** son `ropa:25`,
`accesorios:5` y `calzado:1` (máximo 31): su catálogo es enorme pero casi todo está
agotado, y el umbral propio de 5 % recupera las ofertas que el 10 % descarta. Se prioriza
el descuento dentro de cada grupo; cada color cuenta por separado. Si falta oferta
en un grupo, no se completa con otros. En Coach Outlet, Aeropostale y Michael Kors,
`home/*` se clasifica como hogar/viaje (Michael Kors lo suma a accesorios) y las rutas
que contienen un segmento de relojes (`watch`, como
`women/accessories/womens-watches/watch-bands`) se clasifican como joyería, salvo en
Fossil y Michael Kors, donde van a `relojes`. Guess usa solo tres grupos:
`ropa` (`clothing`, `boys-clothing`, `girls-clothing`, `baby-toddler-clothing`),
`calzado` (`shoes`) y `accesorios` (todo lo demás: bolsos, joyería, relojes, billeteras,
gafas, gorros, cinturones, fragancias y hogar). El manifiesto conserva la categoría original, añade
`categoryGroup` y muestra en `categorySummary` la cuota, disponibles, seleccionadas
y faltantes por grupo. Las cifras se refieren a lo escaneado, y `scanComplete`
indica si el escaneo terminó sin errores. Las cuotas aceptan enteros no negativos,
incluido cero; nombres desconocidos, repetidos o valores inválidos se rechazan.

Aeropostale reconoce `Men's Pants Size`, `Women's Pants Size`, `Pants Size` y
`Waist Size` con valores como `"30 x 32"`, `"US 28 Regular"` o `"27\" Waist"`;
solo valida que el valor no esté vacío, no supere 30 caracteres y no se repita.
Cuando un color no tiene precio comparativo verificable, Aeropostale y Fossil omiten
ese color y lo registran en `scanStatus.priceWarnings`; Coach Outlet conserva la regla estricta
que descarta el producto completo. En todos los casos los avisos de talla se guardan en
`scanStatus.sizeWarnings`.

Fossil identifica sus productos por el prefijo `Fossil` del título o, si falta, por el
tag `brand_Fossil` de Shopify: parte de su joyería no repite la marca en el título. Su
catálogo actual no declara opciones de talla, así que las promociones quedan con
`sizesChecked: false` y los diseños muestran «Consultar tallas». Fossil no usa los
grupos de Coach: cualquier ruta con un segmento `watch` va a `relojes`, cualquier
segmento `jewel*` (incluida `men/accessories/mens-jewelry`) va a `joyeria`, y
`home/*` y `handbags` van a `bolsos`; el resto (gafas, billeteras, tarjeteros, cinturones)
va a `accesorios`.

Michael Kors se identifica solo por el tag `brand_Michael Kors`: sus títulos no llevan
la marca. Reconoce `Shoe Size` (v. gr. `US 7`, `US 12`), `Size` y `Color`, así que las
tallas se verifican igual que en Coach. Muchas variantes tienen precio comparativo igual
al de venta; esos colores se omiten y se registran en `scanStatus.priceWarnings`.
Sus grupos son `bolsos` (`handbags`), `calzado` (`shoes`), `ropa` (`clothing`),
`relojes` (cualquier segmento `watch`), `joyeria` (cualquier segmento `jewel`) y
`accesorios` (billeteras, tarjeteros, gafas, cinturones y viaje).

Guess se identifica solo por el tag `brand_Guess Factory`: apenas 30 de sus
4 888 títulos empiezan con la marca. Reconoce `Women's Clothing Size`,
`Men's Clothing Size`, `Shoe Size`, `Men's Pants Size`, `Waist Size`, `Girls Size`,
`Boys Size` y `Baby & Toddler Size`; las tallas infantiles quedan fuera porque hoy
esos productos no tienen inventario. Su umbral mínimo es 5 % y, como en Michael Kors,
los colores con precio comparativo igual al de venta se omiten y se registran en
`scanStatus.priceWarnings`.

Los comandos escriben las promociones seleccionadas en
`<raíz>\simon-coach\YYYY-MM-DD\promos.json` (Coach Outlet),
`<raíz>\simon-aeropostale\YYYY-MM-DD\promos.json` (Aeropostale),
`<raíz>\simon-fossil\YYYY-MM-DD\promos.json` (Fossil),
`<raíz>\simon-michael-kors\YYYY-MM-DD\promos.json` (Michael Kors) y
`<raíz>\simon-guess\YYYY-MM-DD\promos.json` (Guess); una corrida posterior
del mismo día puede reemplazar ese archivo. En D1, Coach Outlet usa el proveedor
`Simon-Coach`, Aeropostale `Simon-Aeropostale`, Fossil `Simon-Fossil`, Michael Kors
`Simon-Michael-Kors` y Guess `Simon-Guess`. La migración
`20261211_renombrar_proveedor_guess.sql` renombró los datos anteriores de Guess,
que se llamaban `Simon-Guess-Factory`. La carpeta `<raíz>\simon\` y el proveedor `Simon` son históricos:
la migración `20261210_renombrar_proveedor_simon_coach.sql` renombró los datos
anteriores de Coach a `simon-coach`. Configura `SIMON_EXPORT_DIR` o
`FACILITA_EXPORT_DIR` para
la raíz y usa la misma raíz con `image-job`. Desde `image-job`, `npm run daily`
procesa los manifiestos de la fecha actual de Costa Rica y genera diseños.
No se añade una suscripción Shopify, pero D1, la IA y otros servicios existentes
pueden tener límites o costos propios.

### Downloader de imágenes

[`sale-hunter/image-downloader.js`](sale-hunter/image-downloader.js) exporta `downloadImage`
para una URL y `downloadImages` para un array. Solo acepta URLs HTTPS de hosts públicos,
limita cada imagen original a 10 MB y cada petición HTTP a 10 segundos por defecto.
Convierte imágenes JPEG, PNG, GIF, WebP o AVIF a JPG (calidad 80 por defecto) o PNG, limitando
las dimensiones a 1600 × 1600 para reducir el tamaño. El paralelismo predeterminado es 2.
Los resultados incluyen el éxito o el error de cada URL; no se reintentan bloqueos ni errores.

Ejemplo desde la raíz en PowerShell:

```powershell
$destino = "C:\Users\angec\OneDrive\Documents\Facilita-CR\adidas\2026-11-26"
node .\sale-hunter\image-downloader.js --batch jpg $destino "https://sitio-publico.example/imagen1.webp" "https://sitio-publico.example/imagen2.avif"
```

Para importarlo desde un módulo dentro de `sale-hunter`:

```js
import { downloadImages } from './image-downloader.js';

const results = await downloadImages(urls, destinationDirectory, {
  format: 'jpg',
  quality: 80,
  concurrency: 2,
  timeoutMs: 10_000,
});
```

El downloader usa Sharp para decodificar, redimensionar y volver a codificar la imagen. Esa
dependencia requiere Node 20.9+, y Wrangler 4.166 requiere Node 22.12+; por eso el proyecto
estandariza en Node 22.12 o superior.

### Job de imágenes para AGY

[`image-job/`](image-job) es un job independiente que consume el manifiesto sin consultar de nuevo
la tienda. Instala primero las dependencias del downloader compartido y ejecútalo con la ruta
explícita del manifiesto:

```powershell
cd sale-hunter
npm ci
cd ..\image-job
npm run download -- "C:\Users\angec\OneDrive\Documents\Facilita-CR\adidas\YYYY-MM-DD\promos.json" jpg
```

Por defecto, las imágenes y un reporte JSON quedan junto al manifiesto, dentro de la carpeta
`adidas\YYYY-MM-DD`. El job omite archivos ya descargados con la misma URL, intenta de nuevo los
fallidos y sale con código distinto de cero si alguna descarga falla. También puede usar PNG:

```powershell
npm run download -- "C:\ruta\promos.json" png
```

Para procesar automáticamente el `promos.json` del día de Costa Rica de cada hunter y crear
diseños promocionales, primero aplica a D1 la migración
[`20261129_tipo_cambio_fecha_fuente.sql`](database/migrations/20261129_tipo_cambio_fecha_fuente.sql)
**una sola vez**. La aplicación no ocurre automáticamente. En `Templates\branding.json`, bajo
la raíz de exportación, crea la configuración local de marca y contacto usando como guía
[`branding.example.json`](image-job/branding.example.json); reemplaza todos los marcadores.
Estos datos no deben subirse al repositorio.

Para aplicar la migración cuando corresponda, desde `database`:

```powershell
..\telegram-worker\node_modules\.bin\wrangler.cmd d1 execute facilita-cr --remote --file=.\migrations\20261129_tipo_cambio_fecha_fuente.sql --yes
```

Desde `image-job`:

```powershell
npm run daily
# Raíz alternativa y formato opcional:
npm run daily -- "C:\ruta\Facilita-CR" png
# Descarga otra vez las fotos, incluso si hay copias en caché:
npm run daily -- --refresh
# Solo las carpetas indicadas (coma para varias, sin distinguir mayúsculas):
npm run daily -- --only=simon-aeropostale
# Separar las dos fases del proceso:
npm run daily -- --only=simon-aeropostale --skip-artwork   # solo descarga
npm run daily -- --only=simon-aeropostale --only-artwork   # solo plantilla
# Varias carpetas a la vez:
npm run daily -- --only=simon-aeropostale,simon-fossil,simon-michael-kors,simon-guess
```

`--only` filtra por nombre de carpeta y falla indicando las carpetas disponibles si
ninguna coincide. `--skip-artwork` omite la configuración de marca, el tipo de cambio,
el renderer y la generación de diseños; `--only-artwork` sí descarga (el índice local
marca las fotos existentes y no las vuelve a bajar), pero un fallo de descarga no
impide generar la plantilla y no hace fallar la corrida. Ambos flags son mutuamente
excluyentes y sin flags el comportamiento es el anterior.

La raíz predeterminada es `C:\Users\angec\OneDrive\Documents\Facilita-CR`; también se puede
configurar con `FACILITA_EXPORT_DIR`. El job busca `<raíz>\<hunter>\YYYY-MM-DD\promos.json`,
guarda fotos y `image-download-results-<scanRunId>.json` junto al manifiesto, y coloca los
diseños PNG en `promocionales\` con `artwork-results-<scanRunId>.json`. Los diseños quedan
pendientes de revisión y no se publican automáticamente.

Antes de generar, comprueba el tipo de cambio del día en `configuracion` y
`tipo_cambio_diario`. Si no está verificado, consulta `venta.valor` y `venta.fecha` en la
[API pública de Hacienda](https://api.hacienda.go.cr/indicadores/tc/dolar). Guarda por separado
la fecha de consulta en Costa Rica y la fecha efectiva de la cotización; si Hacienda devuelve la
última cotización de un día anterior, lo indica. Si la consulta o persistencia falla, detiene
la generación. La imagen muestra el precio promocional convertido a colones:
`precio de oferta USD × tipo de cambio`, redondeado al colón. La imagen indica «+ Envío»;
el importe mostrado no incluye flete ni margen de ganancia. El precio final y los costos de
envío se implementarán por separado.

El diseño se compone localmente con [`template.html`](image-job/template.html), inspirado en
la plantilla de ejemplo, y el navegador Chrome. La plantilla JPEG no se usa como fondo porque
incluye el producto y precio del ejemplo. `ai-fallback` intenta producir texto JSON usando
solo título y categoría públicos; no recibe la foto, plantilla, contacto ni precios internos.
Si falla o devuelve datos inválidos, se utiliza texto básico y se indica en el reporte.
Cuando hay tallas verificadas disponibles, el diseño las muestra en una cuadrícula; si no hay
tallas o no están verificadas, muestra «Consultar tallas». La plantilla usa Segoe UI con Arial
como alternativa y registra un error si las tallas no caben sin recortarse.

Los índices locales `.facilita-originals.json` y `.facilita-artworks.json` bajo la raíz
permiten reutilizar fotos y diseños entre días. Un cambio de precio, datos, foto, plantilla o
tipo de cambio genera un diseño nuevo sin volver a descargar necesariamente la foto; `--refresh`
fuerza una nueva descarga porque una URL puede cambiar de contenido. Si falta un archivo, se
reconstruye; si una foto registrada fue modificada, el job pide usar `--refresh`. No ejecutes
instancias simultáneas sobre la misma raíz. Los índices son locales:
para reutilizar entre equipos deben compartir la misma raíz y archivos.

El comando `download` con ruta explícita conserva su comportamiento anterior y no consulta
el tipo de cambio. El modo diario sale con código distinto de cero cuando falla una descarga
o diseño, o si la corrida del hunter fue incompleta.

Recomendación de ejecución: mantenerlo como etapa posterior y desacoplada. AGY puede invocar
`node image-job/index.js <manifestPath> jpg` cuando `npm start` termine, o correrlo/schedulearlo
por separado para reintentar sin volver a escanear Adidas. No lo ejecutes dentro del provider ni
bloquees el guardado de ofertas por un fallo de imágenes.

### Enviar diseños a Telegram desde el equipo

[`telegram-publisher/`](telegram-publisher) es una etapa local e independiente: no modifica D1,
no genera imágenes ni cambia el webhook del bot. Solo selecciona los diseños correctos del
reporte correspondiente al `promos.json` vigente de cada proveedor. Requiere escaneo completo,
reporte sin errores y PNG que coincidan con el índice de huellas; si falta algo, detiene el lote.
No envía los PNG antiguos que todavía puedan estar en `promocionales`. Si se modifica un
manifiesto, vuelve a generar los diseños antes de publicar.

Los diseños siguen marcados como **pendientes de revisión**: revisa la vista previa y los archivos
antes de autorizar explícitamente el envío. El código de la vista previa vincula la selección,
los destinos y sus estados; si cambian, debes generar otro. La vista previa no usa la red ni escribe
el registro de envíos. No existe una aprobación editorial persistente por imagen.

1. Desde `telegram-publisher`, si aún no existe `.env`, copia `.env.example` a `.env` y completa
   `TELEGRAM_PUBLISHER_BOT_TOKEN` con el token del bot existente y
   `TELEGRAM_PUBLISHER_CHAT_ID` con uno o varios IDs numéricos de **chats privados**,
   separados por comas y sin repetir, por ejemplo `123456789,987654321`. Cada destinatario
   debe iniciar una conversación con el bot. La clave de Wrangler
   desplegada no se copia automáticamente al equipo. Protege el `.env` y no lo compartas;
   tener el token local comprometería también el bot de consultas si se filtra. Se puede usar
   un bot distinto configurando su token.
2. El destinatario debe haber iniciado una conversación con ese bot. Telegram usa `chat_id`,
   **no número de teléfono**; en un chat privado el ID corresponde al ID del usuario.
   Puedes consultar tu ID en Telegram con `@userinfobot`, teniendo presente que es un bot de
   terceros al que compartes tu ID, o usar el ID que ya conoces y autorizaste en el Worker.
   No se usa `getUpdates` ni se modifica el webhook. Los grupos y canales quedan fuera de
   este servicio.
3. Configura los nombres de carpetas en `TELEGRAM_PUBLISHER_PROVIDERS` o sobrescríbelos con
   `--only`. Se exige una lista explícita; nunca se eligen todas las carpetas automáticamente.
   Por defecto se usa la fecha de Costa Rica y la misma raíz que `image-job`. `--date` acepta
   `YYYY-MM-DD`; `--root` o `FACILITA_EXPORT_DIR` permiten cambiar la raíz.

```powershell
cd telegram-publisher
# Solo la primera vez, si todavía no existe .env:
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
# Edita .env localmente antes de ejecutar; no pegues sus valores en mensajes o comandos.
node --env-file=.env index.js --only=simon-coach,simon-guess
node --env-file=.env index.js --date=2026-12-11 --only=simon-guess
# Tras revisar el resultado y los PNG, copia el código completo mostrado:
node --env-file=.env index.js --date=2026-12-11 --only=simon-guess --send=CODIGO_COMPLETO
```

La vista previa identifica los destinos como «Chat 1», «Chat 2», siguiendo el orden configurado,
sin mostrar sus IDs. El código autoriza el lote para todos los chats configurados; cambiar el
orden, un destinatario o su estado exige una vista previa nueva.

Sin credenciales también se puede ejecutar una vista previa, pero no verifica envíos anteriores
ni emite código de envío. El estado se guarda en `.facilita-telegram-publisher.json` bajo la
raíz local, sin token ni ID de chat en texto claro. La deduplicación es por bot, chat y
fingerprint del diseño, incluso entre días: un diseño ya confirmado no se vuelve a enviar al
mismo destino. Para un reenvío deliberado usa `--resend` tanto en la vista previa como en el
comando de envío. Cambiar bot, chat, selección o estado exige una nueva vista previa.

El servicio registra cada resultado. Si falla un chat, detiene ese chat y continúa con los demás;
al finalizar muestra el resultado por destino y devuelve error si alguno quedó bloqueado.
Los fallos globales de archivos, estado o bloqueo detienen toda la ejecución. El servicio
respeta `retry_after` de respuestas 429 y limita los reintentos. Un fallo de red, respuesta
ambigua o interrupción puede dejar un
envío **incierto**: Telegram pudo recibirlo aunque no se guardara la confirmación. Consulta el
chat antes de actuar; la vista previa muestra la clave del envío incierto. Después, resuélvelo
con uno de estos comandos y genera una nueva vista previa. Para encontrar también envíos
inciertos de manifiestos anteriores, consulta `--list-uncertain`. Mientras un chat tenga un
envío incierto no se le envían más imágenes, pero sí se puede continuar con los demás:

```powershell
node --env-file=.env index.js --list-uncertain
node --env-file=.env index.js --resolve=CLAVE_COMPLETA --resolution=sent
node --env-file=.env index.js --resolve=CLAVE_COMPLETA --resolution=not-sent
```

`sent` confirma manualmente que llegó; `not-sent` permite reintentar, o conserva el éxito previo
si era un reenvío. Nunca hay garantía de entrega exactamente una vez ante una interrupción.
No ejecutes dos publicadores sobre la misma raíz. Si un cierre inesperado deja
`.facilita-telegram-publisher.lock`, primero verifica que no haya ningún publicador activo;
solo entonces elimina ese archivo específico y revisa los envíos inciertos. El estado y bloqueo
son locales a la raíz compartida: no eliminarlos, copiarlos o sincronizarlos sin considerar
duplicados y ejecuciones simultáneas. OneDrive no proporciona un bloqueo distribuido entre
equipos. El envío es manual y no se inicia automáticamente después de `image-job`.

---

## 🔧 Variables de Entorno / Secretos

| Variable | Descripción | Cómo obtenerla |
|----------|-------------|----------------|
| `TELEGRAM_BOT_TOKEN` | Token del bot desplegado | @BotFather; guardar como secreto de Wrangler |
| `TELEGRAM_ALLOWED_IDS` | IDs de Telegram autorizados, separados por coma | @userinfobot; secreto de Wrangler |
| `GEMINI_API_KEY` | Credencial de Google AI | [Google AI Studio](https://aistudio.google.com/apikey); secreto del Worker y entorno local |
| `GROQ_API_KEY` | Credencial de Groq para respaldo | Consola de Groq; secreto del Worker y entorno local |
| `OPENROUTER_API_KEY` | Credencial de OpenRouter para respaldo | Consola de OpenRouter; secreto del Worker y entorno local |
| `DEEPSEEK_API_KEY` | Credencial de DeepSeek para el respaldo de pago (último recurso) | [DeepSeek Platform](https://platform.deepseek.com/api_keys); secreto del Worker y entorno local |
| `DEEPSEEK_MODEL` | Modelo de DeepSeek; por defecto `deepseek-flash` | Opcional; entorno local o secreto del Worker |
| `DEEPSEEK_THINKING` | Razonamiento de DeepSeek: vacío/`disabled` (rápido y barato) o `enabled` | Opcional; entorno local o secreto del Worker |
| `DEEPSEEK_REASONING_EFFORT` | Esfuerzo si el razonamiento está activo: `low`, `high` o `max` | Opcional; solo aplica con `DEEPSEEK_THINKING=enabled` |
| `GEMINI_FREE_MODEL_IDS` | IDs de Google aprobados explícitamente como gratuitos | Verificar plan/cuota de Google; entorno local y `configuracion` en D1 |
| `GROQ_FREE_MODEL_IDS` | IDs de Groq aprobados explícitamente como gratuitos | Verificar plan/cuota de Groq; entorno local y `configuracion` en D1 |

Para ejecutar `ai-fallback` localmente, configura las credenciales necesarias en el entorno o
en `.env` (copiado de `.env.example`). Node 22.12 o superior carga `.env` desde la raíz mediante
`process.loadEnvFile`. `.env` está excluido por `.gitignore`; no guardes credenciales en el
repositorio. El orden de respaldo es Google → Groq → OpenRouter → DeepSeek. Si faltan credenciales, el
módulo informa qué variables hacen falta sin llamar a los proveedores.
El `.env` local no configura el Worker. Para habilitar cada proveedor en Telegram, desde
`telegram-worker` puedes consultar los nombres de secretos existentes con
`npx wrangler secret list`. La lista no muestra valores ni confirma que sean válidos.
Configura los secretos necesarios de forma interactiva, sin poner valores en comandos:

```powershell
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put GROQ_API_KEY
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put DEEPSEEK_API_KEY
```

Configura solo los que vayas a utilizar. Cada proveedor también necesita modelos aprobados
en la vista D1; una credencial por sí sola no los crea. DeepSeek es la excepción: usa el
modelo fijo `deepseek-flash` (configurable con `DEEPSEEK_MODEL`) y no depende del catálogo.

## 🧠 Catálogo de modelos IA

`catalogo_modelos_ia` contiene hasta cinco modelos de chat verificados por proveedor.
`estado_catalogo_modelos_ia` conserva el estado de la última corrida y la vista
`cascada_modelos` ofrece solo modelos activos, gratuitos autorizados, con contexto de
al menos 8.000 tokens y prueba exitosa. Tanto el Worker nuevo como `ai-fallback` usan
la vista; las consultas ordenan explícitamente por prioridad. Los rangos 1–5 son únicos
por proveedor. La fecha y latencia de prueba se guardan por modelo cuando existen, pero no
son filtros de selección; el estado `passed` sigue siendo obligatorio.

El refresco consulta los catálogos de Google, Groq y OpenRouter, excluye modelos de voz,
imagen, herramientas y especializados en árabe identificados por sus metadatos o ID,
y conserva modelos multilingües. Puede omitir un modelo válido si su contexto no está
informado o si el proveedor no ofrece metadatos suficientes para identificarlo.
Google y Groq requieren IDs autorizados explícitamente en `GEMINI_FREE_MODEL_IDS` y
`GROQ_FREE_MODEL_IDS` después de verificarlos con la cuenta y el plan. OpenRouter
requiere precio publicado cero para entrada y salida. Una respuesta exitosa no demuestra
gratuidad; **no hay respaldo automático a modelos de pago dentro del catálogo**.
DeepSeek no forma parte del refresco: es un respaldo de pago con modelo fijo que solo
se invoca después de los tres proveedores gratuitos y no se guarda en `catalogo_modelos_ia`.
Las allowlists se leen del entorno y también de la tabla `configuracion` de D1
(claves `GEMINI_FREE_MODEL_IDS` y `GROQ_FREE_MODEL_IDS`); el refresco guarda allí la
unión de ambas para que una corrida posterior sin `.env` no quede sin candidatos.

Para cada proveedor, el proceso prueba hasta doce candidatos uno a uno hasta obtener
cinco respuestas con texto; espera un segundo entre intentos y limita cada llamada a
diez segundos. Ante 429 espera cinco segundos y continúa con el siguiente candidato,
porque el límite suele ser por modelo; solo un error de autenticación, de saldo o un 403
detiene ese proveedor. Ordena los éxitos por latencia y desempata por ID, sin usar IA para
decidir el ranking. Las pruebas confirman solo que se recibió texto en ese momento; no
garantizan calidad ni disponibilidad futura. La fecha no caduca automáticamente. Se
recomienda revisar manualmente cada 8–15 días; no se bloquea una ejecución anticipada ni
se programa una automática.

**El refresco reemplaza el catálogo de cada proveedor** cuando obtiene al menos un modelo
verificado. Si el descubrimiento funciona pero ningún candidato pasa las pruebas y ese
proveedor ya tenía modelos, la corrida conserva el catálogo anterior y lo marca como
`preserved_previous` en lugar de dejarlo vacío. Un modelo que falle en una llamada normal
también se elimina, incluso por un 429 o error temporal. Antes de migrar o actualizar el
D1 remoto, respalda las tablas del catálogo; no ejecutes dos refrescos simultáneos. Los
errores se registran y una corrida parcial o con catálogo conservado sale con error.

Para una instalación existente, aplica primero las migraciones anteriores indicadas en
[Configurar Cloudflare D1](#configurar-cloudflare-d1) y, si aún no está aplicada, la
migración de modelos verificados una sola vez:

```powershell
cd telegram-worker
npx wrangler d1 execute facilita-cr --remote --config=..\database\wrangler.toml --file=..\database\migrations\20261201_modelos_verificados.sql
cd ..
```

La migración agrega la vista y columnas, pero no limpia el catálogo por sí sola. Después,
antes de aplicar la nueva migración, respalda el catálogo y comprueba rangos duplicados
activos con estado `passed`, incluso si les falta fecha:

```powershell
cd telegram-worker
npx wrangler d1 execute facilita-cr --remote --config=..\database\wrangler.toml --command="SELECT provider, priority_rank, COUNT(*) AS total FROM catalogo_modelos_ia WHERE active = 1 AND functional_status = 'passed' AND priority_rank IS NOT NULL GROUP BY provider, priority_rank HAVING COUNT(*) > 1"
```

Si aparecen filas, revisa y resuelve los conflictos antes de continuar; no borres modelos
sin verificar. Si no hay conflictos, aplica una sola vez la nueva migración y despliega
solo después de configurar los secretos necesarios:

```powershell
npx wrangler d1 execute facilita-cr --remote --config=..\database\wrangler.toml --file=..\database\migrations\20261201_vista_modelos_sin_fechas.sql
npx wrangler deploy
cd ..
```

Una base nueva usa el esquema oficial y no necesita estas migraciones. El refresco posterior
reemplaza el catálogo; no es necesario ejecutarlo para aplicar la nueva vista.

Ejecuta el refresco desde la raíz con Wrangler autenticado y las variables privadas
configuradas:

```powershell
node .\ai-fallback\refresh-model-catalog.js
```

Las llamadas de prueba consumen cuota de los proveedores. El historial local
`ai-fallback/history/model-catalog-history.jsonl` guarda fecha, pruebas, errores saneados,
modelos seleccionados y resultado de escritura; conserva hasta 2.000 entradas y está
excluido de Git. No guarda claves ni prompts.

La cascada local y Telegram comparten el núcleo Google → Groq → OpenRouter → DeepSeek; Telegram usa
el binding D1 y los secretos del Worker. `/modelos` y la salida del refresco muestran
último intento y último éxito por proveedor en hora de Costa Rica. El éxito exige una
corrida completa; una corrida parcial conserva la fecha del último éxito completo.
`/modelos` recomienda revisar desde los 8 días e indica si supera los 15. Un 429 o un
fallo de autenticación detiene el proveedor; errores 4xx no recuperables detienen la
solicitud, mientras que errores transitorios se reintentan una vez. No hay caché local
de catálogo entre llamadas, para no reutilizar modelos eliminados por otro proceso.

DeepSeek solo se llama si los tres proveedores gratuitos fallan o no están configurados,
y su consumo se factura a la cuenta de DeepSeek (precios y cuotas en
[api-docs.deepseek.com](https://api-docs.deepseek.com/quick_start/pricing/)). El
razonamiento está desactivado por defecto para reducir latencia y costo; con
`DEEPSEEK_THINKING=enabled` se activa y `DEEPSEEK_REASONING_EFFORT` elige `low`, `high` o
`max`. Un 402 (saldo insuficiente) o un 429 pasan el control al siguiente proveedor y, al
ser el último, la solicitud termina con el listado de errores. `/modelos` muestra el
modelo de DeepSeek y si la clave está presente.

La comprobación manual `npm --prefix .\ai-fallback run check:manual` hace una llamada real,
consume cuota y puede eliminar de D1 un modelo fallido. No es una prueba aislada.

## 💬 Comandos del Bot

| Comando / Mensaje | Acción |
|-------------------|--------|
| `/start` | Mensaje de bienvenida |
| "Nuevo pedido para [cliente]" | Inicia registro de pedido |
| "¿Qué debe [cliente]?" | Consulta saldos de un cliente |
| "¿Quién tiene saldo pendiente?" | Lista pedidos sin pagar |
| "Abono de ₡50,000 al pedido #3" | Registra un abono |
| "Pedido #5 ya fue entregado" | Actualiza estado |

## 📊 Base de Datos (Cloudflare D1)

El esquema oficial usado por la aplicación está en
[`database/schema.sql`](database/schema.sql); los cambios evolutivos están en
[`database/migrations/`](database/migrations/).

Tablas principales: `pedidos`, `ofertas`, `ofertas_historial_precios`,
`corridas_escaneo`, `productos_tienda`, `variantes_producto`, `observaciones_producto`,
`tipo_cambio_diario`, `configuracion`, `catalogo_modelos_ia` y `estado_catalogo_modelos_ia`.

---

## 🔌 MCP para AGY Desktop

Agrega esto a tu `mcp_config.json` en AGY:

```json
{
  "mcpServers": {
    "cloudflare-d1": {
      "command": "npx",
      "args": ["@cloudflare/mcp-server-cloudflare", "d1",
               "--database-id", "TU_DATABASE_ID",
               "--account-id", "TU_ACCOUNT_ID"],
      "env": { "CLOUDFLARE_API_TOKEN": "TU_API_TOKEN" }
    },
    "edge-browser": {
      "command": "npx",
      "args": ["@playwright/mcp", "--browser", "msedge"]
    }
  }
}
```
