require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const DB = process.env.DB_NAME || 'inventario_ygo';
const PORT = Number(process.env.PORT) || 3000;
// En local escucha solo en 127.0.0.1. Dentro de Docker hay que poner HOST=0.0.0.0, si no el puerto publicado no llega a la app.
const HOST = process.env.HOST || '127.0.0.1';
const APP_PASSWORD = process.env.APP_PASSWORD || '';
if (!APP_PASSWORD) {
  console.error('Falta APP_PASSWORD: defínela en .env o en docker-compose para activar el login.');
  process.exit(1);
}
if (APP_PASSWORD.length < 8) console.warn('Aviso: APP_PASSWORD es corta. Usa al menos 8 caracteres.');
const conn = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  // Las bases gestionadas (Aiven, TiDB Cloud...) exigen conexión cifrada: DB_SSL=true y, si hace falta, DB_SSL_CA=ruta/al/ca.pem
  ...(process.env.DB_SSL === 'true'
    ? { ssl: process.env.DB_SSL_CA ? { ca: fs.readFileSync(process.env.DB_SSL_CA, 'utf8') } : { minVersion: 'TLSv1.2' } }
    : {}),
};

// Campos que se pueden editar y campos que solo se guardan al crear la carta (vienen de la API)
const EDITABLE = ['name', 'set_code', 'rarity', 'language', 'quantity', 'card_condition', 'tags', 'notes'];
const LANGUAGES = ['EN', 'ES', 'FR', 'DE', 'IT', 'PT', 'JP', 'KR', 'CN'];
const FROM_API = ['ygo_id', 'type', 'race', 'attribute', 'level', 'atk', 'def_pts', 'scale', 'image', 'description'];
const ALL = [...EDITABLE, ...FROM_API];
const INTS = ['ygo_id', 'level', 'atk', 'def_pts', 'scale'];
const MAX = { name: 255, set_code: 100, rarity: 100, language: 5, card_condition: 50, tags: 500, notes: 5000,
              type: 100, race: 100, attribute: 50, image: 500, description: 5000 };

const bad = msg => Object.assign(new Error(msg), { status: 400 });

function clean(body, fields) {
  const out = {};
  for (const k of fields) {
    let v = body[k];
    if (v === undefined) continue;
    if (k === 'quantity') {
      v = parseInt(v, 10);
      if (!(v >= 1)) throw bad('La cantidad debe ser 1 o más.');
    } else if (INTS.includes(k)) {
      v = parseInt(v, 10);
      if (Number.isNaN(v)) v = null;
    } else {
      v = v == null ? null : String(v).trim().slice(0, MAX[k]);
      if (k === 'name' && !v) throw bad('El nombre es obligatorio.');
      if (k === 'language') {
        v = v ? v.toUpperCase() : null;
        if (v && !LANGUAGES.includes(v)) throw bad('Idioma no válido.');
      }
    }
    out[k] = v;
  }
  return out;
}

let pool;
async function init() {
  try {
    const root = await mysql.createConnection(conn);
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${DB}\` CHARACTER SET utf8mb4`);
    await root.end();
  } catch (e) {
    // En bases gestionadas el usuario puede no tener permiso para crear bases: se usa la que ya exista en DB_NAME
    console.warn('Aviso: no se pudo crear la base de datos:', e.message);
  }
  pool = mysql.createPool({ ...conn, database: DB, connectionLimit: 5 });
  await pool.query(`CREATE TABLE IF NOT EXISTS cards (
    id INT AUTO_INCREMENT PRIMARY KEY,
    ygo_id INT NULL,
    name VARCHAR(255) NOT NULL,
    type VARCHAR(100), race VARCHAR(100), attribute VARCHAR(50),
    level INT NULL, atk INT NULL, def_pts INT NULL, scale INT NULL,
    image VARCHAR(500), description TEXT,
    set_code VARCHAR(100), rarity VARCHAR(100), language VARCHAR(5) NULL,
    quantity INT NOT NULL DEFAULT 1,
    card_condition VARCHAR(50), tags VARCHAR(500), notes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX (name)
  ) CHARACTER SET utf8mb4`);
  // Bases creadas con una versión anterior: añade la columna de idioma si falta
  const [cols] = await pool.query('SHOW COLUMNS FROM cards LIKE ?', ['language']);
  if (!cols.length) await pool.query('ALTER TABLE cards ADD COLUMN language VARCHAR(5) NULL AFTER rarity');
  const [sc] = await pool.query('SHOW COLUMNS FROM cards LIKE ?', ['scale']);
  if (!sc.length) await pool.query('ALTER TABLE cards ADD COLUMN scale INT NULL AFTER def_pts');
}

