'use strict';
// Small PHP-compatibility helpers used by the ported controllers/models.

/** PHP date(format, unixTimestamp) - default timezone UTC (the original php.ini default). */
function date(format, ts) {
  const d = ts === undefined ? new Date() : new Date(Number(ts) * 1000);
  const pad = (n, l = 2) => String(n).padStart(l, '0');
  const D = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const M = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const h12 = d.getUTCHours() % 12 || 12;
  const map = {
    d: pad(d.getUTCDate()), j: d.getUTCDate(), D: D[d.getUTCDay()].slice(0, 3), l: D[d.getUTCDay()],
    m: pad(d.getUTCMonth() + 1), n: d.getUTCMonth() + 1, M: M[d.getUTCMonth()].slice(0, 3), F: M[d.getUTCMonth()],
    Y: d.getUTCFullYear(), y: String(d.getUTCFullYear()).slice(-2),
    H: pad(d.getUTCHours()), G: d.getUTCHours(), h: pad(h12), g: h12, i: pad(d.getUTCMinutes()), s: pad(d.getUTCSeconds()),
    A: d.getUTCHours() < 12 ? 'AM' : 'PM', a: d.getUTCHours() < 12 ? 'am' : 'pm',
  };
  let out = '';
  for (let i = 0; i < format.length; i++) {
    const c = format[i];
    if (c === '\\') { out += format[++i] || ''; continue; }
    out += c in map ? map[c] : c;
  }
  return out;
}

/** gmdate("l jFY h:i:s A") - stored in ums_amatangazo.ama_created_on */
const gmdate = date;

module.exports = { date, gmdate };
