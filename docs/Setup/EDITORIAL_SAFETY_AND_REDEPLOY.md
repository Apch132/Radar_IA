# Sécurité éditoriale — neutralisation backlog & redéploiement

Procédures **non destructives** pour la PR #2 (fraîcheur, gate Discord, deferrals, kill switch, réconciliation `uncertain`, anti-rafale).

Répertoire de production : `/mnt/hdd1to/radar ia/Radar_IA-main`

**Interdits** : ne pas supprimer de volumes Docker ; ne pas réinitialiser PostgreSQL ; ne pas purger l’historique ; ne pas exécuter ces commandes depuis un agent Cloud sur la prod ; **Phase C** uniquement après autorisation distincte.

## Cause racine (rappel)

Aucun garde-fou de fraîcheur n’existait à l’origine. Les passes suivantes ont corrigé la gate, les deferrals et l’idempotence. Cette procédure utilise le kill switch réel :

```bash
EDITORIAL_PUBLICATION_ENABLED=false
```

| Variable | Défaut | Rôle |
|----------|--------|------|
| `EDITORIAL_FRESHNESS_MAX_AGE_HOURS` | `168` | Âge max de `publishedAt` |
| `EDITORIAL_MISSING_DATE_POLICY` | `reject` | Articles sans date |
| `EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE` | `5` | Cap Discord / cycle (**≥ 1**, jamais 0) |
| `EDITORIAL_PUBLICATION_ENABLED` | `true` | Kill switch global Discord éditorial |

Notes :
- `WORKER_SCHEDULER_ENABLED=false` **ne suffit pas** : un cycle initial peut quand même tourner. Utiliser `EDITORIAL_PUBLICATION_ENABLED=false`.
- `EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE=0` est **invalide** (schéma ≥ 1).
- Node / npm / Prisma / `psql` hôte **non requis** : tout passe par Docker Compose + image `node:26.15.1-bookworm`.

---

## Budget anti-rafale (worker ↔ catch-up)

| Situation | Comportement |
|-----------|--------------|
| Worker seul | Guard **en mémoire** reset à chaque `runCycle` ; seed DB (`succeeded` + `uncertain`) sur fenêtre ~15 min |
| Catch-up `--execute` | Même plafond ; seed DB sur la même fenêtre ; stop sur `catch_up.burst_suspended` |
| Worker **et** catch-up simultanés | Budgets **non partagés en mémoire** → **restriction opérationnelle** : arrêter le worker avant un catch-up `--execute` |
| Catch-up successifs | Chaque run re-seed depuis la DB (uncertain compte) → ne peut pas ignorer les émissions récentes |
| Outcome Discord ambigu (`needs_reconcile`) | **Compte** dans le burst (Discord a pu accepter) |

---

## Réconciliation manuelle d’une tentative `uncertain` sans snowflake

**Interdits** : renvoi aveugle Discord ; suppression automatique de message ; `TRUNCATE` / purge / restore destructive sauf corruption prouvée.

### 1. Identifier la tentative

```bash
cd "/mnt/hdd1to/radar ia/Radar_IA-main"
set -a && source .env && set +a

docker compose exec -T postgres \
  psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -c "
SELECT id, \"folderId\", kind, status, \"discordMessageId\", \"discordThreadId\",
       \"errorCode\", \"executionHolderId\", \"attemptedAt\", \"idempotencyKey\"
FROM \"PublicationAttempt\"
WHERE status = 'uncertain'
ORDER BY \"attemptedAt\" ASC
LIMIT 50;
"
```

Noter : `id` (attempt), `folderId`, `kind` (`publish` / `create_thread` / `enrich`), salon attendu via `FolderPublication.channelId`.

### 2. Rechercher le message / thread côté Discord

- Salon = `FolderPublication.channelId` du dossier.
- Fenêtre temporelle ≈ `attemptedAt` ± quelques minutes.
- Contenu attendu = titre / résumé du dossier (pas de snowflake en base).
- Pour `create_thread` : fils sous le message principal déjà connu (`mainMessageId`).
- Pour `enrich` : messages dans le fil (`threadId`).

### 3. Confirmer existence ou absence

