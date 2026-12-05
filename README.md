# db-backup-system-bakcend

Backend API for the Database Backup & Restore tool (auth + database copy). Node.js ≥ 22.9, no framework.

## Supported databases

Every engine is an adapter in `src/engines/` with the same interface (`test`, `listDatabases`, `listTables`, `run`) and
uses a pure-JavaScript driver, so nothing (pg_dump, mysqldump, Oracle Client …) has to be installed — on Render or in
the desktop app.

| Engine | Driver | If a run fails or is cancelled |
| --- | --- | --- |
| PostgreSQL | pg | one transaction — rolled back |
| SQL Server (2016+) | mssql | one transaction — rolled back |
| SQLite (desktop app only) | node:sqlite | written to a temp file, swapped in at the end |
| MySQL / MariaDB | mysql2 | copied into temporary tables, swapped in at the end |
| MongoDB | mongodb | copied into temporary collections, swapped in at the end |
| Oracle (schema copy) | oracledb (Thin) | DDL commits — may be partly restored, run again with Overwrite |
| CockroachDB | pg | DDL commits — may be partly restored, run again with Overwrite |
| Redis | @redis/client | may be partly restored, run again with Overwrite |

Requests carry `DB_ENGINE` (default `postgres`, so older clients keep working) and engine options: `DB_FILE`
(SQLite), `DB_AUTH_SOURCE` / `DB_SRV` / `DB_REPLICA_SET` (MongoDB), `DB_INSTANCE` (SQL Server), `DB_SERVICE` (Oracle).
`POST /api/databases` lists the databases (Oracle: schemas, Redis: numbered databases) on a server;
`POST /api/jobs/:id/cancel` cancels a running copy. SQLite files can only be used where `ALLOW_SQLITE_FILES=true`
(always in the desktop app).

## Run locally

```bash
cp .env.example .env      # fill in DB_* and JWT_SECRET
npm install
npm run migrate           # creates the database if missing, applies migrations
npm run seed              # creates the admin user from SEED_ADMIN_*
npm run dev
```

## Migrations & seeds (always manual)

The server **never** migrates or seeds by itself. When you add a table, add a file in `migrations/` and run the commands yourself, with the DB credentials of the database you want to change in `.env`:

```bash
npm run migrate           # apply pending migrations (creates the database if it does not exist)
npm run migrate:status    # see what is applied / pending
npm run migrate:down      # roll back the last migration
npm run seed              # run seeds (safe to repeat)
```

If the server is already running when you migrate (locally or on Render), it notices within ~30 s and starts serving. You don't need to restart or redeploy.

## Deploy on Render

In the service's **Settings**:

| Setting | Value |
| --- | --- |
| Build Command | `npm ci` |
| Start Command | `npm start` (only this; not `npm run start ; npm run dev`) |
| Health Check Path | `/api/health` |

In **Environment**, add the same keys as [.env.example](.env.example), with your Aiven values and `DB_SSL=true`. Skip `PORT` and `HOST`: Render provides `PORT`, and `HOST=127.0.0.1` is automatically replaced by `0.0.0.0` on Render.

Before (or right after) the first deploy, run `npm run migrate` and `npm run seed` from your PC with the Aiven credentials in `.env`.

On deploy, the server opens its port immediately. `/api/health` returns `503` until the database is reachable and migrated, then `200`. If the database isn't ready, the server keeps retrying instead of crashing, and the log says what to run.

## Health check & uptime cron

- `GET /api/health` (also `/healthz`) returns `200` with status, uptime and database latency when healthy, otherwise `503`.
- **Built-in cron (Render only, no setup):** every minute the server calls its own public `/api/health` and logs one line, which also keeps a free instance awake:

  ```
  [uptime] ✓ UP   check #12 · HTTP 200 · 143 ms · db ok 4 ms
  [uptime] ✗ DOWN check #13 · HTTP 503 · … · 1 failure(s) in a row
  ```

- **External monitor:** the built-in cron dies with the server. To notice a full outage, run this on another machine:

  ```bash
  npm run monitor -- https://your-api.onrender.com          # checks every 60 s
  npm run monitor -- https://your-api.onrender.com --once   # one check, exit code 1 if down
  ```
