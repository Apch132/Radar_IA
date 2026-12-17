# Sécurité éditoriale — neutralisation backlog & redéploiement

Procédures **non destructives** pour la PR #2 (fraîcheur, gate Discord, deferrals, kill switch, réconciliation uncertain).

Répertoire de production : `/mnt/hdd1to/radar ia/Radar_IA-main`

**Interdits** : ne pas supprimer de volumes Docker ; ne pas réinitialiser PostgreSQL ; ne pas purger l’historique ; ne pas exécuter ces commandes depuis un agent Cloud sur la prod.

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

---

## Procédure de redéploiement sécurisée (13 étapes)

Toutes les commandes ci-dessous sont à lancer **sur le serveur** depuis le répertoire de production. Les outils Node/Prisma s’exécutent **dans** les conteneurs (l’hôte n’a pas besoin de Node).

### 0. Préparer le contexte shell

```bash
cd "/mnt/hdd1to/radar ia/Radar_IA-main"

# Charger .env dans le shell courant (une seule fois) pour pg_dump / compose.
set -a
# shellcheck disable=SC1091
source .env
set +a

BACKUP_DIR="/mnt/hdd1to/radar ia/backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"
echo "BACKUP_DIR=${BACKUP_DIR}"
```

### 1. Arrêt des traitements susceptibles de publier

```bash
docker compose --profile worker stop worker
# Optionnel pendant la fenêtre critique :
# docker compose stop bot
```

### 2. Sauvegarde PostgreSQL et configuration

```bash
# Dump via le conteneur postgres (pas besoin de psql hôte)
docker compose exec -T postgres \
  pg_dump -U "${POSTGRES_USER}" "${POSTGRES_DB}" \
  | gzip > "${BACKUP_DIR}/radar_ia.sql.gz"

# Vérifier l’intégrité du gzip
gzip -t "${BACKUP_DIR}/radar_ia.sql.gz"
zcat "${BACKUP_DIR}/radar_ia.sql.gz" | head -c 200 | grep -q "PostgreSQL database dump"

# Copier la config (contient des secrets — mode 600)
cp -a .env "${BACKUP_DIR}/env.copy"
chmod 600 "${BACKUP_DIR}/env.copy"
cp -a config/sources.json "${BACKUP_DIR}/sources.json" 2>/dev/null || true
ls -lh "${BACKUP_DIR}"
```

### 3. Vérifier les variables d’environnement

```bash
grep -E '^(DATABASE_URL|DISCORD_|EDITORIAL_|OLLAMA_|WORKER_|POSTGRES_)' .env \
  | sed -E 's/(TOKEN|PASSWORD|URL)=.*/\1=***/'

# S’assurer de la présence (ajouter sans écraser les secrets) :
grep -q '^EDITORIAL_PUBLICATION_ENABLED=' .env \
  || echo 'EDITORIAL_PUBLICATION_ENABLED=false' >> .env
grep -q '^EDITORIAL_FRESHNESS_MAX_AGE_HOURS=' .env \
  || echo 'EDITORIAL_FRESHNESS_MAX_AGE_HOURS=168' >> .env
grep -q '^EDITORIAL_MISSING_DATE_POLICY=' .env \
  || echo 'EDITORIAL_MISSING_DATE_POLICY=reject' >> .env
grep -q '^EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE=' .env \
  || echo 'EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE=5' >> .env

# Pendant le redéploiement : publication OFF
sed -i 's/^EDITORIAL_PUBLICATION_ENABLED=.*/EDITORIAL_PUBLICATION_ENABLED=false/' .env
```

### 4. Mise à jour du code et des images

```bash
git fetch origin
git checkout <SHA-revue-OK>
grep -n 'node:26' docker-compose.yml
# Recréer les conteneurs si l’image / la config change
docker compose pull postgres || true
```

### 5. Installation reproductible des dépendances (dans un conteneur Node)

```bash
# Montage du dépôt ; npm ci + build sans Node hôte
docker compose run --rm --no-deps \
  -v "$(pwd)":/app -w /app \
  bot \
  bash -lc 'npm ci && npm run build'
```

> Si le service `bot` refuse `--no-deps` / volume : utiliser l’image alignée :
>
> ```bash
> docker run --rm -v "$(pwd)":/app -w /app --network host --env-file .env \
>   node:26.15.1-bookworm \
>   bash -lc 'npm ci && npm run build'
> ```

### 6. Migrations (additive, non destructive)

```bash
docker run --rm -v "$(pwd)":/app -w /app --network host --env-file .env \
  node:26.15.1-bookworm \
  bash -lc 'npm run prisma:migrate:deploy'
```

Attendues : `PublicationDeferral`, statut `uncertain`, index d’idempotence actif. **Pas de purge.**

### 7. Dry-run neutralisation backlog

```bash
docker run --rm -v "$(pwd)":/app -w /app --network host --env-file .env \
  node:26.15.1-bookworm \
  bash -lc 'npm run neutralize-backlog'
# Lire candidateCount / byDecisionCode / bySourceId — aucune écriture
```

