# Sécurité éditoriale — neutralisation backlog & redéploiement

Procédures **non destructives** après le correctif de fraîcheur (P0) et les mises à jour Node/Vite (P1).

Répertoire de production typique : `/mnt/hdd1to/radar ia/Radar_IA-main`

## Cause racine (rappel)

Aucun garde-fou de fraîcheur n’existait : tout article `created`/`updated` (y compris la fenêtre RSS historique à la première collecte) était analysé puis publié. Les sources whitelistées (ex. `openai-news`) passaient par le fallback déterministe `publish` **avant** le LLM. `publishedAt` n’était jamais consulté pour autoriser Discord.

## 1. Neutraliser le backlog historique (sans purge)

Sur le serveur, **worker arrêté** (ou profile worker down) :

```bash
cd "/mnt/hdd1to/radar ia/Radar_IA-main"
git fetch && git checkout <branche-ou-tag-du-correctif>
npm ci
npm run build

# Dry-run : liste les articles sans décision / sans dossier, hors fenêtre de fraîcheur
npm run neutralize-backlog

# Persiste MatchingDecision ambiguous_no_action + motive freshness_* (réversible via SQL)
npm run neutralize-backlog:execute
```

Effets :
- Aucune suppression PostgreSQL / Discord / volumes.
- Les articles marqués sont ignorés aux cycles suivants (`hasMatchingDecisionForArticle`).
- Les dossiers déjà publiés ne sont pas touchés.

Vérification SQL :

```sql
SELECT motive_codes, count(*)
FROM (
  SELECT unnest("motiveCodes") AS motive_codes
  FROM "MatchingDecision"
  WHERE issue = 'ambiguous_no_action'
) t
WHERE motive_codes LIKE 'freshness_%'
GROUP BY 1;
```

## 2. Mise à jour & redéploiement (sans réactiver le worker automatiquement)

```bash
cd "/mnt/hdd1to/radar ia/Radar_IA-main"

# Stopper le worker s'il tourne (ne pas le relancer tant que la vérif n'est pas OK)
docker compose --profile worker stop worker

# Code + deps
git pull   # ou checkout du tag/PR
cp -n .env.example .env   # ne pas écraser ; ajouter les nouvelles clés editorial si absentes
# Éditer .env :
#   EDITORIAL_FRESHNESS_MAX_AGE_HOURS=168
#   EDITORIAL_MISSING_DATE_POLICY=reject
#   EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE=5

npm ci
npm run build
npm run prisma:migrate:deploy   # aucune migration fraîcheur requise ; no-op si à jour

# Images Node 26.15.1 + healthchecks
docker compose pull postgres || true
docker compose up -d postgres bot

# Neutraliser le backlog AVANT de relancer le worker
npm run neutralize-backlog:execute

# Relance contrôlée du worker (manuel)
docker compose --profile worker up -d worker
```

## 3. Vérification post-déploiement

```bash
docker compose ps
docker compose logs --tail=200 worker | grep -E 'editorial\.(freshness_rejected|publication_blocked|burst_suspended)|pipeline.cycle_editorial_summary'

# Heartbeats fonctionnels
docker inspect -f '{{.State.Health.Status}}' radar-ia-bot
docker inspect -f '{{.State.Health.Status}}' radar-ia-worker
```

Attendu sur un cycle avec feed historique :
- `freshnessRejected` > 0
- `publicationsBlocked` / `editorial.freshness_rejected` journalisés
- Aucune `publication.succeeded` pour des `publishedAt` hors fenêtre

## 4. Rollback

```bash
docker compose --profile worker stop worker
git checkout <commit-précédent>
npm ci && npm run build
docker compose up -d postgres bot
# Worker : uniquement si nécessaire, et après revue
# docker compose --profile worker up -d worker
```

Les décisions `freshness_*` déjà persistées restent inoffensives (articles simplement non retraités). Pour les annuler (reprise manuelle ciblée) :

```sql
-- ATTENTION : réouvre le retraitement ; ne pas exécuter en masse sans filtre
DELETE FROM "MatchingDecision"
WHERE issue = 'ambiguous_no_action'
  AND 'freshness_stale' = ANY("motiveCodes")
  AND "articleId" = '<id>';
```

## 5. Variables éditoriales

| Variable | Défaut | Rôle |
|----------|--------|------|
| `EDITORIAL_FRESHNESS_MAX_AGE_HOURS` | `168` | Âge max de `publishedAt` |
| `EDITORIAL_MISSING_DATE_POLICY` | `reject` | Articles sans date |
| `EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE` | `5` | Cap Discord / cycle |

Le LLM ne peut pas contourner ces règles.
