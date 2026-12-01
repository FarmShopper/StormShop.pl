"use strict";
// Sklep Kod Majstry: serwer zamówień + panel admina (bez zależności, Node 18+).
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto"), vm = require("vm");

const PORT = +process.env.PORT || 3000;
const PASS = process.env.ADMIN_PASSWORD || "";
if (PASS.length < 8) { console.error("Ustaw hasło admina (min. 8 znaków), np.:  ADMIN_PASSWORD=TwojeHaslo node server.js"); process.exit(1); }
const PUB = path.join(__dirname, "public"), DATA = path.join(__dirname, "data"), DB = path.join(DATA, "orders.json");
fs.mkdirSync(DATA, { recursive: true });
const SECRET = process.env.SESSION_SECRET || (() => { const f = path.join(DATA, "secret.txt"); try { return fs.readFileSync(f, "utf8"); } catch { const s = crypto.randomBytes(32).toString("hex"); fs.writeFileSync(f, s, { mode: 0o600 }); return s; } })();
const WEBHOOK = process.env.DISCORD_WEBHOOK || "";
const STATUSES = ["nowe", "oplacone", "zrealizowane", "anulowane"];

let orders = []; try { orders = JSON.parse(fs.readFileSync(DB, "utf8")); } catch {}
const persist = () => { fs.writeFileSync(DB + ".tmp", JSON.stringify(orders, null, 1)); fs.renameSync(DB + ".tmp", DB); };

// katalog produktów czytany z public/index.html (jedno źródło prawdy, ceny liczy serwer)
function catalog() {
  const html = fs.readFileSync(path.join(PUB, "index.html"), "utf8");
  const a = html.indexOf("const PRODUCTS = ["), b = html.indexOf("];", a);
  if (a < 0 || b < 0) throw new Error("Brak tablicy PRODUCTS w public/index.html");
  const list = vm.runInNewContext("(function(){" + html.slice(a, b + 2) + ";return PRODUCTS;})()", {}, { timeout: 1000 });
  return new Map(list.map(p => [p.id, p]));
}
const label = p => p.sec === "Craftcube" ? `${p.name} (Craftcube · ${p.cat})` : p.name;

const sign = v => crypto.createHmac("sha256", SECRET).update(v).digest("hex");
const sha = s => crypto.createHash("sha256").update(String(s)).digest();
const makeToken = () => { const e = String(Date.now() + 12 * 3600e3); return e + "." + sign(e); };
function validToken(t) { if (!t) return false; const [e, s] = t.split("."); if (!e || !s || +e < Date.now()) return false; const g = sign(e); return s.length === g.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(g)); }
const cookies = req => Object.fromEntries((req.headers.cookie || "").split(/;\s*/).filter(Boolean).map(c => { const i = c.indexOf("="); return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))]; }));
const isAdmin = req => validToken(cookies(req).km_admin);
const secure = req => req.socket.encrypted || req.headers["x-forwarded-proto"] === "https";
const setCookie = (req, v, age) => `km_admin=${v}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${secure(req) ? "; Secure" : ""}`;
const ip = req => (process.env.TRUST_PROXY ? String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() : "") || req.socket.remoteAddress;

const hits = new Map();
function limited(key, max, win) { const now = Date.now(), a = (hits.get(key) || []).filter(t => now - t < win); a.push(now); hits.set(key, a); return a.length > max; }
setInterval(() => hits.clear(), 3600e3).unref();

function body(req) { return new Promise((ok, no) => { let d = "", n = 0; req.on("data", c => { n += c.length; if (n > 20000) { no(new Error("duże")); req.destroy(); } else d += c; }); req.on("end", () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { no(e); } }); }); }
const send = (res, code, obj, h = {}) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...h }); res.end(JSON.stringify(obj)); };

const ALPH = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function newCode() { for (;;) { let s = ""; for (const b of crypto.randomBytes(5)) s += ALPH[b % ALPH.length]; if (!orders.some(o => o.code === "KM-" + s)) return "KM-" + s; } }

function notify(o) {
  if (!WEBHOOK) return;
  fetch(WEBHOOK, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ allowed_mentions: { parse: [] }, embeds: [{ title: "🛒 Nowe zamówienie " + o.code, color: 0x8b5cf6,
    description: o.items.map(i => `• ${i.name} ×${i.qty}`).join("\n").slice(0, 1800),
    fields: [{ name: "Razem", value: o.total + " zł", inline: true }, { name: "Nick", value: o.nick || "—", inline: true }, { name: "Kontakt", value: o.contact || "—" }] }] }) }).catch(() => {});
}

