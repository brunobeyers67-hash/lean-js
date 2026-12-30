import http from "node:http";
import { readFile, writeFile, mkdir, appendFile } from "node:fs/promises";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, extname } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const DEX = "https://api.dexscreener.com";
const DATA_FILE = join(__dirname, "data", "tokens.json");
const MAX_KEEP = 500;

// --- .env minimal ---
function loadEnv() {
  try {
    const txt = readFileSync(join(__dirname, ".env"), "utf8");
    for (const line of txt.split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
    }
  } catch {}
}
loadEnv();

const API_KEY = process.env.PUMPPORTAL_API_KEY || "";

// Wallets suivis (adresses Solana)
const WALLETS = [process.env.WALLET_TRACK_1, process.env.WALLET_TRACK_2].filter(Boolean);
const WALLET_SET = new Set(WALLETS);
const WALLET_LABEL = new Map(WALLETS.map((w, i) => [w, `W${i + 1}`]));

// ------------------------------------------------------------------
// Tokens achetés par les wallets suivis (mémoire + persistance disque)
// ------------------------------------------------------------------
let tokens = []; // plus récent en premier. { mint, wallet, signature, pool, symbol, name, receivedAt }
const byMint = new Set();

const stats = {
  pumpEvents: 0,       // events de trade reçus de PumpPortal pour nos wallets
  pumpConnected: false,
  dexRequests: 0,      // requêtes HTTP réellement envoyées à DexScreener
  dexCacheHits: 0,     // réponses servies depuis le cache
  tokenTrades: 0,      // trades (buy/sell) diffusés dans le flux global
  tokenSubs: 0,        // nb de tokens abonnés chez PumpPortal
  logging: /^(1|true|on|yes)$/i.test(process.env.RECORD || ""), // enregistrement DB : ON seulement si RECORD=1 (VPS), OFF en local
  logged: 0,           // nb de trades écrits sur disque
  scanEnabled: false,  // scan des trades tokens (subscribeTokenTrade) — OFF par défaut
  webEnabled: true,    // page web accessible (coupable via Telegram)
  startedAt: Date.now(),
};

async function loadHistory() {
  try {
    const raw = JSON.parse(await readFile(DATA_FILE, "utf8"));
    tokens = Array.isArray(raw) ? raw.slice(0, MAX_KEEP) : [];
    for (const t of tokens) byMint.add(t.mint);
    console.log(`Historique chargé : ${tokens.length} tokens`);
  } catch {
    tokens = [];
  }
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    try {
      await mkdir(dirname(DATA_FILE), { recursive: true });
      await writeFile(DATA_FILE, JSON.stringify(tokens.slice(0, MAX_KEEP)));
    } catch (e) {
      console.error("save error", e.message);
    }
  }, 2000);
}

// Ajoute un token quand un wallet suivi l'ACHÈTE (dédoublonné par mint).
function addBuy(d) {
  const mint = d.mint;
  const wallet = d.traderPublicKey || d.trader || "";
  const txType = (d.txType || "").toLowerCase();
  if (txType !== "buy") return;              // achats uniquement
  if (!WALLET_SET.has(wallet)) return;        // seulement nos 2 wallets
  if (!mint || byMint.has(mint)) return;      // un seul exemplaire par token
  byMint.add(mint);
  tokens.unshift({
    mint,
    wallet,
    walletLabel: WALLET_LABEL.get(wallet) || "",
    signature: d.signature || "",
    pool: d.pool || "",
    symbol: d.symbol || "",
    name: d.name || "",
    receivedAt: Date.now(),
  });
  tokenMeta.set(mint, { symbol: d.symbol || "", name: d.name || "", image: "" });
  if (tokens.length > MAX_KEEP) {
    const dropped = tokens.splice(MAX_KEEP);
    for (const t of dropped) byMint.delete(t.mint);
  }
  scheduleSave();
  // enregistre le point d'entrée du wallet suivi + le trade d'achat en base (toujours, même scan off)
  recordTokenEntry(mint, d.symbol, wallet, WALLET_LABEL.get(wallet), d.marketCapSol);
  logTrade({
    signature: d.signature, ts: Date.now(), mint, symbol: d.symbol || "", trader: wallet,
    isTracked: true, side: "buy", tokenAmount: Number(d.tokenAmount) || 0,
    solAmount: Number(d.solAmount) || 0, marketCapSol: d.marketCapSol ?? null, source: d.pool || "",
  });
  syncTokenSubs();        // abonne PumpPortal aux trades de ce nouveau token
  if (alertsEnabled) {
    tgSend(`🟢 <b>${WALLET_LABEL.get(wallet)}</b> a acheté <b>${d.symbol || mint.slice(0, 6)}</b>\n<code>${mint}</code>\nhttps://dexscreener.com/solana/${mint}`);
  }
  console.log(`+ achat ${WALLET_LABEL.get(wallet)} → ${d.symbol || mint} (${tokens.length} tokens)`);
}

