'use strict';
/**
 * One API route replaces CodeIgniter's automatic  /Controller/method/arg1/arg2  routing.
 *   GET|POST /api/page/:controller/:method?/*args
 * The manifest (routes/manifest.json) was generated from the original PHP controllers: it lists every
 * public method, its URL arguments (with defaults) and whether it is protected by the session check.
 */
const express = require('express');
const multer = require('multer');
const manifest = require('./manifest.json');
const handlers = require('../controllers');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() }).any();

// CI_Controller::__construct side effects that matter for routing are in the manifest.
const DEAD = new Set(['welcome']); // Welcome loads a model (upload_model) that does not exist -> always a 500 in the original

function makeContext(req, args) {
  const body = req.body || {};
  const files = req.files || [];
  const sess = req.session;
  return {
    req, args, isPost: req.method === 'POST',
    userdata: (k) => (sess[k] === undefined ? null : sess[k]),
    setUserdata: (o) => { Object.assign(sess, o); sess.t = Date.now(); },
    unsetUserdata: (k) => { delete sess[k]; },
    post: (k) => (body[k] === undefined ? null : body[k]),
    file: (field) => files.find((f) => f.fieldname === field),
    files: (field) => files.filter((f) => f.fieldname === field || f.fieldname === field + '[]'),
  };
}

function publicSession(sess) {
  const out = {};
  for (const [k, v] of Object.entries(sess || {})) if (k !== 't' && k !== 'ref' && k !== 'id') out[k] = v;
  return out;
}

router.all('/page/:controller/{:method}/*args', (req, res, next) => upload(req, res, (err) => (err ? next(err) : dispatch(req, res, next))));
router.all('/page/:controller/{:method}', (req, res, next) => upload(req, res, (err) => (err ? next(err) : dispatch(req, res, next))));
router.all('/page/:controller', (req, res, next) => upload(req, res, (err) => (err ? next(err) : dispatch(req, res, next))));

async function dispatch(req, res, next) {
  try {
    const ctrlKey = req.params.controller.toLowerCase();
    const ctrl = Object.hasOwn(manifest, ctrlKey) ? manifest[ctrlKey] : undefined;
    if (!ctrl || DEAD.has(ctrlKey)) return res.status(404).json({ error: '404 Page Not Found' });
    const methodKey = (req.params.method || 'index').toLowerCase();
    const m = Object.hasOwn(ctrl.methods, methodKey) ? ctrl.methods[methodKey] : undefined;
    if (!m || methodKey.startsWith('_')) return res.status(404).json({ error: '404 Page Not Found' });

    // positional URL arguments -> named parameters (with the PHP defaults)
    const raw = [].concat(req.params.args || []).map(decodeURIComponent);
    const args = {};
    for (let i = 0; i < m.params.length; i++) {
      const p = m.params[i];
      if (raw[i] !== undefined) args[p.name] = raw[i];
      else if (p.hasDefault) args[p.name] = p.default;
      else return res.status(500).json({ error: `Too few arguments to function ${ctrl.class}::${m.name}()` });
    }

    const c = makeContext(req, args);
    const sessionOk = c.userdata('userid') != null && c.userdata('userid') !== '';
    if (m.guarded && !sessionOk) return res.json({ redirect: '/Login' });

    const handler = Object.hasOwn(handlers, ctrlKey) && Object.hasOwn(handlers[ctrlKey], methodKey) ? handlers[ctrlKey][methodKey] : undefined;
    const result = handler ? await handler(c) : { data: {} };
    if (req.session) req.session.t = Date.now();
    res.json({ ...result, session: publicSession(req.session) });
  } catch (e) { next(e); }
}

module.exports = router;