async function createOrder(req, res) {
  if (limited("o:" + ip(req), 5, 600e3)) return send(res, 429, { error: "Za dużo zamówień, spróbuj za kilka minut." });
  const b = await body(req), cat = catalog(), items = []; let total = 0, needNick = false;
  for (const it of Array.isArray(b.items) ? b.items.slice(0, 30) : []) {
    const p = cat.get(String(it.id)), q = Math.floor(+it.qty);
    if (!p || !(q >= 1 && q <= 9999)) continue;
    items.push({ id: p.id, name: label(p), qty: q, price: p.price }); total += p.price * q; if (p.server) needNick = true;
  }
  if (!items.length) return send(res, 400, { error: "Pusty koszyk" });
  const nick = String(b.nick || "").trim();
  if (needNick && !/^[A-Za-z0-9_]{3,16}$/.test(nick)) return send(res, 400, { error: "Zły nick" });
  const o = { id: crypto.randomUUID(), code: newCode(), createdAt: Date.now(), updatedAt: Date.now(), status: "nowe", items, total: Math.round(total * 100) / 100, nick, contact: String(b.contact || "").slice(0, 100), note: "" };
  orders.unshift(o); persist(); notify(o);
  send(res, 201, { code: o.code, total: o.total });
}

const csvCell = v => { v = String(v ?? ""); if (/^[=+\-@]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };

async function admin(req, res, p, url) {
  if (p === "/api/admin/login" && req.method === "POST") {
    if (limited("l:" + ip(req), 8, 600e3)) return send(res, 429, { error: "Za dużo prób, spróbuj później." });
    const b = await body(req);
    if (typeof b.password !== "string" || !crypto.timingSafeEqual(sha(b.password), sha(PASS))) return send(res, 401, { error: "Złe hasło" });
    return send(res, 200, { ok: true }, { "Set-Cookie": setCookie(req, makeToken(), 43200) });
  }
  if (!isAdmin(req)) return send(res, 401, { error: "Brak dostępu" });
  if (req.method !== "GET" && req.headers["x-requested-with"] !== "km") return send(res, 403, { error: "Zabronione" });

  if (p === "/api/admin/logout") return send(res, 200, { ok: true }, { "Set-Cookie": setCookie(req, "", 0) });
  if (p === "/api/admin/export.csv") {
    const rows = [["kod", "data", "status", "nick", "kontakt", "pozycje", "razem", "notatka"].map(csvCell).join(",")].concat(orders.map(o =>
      [o.code, new Date(o.createdAt).toISOString(), o.status, o.nick, o.contact, o.items.map(i => `${i.name} x${i.qty}`).join("; "), o.total, o.note].map(csvCell).join(",")));
    res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=zamowienia.csv" });
    return res.end("\ufeff" + rows.join("\n"));
  }
  if (p === "/api/admin/orders" && req.method === "GET") {
    const st = url.searchParams.get("status") || "", q = (url.searchParams.get("q") || "").toLowerCase();
    const stats = { nowe: 0, oplacone: 0, zrealizowane: 0, anulowane: 0, revenue: 0 };
    for (const o of orders) { stats[o.status]++; if (o.status === "oplacone" || o.status === "zrealizowane") stats.revenue += o.total; }
    const list = orders.filter(o => (!st || o.status === st) && (!q || [o.code, o.nick, o.contact, o.note, ...o.items.map(i => i.name)].join(" ").toLowerCase().includes(q)));
    return send(res, 200, { orders: list.slice(0, 500), stats });
  }
  const m = p.match(/^\/api\/admin\/orders\/([\w-]+)$/);
  if (m) {
    const o = orders.find(x => x.id === m[1]);
    if (!o) return send(res, 404, { error: "Nie znaleziono" });
    if (req.method === "PATCH") {
      const b = await body(req);
      if (b.status !== undefined) { if (!STATUSES.includes(b.status)) return send(res, 400, { error: "Zły status" }); o.status = b.status; }
      if (b.note !== undefined) o.note = String(b.note).slice(0, 500);
      o.updatedAt = Date.now(); persist(); return send(res, 200, o);
    }
    if (req.method === "DELETE") { orders = orders.filter(x => x !== o); persist(); return send(res, 200, { ok: true }); }
  }
  send(res, 404, { error: "Nie znaleziono" });
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".mp3": "audio/mpeg", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
function serve(res, p) {
  const f = path.join(PUB, path.normalize(decodeURIComponent(p)));
  if (!f.startsWith(PUB + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); return res.end("Nie znaleziono"); }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(f)] || "application/octet-stream", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "Cache-Control": p === "/admin.html" ? "no-store" : "no-cache" });
  fs.createReadStream(f).pipe(res);
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x"), p = url.pathname;
    if (p === "/api/orders" && req.method === "POST") return await createOrder(req, res);
    if (p.startsWith("/api/admin/")) return await admin(req, res, p, url);
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
    serve(res, p === "/" ? "/index.html" : p === "/admin" ? "/admin.html" : p);
  } catch (e) { if (!res.headersSent) send(res, 400, { error: "Błędne żądanie" }); }
}).listen(PORT, () => console.log(`Sklep: http://localhost:${PORT}   Panel: http://localhost:${PORT}/admin`));
