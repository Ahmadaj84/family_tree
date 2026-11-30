#!/usr/bin/env node
/*
 * خادم شجرة العائلة — يعرض الموقع ويحفظ التعديلات في family.json
 * بدون أي مكتبات خارجية (Node.js 18 أو أحدث).
 *
 * طريقتا التخزين:
 *   1) GitHub (مناسبة لـ Render): عند تحديد GITHUB_TOKEN يُقرأ family.json من المستودع
 *      ويُحفظ فيه مباشرة، وكل حفظ يصبح commit (السجل الكامل في GitHub).
 *   2) ملف محلي: بدون GITHUB_TOKEN يُحفظ في family.json على الخادم نفسه مع نسخ احتياطية.
 *
 * التشغيل المحلي:
 *   EDIT_PASSWORD="كلمة-سر-قوية" node server.js
 *
 * المتغيرات:
 *   PORT            المنفذ (الافتراضي 3000)
 *   HOST            عنوان الاستماع (الافتراضي 0.0.0.0)
 *   EDIT_USER       اسم مستخدم المدير (اختياري؛ إن حُدِّد يجب إدخاله مع كلمة المرور)
 *   EDIT_PASSWORD   كلمة مرور المدير. إن لم تُحدَّد يصبح التعديل متاحاً للجميع.
 *   TRUST_PROXY     1 إذا كان الخادم خلف وكيل (مثل Render) لمعرفة عنوان الزائر الحقيقي
 *
 *   GITHUB_TOKEN    رمز وصول بصلاحية Contents: Read and write على المستودع
 *   GITHUB_REPO     المستودع بصيغة owner/repo (الافتراضي Ahmadaj84/family_tree)
 *   GITHUB_BRANCH   الفرع (الافتراضي main)
 *   GITHUB_PATH     مسار الملف داخل المستودع (الافتراضي family.json)
 *   CACHE_SECONDS   مدة الاحتفاظ بنسخة الملف في الذاكرة قبل إعادة قراءتها (الافتراضي 30)
 *
 *   DATA_FILE       مسار الملف المحلي (الافتراضي ./family.json)
 *   BACKUP_DIR      مجلد النسخ الاحتياطية المحلية (الافتراضي ./backups)
 *   BACKUP_KEEP     عدد النسخ الاحتياطية المحلية (الافتراضي 50)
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
const EDIT_USER = (process.env.EDIT_USER || '').trim().toLowerCase();
const TRUST_PROXY = process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true';
const DATA_FILE = path.resolve(ROOT, process.env.DATA_FILE || 'family.json');
const BACKUP_DIR = path.resolve(ROOT, process.env.BACKUP_DIR || 'backups');
const BACKUP_KEEP = Number(process.env.BACKUP_KEEP) || 50;
const MAX_BODY = 8 * 1024 * 1024;   // يتسع لعدة صور مصغّرة في طلب واحد

const GH = process.env.GITHUB_TOKEN ? {
  token: process.env.GITHUB_TOKEN.trim(),
  repo: process.env.GITHUB_REPO || 'Ahmadaj84/family_tree',
  branch: process.env.GITHUB_BRANCH || 'main',
  file: process.env.GITHUB_PATH || 'family.json',
  api: (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''),
} : null;
const CACHE_MS = (Number(process.env.CACHE_SECONDS) || 30) * 1000;

// الملفات المسموح بعرضها فقط (لا يُعرض server.js ولا النسخ الاحتياطية)
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/logo.png': ['logo.png', 'image/png'],
  '/favicon.png': ['favicon.png', 'image/png'],
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
class ConflictError extends Error {}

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
  const mother = str(src.mother, 40);
  if (mother) f.mother = mother;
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

function parseData(text) {
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.members)) throw new Error('family.json لا يحتوي على members');
  return data;
}

function applyOp(data, op) {
  const members = data.members;
  const byId = new Map(members.map(m => [m.id, m]));
  // الأم يجب أن تكون امرأة من العائلة، وليست الشخص نفسه أو من ذريته
  const checkMother = (f, selfId) => {
    if (!f.mother) return;
    const mo = byId.get(f.mother);
    if (!mo || mo.gender !== 'f') throw new HttpError(400, 'الأم المختارة غير موجودة في الشجرة');
    if (!selfId) return;
    const below = new Set([selfId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const x of members) if (!below.has(x.id) && ((x.parent && below.has(x.parent)) || (x.mother && below.has(x.mother)))) { below.add(x.id); grew = true; }
    }
    if (below.has(f.mother)) throw new HttpError(400, 'لا يمكن أن تكون الأم من ذرية الشخص نفسه');
  };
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
      checkMother(f, null);
      members.push({ id, parent, ...f, addedAt: new Date().toISOString().slice(0, 10) });
      return { changed: true, id, summary: ['add', f.name] };
    }
    case 'edit': {
      const m = byId.get(str(op.id, 40));
      if (!m) throw new HttpError(404, 'الفرد غير موجود');
      if (m.verified) throw new HttpError(403, 'لا يمكن تعديل فرد موثّق في المشجرة');
      const f = cleanFields(op.fields || {});
      if (!f.name) throw new HttpError(400, 'الاسم مطلوب');
      checkMother(f, m.id);
      ['laqab', 'birth', 'death', 'note', 'mother'].forEach(k => { delete m[k]; });
      const addedAt = m.addedAt;                 // نحافظ على ترتيب الحقول
      delete m.addedAt;
      Object.assign(m, f);
      if (addedAt) m.addedAt = addedAt;
      return { changed: true, id: m.id, summary: ['edit', f.name] };
    }
    case 'photo': {
      // صورة مصغّرة مضمّنة (data URL)، أو نص فارغ لإزالتها
      const m = byId.get(str(op.id, 40));
      if (!m) throw new HttpError(404, 'الفرد غير موجود');
      const photo = typeof op.photo === 'string' ? op.photo : '';
      if (photo && (photo.length > 400000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo))) throw new HttpError(400, 'صورة غير صالحة');
      if ((m.photo || '') === photo) return { changed: false, id: m.id };
      if (photo) m.photo = photo; else delete m.photo;
      return { changed: true, id: m.id, summary: ['photo', m.name] };
    }
    case 'status': {
      // حي / متوفى — مسموح لكل الأفراد بمن فيهم الموثّقون
      const m = byId.get(str(op.id, 40));
      if (!m) throw new HttpError(404, 'الفرد غير موجود');
      const dead = op.deceased === true;
      const before = JSON.stringify(m);
      if (dead) m.deceased = true;
      else if (m.death) m.deceased = false;
      else delete m.deceased;
      if (JSON.stringify(m) === before) return { changed: false, id: m.id };
      return { changed: true, id: m.id, summary: ['status', m.name + (dead ? (m.gender === 'f' ? ' متوفاة' : ' متوفى') : (m.gender === 'f' ? ' حية' : ' حي'))] };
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
      data.members.forEach(x => { if (x.mother && gone.has(x.mother)) delete x.mother; });
      if (data.layout) gone.forEach(g => { delete data.layout[g]; });
      return { changed: true, id, removed: gone.size, summary: ['delete', m.name] };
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
      return { changed: true, summary: ['layout'] };
    }
    default:
      throw new HttpError(400, 'عملية غير معروفة');
  }
}

function commitMessage(results) {
  const groups = { add: [], edit: [], status: [], photo: [], delete: [], layout: [] };
  results.forEach(r => { if (r.changed && r.summary) groups[r.summary[0]].push(r.summary[1]); });
  const list = names => names.slice(0, 6).join('، ') + (names.length > 6 ? ` و${names.length - 6} آخرين` : '');
  const parts = [];
  if (groups.add.length) parts.push('إضافة ' + list(groups.add));
  if (groups.edit.length) parts.push('تعديل ' + list(groups.edit));
  if (groups.status.length) parts.push('الحالة: ' + list(groups.status));
  if (groups.photo.length) parts.push('صورة ' + list(groups.photo));
  if (groups.delete.length) parts.push('حذف ' + list(groups.delete));
  if (groups.layout.length) parts.push('ترتيب البطاقات');
  // [skip render] يمنع Render من إعادة نشر الموقع عند كل حفظ
  return 'شجرة العائلة: ' + (parts.join('، ') || 'تحديث') + ' [skip render]';
}

/* ---------------- التخزين: GitHub ---------------- */

