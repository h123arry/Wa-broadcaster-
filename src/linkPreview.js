const MAX_HTML_BYTES = 1_500_000;
const MAX_IMAGE_BYTES = 4_000_000;

function decodeEntities(value = "") {
  return String(value).replace(/&amp;/gi, "&").replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function publicHttpUrl(raw) {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    const host = url.hostname.toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
        /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) ||
        host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) return null;
    url.username = "";
    url.password = "";
    return url;
  } catch { return null; }
}

function readMeta(html, key) {
  const patterns = [
    new RegExp("<meta[^>]+(?:property|name)=[\"']" + key + "[\"'][^>]+content=[\"']([^\"']*)[\"'][^>]*>", "i"),
    new RegExp("<meta[^>]+content=[\"']([^\"']*)[\"'][^>]+(?:property|name)=[\"']" + key + "[\"'][^>]*>", "i")
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) return decodeEntities(match[1]).trim();
  }
  return "";
}

async function readLimited(response, limit) {
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > limit) throw new Error("Preview resource is too large.");
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > limit) throw new Error("Preview resource is too large.");
    return bytes;
  }
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new Error("Preview resource is too large.");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, size);
}

async function fetchLinkPreviewUncached(text) {
  const match = String(text || "").match(/https?:\/\/[^\s<>"']+/i);
  if (!match) return null;
  const url = publicHttpUrl(match[0].replace(/[),.!?;]+$/, ""));
  if (!url) return null;
  try {
    const response = await fetch(url, {
      redirect: "error",
      headers: { "user-agent": "VOID-SPAM-LinkPreview/1.0", accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(5500),
    });
    if (!response.ok || !/text\/html|application\/xhtml\+xml/i.test(response.headers.get("content-type") || "")) {
      return { url: url.href, title: url.hostname, description: "", imageUrl: null, imageBase64: null };
    }
    const html = (await readLimited(response, MAX_HTML_BYTES)).toString("utf8");
    const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = (readMeta(html, "og:title") || readMeta(html, "twitter:title") || decodeEntities(titleTag?.[1] || "")).replace(/\s+/g, " ").trim().slice(0, 180);
    const description = (readMeta(html, "og:description") || readMeta(html, "description") || readMeta(html, "twitter:description")).replace(/\s+/g, " ").trim().slice(0, 260);
    const rawImage = readMeta(html, "og:image") || readMeta(html, "twitter:image");
    let imageUrl = null, imageBase64 = null;
    if (rawImage) {
      const candidate = publicHttpUrl(new URL(rawImage, url).href);
      if (candidate) {
        imageUrl = candidate.href;
        try {
          const imageResponse = await fetch(candidate, {
            redirect: "error",
            headers: { "user-agent": "VOID-SPAM-LinkPreview/1.0", accept: "image/*" },
            signal: AbortSignal.timeout(4500),
          });
          const mime = String(imageResponse.headers.get("content-type") || "").split(";")[0].toLowerCase();
          if (imageResponse.ok && ["image/jpeg", "image/png", "image/webp"].includes(mime)) {
            const bytes = await readLimited(imageResponse, MAX_IMAGE_BYTES);
            if (bytes.length) imageBase64 = bytes.toString("base64");
          }
        } catch {}
      }
    }
    return { url: url.href, title: title || url.hostname, description, imageUrl, imageBase64 };
  } catch {
    return { url: url.href, title: url.hostname, description: "", imageUrl: null, imageBase64: null };
  }
}

const previewCache = new Map();
const previewInflight = new Map();

export async function fetchLinkPreview(text) {
  const match = String(text || "").match(/https?:\/\/[^\s<>"']+/i);
  if (!match) return null;
  const key = match[0].replace(/[),.!?;]+$/, "");
  const cached = previewCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if (previewInflight.has(key)) return previewInflight.get(key);
  const pending = fetchLinkPreviewUncached(text).then((value) => {
    if (value) {
      previewCache.set(key, { value, expiresAt: Date.now() + 120_000 });
      while (previewCache.size > 8) previewCache.delete(previewCache.keys().next().value);
    }
    return value;
  }).finally(() => previewInflight.delete(key));
  previewInflight.set(key, pending);
  return pending;
}