// ------------------------------------------------------------------
// WebSocket PumpPortal 24/7 (reconnexion auto) — flux data gratuit, sans clé
// ------------------------------------------------------------------
let ws = null;               // socket PumpPortal "courante"
let reconnectDelay = 1000;
let scanEnabled = false;     // scan des trades tokens (subscribeTokenTrade) — OFF par défaut
let webEnabled = true;       // page web + endpoints accessibles (coupés via Telegram)

function setWeb(on) {
  webEnabled = on;
  stats.webEnabled = on;
  console.log(on ? "🌐 Site web activé" : "🔒 Site web désactivé");
}

// Active le scan : abonne PumpPortal aux trades de tous les tokens suivis.
function enableScan() {
  if (scanEnabled) return;
  scanEnabled = true;
  stats.scanEnabled = true;
  syncTokenSubs();
  console.log("▶️ Scan des tokens activé");
}
// Désactive le scan : désabonne tous les tokens (plus rien facturé pour les trades).
function disableScan() {
  if (!scanEnabled) return;
  scanEnabled = false;
  stats.scanEnabled = false;
  if (ws && ws.readyState === 1 && watchedMints.size) {
    const mints = [...watchedMints];
    for (let i = 0; i < mints.length; i += 100) {
      ws.send(JSON.stringify({ method: "unsubscribeTokenTrade", keys: mints.slice(i, i + 100) }));
    }
  }
  watchedMints.clear();
  stats.tokenSubs = 0;
  console.log("⏸️ Scan des tokens désactivé");
}

function connectPump() {
  if (WALLETS.length === 0) {
    console.error("Aucun WALLET_TRACK_1/2 dans .env — suivi désactivé");
    return;
  }
  if (!API_KEY) {
    console.error("PUMPPORTAL_API_KEY manquant — subscribeAccountTrade nécessite une clé financée (≥0.02 SOL)");
    return;
  }
  // subscribeAccountTrade EXIGE une clé API financée (≥0.02 SOL) — contrairement aux flux gratuits.
  const sock = new WebSocket(`wss://pumpportal.fun/api/data?api-key=${API_KEY}`);
  ws = sock;

  sock.onopen = () => {
    if (sock !== ws) { try { sock.close(); } catch {} return; }
    reconnectDelay = 1000;
    stats.pumpConnected = true;
    sock.send(JSON.stringify({ method: "subscribeAccountTrade", keys: WALLETS }));
    watchedMints.clear();          // la souscription est perdue à la déconnexion → on réabonne
    syncTokenSubs();               // abonne aux trades de tous les tokens du tableau
    console.log(`PumpPortal connecté — ${WALLETS.length} wallets + ${watchedMints.size} tokens`);
  };
  sock.onmessage = (e) => {
    if (sock !== ws) return;       // socket obsolète
    let d;
    try { d = JSON.parse(e.data); } catch { return; }
    if (d.message) {
      // message d'erreur éventuel (ex : clé non financée)
      if (/api key|funded|0\.02/i.test(d.message)) console.error("PumpPortal:", d.message);
      return;
    }
    const tt = (d.txType || "").toLowerCase();
    // 1) achat par un wallet suivi → tableau de gauche (et abonne le nouveau token)
    if (tt === "buy" && WALLET_SET.has(d.traderPublicKey)) { stats.pumpEvents++; addBuy(d); }
    // 2) trade sur un token suivi → flux global de droite
    if ((tt === "buy" || tt === "sell") && watchedMints.has(d.mint)) pushTokenTrade(d);
  };
  sock.onclose = () => {
    if (sock !== ws) return;       // socket obsolète/détachée : on ignore
    stats.pumpConnected = false;
    console.warn(`PumpPortal déconnecté — reconnexion dans ${reconnectDelay}ms`);
    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
    setTimeout(connectPump, delay);
  };
  sock.onerror = () => { /* 'close' suivra et gérera la reconnexion ; pas de close() ici (socket peut être en cours de connexion) */ };
}

