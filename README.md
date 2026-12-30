# observatorio-tecnologico-vidi

Agente automatizado de vigilancia tecnológica y boletín diario en Telegram | **Cloudflare Workers + Scrape.ly + Gemini AI + KV Storage** (VIDI / COMPROTIC - UNEFA).

## Fuentes configuradas

### Feeds RSS / Atom
* **Nacional:** MINCYT / Ciencia Venezuela (Google News RSS)
* **Internacional:**
  * Agencia SINC (`https://www.agenciasinc.es/feed/noticias`)
  * MIT Technology Review en español (`https://www.technologyreview.es/rss/all`)
  * NASA Breaking News (`https://www.nasa.gov/rss/dyn/breaking_news.rss`)

### Redes Sociales (Scrape.ly)
El Worker consulta en paralelo a los RSS el Actor `echofield/instagram-post-scraper` a través de la API REST de **Scrape.ly** (`run-sync-get-dataset-items`, `dataDetailLevel: "basicData"`, publicaciones de los últimos 3 días, omitiendo posts fijados):
* `@mincienciaytecnologia_ve`
* `@fvzla.roboticac`

Si Scrape.ly falla o no está configurado `SCRAPELY_TOKEN`, el Worker registra el error en los logs y continúa generando el boletín con las noticias RSS disponibles.

## Funcionamiento

* **Ejecución automática (Cron):** todos los días a las `11:00 UTC` (`7:00 AM` hora de Venezuela, `0 11 * * *`).
* **Deduplicación:** guarda los últimos 300 enlaces enviados en el KV Namespace `VIDI_HISTORY`.
* **Redacción:** utiliza Gemini (`gemini-3.5-flash-lite`) para filtrar contenido relevante de ciencia, tecnología, robótica e innovación, traducir títulos en inglés al español y formatear el boletín en HTML compatible con Telegram.
* **Endpoints manuales:**
  * `GET /`: verifica que el Worker está activo.
  * `GET /test?dry=1`: prueba la recolección de RSS + Scrape.ly y devuelve el JSON de candidatos y errores **sin enviar mensajes a Telegram ni modificar el KV**.
  * `GET /test`: ejecuta el flujo completo y envía el boletín a Telegram.

## Secrets requeridos en Cloudflare

Configurados como `secret_text` en el Worker `boletin-vidi` (se conservan automáticamente entre despliegues):

| Secret | Descripción |
| --- | --- |
| `GEMINI_API_KEY` | API key de Google Gemini |
| `SCRAPELY_TOKEN` | API key de Scrape.ly (*Settings → API & Integrations*) |
| `TELEGRAM_BOT_TOKEN` | Token del bot de Telegram (`@BotFather`) |
| `TELEGRAM_CHAT_ID` | ID del canal o grupo destino en Telegram |

## Despliegue con Wrangler

```powershell
# 1. Iniciar sesión en Cloudflare
npx.cmd wrangler login

# 2. (Solo si agregas o actualizas un secret)
npx.cmd wrangler secret put SCRAPELY_TOKEN --name boletin-vidi

# 3. Validar empaquetado sin subir cambios
npx.cmd wrangler deploy --dry-run

# 4. Desplegar a producción
npx.cmd wrangler deploy --keep-vars
```
