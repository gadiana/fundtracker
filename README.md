# Student Organization Fund Tracker

A web app for a student organization to collect fees, track fund balances, handle fund requests and receipts, and let students check their payment status by QR code.

## Features

- Student records, with CSV import and self-enrollment links
- Fee collection with digital receipts and a QR status page
- Fund balances and a full money history per fund
- Fund requests (cash advance or reimbursement), approvals, cash release and liquidation receipts
- Other income (donations, sponsorships, fundraising sales, school subsidies) with a payer and receipt; who sees it is a position permission, and a record can be marked confidential
- Cash box, bank and GCash accounts: transfers, cash counts, and a check that the accounts match the funds
- Email and in-app notifications
- Dashboard and printable reports (PDF, CSV)
- Each academic year kept separate

## Tech stack

- **Web:** React, Vite, Tailwind CSS
- **API:** Node.js, Express, Prisma
- **Database:** PostgreSQL

## Setup

Requires **Node.js 22+** and **PostgreSQL 16**.

1. Install dependencies:
   ```bash
   npm install
   ```
2. In `apps/api/.env`, set your PostgreSQL password.
3. Create the tables and sample data:
   ```bash
   npm run db:migrate
   npm run db:seed
   ```
   After the adviser has signed up (step 6), `npm run db:sample` adds sample payments and fund requests.
4. Put your organization's name in `apps/api/src/branding.ts`, and its logo (optional) in `apps/api/branding/`.
5. Start the app:
   ```bash
   npm run dev
   ```
6. Open http://localhost:5173 and sign up. The first account becomes the **adviser** and sets up the academic year. Officers sign up after that and wait for the adviser's approval.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Run the app |
| `npm test` | Run the tests |
| `npm run build` | Build for production |
| `npm start` | Run the production build |

## Deploying on a Windows PC with a Cloudflare tunnel

The app runs on the PC and a Cloudflare tunnel gives it a public https link. Nothing has to be opened in the firewall or the router. The PC needs **Node.js 22+** and **PostgreSQL**; the script offers to install `cloudflared` if it is missing.

1. Clone the repository into its own folder (not the one you develop in):
   ```powershell
   git clone https://github.com/gadiana/fundtracker.git C:\FundTracker
   ```
2. Run the deploy script (or double-click `scripts\deploy-tunnel.cmd`):
   ```powershell
   C:\FundTracker\scripts\deploy-tunnel.cmd
   ```
   The first run asks for the PostgreSQL connection and writes `apps/api/.env`. Each run gets the latest code, updates the database, builds, starts the tunnel and the app, then shows the page's link, copies it to the clipboard and saves it in `C:\FundTrackerData\link.txt`.
3. Keep the window open. Ctrl+C stops the app; the tunnel keeps its link for the next run.

| Command | What it does |
|---|---|
| `deploy-tunnel.cmd` | Deploy or update, and run |
| `deploy-tunnel.cmd -Link` | Show the link again, and whether it works |
| `deploy-tunnel.cmd -Stop` | Close the tunnel and stop the app |
| `deploy-tunnel.cmd -TunnelToken <token> -PublicUrl https://funds.example.org` | Use a Cloudflare named tunnel: a fixed address on your own domain (remembered for later runs; `-QuickTunnel` goes back) |

The default quick tunnel needs no account, but its link changes when the tunnel closes or the PC restarts, and Cloudflare sometimes refuses new quick tunnels for a while. A named tunnel avoids both. Emails are sent once the `SMTP_` settings in `apps/api/.env` are filled in.

## Deploying on Vercel

The web app is served as static files and the API runs as a Vercel Function (`api/index.mjs`, built from `apps/api/src/vercel.ts`). The database is Neon (PostgreSQL) and uploaded files go to a private Vercel Blob store. `vercel.json` holds the build, routes and headers.

1. On vercel.com, import the repository as a new project (no settings to change).
2. In the project's **Storage** tab, add a **Neon** database and a **Blob** store and connect both to the project. They add `DATABASE_URL`, `DATABASE_URL_UNPOOLED` and `BLOB_READ_WRITE_TOKEN`.
3. Under **Settings → Environment Variables**, add `JWT_SECRET` (a random value of at least 32 characters), `CRON_SECRET` (any random value) and, for email, the `SMTP_` settings and `MAIL_FROM`.
4. Deploy. Each deployment applies the database migrations first. Open the site and sign up: the first account becomes the adviser.

To add the sample data (as `npm run db:seed` and `npm run db:sample` do locally), set `SEED_SAMPLE_DATA` to `true` and redeploy; remove it afterwards. It is safe to run more than once. The sample payments and fund requests are only added once the adviser has signed up, and only to an academic year with no payments yet.

On Vercel, `WEB_URL` defaults to the project's production address and `TRUST_PROXY` is on. Uploads go from the browser straight to the Blob store (Vercel limits requests to 4.5 MB) and the API then checks and records them. Failed emails are retried after requests, and once a day by a scheduled call.