// ------------------------------------------------------------------
// Flux LIVE de tous les trades des tokens via PumpPortal (subscribeTokenTrade)
//   même connexion WS que le suivi wallets ; events déjà parsés (buy/sell),
//   pas de cap ni d'appel externe (metered côté PumpPortal).
// ------------------------------------------------------------------
const tokenMeta = new Map();    // mint -> {symbol,name,image}
const watchedMints = new Set(); // mints abonnés en token-trade
const seenFeed = new Set();     // signatures déjà diffusées (dédup account+token trade)

const allTrades = [];           // flux global : tous les trades (plus récent en premier, cap 400)
const allClients = new Set();   // clients SSE du flux global

// (Ré)abonne PumpPortal aux trades de TOUS les tokens du tableau, par lots de 100 clés.
function syncTokenSubs() {
  if (!scanEnabled || !ws || ws.readyState !== 1) return;
  const toAdd = tokens.map((t) => t.mint).filter((m) => !watchedMints.has(m));
  for (let i = 0; i < toAdd.length; i += 100) {
    const batch = toAdd.slice(i, i + 100);
    ws.send(JSON.stringify({ method: "subscribeTokenTrade", keys: batch }));
    for (const m of batch) watchedMints.add(m);
  }
  stats.tokenSubs = watchedMints.size;
}

// Normalise + diffuse un event de trade PumpPortal (buy/sell) dans le flux global.
function pushTokenTrade(d) {
  const sig = d.signature;
  if (!sig || seenFeed.has(sig)) return;         // dédup (account-trade + token-trade)
  seenFeed.add(sig);
  if (seenFeed.size > 10000) seenFeed.clear();
  const mint = d.mint;
  const meta = tokenMeta.get(mint);
  const trade = {
    signature: sig,
    ts: Date.now(),
    mint,
    symbol: meta?.symbol || mint.slice(0, 6),
    image: meta?.image || "",
    trader: d.traderPublicKey || "",
    isTracked: WALLET_SET.has(d.traderPublicKey),
    side: (d.txType || "").toLowerCase() === "sell" ? "sell" : "buy",
    tokenAmount: Number(d.tokenAmount) || 0,
    solAmount: Number(d.solAmount) || 0,
    source: d.pool || "",
    marketCapSol: d.marketCapSol ?? null,
  };
  allTrades.unshift(trade);
  if (allTrades.length > 400) allTrades.length = 400;
  stats.tokenTrades++;
  logTrade(trade);
  strategiesOnTrade(trade);
  const line = `data: ${JSON.stringify(trade)}\n\n`;
  for (const res of allClients) { try { res.write(line); } catch {} }
}

// ------------------------------------------------------------------
// Moteur de paper-trading : 10 stratégies simulées en direct sur le flux
//   (inspirées de l'analyse : bandes de mcap, TP/SL, trailing, momentum, wallets)
//   mc = market_cap_sol sert de proxy de prix. Frais A/R = FEE.
// ------------------------------------------------------------------
const FEE = 0.08;
const pressure = new Map();   // mint -> [{ts,side}] (10s) pour le momentum
const walletsOf = new Map();  // mint -> Set(W1/W2) ayant acheté

