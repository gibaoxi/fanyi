const http = require("http");
const https = require("https");
const { URL, URLSearchParams } = require("url");

const PORT = Number(process.env.PORT) || 3000;
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || "";
const CACHE_TTL_MS = 1800 * 1000;

const cache = new Map(); // key -> { exp, status, ctype, body }

function cacheGet(key) {
  const now = Date.now();
  const item = cache.get(key);
  if (!item) return null;
  if (now >= item.exp) {
    cache.delete(key);
    return null;
  }
  return item;
}

function cacheSet(key, status, ctype, body, ttlMs = CACHE_TTL_MS) {
  if (status !== 200) return;
  if (cache.size > 2000) {
    cache.clear();
  }
  cache.set(key, {
    exp: Date.now() + ttlMs,
    status,
    ctype,
    body,
  });
}

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Access-Token");
}

function sendBytes(res, status, body, ctype = "application/json; charset=utf-8", extraHeaders = null) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf-8");
  setCors(res);
  res.setHeader("Content-Type", ctype);
  res.setHeader("Cache-Control", "no-store");
  if (extraHeaders && typeof extraHeaders === "object") {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.setHeader("Content-Length", String(buf.length));
  res.writeHead(status);
  res.end(buf);
}

function checkAuth(req, res, queryDict) {
  if (!ACCESS_TOKEN) return true;
  const token = req.headers["x-access-token"] || queryDict.get("token") || "";
  if (token !== ACCESS_TOKEN) {
    sendBytes(res, 403, "Forbidden", "text/plain; charset=utf-8");
    return false;
  }
  return true;
}

function requestUpstream(targetUrl, options = {}, bodyBuf = null, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: options.method || "GET",
        headers: options.headers || {},
        timeout: timeoutMs,
      },
      (upRes) => {
        const chunks = [];
        upRes.on("data", (chunk) => chunks.push(chunk));
        upRes.on("end", () => {
          resolve({
            status: upRes.statusCode || 502,
            body: Buffer.concat(chunks),
          });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Upstream timeout after ${timeoutMs}ms`));
    });
    req.on("error", (err) => {
      reject(err);
    });

    if (bodyBuf && bodyBuf.length > 0) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const parsed = new URL(req.url || "/", `http://localhost:${PORT}`);
    const path = parsed.pathname;
    const params = Array.from(parsed.searchParams.entries());
    const queryDict = parsed.searchParams;

    if (req.method === "OPTIONS") {
      setCors(res);
      res.setHeader("Content-Length", "0");
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET") {
      if (path === "/" || path === "/health") {
        sendBytes(res, 200, JSON.stringify({ ok: true, service: "edge-text-relay", port: PORT }));
        return;
      }

      if (!checkAuth(req, res, queryDict)) {
        return;
      }

      const forwardParams = params.filter(([k]) => k !== "token");
      if (!forwardParams.some(([k]) => k === "client")) {
        forwardParams.push(["client", "gtx"]);
      }

      const qs = new URLSearchParams(forwardParams).toString();
      const targetUrl = `https://translate.googleapis.com/translate_a/single?${qs}`;
      const cacheKey = `g:${targetUrl}`;
      const cached = cacheGet(cacheKey);
      if (cached) {
        sendBytes(res, cached.status, cached.body, cached.ctype, { "X-Cache": "HIT" });
        return;
      }

      let raw;
      let status;
      try {
        const up = await requestUpstream(
          targetUrl,
          {
            method: "GET",
            headers: { "User-Agent": "Mozilla/5.0" },
          },
          null,
          15000
        );
        raw = up.body;
        status = up.status;
      } catch (e) {
        sendBytes(res, 502, JSON.stringify({ error: String(e && e.message ? e.message : e) }));
        return;
      }

      const text = raw.toString("utf-8");
      if (text.includes("unusual traffic") || text.trimStart().startsWith("<")) {
        sendBytes(res, 429, JSON.stringify({ error: "google_captcha" }));
        return;
      }

      const ctype = "application/json; charset=utf-8";
      cacheSet(cacheKey, status, ctype, raw);
      sendBytes(res, status, raw, ctype, { "X-Cache": "MISS" });
      return;
    }

    if (req.method === "POST") {
      if (!checkAuth(req, res, queryDict)) {
        return;
      }

      if (path !== "/translate/translatetext") {
        sendBytes(res, 404, JSON.stringify({ error: "not_found" }));
        return;
      }

      let bodyBytes = await readBody(req);
      if (!bodyBytes || bodyBytes.length === 0) {
        bodyBytes = Buffer.from("[]", "utf-8");
      }

      const forwardParams = params.filter(([k]) => k !== "token");
      if (!forwardParams.some(([k]) => k === "from")) {
        forwardParams.unshift(["from", ""]);
      }
      if (!forwardParams.some(([k]) => k === "to")) {
        forwardParams.push(["to", "zh-Hans"]);
      }
      if (!forwardParams.some(([k]) => k === "isEnterpriseClient")) {
        forwardParams.push(["isEnterpriseClient", "false"]);
      }

      const qs = new URLSearchParams(forwardParams).toString();
      const targetUrl = `https://edge.microsoft.com/translate/translatetext?${qs}`;
      const cacheKey = `ms:${targetUrl}:${bodyBytes.toString("utf-8")}`;
      const cached = cacheGet(cacheKey);
      if (cached) {
        sendBytes(res, cached.status, cached.body, cached.ctype, { "X-Cache": "HIT" });
        return;
      }

      let raw;
      let status;
      try {
        const up = await requestUpstream(
          targetUrl,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Content-Length": String(bodyBytes.length),
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
            },
          },
          bodyBytes,
          15000
        );
        raw = up.body;
        status = up.status;
      } catch (e) {
        sendBytes(
          res,
          502,
          JSON.stringify({
            error: "ms_translate_failed",
            detail: String(e && e.message ? e.message : e),
          })
        );
        return;
      }

      if (status >= 400 && status < 600) {
        sendBytes(
          res,
          status,
          JSON.stringify({
            error: "ms_translate_failed",
            detail: `HTTP Error ${status}`,
            body: raw.toString("utf-8").slice(0, 500),
          })
        );
        return;
      }

      const text = raw.toString("utf-8");
      if (text.trimStart().startsWith("<")) {
        sendBytes(res, 429, JSON.stringify({ error: "ms_blocked_or_html" }));
        return;
      }

      const ctype = "application/json; charset=utf-8";
      cacheSet(cacheKey, status, ctype, raw);
      sendBytes(res, status, raw, ctype, { "X-Cache": "MISS" });
      return;
    }

    sendBytes(res, 405, JSON.stringify({ error: "method_not_allowed" }));
  } catch (err) {
    sendBytes(
      res,
      500,
      JSON.stringify({ error: "internal_error", detail: String(err && err.message ? err.message : err) })
    );
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Listening on 0.0.0.0:${PORT}`);
});
