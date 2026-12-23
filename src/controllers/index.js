'use strict';
/**
 * Ported CodeIgniter controllers.
 *
 * Every public method of the original controllers is routed (see routes/pages.js, generated from the
 * original PHP controllers). Methods that only load static views need no handler here.
 * A handler receives a context and returns one of:
 *    { data: {...} }                 -> the data the original passed to $this->load->view(...)
 *    { redirect: '/Path' }           -> redirect(...)
 *    { alert: 'text', redirect: p }  -> echo "<script>window.alert(..); window.location=..</script>"
 *    { blank: true }                 -> the original printed nothing
 * Context: { userdata(k), setUserdata(obj), unsetUserdata(k), post(name), args, files, isPost, req }
 */
const LoginModel = require('../models/LoginModel');
const Mod_Umudugudu = require('../models/Mod_Umudugudu');
const Mod_Isibo = require('../models/Mod_Isibo');
const Mod_Akagari = require('../models/Mod_Akagari');
const fm = require('../models/Family_Model');
const { doUpload, doUploadAny } = require('../lib/upload');
const paypack = require('../lib/paypack');
const { pool } = require('../db');
const { canAccessHousehold, audit, HOME, startSession, revokeSession } = require('../lib/auth');
const { registerHousehold, addMember } = require('../services/households');
const { HttpError } = require('../api/http');
const { notifyAkagaliOfVillage } = require('../services/notificationService');

const NOT_ALLOWED = 'Ntabwo wemerewe kubona aya makuru. / You are not allowed to see this record.';

/** legacy form -> shared service (src/services/households.js); a refusal comes back as the page's alert, as legacy pages do */
const FIELD_RW = { nid: 'Indangamuntu', phone: 'Telefoni', username: 'Izina ukoresha', password: "Ijambo ry'ibanga", house: "Nimero y'inzu",
  dob: "Itariki y'amavuko", firstname: 'Izina', lastname: 'Irindi zina', gender: 'Igitsina', category_code: 'Ubudehe',
  insurance_id: 'Ubwishingizi', email: 'Imeri', relationship: 'Isano', isibo_code: 'Isibo' };
async function viaService(fn, back) {
  try { return { ok: await fn() }; } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    const fields = e.details && typeof e.details === 'object' ? Object.entries(e.details).map(([k, v]) => `${FIELD_RW[k] || k}: ${v}`) : [];
    return { refused: { alert: [e.message, ...fields].join('\n'), redirect: back } };
  }
}
const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;

const first = (rows) => (Array.isArray(rows) ? rows[0] : undefined);
const LOGIN = '/Login';

/* ------------------------------------------------------------------ Login / Logout / Home */
const login = {
  async index(c) {
    const uname = c.post('username');
    const pass = c.post('password');
    if (uname != null && uname !== '' && pass != null && pass !== '') {
      // lockout after repeated failures (per username); suspended / deactivated accounts cannot log in
      const locked = (await pool.query(
        'SELECT 1 FROM ums_users WHERE usr_username = $1 AND usr_locked_until > now()', [uname])).rowCount > 0;
      if (locked) {
        await audit(c.req, 'login.locked', 'user', uname);
        return { alert: `Konti yafunzwe by'agateganyo. Ongera ugerageze nyuma y'iminota ${LOCK_MINUTES}. / Account temporarily locked.`, redirect: '/Login/' };
      }
      let row = await LoginModel.validateLogin(uname, pass);
      if (row) {
        const st = (await pool.query('SELECT usr_status FROM ums_users WHERE usr_id = $1', [row.usr_id])).rows[0];
        if (st && st.usr_status !== 'active') {
          await audit(c.req, 'login.inactive', 'user', row.usr_id);
          return { alert: 'Konti yawe ntikora. Vugana n\'umuyobozi wawe. / This account is not active.', redirect: '/Login/' };
        }
        const { usr_last_login: loginAt } = (await pool.query(
          'UPDATE ums_users SET usr_failed_logins = 0, usr_locked_until = NULL, usr_last_login = now() WHERE usr_id = $1 RETURNING usr_last_login',
          [row.usr_id])).rows[0];
        row.loginAt = loginAt;
        await audit(c.req, 'login.success', 'user', row.usr_id);
      } else {
        await pool.query(`UPDATE ums_users SET usr_failed_logins = usr_failed_logins + 1,
            usr_locked_until = CASE WHEN usr_failed_logins + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE usr_locked_until END
          WHERE usr_username = $1`, [uname, MAX_FAILED_LOGINS, LOCK_MINUTES]);
        await audit(c.req, 'login.failed', 'user', uname);
        row = null;
      }
      if (row) {
        // accounts of the role/permission system have no legacy profile row: sign them in through the new session instead of crashing
        // (null -> legacy flow unchanged). Lockout, status and last-login checks above apply to them too.
        const modern = await require('../lib/unifiedLogin').handleNewStyleLogin(row.usr_id, c);
        if (modern) return modern;
        startSession(c.req.session, row.loginAt);
        if (row.roles_name === 'Family') {
          const leader = await LoginModel.selectLeaderByUserId(row.usr_id);
          c.setUserdata({
            userid: row.usr_id, isibo: row.usr_isibo, leader_id: leader.ldr_leader_id,
            firstname: leader.ldr_firstname, lastname: leader.ldr_lastname, umudugudu: leader.ldr_village_code });
          return { redirect: '/' };
        }
        const admin = first(await LoginModel.selectAdminByUserId(row.usr_id)) || {};
        c.setUserdata({
          userid: row.usr_id, admin_id: admin.adm_id, firstname: admin.adm_firstname, lastname: admin.adm_lastname,
          umudugudu: admin.adm_village_code, isibo: row.usr_isibo });
        return { redirect: HOME[row.roles_name] || '/' + row.roles_name };
      }
      return { alert: 'Invalid Username / Password, Try again', redirect: '/Login/' };
    }
    return { data: {} };
  },
};