async function gh(method, url, body) {
  const res = await fetch(GH.api + url, {
    method,
    headers: {
      Authorization: 'Bearer ' + GH.token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'family-tree-server',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}
const ghPath = () => `/repos/${GH.repo}/contents/${GH.file.split('/').map(encodeURIComponent).join('/')}`;
function ghFail(status, json, action) {
  const why = status === 401 ? 'رمز GitHub غير صالح أو منتهي الصلاحية'
    : status === 403 ? 'رمز GitHub لا يملك صلاحية الكتابة على المستودع (أو تجاوز حد الطلبات)'
      : status === 404 ? `لم يُعثر على ${GH.file} في ${GH.repo} (الفرع ${GH.branch}) أو لا يملك الرمز صلاحية الوصول`
        : `GitHub أعاد الرمز ${status}${json && json.message ? ': ' + json.message : ''}`;
  console.error(`GitHub (${action}):`, status, json && json.message);
  return new HttpError(502, 'تعذّر ' + action + ' — ' + why);
}

let cache = null;   // { text, sha, at }
const githubStore = {
  label: () => `GitHub: ${GH.repo}/${GH.file} (${GH.branch})`,
  async load(fresh) {
    if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache;
    const { status, json } = await gh('GET', ghPath() + '?ref=' + encodeURIComponent(GH.branch));
    if (status !== 200) throw ghFail(status, json, 'قراءة البيانات من GitHub');
    let text;
    if (json.encoding === 'base64' && json.content) {
      text = Buffer.from(json.content, 'base64').toString('utf8');
    } else {
      // الملفات الأكبر من 1MB لا تأتي في الرد نفسه
      const res = await fetch(json.download_url, { headers: { Authorization: 'Bearer ' + GH.token, 'User-Agent': 'family-tree-server' } });
      if (!res.ok) throw ghFail(res.status, {}, 'قراءة البيانات من GitHub');
      text = await res.text();
    }
    parseData(text);                              // نتأكد أن الملف سليم
    cache = { text, sha: json.sha, at: Date.now() };
    return cache;
  },
  async save(text, prev, message) {
    const { status, json } = await gh('PUT', ghPath(), {
      message, branch: GH.branch, sha: prev.sha,
      content: Buffer.from(text, 'utf8').toString('base64'),
    });
    if (status === 409 || (status === 422 && /sha/i.test(json.message || ''))) throw new ConflictError('تغيّر الملف في GitHub');
    if (status !== 200 && status !== 201) throw ghFail(status, json, 'الحفظ في GitHub');
    cache = { text, sha: json.content && json.content.sha, at: Date.now() };
    console.log(new Date().toISOString(), 'commit', json.commit && json.commit.sha && json.commit.sha.slice(0, 7), message);
  },
};

/* ---------------- التخزين: ملف محلي ---------------- */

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
const fileStore = {
  label: () => DATA_FILE,
  async load() {
    const text = await fsp.readFile(DATA_FILE, 'utf8');
    parseData(text);
    return { text, sha: null };
  },
  async save(text, prev, message) {
    await backup();
    const tmp = DATA_FILE + '.tmp-' + process.pid;
    await fsp.writeFile(tmp, text, 'utf8');
    await fsp.rename(tmp, DATA_FILE);          // كتابة ذرّية: لا يتلف الملف إذا انقطع الخادم
    console.log(new Date().toISOString(), message.replace(' [skip render]', ''));
  },
};

const store = GH ? githubStore : fileStore;

// كل عمليات الكتابة تمر في طابور واحد حتى لا تتعارض
let queue = Promise.resolve();
function serialized(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

async function applyAndSave(ops) {
  return serialized(async () => {
    for (let attempt = 1; ; attempt++) {
      const cur = await store.load(true);
      const data = parseData(cur.text);         // نسخة جديدة في كل محاولة
      const results = ops.map(op => applyOp(data, op));
      if (!results.some(r => r.changed)) return { data, results };
      data.updatedAt = new Date().toISOString();
      try {
        await store.save(formatFile(data), cur, commitMessage(results));
        return { data, results };
      } catch (e) {
        // عدّل أحدٌ الملف في GitHub في اللحظة نفسها: نعيد القراءة ونطبّق التغييرات من جديد
        if (e instanceof ConflictError && attempt < 4) continue;
        if (e instanceof ConflictError) throw new HttpError(409, 'تغيّر الملف أثناء الحفظ — حاول مرة أخرى');
        throw e;
      }
    }
  });
}

/* ---------------- الحماية ---------------- */

const clientIp = req => (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '';
const failures = new Map();   // ip -> { count, until }
function checkPassword(req) {
  if (!PASSWORD) return;
  const ip = clientIp(req);
  const f = failures.get(ip);
  if (f && f.until > Date.now()) throw new HttpError(429, 'محاولات كثيرة — حاول بعد دقيقة');
  // تصل القيم مرمّزة (encodeURIComponent) حتى تعمل الحروف العربية في الترويسات
  const dec = v => { try { return decodeURIComponent(String(v || '')); } catch (e) { return String(v || ''); } };
  const same = (a, b) => { const x = Buffer.from(a, 'utf8'), y = Buffer.from(b, 'utf8'); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const passOk = same(dec(req.headers['x-edit-password']), PASSWORD);
  const userOk = !EDIT_USER || same(dec(req.headers['x-edit-user']).trim().toLowerCase(), EDIT_USER);
  const ok = passOk && userOk;
  if (!ok) {
    const n = (f ? f.count : 0) + 1;
    failures.set(ip, { count: n >= 5 ? 0 : n, until: n >= 5 ? Date.now() + 60000 : 0 });
    if (failures.size > 10000) failures.clear();
    throw new HttpError(401, 'اسم المستخدم أو كلمة المرور غير صحيحة');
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

async function familyJson() {
  try {
    return (await store.load(false)).text;
  } catch (e) {
    if (cache) return cache.text;               // GitHub غير متاح مؤقتاً: نعرض آخر نسخة
    if (GH) return fsp.readFile(DATA_FILE, 'utf8');   // النسخة المرفقة مع النشر
    throw e;
  }
}

async function handleApi(req, res, pathname) {
  if (pathname === '/api/status' && req.method === 'GET') {
    return send(res, 200, { ok: true, passwordRequired: !!PASSWORD, storage: GH ? 'github' : 'file' }, undefined, { 'Cache-Control': 'no-store' });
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
    const result = await applyAndSave(ops);
    return send(res, 200, { ok: true, data: result.data, results: result.results.map(({ summary, ...r }) => r) }, undefined, { 'Cache-Control': 'no-store' });
  }
  throw new HttpError(404, 'غير موجود');
}

async function handle(req, res) {
  const { pathname } = new URL(req.url, 'http://x');
  if (pathname.startsWith('/api/')) return handleApi(req, res, pathname);

  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  if (pathname === '/family.json') {
    return send(res, 200, await familyJson(), 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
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

store.load(true)
  .then(() => {
    server.listen(PORT, HOST, () => {
      console.log(`شجرة العائلة تعمل على المنفذ ${PORT}`);
      console.log('التخزين:', store.label());
      if (!PASSWORD) console.warn('⚠️  لم تُحدَّد EDIT_PASSWORD — أي زائر يستطيع التعديل. حدّدها قبل نشر الموقع على الإنترنت.');
    });
  })
  .catch(err => {
    console.error('تعذّر قراءة البيانات من', store.label(), '\n', err.message);
    process.exit(1);
  });
