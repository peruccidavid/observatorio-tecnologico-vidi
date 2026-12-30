// Fuentes RSS (ligeras para mantener bajo consumo de CPU en Cloudflare Workers)
const RSS_FEEDS = [
  // Nacionales / Ciencia y Tecnología en español
  {
    category: "NACIONAL",
    name: "MINCYT / Ciencia Venezuela",
    url: "https://news.google.com/rss/search?q=site:mincyt.gob.ve+OR+IVIC+ciencia+tecnologia+Venezuela&hl=es-419&gl=VE&ceid=VE:es-419"
  },
  // Internacionales
  {
    category: "INTERNACIONAL",
    name: "Agencia SINC",
    url: "https://www.agenciasinc.es/feed/noticias"
  },
  {
    category: "INTERNACIONAL",
    name: "MIT Technology Review ES",
    url: "https://www.technologyreview.es/rss/all"
  },
  {
    category: "INTERNACIONAL",
    name: "NASA Breaking News",
    url: "https://www.nasa.gov/rss/dyn/breaking_news.rss"
  }
];

// Configuración de Scrape.ly para Instagram
const SCRAPELY_INSTAGRAM = {
  actorId: "echofield~instagram-post-scraper",
  category: "NACIONAL",
  accounts: ["mincienciaytecnologia_ve", "fvzla.roboticac"],
  resultsLimit: 5,
  onlyPostsNewerThan: "3 days",
  skipPinnedPosts: true,
  dataDetailLevel: "basicData",
  timeoutSeconds: 60
};

// Límites y timeouts
const RSS_TIMEOUT_MS = 15_000;
const MAX_ITEMS_PER_FEED = 6;
const MAX_NATIONAL_CANDIDATES = 10;
const MAX_INTERNATIONAL_CANDIDATES = 12;

// Modelo de Gemini (rápido y con cuota gratuita amplia)
const GEMINI_MODEL = "gemini-3.5-flash-lite";

export default {
  // 1. Disparo automático diario (Cron Trigger: 0 11 * * *)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runBulletin(env).catch((err) => {
        console.error(JSON.stringify({ event: "scheduled_error", error: err.message }));
      })
    );
  },

  // 2. Disparo manual por navegador para hacer pruebas
  //    - GET /test       -> ejecuta el boletín completo y lo envía a Telegram
  //    - GET /test?dry=1 -> recolecta RSS + Scrape.ly sin enviar a Telegram ni guardar en KV
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/test") {
      const dryRun = url.searchParams.get("dry") === "1" || url.searchParams.get("dry") === "true";
      try {
        const result = await runBulletin(env, { dryRun });
        return new Response(JSON.stringify(result, null, 2), {
          headers: { "content-type": "application/json; charset=utf-8" }
        });
      } catch (err) {
        console.error(JSON.stringify({ event: "manual_test_error", dryRun, error: err.message }));
        return new Response(JSON.stringify({ status: "error", message: err.message }, null, 2), {
          status: 500,
          headers: { "content-type": "application/json; charset=utf-8" }
        });
      }
    }
    return new Response(
      "Boletín Diario VIDI activo. Visita /test para ejecutar el boletín o /test?dry=1 para probar fuentes sin enviar a Telegram."
    );
  }
};

