# Sécurité éditoriale — neutralisation backlog & redéploiement

Procédures **non destructives** après le correctif de fraîcheur (P0), deferrals, gate Discord centralisée, et mises à jour Node/Vite (P1).

Répertoire de production typique : `/mnt/hdd1to/radar ia/Radar_IA-main`

**Interdits** : ne pas supprimer de volumes Docker ; ne pas réinitialiser PostgreSQL ; ne pas purger l’historique.

## Cause racine (rappel)

Aucun garde-fou de fraîcheur n’existait : tout article `created`/`updated` (y compris la fenêtre RSS historique à la première collecte) était analysé puis publié. Les sources whitelistées (ex. `openai-news`) passaient par le fallback déterministe `publish` **avant** le LLM. `publishedAt` n’était jamais consulté pour autoriser Discord. Des chemins (resume, catch-up, admin) pouvaient aussi contourner les contrôles.

## Variables éditoriales

| Variable | Défaut | Rôle |
|----------|--------|------|
| `EDITORIAL_FRESHNESS_MAX_AGE_HOURS` | `168` | Âge max de `publishedAt` |
| `EDITORIAL_MISSING_DATE_POLICY` | `reject` | Articles sans date |
| `EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE` | `5` | Cap Discord / cycle (+ deferral persistant) |

Le LLM ne peut pas contourner ces règles. La gate s’applique dans `PublicationOrchestrator` (dernier pas commun avant Discord).

---

## Procédure de redéploiement sécurisée (13 étapes)

Exécuter **dans l’ordre** sur le serveur Ubuntu. Ne rien déployer depuis un agent Cloud.

### 1. Arrêt des traitements susceptibles de publier

```bash
cd "/mnt/hdd1to/radar ia/Radar_IA-main"
docker compose --profile worker stop worker
# Optionnel : geler aussi le bot pendant la fenêtre critique
# docker compose stop bot
```

### 2. Sauvegarde PostgreSQL et de la configuration

```bash
mkdir -p "/mnt/hdd1to/radar ia/backups/$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="/mnt/hdd1to/radar ia/backups/$(date +%Y%m%d-%H%M%S)"
docker compose exec -T postgres pg_dump -U "${POSTGRES_USER}" "${POSTGRES_DB}" \
  | gzip > "${BACKUP_DIR}/radar_ia.sql.gz"
cp -a .env "${BACKUP_DIR}/env.copy"
cp -a config/sources.json "${BACKUP_DIR}/sources.json" 2>/dev/null || true
ls -lh "${BACKUP_DIR}"
```

### 3. Vérification des variables d’environnement existantes

```bash
grep -E '^(DATABASE_URL|DISCORD_|EDITORIAL_|OLLAMA_|WORKER_|POSTGRES_)' .env | sed 's/=.*/=***/'
# Ajouter si absentes (ne pas écraser les secrets existants) :
# EDITORIAL_FRESHNESS_MAX_AGE_HOURS=168
# EDITORIAL_MISSING_DATE_POLICY=reject
# EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE=5
```

### 4. Mise à jour du code et des images

```bash
git fetch origin
git checkout <SHA-ou-branche-revue-OK>
# Vérifier images Node 26.15.1 dans docker-compose.yml
grep -n 'node:26' docker-compose.yml
docker compose pull postgres || true
```

### 5. Installation reproductible des dépendances

```bash
npm ci
npm run build
```

### 6. Application des migrations

```bash
npm run prisma:migrate:deploy
# Attendue : migration additive PublicationDeferral (pas de purge)
```

### 7. Dry-run de neutralisation du backlog

```bash
npm run neutralize-backlog
# Lire candidateCount, byDecisionCode, bySourceId — aucune écriture
```

### 8. Neutralisation contrôlée du backlog

```bash
npm run neutralize-backlog:execute
# Idempotent : MatchingDecision ambiguous_no_action + motive freshness_*
# Aucune suppression d’articles, dossiers, IDs Discord
```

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

### 9. Démarrage avec publication désactivée

Deux options (choisir **une**) :