| Constat Discord | Action PG (non destructive) |
|-----------------|------------------------------|
| Message/thread **trouvé** | Attacher le snowflake (étape 4a) puis finaliser FolderPublication si besoin |
| **Aucun** message/thread correspondant | Marquer l’attempt en `failed` retryable **uniquement** si certitude d’absence (étape 4b) — autorise une **nouvelle** réserve ultérieure |
| Doute | Laisser `uncertain` ; ne pas renvoyer |

### 4a. Réconciliation avec snowflake observé

```bash
# Exemple : attacher un messageId découvert manuellement (remplacer les IDs)
docker compose exec -T postgres \
  psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -c "
UPDATE \"PublicationAttempt\"
SET \"discordMessageId\" = '<SNOWFLAKE>',
    \"errorCode\" = 'persist_failed',
    \"retryable\" = true,
    \"executionHolderId\" = NULL,
    \"executionLeaseExpiresAt\" = NULL
WHERE id = '<ATTEMPT_ID>' AND status = 'uncertain';
"
```

Puis, si le dossier n’a pas encore `mainMessageId` / `threadId`, compléter `FolderPublication` **seulement** avec les IDs confirmés (pas d’autre mutation). Un cycle / resume ultérieur peut terminer via `claimUncertainReconcile` sans nouvel envoi.

### 4b. Absence confirmée → autoriser un nouvel essai

```bash
docker compose exec -T postgres \
  psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -c "
UPDATE \"PublicationAttempt\"
SET status = 'failed',
    \"errorCode\" = 'discord_unavailable',
    \"retryable\" = true,
    \"executionHolderId\" = NULL,
    \"executionLeaseExpiresAt\" = NULL
WHERE id = '<ATTEMPT_ID>'
  AND status = 'uncertain'
  AND \"discordMessageId\" IS NULL
  AND \"discordThreadId\" IS NULL;
"
```

Conditions pour une **nouvelle** tentative automatique : attempt précédente `failed` + `retryable` ; aucun attempt `reserved`/`uncertain`/`succeeded` actif sur la même clé d’idempotence ; kill switch `true` ; fraîcheur OK ; budget anti-rafale OK.

### 5. Vérification

```bash
docker compose exec -T postgres \
  psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -c "
SELECT id, status, \"discordMessageId\", \"discordThreadId\", \"errorCode\", retryable
FROM \"PublicationAttempt\" WHERE id = '<ATTEMPT_ID>';
SELECT \"folderId\", status, \"mainMessageId\", \"threadId\", \"lastErrorCode\"
FROM \"FolderPublication\" WHERE \"folderId\" = '<FOLDER_ID>';
"
```

---

## Procédure de redéploiement — 3 phases

Toutes les commandes : sur le serveur, depuis `/mnt/hdd1to/radar ia/Radar_IA-main`.

### Phase A — Sauvegarde et préparation

**Prérequis** : autorisation de merge / SHA validé. Pas encore de publication Discord.

