# CLAUDE (VPS) — mission analyse

Modèle de consignes pour Claude Code **sur le VPS**.
Activation (une fois) : `cp CLAUDE.vps.md CLAUDE.local.md`
→ `CLAUDE.local.md` est chargé automatiquement, gitignoré (git pull ne l'écrase pas).

> ⚠️ Sur cette machine, **ignore la section « Delegations / Codex » du CLAUDE.md** :
> Codex est indisponible ici (compte bloqué) → **fais tout toi-même**.

## Le projet (en 30 s)
Bot Node.js zéro-dépendance (`node --experimental-sqlite server.js`, port 3000) :
suit 2 wallets Solana via PumpPortal, scan optionnel de tous les trades, **base SQLite**
`data/trades.db`, contrôle Telegram (boutons), site web coupable. `RECORD=1` = enregistrement actif.

### Carte des fichiers (ne pas tout relire)
- `server.js` — serveur complet (PumpPortal, SSE, SQLite, Telegram, export CSV).
- `public/index.html` — site autonome.
- `claudebot.mjs` — pont Telegram ↔ Claude.
- `data/trades.db` — la base à étudier. `.env` — secrets (jamais commiter/exposer).

### Schéma de la base
- `trades(signature PK, ts, mint, symbol, side, trader, is_tracked, sol_amount, token_amount, price_sol, market_cap_sol, pool)`
- `tokens(mint PK, symbol, name, first_seen, tracked_wallet, wallet_label, tracked_buy_ts, tracked_buy_mcap_sol)`
- `wallet_label` = `W1`/`W2`. `is_tracked=1` = trade d'un wallet suivi.
- PnL réel d'un wallet sur un token = Σ(sol des sells) − Σ(sol des buys) de ses trades `is_tracked`.

## Mission (read-only)
Étudier `data/trades.db` pour trouver une **stratégie rentable** basée sur les wallets suivis.
**Ne pas trader, ne pas modifier `server.js`.** Livrable : `analyse/report.md`.

## Règles d'économie de tokens (IMPORTANT)
1. **Jamais de lignes brutes** de la base / CSV dans le contexte — uniquement des **agrégats**.
2. Écrire des **scripts** (`analyse/*.mjs`) qui n'affichent que des **métriques** (compte, médiane,
   winrate, PnL, %≥2x…). Verbeux → fichier, lire seulement la fin.
3. Copier la base avant d'explorer : `cp data/trades.db data/trades.analyse.db`.
4. Réponses **compactes** : chiffres + conclusion, pas de recopie de données.

## Garde-fous
- Analyse séparée du trading : elle lit, elle n'exécute aucun ordre.
- Échantillon encore petit → résultats = **hypothèses**, pas vérités.
- Zéro dépendance npm : Node natif (`node:sqlite`, `fetch`), lancer avec `--experimental-sqlite`.
