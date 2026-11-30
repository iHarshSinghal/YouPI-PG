# YOUPI PG V2 — Deployment & Installation Guide

This document describes how to deploy and run the clean distributable **YOUPI PG V2** package.

## 1. Prerequisites

- **Operating System**: Linux (Ubuntu 22.04+ / Debian 12+), macOS, or Windows 10/11 / Windows Server.
- **Node.js**: Version `>= 20.0.0` (LTS recommended).
- **Package Manager**: `npm` (included with Node.js).
- **Network Ports**:
  - `6100`: Payment Core API
  - `7000`: Checkout Portal & `youpi.js` SDK host
  - `6001`: Merchant Admin Panel
  - `5000`: Demo Coin Wallet Store (Reference Implementation)
  - `6002`: SMS Observer
  - `6003`: Gmail Observer
  - `8090`: Control Center Supervisor

---

## 2. Installation Steps

### Step 1: Extract / Clone Package

Ensure you are in the package root directory:

```bash
cd "YOUPI PG PACKAGE"
```

### Step 2: Configure Environment

Copy the clean template to `.env`:

```bash
cp .env.example .env
```

Open `.env` in your editor and configure:

1. `ENCRYPTION_MASTER_KEY`: Generate a 64-character hex key (e.g. `node -e "console.log(crypto.randomBytes(32).toString('hex'))"`).
2. `JWT_SECRET`: Random string at least 32 characters.
3. `INITIAL_ADMIN_EMAIL` and `INITIAL_ADMIN_PASSWORD`: Credentials for your Merchant Admin dashboard.
4. `BASE_PAYMENT_API_URL` and `BASE_CHECKOUT_URL`: Your public domain or localhost URLs.
5. `DEFAULT_APP_NAME`, `DEFAULT_PRIMARY_COLOR`, `DEFAULT_SUPPORT_EMAIL`: (Optional) White-label branding defaults (see `docs/WHITE_LABEL.md`).

### Step 3: Install Dependencies

```bash
npm install
```

### Step 4: Initialize Fresh Database

Run the automated database setup to initialize schema and seed the default merchant and receiving account:

```bash
npm run db:setup
```

_(Creates `data/youpi_pg.sqlite` in clean state with 0 transactions)._

### Step 5: Start the System

#### Development / Demonstration Mode:

```bash
npm run dev
```

Starts all services with live reload and console aggregation under the Control Center at `http://localhost:8090`.

#### Production Mode:

```bash
npm run start
```

Starts services in background daemon mode.

---

## 3. Verifying Your Installation

1. **Checkout Portal & SDK**:
   Open `http://localhost:7000/youpi.js` — you should see the official JavaScript SDK.
2. **Demo Store**:
   Open `http://localhost:5000` — you should see the reference YOUPI Store with the interactive buy button and Developer Guide.
3. **Merchant Admin**:
   Open `http://localhost:6001` and log in with your admin credentials from `.env`.
   Configure your active UPI ID and payee name in the Receiving Accounts tab.
4. **Health Check**:
   `curl http://localhost:6100/health` returns `{"status":"UP"}`.

---

## 4. Production Domain & SSL (Cloudflare / NGINX)

For production deployment:

1. Terminate SSL at your reverse proxy (NGINX, Caddy, or Cloudflare Tunnel).
2. Point your public domain (e.g. `pay.yourdomain.com`) to port `7000` (Checkout Portal) or `6100` (Payment API).
   _The Checkout Portal automatically proxies all `/api/_` requests to the Payment API.\*
3. Update `BASE_PAYMENT_API_URL` and `BASE_CHECKOUT_URL` in `.env` to match your public HTTPS domain.
## Vercel Services

The root `vercel.json` defines the approved multi-service deployment. Public
traffic is routed to `/` (checkout), `/api/*` (payment API), `/admin/*`
(merchant admin), `/help/*` (payment help), and `/store/*` (coin wallet store).
The control center, Gmail observer, and SMS observer remain internal services.

Service-to-service URLs are injected by Vercel bindings at runtime. The
application reads `PAYMENT_API_URL`, `CHECKOUT_PORTAL_URL`,
`CONTROL_CENTER_URL`, `GMAIL_OBSERVER_URL`, and `SMS_OBSERVER_URL`; these are
binding variables and must not be manually configured with deployment URLs.

Vercel Services is currently beta. The native deployment still remains the
recommended production target for the SQLite-backed gateway and its long-lived
observer processes; a Vercel deployment must use a persistent database and
separate worker strategy before handling production payment traffic.

## VPS with Docker Compose + Caddy

```bash
cp .env.example .env   # set CLOUDFLARE_DOMAIN and the secrets
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

Ports are published on `127.0.0.1` only. Create DNS A records for `pay`, `pay-api`,
`pay-admin` and `pay-gmail` pointing at the VPS IP, then add to your Caddyfile
(replace `example.com`):

```caddyfile
pay.example.com       { reverse_proxy 127.0.0.1:7000 }
pay-api.example.com   { reverse_proxy 127.0.0.1:6100 }
pay-admin.example.com { reverse_proxy 127.0.0.1:6001 }
pay-gmail.example.com { reverse_proxy 127.0.0.1:6003 }
```

If Caddy itself runs in Docker, proxy to `youpi-pg:<port>` as above. `docker-compose.prod.yml`
already attaches the gateway to Caddy's network (default `app_network`); if yours is named
differently, set `CADDY_NETWORK` in `.env` (see `docker inspect caddy`). The network must already
exist, otherwise `docker compose up` fails with "network ... declared as external, but could not be found".
Never proxy the Control Center (8090) publicly. SQLite lives in the `youpi-data`
volume; back it up regularly
(`docker run --rm -v youpi-data:/d -v $PWD:/b alpine tar czf /b/youpi-data.tgz -C /d .`).

## Automated deploy from GitHub (rclone over SFTP)

`.github/workflows/deploy-vps.yml` syncs the repo to the VPS after CI passes on `main`
(or manually via **Actions → Deploy to VPS → Run workflow**, which defaults to a dry run).
`rclone sync` updates changed files and **deletes remote files that are not in the repo**.
`.env`, `.env.*` (except `.env.example`), `data/`, `.secrets/`, SQLite files, `.git` and
`node_modules` are excluded, so they are neither uploaded nor deleted.

Repository secrets: `VPS_HOST`, `VPS_USER`, `VPS_PASSWORD`, `VPS_PATH` (absolute, e.g.
`/home/ubuntu/youpi-pg`), and optionally `VPS_PORT` and `VPS_KNOWN_HOSTS` (output of
`ssh-keyscan -p 22 <host>`). Setting `VPS_KNOWN_HOSTS` is strongly recommended: without it the
host key is not verified and the SSH password could be sent to an impostor. Optional repository variable `VPS_RESTART_COMMAND` runs after the sync,
for example:

```bash
cd /home/ubuntu/youpi-pg && docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

Run a dry run first, and keep `VPS_PATH` pointed at a directory that only holds this project.
Prefer SSH keys over passwords where you can.
