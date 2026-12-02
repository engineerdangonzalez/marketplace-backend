# Marketplace Backend

Standalone HTTP API for the Marketplace desktop app. SQLite lives on the host. A desktop client must support shared-catalog mode to connect.

## Windows setup


The desktop app runs in local mode by default. In shared mode, all configured computers use the same SQLite catalog through the server. Scanner input and document parsing still run on each computer.

1. On the host computer, close the local desktop app. Find its existing `products.sqlite` in the Electron data folder under `%APPDATA%` (typically `marketplace-lookup`). Back up the database while the app is closed. Keep the database on the host's local drive.
2. On that host, run the following from the project folder using Node.js 24 or later. Use the actual path to the database and the host's private LAN IP. Save the generated token in a password manager and reuse it on the host and client computers.

   ```powershell
   $env:MARKET_DB_PATH = Join-Path $env:APPDATA 'marketplace-lookup\products.sqlite'
   $env:MARKET_BIND_HOST = '192.168.1.20'
   $env:MARKET_SERVER_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('hex')"
   npm.cmd start
   ```

   The default port is 4180. Allow inbound TCP on that port only from the trusted store network in Windows Firewall. Keep the host and server running while staff use the app. For unattended operation, run the same command from a Windows startup task with the same environment settings. Back up the host database periodically while the server is stopped.

3. From the project folder in the desktop app repository on each client computer, including the host if staff also use it, launch Electron with the server URL and the same token. Use the installed project and run `npm.cmd install` on that computer before the first launch.

   ```powershell
   $env:MARKET_SERVER_URL = 'http://192.168.1.20:4180'
   $env:MARKET_SERVER_TOKEN = '<token from the host>'
   npm.cmd start
   ```

   Plain HTTP is for an isolated, trusted store LAN. For HTTPS, set `MARKET_TLS_CERT` and `MARKET_TLS_KEY` on the host to PEM files and use an HTTPS URL matching the certificate on clients. Clients must trust the certificate. Keep the server off the public internet. Anyone with the shared token has catalog access, so give it only to authorized staff.

Searches read current data from the server. Use **Vista → Recargar** to refresh a catalog already open on another computer. Each saved product edit checks the revision that was loaded into the form. If another user saved a change first, reopen the editor before saving. If the server is unreachable, shared clients report an error and keep using the shared configuration.

## API

Send JSON to `POST /api/v1/catalog` with `Authorization: Bearer <token>`. The JSON body has `operation` and `args` fields. Successful requests return a `result` field. Product edits require the revision returned by the product lookup.
