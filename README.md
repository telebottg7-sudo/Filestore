# FileStore — Telegram FileStore Bot Platform & Web Control Panel

A full-stack **Node.js (v22+) + PostgreSQL** Telegram FileStore platform featuring a Main Bot, multi-worker Delivery Bots  Referrals, Broadcasts, URL Shorteners, Force-Sub Gates, and a Web Control Panel.

---

## Runtime Requirements

- **Node.js**: `>= 22.0.0`
- **Database**: PostgreSQL (migrations run automatically on startup)
- **Process Type**: **Always-on long-running Node.js service** (required for Telegram bot polling and background workers)
- **Single Instance Rule**: Run **only 1 instance** per bot token. Running two copies with the same `MAIN_BOT_TOKEN` or `DELIVERY_BOT_TOKEN` causes Telegram `409 Conflict` errors.

> **Do not use serverless-only hosts** (Vercel, Netlify, Cloudflare Pages). They shut down idle functions and cannot keep Telegram polling bots or background workers running 24/7.

---

## Where to Host for Free

Because FileStore needs both an **always-on Node.js server** and a **PostgreSQL database**, the best free approach is to pair a **free Node.js host** with a **free managed PostgreSQL database** (or run both on an Always Free Linux VM).

### 1. Best Free App Hosts (Node.js + Web Control Panel)

| Provider | Free Tier Specs | Sleeps? | Credit Card? | Best For |
| --- | --- | --- | --- | --- |
| **Oracle Cloud Always Free** | Up to 4 ARM OCPUs + 24 GB RAM (or 2 AMD Micro VMs) | **Never** (24/7) | Yes (verification only) | Best true 24/7 production setup with zero limits |
| **Koyeb (Free Hobby)** | 1 Web Service, 512 MB RAM, 0.1 vCPU, HTTPS included | Minimal / Always-on with health checks | Yes (verification) | Easiest GitHub push-to-deploy PaaS |
| **Render (Free Web Service)** | 512 MB RAM, 0.1 vCPU, auto HTTPS from GitHub | Spins down after 15 min of no HTTP traffic* | No | Fastest no-card setup for testing & small bots |
| **Google Cloud Always Free (`e2-micro`)** | 1 `e2-micro` VM (us-west1 / us-central1 / us-east1), 30 GB disk | **Never** (24/7) | Yes (verification only) | Reliable always-on small VPS |

