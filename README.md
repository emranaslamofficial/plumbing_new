# Coppercrest Plumbing — Website + Backend + Admin Panel

A complete, self-hostable website for Coppercrest Plumbing: a public, call-first
marketing site, a service-request backend that stores submissions in a database,
and a simple login-protected admin panel. No build step, no npm dependencies.

## Stack

- **Node.js (≥ 22.5, Node 24 recommended)** — single process, built-in `http` server.
- **SQLite** via Node's built-in `node:sqlite` — one database file, no separate DB server.
- **Zero npm dependencies** — nothing to install, nothing to audit, easy to host anywhere Node runs.
- Server-rendered HTML with a small progressive-enhancement script (site works without JS).
- Fonts: Libre Franklin (headlines) + Source Sans 3 (body) from Google Fonts, with system-font fallbacks.
- Passwords hashed with scrypt; admin sessions stored server-side in the database;
  session cookie is `HttpOnly` + `SameSite=Lax` (add `Secure` over HTTPS via env).

## Local setup

```bash
# 1. Unzip / copy this project folder somewhere, then enter it
cd coppercrest-plumbing

# 2. Create your environment file
cp .env.example .env

# 3. Generate your admin password hash and paste it into .env
npm run hash-password
#    → copy the printed ADMIN_PASSWORD_HASH=... line into .env
#    → also set ADMIN_USERNAME in .env if you want something other than "admin"

# 4. Start the site
npm start
#    → open http://127.0.0.1:3000  (public site)
#    → open http://127.0.0.1:3000/admin  (admin panel, redirects to login)
```

That's it. The database file (`data/coppercrest.db` by default) is created and
seeded automatically on first run — no separate database setup step. To start
fresh, stop the server, delete the `.db` file, and start again.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Port the app listens on |
| `HOST` | `127.0.0.1` | Interface to bind. Keep `127.0.0.1` behind a reverse proxy |
| `DB_PATH` | `./data/coppercrest.db` | SQLite database file path |
| `ADMIN_USERNAME` | `admin` | Admin login username |
| `ADMIN_PASSWORD_HASH` | *(none — login disabled until set)* | scrypt hash from `npm run hash-password`. Never put the plain password here |
| `SESSION_TTL_HOURS` | `12` | Admin session lifetime in hours |
| `COOKIE_SECURE` | `false` | Set `true` when served over HTTPS |
| `TRUST_PROXY` | `false` | Set `true` behind a trusted reverse proxy so rate limiting sees real visitor IPs |

Secrets live only in `.env` (git-ignored). Never commit `.env`, and never put
credentials in front-end code.

## Admin panel

Log in at `/admin`. Features (intentionally only these):

- **Requests** — list of service requests; open any request to see full details.
- **Status workflow** — New → Contacted → Scheduled → Completed / Cancelled.
- **Search & filter** — by text (name/phone/message), status, service, and date range.
- **Settings** — edit business name, phone number (display + tel link), hours,
  license note, hero headline/text, service-area note.
- **Services / FAQs / Reviews / Service Areas** — add, edit, delete items.
  The public site renders from these immediately.
- **Log out** — destroys the server-side session.

## How the public form is protected

- Server-side validation (name, phone format, service must exist, length limits).
- Honeypot field that silently drops bot submissions.
- Per-IP rate limiting on form submissions (5 / 10 min) and login attempts (10 / 15 min).
- Parameterized SQL everywhere; all output HTML-escaped.
- Security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`).

## Running in production

The app is one Node process. Recommended setup:

1. **Process manager** — keep it running with systemd or PM2, e.g.:
   ```bash
   npm install -g pm2
   pm2 start server.js --name coppercrest
   pm2 save
   ```
   (or a systemd unit with `ExecStart=/usr/bin/node /path/to/coppercrest-plumbing/server.js`)
2. **Reverse proxy + HTTPS** — put nginx or Caddy in front, terminate TLS there
   (Let's Encrypt), and proxy to `127.0.0.1:3000`. Example nginx:
   ```nginx
   server {
     listen 443 ssl;
     server_name yourdomain.example;
     # ssl_certificate ...; ssl_certificate_key ...;
     location / {
       proxy_pass http://127.0.0.1:3000;
       proxy_set_header X-Forwarded-For $remote_addr;
       proxy_set_header Host $host;
     }
   }
   ```
   Then set `COOKIE_SECURE=true` and `TRUST_PROXY=true` in `.env`.
   **Do not expose the admin panel over plain HTTP in production** — logins
   would travel unencrypted. Always use HTTPS.
3. **Backups** — back up the single database file (`data/coppercrest.db`).
   Copy it while the server is stopped, or use `sqlite3 data/coppercrest.db ".backup backup.db"`.

## Project structure

```
coppercrest-plumbing/
├── server.js            # HTTP server, routing, validation, rate limiting
├── package.json
├── .env.example         # copy to .env and fill in
├── .gitignore
├── scripts/
│   └── hash-password.js # generates ADMIN_PASSWORD_HASH
├── src/
│   ├── env.js           # .env loading + config
│   ├── db.js            # SQLite schema, seeding, settings helpers
│   ├── auth.js          # password hashing, sessions, cookies
│   ├── views.js         # public site + login templates
│   └── adminViews.js    # admin panel templates
├── public/
│   ├── style.css        # navy / warm white / copper design, 3D pipe visual
│   └── app.js           # reveal animations + hero tilt (progressive enhancement)
└── data/                # SQLite DB created here on first run (git-ignored)
```

## Pre-launch checklist — replace every placeholder

- [ ] Phone number — currently `(555) 013-4477` (change in Admin → Settings: both display and tel fields)
- [ ] Business hours — currently marked PLACEHOLDER (Admin → Settings)
- [ ] Service areas — currently "Placeholder Town 1–4" (Admin → Service Areas)
- [ ] Reviews — currently marked SAMPLE (Admin → Reviews; uncheck "Mark as SAMPLE" only for real reviews)
- [ ] License/insurance details — currently marked PLACEHOLDER (Admin → Settings + FAQ answer)
- [ ] Hero headline/text if you want different wording (Admin → Settings)
- [ ] `ADMIN_PASSWORD_HASH` set in `.env` with a strong password; `.env` not committed anywhere
- [ ] HTTPS enabled, `COOKIE_SECURE=true`, `TRUST_PROXY=true` (if behind a proxy)
- [ ] Database backup routine in place
- [ ] Business name registration checked (trademark / domain / state registry) before trading under it

## Notes

- The hero's 3D copper-pipe visual is pure CSS with a small JS tilt on desktop
  pointers; on mobile and for `prefers-reduced-motion` visitors it renders as a
  static scene with no animation.
- The site is fully usable with JavaScript disabled.
- Submission timestamps are stored in UTC.
