'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const { loadEnv, config } = require('./src/env');
loadEnv();
const cfg = config();

const { openDb, getSettings, setSetting, STATUSES } = require('./src/db');
const auth = require('./src/auth');
const { homePage, loginPage } = require('./src/views');
const adminViews = require('./src/adminViews');

const db = openDb(cfg.dbPath);
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon' };

// ---------- helpers ----------
function clientIp(req) {
  if (cfg.trustProxy && req.headers['x-forwarded-for']) {
    return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  }
  return req.socket.remoteAddress || '';
}

// Simple in-memory rate limiter: key -> [timestamps]
const hits = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  list.push(now);
  hits.set(key, list);
  return list.length > max;
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    ...headers,
  });
  res.end(body);
}

function redirect(res, location, headers = {}) {
  res.writeHead(303, { Location: location, ...headers });
  res.end();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

function clean(value, max) {
  return String(value ?? '').trim().slice(0, max);
}

function isLoggedIn(req) {
  const cookies = auth.parseCookies(req);
  return auth.getSession(db, cookies.cc_session);
}

// ---------- public handlers ----------
function handleHome(req, res, url) {
  const settings = getSettings(db);
  const services = db.prepare('SELECT * FROM services ORDER BY sort_order, id').all();
  const faqs = db.prepare('SELECT * FROM faqs ORDER BY sort_order, id').all();
  const reviews = db.prepare('SELECT * FROM reviews ORDER BY sort_order, id').all();
  const areas = db.prepare('SELECT * FROM service_areas ORDER BY sort_order, id').all();
  let notice = null;
  if (url.searchParams.get('sent') === '1') {
    notice = { type: 'ok', message: 'Thank you — your service request has been received. We will call you back shortly. For emergencies, please call us directly.' };
  } else if (url.searchParams.get('error')) {
    notice = { type: 'error', message: url.searchParams.get('error') };
  }
  send(res, 200, homePage({ settings, services, faqs, reviews, areas, notice }));
}

async function handleRequestSubmit(req, res) {
  const ip = clientIp(req);
  if (rateLimited(`form:${ip}`, 5, 10 * 60 * 1000)) {
    return redirect(res, `/?error=${encodeURIComponent('Too many requests from this connection. Please wait a few minutes or call us instead.')}#request`);
  }
  let form;
  try { form = await readBody(req); } catch (_) {
    return redirect(res, `/?error=${encodeURIComponent('Your request could not be read. Please try again or call us.')}#request`);
  }
  // Honeypot: real visitors never fill this hidden field.
  if (clean(form.get('website'), 10)) {
    return redirect(res, '/?sent=1#request'); // silently drop spam
  }
  const name = clean(form.get('name'), 80);
  const phone = clean(form.get('phone'), 25);
  const service = clean(form.get('service'), 80);
  const message = clean(form.get('message'), 1000);

  const validServices = db.prepare('SELECT name FROM services').all().map((r) => r.name);
  const errors = [];
  if (name.length < 2) errors.push('please enter your name');
  if (!/^[+()\-.\s\d]{7,25}$/.test(phone) || (phone.replace(/\D/g, '').length < 7)) errors.push('please enter a valid phone number');
  if (!service || (!validServices.includes(service) && service !== 'Other')) errors.push('please choose a service');
  if (errors.length) {
    return redirect(res, `/?error=${encodeURIComponent('Please check the form: ' + errors.join('; ') + '.')}#request`);
  }
  db.prepare('INSERT INTO service_requests (name, phone, service, message, status, ip) VALUES (?, ?, ?, ?, ?, ?)')
    .run(name, phone, service, message, 'New', ip);
  return redirect(res, '/?sent=1#request');
}

// ---------- admin handlers ----------
async function handleLogin(req, res) {
  const ip = clientIp(req);
  if (rateLimited(`login:${ip}`, 10, 15 * 60 * 1000)) {
    return send(res, 429, loginPage({ error: 'Too many login attempts. Please wait 15 minutes and try again.' }));
  }
  const form = await readBody(req);
  const username = clean(form.get('username'), 60);
  const password = String(form.get('password') || '');
  if (!cfg.adminPasswordHash) {
    return send(res, 500, loginPage({ error: 'Admin login is not configured yet. Set ADMIN_PASSWORD_HASH in the .env file (see README).' }));
  }
  if (auth.safeEqual(username, cfg.adminUsername) && auth.verifyPassword(password, cfg.adminPasswordHash)) {
    const token = auth.createSession(db, username, cfg.sessionTtlHours);
    return redirect(res, '/admin/requests', { 'Set-Cookie': auth.sessionCookie(token, cfg) });
  }
  return send(res, 401, loginPage({ error: 'Invalid username or password.' }));
}

function handleLogout(req, res) {
  const cookies = auth.parseCookies(req);
  auth.destroySession(db, cookies.cc_session);
  redirect(res, '/admin/login', { 'Set-Cookie': auth.clearCookie(cfg) });
}

function handleRequests(req, res, url, session) {
  const filters = {
    q: clean(url.searchParams.get('q'), 100),
    status: clean(url.searchParams.get('status'), 20),
    service: clean(url.searchParams.get('service'), 80),
    from: clean(url.searchParams.get('from'), 10),
    to: clean(url.searchParams.get('to'), 10),
  };
  const where = [];
  const params = [];
  if (filters.status && STATUSES.includes(filters.status)) { where.push('status = ?'); params.push(filters.status); }
  if (filters.service) { where.push('service = ?'); params.push(filters.service); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(filters.from)) { where.push('date(created_at) >= ?'); params.push(filters.from); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(filters.to)) { where.push('date(created_at) <= ?'); params.push(filters.to); }
  if (filters.q) { where.push('(name LIKE ? OR phone LIKE ? OR message LIKE ?)'); const like = `%${filters.q}%`; params.push(like, like, like); }
  const sql = `SELECT * FROM service_requests ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, id DESC LIMIT 500`;
  const requests = db.prepare(sql).all(...params);
  const services = db.prepare('SELECT * FROM services ORDER BY sort_order, id').all();
  send(res, 200, adminViews.requestsPage({ username: session.username, requests, services, filters }));
}

const CRUD = {
  services: { table: 'services', title: 'Services', addLabel: 'Add a service', fields: [
    { name: 'name', label: 'Service name' }, { name: 'description', label: 'Description', type: 'textarea' }] },
  faqs: { table: 'faqs', title: 'FAQs', addLabel: 'Add a FAQ', fields: [
    { name: 'question', label: 'Question' }, { name: 'answer', label: 'Answer', type: 'textarea' }] },
  reviews: { table: 'reviews', title: 'Reviews', addLabel: 'Add a review', fields: [
    { name: 'author', label: 'Author' }, { name: 'text', label: 'Review text', type: 'textarea' }, { name: 'is_sample', label: 'Mark as SAMPLE (placeholder)', type: 'checkbox' }] },
  areas: { table: 'service_areas', title: 'Service Areas', addLabel: 'Add a service area', fields: [
    { name: 'name', label: 'Area name' }] },
};

async function handleCrud(req, res, session, kind, id, isDelete) {
  const def = CRUD[kind];
  const action = `/admin/${kind}`;
  if (req.method === 'GET') {
    const items = db.prepare(`SELECT * FROM ${def.table} ORDER BY sort_order, id`).all();
    return send(res, 200, adminViews.crudPage({ username: session.username, title: def.title, action, items, fields: def.fields, addLabel: def.addLabel }));
  }
  const form = await readBody(req);
  const values = {};
  for (const f of def.fields) {
    values[f.name] = f.type === 'checkbox' ? (form.get(f.name) ? 1 : 0) : clean(form.get(f.name), 2000);
  }
  const firstField = def.fields[0].name;
  if (isDelete && id) {
    db.prepare(`DELETE FROM ${def.table} WHERE id = ?`).run(id);
  } else if (id) {
    if (!values[firstField]) return redirect(res, action);
    const sets = def.fields.map((f) => `${f.name} = ?`).join(', ');
    db.prepare(`UPDATE ${def.table} SET ${sets} WHERE id = ?`).run(...def.fields.map((f) => values[f.name]), id);
  } else {
    if (!values[firstField]) return redirect(res, action);
    const cols = def.fields.map((f) => f.name).join(', ');
    const marks = def.fields.map(() => '?').join(', ');
    db.prepare(`INSERT INTO ${def.table} (${cols}) VALUES (${marks})`).run(...def.fields.map((f) => values[f.name]));
  }
  return redirect(res, action);
}

async function handleSettings(req, res, session, url) {
  if (req.method === 'GET') {
    return send(res, 200, adminViews.settingsPage({ username: session.username, settings: getSettings(db), saved: url.searchParams.get('saved') === '1' }));
  }
  const form = await readBody(req);
  const keys = ['business_name', 'phone_display', 'phone_tel', 'hours', 'license_note', 'hero_headline', 'hero_text', 'service_area_note'];
  for (const key of keys) {
    const value = clean(form.get(key), 500);
    if (value) setSetting(db, key, value);
  }
  return redirect(res, '/admin/settings?saved=1');
}

// ---------- router ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    // Static assets
    if (req.method === 'GET' && (pathname === '/style.css' || pathname === '/app.js')) {
      const file = path.join(PUBLIC_DIR, path.basename(pathname));
      const ext = path.extname(file);
      try {
        const data = fs.readFileSync(file);
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
        return res.end(data);
      } catch (_) { return send(res, 404, 'Not found'); }
    }

    if (pathname === '/' && req.method === 'GET') return handleHome(req, res, url);
    if (pathname === '/request' && req.method === 'POST') return handleRequestSubmit(req, res);
    if (pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }

    if (pathname === '/admin/login' && req.method === 'GET') {
      if (isLoggedIn(req)) return redirect(res, '/admin/requests');
      return send(res, 200, loginPage({ error: null }));
    }
    if (pathname === '/admin/login' && req.method === 'POST') return handleLogin(req, res);
    if (pathname === '/admin/logout' && req.method === 'POST') return handleLogout(req, res);

    if (pathname.startsWith('/admin')) {
      const session = isLoggedIn(req);
      if (!session) return redirect(res, '/admin/login');

      if (pathname === '/admin' || pathname === '/admin/') return redirect(res, '/admin/requests');
      if (pathname === '/admin/requests' && req.method === 'GET') return handleRequests(req, res, url, session);

      const detailMatch = pathname.match(/^\/admin\/requests\/(\d+)$/);
      if (detailMatch && req.method === 'GET') {
        const r = db.prepare('SELECT * FROM service_requests WHERE id = ?').get(Number(detailMatch[1]));
        if (!r) return send(res, 404, 'Request not found');
        return send(res, 200, adminViews.requestDetailPage({ username: session.username, r }));
      }
      const statusMatch = pathname.match(/^\/admin\/requests\/(\d+)\/status$/);
      if (statusMatch && req.method === 'POST') {
        const form = await readBody(req);
        const status = clean(form.get('status'), 20);
        if (STATUSES.includes(status)) {
          db.prepare('UPDATE service_requests SET status = ? WHERE id = ?').run(status, Number(statusMatch[1]));
        }
        return redirect(res, `/admin/requests/${statusMatch[1]}`);
      }
      if (pathname === '/admin/settings') return handleSettings(req, res, session, url);

      const crudMatch = pathname.match(/^\/admin\/(services|faqs|reviews|areas)(?:\/(\d+)(\/delete)?)?$/);
      if (crudMatch) {
        return handleCrud(req, res, session, crudMatch[1], crudMatch[2] ? Number(crudMatch[2]) : null, Boolean(crudMatch[3]));
      }
      return send(res, 404, 'Not found');
    }

    return send(res, 404, 'Not found');
  } catch (err) {
    console.error(err);
    if (!res.headersSent) send(res, 500, 'Something went wrong. Please try again.');
  }
});

server.listen(cfg.port, cfg.host, () => {
  console.log(`Coppercrest Plumbing listening on http://${cfg.host}:${cfg.port}`);
  if (!cfg.adminPasswordHash) {
    console.warn('WARNING: ADMIN_PASSWORD_HASH is not set — admin login is disabled until you set it in .env (see README).');
  }
});
