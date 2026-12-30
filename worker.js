// Fuentes RSS (ligeras para no superar el límite de 10 ms de CPU en el plan gratuito)
const RSS_FEEDS = [
  // Nacionales / Ciencia y Tecnología en español
  { category: "NACIONAL", name: "MINCYT / Ciencia Venezuela", url: "https://news.google.com/rss/search?q=site:mincyt.gob.ve+OR+IVIC+ciencia+tecnologia+Venezuela&hl=es-419&gl=VE&ceid=VE:es-419" },
  // Internacionales
  { category: "INTERNACIONAL", name: "Agencia SINC", url: "https://www.agenciasinc.es/feed/noticias" },
  { category: "INTERNACIONAL", name: "MIT Technology Review ES", url: "https://www.technologyreview.es/rss.xml" },
  { category: "INTERNACIONAL", name: "NASA Breaking News", url: "https://www.nasa.gov/rss/dyn/breaking_news.rss" }
];

// Modelo de Gemini (rápido y con cuota gratuita amplia)
const GEMINI_MODEL = "gemini-3.5-flash-lite";

export default {
  // 1. Disparo automático diario (Cron Trigger: 0 11 * * *)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runBulletin(env));
  },

  // 2. Disparo manual por navegador para hacer pruebas
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/test") {
      try {
        const result = await runBulletin(env);
        return new Response(JSON.stringify(result, null, 2), {
          headers: { "content-type": "application/json; charset=utf-8" }
        });
      } catch (err) {
        return new Response(`Error al ejecutar el boletín: ${err.message}`, { status: 500 });
      }
    }
    return new Response("Boletín Diario VIDI activo. Visita /test para ejecutar una prueba manual.");
  }
};

async function runBulletin(env) {
  // Leer historial desde KV
  const historyRaw = await env.VIDI_HISTORY.get("sent_links");
  const history = historyRaw ? JSON.parse(historyRaw) : [];
  const historySet = new Set(history);

  // Recolectar artículos nuevos
  const candidates = [];
  for (const feed of RSS_FEEDS) {
    try {
      const res = await fetch(feed.url, {
        headers: { "User-Agent": "BoletinVIDI/1.0 (+https://unefa-comprotic.workers.dev)" }
      });
      if (!res.ok) continue;
      const xml = await res.text();
      const items = parseRssItems(xml, feed.category, feed.name, 6);
      for (const item of items) {
        if (!historySet.has(item.link)) {
          candidates.push(item);
        }
      }
    } catch (e) {
      console.error(`Error leyendo feed ${feed.name}:`, e.message);
    }
  }

  if (candidates.length === 0) {
    return { status: "skipped", message: "No se encontraron noticias nuevas hoy." };
  }

  // Limitar candidatos para ahorrar tokens y CPU
  const selected = candidates.slice(0, 18);
  const today = new Date().toLocaleDateString("es-VE", {
    timeZone: "America/Caracas",
    day: "numeric",
    month: "long",
    year: "numeric"
  });

  // Prompt para Gemini
  const prompt = `Eres el editor del boletín diario "Observatorio Tecnológico VIDI" de UNEFA.
Fecha de hoy: ${today}.

A partir de la siguiente lista de noticias (JSON), redacta el boletín en español usando ÚNICAMENTE etiquetas HTML soportadas por Telegram (<b>, <i>, <a href="...">, <code>). NO uses Markdown (ni **, ni ##, ni []).

Estructura deseada:
- Encabezado con el título: <b>📡 Boletín Diario — Observatorio Tecnológico VIDI</b> y la fecha.
- Sección <b>🇻🇪 Noticias Nacionales</b> (selecciona hasta 5 si hay disponibles).
- Sección <b>🌍 Noticias Internacionales</b> (selecciona hasta 8).
- Cada noticia debe tener: un título breve en negrita, un resumen claro de 1 a 2 líneas y el enlace con <a href="URL">Leer más</a>.
- Cierre breve institucional.

Noticias candidatas:
${JSON.stringify(selected, null, 2)}`;

  // Llamada a la API de Gemini
  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`;
  const geminiRes = await fetch(geminiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.4 }
    })
  });

  if (!geminiRes.ok) {
    const errText = await geminiRes.text();
    throw new Error(`Gemini API error (${geminiRes.status}): ${errText}`);
  }

  const geminiData = await geminiRes.json();
  let bulletinHtml = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  if (!bulletinHtml) {
    throw new Error("Gemini no devolvió texto.");
  }

  // Limpiar posibles bloques ```html que a veces devuelve el modelo
  bulletinHtml = bulletinHtml.replace(/^```html\s*/i, "").replace(/```$/g, "").trim();

  // Dividir en partes <= 3900 caracteres para respetar el límite de Telegram
  const parts = splitHtmlMessage(bulletinHtml, 3900);
  for (const part of parts) {
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, part);
  }

  // Guardar enlaces nuevos en KV (conservando los últimos 300)
  const newLinks = selected.map((c) => c.link);
  const updatedHistory = [...new Set([...history, ...newLinks])].slice(-300);
  await env.VIDI_HISTORY.put("sent_links", JSON.stringify(updatedHistory));

  return {
    status: "sent",
    parts: parts.length,
    links_saved: newLinks.length
  };
}

// Parser RSS ligero sin librerías externas (bajo consumo de CPU)
function parseRssItems(xml, category, sourceName, maxItems = 6) {
  const items = [];
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null && items.length < maxItems) {
    const block = match[1];
    const title = cleanText(extractTag(block, "title"));
    const link = cleanText(extractTag(block, "link"));
    const description = cleanText(extractTag(block, "description")).slice(0, 220);
    if (title && link) {
      items.push({ category, source: sourceName, title, link, summary: description });
    }
  }
  return items;
}

function extractTag(block, tag) {
  const regex = new RegExp(`<${tag}\\b[^>]*>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))<\\/${tag}>`, "i");
  const m = regex.exec(block);
  return m ? (m[1] ?? m[2] ?? "") : "";
}

function cleanText(str) {
  return str
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function splitHtmlMessage(text, maxLen = 3900) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    let splitIdx = remaining.lastIndexOf("\n\n", maxLen);
    if (splitIdx === -1) splitIdx = remaining.lastIndexOf("\n", maxLen);
    if (splitIdx === -1) splitIdx = maxLen;
    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }
  return chunks;
}

async function sendTelegramMessage(token, chatId, html) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: html,
      parse_mode: "HTML",
      disable_web_page_preview: true
    })
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Telegram API error (${res.status}): ${errText}`);
  }
}