*\*Tip for Render Free: Set up a free HTTP monitor (such as [UptimeRobot](https://uptimerobot.com/) or [cron-job.org](https://cron-job.org/)) to ping `https://<your-app-url>/health` every 5–10 minutes to reduce idle spin-downs. Keep in mind Render Free has a monthly free-hours cap (750 hours/month — enough for 1 service 24/7).*

### 2. Best Free PostgreSQL Databases

Use an external free PostgreSQL database instead of ephemeral container storage (and avoid Render's free PostgreSQL, which expires after 30 days):

| Provider | Free Tier Storage | Expires? | Notes |
| --- | --- | --- | --- |
| **[Neon](https://neon.tech/)** | 0.5 GB PostgreSQL | Never | Best pairing with Koyeb/Render; instant SSL `DATABASE_URL` |
| **[Supabase](https://supabase.com/)** | 500 MB PostgreSQL | Never (pauses only after 7 days of zero activity) | Stays awake automatically while your bot is online; use the **Direct** or **Session Pooler** URI |
| **[Aiven](https://aiven.io/)** | 1 GB PostgreSQL | Never | Dedicated always-on free PostgreSQL service |

---

## Environment Variables

Copy `.env.example` to `.env` or add these four fields in your hosting dashboard:

```env
BOT_TOKEN=
OWNER_ID=
DATABASE_URL=
BACKUP_DATABASE_URL=
```

| Variable | Required | Description |
| --- | --- | --- |
| `BOT_TOKEN` | Yes | Main Bot token from @BotFather |
| `OWNER_ID` | Yes | Your numeric Telegram user ID (or comma-separated owner IDs) |
| `DATABASE_URL` | Yes | Primary PostgreSQL database URL |
| `BACKUP_DATABASE_URL` | Recommended | Separate PostgreSQL standby URL, such as Supabase. Leave blank if you do not use standby. |

The main database is used by default. A standby URL does **not** replicate data or enable automatic failover; restore a verified snapshot before activating it. Encrypted Telegram backups are optional. Set the private backup channel from the main bot using /database; an independent backup encryption key is optional but recommended (see recovery below).

Existing deployments can keep `MAIN_BOT_TOKEN`, `ADMIN_IDS`, and `STANDBY_DATABASE_URL`. Those names take precedence over the corresponding simplified names if both are set. `DATABASE_BACKUP_URL` remains an optional **primary direct** dump URL; it is not the standby.

### Advanced (optional)

| Variable | Default | Description |
| --- | --- | --- |
| `DELIVERY_BOT_TOKEN` | Empty | Add delivery bots from the control panel instead |
| `TOKEN_ENCRYPTION_KEY` | Auto-generated in database | Preserve this variable if already configured; changing it can prevent decryption of saved bot tokens |
| `FILESTORE_PORT` | Host `PORT` or 3000 | Override the HTTP port only if needed |
| `APP_URL` | Empty | Public web-panel URL for bot shortcuts |
| `NODE_ENV` | development | Set to production if needed |
| `LOG_LEVEL` | info | Logging level |
| `DATABASE_ECO_MODE` | true | Reduce idle PostgreSQL activity |
| `DATABASE_ECO_INTERVAL_MINUTES` | 30 | Idle maintenance interval |
| `RUNTIME_SQLITE_PATH` | ./data/filestore-runtime.sqlite | Runtime SQLite location |

---

## Quick Deployment Guides

### Option A: Free PaaS — Koyeb or Render + Neon PostgreSQL (Recommended for Beginners)

1. **Create a Free PostgreSQL Database on [Neon](https://neon.tech/)**:
   - Create a new project and copy the PostgreSQL connection string (`postgresql://...?sslmode=require`).
2. **Push this repository to GitHub** (private or public).
3. **Create a Web Service on Koyeb or Render**:
   - Connect your GitHub repository.
   - **Runtime**: Node.js `22` (detected automatically via `package.json` `engines.node`).
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance Count**: `1` (do not enable horizontal autoscaling).
   - **Health Check Path**: `/health`
4. **Configure the four variables** from `.env.example`: `BOT_TOKEN`, `OWNER_ID`, `DATABASE_URL`, and `BACKUP_DATABASE_URL` (optional standby).
   - Set `FILESTORE_PORT` only if your hosting platform does not provide `PORT` and expects a port other than 3000.
   - Preserve any existing encryption key; `APP_URL` is optional for bot shortcuts.
5. **Deploy & Verify**:
   - Database migrations run automatically on first startup.
   - Visit `https://<your-deployed-domain>/health` and verify:
     ```json
     {
       "status": "ok",
       "database": "connected",
       "telegram": "connected",
       "delivery": "connected"
     }
     ```
   - Open `https://<your-deployed-domain>` in your browser and sign in with `/token` from your Main Bot.

---

### Option B: True 24/7 Free VPS — Oracle Cloud Always Free / Google Cloud `e2-micro`

1. **Provision an Ubuntu 22.04 / 24.04 VM** and open ports `80` and `443` in the firewall/security list.
2. **Install Node.js 22 & PM2**:
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt-get install -y nodejs git
   sudo npm install -g pm2
   ```
3. **Clone & Configure the App**:
   ```bash
   git clone <your-repo-url> filestore
   cd filestore
   npm install --omit=dev
   cp .env.example .env
   nano .env
   ```
   Fill in `BOT_TOKEN`, `OWNER_ID`, `DATABASE_URL`, and optionally `BACKUP_DATABASE_URL`. The HTTP port defaults to 3000.
4. **Start 24/7 with PM2**:
   ```bash
   pm2 start src/index.js --name filestore
   pm2 save
   pm2 startup
   ```
5. **Add Free Automatic HTTPS with Caddy** (optional, for the Web Control Panel):
   ```bash
   sudo apt install -y caddy
   ```
   In `/etc/caddy/Caddyfile`:
   ```caddy
   yourdomain.com {
       reverse_proxy 127.0.0.1:3000
   }
   ```
   Then reload Caddy (`sudo systemctl reload caddy`).

---

## Local Development

```bash
# 1. Install dependencies
npm install

# 2. Configure environment variables
cp .env.example .env

# 3. Run in development mode (auto-runs DB migrations on startup)
npm run dev
```

### Useful Scripts

| Command | Description |
| --- | --- |
| `npm start` | Start the production server, Telegram bots, and background workers |
| `npm run dev` | Start with Node `--watch` auto-reload |
| `npm run migrate` | Manually run pending PostgreSQL migrations |
| `npm test` | Run the full automated test suite |
| `npm run check` | Validate JavaScript syntax across `src/` |

---

## Health Check & Troubleshooting

- **Health Endpoint**: `GET /health` returns live connection status for PostgreSQL, the Main Bot, and Delivery Bots.
- **`409 Conflict` from Telegram**: Another instance is still polling with the same bot token. Stop any local dev session or old deployment before starting the new host.
- **Database falls back to `mocked`**: Check that `DATABASE_URL` includes `?sslmode=require` (required by Neon, Supabase, and Aiven) and that the database is reachable from your host.
- **Web Panel port mismatch on PaaS**: Make sure `FILESTORE_PORT` matches the HTTP port expected by your hosting platform (for example `8000` on Koyeb or `10000` on Render).

## Neon Eco Mode and local SQLite

On a single FileStore instance, `DATABASE_ECO_MODE=true` (default) groups idle maintenance at
`DATABASE_ECO_INTERVAL_MINUTES=30` minute wall-clock boundaries (configurable 10–120).
Delivery and broadcast creation keep their existing immediate wake signals. Newly scheduled
message deletions wake the owning worker; active FamPay checkouts continue their normal 20s
verification loop. Verified payments signal the recovery worker, which schedules retries for
their due times. Startup scans still recover persisted work. Idle fallback/recovery scans may
take up to the configured maintenance interval. Payment-session and checkpoint expiry cleanup
is batched; access/checkout validity still uses expiration timestamps.

PostgreSQL remains **required** and owns all files, users, permissions, delivery and deletion
jobs, payment transactions, wallet balances, and tokens. SQLite stores only replaceable bot
heartbeat/runtime state at `RUNTIME_SQLITE_PATH=./data/filestore-runtime.sqlite`. Successful
heartbeat checks no longer write PostgreSQL every minute; status transitions and maintenance
sync still do. A newer Node.js 22 release with built-in node:sqlite is recommended. If SQLite
cannot open, runtime health falls back to memory without affecting PostgreSQL. The local
runtime state is rebuilt on restart and has no financial value; it does not need Telegram backup.
No data migration or new PostgreSQL schema is required.

Set `DATABASE_ECO_MODE=false` to restore the original polling cadence. Use one service
instance per bot token (wake signals are in-process). Monitor `/health` for eco mode and local
runtime storage. This endpoint performs no PostgreSQL query. Actual Neon usage depends on
traffic, pending work, maintenance activity and compute sizing; no fixed savings are guaranteed.

## PostgreSQL disaster recovery (Telegram backup + standby)

Backups are opt-in. Open **/database → Set backup channel** in the main bot's private chat.
Create a private channel, add the main bot as an administrator with Post Messages permission,
then forward a channel post to the bot or send the numeric `-100...` channel ID.
The bot checks that both the configuring owner and the bot have the required channel access.
Delete Messages permission is recommended for retention cleanup.
The selected channel is persisted in PostgreSQL settings, takes precedence over `BACKUP_CHAT_ID`,
and takes effect without a redeploy. Use **Test channel**, **Backup now**, or **Refresh** in the same panel.

With the four-field configuration the backup archive key is derived from the original main bot
token using domain-separated HKDF-SHA256. Backups remain encrypted; however, compromise of
that token also compromises its derived backup key. Keep the original bot token securely for recovery.
An explicitly configured independent `BACKUP_ENCRYPTION_KEY` (64 hexadecimal characters)
always takes precedence, including for existing backups; preserve it unchanged.
If you rotate the bot token or replace the key, old snapshots need the original key/token to decrypt.
Do not post encryption keys, bot tokens or database URLs to Telegram or commit them to GitHub.
For recovery after a bot-token rotation, derive the original key offline using
the exported `deriveBackupKey` function in `src/database/backup-config.js` with the original token,
and set that hex key as `BACKUP_ENCRYPTION_KEY` on the recovery host.

Optional advanced environment overrides:

```env
DATABASE_ACTIVE=primary
BACKUP_CHAT_ID=
BACKUP_ENCRYPTION_KEY=
DATABASE_BACKUP_INTERVAL_HOURS=24
BACKUP_DATABASE_URL=
```

Keep any existing `TOKEN_ENCRYPTION_KEY` if explicitly configured (it decrypts saved bot tokens).

The default `Dockerfile` includes PostgreSQL 18 client tools (`pg_dump` and `pg_restore`). Docker deployment is recommended for full PostgreSQL compatibility. If pg_dump is absent (for example, a Node-only AI Studio runtime), encrypted backups automatically use the built-in Node PostgreSQL snapshot for supported public-schema FileStore tables. Provider-managed schemas are excluded, and unsupported public-schema objects require pg_dump. Node snapshots restore without pg_restore; native dumps still require pg_restore. `Dockerfile.backup` remains supported. PostgreSQL clients must be compatible with the database server; use build argument POSTGRES_CLIENT_MAJOR if needed. `/database` and `/backup` report a safe diagnostic for missing tools, connection, version, quota, disk and upload failures.
Neon pooled URLs are automatically converted to their corresponding direct hostname for dumps. Prefer direct PostgreSQL URLs: `DATABASE_BACKUP_URL` for the primary and
`STANDBY_DATABASE_DIRECT_URL` for standby when the normal app uses pooler endpoints.
The direct URLs must match their respective databases. When connecting to non-TLS local
Postgres, explicitly include `sslmode=disable`.

The service takes a transaction-consistent compressed custom archive, encrypts it with
AES-256-GCM, uploads 16 MiB parts and posts a signed JSON manifest only after all parts upload.
The archive limit is 1 GiB; sufficient temporary disk space for the dump plus encrypted copy
is required. The manifest validates ordered chunk IDs, sizes and SHA-256 checksums before
decryption; wrong keys and corrupted backups fail before database restoration.
The first configured startup attempts a backup if the local catalog has no recent snapshot;
subsequent backups run at UTC-aligned interval boundaries (daily by default). A quota outage
cannot produce a new backup. The last completed manifest is your recovery point.

Owner-only private chat commands: `/database`, `/dbstatus`, `/setbackup`, `/backup`,
`/restore` (reply to the manifest to inspect), `/restore CONFIRM` (reply to the same
manifest to restore into a fresh standby), `/dbswitch` (manual activation instructions).
These commands run without querying the primary for authorization; platform owners are
defined by OWNER_ID (or legacy ADMIN_IDS). The running bot is not guaranteed to start if the active DB is down.

Recovery also works without a running bot. Download the manifest JSON from Telegram, or
save its Telegram file ID from the /backup result. Stop any FileStore app that might be
using the standby database. With the original key and bot token available to the CLI, use:

```bash
npm run db:status
npm run db:backup
npm run db:restore -- /path/to/filestore-....manifest.json CONFIRM
# Or use the Telegram manifest file ID instead of the local JSON path.
```

Restoration authenticates the snapshot, refuses the primary or any nonempty standby,
runs pg_restore in one transaction and writes a recovery marker only after checking
the FileStore schema. If recovery fails, do not activate; provision another empty
standby if needed. A failed restore is never automatically retried against the primary.
Take one last fresh backup before switching if the primary is still available.

To activate a successfully restored standby, stop the old deployment, set
`DATABASE_ACTIVE=standby` in the hosting environment, and restart. Startup refuses
an unmarked standby. This is **manual failover**, not live replication or automatic switching.
Do not revert to the old primary without reconciling changes and creating a safe new
recovery point. Payments, wallet balances, deliveries and broadcast state after the snapshot
may be missing or inconsistent; reconcile these before serving users. Observe Telegram's
single-instance rule. Recovery uses the same encryption key for stored bot credentials.

A local JSON catalog retains five snapshot records at `DATABASE_BACKUP_CATALOG`.
The bot attempts to delete retired snapshots, but Telegram may reject deletion of old
messages; if the catalog is lost on ephemeral hosting, old backups also remain in the channel.
Retain the manifests and manually remove obsolete snapshots as needed. Neither the catalog
nor local runtime SQLite is required to recover a Telegram manifest. All critical data
continues to reside in PostgreSQL; SQLite runtime storage is not a financial-data replica.

### FileStore V2 web panel

The owner dashboard features grouped navigation, traffic and wallet earnings charts, and a Database center. It shows the active database, Eco Mode, runtime storage, backup status and the recent encrypted Telegram manifest IDs. Backup and confirmed fresh-standby restore are owner-only. Use the Neon Console link for actual account usage; if PostgreSQL is unavailable, use the documented offline recovery CLI rather than the authenticated panel. Catalog searches use server-side pages (25 results), and overview snapshots are cached for 60 seconds; Refresh bypasses the snapshot cache. Theme preference is stored locally, but access tokens remain memory-only.

Creator Studio shows tenant-scoped counts of distinct tracked delivery-bot users and distinct active premium members, separate INR and Telegram Stars wallet balances, free/paid link activity, accurate active configuration summaries, and a combined setup checklist. The 7/30-day analytics use UTC calendar days and the earnings chart is INR-only. Stars balances are displayed separately, not converted to INR; UPI withdrawals remain INR-only. No automatic dashboard refresh was added.

### Payment Center V2

Owner Finance → Payment Center supports secure FamPay configuration (including the exact trusted sender taken from a genuine Gmail-authenticated receipt), connectivity tests, gateway toggles, paginated transactions, provider-reference details and verified-transaction retries. Existing FamPay deployments must configure the receipt sender before new checkouts are offered. Receipt verification requires Gmail DMARC authentication for the configured sender, exact amount and an authenticated UTR; automatic matching additionally requires the unique checkout reference. Expired checkouts may be manually rechecked during a 24-hour recovery window only with the matching reference. Never guess the trusted sender; confirm it from a real authenticated receipt. Website checkout status reads no longer fetch Gmail; manual verification or the activity-driven background worker performs verification. Stars pricing updates use a row lock. Refund investigations show provider references; actual refund execution and reversal of creator balances/access are not automated. The 30-day revenue statistics are gross applied transaction volumes, not net platform earnings.

### Creator delivery bot auto-delete

Creators can select their bot in Main Bot → Bot Setup → My Delivery Bot → Auto-Delete, or use the Auto-Delete button under the web dashboard's delivery-bot settings. Each registered creator bot has an independent timer: 0 means OFF, 1–2820 minutes is a custom delay, and the platform-default option inherits the global timer. Existing and newly registered bots inherit the platform default until customized. Changes apply only to future deliveries; prior scheduled deletions are retained. Platform bots use the global timer.

### Referral reward milestones

Platform owners configure the reward amount and required successful referrals using `/referral_settings` (Payments & Wallet → Referral Rewards) or the web Referrals page. For example, ₹1 per 10 referrals pays ₹1 on every tenth qualifying new user. Progress is per referrer; each invited Telegram user counts once. Changing the required count starts a new milestone cycle; changing only the amount or pausing preserves progress. Existing wallet credits and historical referrals are not recalculated.
