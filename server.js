#!/usr/bin/env node
/*
 * خادم شجرة العائلة — يعرض الموقع ويحفظ التعديلات مباشرة في family.json
 * بدون أي مكتبات خارجية (Node.js 18 أو أحدث).
 *
 * التشغيل:
 *   EDIT_PASSWORD="كلمة-سر-قوية" node server.js
 *
 * المتغيرات:
 *   PORT           المنفذ (الافتراضي 3000)
 *   HOST           عنوان الاستماع (الافتراضي 0.0.0.0)
 *   EDIT_PASSWORD  كلمة سر التعديل. إن لم تُحدَّد يصبح التعديل متاحاً للجميع.
 *   DATA_FILE      مسار ملف البيانات (الافتراضي ./family.json)
 *   BACKUP_DIR     مجلد النسخ الاحتياطية (الافتراضي ./backups)
 *   BACKUP_KEEP    عدد النسخ الاحتياطية المحفوظة (الافتراضي 50)
 */
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PASSWORD = process.env.EDIT_PASSWORD || '';
const DATA_FILE = path.resolve(ROOT, process.env.DATA_FILE || 'family.json');
const BACKUP_DIR = path.resolve(ROOT, process.env.BACKUP_DIR || 'backups');
const BACKUP_KEEP = Number(process.env.BACKUP_KEEP) || 50;
const MAX_BODY = 256 * 1024;

// الملفات المسموح بعرضها فقط (لا يُعرض server.js ولا النسخ الاحتياطية)
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/logo.png': ['logo.png', 'image/png'],
  '/favicon.png': ['favicon.png', 'image/png'],
};

/* ---------------- البيانات ---------------- */

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const cleanDeath = s => s.replace(/^(ت|توفي|توفى)\.?\s+/, '');
const ID_RE = /^m[a-z0-9]{4,24}$/;

function cleanFields(src) {
  const f = { name: str(src.name, 40) };
  const laqab = str(src.laqab, 40), birth = str(src.birth, 30), death = cleanDeath(str(src.death, 40)), note = str(src.note, 400);
  if (laqab) f.laqab = laqab;
  f.gender = src.gender === 'f' ? 'f' : 'm';
  if (birth) f.birth = birth;
  if (death) f.death = death;
  if (note) f.note = note;
  return f;
}

function formatFile(data) {
  const meta = JSON.stringify(data.meta || {}, null, 2).replace(/\n/g, '\n  ');
  const lines = ['{', '  "meta": ' + meta + ',', '  "updatedAt": ' + JSON.stringify(data.updatedAt) + ','];
  if (data.layout && Object.keys(data.layout).length) lines.push('  "layout": ' + JSON.stringify(data.layout) + ',');
  lines.push('  "members": [');
  lines.push(data.members.map(m => '    ' + JSON.stringify(m)).join(',\n'));
  lines.push('  ]', '}');
  return lines.join('\n') + '\n';
}

async function readData() {
  const data = JSON.parse(await fsp.readFile(DATA_FILE, 'utf8'));
  if (!data || !Array.isArray(data.members)) throw new Error('family.json لا يحتوي على members');
  return data;
}