async function runBulletin(env, { dryRun = false } = {}) {
  // Leer historial desde KV
  const historyRaw = await env.VIDI_HISTORY.get("sent_links");
  const history = historyRaw ? JSON.parse(historyRaw) : [];
  const seenLinks = new Set(history);

  // Recolectar RSS y Scrape.ly (Instagram) en paralelo
  const [rssResults, instagramResult] = await Promise.all([
    Promise.allSettled(RSS_FEEDS.map((feed) => fetchSingleFeed(feed, MAX_ITEMS_PER_FEED))),
    fetchInstagramPosts(env)
  ]);

  const feedErrors = [];
  const rssCandidates = [];

  for (let i = 0; i < RSS_FEEDS.length; i++) {
    const feed = RSS_FEEDS[i];
    const result = rssResults[i];
    if (result.status === "rejected") {
      const errMsg = result.reason?.message || String(result.reason);
      feedErrors.push({ feed: feed.name, error: errMsg });
      console.error(JSON.stringify({ event: "rss_feed_error", feed: feed.name, error: errMsg }));
      continue;
    }
    for (const item of result.value) {
      if (!seenLinks.has(item.link)) {
        seenLinks.add(item.link);
        rssCandidates.push(item);
      }
    }
  }

  const instagramCandidates = [];
  for (const post of instagramResult.items) {
    if (!seenLinks.has(post.link)) {
      seenLinks.add(post.link);
      instagramCandidates.push(post);
    }
  }

  // Balancear candidatos para que las noticias nacionales (Instagram + RSS) no queden desplazadas
  const nationalPool = [
    ...instagramCandidates,
    ...rssCandidates.filter((c) => c.category === "NACIONAL")
  ].slice(0, MAX_NATIONAL_CANDIDATES);

  const internationalPool = rssCandidates
    .filter((c) => c.category !== "NACIONAL")
    .slice(0, MAX_INTERNATIONAL_CANDIDATES);

  const selected = [...nationalPool, ...internationalPool];

  console.log(
    JSON.stringify({
      event: "sources_collected",
      dryRun,
      rss_count: rssCandidates.length,
      instagram_count: instagramCandidates.length,
      selected_count: selected.length,
      feed_errors: feedErrors.length,
      scrapely_error: instagramResult.error
    })
  );

  if (selected.length === 0) {
    return {
      status: "skipped",
      message: "No se encontraron noticias nuevas hoy.",
      feed_errors: feedErrors,
      scrapely_error: instagramResult.error
    };
  }

  const today = new Date().toLocaleDateString("es-VE", {
    timeZone: "America/Caracas",
    day: "numeric",
    month: "long",
    year: "numeric"
  });

  if (dryRun) {
    return {
      status: "dry_run",
      date: today,
      rss_candidates: rssCandidates.length,
      instagram_candidates: instagramCandidates.length,
      selected_count: selected.length,
      feed_errors: feedErrors,
      scrapely_error: instagramResult.error,
      candidates: selected
    };
  }

  // Prompt para Gemini
  const prompt = `Eres el editor del boletín diario "Observatorio Tecnológico VIDI" de UNEFA.
Fecha de hoy: ${today}.

A partir de la siguiente lista de noticias (JSON), redacta el boletín en español usando ÚNICAMENTE etiquetas HTML soportadas por Telegram (<b>, <i>, <a href="...">, <code>). NO uses Markdown (ni **, ni ##, ni []).

Reglas de selección y formato:
- Descarta saludos festivos, efemérides sin aporte técnico o publicaciones de Instagram que no traten sobre ciencia, tecnología, robótica, educación STEM o innovación.
- Encabezado con el título: <b>📡 Boletín Diario — Observatorio Tecnológico VIDI</b> y la fecha.
- Sección <b>🇻🇪 Noticias Nacionales</b>: selecciona hasta 5 noticias con categoría NACIONAL (combinando fuentes RSS nacionales y publicaciones relevantes de Instagram como @mincienciaytecnologia_ve y @fvzla.roboticac).
- Sección <b>🌍 Noticias Internacionales</b>: selecciona hasta 8 noticias con categoría INTERNACIONAL.
- Cada noticia debe tener: un título breve en negrita (<b>...</b>), un resumen claro de 1 a 2 líneas y el enlace con <a href="URL">Leer más</a> (o <a href="URL">Ver publicación</a> si su campo "type" es "instagram"). Si una noticia viene en inglés, traduce su título y resumen al español de forma natural.
- Cierre breve institucional de VIDI / COMPROTIC - UNEFA.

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
    date: today,
    rss_candidates: rssCandidates.length,
    instagram_candidates: instagramCandidates.length,
    parts: parts.length,
    links_saved: newLinks.length,
    feed_errors: feedErrors,
    scrapely_error: instagramResult.error
  };
}

// Recolección de publicaciones recientes de Instagram vía Scrape.ly REST API
async function fetchInstagramPosts(env) {
  if (!env.SCRAPELY_TOKEN) {
    console.warn(JSON.stringify({ event: "scrapely_skipped", reason: "SCRAPELY_TOKEN no configurado" }));
    return { items: [], error: "SCRAPELY_TOKEN no configurado" };
  }

  const params = new URLSearchParams({
    timeout: String(SCRAPELY_INSTAGRAM.timeoutSeconds),
    clean: "true",
    fields: "ownerUsername,url,timestamp,caption,isPinned,error"
  });

  const endpoint = `https://api.scrape.ly/v2/actors/${SCRAPELY_INSTAGRAM.actorId}/run-sync-get-dataset-items?${params.toString()}`;
  const payload = {
    username: SCRAPELY_INSTAGRAM.accounts,
    resultsLimit: SCRAPELY_INSTAGRAM.resultsLimit,
    onlyPostsNewerThan: SCRAPELY_INSTAGRAM.onlyPostsNewerThan,
    skipPinnedPosts: SCRAPELY_INSTAGRAM.skipPinnedPosts,
    dataDetailLevel: SCRAPELY_INSTAGRAM.dataDetailLevel
  };

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.SCRAPELY_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout((SCRAPELY_INSTAGRAM.timeoutSeconds + 15) * 1000)
    });

    if (!res.ok) {
      const errText = (await res.text()).slice(0, 300);
      const errMsg = `Scrape.ly HTTP ${res.status}: ${errText}`;
      console.error(JSON.stringify({ event: "scrapely_http_error", status: res.status, error: errText }));
      return { items: [], error: errMsg };
    }

    const rawItems = await res.json();
    if (!Array.isArray(rawItems)) {
      return { items: [], error: "Respuesta inesperada de Scrape.ly (no es un array)." };
    }

    const items = [];
    for (const post of rawItems) {
      if (!post || post.error || !post.url) continue;
      if (SCRAPELY_INSTAGRAM.skipPinnedPosts && post.isPinned) continue;

      const caption = cleanText(post.caption || "");
      if (!caption) continue;

      const username = post.ownerUsername || "instagram";
      const firstSentence = caption.split(/(?<=[.!?])\s+|\n/)[0] || caption;

      items.push({
        category: SCRAPELY_INSTAGRAM.category,
        type: "instagram",
        source: `Instagram @${username}`,
        title: firstSentence.slice(0, 120),
        link: post.url,
        pubDate: post.timestamp || "",
        summary: caption.slice(0, 320)
      });
    }

    return { items, error: null };
  } catch (err) {
    const errMsg = err?.message || String(err);
    console.error(JSON.stringify({ event: "scrapely_fetch_error", error: errMsg }));
    return { items: [], error: errMsg };
  }
}

