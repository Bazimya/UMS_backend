'use strict';
// Port of application/views/huska/lib (Paypack mobile-money client, https://payments.paypack.rw/api/).
// Credentials come from environment variables; the original had them hard-coded in the view files.
const BASE = process.env.PAYPACK_API_BASE || 'https://payments.paypack.rw/api/';

class Paypack {
  /** @param {{client_id:string, client_secret:string}} secrets */
  constructor(secrets) { this.secrets = secrets; this.access = null; this.refresh = null; }

  async _authorize() {
    const r = await fetch(BASE + 'auth/agents/authorize', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(this.secrets) });
    const body = await r.json();
    if (r.status === 200) { this.access = body.access; this.refresh = body.refresh; }
    return body;
  }

  async _request(method, url, { json, query } = {}) {
    if (!this.access) await this._authorize();
    const doFetch = () => fetch(BASE + url + (query ? '?' + new URLSearchParams(query) : ''), {
      method, headers: { Authorization: this.access, ...(json ? { 'Content-Type': 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : undefined });
    let r = await doFetch();
    if (r.status === 401 && this.refresh) {            // expired token -> refresh once, retry
      const rr = await fetch(BASE + 'auth/refresh/' + this.refresh, { headers: { Authorization: this.access } });
      if (rr.status === 200) { const b = await rr.json(); this.access = b.access; this.refresh = b.refresh; }
      r = await doFetch();
    }
    return r.json();
  }

  async Cashin({ phone, amount }) {
    if (phone === undefined) return { message: "property 'phone' is required" };
    if (amount === undefined) return { message: "property 'amount' is required" };
    amount = parseInt(amount, 10) || 0;
    if (100 > amount) return { message: 'Minimum amount to cashin is 100 Rwf' };
    return this._request('POST', 'transactions/cashin', { json: { amount, number: phone } });
  }

  async Cashout({ phone, amount }) {
    if (phone === undefined) return { message: "property 'phone' is required" };
    if (amount === undefined) return { message: "property 'amount' is required" };
    amount = parseInt(amount, 10) || 0;
    if (100 > amount) return { message: 'Minimum amount to cashout is 100 Rwf' };
    return this._request('POST', 'transactions/cashout', { json: { amount, number: phone } });
  }

  Events(filters) { return this._request('GET', 'events/transactions', { query: filters }); }
  Me() { return this._request('GET', 'merchants/me'); }
}

/** The original used two different Paypack accounts: one for cash-in/status (calc.php) ... */
const cashinAccount = () => new Paypack({
  client_id: process.env.PAYPACK_CASHIN_CLIENT_ID, client_secret: process.env.PAYPACK_CASHIN_CLIENT_SECRET });
const mainAccount = () => new Paypack({
  client_id: process.env.PAYPACK_MAIN_CLIENT_ID, client_secret: process.env.PAYPACK_MAIN_CLIENT_SECRET });

module.exports = { Paypack, cashinAccount, mainAccount };
