# Milk Collection Center

milklineAngInnoent is a React and Express application for farmer records, milk collection, and payment tracking at 390 RWF per liter. The first screen contains a seven-chapter introduction, farmer registration and sign-in, and protected farmer and administrator dashboards.

## Run locally

1. Create a MySQL database using `Backend/Nodejs/schema.sql` (the matching copy is in `Backend/Nodejs/database/schema.sql`). The schema creates the `users`, `farmers`, `milk_collections`, `farmer_monthly_payments`, and `audit_logs` tables without deleting existing data. The API also creates missing tables during startup. Back up the database before any manual reset.
2. Copy `Backend/Nodejs/.env.example` to `Backend/Nodejs/.env` and set your MySQL password, `ADMIN_EMAIL` to `zaninkaalphonsine35@gmail.com`, and a unique, long `JWT_SECRET`.
3. Run `npm install` in the workspace root and in `Backend/Nodejs` if dependencies are not installed.
4. From the workspace root, run `npm run dev` to start Vite and the API together.
   Alternatively, run `cd Backend && npm run dev` to start only the API, or `cd Backend/Nodejs && npm run dev` for the backend package directly.
5. Open the Vite URL shown in the terminal. During development, Vite proxies `/api` requests to `http://localhost:7000`, including when Vite uses another port. For a separately hosted API, set `VITE_API_URL` in a root `.env` and configure `FRONTEND_ORIGIN` to the frontend's exact origin.

## Deploy the complete app to Vercel

In Vercel Project Settings, leave **Root Directory** empty so it uses this repository root, and select **Vite** as the framework. Vercel builds the frontend into `dist` and serves its `index.html` for page routes; the root `api/router.js` function forwards API requests to Express on the same origin. Configure these Vercel project environment variables for Production and Preview before using sign-in or farmer records:

- `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USERNAME`, and `DB_PASSWORD` for a reachable hosted MySQL database.
- `DB_SSL=true` when the database provider requires verified TLS.
- `ADMIN_EMAIL` for the administrator account and a new, long, random `JWT_SECRET`.

The Vercel API validates this configuration and reports a clear unavailable response until it is set. Its database user needs permission to create or alter the application tables. The local `.env` and a database on `localhost` are not available to Vercel. Existing local farmer and payment records are not automatically copied; back up and migrate them to the hosted database separately before switching users to the deployed app. Never commit `.env` files or place real farmer records in GitHub.

## Administrator, farmers, and CRUD

Self-registration creates farmer accounts only. The landing page offers separate farmer and **Administrator sign in** forms; administrator sign-in is also enforced by the API, not just by the form. Set `ADMIN_EMAIL=zaninkaalphonsine35@gmail.com` in `Backend/Nodejs/.env` and run `npm --prefix Backend/Nodejs run admin:create` from the workspace root in an interactive terminal to provision the administrator as `MUKANIYOSENGA Donathile`. Enter the requested administrator password at the hidden prompt; it is stored only as a hash. Restart the API afterward. Startup grants administrator access only to the configured email with that exact name and demotes other accounts. Without a configured `ADMIN_EMAIL`, administrative CRUD pages stay inaccessible. The administrator can create farmer accounts from the Users page or use **Create account** on an unlinked farmer in the Farmers page. Keep `ADMIN_EMAIL` and `JWT_SECRET` private, and never put passwords in source code or terminal command arguments.

The verified administrator can create, read, update, and delete users, farmer profiles, all milk collections, and monthly payments. A farmer can register, then add and read only their own milk deliveries. Only the administrator can edit or delete accounts and delivery records; these permissions are enforced by the API. Each delivery is a separate record, including multiple deliveries on the same day. Older delivery records remain in the database when a new day begins and are removed only by an authorized administrator. Payment amounts and liters are calculated from collection records at 390 RWF per liter. Creating, editing, or deleting a delivery refreshes the affected monthly payment total.

Each successful farmer or administrator delivery creation, and every administrator delivery update or deletion, is recorded in `audit_logs` in the same database transaction as the change. Administrator actions are visible in the admin audit page; audit records cannot be modified or deleted.

The API uses HTTP-only session cookies and validates the server session before displaying a dashboard. Configure `FRONTEND_ORIGIN` to the exact frontend origin. Production deployments must use HTTPS so the session cookie is marked secure.

The collection center identifies the milk supplier as **NDABONYE Innocent**. The system advisor and accountant is **MUKANIYOSENGA Donathile**, reachable at **0792351246 / 0781771445**.

## Welcome presentation

The introduction is an animated, captioned web presentation with optional browser text-to-speech. Browser narration is a preview voice, not a recording or voice clone of ZANINKA Angela Jabico. The attached reference photos and a recorded presenter video/audio track are not local project assets, so they are not embedded. Add approved media files to `public/` before using them in a final recorded presentation.

## Existing data

The previous API exposed the legacy `login` table and did not hash its passwords. The replacement API does not read or expose that table. Existing legacy accounts and farmer rows are not migrated automatically; review and securely migrate any data you need before production use.