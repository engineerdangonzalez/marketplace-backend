# Marketplace Backend

HTTP API for the [Marketplace web app](https://github.com/engineerdangonzalez/marketplace). This service owns the SQLite catalog and applies schema migrations at startup.

## Run locally on a new Windows computer

If both repositories are on the same computer, run `npm.cmd run start:local` from the Marketplace web app folder. The [local launcher](https://github.com/engineerdangonzalez/marketplace#start-both-projects-with-one-command) generates a token and starts both servers. Use the steps below to run the backend separately.

1. Install Git and Node.js 24 or later. Open PowerShell and clone the backend.

   ```powershell
   git clone https://github.com/engineerdangonzalez/marketplace-backend.git
   Set-Location marketplace-backend
   ```

2. Generate a 64-character token once and save it privately.

   ```powershell
   node -p "require('node:crypto').randomBytes(32).toString('hex')"
   ```

3. Replace `YOUR_TOKEN` with the generated token and start the backend in that same PowerShell window. This repository has no npm dependencies to install.

   ```powershell
   $env:MARKET_SERVER_TOKEN = 'YOUR_TOKEN'
   npm.cmd start
   ```

   The backend listens on `http://127.0.0.1:4180`. Leave the window open. Press Ctrl+C to stop it. Reuse the saved token if you start it from a new window.

4. Follow the [Marketplace web setup](https://github.com/engineerdangonzalez/marketplace#run-locally-on-a-new-windows-computer) to start the frontend in a second window using the exact same token.

## Database location and backups

On Windows, the default path is `%APPDATA%\marketplace-lookup\products.sqlite`. On other systems, it is `~/.marketplace/products.sqlite`. On startup, the backend creates missing directories and initializes an empty catalog if the database is missing. For an existing database, startup applies pending migrations and preserves the records.

Set `MARKET_DB_PATH` to an absolute path to choose another file. In production, use persistent storage and back up the database while the server is stopped. To reuse a catalog from an older installation, close that installation and back up its database before starting this backend against it.

New catalogs include the default brand and category, the preloaded Truper-group brands and categories, and the same unit choices in the web app (BOLSA, PIEZA, KILO, LITRO, CAJA, METRO). Products start empty.

## Host for multiple browsers

Run one backend and one web server for a shared catalog. Keep the backend on loopback when the web server runs on the same host. Follow the [web hosting setup](https://github.com/engineerdangonzalez/marketplace#host-for-multiple-browsers) to give browsers remote access. If the two services run on separate hosts, configure `MARKET_BIND_HOST`, `MARKET_SERVER_URL`, and firewall access for the web server. For HTTPS between the services, set `MARKET_TLS_CERT` and `MARKET_TLS_KEY` to PEM files on the backend host.

## API

Send JSON to `POST /api/v1/catalog` with `Authorization: Bearer <token>`. The JSON body has `operation` and `args` fields. Successful requests return a `result` field. Product edits require the revision returned by the product lookup.
