'use strict';
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const express = require('express');
const cookieSession = require('cookie-session');
const pages = require('./routes/pages');
const adminApi = require('./routes/admin');
const communityApi = require('./routes/community');

// A missing or placeholder session secret lets anyone forge session cookies: refuse to start in production without a real one.
if (process.env.NODE_ENV === 'production' && (!process.env.SESSION_SECRET || process.env.SESSION_SECRET === 'change-me' || process.env.SESSION_SECRET.length < 32)) {
  throw new Error('SESSION_SECRET must be set to a random string of at least 32 characters when NODE_ENV=production');
}

const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? true : Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);

// CodeIgniter config: sess_cookie_name = ci_session, sess_expiration = 7200
app.use(cookieSession({
  name: 'ci_session', keys: [process.env.SESSION_SECRET || 'change-me'], maxAge: 7200 * 1000, httpOnly: true, sameSite: 'lax',
  secure: process.env.COOKIE_SECURE === 'true' }));           // set COOKIE_SECURE=true when the site is served over HTTPS
// Admin API (roles/permissions): has its own strict JSON parsing and error format; other /api paths fall through
app.use('/api', adminApi);
app.use('/api', communityApi);
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

app.use('/api', pages);

// Isibo::read($id) printed the PDF of an announcement (view isibo/soma): headers + readfile()
app.get(/^\/isibo\/read\/([^/]+)\/?$/i, async (req, res, next) => {
  try {
    const uid = req.session && req.session.userid;
    if (uid === undefined || uid === null || uid === '') return res.redirect('/Login');
    const row = (await require('./models/Mod_Isibo').soma(decodeURIComponent(req.params[0])) || [])[0];
    if (!row) throw new Error('Trying to get property \'ama_file\' of non-object');
    const file = path.join(require('./lib/upload').PUBLIC_DIR, row.ama_file);
    if (!fs.existsSync(file)) throw new Error('filesize(): stat failed for ' + row.ama_file);
    res.set({
      'Content-Type': 'application/pdf', 'Content-Length': fs.statSync(file).size,
      'Content-Disposition': 'inline; filename=' + path.basename(file), 'Accept-Ranges': 'bytes', Expires: '0',
      'Cache-Control': 'must-revalidate, post-check=0, pre-check=0' });
    fs.createReadStream(file).pipe(res);
  } catch (e) { next(e); }
});

// uploaded files (assets/uploads/**) are served by the backend; they are referenced from database rows
app.use('/assets/uploads', express.static(path.join(__dirname, '..', 'public', 'assets', 'uploads')));

// production: serve the built React app
const dist = path.join(__dirname, '..', '..', 'frontend', 'dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/^(?!\/api\/).*/, (req, res) => res.sendFile(path.join(dist, 'index.html')));
}

app.use('/api', (req, res) => res.status(404).json({ error: '404 Page Not Found' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: err.message, dbError: Boolean(err.code && /^[0-9A-Z]{5}$/.test(err.code)) });
});

module.exports = app;