const app = express();
// Detrás de Caddy/nginx (TRUST_PROXY=1) req.ip es la IP real del visitante; sin esto el bloqueo por intentos afectaría a todos a la vez
if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
const h = fn => (req, res, next) => fn(req, res).catch(next);

/* ---------- Login (un solo usuario, contraseña en APP_PASSWORD) ---------- */
// Si no defines SESSION_SECRET, se genera uno al arrancar: al reiniciar el servidor tendrás que volver a entrar.
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const fails = new Map();                                        // intentos fallidos por IP
const MAX_ATTEMPTS = 3;
const LOCK_MS = 24 * 60 * 60 * 1000;

const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const okPass = p => crypto.timingSafeEqual(sha(p), sha(APP_PASSWORD));
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('hex');
const newToken = () => { const exp = String(Date.now() + SESSION_MS); return `${exp}.${sign(exp)}`; };
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';')
  .map(c => c.trim().split(/=(.*)/s).slice(0, 2)).filter(([k]) => k));
function validSession(req) {
  const [exp, sig] = String(cookies(req).session || '').split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  const a = Buffer.from(sig), b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function setCookie(req, res, value, maxAgeSeconds) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.set('Set-Cookie', `session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure}`);
}

app.get('/login', (req, res) => validSession(req) ? res.redirect('/') : res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.post('/api/login', express.json({ limit: '1kb' }), (req, res) => {
  const now = Date.now();
  const f = fails.get(req.ip);
  if (f?.until > now) {
    const restante = formatRemaining(f.until - now);
    return res.status(429).json({
      error: `Demasiados intentos fallidos. Acceso bloqueado durante 24 h (queda aprox. ${restante}).`,
      locked: true,
      retryAfterMs: f.until - now,
    });
  }
  if (f?.until && f.until <= now) {
    fails.delete(req.ip);
  }

  if (!okPass(req.body?.password ?? '')) {
    if (fails.size > 1000) pruneExpiredFails();
    const n = (f?.n || 0) + 1;
    if (n >= MAX_ATTEMPTS) {
      const until = Date.now() + LOCK_MS;
      fails.set(req.ip, { n: 0, until });
      return res.status(429).json({
        error: 'Has superado los 3 intentos permitidos. Acceso bloqueado durante 24 horas.',
        locked: true,
        retryAfterMs: LOCK_MS,
      });
    }
    fails.set(req.ip, { n });
    const restantes = MAX_ATTEMPTS - n;
    return res.status(401).json({
      error: `Contraseña incorrecta. Te ${restantes === 1 ? 'queda 1 intento' : `quedan ${restantes} intentos`}.`,
      locked: false,
    });
  }

  fails.delete(req.ip);
  setCookie(req, res, newToken(), SESSION_MS / 1000);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { setCookie(req, res, '', 0); res.json({ ok: true }); });

function pruneExpiredFails() {
  const now = Date.now();
  for (const [ip, entry] of fails.entries()) {
    if (entry.until && entry.until <= now) fails.delete(ip);
  }
}

function formatRemaining(ms) {
  const totalMinutes = Math.max(1, Math.ceil(ms / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) return `${hours} h y ${minutes} min`;
  if (hours > 0) return `${hours} h`;
  return `${minutes} min`;
}

// Todo lo que viene después exige sesión
app.use((req, res, next) => {
  if (validSession(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Sesión caducada. Vuelve a entrar.' });
  res.redirect('/login');
});
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/cards', h(async (req, res) => {
  const [rows] = await pool.query(`SELECT * FROM cards ORDER BY
    CASE
      WHEN type LIKE '%Monster%' THEN 1
      WHEN type LIKE '%Spell%' THEN 2
      WHEN type LIKE '%Trap%' THEN 3
      ELSE 4
    END,
    CASE
      WHEN type LIKE '%Monster%' THEN
        CASE
          WHEN type LIKE '%Normal%' THEN 1
          WHEN type LIKE '%Effect%' THEN 2
          WHEN type LIKE '%Ritual%' THEN 3
          WHEN type LIKE '%Pendulum%' OR type LIKE '%Péndulo%' THEN 4
          WHEN type LIKE '%Fusion%' OR type LIKE '%Fusión%' THEN 5
          WHEN type LIKE '%Synchro%' OR type LIKE '%Sincronia%' THEN 6
          WHEN type LIKE '%XYZ%' THEN 7
          WHEN type LIKE '%Link%' OR type LIKE '%Enlace%' THEN 8
          ELSE 9
        END
      ELSE 0
    END,
    CASE
      WHEN type LIKE '%Spell%' THEN
        CASE
          WHEN type LIKE '%Normal%' THEN 1
          WHEN type LIKE '%Quick%' OR type LIKE '%Juego rápido%' THEN 2
          WHEN type LIKE '%Continuous%' OR type LIKE '%Continua%' THEN 3
          WHEN type LIKE '%Ritual%' THEN 4
          WHEN type LIKE '%Equip%' OR type LIKE '%Equipo%' THEN 5
          WHEN type LIKE '%Field%' OR type LIKE '%Campo%' THEN 6
          ELSE 7
        END
      ELSE 0
    END,
    CASE
      WHEN type LIKE '%Trap%' THEN
        CASE
          WHEN type LIKE '%Normal%' THEN 1
          WHEN type LIKE '%Continuous%' OR type LIKE '%Continua%' THEN 2
          WHEN type LIKE '%Counter%' THEN 3
          ELSE 4
        END
      ELSE 0
    END,
    name`);
  res.json(rows);
}));

app.post('/api/cards', h(async (req, res) => {
  const data = clean(req.body, [...EDITABLE, ...FROM_API]);
  if (!data.name) throw bad('El nombre es obligatorio.');
  const [r] = await pool.query('INSERT INTO cards SET ?', [data]);
  const [[row]] = await pool.query('SELECT * FROM cards WHERE id = ?', [r.insertId]);
  res.status(201).json(row);
}));

app.put('/api/cards/:id', h(async (req, res) => {
  const data = clean(req.body, EDITABLE);
  if (!Object.keys(data).length) throw bad('No hay cambios que guardar.');
  const [r] = await pool.query('UPDATE cards SET ? WHERE id = ?', [data, req.params.id]);
  if (!r.affectedRows) return res.status(404).json({ error: 'La carta no existe.' });
  const [[row]] = await pool.query('SELECT * FROM cards WHERE id = ?', [req.params.id]);
  res.json(row);
}));

app.delete('/api/cards/:id', h(async (req, res) => {
  await pool.query('DELETE FROM cards WHERE id = ?', [req.params.id]);
  res.sendStatus(204);
}));

// Edición en masa: los mismos cambios para varias cartas. Si la cantidad llega a 0 la carta se elimina.
const splitTags = t => String(t ?? '').split(',').map(x => x.trim()).filter(Boolean);
const uniqueTags = list => { const seen = new Set(); return list.filter(t => { const k = t.toLowerCase(); return !seen.has(k) && seen.add(k); }); };
function applyTags(current, mode, list) {
  if (mode === 'replace') return uniqueTags(list);
  if (mode === 'remove') { const keys = new Set(list.map(t => t.toLowerCase())); return splitTags(current).filter(t => !keys.has(t.toLowerCase())); }
  return uniqueTags([...splitTags(current), ...list]);                   // add
}
app.post('/api/cards/bulk', h(async (req, res) => {
  const b = req.body || {};
  const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Number.isInteger))];
  if (!ids.length) throw bad('No hay cartas seleccionadas.');
  if (ids.length > 5000) throw bad('Demasiadas cartas a la vez.');

  const changes = {};
  if (b.language !== undefined) {
    const l = b.language ? String(b.language).toUpperCase() : null;
    if (l && !LANGUAGES.includes(l)) throw bad('Idioma no válido.');
    changes.language = l;
  }
  if (b.card_condition !== undefined) changes.card_condition = String(b.card_condition).trim().slice(0, MAX.card_condition) || null;

  const qty = b.quantity;
  if (qty !== undefined) {
    const v = Number(qty?.value);
    if (!['set', 'delta'].includes(qty?.mode) || !Number.isInteger(v) || Math.abs(v) > 1000000
        || (qty.mode === 'set' && v < 0) || (qty.mode === 'delta' && v === 0)) throw bad('Cantidad no válida.');
  }
  const tg = b.tags;
  let tagList = [];
  if (tg !== undefined) {
    if (!['add', 'remove', 'replace'].includes(tg?.mode) || !Array.isArray(tg.list)) throw bad('Etiquetas no válidas.');
    tagList = tg.list.map(t => String(t).trim().slice(0, 100)).filter(Boolean);
    if (tg.mode !== 'replace' && !tagList.length) throw bad('Escribe al menos una etiqueta.');
  }
  if (!Object.keys(changes).length && qty === undefined && tg === undefined) throw bad('No hay cambios que aplicar.');

  const c = await pool.getConnection();
  try {
    await c.beginTransaction();
    const [rows] = await c.query('SELECT id, name, quantity, tags FROM cards WHERE id IN (?) FOR UPDATE', [ids]);
    const deleted = [];
    let updated = 0;
    for (const r of rows) {
      const q = qty === undefined ? r.quantity : qty.mode === 'set' ? qty.value : r.quantity + qty.value;
      if (q <= 0) {                                              // cantidad 0 → se elimina la carta
        await c.query('DELETE FROM cards WHERE id = ?', [r.id]);
        deleted.push({ id: r.id, name: r.name });
        continue;
      }
      const data = { ...changes };
      if (qty !== undefined) data.quantity = q;
      if (tg !== undefined) {
        const t = applyTags(r.tags, tg.mode, tagList).join(', ');
        if (t.length > MAX.tags) throw bad(`Las etiquetas de «${r.name}» superarían los ${MAX.tags} caracteres.`);
        data.tags = t;
      }
      await c.query('UPDATE cards SET ? WHERE id = ?', [data, r.id]);
      updated++;
    }
    await c.commit();
    res.json({ updated, deleted });
  } catch (e) { await c.rollback(); throw e; }
  finally { c.release(); }
}));

