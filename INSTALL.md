# Installing & Deploying Entry

This guide covers installing, configuring, updating, backing up, and running **Entry** on a local **macOS** or **Linux** machine.

---

## Prerequisites

- **Node.js ≥ 22.5** (required for built-in `node:sqlite`)
- **git**
- *(Optional, for local offline Receipt OCR)* **Tesseract** and **Poppler**:
  - **macOS:** `brew install tesseract poppler`
  - **Ubuntu / Debian:** `sudo apt install tesseract-ocr poppler-utils`

---

## Option 1: One-Command Installer (Recommended)

Run the automated installer script to clone (or update) Entry, install dependencies, configure `.env`, and register the auto-starting background service (`launchd` on macOS, `systemd` on Linux):

```bash
curl -fsSL https://raw.githubusercontent.com/chrissherlock/entry/main/scripts/install-entry.sh | bash
```

### Installer Options

If you clone the repo first (or download `scripts/install-entry.sh`), you can customize the install:

```bash
# Default install into ~/entry on http://localhost:3000
./scripts/install-entry.sh

# Allow other devices on your home Wi-Fi/LAN to connect
./scripts/install-entry.sh --port 3000 --lan

# Custom install path and separate data directory
./scripts/install-entry.sh --dir ~/apps/entry --data-dir ~/Documents/entry-data

# Linux system-wide systemd service (starts on boot for all users)
sudo ./scripts/install-entry.sh --system

# Skip installing optional OCR packages
./scripts/install-entry.sh --no-ocr
```

---

## Option 2: Manual Installation

1. **Clone the repository and install dependencies:**
   ```bash
   git clone https://github.com/chrissherlock/entry.git ~/entry
   cd ~/entry
   npm install
   ```

2. **(Optional) Configure `.env`:**
   ```bash
   cp deploy/entry.env.example .env
   ```
   Edit `.env` as needed:
   - `PORT=3000` — HTTP port
   - `HOST=127.0.0.1` — localhost only (or `0.0.0.0` for LAN access)
   - `DATA_DIR=/path/to/entry-data` — optional custom directory for `catalog.db` and `systems/`

3. **Run in the foreground (testing/development):**
   ```bash
   npm start        # production mode
   npm run dev      # watch mode (auto-restarts on backend edits)
   ```

4. **Install as an auto-starting background service:**
   - **macOS (`launchd` LaunchAgent):**
     ```bash
     ./scripts/install-service.sh
     ```
   - **Linux (user `systemd` service):**
     ```bash
     ./scripts/install-service.sh
     loginctl enable-linger "$USER"   # optional: start at boot before login
     ```
   - **Linux (system-wide `systemd` service):**
     ```bash
     sudo ./scripts/install-service.sh --system
     ```

---

## First Login & Security

Open **`http://localhost:3000`** in your browser:

1. **Catalog / System Administration:**
   - Select **System Administration Only (Catalog Admin)** on the login screen.
   - Default credentials on a brand-new installation: username `admin`, password `admin`.
   - Open the **Catalog Administrators** tab and change the default password immediately.
   - Use **Bookkeeping Systems → + New System** to create separate SQLite databases for each business (with its own initial System Administrator username and password).
2. **Bookkeeping System Login:**
   - Select a bookkeeping system from the dropdown on the login screen and sign in with that system's user credentials.
   - On the default starter system (`Default`), initial credentials are `admin` / `admin` — change this password immediately under **My Settings → Change Password**.

---

## Managing the Service

```bash
./scripts/start-entry.sh status          # Check if Entry is running and show PID/URL
./scripts/start-entry.sh restart         # Gracefully restart Entry (service or port process)
./scripts/start-entry.sh stop            # Stop Entry gracefully
./scripts/install-service.sh --status    # Detailed launchd / systemd service status
./scripts/install-service.sh --restart   # Restart the installed launchd / systemd service
./scripts/install-service.sh --uninstall # Stop and remove the startup service
```

---

## Updating Entry

For hosting entirely on Cloudflare, see [Deploying to Workers](deploy/WORKER.md).
For a Docker deployment on your own server with a Cloudflare HTTPS hostname,
see [Deploying through Cloudflare Tunnel](deploy/CLOUDFLARE.md).

Re-run the installer script, or pull manually:

```bash
cd ~/entry
git pull --ff-only origin main
npm install
./scripts/start-entry.sh restart
```

---

## Data Layout & Backups

All persistent data lives inside `data/` (or your custom `DATA_DIR`):

```text
data/
├── catalog.db                  # Catalog admins, global defaults & system registry
└── systems/
    ├── default.db              # Standalone SQLite DB for "Default"
    ├── default/attachments/    # Receipts & PDFs for "Default"
    ├── <slug>.db               # Standalone SQLite DB for each additional system
    └── <slug>/attachments/     # Receipts & PDFs for that system
```

- **One-Click Per-System Backup:** Sign into **System Administration Only (Catalog Admin)** (`/systems`) and click **Backup (.zip)** next to any system. This downloads a portable `.zip` archive containing a consistent SQLite snapshot (`<slug>.db`), its `attachments/` folder, and `manifest.json`.
- **Full Server Backup:** Stop Entry (or back up via Time Machine / rsync) and copy the entire `data/` directory.
