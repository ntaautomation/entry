# Entry — Local Double-Entry Bookkeeping

**Entry** is a calm, self-hosted, double-entry bookkeeping web application built with Node.js, Express, and built-in SQLite (`node:sqlite`). It is designed to be approachable enough for a first-time entrepreneur learning accountancy from scratch while providing real, GAAP-compliant bookkeeping controls for running a growing Australian or international business.

---

## Key Features

- **Database-Per-System Isolation (`data/systems/<slug>.db`):** Every bookkeeping system lives in its own standalone SQLite database with its own users, roles, audit trail, Chart of Accounts, and isolated `attachments/` folder.
- **Dedicated Catalog Administrator (`/systems`):** A separate Catalog Administrator (`data/catalog.db`) creates, archives, restores, backs up (one-click `.zip` bundling `.db` + `attachments/` + `manifest.json`), and deletes bookkeeping systems without mixing credentials with individual business users.
- **Full Double-Entry Accounting Engine:**
  - Quick everyday modes (**Expense**, **Income**, **Transfer**) and multi-line **General Journal** entries with integer-cent math and immutable void/reversing entries.
  - Hierarchical **Chart of Accounts** with sub-account roll-ups, contra-accounts, cash-flow buckets, archiving, and Cost Center / Project tags.
  - Local **Receipt Attachments & Offline OCR** (images and PDFs).
- **GAAP Financial Statements, Tax Returns & Budgeting:**
  - Classified **Balance Sheet**, **Income Statement (P&L)**, **Indirect Cash Flow Statement**, **Statement of Equity**, **As-Of Trial Balance**, and **Tax / BAS Return** with account drill-down registers, CSV export, and Print/PDF.
  - **12-Month Budgets** with Variance Analysis and copy-from-prior-year.
- **International Indirect Tax Engine (Australian GST / ATO BAS & Multi-Jurisdiction):**
  - Built-in country presets for **Australia (10% GST + ATO BAS boxes `G1`/`G10`/`G11`/`1A`/`1B`/`W1`/`W2`/`NET`)**, **New Zealand (15% GST)**, **United Kingdom (20%/5%/0% VAT + HMRC Boxes 1–7)**, **European Union (VAT)**, **Canada (GST/HST)**, **United States (non-recoverable Sales Tax)**, and **Custom** tax codes.
  - Auto-provisions `2200 Tax Collected` and `2210 Tax Paid (Clearing)` accounts, supports Tax-Inclusive & Tax-Exclusive entry with exact integer-cent math, and posts one-click **Tax / BAS Settlement** entries.
- **Month-End, Sub-Ledgers & Operations:**
  - **Bank, PayPal & Credit Card Reconciliation** with bank CSV, PayPal activity CSV (Net), and OFX/QFX import; selectable date order, currency validation, and skipped-row details.
  - **Recurring & Formula Templates**, **Adjusting Entries** (zero-cash guardrail), and **Auto-Reversing Accruals**.
  - **Monthly Fiscal Periods** (`OPEN` / `SOFT_CLOSED` / `CLOSED`) with closing checklist and automated **Year-End Close**.
  - **Accounts Payable (AP):** Vendors, Purchase Orders, Vendor Bills, Bill Payments, AP Aging.
  - **Accounts Receivable (AR):** Customers, Invoices, Payments, Credit Memos, AR Aging, Bad Debt Allowance, Customer Statements.
  - **Fixed Assets & Schedules:** Straight-line depreciation (Land never depreciated), Disposals, Prepaid & Deferred schedules.
  - **Optional Enterprise Modules:** 4-Eyes Approvals, Perpetual Inventory & COGS (FIFO / Weighted-Average), Payroll Register & CSV import, and Role-Based Access Control (including `Business Owner` role).
- **Built-In Learning Tools:**
  - **Offline HTML User Manual (`/manual`):** Accessible via the `?` button in Entry, teaching accountancy from scratch as *flows of value* (`Source [Credit] → Destination [Debit]`).
  - **Split-Screen Interactive Tutorial (`/tutorial`):** Accessible from the login screen — walks through Australian business setup and 12 chronological months of **Mazo Resells (Year 1)** with **Auto-Post**, **Try It Yourself** validation, account highlighting, and **End-of-Quarter Quiz Checkpoints**.

---

## Quick Start

Install and start Entry as a local background service on macOS or Linux in one command:

```bash
curl -fsSL https://raw.githubusercontent.com/chrissherlock/entry/main/scripts/install-entry.sh | bash
```

Then open **`http://localhost:3000`** in your browser.

For manual installation, LAN configuration, custom data directories, service management, and backups, see **[INSTALL.md](INSTALL.md)**.

For a permanent website hosted entirely on Cloudflare, see
[Cloudflare Workers deployment](deploy/WORKER.md). This target includes durable
database/receipt storage and needs no local server or tunnel.

---

## Tech Stack

- **Runtime:** Node.js ≥ 22.5 (built-in `node:sqlite`, zero native compilation)
- **Server:** Express 5
- **Frontend:** Vanilla HTML, CSS, and ES Modules (100% offline-capable, zero frontend build step)
- **Storage:** SQLite in WAL mode (`data/catalog.db` + `data/systems/<slug>.db`)

---

## Running Tests

```bash
npm test
```

---

## License

Licensed under the **MIT License** — see [LICENSE.md](LICENSE.md).