const strategies = [
  { id: 1, name: "MC 150-450 · TP25/trail20/30m", exit: { tp: 1.25, sl: 0.5, trail: 0.20, maxMs: 1800000 },
    entry: (t) => t.isTracked && t.side === "buy" && t.mc >= 150 && t.mc <= 450 },
  { id: 2, name: "W1 · TP25/trail20/30m", exit: { tp: 1.25, sl: 0.5, trail: 0.20, maxMs: 1800000 },
    entry: (t) => t.isTracked && t.side === "buy" && t.wallet === "W1" },
  { id: 3, name: "MC>450 · +10/-10/5m", exit: { tp: 1.10, sl: 0.90, maxMs: 300000 },
    entry: (t) => t.isTracked && t.side === "buy" && t.mc > 450 },
  { id: 4, name: "Dip -10% · +10/-10/5m", entryAdj: 0.90, exit: { tp: 1.10, sl: 0.90, maxMs: 300000 },
    entry: (t) => t.isTracked && t.side === "buy" },
  { id: 5, name: "Momentum 10s · +10/-10/5m", exit: { tp: 1.10, sl: 0.90, maxMs: 300000 },
    entry: (t, ctx) => ctx.netBuys >= 5 },
  { id: 6, name: "W1&W2 même token · +10/-10/5m", exit: { tp: 1.10, sl: 0.90, maxMs: 300000 },
    entry: (t) => t.isTracked && t.side === "buy" && (walletsOf.get(t.mint)?.size >= 2) },
  { id: 7, name: "Trailing 15% · 60m", exit: { sl: 0.5, trail: 0.15, maxMs: 3600000 },
    entry: (t) => t.isTracked && t.side === "buy" },
  { id: 8, name: "Scalp +8/-8 · 2m", exit: { tp: 1.08, sl: 0.92, maxMs: 120000 },
    entry: (t) => t.isTracked && t.side === "buy" },
  { id: 9, name: "Runner MC<150 · TP2x/trail30/60m", exit: { tp: 2.0, sl: 0.5, trail: 0.30, maxMs: 3600000 },
    entry: (t) => t.isTracked && t.side === "buy" && t.mc > 0 && t.mc < 150 },
  { id: 10, name: "Trail 10% · SL15 · 30m", exit: { sl: 0.85, trail: 0.10, maxMs: 1800000 },
    entry: (t) => t.isTracked && t.side === "buy" },
];
for (const s of strategies) s._ = { open: new Map(), entered: new Set(), n: 0, wins: 0, sum: 0, last: null };

function stratExit(strat, pos, t) {
  const r = t.mc / pos.entryMc;
  const p = strat.exit;
  if (p.tp && r >= p.tp) return p.tp;
  if (p.sl && r <= p.sl) return r;
  if (p.trail != null && t.mc <= pos.peak * (1 - p.trail)) return r;
  if (p.maxMs && t.ts - pos.entryTs >= p.maxMs) return r;
  return null;
}
function stratClose(strat, exitMult) {
  const realized = exitMult * (1 - FEE) - 1;
  const st = strat._;
  st.n++; st.sum += realized; if (realized > 0) st.wins++;
  st.last = realized;
}

function strategiesOnTrade(trade) {
  if (!trade.mint) return;
  const t = {
    mint: trade.mint, mc: trade.marketCapSol || 0, ts: trade.ts,
    side: trade.side, isTracked: trade.isTracked,
    wallet: WALLET_LABEL.get(trade.trader) || "",
  };
  // momentum (buys nets sur 10s)
  let rec = pressure.get(t.mint); if (!rec) { rec = []; pressure.set(t.mint, rec); }
  rec.push({ ts: t.ts, side: t.side });
  while (rec.length && t.ts - rec[0].ts > 10000) rec.shift();
  const netBuys = rec.reduce((a, x) => a + (x.side === "buy" ? 1 : -1), 0);
  // wallets ayant acheté ce token
  if (t.isTracked && t.side === "buy" && t.wallet) {
    let s = walletsOf.get(t.mint); if (!s) { s = new Set(); walletsOf.set(t.mint, s); } s.add(t.wallet);
  }
  const ctx = { netBuys };
  for (const strat of strategies) {
    const st = strat._;
    const pos = st.open.get(t.mint);
    if (pos) {
      if (t.mc > pos.peak) pos.peak = t.mc;
      const ex = stratExit(strat, pos, t);
      if (ex !== null) { stratClose(strat, ex); st.open.delete(t.mint); }
    } else if (t.mc > 0 && !st.entered.has(t.mint) && strat.entry(t, ctx)) {
      st.open.set(t.mint, { entryMc: (strat.entryAdj ? t.mc * strat.entryAdj : t.mc), entryTs: t.ts, peak: t.mc });
      st.entered.add(t.mint);
    }
  }
}