async function fetchSingleFeed(feed, maxItems) {
  const res = await fetch(feed.url, {
    headers: { "User-Agent": "BoletinVIDI/2.0 (+https://unefa-comprotic.workers.dev)" },
    signal: AbortSignal.timeout(RSS_TIMEOUT_MS)
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }
  const xml = await res.text();
  return parseFeedItems(xml, feed.category, feed.name, maxItems);
}

// Parser RSS/Atom ligero sin librerías externas (bajo consumo de CPU)
function parseFeedItems(xml, category, sourceName, maxItems = 6) {
  const items = [];

  // RSS 2.0 (<item>)
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null && items.length < maxItems) {
    const block = match[1];
    const title = cleanText(extractTag(block, "title"));
    const link = cleanText(extractTag(block, "link"));
    const pubDate = cleanText(extractTag(block, "pubDate"));
    const description = cleanText(extractTag(block, "description")).slice(0, 260);
    if (title && link) {
      items.push({ category, type: "rss", source: sourceName, title, link, pubDate, summary: description });
    }
  }

  if (items.length > 0) return items;

  // Atom (<entry>) fallback
  const atomRegex = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  while ((match = atomRegex.exec(xml)) !== null && items.length < maxItems) {
    const block = match[1];
    const title = cleanText(extractTag(block, "title"));
    const link = cleanText(extractAtomLink(block) || extractTag(block, "link"));
    const pubDate = cleanText(extractTag(block, "published") || extractTag(block, "updated"));
    const summaryRaw = extractTag(block, "summary") || extractTag(block, "content");
    const description = cleanText(summaryRaw).slice(0, 260);
    if (title && link) {
      items.push({ category, type: "rss", source: sourceName, title, link, pubDate, summary: description });
    }
  }

  return items;
}

function extractTag(block, tag) {
  const regex = new RegExp(`<${tag}\\b[^>]*>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))<\\/${tag}>`, "i");
  const m = regex.exec(block);
  return m ? (m[1] ?? m[2] ?? "") : "";
}

function extractAtomLink(block) {
  const altMatch = /<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block);
  if (altMatch) return altMatch[1];
  const anyMatch = /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block);
  return anyMatch ? anyMatch[1] : "";
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

function cleanText(str) {
  if (!str) return "";
  const decoded = decodeHtmlEntities(str);
  return decodeHtmlEntities(decoded.replace(/<[^>]+>/g, " "))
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