async function backup() {
  try {
    await fsp.mkdir(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await fsp.copyFile(DATA_FILE, path.join(BACKUP_DIR, `family-${stamp}.json`));
    const files = (await fsp.readdir(BACKUP_DIR)).filter(f => /^family-.*\.json$/.test(f)).sort();
    for (const f of files.slice(0, Math.max(0, files.length - BACKUP_KEEP))) await fsp.unlink(path.join(BACKUP_DIR, f));
  } catch (e) {
    console.warn('تعذّر إنشاء نسخة احتياطية:', e.message);
  }
}

async function writeData(data) {
  data.updatedAt = new Date().toISOString();
  await backup();
  const tmp = DATA_FILE + '.tmp-' + process.pid;
  await fsp.writeFile(tmp, formatFile(data), 'utf8');
  await fsp.rename(tmp, DATA_FILE);          // كتابة ذرّية: لا يتلف الملف إذا انقطع الخادم
}

// كل عمليات الكتابة تمر في طابور واحد حتى لا تتعارض
let queue = Promise.resolve();
function serialized(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function applyOp(data, op) {
  const members = data.members;
  const byId = new Map(members.map(m => [m.id, m]));
  switch (op && op.type) {
    case 'add': {
      const src = op.member || {};
      const id = str(src.id, 30);
      if (!ID_RE.test(id)) throw new HttpError(400, 'معرّف غير صالح');
      if (byId.has(id)) return { changed: false, id };          // أُضيف من قبل (إعادة محاولة)
      const parent = str(src.parent, 40);
      if (!byId.has(parent)) throw new HttpError(409, 'الأب غير موجود في الشجرة');
      const f = cleanFields(src);
      if (!f.name) throw new HttpError(400, 'الاسم مطلوب');
      const m = { id, parent, ...f, addedAt: new Date().toISOString().slice(0, 10) };
      members.push(m);
      return { changed: true, id };
    }
    case 'edit': {
      const m = byId.get(str(op.id, 40));
      if (!m) throw new HttpError(404, 'الفرد غير موجود');
      if (m.verified) throw new HttpError(403, 'لا يمكن تعديل فرد موثّق في المشجرة');
      const f = cleanFields(op.fields || {});
      if (!f.name) throw new HttpError(400, 'الاسم مطلوب');
      ['laqab', 'birth', 'death', 'note'].forEach(k => { delete m[k]; });
      // نحافظ على ترتيب الحقول: id, parent, ثم البيانات، ثم addedAt
      const addedAt = m.addedAt;
      delete m.addedAt;
      Object.assign(m, f);
      if (addedAt) m.addedAt = addedAt;
      return { changed: true, id: m.id };
    }
    case 'delete': {
      const id = str(op.id, 40);
      const m = byId.get(id);
      if (!m) return { changed: false, id };                     // حُذف من قبل
      if (m.verified) throw new HttpError(403, 'لا يمكن حذف فرد موثّق في المشجرة');
      const gone = new Set([id]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const x of members) if (x.parent && gone.has(x.parent) && !gone.has(x.id)) {
          if (x.verified) throw new HttpError(403, 'الفرع يحتوي على أفراد موثّقين');
          gone.add(x.id); grew = true;
        }
      }
      data.members = members.filter(x => !gone.has(x.id));
      if (data.layout) gone.forEach(g => { delete data.layout[g]; });
      return { changed: true, id, removed: gone.size };
    }
    case 'layout': {
      const out = {};
      const src = op.layout && typeof op.layout === 'object' ? op.layout : {};
      for (const [id, v] of Object.entries(src)) {
        if (byId.has(id) && Array.isArray(v) && v.length === 2 && v.every(n => Number.isFinite(n) && Math.abs(n) < 1e6)) {
          out[id] = [Math.round(v[0]), Math.round(v[1])];
        }
      }
      data.layout = out;
      if (!Object.keys(out).length) delete data.layout;
      return { changed: true };
    }
    default:
      throw new HttpError(400, 'عملية غير معروفة');
  }
}

/* ---------------- الحماية ---------------- */

const failures = new Map();   // ip -> { count, until }
function checkPassword(req) {
  if (!PASSWORD) return;
  const ip = req.socket.remoteAddress || '';
  const f = failures.get(ip);
  if (f && f.until > Date.now()) throw new HttpError(429, 'محاولات كثيرة — حاول بعد دقيقة');
  const given = Buffer.from(String(req.headers['x-edit-password'] || ''), 'utf8');
  const want = Buffer.from(PASSWORD, 'utf8');
  const ok = given.length === want.length && crypto.timingSafeEqual(given, want);
  if (!ok) {
    const n = (f && f.until > Date.now() - 60000 ? f.count : 0) + 1;
    failures.set(ip, { count: n, until: n >= 5 ? Date.now() + 60000 : 0 });
    throw new HttpError(401, 'كلمة السر غير صحيحة');
  }
  failures.delete(ip);
}

/* ---------------- HTTP ---------------- */

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': buf.length,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    ...extra,
  });
  res.end(buf);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'الطلب كبير جداً')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(new HttpError(400, 'JSON غير صالح')); }
    });
    req.on('error', reject);
  });
}

async function handleApi(req, res, pathname) {
  if (pathname === '/api/status' && req.method === 'GET') {
    return send(res, 200, { ok: true, passwordRequired: !!PASSWORD }, undefined, { 'Cache-Control': 'no-store' });
  }
  if (pathname === '/api/login' && req.method === 'POST') {
    checkPassword(req);
    return send(res, 200, { ok: true });
  }
  if (pathname === '/api/ops' && req.method === 'POST') {
    // نمنع الطلبات من مواقع أخرى
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
      throw new HttpError(403, 'طلب من مصدر غير مسموح');
    }
    checkPassword(req);
    const body = await readBody(req);
    const ops = Array.isArray(body.ops) ? body.ops : [body.op];
    if (!ops.length || ops.length > 200) throw new HttpError(400, 'لا توجد عمليات');
    const result = await serialized(async () => {
      const data = await readData();
      const results = [];
      let changed = false;
      for (const op of ops) {
        const r = applyOp(data, op);
        results.push(r);
        changed = changed || r.changed;
      }
      if (changed) await writeData(data);
      return { data, results };
    });
    console.log(new Date().toISOString(), 'حُفظ:', ops.map(o => o && o.type).join(', '));
    return send(res, 200, { ok: true, ...result }, undefined, { 'Cache-Control': 'no-store' });
  }
  throw new HttpError(404, 'غير موجود');
}

async function handle(req, res) {
  const { pathname } = new URL(req.url, 'http://x');
  if (pathname.startsWith('/api/')) return handleApi(req, res, pathname);

  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  if (pathname === '/family.json') {
    const buf = await fsp.readFile(DATA_FILE);
    return send(res, 200, buf, 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
  }
  const entry = STATIC[pathname];
  if (!entry) throw new HttpError(404, 'غير موجود');
  const buf = await fsp.readFile(path.join(ROOT, entry[0]));
  return send(res, 200, buf, entry[1], { 'Cache-Control': entry[0].endsWith('.html') ? 'no-cache' : 'public, max-age=3600' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(err => {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) send(res, status, { ok: false, error: status === 500 ? 'خطأ في الخادم' : err.message });
  });
});

readData()
  .then(() => {
    server.listen(PORT, HOST, () => {
      console.log(`شجرة العائلة تعمل على http://localhost:${PORT}`);
      console.log(`ملف البيانات: ${DATA_FILE}`);
      if (!PASSWORD) console.warn('⚠️  لم تُحدَّد EDIT_PASSWORD — أي زائر يستطيع التعديل. حدّدها قبل نشر الموقع على الإنترنت.');
    });
  })
  .catch(err => {
    console.error('تعذّر قراءة ملف البيانات:', DATA_FILE, '\n', err.message);
    process.exit(1);
  });