const logout = {
  async index(c) {
    c.unsetUserdata('auth_user');                // ends a session started for a role/permission account
    if (c.userdata('userid') != null && c.userdata('userid') !== '') {
      await revokeSession(c.req.session);   // a copy of this cookie must not keep working after logout
      c.unsetUserdata('userid');
    }
    return { redirect: LOGIN };
  },
};

/* ------------------------------------------------------------------ Umudugudu (village) */
const vill = (c) => c.principal.villageCode;
const umudugudu = {
  abashyitsi: async (c) => ({ data: { data: await Mod_Umudugudu.abashyitsi(vill(c)) } }),
  abaturage: async (c) => ({ data: { data: await Mod_Umudugudu.abaturage(vill(c)) } }),
  umuganda: async (c) => ({ data: { data: await Mod_Umudugudu.selectUmuganda(vill(c)) } }),
  umutekano: (c) => payedSearch(c, Mod_Umudugudu.getIsukuPayed),   // original: renders umudugudu/isuku
  isuku: (c) => payedSearch(c, Mod_Umudugudu.getIsukuPayed),
  igiceri: (c) => payedSearch(c, Mod_Umudugudu.getIgiceriPayed),
  ayaleta: async (c) => ({ data: { amatangazo: await Mod_Umudugudu.amatangazoAll(vill(c)) } }),
  amatangazo: async (c) => ({ data: {
    amatangazo: await Mod_Umudugudu.amatangazoAll(vill(c)), data: await Mod_Umudugudu.selectAmatangazo(vill(c)) } }),
  async ibyaranzwe(c) {
    const row = first(await Mod_Umudugudu.selectForAnn(c.userdata('userid')));
    return { data: { amatangazo: await Mod_Umudugudu.amatangazoAll(vill(c)), data: await Mod_Umudugudu.selectIbyaranzwe(row.isibo_code) } };
  },
  async ongeramo_umuryango(c) {
    // The original saved every household in village 2 without an isibo (a database error). This form has no isibo
    // field and a household cannot be placed without one, so registration goes through UMS+, which asks for it.
    if (c.post('save')) {
      return { alert: "Andika umuryango muri UMS+ (hitamo isibo yawo). / Register the household in UMS+, where you choose its isibo.",
        redirect: '/app/households/new' };
    }
    return { data: { data: await Mod_Umudugudu.selectCategory(), insurance: await Mod_Umudugudu.selectInsurance() } };
  },
  imiryango: async (c) => ({ data: { data: await Mod_Umudugudu.selectFamily(vill(c)) } }),
  abagabo: async (c) => ({ data: { data: await Mod_Umudugudu.selectPeople(c.args.a, vill(c)) } }),
  abagore: async (c) => ({ data: { data: await Mod_Umudugudu.selectPeople(c.args.a, vill(c)) } }),
  urubyiruko: async (c) => ({ data: { data: await Mod_Umudugudu.selectYouth(vill(c)) } }),
  abana: async (c) => ({ data: { data: await Mod_Umudugudu.selectYouth(vill(c)) } }),
  async kwandika_umuyobozi(c) {
    const village_id = c.userdata('umudugudu');
    if (c.post('send')) {
      await Mod_Umudugudu.insertAdmin(village_id, c.post('firstname'), c.post('lastname'), c.post('nid'), c.post('phone'), c.post('isibo'));
      return { redirect: '/umudugudu/abagize_komite' };
    }
    return { data: { amasibo: await Mod_Umudugudu.selectAmasibo(village_id) } };
  },
  async add_akagoroba(c) {
    const village_id = c.userdata('umudugudu');
    if (c.post('send')) {
      await Mod_Umudugudu.insertAkagoroba(village_id, c.post('title'), c.post('desc'), c.post('participant'));
      return { redirect: '/umudugudu/akagoroba' };
    }
    return { data: { amasibo: await Mod_Umudugudu.selectAmasibo(village_id) } };
  },
  async edit_umuyobozi(c) {
    const village_id = c.userdata('umudugudu');
    if (c.principal.role !== 'SystemAdmin' && !(await Mod_Umudugudu.adminInVillage(c.args.id, vill(c)))) {
      return { alert: NOT_ALLOWED, redirect: '/umudugudu/abagize_komite' };
    }
    if (c.post('update')) {
      await audit(c.req, 'committee.update', 'ums_admin', c.args.id);
      await Mod_Umudugudu.updateAdmin(c.post('firstname'), c.post('lastname'), c.post('nid'), c.post('phone'), c.args.id, c.post('isibo'), c.post('user_id'));
      return { redirect: '/umudugudu/abagize_komite' };
    }
    return { data: { admin: await Mod_Umudugudu.viewAdmin(c.args.id), amasibo: await Mod_Umudugudu.selectAmasibo(village_id) } };
  },
  async guhindura_umwirondoro(c) {
    // The form's button is name="submit" (the original checked 'send', so the form never did anything).
    if (c.post('submit') || c.post('send')) {
      const userId = c.userdata('userid');
      if (userId == null || userId === '') return { redirect: LOGIN };
      const pass = c.post('newpassword');
      if (pass == null || pass === '' || pass !== c.post('password')) {
        return { alert: 'Passwords are empty or do not match, try again', redirect: '/umudugudu/guhindura_umwirondoro' };
      }
      const changedAt = await Mod_Umudugudu.updatePassword(userId, pass);
      if (changedAt) c.req.session.iat = changedAt.getTime();   // other sessions of this account end; this one stays
      await audit(c.req, 'password.change', 'user', userId);
      return { alert: 'Password changed', redirect: '/umudugudu/index' };
    }
    return { data: {} };
  },
  async kongeramo_isibo(c) {
    if (c.post('send')) {
      await Mod_Umudugudu.insertIsibo(c.post('isibo_name'), c.post('isibo_code'), vill(c));
      await audit(c.req, 'isibo.create', 'isibo', c.post('isibo_code'));
      return { redirect: '/umudugudu/index' };
    }
    return { data: {} };
  },
  async kuzuza_umuganda(c) {
    if (c.post('send')) {
      await Mod_Umudugudu.insertUmuganda(vill(c), c.post('title'), c.post('description'), c.post('itariki'), c.post('abitabiriye'),
        c.post('abagore'), c.post('abagabo'), c.post('urubyiruko'), c.post('agaciro'));
      await notifyAkagaliOfVillage(vill(c), { type: 'activity', title: 'Umuganda recorded',
        body: `${c.post('title') || 'Umuganda'} (${c.post('itariki') || 'no date'}), ${c.post('abitabiriye') || 0} participants.`, createdBy: c.principal.userId });
      return { redirect: '/umudugudu/index' };
    }
    return { data: { data: await LoginModel.selectAdminByUserId(c.userdata('userid')) } };
  },
  akagoroba: async (c) => ({ data: { data: await Mod_Umudugudu.selectAkagoroba(vill(c)) } }),
  async kureba_umuryango(c) {
    if (!(await canAccessHousehold(c.principal, c.args.userId))) return { alert: NOT_ALLOWED, redirect: '/Umudugudu/imiryango' };
    return { data: {
      family: await Mod_Umudugudu.selectFamily1(c.args.userId), data: await Mod_Umudugudu.selectFamilyDetails(c.args.userId),
      profile: await Mod_Isibo.householdProfile(c.args.userId) } };
  },
  async abagize_komite(c) { return { data: { admin: await Mod_Umudugudu.selectAdmin(c.userdata('umudugudu')) } }; },
  async soma(c) {
    const data = await Mod_Umudugudu.amatangazoOne(c.args.id, vill(c));
    if (!data) return { alert: NOT_ALLOWED, redirect: '/Umudugudu/ayaleta' };    // another village's announcement, or none
    return { data: { amatangazo: await Mod_Umudugudu.amatangazoAll(vill(c)), data } };
  },
  // original: $this->Mod_Umudugudu->soma() does not exist in Mod_Umudugudu -> PHP fatal error (HTTP 500)
  async read() { throw new Error('Call to undefined method Mod_Umudugudu::soma()'); },
  /** ORIGINAL BEHAVIOUR: do_upload() is called a second time by the elseif, which always fails once the
   *  temporary upload has been moved - so on success nothing is saved and an empty page is returned. */
  async do_upload_ikira(c) {
    const file = c.file('ufile');
    if (!doUpload(file, { dir: 'assets/uploads/umudugudu', allowed: 'pdf' })) {
      const row = first(await Mod_Umudugudu.selectForAnn(c.userdata('userid')));
      await Mod_Umudugudu.itangazo(c.post('title'), c.post('myTextarea'), '', row.isibo_code, c.userdata('userid'));
      await notifyAkagaliOfVillage(vill(c), { type: 'announcement', title: 'Announcement published', body: String(c.post('title') || '').slice(0, 200), createdBy: c.principal.userId });
      return { redirect: '/Umudugudu/ibyaranzwe' };
    }
    return { blank: true };
  },
  async do_upload(c) {
    let file;
    for (const f of c.files('files')) {
      const up = doUpload(f, { dir: 'assets/uploads/umuganda', allowed: 'jpg|jpeg|png|gif', fileName: String(Date.now() / 1000 | 0) + Math.random().toString(16).slice(2, 15) });
      if (up) { const pic = 'assets/uploads/umuganda/' + up.file_name; file = file ? file + ',' + pic : pic; }
    }
    await Mod_Umudugudu.saveFile(file);
    return { redirect: '/umudugudu/' };
  },
};

