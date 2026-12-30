// Pont Telegram <-> Claude Code.
// Tu écris à un 2e bot Telegram → il lance `claude -p` dans ce dossier
// (donc avec accès à data/trades.db) et te renvoie la réponse.
//
// Prérequis sur le VPS :
//   - claude installé et connecté (CLAUDE_CODE_OAUTH_TOKEN exporté)
//   - .env avec TELEGRAM_CLAUDE_TOKEN=... (nouveau bot @BotFather, token DIFFÉRENT du bot de trading)
//   - (optionnel) TELEGRAM_CLAUDE_CHAT=... sinon il apprend ton chat au 1er message
// Lancer :  node claudebot.mjs   (dans un tmux ou via pm2)

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const DIR = dirname(fileURLToPath(import.meta.url));

// --- .env ---
const env = {};
try {
  for (const l of readFileSync(`${DIR}/.env`, "utf8").split("\n")) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].trim();
  }
} catch {}
const TOKEN = process.env.TELEGRAM_CLAUDE_TOKEN || env.TELEGRAM_CLAUDE_TOKEN || "";
let CHAT = process.env.TELEGRAM_CLAUDE_CHAT || env.TELEGRAM_CLAUDE_CHAT || "";
if (!TOKEN) { console.error("TELEGRAM_CLAUDE_TOKEN manquant dans .env"); process.exit(1); }

const API = `https://api.telegram.org/bot${TOKEN}`;
let offset = 0, busy = false, started = false;

async function send(text) {
  for (let i = 0; i < text.length; i += 4000) {
    await fetch(`${API}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: CHAT, text: text.slice(i, i + 4000) }),
    }).catch(() => {});
  }
}

// Lance Claude en mode non-interactif dans le dossier du projet.
function runClaude(prompt) {
  return new Promise((resolve) => {
    const args = ["-p", prompt, "--permission-mode", "bypassPermissions", "--output-format", "text"];
    if (started) args.splice(2, 0, "--continue"); // garde le fil de la conversation
    const p = spawn("claude", args, { cwd: DIR, env: process.env });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", () => { started = true; resolve(out.trim() || (err.trim() ? "⚠️ " + err.trim().slice(0, 1000) : "(pas de réponse)")); });
    p.on("error", (e) => resolve("⚠️ " + e.message + " — 'claude' est-il installé et dans le PATH ?"));
  });
}

async function poll() {
  try {
    const r = await fetch(`${API}/getUpdates?timeout=25&offset=${offset}`);
    const j = await r.json();
    for (const u of (j.result || [])) {
      offset = u.update_id + 1;
      const m = u.message;
      if (!m || !m.text) continue;
      const from = String(m.chat.id);
      if (!CHAT) { CHAT = from; await send("✅ Lié. Pose-moi tes questions d'analyse, je réponds via Claude dans le projet."); }
      if (from !== CHAT) continue;
      if (m.text === "/reset") { started = false; await send("🔄 Conversation réinitialisée."); continue; }
      if (busy) { await send("⏳ Je termine la requête précédente…"); continue; }
      busy = true;
      await send("⏳ Réflexion…");
      const ans = await runClaude(m.text);
      await send(ans);
      busy = false;
    }
  } catch {}
  setTimeout(poll, 1000);
}

console.log("Pont Claude <-> Telegram démarré (cwd:", DIR, ")");
if (CHAT) send("🤖 Pont Claude prêt. Envoie une question (ex: analyse data/trades.db). /reset pour repartir à zéro.");
poll();