```bash
cd "/mnt/hdd1to/radar ia/Radar_IA-main"

set -a
# shellcheck disable=SC1091
source .env
set +a

BACKUP_DIR="/mnt/hdd1to/radar ia/backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"
echo "BACKUP_DIR=${BACKUP_DIR}"

# A1. État des conteneurs
docker compose ps
docker compose --profile worker ps

# A2. Arrêt contrôlé du worker (stoppe les publications)
docker compose --profile worker stop worker

# A3. Sauvegarde configuration
cp -a .env "${BACKUP_DIR}/env.copy"
chmod 600 "${BACKUP_DIR}/env.copy"
cp -a config/sources.json "${BACKUP_DIR}/sources.json" 2>/dev/null || true

# A4. Sauvegarde PostgreSQL (via conteneur — pas de psql hôte requis)
docker compose exec -T postgres \
  pg_dump -U "${POSTGRES_USER}" "${POSTGRES_DB}" \
  | gzip > "${BACKUP_DIR}/radar_ia.sql.gz"

# A5. Intégrité de la sauvegarde
gzip -t "${BACKUP_DIR}/radar_ia.sql.gz"
zcat "${BACKUP_DIR}/radar_ia.sql.gz" | head -c 200 | grep -q "PostgreSQL database dump"
ls -lh "${BACKUP_DIR}"

# A6. Kill switch OFF avant toute mise à jour runtime
grep -q '^EDITORIAL_PUBLICATION_ENABLED=' .env \
  || echo 'EDITORIAL_PUBLICATION_ENABLED=false' >> .env
sed -i 's/^EDITORIAL_PUBLICATION_ENABLED=.*/EDITORIAL_PUBLICATION_ENABLED=false/' .env
grep -q '^EDITORIAL_FRESHNESS_MAX_AGE_HOURS=' .env \
  || echo 'EDITORIAL_FRESHNESS_MAX_AGE_HOURS=168' >> .env
grep -q '^EDITORIAL_MISSING_DATE_POLICY=' .env \
  || echo 'EDITORIAL_MISSING_DATE_POLICY=reject' >> .env
grep -q '^EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE=' .env \
  || echo 'EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE=5' >> .env

grep -E '^(EDITORIAL_|DISCORD_|OLLAMA_|WORKER_|POSTGRES_)' .env \
  | sed -E 's/(TOKEN|PASSWORD|URL)=.*/\1=***/'

# A7. Mise à jour code (après autorisation de merge)
git fetch origin
git checkout <SHA-GO-FINAL>
grep -n 'node:26.15.1' docker-compose.yml

# A8. Dépendances + build (image Node alignée — pas de Node hôte)
docker run --rm -v "$(pwd)":/app -w /app --network host --env-file .env \
  node:26.15.1-bookworm \
  bash -lc 'npm ci && npm run build'

# A9. Migrations additives
docker run --rm -v "$(pwd)":/app -w /app --network host --env-file .env \
  node:26.15.1-bookworm \
  bash -lc 'npm run prisma:migrate:deploy'

# Vérifier structures attendues
docker compose exec -T postgres \
  psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -c "
SELECT to_regclass('\"PublicationDeferral\"') AS deferral;
SELECT enumlabel FROM pg_enum e
  JOIN pg_type t ON e.enumtypid = t.oid
 WHERE t.typname = 'PublicationAttemptStatus'
 ORDER BY enumsortorder;
"
```

**Critère de fin Phase A** : dump gzip OK ; `EDITORIAL_PUBLICATION_ENABLED=false` dans `.env` ; migrations appliquées ; worker arrêté.

---

### Phase B — Démarrage en observation (publication OFF)

```bash
cd "/mnt/hdd1to/radar ia/Radar_IA-main"
set -a && source .env && set +a

# B1. Recréer les conteneurs concernés (prend l’env + image)
docker compose up -d --force-recreate postgres bot
docker compose --profile worker up -d --force-recreate worker

# B2. Kill switch effectivement lu
docker compose exec -T worker printenv EDITORIAL_PUBLICATION_ENABLED
docker compose exec -T bot printenv EDITORIAL_PUBLICATION_ENABLED || true
# Attendu : false

# B3. Healthchecks
docker compose ps
docker inspect -f '{{.State.Health.Status}}' radar-ia-bot
docker inspect -f '{{.State.Health.Status}}' radar-ia-worker
# Note : unhealthy ≠ restart automatique (restart: unless-stopped)

# B4. Connexions
docker compose logs --tail=80 bot | grep -Ei 'ready|discord|error' || true
docker compose logs --tail=80 worker | grep -Ei 'pipeline|ollama|postgres|error' || true

# B5. Surveiller plusieurs cycles complets
docker compose logs -f --tail=100 worker | \
  grep -E 'pipeline\.|editorial\.(publication_disabled|freshness_rejected|burst_suspended|deferral)|publication\.(succeeded|skipped|failed)|uncertain'

# B6. (Optionnel) dry-run backlog
docker run --rm -v "$(pwd)":/app -w /app --network host --env-file .env \
  node:26.15.1-bookworm bash -lc 'npm run neutralize-backlog'
```

#### Critères objectifs de validation Phase B

| # | Critère | Preuve |
|---|---------|--------|
| 1 | Kill switch `false` dans worker **et** bot | `printenv` |
| 2 | Healthchecks `healthy` (ou stable + heartbeat fichiers) | `docker inspect` |
| 3 | ≥ 2 cycles worker terminés sans crash | logs `pipeline.` |
| 4 | **Zéro** `publication.succeeded` / enrich Discord éditorial | logs |
| 5 | Présence de `editorial.publication_disabled` ou deferrals `publication_disabled` | logs / SQL |
| 6 | Rejets fraîcheur historiques visibles si backlog ancien | `freshness_rejected` |
| 7 | Articles / dossiers / publications historiques **intacts** | counts SQL avant/après |
| 8 | Aucune tentative `uncertain` **nouvelle** due à un envoi (car aucun envoi) | SQL |