```bash
# A) Garder le worker arrêté ; démarrer postgres + bot seulement
docker compose up -d postgres bot

# B) Ou démarrer le worker avec scheduler off (pas de cycles)
# EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE=0  et/ou
# WORKER_SCHEDULER_ENABLED=false
docker compose --profile worker up -d worker
```

### 10. Vérification des healthchecks et des décisions éditoriales

```bash
docker compose ps
docker inspect -f '{{.State.Health.Status}}' radar-ia-bot
docker inspect -f '{{.State.Health.Status}}' radar-ia-worker 2>/dev/null || true
docker compose logs --tail=200 bot worker 2>/dev/null | \
  grep -E 'editorial\.(freshness_rejected|publication_blocked|burst_suspended|deferral)|pipeline.cycle_editorial_summary|ClientReady' || true
```

**Attention** : un conteneur `unhealthy` n’est **pas** redémarré automatiquement par `restart: unless-stopped`. Surveiller Maintenant / `docker compose ps` et intervenir manuellement.

### 11. Réactivation contrôlée des publications

```bash
# S’assurer EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE=5 (ou valeur revue)
# WORKER_SCHEDULER_ENABLED=true
docker compose --profile worker up -d worker
# Ou : docker compose --profile worker restart worker
```

### 12. Surveillance des premières exécutions

```bash
docker compose logs -f --tail=100 worker | \
  grep -E 'pipeline\.|editorial\.|publication\.(succeeded|skipped|failed)|deferral'
# Attendu : freshnessRejected pour historiques ; pas de rafale d’anciennes openai-news
# Déferrals drainés uniquement si encore frais + sous plafond
```

### 13. Rollback documenté

```bash
docker compose --profile worker stop worker
git checkout <commit-précédent-stable>
npm ci && npm run build
# La table PublicationDeferral peut rester (additive, inoffensive)
# Restaurer dump uniquement si corruption DB (dernier recours) :
# gunzip -c "${BACKUP_DIR}/radar_ia.sql.gz" | docker compose exec -T postgres psql -U "${POSTGRES_USER}" "${POSTGRES_DB}"
docker compose up -d postgres bot
# Worker : uniquement après validation
# docker compose --profile worker up -d worker
```

Les décisions `freshness_*` déjà persistées restent inoffensives. Annulation ciblée :

```sql
-- ATTENTION : réouvre le retraitement ; ne pas exécuter en masse sans filtre
DELETE FROM "MatchingDecision"
WHERE issue = 'ambiguous_no_action'
  AND 'freshness_stale' = ANY("motiveCodes")
  AND "articleId" = '<id>';
```

---

## Cartographie des chemins de publication (gate obligatoire)

| Chemin | Entrée | Gate fraîcheur / burst | Notes |
|--------|--------|------------------------|-------|
| Cycle worker (publish) | `PipelineOrchestrator.maybePublish` → `PublicationOrchestrator.process` | Oui (central) | Early burst → `PublicationDeferral` |
| Enrichissement fil | `process(enrich_thread_only)` | Oui | Exempt seulement si réparation technique `resume` |
| Reprise partielle | `PublicationOrchestrator.resume` | Exempt (réparation) | `create_thread` uniquement si main déjà envoyé |
| Catch-up CLI | `runCatchUp` + orchestrator | Préfiltre + gate | Dry-run par défaut |
| Admin reanalyse / publish | `ops-runtime` → même orchestrators | Oui | Pas de contournement env |
| Drain deferrals | `drainDeferredPublications` | Re-check fraîcheur | Expire si hors fenêtre |
| Neutralize backlog | MatchingDecision only | N/A | Pas Discord |

## Idempotence Discord (at-least-once borné)

- Snowflake persisté **avant** release du lease d’exécution.
- Jusqu’à 3 retries persist après envoi ; en échec → `partial` + lease conservé (bloque re-send concurrent).
- **Pas** de sémantique exactly-once démontrable avec l’API Discord seule.

## Healthchecks

- Bot : fichier `/tmp/radar-ia-bot-healthy` écrit seulement si `client.isReady()`.
- Worker : heartbeat après tick de cycle (+ initial au démarrage pour `start_period`).
- Seuil bot ~3 min ; worker ~20 min (cycles longs / Ollama).
