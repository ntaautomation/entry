# Entry on Cloudflare Workers

This target runs the app entirely on Cloudflare at a permanent `workers.dev` address
or custom domain. It does not need Docker, a tunnel, or a computer left running.
The normal local Node.js installation remains supported.

## Deploy

Use Node.js 22.5 or newer and a Cloudflare account with Workers and SQLite-backed
Durable Objects available.

```bash
npm ci
npx wrangler login
npm run deploy:worker
npx wrangler secret put ENTRY_BOOTSTRAP_PASSWORD
```

At the secret prompt, enter a unique password of at least 16 characters. Until this
secret is configured, a new installation refuses to initialise its default admin
accounts. The first API request creates the initial catalog and Default system and
replaces their default passwords before persisting them. Username is `admin` in
both login modes. Change the two passwords separately after signing in.

The bootstrap secret only replaces accounts still marked as having default
passwords; deploying again does not reset custom passwords. New or restored systems
also have default credentials replaced before their creation is committed.

Wrangler prints the permanent URL after deployment. Static pages are served by
Workers Static Assets; `/api/*` routes execute inside the durable backend. No
Cloudflare account ID or production secret is committed in this repository.

## Local Worker development

Create an ignored `.dev.vars` file containing `ENTRY_BOOTSTRAP_PASSWORD=<your test
password>` and run `npm run dev:worker`. Local durable state lives under the ignored
`.wrangler/` directory and survives dev-server restarts. Local Node's `.env` and the
production Worker secret are separate configurations.

## Storage and transaction model

The bookkeeping engine uses synchronous SQLite calls and explicit transactions.
The Worker adapter preserves that engine using `sql.js` (SQLite WebAssembly).
Databases remain standard SQLite files, so existing per-system backup ZIPs remain
portable between the Worker and the local installation.

A SQLite-backed Durable Object stores file metadata and 64 KiB binary chunks for
database images and receipt attachments. Reads load files lazily. Each HTTP request
has an overlay for pending file writes; requests are serialised. After the engine
finishes, changed SQLite images and receipt changes are committed in one durable
storage transaction **before** the HTTP response is returned. Failed durable commits
discard the in-memory state and the next request reloads the last committed version.
The SQLite engine itself retains its normal transaction rollback and foreign-key
checks. No bookkeeping data relies on Worker memory or its temporary filesystem.

Keep the `ENTRY_STORE` binding, Durable Object class/migration history, and
`installation-v1` object name unchanged across deployments. These identify existing
storage. Redeploying code or closing your computer does not delete that storage.

This implementation is intended for small installations. Each SQLite database is
limited to 24 MiB to stay within Worker memory limits; it rejects an oversized
snapshot rather than truncating it. Web request bodies are limited to 20 MiB.
Large installations should use a native Durable Object SQL/D1 backend rather than
increasing these limits. Offline OCR executables cannot run on Workers; receipt
attachments and manual entry remain available.

## Backups and moving existing books

Use Catalog Admin's Backup ZIP and Restore workflows. Export the current system
before changing deployment/storage identifiers, and keep backups outside Cloudflare
as well. Deploying the code does not automatically upload your local databases.
To migrate, download each business's backup from the existing installation and
restore it into the Worker. Restoring a business preserves its users and passwords;
Catalog Administrator accounts are managed separately.

## Validation

`npm test` includes tests for atomic persistence failures, database reopen and
rollback, portable SQLite exports, foreign keys after export, and chunked receipt
storage. Runtime validation should additionally cover login, statement import,
posting/reimport, receipt upload/download, a complete dev-server restart, and a
backup ZIP restored both in the Worker and in native SQLite.
