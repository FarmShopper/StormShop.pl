// ===== USTAWIENIA (edytuj tylko tutaj) =====
const ADMIN_PASSWORD = "ZMIEN_NA_SWOJE_HASLO";   // min. 8 znaków; to hasło wpisujesz w panelu admina
const SHOP_URL = "";                              // adres Twojego sklepu na GitHub Pages (np. https://nick.github.io/sklep/) - wtedy ceny liczy skrypt
const DISCORD_WEBHOOK = "";                       // opcjonalnie: webhook kanału Discord na powiadomienia o zamówieniach
// ===== KONIEC USTAWIEŃ =====

const HEAD = ["id", "code", "createdAt", "updatedAt", "status", "nick", "contact", "items", "total", "note"];
const STATUSES = ["nowe", "oplacone", "zrealizowane", "anulowane"];

function sheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName("Zamowienia");
  if (!sh) {
    sh = ss.insertSheet("Zamowienia");
    sh.getRange("A:J").setNumberFormat("@");   // wszystko jako tekst (zabezpiecza przed formułami)
    sh.appendRow(HEAD);
  }
  return sh;
}
const out_ = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
const label_ = p => p.sec === "Craftcube" ? p.name + " (Craftcube · " + p.cat + ")" : p.name;

function catalog_() {
  if (!SHOP_URL) return null;
  const cache = CacheService.getScriptCache();
  let txt = cache.get("catalog");
  if (!txt) {
    const html = UrlFetchApp.fetch(SHOP_URL, { muteHttpExceptions: true }).getContentText();
    const a = html.indexOf("const PRODUCTS = ["), b = html.indexOf("];", a);
    if (a < 0 || b < 0) return null;
    txt = html.slice(a + "const PRODUCTS = ".length, b + 1);
    cache.put("catalog", txt, 600);
  }
  try { const m = {}; eval("(" + txt + ")").forEach(p => { m[p.id] = p; }); return m; } catch (e) { return null; }
}

function checkPass_(p) {
  const c = CacheService.getScriptCache(), f = +(c.get("fails") || 0);
  if (f >= 10 || ADMIN_PASSWORD.length < 8) return false;
  if (typeof p === "string" && p === ADMIN_PASSWORD) return true;
  c.put("fails", String(f + 1), 600);
  return false;
}

function createOrder_(b) {
  const c = CacheService.getScriptCache(), n = +(c.get("orders") || 0);
  if (n >= 30) return { ok: false, error: "Za dużo zamówień, spróbuj za kilka minut." };
  c.put("orders", String(n + 1), 600);

  const cat = catalog_(), items = [];
  let total = 0, needNick = false;
  for (const it of (Array.isArray(b.items) ? b.items.slice(0, 30) : [])) {
    const q = Math.floor(+it.qty);
    if (!(q >= 1 && q <= 9999)) continue;
    let name, price;
    if (cat) {
      const p = cat[String(it.id)];
      if (!p) continue;
      name = label_(p); price = p.price; if (p.server) needNick = true;
    } else {
      name = String(it.name || it.id).slice(0, 120); price = Math.max(0, +it.price || 0);
    }
    items.push({ id: String(it.id), name: name, qty: q, price: price });
    total += price * q;
  }
  if (!items.length) return { ok: false, error: "Pusty koszyk" };
  const nick = String(b.nick || "").trim();
  if ((needNick || nick) && !/^[A-Za-z0-9_]{3,16}$/.test(nick)) return { ok: false, error: "Zły nick" };
  total = Math.round(total * 100) / 100;

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  let code;
  try {
    const sh = sheet_(), last = sh.getLastRow();
    const codes = last > 1 ? sh.getRange(2, 2, last - 1, 1).getValues().map(r => String(r[0])) : [];
    const A = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    do { code = "KM-"; for (let i = 0; i < 5; i++) code += A.charAt(Math.floor(Math.random() * A.length)); } while (codes.indexOf(code) >= 0);
    const now = Date.now();
    sh.appendRow([Utilities.getUuid(), code, now, now, "nowe", nick, String(b.contact || "").slice(0, 100), JSON.stringify(items), total, ""]);
  } finally { lock.releaseLock(); }

  if (DISCORD_WEBHOOK) {
    try {
      UrlFetchApp.fetch(DISCORD_WEBHOOK, { method: "post", contentType: "application/json", muteHttpExceptions: true,
        payload: JSON.stringify({ allowed_mentions: { parse: [] }, embeds: [{ title: "🛒 Nowe zamówienie " + code, color: 0x8b5cf6,
          description: items.map(i => "• " + i.name + " ×" + i.qty).join("\n").slice(0, 1800),
          fields: [{ name: "Razem", value: total + " zł", inline: true }, { name: "Nick", value: nick || "—", inline: true }] }] }) });
    } catch (e) {}
  }
  return { ok: true, code: code, total: total };
}

function readAll_() {
  const sh = sheet_(), last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, HEAD.length).getValues().map(r => {
    let items = []; try { items = JSON.parse(r[7]); } catch (e) {}
    return { id: String(r[0]), code: String(r[1]), createdAt: +r[2], updatedAt: +r[3], status: String(r[4]), nick: String(r[5]),
      contact: String(r[6]), items: items, total: +r[8], note: String(r[9] || "") };
  }).reverse();
}

function rowOf_(sh, id) {
  const last = sh.getLastRow();
  if (last < 2) return -1;
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]) === id) return i + 2;
  return -1;
}

function doPost(e) {
  let b;
  try { b = JSON.parse(e.postData.contents); } catch (x) { return out_({ ok: false, error: "Błędne żądanie" }); }
  if (b.action === "order") return out_(createOrder_(b));
  if (!checkPass_(b.password)) return out_({ ok: false, error: "Złe hasło lub zbyt wiele prób (spróbuj za 10 minut)" });

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sh = sheet_();
    if (b.action === "list") return out_({ ok: true, orders: readAll_() });
    const row = rowOf_(sh, String(b.id || ""));
    if (row < 0) return out_({ ok: false, error: "Nie znaleziono zamówienia" });
    if (b.action === "update") {
      if (b.status !== undefined) { if (STATUSES.indexOf(b.status) < 0) return out_({ ok: false, error: "Zły status" }); sh.getRange(row, 5).setValue(b.status); }
      if (b.note !== undefined) sh.getRange(row, 10).setValue(String(b.note).slice(0, 500));
      sh.getRange(row, 4).setValue(Date.now());
      return out_({ ok: true });
    }
    if (b.action === "delete") { sh.deleteRow(row); return out_({ ok: true }); }
    return out_({ ok: false, error: "Nieznana akcja" });
  } finally { lock.releaseLock(); }
}

function doGet() { return out_({ ok: true, info: "Sklep Kod Majstry - serwer zamówień działa" }); }
