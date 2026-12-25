const path0 = require('path');
// Secrets (e.g. GEMINI_API_KEYS) live outside the repo in data/.env.
try { process.loadEnvFile(process.env.ENV_FILE || path0.join(__dirname, 'data', '.env')); } catch {}
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const crypto = require('crypto');
const { db, listAreas, areaByKey, insertArea } = require('./lib/db');
const { addJob, retryJob, startQueue } = require('./lib/ingest');
const match = require('./lib/match');

const app = express();
const PORT = Number(process.env.PORT || 3580);
const uploadDir = path.join(__dirname, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });
const MIME_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf' };
const upload = multer({
  storage: multer.diskStorage({
    destination: uploadDir,
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(5).toString('hex')}${MIME_EXT[file.mimetype] || '.jpg'}`)
  }),
  limits: { fileSize: 80 * 1024 * 1024, files: 100 },
  fileFilter: (_req, file, cb) => cb(null, Boolean(MIME_EXT[file.mimetype]))
});

// Only admins can upload rolls or see the upload queue and GP requests. Each admin (ADMIN_EMAILS, comma separated) logs in with
// their email and a password set by email OTP; until then the password is ADMIN_PASSWORD from data/.env, which also stays the
// x-admin-key for local scripts.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS ?? process.env.ADMIN_EMAIL ?? 'shivlalbainslaofficial@gmail.com,ajeetbainslaofficial@gmail.com')
  .split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
const adminEmail = e => (ADMIN_EMAILS.includes(String(e || '').trim().toLowerCase()) ? String(e).trim().toLowerCase() : '');
db.exec(`CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)`);
const setting = k => (db.prepare('SELECT v FROM settings WHERE k=?').get(k) || {}).v || '';
const pwKey = email => `admin_password_hash:${email}`;
const hashPassword = pw => { const salt = crypto.randomBytes(16).toString('hex'); return `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`; };
const scrypt = require('util').promisify(crypto.scrypt);
const checkPassword = async (email, pw) => {
  const h = setting(pwKey(email));
  if (!h) return !!ADMIN_PASSWORD && same(pw, ADMIN_PASSWORD);
  const [salt, key] = h.split(':');
  return crypto.timingSafeEqual(await scrypt(pw, salt, 64), Buffer.from(key, 'hex'));
};
const adminToken = email => ADMIN_PASSWORD && adminEmail(email)
  ? crypto.createHmac('sha256', ADMIN_PASSWORD).update(`voter-admin:${email}:${setting(pwKey(email))}`).digest('hex') : '';
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const isLocal = req => /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(req.socket.remoteAddress || '') && !req.headers['x-forwarded-for'];
const isAdmin = req => {
  if (!ADMIN_PASSWORD) return false;
  const c = /(?:^|;\s*)adm=([A-Za-z0-9_-]+)\.([0-9a-f]+)/.exec(req.headers.cookie || '');
  const t = c && adminToken(Buffer.from(c[1], 'base64url').toString());
  return (t && same(c[2], t)) || (isLocal(req) && same(String(req.headers['x-admin-key'] || ''), ADMIN_PASSWORD));
};
const adminOnly = (req, res, next) => isAdmin(req) ? next() : res.status(401).json({ error: 'Admin login required.' });
db.exec(`CREATE TABLE IF NOT EXISTS gp_requests (id INTEGER PRIMARY KEY, gp TEXT NOT NULL, district TEXT, name TEXT, phone TEXT, done INTEGER DEFAULT 0, at TEXT DEFAULT CURRENT_TIMESTAMP)`);

app.disable('x-powered-by');
app.set('trust proxy', 'loopback');
app.use(express.json({ limit: '1mb' }));
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: 0 }));

app.use('/api', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

// Seed GPs (inserted once into the `areas` table; GPs found in uploaded PDFs are added there automatically).
// Order = order in the menu. `home: true` opens on the home page (defaults to the first entry).
const AREA_LIST = [
  { key: 'jhareesa', name: 'Jhareesa', district: 'Karauli', samiti: 'Todabhim', home: true, aliases: 'jhareesa jharisa jharesa jhareesha jharisha jhadisa झरीसा झारीसा झरिसा झरीशा झाड़ीसा झाडीसा' },
  { key: 'ladpura', name: 'Ladpura, Surgarh', district: 'Sawai Madhopur', samiti: 'Bamanwas', aliases: 'ladpura laadpura surgarh soorgarh लाडपुरा सूरगढ़ सुरगढ़' },
  { key: 'kheldi', name: 'Kheldi', district: 'Sawai Madhopur', samiti: 'Bamanwas', aliases: 'kheldi khedli khelri khedi खेलड़ी खेलडी खेडली खेड़ली' },
  { key: 'ghudla', name: 'Ghudla', district: 'Sawai Madhopur', samiti: 'Bamanwas', aliases: 'ghudla ghurla gudla घुड़ला घुडला' },
  { key: 'piplai', name: 'Piplai', district: 'Sawai Madhopur', samiti: 'Bamanwas', aliases: 'piplai pipalai peeplai pipli पिपलाई पीपलाई' },
  { key: 'talawara', name: 'Talawara', district: 'Sawai Madhopur', samiti: 'Gangapur City', aliases: 'talawara talawada talavada talavara तलावडा तलावड़ा' },
  { key: 'macchipura', name: 'Macchipura', district: 'Sawai Madhopur', samiti: 'Gangapur City', aliases: 'macchipura machhipura machipura machchhipura मच्छीपुरा मछीपुरा' },
  { key: 'meenapada', name: 'Meena Pada', district: 'Sawai Madhopur', samiti: 'Gangapur City', aliases: 'meenapada minapada meenapara minapara मीनापाडा मीणापाडा मीनापाड़ा मीणापाड़ा' },
  { key: 'hingotiya', name: 'Hingotiya', district: 'Sawai Madhopur', samiti: 'Gangapur City', aliases: 'hingotiya hingotia hingoteeya hingotya हिंगोटिया हिंगोटीया हींगोटिया हिगोटिया' },
  { key: 'anatpura', name: 'Anatpura', district: 'Jaipur', samiti: 'Tunga', aliases: 'anatpura anantpura anatapura anatpur अणतपुरा अनंतपुरा अनतपुरा अणतपूरा' },
  { key: 'medi', name: 'Medi', district: 'Sawai Madhopur', samiti: 'Wajeerpur', aliases: 'medi maidi mendi meri मैडी मेडी मैड़ी मेड़ी' },
  { key: 'kunkatakalan', name: 'Kunkata Kalan', district: 'Sawai Madhopur', samiti: 'Gangapur City', aliases: 'kunkatakalan kunkata kunkatta kunkta कुनकटाकलां कुनकटा कुंकटा कुनकटाकला' }
];
AREA_LIST.forEach((a, i) => insertArea.run({ ...a, sort: i * 10 }));
for (const a of AREA_LIST) db.prepare("UPDATE areas SET district=CASE WHEN district='' THEN ? ELSE district END, samiti=CASE WHEN samiti='' THEN ? ELSE samiti END WHERE key=?").run(a.district, a.samiti, a.key);
if (!db.prepare('SELECT 1 FROM areas WHERE home=1').get()) db.prepare('UPDATE areas SET home=1 WHERE key=?').run((AREA_LIST.find(a => a.home) || AREA_LIST[0]).key);
// GPs shown as quick buttons on the home page, in this order.
const PINNED = ['jhareesa', 'hingotiya', 'anatpura', 'medi', 'kunkatakalan'];
const homeArea = () => (db.prepare('SELECT key FROM areas WHERE home=1').get() || listAreas()[0] || {}).key;
const areaOf = req => { const a = String((req.query && req.query.area) || (req.body && req.body.area) || ''); return areaByKey(a) ? a : homeArea(); };

app.get('/api/areas', (_req, res) => {
  const counts = Object.fromEntries(db.prepare('SELECT area, COALESCE(SUM(record_count),0) voters FROM pages GROUP BY area').all().map(r => [r.area, r.voters]));
  // GPs with no voter data yet stay out of the menu (pinned ones always show), and the home page falls back to the first GP that has data.
  const areas = listAreas().map(a => ({ key: a.key, name: a.name, district: a.district, samiti: a.samiti, aliases: a.aliases, home: !!a.home, pinned: PINNED.includes(a.key) ? PINNED.indexOf(a.key) + 1 : 0, voters: counts[a.key] || 0 })).filter(a => a.voters > 0 || a.pinned);
  const home = (areas.find(a => a.key === homeArea()) || areas[0] || { key: homeArea() }).key;
  res.json({ home, areas });
});

app.get('/api/stats', (req, res) => {
  const area = areaOf(req);
  const row = db.prepare(`SELECT COUNT(*) pages, COALESCE(SUM(record_count),0) voters,
    COALESCE(SUM(status='processing'),0) processing, COALESCE(SUM(status='error'),0) errors FROM pages WHERE area=?`).get(area);
  const wards = db.prepare("SELECT DISTINCT ward_no FROM pages WHERE status='ready' AND ward_no<>'' AND area=? ORDER BY CAST(ward_no AS INTEGER)").all(area).map(x => x.ward_no);
  res.json({ ...row, area, areas: Object.fromEntries(listAreas().map(a => [a.key, a.name])), wards, slips: slipStats(area) });
});

const areaVoters = db.prepare(`SELECT v.*, p.total_pages, p.assembly_name, p.polling_station, p.stored_file, p.area
  FROM voters v JOIN pages p ON p.id=v.page_id WHERE p.area=?`);
const areaSig = db.prepare(`SELECT count(*) c, max(v.id) m, total(length(v.name)+length(coalesce(v.relative_name,''))+length(coalesce(v.village,''))+length(coalesce(v.name_alt,''))+length(coalesce(v.relative_alt,''))) l
  FROM voters v JOIN pages p ON p.id=v.page_id WHERE p.area=?`);

// Each field keeps its other OCR readings (name_alt, '|' separated) so a misread spelling still finds the voter.
const alts = (main, alt) => [main, ...String(alt || '').split('|')].map(s => match.words(s)).filter(w => w.length);
const best = (qw, list) => Math.max(0, ...list.map(fw => match.fieldScore(qw, fw)));
// Voters are cached per Gram Panchayat (most recently used first) so memory stays bounded as districts are added.
const CACHE_AREAS = 40;
const cache = new Map();
function areaRows(area) {
  const sig = JSON.stringify(areaSig.get(area));
  let c = cache.get(area);
  cache.delete(area);
  if (!c || c.sig !== sig) c = { sig, rows: areaVoters.all(area).map(v => ({ ...v, nw: alts(v.name, v.name_alt), rw: alts(v.relative_name, v.relative_alt) })) };
  cache.set(area, c);
  if (cache.size > CACHE_AREAS) cache.delete(cache.keys().next().value);
  return c.rows;
}
const order = (x, y) => y.score - x.score || Number(x.ward_no) - Number(y.ward_no) ||
  (Number(x.page_no) || 999) - (Number(y.page_no) || 999) || Number(x.serial_no) - Number(y.serial_no);
const clean = ({ nw, rw, name_alt, relative_alt, name_norm, relative_norm, name_key, relative_key, ...v }) => v;

// Slip status is keyed by Voter ID (falls back to page+serial) so it survives re-OCR of a page and covers duplicate rows.
const slipKey = v => String(v.voter_id || '').replace(/\s/g, '').toUpperCase() || `P${v.page_id}-S${v.serial_no}`;
const slipMap = () => new Map(db.prepare('SELECT * FROM slips').all().map(s => [s.vkey, s]));
const withSlip = () => { const m = slipMap(); return v => { const s = m.get(slipKey(v)); return { ...clean(v), slip: s ? { at: s.given_at, by: s.given_by } : null }; }; };
function slipStats(area) {
  const m = slipMap(), seen = new Set(), wards = {};
  let given = 0;
  for (const v of areaRows(area)) {
    const k = slipKey(v);
    const w = wards[v.ward_no] || (wards[v.ward_no] = { total: 0, given: 0, seen: new Set() });
    if (!w.seen.has(k)) { w.seen.add(k); w.total++; if (m.has(k)) w.given++; }
    if (seen.has(k)) continue;
    seen.add(k);
    if (m.has(k)) given++;
  }
  for (const w of Object.values(wards)) delete w.seen;
  return { total: seen.size, given, wards };
}

const slipHits = new Map(), searchHits = new Map(), wardHits = new Map(), sourceHits = new Map();
const tries = (map, req, max, ms) => { const t = (map.get(req.ip) || []).filter(x => Date.now() - x < ms); if (t.length >= max) return false; map.set(req.ip, [...t, Date.now()]); return true; };

app.post('/api/slip', (req, res) => {
  if (!tries(slipHits, req, 60, 60e3)) return res.status(429).json({ error: 'Too many requests. Wait a moment.' });
  const v = db.prepare('SELECT v.page_id, v.serial_no, v.voter_id, p.area FROM voters v JOIN pages p ON p.id=v.page_id WHERE v.id=?').get(Number(req.body && req.body.id));
  if (!v) return res.status(404).json({ error: 'Voter not found' });
  const k = slipKey(v), given = !!req.body.given, by = String(req.body.by || '').trim().slice(0, 40) || null;
  if (given) db.prepare('INSERT INTO slips(vkey, given_by) VALUES(?, ?) ON CONFLICT(vkey) DO NOTHING').run(k, by);
  else db.prepare('DELETE FROM slips WHERE vkey=?').run(k);
  db.prepare('INSERT INTO slip_log(vkey, given, by_name) VALUES(?, ?, ?)').run(k, given ? 1 : 0, by);
  const s = db.prepare('SELECT * FROM slips WHERE vkey=?').get(k);
  res.json({ slip: s ? { at: s.given_at, by: s.given_by } : null, stats: slipStats(v.area) });
});

app.get('/api/ward/:ward', (req, res) => {
  if (!tries(wardHits, req, 60, 60e3)) return res.status(429).json({ error: 'Too many requests. Wait a moment.' });
  const ward = String(req.params.ward).trim(), area = areaOf(req);
  const rows = areaRows(area).filter(v => v.ward_no === ward).map(v => ({ ...v, score: 0 })).sort(order);
  res.json({ ward, count: rows.length, results: rows.map(withSlip()) });
});

// Strict hits first; when they are few, append loose "similar" hits (spelling/OCR variants) below them.
const SIMILAR_MAX = 40;
function withSimilar(strict, voters, looseFn) {
  if (strict.length >= 15) return strict;
  const have = new Set(strict.map(v => v.id)), sim = [];
  for (const v of voters) {
    if (have.has(v.id)) continue;
    const s = looseFn(v);
    if (s >= 45) sim.push({ ...v, score: s, similar: true });
  }
  return strict.concat(sim.sort(order).slice(0, SIMILAR_MAX));
}
const loose = (qw, list) => Math.max(0, ...list.map(fw => match.looseScore(qw, fw)));

function nameRelative(voters, nq, rq) {
  const rows = [];
  for (const v of voters) {
    const a = best(nq, v.nw);
    if (!a) continue;
    const b = best(rq, v.rw);
    const near = b ? 0 : Math.round(40 * Math.max(0, ...v.rw.flat().map(w => Math.max(...rq.map(r => match.sim(r, w))))));
    rows.push({ ...v, score: a + (b ? b + 50 : near), rel_match: b > 0 });
  }
  rows.sort(order);
  const exact = rows.filter(r => r.rel_match);
  // Voter name misread but relative matches: listed as similar.
  const out = withSimilar(rows, voters, v => { const b = best(rq, v.rw); return b ? Math.round((b + loose(nq, v.nw)) / 2) : 0; });
  return { exact: exact.length > 0, results: out };
}

app.get('/api/search', (req, res) => {
  if (!tries(searchHits, req, 90, 60e3)) return res.status(429).json({ error: 'Too many requests. Wait a moment.' });
  const latin = s => String(s || '').replace(/[०-९]/g, d => d.charCodeAt(0) - 0x966);
  const q = latin(String(req.query.q || '').trim().slice(0, 120));
  const rel = String(req.query.rel || '').trim().slice(0, 120);
  const ward = String(req.query.ward || '').trim(), area = areaOf(req);
  const voters = () => areaRows(area).filter(v => !ward || v.ward_no === ward);
  const send = (extra, rows) => res.json({ query: q, rel, ...extra, results: rows.slice(0, 160).map(withSlip()) });
  if (rel.length >= 2) {
    const rq = match.words(rel);
    if (q.length < 2) {
      const vs = voters();
      const strict = vs.map(v => ({ ...v, score: best(rq, v.rw) })).filter(v => v.score).sort(order);
      return send({ mode: 'relative' }, withSimilar(strict, vs, v => loose(rq, v.rw)));
    }
    const r = nameRelative(voters(), match.words(q), rq);
    return send({ mode: 'name+relative', exact: r.exact }, r.results);
  }
  if (q.length < 2) return res.json({ query: q, results: [] });
  if (/^\d+$/.test(q)) {
    const rows = voters().filter(v => latin(v.serial_no) === q || latin(v.house_no) === q).map(v => ({ ...v, score: latin(v.serial_no) === q ? 100 : 50 }));
    return send({}, rows.sort(order).slice(0, 80));
  }
  // Voter IDs come as ABC1234567 or in the old RJ/12/345/678901 form.
  const idKey = s => latin(s).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (/\d/.test(q) && (/^[a-z0-9]+$/i.test(q) || /^[a-z]{2,4}[\s\/-]*\d[\d\s\/-]*$/i.test(q))) {
    const id = idKey(q);
    const rows = voters().filter(v => idKey(v.voter_id).includes(id)).map(v => ({ ...v, score: 100 }));
    return send({}, rows.sort(order).slice(0, 80));
  }
  const parts = q.split(/\s*[-\u2013\u2014\/]+\s*/).filter(Boolean);
  if (parts.length >= 2) {
    const r = nameRelative(voters(), match.words(parts[0]), match.words(parts.slice(1).join(' ')));
    return send({ mode: 'name+relative', exact: r.exact }, r.results);
  }
  const qw = match.words(q), vs = voters();
  const rows = [];
  for (const v of vs) {
    const a = best(qw, v.nw), b = best(qw, v.rw) * 0.9;
    if (a || b) rows.push({ ...v, score: Math.max(a, b), matched: a >= b ? 'name' : 'relative' });
  }
  send({}, withSimilar(rows.sort(order).slice(0, 120), vs, v => Math.max(loose(qw, v.nw), loose(qw, v.rw) * 0.9)));
});

app.get('/api/source/:id', (req, res) => {
  if (!tries(sourceHits, req, 30, 60e3)) return res.status(429).json({ error: 'Too many requests. Wait a moment.' });
  const row = db.prepare('SELECT p.stored_file FROM voters v JOIN pages p ON p.id=v.page_id WHERE v.id=?').get(Number(req.params.id));
  if (!row) return res.sendStatus(404);
  const file = path.join(uploadDir, path.basename(row.stored_file));
  res.setHeader('Cache-Control', 'private, max-age=3600');
  if (fs.existsSync(file)) return res.sendFile(file);
  const m = /^([0-9a-f]{16})-p-(\d+)\.jpg$/.exec(path.basename(row.stored_file));
  const pdf = m && path.join(uploadDir, `${m[1]}.pdf`);
  if (!pdf || !fs.existsSync(pdf)) return res.sendStatus(404);
  const n = String(Number(m[2]));
  execFile('pdftoppm', ['-r', '150', '-jpeg', '-jpegopt', 'quality=70', '-f', n, '-l', n, '-singlefile', pdf],
    { encoding: 'buffer', maxBuffer: 32 << 20, timeout: 60000 },
    (e, out) => (e || !out.length ? res.sendStatus(500) : res.type('jpeg').send(out)));
});

app.get('/api/admin', (req, res) => res.json({ admin: isAdmin(req) }));
const setAdminCookie = (res, email) => res.setHeader('Set-Cookie', `adm=${Buffer.from(email).toString('base64url')}.${adminToken(email)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${180 * 86400}`);
const bodyStr = (req, k) => String((req.body && req.body[k]) || '').trim();
const logins = new Map();
app.post('/api/admin/login', async (req, res) => {
  if (!tries(logins, req, 10, 15 * 60e3)) return res.status(429).json({ error: 'Too many tries. Wait 15 minutes.' });
  const email = adminEmail(bodyStr(req, 'email'));
  const h = email && setting(pwKey(email));
  const ok = email && adminToken(email) && await checkPassword(email, String((req.body && req.body.password) || '')) && setting(pwKey(email)) === h;
  if (!ok) return res.status(401).json({ error: 'Wrong email or password.' });
  setAdminCookie(res, email);
  res.json({ admin: true });
});

// Password reset: a 6-digit code is emailed (Brevo) to the admin's email; with it the admin sets a new password.
async function sendMail(to, subject, html) {
  if (!process.env.BREVO_API_KEY) return false;
  try {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sender: { name: 'Voter Search', email: process.env.MAIL_FROM || ADMIN_EMAILS[0] }, to: [{ email: to }], subject, htmlContent: html })
    });
    return r.ok;
  } catch { return false; }
}
const otps = new Map();
const otpAsks = new Map(), otpChecks = new Map();
app.post('/api/admin/otp', async (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(503).json({ error: 'Admin login is not set up on this server.' });
  if (!tries(otpAsks, req, 5, 3600e3)) return res.status(429).json({ error: 'Too many codes asked. Try again in 1 hour.' });
  const email = adminEmail(bodyStr(req, 'email'));
  if (!email) return res.json({ ok: true });
  const old = otps.get(email);
  if (old && Date.now() - old.sent < 60e3) return res.status(429).json({ error: 'Wait 1 minute before asking for a new code.' });
  const code = String(crypto.randomInt(100000, 1000000));
  otps.set(email, { hash: crypto.createHash('sha256').update(code).digest('hex'), exp: Date.now() + 10 * 60e3, sent: Date.now(), tries: 0 });
  const sent = await sendMail(email, `Voter Search admin code: ${code}`,
    `<div style="font-family:Arial,sans-serif;padding:20px"><h2 style="color:#1769ff">Voter Search</h2><p>Your password reset code is</p><p style="font-size:32px;letter-spacing:6px;font-weight:bold">${code}</p><p style="color:#666">Valid for 10 minutes. If you did not ask for this, ignore this email.</p></div>`);
  if (!sent) { otps.delete(email); return res.status(502).json({ error: 'Could not send the email. Try again.' }); }
  res.json({ ok: true });
});
app.post('/api/admin/reset', (req, res) => {
  if (!tries(otpChecks, req, 10, 3600e3)) return res.status(429).json({ error: 'Too many tries. Try again in 1 hour.' });
  const pw = String((req.body && req.body.password) || '');
  if (pw.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  const email = adminEmail(bodyStr(req, 'email')), otp = email && otps.get(email);
  if (!otp || otp.exp < Date.now() || otp.tries >= 5) { if (email) otps.delete(email); return res.status(401).json({ error: 'Code expired. Ask for a new code.' }); }
  if (!same(crypto.createHash('sha256').update(bodyStr(req, 'code')).digest('hex'), otp.hash)) { otp.tries++; return res.status(401).json({ error: 'Wrong code.' }); }
  otps.delete(email);
  db.prepare('INSERT INTO settings(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(pwKey(email), hashPassword(pw));
  setAdminCookie(res, email);
  res.json({ admin: true });
});
app.post('/api/admin/logout', (_req, res) => { res.setHeader('Set-Cookie', 'adm=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0'); res.json({ admin: false }); });

const asked = new Map();
app.post('/api/requests', (req, res) => {
  const f = k => String((req.body && req.body[k]) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const gp = f('gp');
  if (gp.length < 2) return res.status(400).json({ error: 'Write the Gram Panchayat name.' });
  const t = (asked.get(req.ip) || []).filter(x => Date.now() - x < 3600e3);
  if (t.length >= 10) return res.status(429).json({ error: 'Too many requests. Try again later.' });
  asked.set(req.ip, [...t, Date.now()]);
  db.prepare('INSERT INTO gp_requests(gp, district, name, phone) VALUES(?,?,?,?)').run(gp, f('district'), f('name'), f('phone').replace(/[^\d+ ]/g, '').slice(0, 15));
  res.json({ ok: true });
});
app.get('/api/requests', adminOnly, (_req, res) => res.json({ requests: db.prepare('SELECT * FROM gp_requests ORDER BY done, id DESC LIMIT 100').all() }));
app.post('/api/requests/:id/done', adminOnly, (req, res) => res.json({ ok: db.prepare('UPDATE gp_requests SET done=1 WHERE id=?').run(Number(req.params.id)).changes > 0 }));

app.post('/api/upload', adminOnly, upload.array('photos', 100), (req, res) => {
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: 'Select at least one PDF or JPG/PNG/WebP photo.' });
  const want = req.body.area === 'auto' ? 'auto' : areaOf(req);
  const name = f => Buffer.from(f.originalname, 'latin1').toString('utf8');
  const pdfs = files.filter(f => f.mimetype === 'application/pdf'), photos = files.filter(f => f.mimetype !== 'application/pdf');
  const ids = pdfs.map(f => addJob({ file_name: name(f), stored: f.filename, kind: 'pdf', want_area: want }));
  if (photos.length) ids.push(addJob({ file_name: photos.length > 1 ? `${photos.length} photos` : name(photos[0]), stored: JSON.stringify(photos.map(f => ({ stored: f.filename, name: name(f) }))), kind: 'photos', want_area: want }));
  res.status(202).json({ accepted: files.length, jobs: ids, message: 'Upload received. Pages are being read in the background.' });
});

app.get('/api/jobs', adminOnly, (_req, res) => {
  const jobs = db.prepare(`SELECT j.id,j.file_name,j.kind,j.area,a.name area_name,a.district,j.status,j.total,j.done,j.failed,j.voters,j.message,j.created_at
    FROM jobs j LEFT JOIN areas a ON a.key=j.area ORDER BY j.id DESC LIMIT 20`).all();
  res.json({ jobs });
});

app.post('/api/jobs/:id/retry', adminOnly, (req, res) => res.json({ ok: retryJob(Number(req.params.id)) }));

setInterval(() => {
  const now = Date.now();
  for (const [m, ms] of [[slipHits, 60e3], [searchHits, 60e3], [wardHits, 60e3], [sourceHits, 60e3], [logins, 15 * 60e3], [otpAsks, 3600e3], [otpChecks, 3600e3], [asked, 3600e3]]) {
    for (const [k, list] of m) {
      const fresh = list.filter(x => now - x < ms);
      if (fresh.length) m.set(k, fresh); else m.delete(k);
    }
  }
}, 10 * 60e3).unref();

app.use((err, _req, res, _next) => {
  console.error(err);
  const safe = err && (err.name === 'MulterError' || err.type === 'entity.too.large' || err.type === 'entity.parse.failed');
  res.status(400).json({ error: safe ? err.message : 'Request failed' });
});
startQueue();
app.listen(PORT, '127.0.0.1', () => console.log(`Voter Search listening on http://127.0.0.1:${PORT}`));