// ------------------------------------------------------------------
// Base SQLite des trades (dataset pour étudier/backtester les stratégies)
//   node:sqlite intégré (zéro dépendance) — lancer avec --experimental-sqlite
//   Schéma :
//     trades  : chaque trade (granulaire) — prix, mcap, côté, trader, is_tracked…
//     tokens  : métadonnées + point d'entrée des wallets suivis (pour labelliser)
// ------------------------------------------------------------------
const DB_FILE = join(__dirname, "data", "trades.db");
const TRADES_LOG = join(__dirname, "data", "trades.jsonl"); // fallback si sqlite indispo
let db = null, stmtTrade = null, stmtTokenMeta = null, stmtTokenEntry = null;
let logBuffer = [];

try {
  mkdirSync(join(__dirname, "data"), { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  db = new DatabaseSync(DB_FILE);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS trades (
      signature       TEXT PRIMARY KEY,
      ts              INTEGER NOT NULL,
      mint            TEXT NOT NULL,
      symbol          TEXT,
      side            TEXT NOT NULL,
      trader          TEXT,
      is_tracked      INTEGER DEFAULT 0,
      sol_amount      REAL,
      token_amount    REAL,
      price_sol       REAL,
      market_cap_sol  REAL,
      pool            TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_trades_mint_ts ON trades(mint, ts);
    CREATE INDEX IF NOT EXISTS idx_trades_ts      ON trades(ts);
    CREATE INDEX IF NOT EXISTS idx_trades_trader  ON trades(trader);
    CREATE TABLE IF NOT EXISTS tokens (
      mint                 TEXT PRIMARY KEY,
      symbol               TEXT,
      name                 TEXT,
      first_seen           INTEGER,
      tracked_wallet       TEXT,
      wallet_label         TEXT,
      tracked_buy_ts       INTEGER,
      tracked_buy_mcap_sol REAL
    );
  `);
  stmtTrade = db.prepare(`INSERT OR IGNORE INTO trades
    (signature, ts, mint, symbol, side, trader, is_tracked, sol_amount, token_amount, price_sol, market_cap_sol, pool)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  stmtTokenMeta = db.prepare(`INSERT INTO tokens (mint, symbol, name, first_seen) VALUES (?, ?, ?, ?)
    ON CONFLICT(mint) DO UPDATE SET symbol=COALESCE(excluded.symbol, tokens.symbol), name=COALESCE(excluded.name, tokens.name)`);
  stmtTokenEntry = db.prepare(`INSERT INTO tokens (mint, symbol, first_seen, tracked_wallet, wallet_label, tracked_buy_ts, tracked_buy_mcap_sol)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(mint) DO UPDATE SET
      tracked_wallet=COALESCE(tokens.tracked_wallet, excluded.tracked_wallet),
      wallet_label=COALESCE(tokens.wallet_label, excluded.wallet_label),
      tracked_buy_ts=COALESCE(tokens.tracked_buy_ts, excluded.tracked_buy_ts),
      tracked_buy_mcap_sol=COALESCE(tokens.tracked_buy_mcap_sol, excluded.tracked_buy_mcap_sol)`);
  stats.logged = db.prepare("SELECT COUNT(*) c FROM trades").get().c;
  console.log(`SQLite prêt (${DB_FILE}) — ${stats.logged} trades en base`);
} catch (e) {
  console.warn("node:sqlite indisponible — fallback JSONL. Lance avec: node --experimental-sqlite server.js");
  db = null;
}

function logTrade(t) {
  if (!stats.logging) return;
  logBuffer.push(t);
}

function recordTokenMeta(mint, symbol, name) {
  if (!stats.logging || !stmtTokenMeta) return;
  try { stmtTokenMeta.run(mint, symbol || null, name || null, Date.now()); } catch {}
}
function recordTokenEntry(mint, symbol, wallet, label, mcapSol) {
  if (!stats.logging || !stmtTokenEntry) return;
  try { stmtTokenEntry.run(mint, symbol || null, Date.now(), wallet, label, Date.now(), mcapSol ?? null); } catch {}
}

function flushDb() {
  if (logBuffer.length === 0) return;
  const batch = logBuffer;
  logBuffer = [];
  if (db && stmtTrade) {
    try {
      db.exec("BEGIN");
      for (const t of batch) {
        const price = t.tokenAmount ? t.solAmount / t.tokenAmount : null;
        stmtTrade.run(t.signature, t.ts, t.mint, t.symbol || null, t.side, t.trader || null,
          t.isTracked ? 1 : 0, t.solAmount ?? null, t.tokenAmount ?? null, price, t.marketCapSol ?? null, t.source || null);
      }
      db.exec("COMMIT");
      stats.logged = db.prepare("SELECT COUNT(*) c FROM trades").get().c;
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      console.error("DB insert error", e.message);
    }
  } else {
    const lines = batch.map((t) => JSON.stringify({ ts: t.ts, mint: t.mint, sym: t.symbol, side: t.side, sol: t.solAmount, tok: t.tokenAmount, mc: t.marketCapSol, src: t.source, trader: t.trader })).join("\n") + "\n";
    mkdir(dirname(TRADES_LOG), { recursive: true }).then(() => appendFile(TRADES_LOG, lines)).catch(() => {});
    stats.logged += batch.length;
  }
}

// ------------------------------------------------------------------
// Contrôle Telegram (polling long, restreint à ton chat)
// ------------------------------------------------------------------
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TG_STATE = join(__dirname, "data", "telegram.json");
let tgChat = process.env.TELEGRAM_CHAT_ID || "";
let tgOffset = 0;
let alertsEnabled = true;
try { const s = JSON.parse(readFileSync(TG_STATE, "utf8")); if (s.chat) tgChat = String(s.chat); } catch {}

async function tgApi(method, body) {
  if (!TG_TOKEN) return { ok: false };
  try {
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return await r.json();
  } catch { return { ok: false }; }
}
async function tgSend(text, chat = tgChat) {
  if (!chat) return { ok: false };
  return tgApi("sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true });
}
function tgLinkChat(id) {
  tgChat = String(id);
  try { mkdirSync(dirname(TG_STATE), { recursive: true }); writeFileSync(TG_STATE, JSON.stringify({ chat: tgChat })); } catch {}
  console.log("Telegram: chat lié →", tgChat);
}

function tgStatus() {
  return [
    "<b>📊 Statut du bot</b>",
    `PumpPortal : ${stats.pumpConnected ? "🟢 connecté" : "🔴 déconnecté"}`,
    `Scan tokens : ${scanEnabled ? "🟢 ON" : "⚪ OFF"}`,
    `Site web : ${webEnabled ? "🟢 ON" : "🔒 OFF"}`,
    `Tokens suivis : <b>${stats.tokenSubs}</b>`,
    `Trades reçus : <b>${stats.tokenTrades}</b>`,
    `Achats wallets : <b>${stats.pumpEvents}</b>`,
    `Enregistrement DB : ${stats.logging ? "🟢 ON" : "⚪ OFF"} (<b>${stats.logged}</b> trades)`,
    `Alertes achat : ${alertsEnabled ? "🟢 ON" : "⚪ OFF"}`,
  ].join("\n");
}

function tgPanelText() {
  return "🎛 <b>Panneau de contrôle</b>\n\n" + tgStatus();
}
function tgKeyboard() {
  return {
    inline_keyboard: [
      [{ text: scanEnabled ? "⏸️ Arrêter le scan" : "▶️ Démarrer le scan", callback_data: "toggle_pump" }],
      [{ text: webEnabled ? "🔒 Couper le site" : "🌐 Activer le site", callback_data: "toggle_web" }],
      [{ text: `📝 Log : ${stats.logging ? "ON ✅" : "OFF ⚪"}`, callback_data: "toggle_log" },
       { text: `🔔 Alertes : ${alertsEnabled ? "ON ✅" : "OFF ⚪"}`, callback_data: "toggle_alerts" }],
      [{ text: "🔄 Actualiser", callback_data: "status" }],
    ],
  };
}
async function tgMenu() {
  return tgApi("sendMessage", { chat_id: tgChat, text: tgPanelText(), parse_mode: "HTML", reply_markup: tgKeyboard() });
}
async function tgHandle(text) {
  const cmd = (text.trim().split(/\s+/)[0] || "").toLowerCase();
  if (["/start", "/menu", "/panel", "/status", "/stats", "/help"].includes(cmd)) await tgMenu();
  else await tgSend("Ouvre le panneau de contrôle 👉 /menu");
}
async function tgCallback(cq) {
  const data = cq.data || "";
  let note = "Actualisé";
  if (data === "toggle_pump") {
    if (scanEnabled) { disableScan(); note = "⏸️ Scan arrêté"; }
    else { enableScan(); note = "▶️ Scan démarré"; }
  } else if (data === "toggle_web") {
    setWeb(!webEnabled); note = webEnabled ? "🌐 Site activé" : "🔒 Site coupé";
  } else if (data === "toggle_log") {
    stats.logging = !stats.logging; note = "Journalisation " + (stats.logging ? "ON" : "OFF");
  } else if (data === "toggle_alerts") {
    alertsEnabled = !alertsEnabled; note = "Alertes " + (alertsEnabled ? "ON" : "OFF");
  }
  await tgApi("answerCallbackQuery", { callback_query_id: cq.id, text: note });
  await tgApi("editMessageText", {
    chat_id: cq.message.chat.id, message_id: cq.message.message_id,
    text: tgPanelText(), parse_mode: "HTML", reply_markup: tgKeyboard(),
  });
}

async function tgPoll() {
  if (!TG_TOKEN) return;
  try {
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getUpdates?timeout=25&offset=${tgOffset}`);
    const j = await r.json();
    for (const u of (j.result || [])) {
      tgOffset = u.update_id + 1;
      if (u.callback_query) {               // appui sur un bouton
        const cq = u.callback_query;
        const from = String(cq.message?.chat?.id || cq.from?.id || "");
        if (!tgChat) tgLinkChat(from);
        if (from !== tgChat) { await tgApi("answerCallbackQuery", { callback_query_id: cq.id }); continue; }
        await tgCallback(cq);
        continue;
      }
      const msg = u.message;
      if (!msg || !msg.text) continue;
      const from = String(msg.chat.id);
      if (!tgChat) {                        // apprentissage auto du 1er chat qui écrit
        tgLinkChat(from);
        await tgMenu();
        continue;
      }
      if (from !== tgChat) continue;        // ignore les autres chats
      await tgHandle(msg.text);
    }
  } catch {}
  setTimeout(tgPoll, 1000);
}

// ------------------------------------------------------------------
// Enrichissement marché via DexScreener
// ------------------------------------------------------------------
const cache = new Map();
const TTL_MS = 20_000;

async function cachedJson(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.ts < TTL_MS) { stats.dexCacheHits++; return hit.data; }
  stats.dexRequests++;
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`DexScreener ${res.status}`);
  const data = await res.json();
  cache.set(url, { ts: Date.now(), data });
  return data;
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function enrich(list) {
  const addrs = list.map((t) => t.mint);
  const pairByToken = new Map();
  for (const group of chunk(addrs, 30)) {
    const pairs = await cachedJson(`${DEX}/tokens/v1/solana/${group.join(",")}`).catch(() => []);
    for (const p of pairs || []) {
      const a = p.baseToken?.address;
      if (!a) continue;
      const cur = pairByToken.get(a);
      if (!cur || (p.liquidity?.usd || 0) > (cur.liquidity?.usd || 0)) pairByToken.set(a, p);
    }
  }
  return list.map((t) => {
    const p = pairByToken.get(t.mint);
    const symbol = p?.baseToken?.symbol || t.symbol || t.mint.slice(0, 6);
    const name = p?.baseToken?.name || t.name || "";
    const image = p?.info?.imageUrl || "";
    tokenMeta.set(t.mint, { symbol, name, image });   // sert aussi à étiqueter le flux global
    recordTokenMeta(t.mint, symbol, name);            // complète les métadonnées en base
    return {
      mint: t.mint,
      wallet: t.wallet,
      walletLabel: t.walletLabel,
      symbol,
      name,
      image,
      pool: t.pool,
      boughtAt: t.receivedAt,
      url: p?.url || `https://dexscreener.com/solana/${t.mint}`,
      priceUsd: p ? Number(p.priceUsd) : null,
      marketCap: p?.marketCap ?? p?.fdv ?? null,
      liquidityUsd: p?.liquidity?.usd ?? null,
      volume24h: p?.volume?.h24 ?? null,
      priceChange24h: p?.priceChange?.h24 ?? null,
      dexId: p?.dexId || "",
    };
  });
}

// ------------------------------------------------------------------
// Serveur HTTP
// ------------------------------------------------------------------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (!webEnabled) {                 // site coupé via Telegram → rien n'est exposé
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
    res.end("Service temporairement indisponible.");
    return;
  }

  if (url.pathname === "/api/tokens") {
    try {
      const limit = Math.min(Number(url.searchParams.get("limit")) || 100, MAX_KEEP);
      const out = await enrich(tokens.slice(0, limit));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        updatedAt: Date.now(),
        total: tokens.length,
        count: out.length,
        wallets: WALLETS.map((w, i) => ({ label: `W${i + 1}`, address: w })),
        stats,
        tokens: out,
      }));
    } catch (e) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/strategies") {
    const out = strategies.map((s) => {
      const st = s._;
      return {
        id: s.id, name: s.name, trades: st.n, open: st.open.size,
        winrate: st.n ? Math.round(100 * st.wins / st.n) : 0,
        avgPct: st.n ? +(100 * st.sum / st.n).toFixed(1) : 0,
        cumPct: +(100 * st.sum).toFixed(0),
      };
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ updatedAt: Date.now(), fee: FEE, scanEnabled, strategies: out }));
    return;
  }

  if (url.pathname === "/api/trades/all") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "connection": "keep-alive",
    });
    res.write(":ok\n\n");
    allClients.add(res);
    for (const t of [...allTrades].reverse()) res.write(`data: ${JSON.stringify(t)}\n\n`);
    const ping = setInterval(() => { try { res.write(":\n\n"); } catch {} }, 15000);
    req.on("close", () => { clearInterval(ping); allClients.delete(res); });
    return;
  }

  if (url.pathname === "/api/export/trades.csv" || url.pathname === "/api/export/tokens.csv") {
    if (!db) { res.writeHead(503, { "content-type": "text/plain; charset=utf-8" }); res.end("Base indisponible (lance avec --experimental-sqlite)"); return; }
    const isTok = url.pathname.endsWith("tokens.csv");
    const table = isTok ? "tokens" : "trades";
    const cols = isTok
      ? ["mint", "symbol", "name", "first_seen", "tracked_wallet", "wallet_label", "tracked_buy_ts", "tracked_buy_mcap_sol"]
      : ["signature", "ts", "mint", "symbol", "side", "trader", "is_tracked", "sol_amount", "token_amount", "price_sol", "market_cap_sol", "pool"];
    const order = isTok ? "first_seen" : "ts";
    const csvEsc = (v) => {
      if (v === null || v === undefined) return "";
      const s = String(v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    res.writeHead(200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${table}_${new Date().toISOString().slice(0, 10)}.csv"`,
    });
    res.write(cols.join(",") + "\n");
    try {
      const stmt = db.prepare(`SELECT ${cols.join(",")} FROM ${table} ORDER BY ${order} ASC`);
      const rows = typeof stmt.iterate === "function" ? stmt.iterate() : stmt.all();
      for (const row of rows) res.write(cols.map((c) => csvEsc(row[c])).join(",") + "\n");
    } catch (e) {
      res.write(`# erreur export: ${e.message}\n`);
    }
    res.end();
    return;
  }

  let file = url.pathname === "/" ? "/index.html" : url.pathname;
  try {
    const content = await readFile(join(__dirname, "public", file));
    res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream" });
    res.end(content);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
});

await loadHistory();
connectPump();          // wallets + abonnement token-trade (dans onopen)
setInterval(flushDb, 1000);    // écrit les trades en base par lots
if (TG_TOKEN) {
  tgPoll();
  const r = await tgMenu();
  if (r && r.ok === false) {
    const why = r.description || "aucun chat lié";
    console.warn(`Telegram: message de démarrage non envoyé (${why}). Écris un message à ton bot pour le lier automatiquement.`);
    if (tgChat) tgChat = "";   // chat_id invalide → bascule en apprentissage auto
  } else {
    console.log("Telegram actif — message de démarrage envoyé à", tgChat);
  }
} else {
  console.warn("TELEGRAM_BOT_TOKEN absent du .env — contrôle Telegram désactivé (ajoute le token de @BotFather)");
}
server.listen(PORT, () => console.log(`Tokens achetés (wallets suivis) → http://localhost:${PORT}`));
