# Deploying BluePax CMS

English | [简体中文](README.zh-CN.md)

One instance per site: the `cms` container (admin UI, every API and the background roles in one
Node.js process) and PostgreSQL, run with docker compose. Docker containers are the only supported
way to deploy: the gateway that handles HTTPS is a container too. It shares a Docker network with
`cms` and forwards to it by container name, so no port of the server is opened for the CMS.
Background and decisions: chapters 2 and 21–23 of the [specification](../docs/spec/README.md),
[ADR 0015](../docs/adr/0015-image-compose-and-startup.md) and
[ADR 0068](../docs/adr/0068-docker-only-deployment.md).

| File                       | Purpose                                                    |
| -------------------------- | ---------------------------------------------------------- |
| `docker-compose.yml`       | `cms` + `postgres`, volumes `pgdata`, `uploads`, `backups` |
| `.env.example`             | every setting, copy to `.env`                              |
| `gateway/`                 | the gateway: a Caddy container and its `conf/Caddyfile`    |
| `docker-compose.local.yml` | only for a try on your own computer                        |
| `Dockerfile`               | the image `ghcr.io/bluepax/bluepax-cms`                    |
| `dev/`                     | development database and S3 emulator, not for production   |

## Quick start

From an empty server to the admin over HTTPS. You need:

- a Linux server with Docker and the compose plugin (`docker compose version` prints a version,
  2.24.4 or later);
