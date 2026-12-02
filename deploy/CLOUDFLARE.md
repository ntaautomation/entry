# Entry on the web with Cloudflare

For hosting entirely on Cloudflare without an always-on origin server, use the
[Cloudflare Worker deployment](WORKER.md). The following Docker/Tunnel option is an
alternative for running the native Node.js server on your own hardware.

Entry is a Node.js server with a persistent SQLite database per bookkeeping system
and local receipt attachments. The deployment below runs that server on an always-on
Linux host and publishes it through Cloudflare Tunnel with HTTPS. The application
and its data remain on that host. A tunnel on a laptop also works, but becomes
unavailable when the laptop sleeps.

## Deploy to an always-on server

Prerequisites: a Linux server with Docker and Docker Compose, outbound connectivity,
a Cloudflare account, and a domain on Cloudflare. No inbound application port needs
to be opened. See the [official tunnel setup guide](https://developers.cloudflare.com/tunnel/get-started/).

1. Clone the fork/branch you intend to deploy, then enter the checkout directory.
2. Run `bash scripts/prepare-web.sh`. This creates an ignored initial password at
   `.secrets/entry-admin-password`. Read it locally and store it in your password
   manager. It is used for both the initial Catalog Admin and initial Default system
   `admin` accounts. Existing custom passwords are preserved.
3. Copy `deploy/cloudflare.env.example` to `.env` on the server.
4. In the Cloudflare dashboard, create a tunnel and add a published application route
   for your desired hostname, for example `accounts.example.com`. Set its service URL
   to **`http://entry:3000`** (the application container's address).
5. Put the tunnel connector token into `CLOUDFLARE_TUNNEL_TOKEN` in the server's `.env`.
   Keep that file private (`chmod 600 .env`) and out of Git. Do not paste tokens into
   issue reports, screenshots, or review descriptions.
6. Run `docker compose --profile cloudflare up -d --build`.
7. Check `docker compose ps` and `docker compose logs --tail=50 cloudflared`. Open
   the HTTPS hostname and sign in. Change the two initial admin passwords separately
   from Catalog Administrators and My Settings.

The image refuses web startup while enabled accounts still have default passwords,
unless bootstrap supplies a replacement of at least 16 characters. It runs as an
unprivileged user. Only loopback port 3000 is published on the host. In addition to
Entry's login, configure a Cloudflare Access policy for the people who should access
your bookkeeping installation. This is especially useful for restricting the login
page itself to your organisation.

For local container testing without the tunnel, use `docker compose up -d --build`.
If the existing local Entry service already uses port 3000, run
`ENTRY_WEB_PORT=3001 docker compose up -d --build` and open `http://localhost:3001`.
Optional local OCR executables are not included in this image.

## Persistent data and moving an existing installation

The `entry-data` named volume contains all catalog and business databases and receipt
attachments under `/app/data`. Rebuilding the image or recreating containers retains
this volume. **Do not run `docker compose down -v` unless you intend to delete it.**

A new deployment starts with new books. Existing local books are not automatically
uploaded. Use Catalog Admin's per-system Backup ZIP / Restore workflow to migrate a
business, then verify balances, users, and attachments. Store backups outside the
server. Stop Entry before copying the raw volume so SQLite WAL files are consistent.

To update, pull the reviewed branch and run the same Compose command again. Keep
the same project directory/name so Compose reuses its existing named volume.

## Use the existing Mac installation instead

Create a tunnel and configure its published application service as
`http://127.0.0.1:3000`. Change the catalog and business default passwords before
enabling the route. Run the connector with a protected token file:

```bash
cloudflared tunnel --no-autoupdate run --token-file /absolute/private/path/entry-tunnel-token
```

The Mac and both processes must stay running. Install the connector as a system
service using Cloudflare's OS instructions when a permanent hostname is configured.

## Temporary preview only

After changing all default passwords, a temporary preview can be started with:

```bash
cloudflared tunnel --url http://127.0.0.1:3000
```

The random `trycloudflare.com` URL changes after restart and only works while the
connector and this Mac are online. Quick Tunnels are for development and have no
uptime guarantee; use a named tunnel for production. See
[Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/).
