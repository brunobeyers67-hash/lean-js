# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Delegations

**Objectif : économiser au maximum les tokens Claude sans perdre en qualité.** Le travail lourd est
délégué à **Codex** (CLI `codex`, mode non interactif `codex exec`), sans demander de confirmation.
Claude orchestre, fournit le contexte à Codex, puis **vérifie** le résultat.

> Principe clé : les tokens Claude = tout ce qui entre dans son contexte (conversation + sorties
> d'outils + fichiers lus). Déléguer n'économise que si **ce qui revient à Claude reste compact**.
> Lire tout le diff/les logs de Codex annule le gain. Pour les petites tâches, déléguer coûte PLUS
> cher que de les faire soi-même → petit = Claude, gros = Codex.

**Qu'est-ce qui part chez Codex (« lourd ») :**
- Nouvelle feature complète, ou changement touchant plusieurs fichiers.
- Refactor important, migration, génération de boilerplate conséquent.
- Exploration/compréhension d'une grosse base de code (évite à Claude de lire beaucoup de fichiers).

**Ce que Claude garde pour lui-même :**
- Petites corrections, one-liners, ajustements de config, questions/explications.
- L'orchestration : découper la tâche, rédiger un prompt précis pour Codex, lancer `codex exec`.

**Comment lancer Codex pour préserver les tokens Claude :**
- Codex **écrit directement sur disque** ; ne pas lui faire renvoyer le contenu des fichiers dans le chat.
- Rediriger les logs verbeux vers un fichier, ne lire que la fin :
  `codex exec "<tâche>" > /tmp/codex.log 2>&1; tail -n 30 /tmp/codex.log`
- Demander à Codex de terminer par un **résumé court** (fichiers touchés + ce qui a changé).

**Vérification par Claude après Codex (obligatoire, mais « pas chère ») :**
- S'appuyer d'abord sur les **signaux automatiques** : `tsc --noEmit`, lint, tests → ne lire que
  succès/échec + lignes d'erreur. Des tests verts = forte garantie pour quasi zéro token.
- **Spot-check ciblé** : lire seulement le diff des fichiers critiques (`git diff <fichier>`),
  jamais une relecture intégrale de tout.
- Ne pas valider à l'aveugle ; signaler clairement ce qui vient de Codex vs de Claude.

**Prérequis / limites connues :**
- Codex doit être authentifié/configuré ; en cas d'échec, Claude reprend la tâche lui-même.
- Selon le mode de permission, lancer `codex` peut déclencher une demande ponctuelle
  (ajouter `Bash(codex:*)` aux permissions pour un vrai « sans demander »).
- Ceci est une consigne (pas un hook) : suivie au mieux, non garantie de façon déterministe.
- Compromis assumé : vérifier en profondeur coûte des tokens → on privilégie les checks
  automatiques + spot-check plutôt que la relecture ligne par ligne.