- a host name for the CMS, `cms.example.com` say, with an A record pointing at the server. With
  Cloudflare, switch the proxy of that record off first (grey cloud) and on again once everything
  works (see [The visitor's address and Cloudflare](#the-visitors-address-and-cloudflare));
- ports 80 and 443 of the server open to the internet (in your provider's security group too) and
  not used by another program. If a Caddy container already holds them, follow the same steps and
  read [With a Caddy container you already have](#with-a-caddy-container-you-already-have) in
  place of step 3.

### 1. Create the shared network

The gateway and the CMS find each other on this network. Once per server:

```bash
docker network create caddy-gateway
```

If it says the network already exists, that is fine: use it.

### 2. Start the CMS

Fetch the files:

```bash
mkdir -p ~/bluepax-cms && cd ~/bluepax-cms
curl -fsSLO https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/docker-compose.yml
curl -fsSL -o .env https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/.env.example
```

Generate the four secrets and write them to `.env` (values already filled in are left alone):

```bash
sed -i.bak \
  -e "s|^POSTGRES_PASSWORD=$|POSTGRES_PASSWORD=$(openssl rand -hex 24)|" \
  -e "s|^APP_SECRET=$|APP_SECRET=$(openssl rand -base64 48)|" \
  -e "s|^ENCRYPTION_KEY=$|ENCRYPTION_KEY=$(openssl rand -base64 32)|" \
  -e "s|^BLUEPAX_INSTALL_TOKEN=$|BLUEPAX_INSTALL_TOKEN=$(openssl rand -hex 16)|" \
  .env && rm .env.bak && chmod 600 .env
```

Then open `.env` and set `ORIGIN` to the CMS's public URL, `https://cms.example.com` say (with
`https://`, without a trailing slash). Start it:

```bash
docker compose up -d
```

The first start creates the database and applies every migration. The CMS is ready when
`docker compose ps` shows `cms` as `healthy`; a browser cannot open it yet, that takes the gateway
of the next step.

### 3. Start the gateway

The gateway lives in a folder of its own; a server needs only one:

```bash
mkdir -p ~/caddy-gateway/conf && cd ~/caddy-gateway
curl -fsSLO https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/gateway/docker-compose.yml
curl -fsSL -o conf/Caddyfile https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/gateway/conf/Caddyfile
```

Open `conf/Caddyfile`, replace `cms.example.com` with your host name (the one in `ORIGIN`) and
start it:

```bash
docker compose up -d
```

Caddy gets and renews the certificate by itself, the first time usually within a minute. If the
page does not open, read `docker compose logs caddy`: most often the host name does not point at
this server yet, or ports 80 / 443 are not open.

### 4. Set it up

Look up the install token:

```bash
grep BLUEPAX_INSTALL_TOKEN ~/bluepax-cms/.env
```

Open `ORIGIN` in a browser, enter the token in the setup wizard, choose the corporate or blog
preset and create the first administrator. Finally keep a copy of `ENCRYPTION_KEY` from `.env`
outside the server: restoring a backup needs it.

If the website's frontend goes on this server too, continue with
[A frontend in a container](#a-frontend-in-a-container).

To initialise an empty instance unattended instead, put an instance config file in `./config/`,
uncomment the `./config:/config:ro` mount in `docker-compose.yml` and set
`BLUEPAX_CONFIG_FILE=/config/<file>.yaml` (examples in `examples/config/`).

### Try it on your own computer

Without a domain or a gateway, one more file opens the CMS at `http://localhost:3001` on your
computer; other computers cannot reach it. Do not use this on a server: there is no HTTPS. It needs
neither the network nor the gateway: fetch the files and generate the secrets as in step 2, then
fetch the extra file:

```bash
curl -fsSLO https://raw.githubusercontent.com/bluepax/bluepax-cms/main/deploy/docker-compose.local.yml
```

Open `.env` and remove the `# ` in front of these two lines (on Windows, write `;` instead of `:`
between the file names):

```
COMPOSE_FILE=docker-compose.yml:docker-compose.local.yml
ORIGIN=http://localhost:3001
```

Then run `docker compose up -d` and open `http://localhost:3001`. If port 3001 is taken, add a line
`BLUEPAX_PORT=3002` to `.env` and use the same port in `ORIGIN`. The "About" page notes that the
visitor address is a private one; for a try that is expected.

## Settings

All settings are environment variables in `.env`; secrets live nowhere else.

| Variable                       | Notes                                                                                                                                                                                         |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORIGIN`                       | Required. Public URL of the CMS. Media URLs in the Delivery API start with it and form submissions are checked against it; the CMS refuses to start without it.                               |
| `POSTGRES_PASSWORD`            | Required. Only used when the `pgdata` volume is created; changing it later does not change the database password.                                                                             |
| `APP_SECRET`, `ENCRYPTION_KEY` | Required. Keep a copy of `ENCRYPTION_KEY` outside the server: a restored backup needs the same key to read stored credentials, and off-site backups are encrypted with a key derived from it. |
| `BLUEPAX_INSTALL_TOKEN`        | Required. Asked for by the setup wizard.                                                                                                                                                      |
| `BLUEPAX_IMAGE`                | Image and tag. Pin a version in production and change it to upgrade.                                                                                                                          |
| `BLUEPAX_GATEWAY_NETWORK`      | Docker network shared with the gateway, `caddy-gateway` by default; it must exist beforehand.                                                                                                 |
| `BLUEPAX_CONTAINER_NAME`       | Name of the CMS's container, `bluepax-cms` by default; the gateway forwards to it. A second instance on the same server needs another name, see "Several instances on one server".            |
| `ADDRESS_HEADER`, `XFF_DEPTH`  | Header with the visitor's IP, set by the gateway (see "Gateway"). Cloudflare is recognised by the CMS itself.                                                                                 |
| `BODY_SIZE_LIMIT`              | Largest request body, `256M`. Must exceed the largest upload limit (video 200 MB by default); other requests are held to 10 MB.                                                               |
| `BLUEPAX_ROLES`                | `web`, `worker` or both (default); see "Roles and a separate worker".                                                                                                                         |
| `BLUEPAX_IMAGE_CONCURRENCY`    | Image jobs a worker runs side by side, 1–16 (default 2); see "Roles and a separate worker".                                                                                                   |
| `UV_THREADPOOL_SIZE`           | Threads for image processing and other blocking work, 4 by default. Raise it with `BLUEPAX_IMAGE_CONCURRENCY` above 4.                                                                        |
| `BLUEPAX_CONFIG_FILE`          | Optional instance config file for an unattended first start.                                                                                                                                  |

Volumes: `pgdata` (database), `uploads` (local media storage, `/data/uploads`) and `backups`
(`/data/backups`, see "Backups"). Media files are not in the database backups: back up the
`uploads` volume yourself, or turn on R2 mirroring (see "Cloudflare R2").

## Gateway

The gateway terminates HTTPS and forwards requests over the shared network to `bluepax-cms:3001`.
Forward to the container's name, never to its IP address: that changes when the container is
recreated.

- [`gateway/docker-compose.yml`](gateway/docker-compose.yml): the Caddy container. It publishes
  ports 80 and 443 and keeps the certificates in the volume `data`.
- [`gateway/conf/Caddyfile`](gateway/conf/Caddyfile): the forwarding rule. It overwrites
  `X-Forwarded-For` with the one address the gateway sees, so the CMS trusts exactly one proxy
  (`ADDRESS_HEADER=X-Forwarded-For` and `XFF_DEPTH=1`, the defaults in `.env`), and lets uploads up
  to 256 MB through.

After changing the `Caddyfile`, run this in the gateway's folder; visitors notice nothing:

```bash
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
```

Every container on the shared network can reach the CMS around the gateway, and can then name any
visitor address: connect only containers you trust. The database is not on this network.

### With a Caddy container you already have

When a Caddy container already holds ports 80 / 443, do not start a second one; it only has to share
a network with the CMS:

1. See which networks it is on (put your container's name in place of `caddy`):

   ```bash
   docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}' caddy
   ```

2. If it is on a network meant for the gateway already, set `BLUEPAX_GATEWAY_NETWORK` in the CMS's
   `.env` to that name. If not, add `caddy-gateway` to that Caddy's own compose file (as a network
   with `external: true`) and start it again.
3. Add the site block of the [example](gateway/conf/Caddyfile) to its Caddyfile and reload it.

If you manage Caddy in a web interface such as [CaddyUI](https://github.com/X4Applegate/caddyui),
create a "Proxy Host" there instead of step 3:

| Field               | Value                                                 |
| ------------------- | ----------------------------------------------------- |
| Domain names        | the host name in `ORIGIN`, `cms.example.com` say      |
| Scheme              | `http`                                                |
| Forward Host / IP   | `bluepax-cms` (the value of `BLUEPAX_CONTAINER_NAME`) |
| Port                | `3001`                                                |
| Auto SSL, Force SSL | both ticked (the default)                             |
| Max request body    | `0` (unlimited, the default) or at least `256`        |

Leave the rest as it is. No request header has to be added: Caddy writes `X-Forwarded-For` itself.

### Another gateway

There are no examples for other reverse proxies and they are not tested. One has to: be a container
on the shared network; forward to `bluepax-cms:3001`; keep the original `Host`; overwrite (not
append to) `X-Forwarded-For` with the one address it sees; accept request bodies of 256 MB.

### Several instances on one server

Each instance has a folder and a `.env` of its own. In the second one's `.env` set two more names;
the gateway forwards to each by its container name:

```
COMPOSE_PROJECT_NAME=second-cms
BLUEPAX_CONTAINER_NAME=second-cms
```

Set both before the first start: `COMPOSE_PROJECT_NAME` names the volumes, and an instance with the
same name as another would use its database.

### The visitor's address and Cloudflare

The CMS works out by itself whether a request came through Cloudflare. There is no switch, and no
list of Cloudflare's addresses to copy into the gateway:

- when the address the gateway reports (without a gateway: the address of the connection) is in
  Cloudflare's official ranges, the visitor is the one in `CF-Connecting-IP`;
- otherwise the visitor is that address, and a `CF-Connecting-IP` header in the request is ignored.

So one configuration works before and after you put Cloudflare in front:

| Deployment                                    | `.env`                                                       |
| --------------------------------------------- | ------------------------------------------------------------ |
| Gateway container, with or without Cloudflare | `ADDRESS_HEADER=X-Forwarded-For`, `XFF_DEPTH=1`, the default |
| A try on your own computer (no gateway)       | nothing, the extra file takes care of it                     |

- The worker reads the ranges (those of Cloudflare's China Network included) from Cloudflare's
  official API at `api.cloudflare.com` once a day. When that fails, the last ranges it read stay in
  use, or the ones shipped with the version if it never read any. Nothing warns about it: a server
  that neither uses Cloudflare nor can reach it (a bare server in mainland China, say) is not
  affected.
- The system status on the admin's "About" page has an entry "Visitor address": whether the
  request that opened the page came through Cloudflare, your address as the CMS sees it, and where
  the ranges come from and when they were updated. Look at it once after deploying: the address
  should be your own public one. A private address (`172.18.0.1`, say) means the visitor's is not
  passed on; check `ADDRESS_HEADER`, then the next point.
- If the host name has an AAAA record (IPv6), the shared network needs IPv6 as well, or every
  visitor who comes over IPv6 shows up as a private address of Docker's: in step 1 use
  `docker network create --ipv6 caddy-gateway`. With an A record only there is nothing to do.
- Do not set `ADDRESS_HEADER=CF-Connecting-IP`: anyone who can reach the origin directly could then
  name their own address.
- Turning on Cloudflare's proxy (orange cloud): install with the grey cloud until HTTPS works, then
  switch to orange and set Cloudflare's SSL/TLS encryption mode to "Full (strict)". "Flexible"
  redirects without end. Cloudflare caps request bodies by plan (100 MB on Free and Pro), so larger
  videos cannot be uploaded.
- Once Cloudflare is in front, admit only Cloudflare's ranges to ports 80 / 443
  of the origin (or turn on Authenticated Origin Pulls). Do it in your provider's security group:
  ports published by Docker bypass the rules of ufw on the server. The ranges only tell that a request came
  from Cloudflare's network: someone whose traffic leaves from those ranges (Cloudflare WARP, for
  example) can still send their own `CF-Connecting-IP` when connecting to the origin directly.
- A gateway already set up with `trusted_proxies` needs no change; the result is the same.

The CMS keeps itself out of search engines: `X-Robots-Tag: noindex` on the admin UI and the API, and
a `robots.txt` that allows only `/uploads/`. The media files there may be indexed as long as "Let
search engines index the site" is on under SEO → Robots rules; with it off they are `noindex` too
and the `robots.txt` disallows everything. The AI crawlers you block for the site are blocked here as well. Do
not set these headers or block AI crawlers at the gateway. The admin UI may sit behind Cloudflare Access
or an IP allow list, but `/api/*` and `/uploads/*` must stay reachable for frontends and their visitors, and
`/robots.txt` for crawlers.

## A frontend in a container

The frontend is one more container. Like the CMS it joins the `caddy-gateway` network, no port is
opened for it, and the gateway forwards to it by container name. This section takes the example
frontend [`examples/minimal-site`](../examples/minimal-site/README.md) from the download to a page
over HTTPS. For a frontend of your own or another framework, see
[Your own frontend](#your-own-frontend).

First install the CMS as in "Quick start", and point the frontend's host name (`www.example.com`,
say) at this server too. If the frontend is not on the CMS's server, read
[A frontend on another server](#a-frontend-on-another-server) first.

### 1. Get the example frontend

The frontend has a folder of its own. Set `VERSION` to the version of your CMS (shown on the admin's
About page); the SDK the frontend uses has to be the same version:

```bash
VERSION=1.4.3
mkdir -p ~/bluepax-site && cd ~/bluepax-site
curl -fsSL "https://github.com/bluepax/bluepax-cms/archive/refs/tags/v$VERSION.tar.gz" \
  | tar -xz --strip-components=3 "bluepax-cms-$VERSION/examples/minimal-site"
sed -i.bak "s|workspace:\*|$VERSION|" package.json && rm package.json.bak
```

The last line replaces `workspace:*` in `package.json`, which only works inside this repository, with
the version. Without it the dependencies cannot be installed.

### 2. Create three files

All of them go into `~/bluepax-site`. `Dockerfile` says how the image is made: a temporary image
installs the dependencies and builds the site, then only what is needed to run it goes into the final
image.

```dockerfile
FROM node:26-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm install --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:26-alpine
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/build ./build
USER node
EXPOSE 3000
CMD ["node", "build/index.js"]
```

`.dockerignore` lists what stays out of the image. `.env` holds the secrets and must be in it:

```
.env
.git
.svelte-kit
build
node_modules
```

`docker-compose.yml` says how the container runs:

```yaml
name: bluepax-site

services:
  site:
    build: .
    # The gateway forwards to this name. It must be unique on the server.
    container_name: bluepax-site
    restart: unless-stopped
    init: true
    env_file: .env
    networks:
      - gateway

networks:
  gateway:
    name: caddy-gateway
    external: true
```

There is no `ports`: no port of the server is opened, only containers on the shared network reach the
frontend. If you changed `BLUEPAX_GATEWAY_NETWORK` in the CMS's `.env`, use the same name here instead
of `caddy-gateway`.

### 3. Register the frontend in the CMS

As an admin open "Integration & API" (接入与 API). Everything below is on that page:

1. Set the **Frontend base URL** to the frontend's public URL, e.g. `https://www.example.com`, and
   save.
2. Issue a **Delivery Token** and keep both scopes. It is shown only once: copy it now.
3. If you need them, create the **form key** (for the inquiry form; turn on the inquiries module
   first) and the **preview secret** (for the "Preview" button of the editor).
4. To update the frontend as soon as content is published, enter
   `https://www.example.com/api/bluepax-webhook` under **Webhook**, save, then click
   **Create secret**. This is a public address: leave "Allow private addresses" off.

### 4. Fill in the settings and start

First create a `.env` that only you can read:

```bash
cd ~/bluepax-site && touch .env && chmod 600 .env
```

Put this into it with the values from step 3. Leave empty what you did not create:

```
ORIGIN=https://www.example.com
BLUEPAX_CMS_URL=http://bluepax-cms:3001
BLUEPAX_DELIVERY_TOKEN=
BLUEPAX_FORM_KEY=
BLUEPAX_PREVIEW_SECRET=
BLUEPAX_WEBHOOK_SECRET=
ADDRESS_HEADER=X-Forwarded-For
XFF_DEPTH=1
```

| Variable                      | Meaning                                                                                                                                                                                              |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORIGIN`                      | Required. The frontend's public URL, with `https://` and no slash at the end. Its host name must be the one in the CMS's "Frontend base URL".                                                        |
| `BLUEPAX_CMS_URL`             | Required. Where the frontend's server reaches the CMS. On the same server that is `http://`, the CMS's container name and port 3001, without the detour over the internet; the public URL works too. |
| `BLUEPAX_DELIVERY_TOKEN`      | Required. The credential for reading content and for reporting 404s and crawler visits.                                                                                                              |
| `BLUEPAX_FORM_KEY`            | Optional. The frontend has an inquiry form only when this is set and the CMS's inquiries module is on.                                                                                               |
| `BLUEPAX_PREVIEW_SECRET`      | Optional. When set, the frontend checks preview links itself first; otherwise only the CMS checks them, and previews still work.                                                                     |
| `BLUEPAX_WEBHOOK_SECRET`      | Optional. The frontend accepts the CMS's webhooks only when this is set.                                                                                                                             |
| `ADDRESS_HEADER`, `XFF_DEPTH` | Take the visitor's address from the header the gateway writes; keep them as above. Without them every inquiry seems to come from the gateway, and all visitors share one limit.                      |

Only the server side uses these values. The container name in `BLUEPAX_CMS_URL` is an internal
address: visitors cannot open it and should not see it. The example frontend never writes it into
pages or response headers; a frontend of your own must not either (see
[Your own frontend](#your-own-frontend)).

Build the image and start it. The first time takes a few minutes, as the dependencies are downloaded:

```bash
docker compose up -d --build
```

### 5. Add the frontend's host name to the gateway

Add this at the end of `~/caddy-gateway/conf/Caddyfile`, with your host name:

```
www.example.com {
	reverse_proxy bluepax-site:3000 {
		header_up X-Forwarded-For {client_ip}
	}
}
```

Then reload it:

```bash
cd ~/caddy-gateway && docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
```

In CaddyUI, create another "Proxy Host" as in the table under
[With a Caddy container you already have](#with-a-caddy-container-you-already-have): the frontend's
host name, `bluepax-site` as the forward host and `3000` as the port; the rest is the same.

### 6. Check that it works

1. Open `https://www.example.com` in a browser. It should show the site name, the menu and the
   published content of the CMS.
2. Make sure that neither the page nor its headers contain the CMS's internal address. This should
   print `0`:

   ```bash
   curl -sSiL https://www.example.com/ | grep -c 'bluepax-cms:3001'
   ```

3. With a webhook, click **Send test event** under "Integration & API"; the deliveries below should
   show it as "Delivered". Then change something, publish it and reload the frontend: the new content
   should be there.
4. With an inquiry form, send an inquiry: the IP address the CMS records should be your own public
   one.

If the site does not open, look at the frontend's log first:

```bash
cd ~/bluepax-site && docker compose logs --tail 50 site
```

Then call the CMS from the frontend's container. If a version comes back, the two are connected:

```bash
docker compose exec site wget -qO- http://bluepax-cms:3001/api/health
```

| What you see                        | Most likely                                                                                                                                                 |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 502                                 | The gateway does not find the frontend: its container is not running or not on the shared network, or the container name or port in the Caddyfile is wrong. |
| 503                                 | The frontend cannot reach the CMS: `BLUEPAX_CMS_URL` is wrong or the CMS is not running.                                                                    |
| 500                                 | See the log. Usually the token is missing or revoked, or `ORIGIN` and the "Frontend base URL" have different host names.                                    |
| Pages open, webhook deliveries fail | The secrets on the two sides differ, or the server cannot reach its own public address, see below.                                                          |

Some cloud servers cannot reach their own public address. In that case use
`http://bluepax-site:3000/api/bluepax-webhook` as the webhook URL and tick "Allow private addresses".

### Updating the frontend

- **Only `.env` changed** (a new token, say): run `docker compose up -d`, which recreates the
  container with the new settings. `docker compose restart` does not read them.
- **The code changed**: run `docker compose up -d --build`. The new image is built first, then the
  container is replaced, with a few seconds of downtime. If the build fails, the old container keeps
  running.
- **After an upgrade of the CMS**: set the version of `@bluepax/cms-client` in `package.json` to that of
  the CMS and run `docker compose up -d --build`. Upgrade the CMS first, then the frontend.
- Every rebuild leaves the old image on the server; `docker image prune` removes those no longer
  used.

### Your own frontend

Steps 3–6 stay the same; only the image is yours to make. With any framework:

- Listen on `0.0.0.0` in the container, not on `127.0.0.1` or `localhost`, or the gateway cannot
  connect. Any port will do, as long as the Caddyfile has the same one.
- Read the token and the secrets from environment variables at startup; do not pass them in while
  building the image: anyone who gets the image can read what was written into it. Variables with a
  "public" prefix (`NEXT_PUBLIC_` in Next.js or `VITE_` in Vite, for example) end up in the browser
  and must not hold them.
- While the image is being built it is not on the shared network and cannot reach
  `http://bluepax-cms:3001`. If the build itself reads content (static generation), use the CMS's
  public URL for that step.
- Never write `BLUEPAX_CMS_URL` into pages, scripts or response headers (the CSP, for example). Use
  media URLs as the API returns them, and take the media host for the CSP from `mediaOrigin` of
  `/site`.
- If your project has a `package-lock.json`, use `npm ci` instead of `npm install`, so that every build
  gets the same dependencies.

Everything else a frontend has to do is in the
[frontend integration guide](../docs/frontend-integration.md).

### A frontend on another server

The steps are the same, except for this:

- That server needs the shared network and a gateway of its own ("Quick start", steps 1 and 3). Keep
  only the frontend's block in its Caddyfile and delete the one for `cms.example.com`. The frontend's
  host name points at that server.
- Set `BLUEPAX_CMS_URL` to the CMS's public URL, e.g. `https://cms.example.com`. A container name only
  works on the same server. Use this URL too when you call the CMS from the frontend's container.
- The webhook URL can only be the frontend's public address.
- If the CMS is behind Cloudflare Access or an IP allowlist, let this server reach `/api/*` and let
  visitors reach `/uploads/*`.

## Startup and upgrades

On every start, before it listens, the CMS:

1. takes a PostgreSQL advisory lock (several containers starting together migrate once);
2. checks for pending migrations and, if there are any, writes a full backup
   `/data/backups/pre-migrate-<UTC time>.dump` (`pg_dump` custom format; skipped for a new, empty
   database);
3. applies the migrations, installs or upgrades the job queue (pg-boss, in the database schema
   `pgboss`), releases the lock and starts its roles: the web role serves the admin and the APIs,
   the worker role takes background jobs.

If any step fails, the container exits and never serves: `docker compose ps` shows it restarting
and unhealthy, and `docker compose logs cms` ends with `startup failed, not serving`. While an
upgrade keeps failing, every restart reuses the backup of the first attempt instead of taking a
new one; the next successful start ends that.

To upgrade, change `BLUEPAX_IMAGE` in the CMS's `.env` and run `docker compose up -d` in that folder;
if it says `latest`, run `docker compose pull` first. Only the image changes, there is no need to
fetch `docker-compose.yml` again. Migrations only move forward:
going back to an older version means restoring the backup taken before the upgrade.

On `docker compose stop` the worker stops taking jobs and gives running ones 20 seconds; a job
still running then (a long backup, say) is stopped and retried later.

### Upgrading from 1.0 to 1.1

The steps above are all it takes: set `BLUEPAX_IMAGE` to the 1.1 image (`ghcr.io/bluepax/bluepax-cms:1.1.2`, for
example) and run `docker compose up -d`. The backup before the migrations is taken as usual. This is what the
upgrade does:

- **The dashboards (module `insights`) are off.** An upgrade changes neither the interface nor the permissions; an
  admin switches the module on under "Settings → Modules" (see "[Insights](#insights)").
- **At most 20 brand terms of the site.** A longer list under "Settings → Site" keeps its first 20; the terms taken
  off are written to the audit log ("Users → Audit log"), so you can see what went and choose again.
- **The AI crawlers blocked in robots moved to the list of crawlers.** The AI crawlers that were ticked as blocked in
  the robots rules are now the "Blocked in robots" ticks of their rows under "SEO → Crawlers", in the same order; the
  robots.txt the frontend gets reads the same as before the upgrade.
- **AI crawler visits and 301 hits need the frontend.** The frontend reports both: it has to move to
  `@bluepax/cms-client` 1.1 and send the reports (see the
  [frontend integration guide](../docs/frontend-integration.md)). With a frontend that was not upgraded the CMS works
  as before; these two places just stay without data.

From 1.1.0 to 1.1.2, changing the image is all there is to do: no database migrations and no manual steps. 1.1.1
has a tag only; no image was published for it.

### Upgrading from 1.1 to 1.2

Follow the steps above: set `BLUEPAX_IMAGE` to `ghcr.io/bluepax/bluepax-cms:1.2.1` and run `docker compose up -d`. You can
go from 1.0 straight to 1.2; what the previous section describes then happens too. There is one small database
migration, with the usual backup before it. Look at these after the upgrade:

- **Check that your frontend has the pages of all posts and of all categories.** The CMS now knows these two list
  pages and switches them on by itself, at addresses taken from your templates for posts and categories
  (`/{locale}/blog` and `/{locale}/blog/category` by default); they go into the sitemap and llms.txt. If your frontend
  does not have them yet, clear the "All posts" and "All post categories" templates under "Settings → Frontend" right
  after the upgrade and fill them in again when it does. Otherwise visitors and search engines find an error page
  there (a frontend made after the example of 1.1.2 or earlier answers 500). See the
  [frontend integration guide](../docs/frontend-integration.md).
- **The admin has a new look.** The menu entries, pages, addresses and permissions are the same, and there is nothing
  to set up.
- **Keep your `docker-compose.yml`.** The file you have still works; only the image changes. If you switch to the
  compose file of this version, the CMS no longer publishes port 3001 on the server and the gateway has to be a
  container too (see "[Quick start](#quick-start)"): a gateway installed on the server that forwards to
  `127.0.0.1:3001` would answer 502.

From 1.2.0 to 1.2.1, changing the image is all there is to do: no database migrations and no manual steps. The fixes
are in the example frontend, so a site made after it does not get them by itself: compare the
`Content-Security-Policy` of your frontend with
[`csp.ts`](../examples/minimal-site/src/lib/server/csp.ts) of the example. If your frontend reaches the CMS at an
internal address, check that this address is not in the policy.

### Upgrading from 1.2 to 1.3

Follow the steps above with `BLUEPAX_IMAGE` set to `ghcr.io/bluepax/bluepax-cms:1.3.0` and run `docker compose up -d`.
An instance on 1.0 or 1.1 can go straight to 1.3; what the two sections above describe happens as well. There are a
few database migrations (new tables for AI, a few columns on posts, pages and catalog items), and the automatic backup
before migrating runs as usual. After the upgrade:

- **AI (the `ai` module) is switched off.** The upgrade leaves the interface and the permissions as they were; an
  admin switches it on under "Settings → Modules" when it is wanted (see "[AI](#ai)").
- **No new environment variables, and `docker-compose.yml` stays as it is.** Providers, keys and the limit are
  entered in the admin.
- **Nothing to do on the frontend.** AI does not change the Delivery API, and `@bluepax/cms-client` can be upgraded
  later.

### Upgrading from 1.3 to 1.4

Follow the steps above with `BLUEPAX_IMAGE` set to `ghcr.io/bluepax/bluepax-cms:1.4.3` and run `docker compose up -d`.
There is one small database migration, with the usual backup before it. 1.4 removes the setting "Display time
zone" of the site and the `timezone` field of `GET /site`. This image includes the changes of 1.4.1, 1.4.2 and 1.4.3, so
what is described for them below happens as well, and a few steps are yours, such as purging the cache of a CDN (see
"[Upgrading from 1.4.1 to 1.4.2](#upgrading-from-141-to-142)" and
"[Upgrading from 1.4.2 to 1.4.3](#upgrading-from-142-to-143)").

**The frontend can follow later.** One made for 1.3 keeps working with a 1.4 CMS; it only shows dates in the time zone of its
own server (UTC in most containers) instead of the site's. To show visitors their own time, set `@bluepax/cms-client` to
`1.4.3`, take out what reads `site.timezone` and convert times in the browser (see the
[frontend integration guide](../docs/frontend-integration.md)). A frontend of 1.4 works with a 1.3 CMS too, so the order is
free.

After the upgrade:

- **Everyone sees the admin in their own time.** Accounts start on "Automatic", the time zone of the browser; a fixed one
  is chosen under "My account".
- **The daily backup keeps its hour.** Its time is in UTC now and was converted from the site's old time zone: 03:00 in
  Shanghai reads 19:00 UTC. The old zone and both times are in the audit log. Where the clocks change, the backup moves
  by an hour with them. The content audit runs at 03:00 UTC.
- **Mails and pushes about new inquiries, and the date filters of the Management API, are in UTC.** Mails to an account
  use the zone it chose; an exported file uses the zone of whoever exports it and names it.
- **Instance configuration files of 1.3 are still accepted.** Their `site.timezone` is ignored, and `backups.time` is read
  as UTC: convert it if the hour matters.

From 1.4.0 to 1.4.1, changing the image is all there is to do: no database migrations and no manual steps, and the
frontend stays as it is. Two things look different afterwards:

- **The list of crawlers has 22 more built-in ones** (Baidu, Sogou, 360, Kimi, Tencent Hunyuan, more of Google's and
  others), all counted and none blocked, so robots.txt reads the same. The frontend picks up the new list within an
  hour. A crawler you had added under the same name becomes the built-in one and keeps its two ticks; a search engine's
  that you had blocked stays yours and stays blocked.
- **"Deliveries" under "Integration & API" opens with the failed ones.** Choose "All" to see the others.

### Upgrading from 1.4.1 to 1.4.2

Changing the image is enough: no database migrations. Two things change for search engines.

**Media files can be found by search engines.** Up to 1.4.1 every image, video and PDF below `/uploads/` was
`noindex`, and the CMS's `robots.txt` shut crawlers out. Now they follow the switch "Let search engines index the
site" (SEO → Robots rules), which is on unless you turned it off. To keep media out of search engines, you have to
keep the whole site out. Then:

1. **Purge the cache of a CDN in front of the CMS once**, at least everything below `/uploads/` and `/robots.txt`
   (in Cloudflare: Caching → Configuration → Purge Everything, or by prefix). The files are cached for a year, and
   the cached copies still say `noindex`.
2. **With media on Cloudflare R2, turn off the response header rule** that sets `X-Robots-Tag: noindex` on the public
   domain, purge that domain's cache too, and run "Test connection" again (see "Cloudflare R2", step 3).
3. Check a file: `curl -sI https://cms.example.com/uploads/…` answers `x-robots-tag: all`.
4. **If you ever saved the robots rules with that switch off, check the ticks under "Crawlers to turn away"** there: up to
   1.4.1 this cleared them, and switching it on again let those crawlers in.

**Page 2 and later of a list name themselves** in canonical, hreflang, Open Graph and JSON-LD, instead of page 1. The
frontend has to ask for it: update `@bluepax/cms-client` and pass `listPage` and `listPageSize` (see "Lists with
several pages" in the [frontend integration guide](../docs/frontend-integration.md)). A frontend that does not keeps
working as before. **Upgrade the CMS first**: older ones ignore the two parameters.

### Upgrading from 1.4.2 to 1.4.3

Changing the image is enough: no database migrations, and the frontend stays as it is. From 1.4.1 or older you can go
straight to 1.4.3; the steps of the section above are then yours as well. A few things are different afterwards:

- **The content audit counts fewer problems at once.** The category "No internal links" is gone, and the total drops by
  exactly its entries; so does every past day of the trend. The other categories stay as they were.
- **The link back at the top left of an editor leads to the page it was opened from**, with the filters of the list and the
  scroll position kept, instead of always to the list above it.
- **A scheduled publication that comes due while the catalog module is off is not published.** It is recorded as failed;
  once the module is on again, the card "Scheduled" on the dashboard marks it in red, and someone
  reschedules, publishes or cancels it. What an older version published while the module was off stays published: unpublish
  it yourself if it should not be online.
- **The CSV export of the redirect table writes a `%` in a path as `%25`**, so that importing the file changes nothing.
  Export again what 1.4.2 or earlier exported if it has a `%`. Rows whose quotes are not in order are now an error, and
  nothing of the file is imported. A rule that an earlier import or edit changed is not put back: correct it by hand.
- **AI translations no longer flag a number that stands alone in the source**, in a field, a paragraph or a table cell of its
  own. Translations made before the upgrade keep such flags: choose "Checked", or translate again.

### PostgreSQL extensions

The migrations of the catalog module run `CREATE EXTENSION IF NOT EXISTS pg_trgm`: the model
search of the catalog (`GET /catalog/{type}/items?q=`, which finds `A-100` for `a100` and allows
small typing errors) uses a trigram index. The extension is created on every instance, whether the
catalog module is switched on or not.

- **The compose stack of this directory needs nothing**: `postgres:18-alpine` ships pg_trgm, and
  the `bluepax` user owns the database.
- **Another PostgreSQL server** (managed or your own): pg_trgm must be installed on the server
  (the `postgresql-contrib` package on Debian and Ubuntu; managed services such as Amazon RDS,
  Google Cloud SQL, Azure, Supabase and Neon offer it). It is a _trusted_ extension since
  PostgreSQL 13, so the owner of the database can create it without being a superuser. If your
  provider wants extensions switched on in its console first (Azure: the `azure.extensions`
  server parameter), do that before the upgrade.
- If the extension cannot be created, the migration fails and the container does not serve (see
  above); the log names `pg_trgm`. Nothing has changed in the database: allow the extension and
  start again.
- A restore (`pg_restore`, below) recreates the extension from the dump; the target server needs
  pg_trgm installed like the source.

### Catalog addresses

While the catalog module is on, three more route templates give the catalog its addresses
(Settings → Frontend → route templates): `/{locale}/{type}` for the page of a catalog type,
`/{locale}/{type}/{category}` for a category and `/{locale}/{type}/{category}/{slug}` for an item,
where `{type}` is the key of a catalog type (e.g. `products`). A frontend that sends every path to
`GET /routes/resolve` (as `examples/minimal-site` does) serves them without a list of its own; a
gateway or CDN rule that names the frontend's path prefixes one by one has to let the type keys
through, and again after a type is added or renamed.

The key of a catalog type is a reserved slug: no page or post can take it, and a type cannot take
a key that is the slug of a page or post, a reserved slug or a fixed segment of a template.
Renaming a type, a category or a published item, or moving an item to another category, leaves a
301 at every old address; a deleted category or item answers 410. A frontend gets both from
`/routes/resolve`, or the whole table from `GET /seo/redirects`.

## Backups

- **Daily.** The worker takes a full backup `/data/backups/daily-<UTC time>.dump` every day at
  03:00 UTC (the time is set, in UTC, under Settings → Backups). It keeps the latest 7 daily backups and,
  besides them, the Sunday (UTC) backups of the 4 weeks before (at most 11; a week without one keeps its last backup) and deletes the rest after
  each successful backup. A failed backup is retried twice (5–10 and 10–20 minutes later) and
  never deletes anything. If no worker was running at 03:00, the backup is taken once when one runs again.
- **Switch.** "Switch off daily backups" on Settings → Backups stops the daily backup and its
  off-site copy (configuration `backups.enabled: false`). Existing backups stay, the retention
  rules do not run, and the backup before an upgrade and "Back up now" still work. The system
  status warns (`disabled`) while it is off. Switched on again, the schedule is back within a
  minute; the days in between are not made up.
- **Settings → Backups** (admins only): the switch, time and retention (part of the instance
  configuration, section `backups`), the off-site backup, the next run, the workers' heartbeats,
  the backup files with download and delete and whether each is off-site, the latest 20 results
  (backups and off-site syncs) with their errors, and "Back up now" (a `manual-…` backup).
  Downloading a backup hands out the whole database: it needs the `site.backups` permission and
  every download is in the audit log.
- Manual backups and those taken before migrations are never deleted automatically.
- Media files are not in the database backups: back up the `uploads` volume yourself, or turn on
  R2 mirroring (see "Cloudflare R2"). The daily backups can also be copied, encrypted, to a
  private R2 bucket (see "Off-site backup").

List the backups:

```bash
docker compose run --rm --no-deps --entrypoint ls cms -l /data/backups
```

Run the following in the CMS's folder. Restore one in place (replaces the whole database; after an upgrade, also go back to the image
that was running when the backup was taken):

```bash
docker compose stop cms
docker compose exec postgres dropdb -U bluepax bluepax
docker compose exec postgres createdb -U bluepax bluepax
docker compose run --rm --no-deps -T --entrypoint cat cms /data/backups/daily-20261129-190000Z.dump \
  | docker compose exec -T postgres pg_restore -U bluepax -d bluepax --no-owner
# after an upgrade: set BLUEPAX_IMAGE back to the previous version in .env, then
docker compose up -d
```

Restore on a new server, from a file downloaded in Settings → Backups:

1. Create the shared network (step 1 of "Quick start") and copy `docker-compose.yml` and the old
   `.env` (the same `ENCRYPTION_KEY`, or stored credentials cannot be read; the same `APP_SECRET` keeps sessions and signed links valid).
2. `docker compose up -d postgres`, then restore the file into the empty database:

   ```bash
   docker compose exec -T postgres pg_restore -U bluepax -d bluepax --no-owner < daily-20261129-190000Z.dump
   ```

3. Put the media back into the `uploads` volume. To copy them out, on the old server:

   ```bash
   docker compose run --rm --no-deps -T --entrypoint tar cms -c -C /data/uploads . > uploads.tar
   ```

   To put them back:

   ```bash
   docker compose run --rm --no-deps -T --entrypoint tar cms -x -C /data/uploads < uploads.tar
   ```

4. `docker compose up -d`, then start the gateway (step 3 of "Quick start"). The instance starts
   where the backup left it; no setup wizard. Its
   Settings → Backups lists the run that took the backup as running until the job times out
   (4 hours) and then as "Failed" with the error `interrupted: …`, and for about 90 seconds it also lists the old
   instance's worker (its registration is in the backup too) until three missed heartbeats
   mark it offline. Neither affects the new instance.

Try this once before you rely on it (chapter 23: a restore drill before each release).

### Off-site backup

With the off-site backup on, the worker encrypts each daily backup and copies it to a private R2
bucket of its own once the backup succeeded. The bucket keeps what the local retention rules keep
(the copies the rules drop are deleted there too); manual backups and backups before upgrades
stay local. It is off by default.

1. In the Cloudflare dashboard, create a second R2 bucket for the backups, e.g.
   `example-backups`. Leave it private: no custom domain, no `r2.dev` access. It must not be the
   media bucket (the CMS refuses that either way). An object lock or lifecycle rule on the bucket
   is your choice; a copy the lock keeps is listed as "could not be removed" and tried again.
2. Create an R2 API token with "Object Read & Write", limited to this bucket.
3. In the CMS, Settings → Backups → Off-site backup: enter the Account ID ("Use the media R2
   Account ID" fills it in when media are on R2), the jurisdiction, the Access Key ID, the Secret
   and the bucket, save, then "Test connection" (it writes, reads back, lists and deletes a file
   below `_bluepax/connection-test/`). Then "Switch on off-site backup": the first sync copies
   the daily backups the folder holds, newest first.

- Every copy is `<backup name>.enc`, encrypted with AES-256-GCM under a key derived from
  `ENCRYPTION_KEY` (HKDF-SHA256). Its first bytes name the key by a fingerprint, which the page
  shows under "Key fingerprint". Without the same `ENCRYPTION_KEY` the copies cannot be read:
  keep a copy of it outside the server.
- A sync runs after each successful daily backup, when the off-site backup is switched on, when
  a test passes while it is on, and with "Sync now". It uploads the kept daily backups the bucket
  lacks (or holds with another size) and deletes the copies the rules no longer keep. A failed
  upload is retried 4 times, from 5 minutes to an hour apart.
- Every change of the settings needs a new test; until it passes, syncing is paused. Another
  bucket is filled by the next sync; the old one is left as it is. "Switch off off-site backup"
  stops syncing and keeps the copies; the settings can be removed only while it is off.
- The credentials are stored encrypted with `ENCRYPTION_KEY` and are not part of the instance
  configuration or its export. The system status reports the newest copy (`offsite`: more than
  26 hours old warns, more than 50 hours fails).

### Restore from the off-site backup

The image has a small command for this, `node build/cli/offsite.js`, which lists, downloads and
decrypts the copies. On a new server there is no database to read the bucket's credentials from,
so they are given to that command only, for that run. A token with "Object Read" on the bucket is
enough. Set them in the shell (the Secret without echoing it):

```bash
export BLUEPAX_OFFSITE_ACCOUNT_ID=<account id> BLUEPAX_OFFSITE_BUCKET=example-backups
export BLUEPAX_OFFSITE_ACCESS_KEY_ID=<access key id>
read -rs BLUEPAX_OFFSITE_SECRET_ACCESS_KEY && export BLUEPAX_OFFSITE_SECRET_ACCESS_KEY
```

(For an EU or FedRAMP bucket also `BLUEPAX_OFFSITE_JURISDICTION=eu` or `fedramp`.) On a new
server:

1. Create the shared network (step 1 of "Quick start") and copy `docker-compose.yml` and the old
   `.env` (the same `ENCRYPTION_KEY`: it decrypts the copies and the stored credentials).
2. Check the key and list the copies:

   ```bash
   docker compose run --rm --no-deps cms node build/cli/offsite.js key-id
   docker compose run --rm --no-deps -e BLUEPAX_OFFSITE_ACCOUNT_ID -e BLUEPAX_OFFSITE_BUCKET \
     -e BLUEPAX_OFFSITE_ACCESS_KEY_ID -e BLUEPAX_OFFSITE_SECRET_ACCESS_KEY \
     cms node build/cli/offsite.js list
   ```

   The fingerprint must be the one Settings → Backups showed; another `ENCRYPTION_KEY` is refused.

3. Download and decrypt the newest copy (or name one) into the `backups` volume. It is checked
   as a whole before it gets its name; an existing file is never overwritten:

   ```bash
   docker compose run --rm --no-deps -e BLUEPAX_OFFSITE_ACCOUNT_ID -e BLUEPAX_OFFSITE_BUCKET \
     -e BLUEPAX_OFFSITE_ACCESS_KEY_ID -e BLUEPAX_OFFSITE_SECRET_ACCESS_KEY \
     cms node build/cli/offsite.js download latest
   ```

4. `docker compose up -d postgres`, then restore it into the empty database:

   ```bash
   docker compose run --rm --no-deps -T --entrypoint cat cms /data/backups/daily-20261129-190000Z.dump \
     | docker compose exec -T postgres pg_restore -U bluepax -d bluepax --no-owner
   ```

5. `docker compose up -d`. The instance starts where the backup left it (the notes of "Restore on
   a new server" above apply), the off-site backup included. Its record of the bucket is as old as
   the backup: click "Sync now" in Settings → Backups, and the page and the system status show
   the copies in the bucket again. The downloaded file has the right size, so nothing is uploaded
   again.
6. Media: if mirroring to R2 was on, the restored database has the R2 settings and mirroring is
   still on. Open Media → Storage settings → Storage status and start "Full verification": every
   file missing in the empty `uploads` volume is fetched back from R2 and checked against its
   SHA-256 (see "Full verification"). Files uploaded after the backup are not in the restored
   library; their objects on R2 are counted as unknown and left alone. Without mirroring, restore
   the `uploads` volume from your own copy.

A copy downloaded some other way (the Cloudflare dashboard, rclone) is decrypted with
`node build/cli/offsite.js decrypt <file.enc> <file.dump>` (mount the folder into the container).
Restoring in place works the same as from a local backup (above) once `download` has put the file
into `/data/backups`.

## Mail (SMTP)

Enter the SMTP settings under "Settings → Email" (admins only). The CMS uses them to send links to
reset a password and notices that a password was changed. It works without them: the login page then
has no "Forgot your password?", and an admin resets passwords under "Users".

1. Get the server, port, encryption, user name and password from your mail provider. Many mailboxes
   need a separate "app password" instead of the one you log in with. Port 587 usually goes with
   STARTTLS, port 465 with TLS. "None" is only for a relay in the same private network.
2. The sender address usually has to be the mailbox you log in with, or belong to a domain verified
   with the provider. Set up SPF and DKIM for that domain, or mails are likely to end up as spam.
   Publish a DMARC record for it as well (a TXT record at `_dmarc.<domain>`): large mailbox
   providers refuse or junk mail from domains without one. Start with `v=DMARC1; p=none;
rua=mailto:<a mailbox you read>` to receive reports without affecting delivery, and move to
   `p=quarantine` or `p=reject` once the reports show that your mails pass SPF or DKIM with the
   sender's domain (alignment). Your mail provider's documentation has the exact records.
3. Save, then click "Send test mail": the page shows the result and the reason of a failure.

- The worker sends the mails. The server must be able to reach the SMTP port: many cloud providers
  block port 25, so use 587 or 465. A process with only the `web` role sends nothing but test mails.
- The mail server's certificate must be valid. For an internal relay with its own CA, mount the CA
  certificate into the container and point `NODE_EXTRA_CA_CERTS` at it.
- Temporary failures are retried 8 times (over about 2–4 hours); a wrong password or a refused
  address is not. The mail log under "Settings → Email" goes back 90 days, and failed mails can be
  sent again from it. The "Mail" check of the system status warns about failures of the last 24
  hours.
- Reset links start with `ORIGIN`, so it must be an address your users can open. A link works once,
  within 30 minutes. The access log of a reverse proxy contains the links: do not publish it.
- Reset requests are limited per visitor IP. Behind a reverse proxy, pass the real visitor IP on as
  described under "Gateway".
- After changing `ENCRYPTION_KEY`, enter the SMTP password again. After changing `APP_SECRET`, reset
  links not used yet stop working.

## Inquiries

With the inquiries module on (corporate preset, or "Settings → Modules"):

1. Create the form key under "Integration & API" and put it into the frontend's server environment. It is
   shown once. There is only one: replacing it stops the old one at once, so change the frontend right
   after.
2. Business types, custom fields, built-in fields and the limit per visitor are under "Inquiries"
   (admins only).
3. The frontend has to pass on the visitor's address, found the same way as the CMS finds it (see
   "The visitor's address and Cloudflare"). Without it the CMS refuses the inquiry; with the
   frontend server's own address all visitors share one limit. `createClientAddressResolver` of
   `@bluepax/cms-client` does this, and `examples/minimal-site` uses it: the ranges come from the
   CMS, and whether the frontend is behind Cloudflare is worked out the same way.
4. Set up "Settings → Email" and decide under "Inquiries → Routing and mail" who is told about which
   inquiry. Without SMTP inquiries are still stored, but nobody gets a mail.

- The first rule that matches decides; the default rule takes the rest. Recipients
  are e-mail addresses; whether they belong to an account makes no difference. A new instance names
  nobody: until you enter an address in the default rule, inquiries are only stored, and the inquiry
  list says so. An upgrade writes whoever was told before into the rules.
- The worker sends the mails and tries again when the mail server cannot be reached. "Settings → Email"
  lists them, and admins see those of one inquiry on its page. A reply to the mail goes to the
  visitor. After an outage or a wrong setting, correct it and press "Send all failed again" there:
  the mails go to the addresses they had, little by little and after new ones.
- Cloudflare Turnstile is optional: enter the site key and the secret key under "Inquiries → Form
  settings". The CMS then has to reach `https://challenges.cloudflare.com`; while it cannot, inquiries
  are taken and marked "Not verified".
- The secret key is encrypted with `ENCRYPTION_KEY` and is not part of the exported configuration.
  Enter it again after changing `ENCRYPTION_KEY` and on an instance rebuilt from a configuration.
- Inquiries, with the visitor's address and browser, are kept until someone deletes them. Robots
  caught by the hidden field are marked as spam, nobody is mailed, and they are deleted after 30 days.
  When one of them is genuine, give it another status: its mails are sent then, once, and it is
  kept. Backups keep deleted inquiries until they
  expire themselves.

### Inquiry pushes

Besides mail, "Inquiries → Pushes" (admins only) sends every new inquiry to up to ten addresses: a
group bot on Feishu, DingTalk or Slack, a WeCom message push (formerly "group robot"), or a system of your own ("Generic JSON"). Every
enabled address gets the full inquiry; the visitor's IP address and browser are never sent. The
worker sends pushes in a queue of their own, so a slow address holds up neither the other addresses
nor the mails nor the frontend webhook.

- **Feishu:** in the group, "Settings → Bots → Add bot → Custom bot". Copy the webhook address
  (`https://open.feishu.cn/open-apis/bot/v2/hook/…`; Lark: `open.larksuite.com`). Under security
  settings either turn on "Signature verification" and enter its secret in the CMS, or use "Custom
  keywords" with the keyword `询盘` (`inquiry` when the admin's default language is English). An
  IP allow list must contain the server's outgoing address.
- **DingTalk:** in the group, "Settings → Bots → Add robot → Custom". Copy the webhook address
  (`https://oapi.dingtalk.com/robot/send?access_token=…`). For security choose "Sign" and enter the
  secret (`SEC…`), or "Custom keywords" with `询盘` / `inquiry`. DingTalk takes 20 messages a
  minute per bot and then blocks it for 10 minutes; the CMS tries again later.
- **WeCom:** in the group's settings, add a "message push" (消息推送, formerly "group robot"; not the
  "smart robot" in the sidebar). Copy the webhook address
  (`https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…`). There is no secret: the key in the
  address is the secret. Texts longer than 2,048 bytes are cut; the rest is in the admin.
- **Slack:** create an app at api.slack.com, turn on "Incoming Webhooks", add a webhook to the
  channel and copy the address (`https://hooks.slack.com/services/…`).
- **Generic JSON:** the CMS makes a signing secret, shown once. Pushes carry the same headers and
  signature as the frontend webhook (`verifyWebhook()` in `@bluepax/cms-client` checks them), the
  event `inquiry.created` and the inquiry under `inquiry`. Private network addresses are refused
  unless "Allow private network addresses" is on.

The four bots only accept their platform's own `https` address. Addresses and secrets are encrypted
with `ENCRYPTION_KEY`, shown masked and not part of the exported configuration: enter them again
after changing `ENCRYPTION_KEY` or on an instance rebuilt from a configuration. The CMS must reach the
platform's host on port 443.

"Send test message" sends a message with no inquiry content at once and shows the answer. Failed
pushes are retried up to eight times with growing waits, except when the answer says retrying cannot help (wrong
signature, keyword, deleted bot); they are flagged on the push page, on the inquiry list and in the
system status, and can be sent again from the push record (kept 30 days). Disabling or deleting an
address stops its pushes still waiting. A push sent again carries the inquiry as it is then; a
deleted inquiry is not sent again.

## Insights

The dashboards (module `insights`, from 1.1) give the admin interface two tabs, SEO and GEO, with ten panels between
them (technical health is one of the panels of the SEO tab), a "Settings" tab for admins, and three cards on the admin
home: a search summary, a conversion summary and the popular posts. The module is optional:

- **An instance installed with 1.1** has it on where the preset says so. **An instance upgraded from 1.0 has it off**:
  an upgrade changes neither the interface nor the permissions. An admin switches it on under "Settings → Modules";
  the first time, the editor role is given the permission to view the dashboards. Their settings stay with admins.
  What else an upgrade does is under "[Upgrading from 1.0 to 1.1](#upgrading-from-10-to-11)".
- It works without any outside data source: the content audit, content readiness, technical health, AI crawler visits
  and 301 hits use the instance's own data only. Each of the other panels needs a data source, described in the next
  four sections; a panel without one says so and the others are not affected.
- The dashboards read only what is already in the instance. The worker brings outside data back once a day, and
  opening a dashboard never asks Google or an engine; without a running worker the numbers do not move.
- Switching the module off stops the menu entry, the cards on the home, the daily syncs and monitoring, and the
  recording of crawler visits. The data stays and is used again when the module is switched back on.
- Of the settings, the default country, the AI referral sources, the competitor terms, the monitoring frequency and
  the monthly limit belong to the instance configuration and are exported with it; no key is.

The content audit scans all online content every day at 03:00 UTC, and "Scan again now" on the
panel does it at once; it reads the database only and never requests the frontend.

The numbers of **AI crawler visits** come from the frontend: it recognizes crawler requests with the SDK and reports
them, and the CMS checks whether each one really came from that operator (see the
[frontend integration guide](../docs/frontend-integration.md)). For a deployment this means:

- The gateway has to hand the visitor's real address to the frontend as described under
  [The visitor's address and Cloudflare](#the-visitors-address-and-cloudflare); otherwise the frontend sees the gateway's
  address and every visit counts as unverified.
- A visit is verified against the address ranges the operator publishes, or by reverse DNS. Ranges ship with each
  version, and the worker reads them again from the operators' sites once a day (`openai.com`, `claude.com`,
  `www.perplexity.ai`, `developers.google.com`, `search.developer.apple.com`, `duckduckgo.com`, `mistral.ai`,
  `index.commoncrawl.org`, `amzndevresources.com`, `search.brave.com`, `www.kimi.ai`, `hy.tencent.com`, all on port
  443). 360Spider's and Bytespider's ranges are only listed on a web page: they ship with the version and are not read
  again. When a file cannot be read, the previous ranges
  or the shipped ones stay in use and the statistics go on; "SEO → Crawlers" shows where each crawler's ranges came
  from and why the latest read failed, and has a "Read address ranges now" button.
- Reverse DNS (Bingbot, for example) needs a server that can do reverse lookups; a visit that cannot be looked up
  counts as unverified.
- Visit counts are kept for 400 days, the detail for 30 days.

A server in mainland China usually cannot reach Google or the engines other than DeepSeek: those panels stay without data and the
others work as usual. The dashboards do not support a separate proxy for these requests.

## Data source of the dashboards: authorizing a Google account

The dashboards (module `insights`) read data from Google Search Console and Google Analytics 4, and both share **one
authorization of a Google account**: an admin clicks "Sign in with Google" under Insights → Settings and agrees with
a Google account that can read both. The CMS asks for read-only access only (and for the account's e-mail address, to
show who authorized). Without Google, the five panels that depend on it say that it is not connected; the other
panels are not affected.

The authorization needs an **OAuth client**, which you create in a Google Cloud project of your own (free of
charge). The CMS ships no shared client: reading a site's data is a sensitive permission, a shared client would have
to pass Google's app verification, and every site would share one quota.

**Why not a service account.** The other common way to read both is a service account whose e-mail address is added
as a user in Search Console and GA4. Since late April 2026, newly created service accounts often cannot be added in either place
— the page says the address cannot be found. Google's product experts confirmed in the help community that the fault
is on Google's side ([one](https://support.google.com/webmasters/thread/429020059),
[two](https://support.google.com/webmasters/thread/429294699),
[three](https://support.google.com/webmasters/thread/440146857)). It appeared to be fixed around June; around
2026-12-20 a [new thread](https://support.google.com/webmasters/thread/482190528) reported it again, and people still
reported failures on 2026-12-26. We found no official statement by Google and cannot tell when it will be fixed, so
the CMS uses the authorization of an account and does not support service accounts.

### Preparation in Google Cloud (about fifteen minutes)

1. Open the [Google Cloud Console](https://console.cloud.google.com/) and pick a project, or create one.
2. Under "APIs & Services → Library", search for and **enable** two APIs: the **Google Search Console API** and the
   **Google Analytics Data API** (only the one you need if you connect one data source).
3. Open "Google Auth Platform" (formerly "OAuth consent screen"). Its menu on the left reads "Branding", "Audience",
   "Clients", "Data Access" and "Verification Center". Under "Branding" enter the app name and the user support
   address, **and also the "Application home page" and the "Application privacy policy link"**: neither is marked
   as required, but without them the "Publish app" button of step 5 stays grey. Both addresses have to be under a
   domain entered as an "Authorized domain" on the same page (the home page and the privacy policy of your own site
   will do). **Do not upload an app logo**: with a logo Google asks for the app to be submitted for verification.
   Choose **External** as the audience; "Internal" is possible when the project belongs to a Google Workspace
   organization and only accounts of that organization authorize.
4. "Data Access → Add or remove scopes": add the two read-only scopes
   `https://www.googleapis.com/auth/webmasters.readonly` and `https://www.googleapis.com/auth/analytics.readonly`.
5. Under "Audience", click **"Publish app"** so that the publishing status changes from "Testing" to **"In
   production"**. Do not skip this: for an app left in "Testing" an authorization **ends after 7 days**, and the
   dashboards would stop every week. The confirmation mentions that sensitive scopes need verification: the app can
   be published without submitting it, so just confirm. While the button is grey, hovering over it shows why —
   usually the home page or the privacy policy address of the step before is missing.
6. "Clients → Create client", type **Web application**. Under "Authorized redirect URIs" enter the **callback
   address** the settings page of the CMS shows, exactly as it is
   (`https://your-cms-domain/insights/settings/google/callback`).
7. Note the **client ID** and the **client secret**. The full secret is shown only once, when the client is created:
   save it right away.

Things to know:

- The callback address has to use HTTPS and a domain name, not an IP address (`localhost` excepted). The CMS builds
  it from the environment variable `ORIGIN`; when the CMS is reached by IP address or over HTTP, the settings page
  says that the authorization cannot be completed.
- An app that is in production but was not submitted to Google for verification shows a page "Google hasn't verified
  this app" first: continue with the link "Go to … (unsafe)" on that page (some accounts have to click "Advanced"
  to see it). That warning is meant for strangers; here the app is yours and so is the data. An unverified app can
  be authorized by 100 accounts in total, which is plenty when only admins authorize. "Internal" apps show no such
  page.
- On the page that follows, the two read-only permissions are two separate checkboxes, not necessarily ticked:
  **tick both** before you continue.
- No app verification is needed, and these APIs cost nothing.
- The menu names and steps above were walked through in the real Google Cloud console on 2026-12-27. Google's
  pages keep changing; where they differ, its own documentation decides:
  [Using OAuth 2.0 for Web Server Applications](https://developers.google.com/identity/protocols/oauth2/web-server),
  [Manage OAuth Clients](https://support.google.com/cloud/answer/15549257) and
  [Manage App Audience](https://support.google.com/cloud/answer/15549945).

### Authorizing in the CMS (Insights → Settings, admins only)

1. Under "Google account authorization", enter the client ID and the client secret and click "Save client".
2. Click "Sign in with Google". The browser goes to Google: choose a Google account that **can read the Search
   Console property and the GA4 property**, tick both read-only permissions and agree.
3. Back on the settings page you see the authorized Google account's address, which admin authorized and when, and
   whether each of the two permissions was granted. The CMS tests the connection once right away.

After that:

- The client secret and the credential Google sends back (the refresh token) are stored encrypted with
  `ENCRYPTION_KEY`, are never shown again and are not part of the exported configuration, the logs or the audit log;
  the pages show the client ID, the last four characters of the client secret and the authorized account's address
  only. Save the client and authorize again after changing `ENCRYPTION_KEY` or rebuilding the instance from a
  configuration.
- When the **authorization ends**, the sync stops and is not retried forever: the settings page says why and offers
  "Authorize again", "Data source sync" in the system status warns, and the panels keep showing what was brought
  back. The usual reasons: the app is still in "Testing" (7 days), the account revoked it under
  [third-party connections](https://myaccount.google.com/connections) of its Google account, the OAuth client was
  deleted or its secret replaced, or the account was closed.
- Any admin can click "Authorize again" to put a Google account of their own in place (when the colleague who
  authorized has left, say). While the new account can still read the chosen properties, what was brought back
  stays and the sync carries on where it stopped.
- If a permission was left unticked, its data source says that the read-only permission was not ticked: authorize
  again and tick it.
- "Disconnect" revokes the authorization at Google and deletes the stored credential; nothing is synced any more and
  the data stays until it expires. Replacing or removing the client disconnects first as well.
- The server of the CMS has to reach port 443 of `oauth2.googleapis.com` (to exchange and revoke tokens); the admin's
  browser has to be able to open `accounts.google.com`.

## Data source of the dashboards: Google Search Console

The search performance, opportunity and indexing panels of the dashboards read data from Google Search Console, with
the Google account authorization of the previous section.

Preparation:

1. The **Google Search Console API** is enabled in the Google Cloud project of the previous section.
2. The Google account that authorizes is a user of the site's property in
   [Search Console](https://search.google.com/search-console) ("Settings → Users and permissions" lists it; owner,
   "Full" or "Restricted" all do). Only an owner of the property can add users, see
   [Managing owners, users, and permissions](https://support.google.com/webmasters/answer/7687615). "Restricted" was
   not tried for real, and Google's documentation does not say whether it is enough to read the index status. If the
   connection test passes
   and the indexing panel stays empty, change the permission to "Full" and try again.

Then in the CMS (Insights → Settings, admins only):

1. After the authorization the CMS has tested the connection already, and "Google Search Console" lists the
   site properties the account can read (URL-prefix and domain properties; the "creator profiles" of Search
   Console are not sites and are left out); "Test connection" does it again.
2. Choose the property the frontend belongs to and save. The first sync starts at once and brings back the latest 90
   days.

After that:

- The worker syncs once a day (05:15 UTC); "Sync now" on the settings page does it at once. Google's data is usually
  2–3 days behind, and the CMS takes final data only, so the panels show nearly the numbers Search Console itself
  shows a few days later (they can differ by one or two). What was brought back is kept for 16 months.
- The index status is checked for the addresses the sitemap lists, at most 200 a day, in turn; a site with many
  addresses takes several days for one round. The frontend's address has to be within the chosen property, or there
  is search data and the state of the sitemaps but no index status.
- The server of the CMS has to reach port 443 of `oauth2.googleapis.com`, `www.googleapis.com` and
  `searchconsole.googleapis.com`. Where it cannot (a server in mainland China, for example) the sync fails: the panels
  keep showing what was brought back before, and "Data source sync" in the system status warns.
- A failed sync is retried three times; the settings page shows why the latest one failed. After 60 hours without a
  successful sync the system status warns as well. Failures no retry gets past — an authorization that ended, no
  access — are not retried; see the previous section.
- After a new authorization the CMS tests the connection again by itself. Choosing another property clears the data
  brought back so far (it belongs to another site). Disconnecting stops the sync; the data stays until it expires.

## Data source of the dashboards: Google Analytics 4

The traffic and conversions panel and the AI referral panel of the dashboards read data from Google Analytics 4,
with the same Google account authorization and read-only access. Without this data source the two panels say that
GA4 is not connected; the other panels are not affected.

Preparation, on Google's side:

1. The **Google Analytics Data API** is enabled in the Google Cloud project from above.
2. The Google account that authorizes has at least the role "Viewer" for the property in
   [Google Analytics](https://analytics.google.com/) ("Access Management" in the Property column of "Admin").
3. Note the **property ID**: a number such as `123456789`, found in the details of the property in "Admin". It is
   not the measurement ID that starts with `G-`.
4. Mark the events that count as conversions as **key events** ("Admin → Data display → Events", the star next to
   the event; this needs the Editor role or above): an inquiry sent, a click on the chat button, and so on. The
   panel counts exactly these.

Of these places only that of the property ID was checked for real on 2026-12-27; the rest follows Google's
documentation. Google's pages change, and where they differ its own documentation decides:
[Add, edit, and delete users](https://support.google.com/analytics/answer/9305788),
[key events](https://support.google.com/analytics/answer/13128484) and the
[Data API quickstart](https://developers.google.com/analytics/devguides/reporting/data/v1/quickstart).

Then in the CMS (Insights → Settings, admins only):

1. With the Google account authorized (see above), enter the property ID under "Google Analytics 4" and save.
2. Click "Test connection". When it passes, the first sync starts at once and brings back the latest 90 days.

After that:

- The worker syncs once a day (06:15 UTC); "Sync now" does it at once. Days are counted in the property's own
  reporting time zone, up to yesterday; the latest three days are fetched again each time, because GA4 keeps
  adjusting its numbers for a day or two. What was brought back is kept for 16 months.
- Conversions are GA4's key events. Users cannot be added up over days, so the panel shows the daily average.
- AI referrals are sessions whose source is the host name of an AI assistant: a list that ships with the CMS
  (ChatGPT, Perplexity, Gemini, Copilot, Claude and others), plus host names of your own under "AI referral
  sources" on the same page. A change of the list re-sorts the data already brought back. AI Overviews and AI Mode
  in Google Search count as organic search at Google and cannot be told apart.
- The popular posts are the page paths GA4 reports that match the address of a live post; the frontend therefore
  has to send page views under the addresses the CMS gives it.
- The server of the CMS has to reach port 443 of `oauth2.googleapis.com` and `analyticsdata.googleapis.com`. Where
  it cannot, the sync fails, the panels keep showing what was brought back before, and "Data source sync" in the
  system status warns. A failed sync is retried three times; 60 hours without a success warn as well.
- After a new authorization the CMS tests the connection again by itself. Another property ID clears the GA4 data
  brought back so far (it belongs to another site). Removing the property or disconnecting stops the sync; the data
  stays until it expires.

## Data source of the dashboards: the five engines of citation monitoring

The "Citation monitoring" panel of the GEO tab puts the questions of the question library to AI engines at
regular intervals, with web search on, and records whether each answer mentions the brand, cites this site,
and which competitors it mentions. Five engines are built in: OpenAI, Anthropic, Perplexity, Google
Gemini and DeepSeek. Connect one or several; with none the panel says that no monitoring engine is set up, and the other
panels are not affected. **This feature costs money**: every question is billed by the engine by usage, to
the account you hold with it.

Preparation (at each engine you want to use):

| Engine        | Where the key is made                                                        | Mind                                                                                            |
| ------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| OpenAI        | [platform.openai.com](https://platform.openai.com/)                          | The account needs credit; a restricted key has to be allowed to call the Responses API          |
| Anthropic     | [platform.claude.com](https://platform.claude.com/)                          | The account needs credit; an organisation admin has to allow the web search tool                |
| Perplexity    | The API settings of your [perplexity.ai](https://www.perplexity.ai/) account | The account needs credit                                                                        |
| Google Gemini | [Google AI Studio](https://aistudio.google.com/)                             | Check that the key's project may use the Google Search tool (usually: billing enabled)          |
| DeepSeek      | [platform.deepseek.com](https://platform.deepseek.com/)                      | The account needs credit; keep the built-in model `deepseek-flash` (the only one that searches) |

OpenAI, Google Gemini and DeepSeek were connected for real on 2026-12-27: top up the account first (US$5 each is enough to try it), then create a key — nothing else had to be enabled; Anthropic and Perplexity were not tried. Where a provider's key page is and how it bills may change; where it differs, its own documentation decides. These keys
have nothing to do with the Google account authorization. From 1.3, an engine that passed its test (except
Perplexity) can be imported on "AI → Providers" as a provider of the `ai` module (for writing and translation): the key
is copied, and the two sides are independent from then on (see "[AI](#ai)"). Make a key of its own for monitoring and
give it a spending limit at the engine.

Then in the CMS (Insights → Settings, admins only):

1. Under "Monitoring engines", open the engine, paste the key and save. Leave the model and the prices empty
   to use the built-in values (shown in grey in the fields).
2. Press the engine's own test button ("Test OpenAI" and the like). The test lists the engine's models and
   costs nothing; the engine is asked only once it has passed.
3. Under "Citation monitoring", pick the frequency (weekly, every two weeks, monthly), enter the **monthly
   cost limit** in US dollars and save. Without a limit monitoring does not run.
4. To count competitors, enter the competitor terms in the same card (one per line, at most 20). The brand
   terms are those of Settings → Site.
5. Open the question library (Insights → GEO → "Manage the question library"; editors can keep it too) and
   add the questions to monitor, at most 50. A question is sent as it is written, in the language it is
   written in.
6. Press "Monitor now" for a first run, or wait for the worker to run it by the frequency.

After that:

- The worker looks once a day (07:15 UTC) whether a run is due: once a full interval (7, 14 or 30 days) has
  passed since the last run, every active question is put to every engine that passed its test. The
  engines are asked side by side, one question at a time each. A run of 50 questions and four or five engines usually
  takes twenty to thirty minutes.
- **Costs are estimates**, computed from the token and search counts each engine reports and the prices on
  the settings page (Perplexity reports the cost of each call, which is used as it is). DeepSeek does not
  bill its web searches; what they find counts as input tokens. Its prices depend on the hour: the built-in
  ones are the peak-hour prices (Monday to Friday, 01:00–04:00 and 06:00–10:00 UTC), and other hours cost
  half, so the estimate is never too low: a scheduled run on a working day falls into the peak hours and the estimate
  is close, while at weekends, or for a manual run outside the peak hours, it is about twice the real cost. Models and prices
  change; the built-in model names and prices are those found on 2026-12-24, so check them against each
  engine's price list and correct them on the settings page. **The engines' invoices are what counts**, and
  they may differ from the estimate.
- **How the limit works**: before each question its highest expected cost is set aside (5 searches, 60,000
  input tokens and 4,096 output tokens — about US$0.02–0.09 a question at the built-in prices). If that no
  longer fits under the limit the question is not asked, the run is marked "stopped at the cost limit" and
  nothing more runs until the next calendar month (UTC) or until the limit is raised. The real cost is
  usually far below the reservation. Where a single answer costs more than was set aside, the real figure is
  counted, so the total can pass the limit by that difference.
- Failed questions: a refusal by the engine or a connection that fails costs nothing; a timeout counts the
  whole reservation (the engine may have billed it); an answer without usable content counts by the usage
  reported. A rate limit or an outage is tried once more after 5 seconds; after a rejected key, an empty
  balance or an unknown model the engine is left alone for the rest of the run. A run is never repeated
  automatically, so nothing is paid twice.
- A rough budget: with the built-in models the estimate for a question is less than US$0.01 at DeepSeek, about
  US$0.01 at OpenAI and about US$0.04 at Google Gemini. These three figures are estimates computed on 2026-12-27 from
  the usage the real APIs reported and the built-in prices, not invoices. Against the invoices: OpenAI billed about
  what was estimated; DeepSeek billed about half the estimate (the built-in prices are the peak-hour ones); the
  Gemini estimate prices every search (it usually searches three times for one question), while Google's usage page
  appears to count requests with search, in which case the real cost may be only about a third of it — its invoice
  had not arrived when the acceptance ended and was not checked. Anthropic and Perplexity were not tried, and by
  their price lists should be close to OpenAI. Twenty questions, OpenAI plus Gemini plus
  DeepSeek, once a week come to about US$5 a month; a limit of US$15 is a sensible start. The invoices are
  what counts.
- The server of the CMS has to reach port 443 of the engines you use: `api.openai.com`, `api.anthropic.com`,
  `api.perplexity.ai`, `generativelanguage.googleapis.com`, `api.deepseek.com`. Where it cannot (a server in
  mainland China usually reaches none of the first four; DeepSeek is a service from mainland China and is
  usually reachable there), the questions fail: the panel keeps showing what it has, and "Data source
  sync" in the system status warns. The CMS has no proxy setting of its own for these requests.
- "Data source sync" warns when the latest run failed or stopped at the limit, and when no run has finished
  for one interval and three days more. Without an engine that passed its test, or without a limit, the item
  is not listed.
- The text of the answers and their links are kept for 90 days, the verdicts and costs for 490. A deleted
  question's results keep counting in the trend.
- Google Gemini names its sources by redirect links of Google's (`vertexaisearch.cloud.google.com/…`), not
  by the page's own address, and puts the site's host name in the title of the link: the CMS judges by that
  host name which site is cited, and counts the most cited domains by it; the link still leads to the page.
- This is a trend indicator only: what an engine's API answers is not exactly what people see in its app, and
  the answer to one question differs from one asking to the next. The searches of Gemini and DeepSeek take no country; the
  other three are asked from the default country of the dashboard settings. DeepSeek cannot be made to search:
  its model decides for itself, and the pages it finds may lean towards Chinese sites.
- Keys are stored encrypted with `ENCRYPTION_KEY`, never shown again and not part of the exported
  configuration; the pages show their last four characters. After changing `ENCRYPTION_KEY`, or after
  rebuilding the instance from its configuration, paste and test them again. The frequency, the limit and
  the competitor terms are instance configuration and are exported with it.

## AI

AI writing and translation (the `ai` module, from 1.3) is an optional module: an instance installed
with 1.3 has it on, as its preset says; an instance upgraded from an earlier version has it off, and an admin switches
it on under "Settings → Modules" (see "[Upgrading from 1.2 to 1.3](#upgrading-from-12-to-13)"). A model provider is
then connected on "AI → Providers". How to use it — facts, prompts, writing, translation and their
limits — is in [Using AI writing and translation](../docs/ai.md). For a deployment, this is what matters:

- **Outbound connections.** The CMS calls the provider addresses you registered straight from the server (public
  HTTPS addresses only; the port is the one in the address, usually 443); both the `web` and the `worker` role make such
  calls. Where the server's network cannot reach an address, the connection test fails: choose a provider it can reach,
  or a compatible endpoint it can reach. The CMS has no proxy setting for these requests.
- **Content is sent to the provider.** Each call sends the prompt, the brand facts, the brief or the text to
  translate. Who receives it is the provider you chose: check that its data terms and its region meet your
  requirements first. Image and file data, accounts, inquiries and visitor data are never sent.
- **Cost.** The provider bills you by usage. The cost the CMS shows is an estimate, added up per UTC month; "AI →
  Usage" takes an optional monthly cost limit. It can differ from the provider's bill, which is what counts; give the
  key a spending limit at the provider as well.
- **Keys.** Stored encrypted with `ENCRYPTION_KEY`; they are not part of the instance configuration or its export.
  After changing `ENCRYPTION_KEY` the providers are still there: enter the key of each one again and test it. Only
  after rebuilding an instance from a configuration file do the providers have to be added again and tested. The monthly
  limit, the facts and the prompts are instance configuration and are exported.
- **Citation monitoring.** While the dashboards are on, a monitoring engine that passed its test (except
  Perplexity) can be imported as a provider on "AI → Providers": the key is copied, the two sides are independent from
  then on, and their cost and limits are counted apart. Importing takes the permissions to manage both AI and the
  dashboards (`ai.manage`, `insights.manage`).
- **System status** gains a check "AI providers" (while the module is on): it warns when the provider of a default
  model has not passed its test, when its latest call was refused, and when the limit of the month is reached.
- **Nothing is published automatically.** Whatever AI writes is a draft until someone who may publish marks it as
  reviewed.

## Cloudflare R2

Media files always live in the `uploads` volume; that copy stays the primary one. Cloudflare R2
adds a copy on Cloudflare: media delivered from R2's public domain, and the off-site copy of the
backups in a bucket of its own (see "Off-site backup"). Media → Storage settings (admins only)
connects, tests and mirrors to R2, switches the media origin and verifies both sides.

1. In the Cloudflare dashboard, create an R2 bucket for the media, e.g. `example-media`. Pick the
   EU or FedRAMP jurisdiction only if you need it; the CMS asks which one.
2. Connect a custom domain to the bucket (the bucket's settings, "Custom Domains"), e.g.
   `media.example.com`. The `r2.dev` subdomain is rate-limited and meant for development only.
3. Search engines may index the files on R2 like the rest of the site: there must be **no** rule in
   Cloudflare that sets `X-Robots-Tag: noindex` on that domain. Only when "Let search engines index the site" is off
   (SEO → Robots rules) add a response header transform rule for the domain that sets it. The CMS
   cannot set this header on R2; the connection test passes with a warning when the domain and
   the switch disagree. The `robots.txt` of this domain is not the CMS's either: to keep the
   AI crawlers you block for the site away from it, block them in Cloudflare too.
4. Create an R2 API token with the permission "Object Read & Write", limited to this bucket.
   Note its Access Key ID and Secret Access Key (the Secret is shown only once).
5. In the CMS, Media → Storage settings → Cloudflare R2: enter the Account ID (on the R2 overview
   page), the jurisdiction, the Access Key ID, the Secret, the bucket and the public domain
   (`https://media.example.com`), save, then click "Test connection". The test writes a small
   file below `_bluepax/connection-test/`, reads it back, fetches it from the public domain and
   deletes it, and shows the result of every step.

The Access Key ID and the Secret are stored encrypted with `ENCRYPTION_KEY` (keep that key with
your backups) and are not part of the instance configuration or its export. Every change of the
settings needs a new test; mirroring can only be turned on after a test of the current settings
that did not fail. The CMS needs outbound HTTPS to `<account id>.r2.cloudflarestorage.com`
(`<account id>.eu.…` or `<account id>.fedramp.…` for the other jurisdictions) and to the public
domain, which must resolve to public addresses.

### Mirroring

Once the test passed, click "Enable mirroring" on the same card:

- The worker copies the existing files (the backfill), new uploads and the derived files to R2 in
  the background; replacements and deletions follow. "Storage status" on the storage settings
  page shows files and space on both sides, what is pending or failed, the backfill progress and
  the failed items. The "Storage sync" check of the system status ("About" and the Management
  API) reports a pause, failures and a sync that stopped moving.
- Uploads still succeed while R2 is unavailable (the local copy is the primary one). The sync
  retries with growing delays for about 3 hours, then records the file as failed. Failed items
  are retried once a day (except when the local file is missing), or right away with "Retry
  failed items" under "Storage status".
- Objects on R2 carry `Cache-Control` from the cache lifetime; after a change the worker rewrites
  the headers of the existing objects. Copies Cloudflare's edge and browsers already hold keep
  the old lifetime: to have the edge use the new headers now, purge the domain's cache on
  Cloudflare (Caching → Configuration → Purge Cache); browsers keep theirs until it runs out.
  SVG files carry `Content-Disposition: attachment`, so
  opening an SVG address on R2 downloads it instead of showing it; uploads also lose scripts,
  event handlers and external references. Optionally add another response header transform rule
  for the R2 domain that sets
  `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox`
  when the URI path ends in `.svg`, as the local file route does.
- While mirroring is on, the R2 settings cannot be removed and the Account ID, jurisdiction and
  bucket cannot change. A new Access Key ID, Secret or public domain pauses the sync until a new
  test passes (the public domain cannot change at all while R2 is the media origin). To switch buckets, disable mirroring, change and test the settings, then enable it
  again: every file is uploaded to the new bucket, and the old one is yours to clean up.
- Disabling mirroring deletes nothing on R2 and keeps the sync records; enabling it again with the
  same bucket only uploads what changed meanwhile.
- An exported instance configuration says `storage.mode: mirror` (and `storage.origin: r2` while
  R2 is the media origin). A new instance set up from it still starts with `local` for both: the
  R2 credentials are not in the configuration, so connect R2 again there.

### Media origin

The "Media origin" card decides where the media URLs of the Delivery API point: this server
(`https://<cms>/uploads/…`, the default) or R2's public domain.

- R2 can become the origin once mirroring is on, not paused and its backfill is complete. Run a
  full verification first (below) if you want to be sure R2 has every file intact; failed items
  do not stop the switch.
- With R2 as the origin, each file whose copy on R2 is synced gets its R2 URL; a file still
  pending or failed (e.g. uploaded while the sync was paused) keeps its local URL until it is on
  R2. SVG files always keep their local URL: this server serves them with a restrictive
  Content-Security-Policy. The admin always shows local URLs.
- Every switch sends the `media.origin_changed` webhook (`allPaths: true`) so the frontend
  refreshes everything, and is recorded in the audit log. `GET /site` returns `mediaOrigin`: the
  current origin with `localBaseUrl` and `r2BaseUrl`. A frontend's Content-Security-Policy has to
  allow both, since files not on R2 yet come from this server; the example frontend does so.
- Switching back to this server is always possible. Disabling mirroring switches back as well.
  To change the public domain, switch back first; a new Access Key ID or Secret only pauses the
  sync, and the synced files are still served from R2.

### Full verification

"Full verification" under "Storage status" compares every file in the `uploads` volume with its
copy on R2, as a worker job with its progress on the page:

- It lists the bucket, then reads each local file (size and SHA-256) and checks the size and the
  `x-amz-meta-sha256` of its copy on R2.
- A copy on R2 that is missing or different is handed back to the mirror and uploaded again. A
  local file that is missing or damaged is fetched back from R2, checked against its SHA-256
  before and after writing. A file bad on both sides is listed with its media item: replace or
  delete it. The system status warns (`verify_unrecoverable`) until a later run finds none.
- Objects on R2 the library does not know (an older bucket's files, uploads by hand) are counted
  and the first 50 listed; nothing is deleted on R2.
- It needs mirroring on and not paused; one run at a time. A run that makes no progress for 10
  minutes (e.g. the worker stopped) counts as interrupted and a new one can start; a run stops
  after 4 hours. The last 20 runs are kept.

### Frontend origin check

"Frontend origin check" on Storage settings shows where the frontend's media really come from. A
worker job reads frontend pages, takes the media addresses from them and sends each a `HEAD`:

- By default it reads the home page of every content language and the 5 most recently published
  or updated pages and posts (at most 10 pages); you can list up to 20 addresses or paths of your
  own, on the origin of the frontend base URL. It follows up to 3 redirects on that origin and
  reads up to 2 MB of each page; nothing on the page is run or loaded.
- Media are images, sources, video, audio, icons and share images (`og:image`, `twitter:image`)
  wherever they point, plus any link or JSON-LD value that starts with this server's
  `/uploads/` or R2's public domain. At most 500 addresses are checked per run.
- Each address on this server or on R2 is compared with the end the APIs give for that file now
  (with R2 as the origin: R2 for synced files, this server for SVGs and files not synced yet).
  "Differ from the settings" means the frontend uses the other end, e.g. a cached URL from before a
  switch. "Gone" is a file the library no longer has. "Unreachable" is any answer but 2xx
  (redirects included), a timeout or a refused connection.
- Addresses on other domains are listed but not judged. When the frontend or a CDN proxies this
  server's files, their answers carry `X-BluePax-Origin: local` and count as "this server (via a
  proxy)".
- The report keeps some response headers of each address (such as `server`, `cache-control` and
  `cf-cache-status`). Cloudflare answers every `HEAD` with `cf-cache-status: DYNAMIC`, even for a
  file its edge has cached (a `GET` shows `HIT`): the header tells that the address goes through
  Cloudflare, not whether it was a cache hit.
- Requests go out with the same protections as webhooks. If the frontend, the CMS or R2 is on this
  machine or a private network (typical for testing), turn on "Allow private addresses" on the
  Webhook card under Integration & API.
- One check at a time, started by hand or by the Management API (`POST /api/manage/v1/storage/check`,
  scope `storage:check`; the result at `GET /api/manage/v1/storage/checks/{id}`). It does not run
  on a schedule: call the API from a cron job if you want one. The last 20 checks are kept, each
  with a full report.
- The "Frontend origin check" item of the system status warns when the latest check found addresses that
  differ, are unreachable or gone, or when it could not read any page. After switching the media
  origin the older result no longer counts: check again once the frontend has refreshed.

## Roles and a separate worker

`BLUEPAX_ROLES` decides what a process runs: `web,worker` (default) serves everything from one
container. Under load, start a second container from the same image with `BLUEPAX_ROLES=worker`
and set the first one to `web`; the jobs then run apart from the web traffic. Both must mount the
same `uploads` and `backups` volumes (the worker makes the derived images and writes the backup
files, the web role serves them), so they run on the same host. A worker-only container answers
only `/api/health` (everything else is 404).

Put a file `docker-compose.worker.yml` next to `docker-compose.yml`:

```yaml
services:
  cms:
    environment:
      BLUEPAX_ROLES: web
  worker:
    extends:
      file: docker-compose.yml
      service: cms
    container_name: ${BLUEPAX_CONTAINER_NAME:-bluepax-cms}-worker
    environment:
      BLUEPAX_ROLES: worker
    networks: !override
      - default
```

Add the line `COMPOSE_FILE=docker-compose.yml:docker-compose.worker.yml` to `.env` and run
`docker compose up -d`. The worker is not on the gateway's network; `docker compose logs worker`
shows its log. When you restore a backup in place, stop both: `docker compose stop cms worker`.

**Run only one container with the `web` role.** Several `web` containers can technically run at
the same time, as they share the database and the volumes. It is not recommended, and this guide
has no steps for it:

- Rate limits and concurrency limits are counted in the memory of each process, so the limit of
  the whole instance becomes up to the configured one times the number of `web` containers. This
  holds for logins, password resets, the Delivery API, the Management API (its 2 searches at once
  included), the Event API and inquiry submissions. Account lockout is stored in the database and
  is not affected.
- The gateway has to be set up to spread requests over the containers; the example in
  `deploy/gateway/` forwards to one.
- Several `web` containers running together have not been through an acceptance test.

Under more load, first move the worker into its own container, then raise
`BLUEPAX_IMAGE_CONCURRENCY`. The `worker` role may have several containers: each job is taken by
only one of them.

The worker makes the derived images of uploads in the background: AVIF and WebP about 480, 960
and 1600 pixels wide, the 1200×630 OG image and the site icons. Until they are ready the admin
shows "Processing" and the APIs return the original only. `BLUEPAX_IMAGE_CONCURRENCY` (default 2)
sets how many images each worker process works on at once; every one takes about a CPU core and
some hundred MB of memory for large photos. Above 4 also raise `UV_THREADPOOL_SIZE`, which
defaults to 4. Both take effect after a restart. Without any running worker new images stay
pending, and System status reports that no worker is running.

## Health and version

`GET /api/health` needs no login and returns the status, version, build number, build time and
commit, the same as the admin's About page. The image's health check calls it.

```bash
curl -s https://cms.example.com/api/health
```

To ask the container itself, around the gateway (before the gateway is up, or to tell which side a
problem is on), run this in the CMS's folder:

```bash
docker compose exec cms wget -qO- http://127.0.0.1:3001/api/health
```

If the container is healthy and the public URL is not (a 502, say), the problem is on the gateway's
side: check that both containers are on the same network and that the rule names the right
container.

## Building the image

From the repository root:

```bash
docker build -f deploy/Dockerfile -t bluepax-cms:local \
  --build-arg BLUEPAX_BUILD="$(git rev-list --count --first-parent HEAD)" \
  --build-arg BLUEPAX_COMMIT="$(git rev-parse HEAD)" .
```

Then set `BLUEPAX_IMAGE=bluepax-cms:local`. Published images: `X.Y.Z`, `X.Y`, `X` and `latest`
for releases, `X.0.0-beta.N` and `beta` for betas, and `edge` for every merge into dev that
passed CI (not for pushes that change documents only).
