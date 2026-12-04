# Student Organization Fund Tracker

A web app for a student organization to collect fees, track fund balances, handle fund requests and receipts, and let students check their payment status by QR code.

## Features

- Student records, with CSV import and self-enrollment links
- Fee collection with digital receipts and a QR status page
- Fund balances and a full money history per fund
- Fund requests, approvals and liquidation receipts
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
   git clone https://github.com/gadiana/fundtracker.git C:FundTracker
   ```
2. Run the deploy script (or double-click `scriptsdeploy-tunnel.cmd`):
   ```powershell
   C:FundTrackerscriptsdeploy-tunnel.cmd
   ```
   The first run asks for the PostgreSQL connection and writes `apps/api/.env`. Each run gets the latest code, updates the database, builds, starts the tunnel and the app, then shows the page's link, copies it to the clipboard and saves it in `C:FundTrackerDatalink.txt`.
3. Keep the window open. Ctrl+C stops the app; the tunnel keeps its link for the next run.

| Command | What it does |
|---|---|
| `deploy-tunnel.cmd` | Deploy or update, and run |
| `deploy-tunnel.cmd -Link` | Show the link again, and whether it works |
| `deploy-tunnel.cmd -Stop` | Close the tunnel and stop the app |
| `deploy-tunnel.cmd -TunnelToken <token> -PublicUrl https://funds.example.org` | Use a Cloudflare named tunnel: a fixed address on your own domain (remembered for later runs; `-QuickTunnel` goes back) |

The default quick tunnel needs no account, but its link changes when the tunnel closes or the PC restarts, and Cloudflare sometimes refuses new quick tunnels for a while. A named tunnel avoids both. Emails are sent once the `SMTP_` settings in `apps/api/.env` are filled in.