/** Umudugudu::umutekano / isuku / igiceri: "find" form shows who paid / did not pay for a year + month */
async function payedSearch(c, fn) {
  const village_id = c.userdata('umudugudu');
  if (c.post('find')) {
    const year = c.post('year');
    const month = c.post('month');
    const [payed, notPayed] = await fn(village_id, year, month);
    return { data: { payed, notPayed, year_payed: year, month_payed: month } };
  }
  return { data: {} };
}

/* ------------------------------------------------------------------ Isibo */
const isb = (c) => c.principal.isiboCode;
const isibo = {
  abashyitsi: async (c) => ({ data: { data: await Mod_Isibo.abashyitsi(isb(c)) } }),
  umuganda: async (c) => ({ data: { data: await Mod_Isibo.umuganda(c.principal.villageCode) } }),
  ayaleta: async () => ({ data: { amatangazo: await Mod_Isibo.amatangazoAll() } }),
  soma: async (c) => ({ data: { amatangazo: await Mod_Isibo.amatangazoAll(), data: await Mod_Isibo.amatangazoOne(c.args.id) } }),
  amatangazo: async (c) => ({ data: { amatangazo: await Mod_Isibo.amatangazoAll(), data: await Mod_Isibo.selectAmatangazo(isb(c)) } }),
  async ibyaranzwe(c) {
    const row = first(await Mod_Isibo.selectForAnn(c.userdata('userid')));
    return { data: { amatangazo: await Mod_Isibo.amatangazoAll(), data: await Mod_Isibo.selectIbyaranzwe(row.isibo_code) } };
  },
  async ongeramo_umuryango(c) {
    const data = { data: await Mod_Isibo.selectCategory(), insurance: await Mod_Isibo.selectInsurance() };
    const row = first(await Mod_Isibo.isibo(c.userdata('userid')));
    if (c.post('save')) {
      if (!row) return { alert: NOT_ALLOWED, redirect: '/Isibo/index' };
      if (c.post('comfirmPassword') != null && c.post('comfirmPassword') !== c.post('password')) {
        return { alert: "Amagambo y'ibanga ntabwo ahura. / The passwords do not match.", redirect: '/Isibo/ongeramo_umuryango' };
      }
      // the form field is spelled "houseNummber" in the page; accept both spellings
      const res = await viaService(() => registerHousehold(c.req, c.principal, {
        isibo_code: row.isibo_code, house: c.post('houseNumber') ?? c.post('houseNummber'), category_code: c.post('ubudehe'),
        insurance_id: c.post('insurance'), firstname: c.post('fname'), lastname: c.post('lname'), gender: c.post('sex'),
        dob: c.post('birthday'), nid: c.post('id'), phone: c.post('tel'), email: c.post('email'), username: c.post('uname'),
        password: c.post('password') }), '/Isibo/ongeramo_umuryango');
      if (res.refused) return res.refused;
      return { alert: 'Umuryango wanditswe neza. / Household registered.', redirect: '/Isibo/kureba_umuryango/' + res.ok.household_id };
    }
    return { data };
  },
  imiryango: async (c) => ({ data: { data: await Mod_Isibo.selectFamily(isb(c)) } }),
  abagabo: async (c) => ({ data: { data: await Mod_Isibo.selectPeaple(c.args.a, isb(c)) } }),
  abagore: async (c) => ({ data: { data: await Mod_Isibo.selectPeaple(c.args.a, isb(c)) } }),
  urubyiruko: async (c) => ({ data: { data: await Mod_Isibo.selectChild(isb(c)) } }),
  abana: async (c) => ({ data: { data: await Mod_Isibo.selectChild(isb(c)) } }),
  abaturage: async (c) => ({ data: { data: await Mod_Isibo.abaturage(isb(c)) } }),
  ubudehe: async (c) => ({ data: { data: await Mod_Isibo.ubudehe(isb(c)) } }),
  ubwishingizi: async (c) => ({ data: { data: await Mod_Isibo.ubwishingizi(isb(c)) } }),
  async kureba_umuryango(c) {
    if (!(await canAccessHousehold(c.principal, c.args.userId))) return { alert: NOT_ALLOWED, redirect: '/Isibo/imiryango' };
    const data = {
      family: await Mod_Isibo.selectFamily1(c.args.userId), data: await Mod_Isibo.selectFamilyDetails(c.args.userId),
      insurance: await Mod_Isibo.selectInsurance(), profile: await Mod_Isibo.householdProfile(c.args.userId) };
    if (c.post('save')) {
      const id = c.post('id');
      if (!(await canAccessHousehold(c.principal, id))) return { alert: NOT_ALLOWED, redirect: '/Isibo/imiryango' };
      const res = await viaService(() => addMember(c.req, c.principal, id, {
        firstname: c.post('fname'), lastname: c.post('lname'), phone: c.post('tel'), nid: c.post('nid'), email: c.post('email'),
        dob: c.post('dob'), relationship: c.post('isano'), gender: c.post('sex'), insurance_id: c.post('ins') }), '/isibo/kureba_umuryango/' + id);
      if (res.refused) return res.refused;
      return { redirect: '/isibo/kureba_umuryango/' + id };
    }
    return { data };
  },
  ibikorwaremezo: async (c) => ({ data: { data: await Mod_Isibo.igikorwa(c.args.id), pic: await Mod_Isibo.igikorwapic(c.args.id) } }),
  async read(c) {
    const row = first(await Mod_Isibo.soma(c.args.a));
    // a missing notice: the original read $row->ama_file of nothing (PHP notice, blank page); this port threw a 500
    if (!row) return { alert: 'Iri tangazo ntiribonetse. / Announcement not found.', redirect: '/Isibo/ayaleta' };
    return { data: { data: row.ama_file } };
  },
  async do_upload_ikira(c) {   // see umudugudu.do_upload_ikira for the (preserved) behaviour
    if (!doUpload(c.file('ufile'), { dir: 'assets/uploads/amatangazo', allowed: 'pdf' })) {
      const row = first(await Mod_Isibo.selectForAnn(c.userdata('userid')));
      await Mod_Isibo.itangazo(c.post('title'), c.post('myTextarea'), '', row.isibo_code, c.userdata('userid'));
      return { redirect: '/Isibo/ibyaranzwe' };
    }
    return { blank: true };
  },
  async do_upload_ibi(c) {
    const cat = c.post('category');
    const id = await Mod_Isibo.saveIgikorwa(c.post('name'), c.userdata('umudugudu'), c.post('contact'), c.post('myTextarea'), cat, c.post('owner'));
    for (const f of c.files('files')) {
      const up = doUpload(f, { dir: 'assets/uploads/ibikorwa', allowed: 'jpg|jpeg|png|gif', fileName: String(Date.now() / 1000 | 0) + Math.random().toString(16).slice(2, 15) });
      if (up) await Mod_Isibo.saveFile(id, 'assets/uploads/ibikorwa/' + up.file_name);
    }
    return { redirect: '/Isibo/' + cat };
  },
};
// Isibo::amaduka, amashuri, amavuriro, pharmacy ... all call Mod_Isibo->amashuri(village, category)
for (const [method, cat] of Object.entries({
  amaduka: 'amaduka', amashuri: 'amashuri', amavuriro: 'amavuriro', pharmacy: 'pharmacy', restaurent: 'restaurent',
  utubari: 'utubari', inganda: 'inganda', amasoko: 'amasoko', cooperative: 'cooperative', salon_de_coiffure: 'salon',
  amabanki: 'amabanki', insengero: 'amabanki', hoteli: 'hoteli' })) {
  isibo[method] = async (c) => ({ data: { data: await Mod_Isibo.amashuri(c.userdata('umudugudu'), cat) } });
}

