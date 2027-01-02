# Rung app screens

Static HTML/CSS/JS app (no build step): `home.html` (Beranda), `ladder.html`
(Tangga), `checkin.html` (Check-in), `family.html` (Keluarga). All screens
talk to the API in `apps/api` and share `app.css` + `app.js`.

## Run locally

```sh
# 1. Start the API (dev mode: open auth, in-memory store) with this page's
#    origin allowlisted, or the browser blocks every response
cd apps/api
RUNG_API_PORT=8787 RUNG_STORE_BACKEND=memory RUNG_DEPLOY_MODE=dev \
RUNG_CORS_ORIGINS=http://127.0.0.1:8080 npm start

# 2. Serve these screens from a second origin/port
cd apps/web/app
python3 -m http.server 8080
# open http://127.0.0.1:8080/home.html
```

Because the screens run on a different origin than the API, the API must
allow this page's exact origin via CORS:

(Change the port in `RUNG_CORS_ORIGINS` if you serve these screens from a
different origin.)

Without `RUNG_CORS_ORIGINS` the browser blocks every response and the
screens fall back to the labeled simulator data (a server that is truly
down looks the same to the browser, so the error hint covers both).

## Settings

- API address: sidebar (desktop) or the gear in the bottom nav (mobile).
  Default `http://127.0.0.1:8787`.
- API key: same places. Sent as `x-rung-api-key`, only over HTTPS or to a
  loopback address — never plaintext HTTP to a remote host.

## Notes

- Amounts are microNOID on the wire, shown as NOID (1 NOID = 1,000,000
  microNOID). 2880 blocks ≈ 1 nominal day.
- Simulator data is example data, always labeled; nothing is created or
  recorded while it is shown.