// Exportar: ?format=json (copia completa), csv (Excel / Sheets) o ydk (lista de IDs para simuladores)
const csvCell = v => {
  if (v == null) return '';
  const s = String(v);
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
app.get('/api/export', h(async (req, res) => {
  const format = ['csv', 'ydk'].includes(req.query.format) ? req.query.format : 'json';
  const [rows] = await pool.query('SELECT ?? FROM cards ORDER BY id', [ALL]);
  const day = new Date().toISOString().slice(0, 10);
  res.set('Content-Disposition', `attachment; filename="inventario-ygo-${day}.${format}"`);
  if (format === 'csv') {
    // Separador «;» y BOM UTF-8: así Excel en español lo abre en columnas y con los acentos bien
    const lines = [ALL.join(';'), ...rows.map(r => ALL.map(k => csvCell(r[k])).join(';'))];
    res.set('Content-Type', 'text/csv; charset=utf-8').send('\uFEFF' + lines.join('\r\n') + '\r\n');
  } else if (format === 'ydk') {
    const main = [], extra = [];
    for (const r of rows) {
      if (!r.ygo_id) continue;                                     // las cartas añadidas a mano no tienen ID
      const target = /Fusion|Synchro|XYZ|Link/i.test(r.type || '') ? extra : main;
      for (let i = 0; i < r.quantity; i++) target.push(r.ygo_id);  // una línea por copia
    }
    res.set('Content-Type', 'text/plain; charset=utf-8')
       .send(['#created by Inventario YGO', '#main', ...main, '#extra', ...extra, '!side', ''].join('\n'));
  } else {
    res.json({ app: 'inventario-ygo', version: 1, exported_at: new Date().toISOString(), cards: rows });
  }
}));

// Importar: mode=add añade a lo existente, mode=replace borra todo antes (dentro de una transacción)
app.post('/api/import', h(async (req, res) => {
  const mode = req.query.mode === 'replace' ? 'replace' : 'add';
  const list = Array.isArray(req.body) ? req.body : req.body?.cards;
  if (!Array.isArray(list)) throw bad('El archivo no tiene el formato esperado.');
  const rows = [];
  let skipped = 0;
  for (const item of list) {
    try {
      const card = { ...item };
      if (!LANGUAGES.includes(String(card.language).toUpperCase())) delete card.language;
      const d = clean(card, ALL);
      if (!d.name) throw bad('sin nombre');
      rows.push(ALL.map(k => d[k] ?? (k === 'quantity' ? 1 : null)));
    } catch { skipped++; }
  }
  if (!rows.length) throw bad('El archivo no contiene cartas válidas.');
  const c = await pool.getConnection();
  try {
    await c.beginTransaction();
    if (mode === 'replace') await c.query('DELETE FROM cards');
    for (let i = 0; i < rows.length; i += 500) await c.query('INSERT INTO cards (??) VALUES ?', [ALL, rows.slice(i, i + 500)]);
    await c.commit();
  } catch (e) { await c.rollback(); throw e; }
  finally { c.release(); }
  res.json({ imported: rows.length, skipped, mode });
}));

app.use((err, req, res, next) => {
  if (!err.status) console.error(err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Error del servidor.' });
});

init()
  .then(() => app.listen(PORT, HOST, () => console.log(`Inventario listo en http://${HOST}:${PORT}`)))
  .catch(e => { console.error('No se pudo conectar a MySQL:', e.message); process.exit(1); });