/* ------------------------------------------------------------------ Akagari (cell) */
const cellOf = async (c) => first(await Mod_Akagari.akagali(c.userdata('umudugudu'))).c_cell_code;

const akagari = {
  async index(c) {
    const cell = await cellOf(c);
    const data = await Mod_Akagari.selectPeaple('male', cell);
    const data1 = await Mod_Akagari.selectPeaple('female', cell);
    return { data: { data, numberGabo: Array.isArray(data) ? data.length : 0, data1, numberGore: Array.isArray(data1) ? data1.length : 0 } };
  },
  abaturage: async (c) => ({ data: { data: await Mod_Akagari.abaturage(await cellOf(c)) } }),
  async abagize_komite(c) {
    const cell = await cellOf(c);
    return { data: { akagari: await Mod_Akagari.abayobozi(cell, 'Akagari'), umudugudu: await Mod_Akagari.abayobozi(cell, 'Umudugudu') } };
  },
  abashyitsi: async (c) => ({ data: { data: await Mod_Akagari.abashyitsi(await cellOf(c)) } }),
  async umuganda(c) {
    const cell = await cellOf(c);
    const vill = await Mod_Akagari.imidugudu(cell);
    const data = !c.post('submitt') ? await Mod_Akagari.umugandaAll(cell) : await Mod_Akagari.umugandaOne(c.post('umu'));
    return { data: { vill, data } };
  },
  ayaleta: async () => ({ data: { amatangazo: await Mod_Isibo.amatangazoAll() } }),
  soma: async (c) => ({ data: { amatangazo: await Mod_Isibo.amatangazoAll(), data: await Mod_Isibo.amatangazoOne(c.args.id) } }),
  amatangazo: async (c) => ({ data: { amatangazo: await Mod_Isibo.amatangazoAll(), data: await Mod_Akagari.selectAmatangazo(await cellOf(c)) } }),
  async ibyaranzwe(c) {
    const row = first(await Mod_Isibo.selectForAnn(c.userdata('userid')));
    return { data: { amatangazo: await Mod_Isibo.amatangazoAll(), data: await Mod_Isibo.selectIbyaranzwe(row.isibo_code) } };
  },
  igikorwa: async (c) => ({ data: { data: await Mod_Akagari.ibikorwa(await cellOf(c), c.args.name) } }),
  imiryango: async (c) => ({ data: { data: await Mod_Akagari.selectF(await cellOf(c)) } }),
  abagabo: async (c) => ({ data: { data: await Mod_Akagari.selectPeaple(c.args.a, await cellOf(c)) } }),
  abagore: async (c) => ({ data: { data: await Mod_Akagari.selectPeaple(c.args.a, await cellOf(c)) } }),
  abana: async (c) => ({ data: { data: await Mod_Akagari.abana(await cellOf(c)) } }),
  urubyiruko: async (c) => ({ data: { data: await Mod_Akagari.abana(await cellOf(c)) } }),
  kwandika_umuyobozi: async (c) => ({ data: { data: await Mod_Akagari.imidugudu(await cellOf(c)) } }),
  async emeza_umuyobozi(c) {
    return { data: { data: await Mod_Akagari.mudugudu(await cellOf(c), c.post('id')), vill: c.post('village') } };
  },
  async emeza_umuyobozi_data(c) {
    await Mod_Akagari.mudugudu_save(c.post('fname'), c.post('lname'), c.post('nid'), c.post('tel'), c.post('vill'), c.post('uname'), c.post('isibo'));
    return { redirect: '/akagari/abagize_komite' };
  },
  async kureba_umuryango(c) {
    if (!(await canAccessHousehold(c.principal, c.args.userId))) return { alert: NOT_ALLOWED, redirect: '/akagari/imiryango' };
    return { data: { family: await Mod_Isibo.selectFamily1(c.args.userId), data: await Mod_Isibo.selectFamilyDetails(c.args.userId),
      profile: await Mod_Isibo.householdProfile(c.args.userId) } };
  },
  // original: $id is undefined in this method (no URL argument)
  ibikorwaremezo: async () => ({ data: { data: await Mod_Isibo.igikorwa(undefined), pic: await Mod_Isibo.igikorwapic(undefined) } }),
  async do_upload_ikira(c) {
    if (!doUpload(c.file('ufile'), { dir: 'assets/uploads/amatangazo', allowed: 'pdf' })) {
      const row = first(await Mod_Isibo.selectForAnn(c.userdata('userid')));
      await Mod_Isibo.itangazo(c.post('title'), c.post('myTextarea'), '', row.isibo_code, c.userdata('userid'));
      return { redirect: '/akagari/ibyaranzwe' };
    }
    return { blank: true };
  },
};