```bash
docker compose exec -T postgres \
  psql -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -c "
SELECT status, count(*) FROM \"PublicationAttempt\" GROUP BY 1 ORDER BY 1;
SELECT status, count(*) FROM \"PublicationDeferral\" GROUP BY 1 ORDER BY 1;
SELECT count(*) AS folders FROM \"NewsFolder\";
SELECT count(*) AS articles FROM \"NormalizedArticle\";
"
```

**Ne pas passer en Phase C** tant que tous les critères 1–8 ne sont pas verts.

---

### Phase C — Réactivation contrôlée (**autorisation distincte requise**)

```bash
cd "/mnt/hdd1to/radar ia/Radar_IA-main"
set -a && source .env && set +a

# C1. Réactiver le kill switch
sed -i 's/^EDITORIAL_PUBLICATION_ENABLED=.*/EDITORIAL_PUBLICATION_ENABLED=true/' .env
grep '^EDITORIAL_PUBLICATION_ENABLED=' .env

# C2. Recréer worker (+ bot si besoin pour homogénéiser l’env)
docker compose --profile worker up -d --force-recreate worker
docker compose exec -T worker printenv EDITORIAL_PUBLICATION_ENABLED
# Attendu : true

# C3. Surveillance premières publications
docker compose logs -f --tail=150 worker | \
  grep -E 'publication\.(succeeded|skipped|failed)|editorial\.(burst_suspended|freshness_rejected)|uncertain|deferral'

# C4. Contrôles
# - Plafond ≤ EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE par cycle
# - Pas de rafale d’anciennes openai-news
# - Tentatives uncertain : investiguer via procédure manuelle ci-dessus
# - Catch-up : uniquement worker arrêté + dry-run d’abord
```

#### Conditions d’arrêt immédiat

- Rafale > plafond configuré sur un cycle
- Publications d’articles hors fenêtre de fraîcheur
- Multiplication d’attempts `uncertain` sans reconcile
- Erreurs Discord massives (`missing_permission`, salon invalide)
- Healthcheck worker/bot en échec répété

#### Rollback applicatif (Phase C ou B)

```bash
docker compose --profile worker stop worker
sed -i 's/^EDITORIAL_PUBLICATION_ENABLED=.*/EDITORIAL_PUBLICATION_ENABLED=false/' .env

git checkout <commit-précédent-stable>
docker run --rm -v "$(pwd)":/app -w /app --network host --env-file .env \
  node:26.15.1-bookworm bash -lc 'npm ci && npm run build'
docker compose up -d --force-recreate postgres bot

# Migrations additives (PublicationDeferral, uncertain) peuvent rester —
# inoffensives si l’ancien code ne les lit pas.
# Restore dump UNIQUEMENT si corruption prouvée :
# gunzip -c "${BACKUP_DIR}/radar_ia.sql.gz" \
#   | docker compose exec -T postgres psql -U "${POSTGRES_USER}" "${POSTGRES_DB}"
```

---

## Cartographie des chemins de publication

| Chemin | Gate fraîcheur | Burst | Kill switch | Notes |
|--------|----------------|-------|-------------|-------|
| Cycle publish/enrich | Oui (article déclencheur) | Oui (reset / cycle + seed) | Oui | Early check + drain |
| Drain deferral | Re-check trigger | Budget restant | Oui | Expire TTL d’abord |
| Resume partial | Exempt fraîcheur | N/A | **Oui (bloqué si OFF)** | Réparation technique |
| Catch-up / admin | Oui + trigger | Oui + seed DB ; **stop worker avant execute** | Oui | Pas de contournement |
| Neutralize backlog | N/A | N/A | N/A | MatchingDecision only |

## Réconciliation Discord / PostgreSQL (rappel runtime)

1. **Avant** tout I/O Discord créateur : `markDiscordSendInFlight` atomique `reserved`→`uncertain` (holder + lease valides). Si PG KO / course perdue → **aucun** Discord.
2. Discord accepte → `markDiscordSendObserved` (snowflake).
3. Persist FolderPublication → `succeeded`.
4. Réponse perdue / timeout / unavailable / unknown → reste `uncertain` ; **pas de renvoi** ; `claimUncertainReconcile` uniquement.
5. Échec Discord **défini** → `recordFailure` (retry possible).
6. Aucune suppression automatique de message Discord.