### 8. Neutralisation contrôlée

```bash
docker run --rm -v "$(pwd)":/app -w /app --network host --env-file .env \
  node:26.15.1-bookworm \
  bash -lc 'npm run neutralize-backlog:execute'
```

Idempotent : `MatchingDecision` `ambiguous_no_action` + motives `freshness_*`. Aucune suppression d’articles, dossiers, IDs Discord.

### 9. Démarrage avec publication désactivée

```bash
# Recreate pour prendre en compte image + env
docker compose up -d --force-recreate postgres bot
# Worker optionnel en observation (publication OFF via env)
docker compose --profile worker up -d --force-recreate worker
```

`EDITORIAL_PUBLICATION_ENABLED=false` : collecte / match / analyse OK ; **aucun** envoi Discord éditorial (publish / enrich / resume). Les items légitimes sont **différés**, pas rejetés définitivement.

### 10. Vérification healthchecks et décisions

```bash
docker compose ps
docker inspect -f '{{.State.Health.Status}}' radar-ia-bot
docker inspect -f '{{.State.Health.Status}}' radar-ia-worker 2>/dev/null || true

docker compose logs --tail=200 worker 2>/dev/null \
  | grep -E 'editorial\.(publication_disabled|freshness_rejected|burst_suspended|deferral)|pipeline.cycle_editorial_summary' || true
```

**Attention** : un conteneur `unhealthy` n’est **pas** redémarré par `restart: unless-stopped`. Surveiller Maintenant / `docker compose ps`.

### 11. Réactivation contrôlée

```bash
sed -i 's/^EDITORIAL_PUBLICATION_ENABLED=.*/EDITORIAL_PUBLICATION_ENABLED=true/' .env
docker compose --profile worker up -d --force-recreate worker
```

### 12. Surveillance des premières exécutions

```bash
docker compose logs -f --tail=100 worker | \
  grep -E 'pipeline\.|editorial\.|publication\.(succeeded|skipped|failed)|deferral|uncertain'
```

Attendu : pas de rafale d’anciennes openai-news ; plafond 5 / cycle ; deferrals drainés uniquement s’ils restent frais.

### 13. Rollback

```bash
docker compose --profile worker stop worker
git checkout <commit-précédent-stable>

docker run --rm -v "$(pwd)":/app -w /app --network host --env-file .env \
  node:26.15.1-bookworm bash -lc 'npm ci && npm run build'

docker compose up -d --force-recreate postgres bot

# Les migrations additives (PublicationDeferral, uncertain) peuvent rester en place —
# elles sont inoffensives sur l’ancien code si non lues.
# Restauration dump UNIQUEMENT en dernier recours (corruption) :
# gunzip -c "${BACKUP_DIR}/radar_ia.sql.gz" \
#   | docker compose exec -T postgres psql -U "${POSTGRES_USER}" "${POSTGRES_DB}"
```

---

## Cartographie des chemins de publication

| Chemin | Gate fraîcheur | Burst | Kill switch | Notes |
|--------|----------------|-------|-------------|-------|
| Cycle publish/enrich | Oui (article déclencheur) | Oui (reset / cycle) | Oui | Early check + drain |
| Drain deferral | Re-check trigger | Budget restant | Oui | Expire TTL d’abord |
| Resume partial | Exempt fraîcheur | N/A | **Oui (bloqué si OFF)** | Réparation technique |
| Catch-up / admin | Oui + trigger | Oui (budget catch-up = `EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE`) | Oui | Pas de contournement |
| Neutralize backlog | N/A | N/A | N/A | MatchingDecision only |

## Réconciliation Discord / PostgreSQL

1. **Avant** tout I/O Discord créateur : `markDiscordSendInFlight` → statut `uncertain` (si PG KO ici → **aucun** appel Discord).
2. Discord accepte → `markDiscordSendObserved` → snowflake sur l’attempt `uncertain`.
3. Persist FolderPublication → `succeeded`.
4. Réponse Discord perdue / timeout / unavailable / unknown → attempt reste `uncertain` ; **pas de renvoi** (`claimExecution` ignore `uncertain`) ; réconciliation via `claimUncertainReconcile` uniquement.
5. Échec Discord **défini** (ex. `missing_permission`, `discord_rate_limited`) → `recordFailure` (peut retenter).
6. Aucune suppression automatique de message Discord.

## Budget anti-rafale

- Reset au début de chaque `runCycle` (même instance longue durée).
- Seed depuis les succès DB récents (fenêtre ≈ intervalle worker) anti-rafale au redémarrage.
- Cycle worker : comptage exclusif dans `PipelineOrchestrator` (le publication orchestrator du worker **ne** reçoit **pas** le guard — anti double-compte).
- Catch-up : même plafond `EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE`, guard partagé exécution + publication orchestrator ; stop dès saturation.