/* ------------------------------------------------------------------ Family */
const orNull = (r) => (r ? r : null);
const family = {
  async abashyitsi(c) { return { data: { selected: orNull(await fm.getGuestsByLeaderId(c.userdata('leader_id'))) } }; },
  async dismiss(c) {
    if (!(await fm.guestBelongsTo(c.args.gid, c.userdata('leader_id')))) return { alert: NOT_ALLOWED, redirect: '/Family/abashyitsi' };
    await fm.dismissGuestById(c.args.gid, fm.getCurrentUnixDate());
    return { alert: 'Wemeje ko umushyitsi yatashye!', redirect: '/Family/abashyitsi' };
  },
  async amatangazo(c) { return { data: { selected: orNull(await fm.getAmatangazo(c.userdata('isibo'))) } }; },
  async ibyaranzwe(c) { return { data: { selected: orNull(await fm.getAnnouncements(c.userdata('leader_id'))) } }; },
  async igiceri(c) { return { data: { selected: orNull(await fm.getIgiceriByLeaderId(c.userdata('leader_id'))) } }; },
  async ejoheza(c) { return { data: { selected: orNull(await fm.getEjohezaByLeaderId(c.userdata('leader_id'))) } }; },
  async isuku(c) { return { data: { selected: orNull(await fm.getIsukuByLeaderId(c.userdata('leader_id'))) } }; },
  async umutekano(c) { return { data: { selected: orNull(await fm.getUmutekanoByLeaderId(c.userdata('leader_id'))) } }; },
  async umuganda(c) { return { data: { selected: orNull(await fm.getUmugandaReport(c.userdata('isibo'))) } }; },
  async umuryango(c) { return { data: { results: orNull(await fm.getFamilyMembers(c.userdata('leader_id'))) } }; },
  async kuranga(c) {
    if (c.post('savefile')) {
      const leader_id = c.userdata('leader_id');
      const regDate = fm.getCurrentUnixDate();
      const file = c.file('ifoto');
      const ext = file && file.originalname ? (file.originalname.split('.').pop() || '') : '';
      const newName = 'anno_' + regDate + '.' + ext;
      let pic;
      let msg;
      const up = file && doUploadAny(file, { dir: 'assets/uploads/announcements', fileName: 'anno_' + regDate });
      if (!up) { pic = './assets/uploads/announcements/no_foto.png'; msg = 'Byoherejwe ariko ifoto ntibashije kubikwa!'; }
      else { pic = './assets/uploads/announcements/' + newName; msg = 'Kurangisha Byoherejwe neza!'; }
      await fm.saveAnnouncement(leader_id, c.post('title'), c.post('body'), pic, regDate);
      return { alert: msg, redirect: '' };         // window.location = ''  -> reload the same page
    }
    return { data: {} };
  },
  async kwandika_umushyitsi(c) {
    if (c.post('register')) {
      await fm.registerGuest(c.userdata('leader_id'), c.post('firstname'), c.post('lastname'), c.post('phone'), c.post('nid'), c.post('address'), fm.getCurrentUnixDate());
      return { alert: 'Umushyitsi Yanditwe Neza!', redirect: 'Abashyitsi' };   // relative URL, as in the original
    }
    return { data: {} };
  },
  async invoice(c) {
    const { table, transaction } = c.args;
    if (table !== '' && transaction !== '') {
      if (!(await fm.transactionBelongsTo(transaction, c.userdata('leader_id')))) return { alert: NOT_ALLOWED, redirect: '/Family/kwishyura' };
      return { data: {
        table, selected: orNull(await fm.getInvoice(table, transaction)),
        address: orNull(await fm.getAddressByLeaderId(c.userdata('leader_id'))) } };
    }
    return { redirect: '/' };
  },
  /** pay/comfirmPay view */
  async makepayment(c) {
    let amount; let amezi; let title; let amt;
    if (c.post('pay')) { amezi = c.post('amezi'); title = c.post('title'); amt = c.post('amount'); amount = (parseInt(amezi, 10) || 0) * amt; }
    return { data: { total: amount, title: 'Kwishyura ' + title, table: title, amount: amt, amezi } };
  },
  /** saves the transaction, then starts the Paypack cash-in (pay/cashin view) */
  async confirmpay(c) {
    if (!c.isPost) return { blank: true };
    const amezi = c.post('amezi');
    const trx_ref = 'TRX' + Math.floor(Date.now() / 1000);
    const amount = c.post('amt');
    const table = c.post('table');
    const tel = c.post('tel');
    const saved = await fm.saveTransaction(trx_ref, c.userdata('leader_id'), table, amezi, amount, fm.getCurrentUnixDate());
    if (saved) {
      const cashin = await paypack.cashinAccount().Cashin({ phone: tel, amount });
      if (cashin && cashin.ref) {
        c.setUserdata({ ref: cashin.ref, id: trx_ref });
        return { data: { started: true } };
      }
      return { data: { started: false } };        // original printed "no tra"
    }
    return { alert: 'Kwishyura ntabwo bikunze, Ongera ugerageze!', redirect: '/Family/kwishyura' };
  },
  /** called every second by pay/cashin: pay/one1 -> pay/calc */
  async loadpayment(c) {
    const ref = c.userdata('ref');
    if (ref == null || ref === '') {
      return { alert: 'Kwishyura ntabwo bikunze, Ongera ugerageze!', redirect: '/Family/kwishyura' };
    }
    const trx_id = c.userdata('id');
    const events = await paypack.mainAccount().Events({ ref });
    let i = 0;
    for (const event of (events && events.transactions) || []) {
      for (const [key, value] of Object.entries(event.data || {})) {
        if (key !== 'status') continue;
        i++;
        if (i !== 1) continue;
        if (value === 'failed') {
          await fm.updateTransaction(trx_id, 'failed');
          return { alert: 'Igikorwa Cyahagaze! Ongera utangire.', redirect: '/family/kwishyura' };
        }
        if (value === 'pending') return { pending: true };
        if (value === 'successful') {
          await fm.updateTransaction(trx_id, 'success');
          const leader_id = c.userdata('leader_id');
          const trans = first(await fm.getTransactionById(trx_id));
          const monthCount = trans.trs_months_count;
          if (trans.trs_title === 'Umutekano') await fm.saveUmutekanoTrans(leader_id, trx_id, monthCount);
          else if (trans.trs_title === 'Isuku') await fm.saveIsukuTrans(leader_id, trx_id, monthCount);
          else if (trans.trs_title === 'Igiceri') await fm.saveIgiceriTrans(leader_id, trx_id, monthCount);
          else if (trans.trs_title === 'Ejo Heza') await fm.saveEjohezaTrans(leader_id, trx_id, monthCount);
          return { alert: 'Kwishyura Byagenze neza!', redirect: '/Family/kwishyura' };
        }
      }
    }
    return { blank: true };
  },
};

module.exports = { login, logout, umudugudu, isibo, akagari, family };
