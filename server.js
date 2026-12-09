// Zeitzone fest auf Europe/Berlin setzen - muss vor allen anderen Requires stehen,
// damit saemtliche Datumsberechnungen (Wochenreport, "heute", Cronjobs, etc.)
// konsequent nach deutscher Zeit statt der Server-Standardzeit (z.B. UTC auf Railway) laufen.
process.env.TZ = 'Europe/Berlin';

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const cron = require('node-cron');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const db = require('./db');
const { runBackup, getLastBackup, isConfigured: isBackupConfigured } = require('./backup');
const { getHolidaysForYear, isHoliday } = require('./holidays');
const { getSchoolHolidaysForYear } = require('./schulferien');
const { fetchAndParseIcs, buildIcs } = require('./icalparser');
const contracts = require('./contracts');
const access = require('./access');
const fs = require('fs');
const nk = require('./nk');
const nkMail = require('./nk-mail');
const nkSponsors = require('./nk-sponsors');
const nkPush = require('./nk-push');
const nkPlan = require('./nk-plan');
const nkTickets = require('./nk-tickets');
const nkContacts = require('./nk-contacts');
const nkEvening = require('./nk-evening');
const nkShare = require('./nk-share');
const nkReport = require('./nk-report');
const nkContractTodos = require('./nk-contract-todos');
try { nkContractTodos.migratePayLead(); nkContractTodos.migrateEarlyPay(); nkContractTodos.migratePayLead14(); } catch (e) { console.error('[nk] Vorlauf Zahlungen:', e.message); }
const nkProgram = require('./nk-program');
const diktat = require('./diktat');
const finder = require('./finder');
const locations = require('./locations');
const marketing = require('./marketing');
const events = require('./events');
const surveys = require('./surveys');
const PDFDocument = require('pdfkit');

const app = express();
// Railway-Healthcheck: vor allen Weiterleitungen/Logins, damit ein kaputter Build nicht live geht
app.get('/healthz', (req, res) => res.type('text').send('ok'));
// Noetig hinter einem Reverse-Proxy (Railway, Heroku, etc.), damit Express erkennt,
// dass die urspruengliche Verbindung ueber HTTPS lief - sonst werden "secure"-Cookies
// (siehe unten) nicht zuverlaessig gesetzt und der Login haengt sich scheinbar auf.
app.set('trust proxy', 1);
app.use(express.json({ limit: '25mb' }));

// Verhindert, dass Browser oder ein zwischengeschalteter Proxy (z.B. bei Railway) Antworten
// der API zwischenspeichern - sonst kann z.B. ein Login-Versuch faelschlich aus dem Cache
// beantwortet werden (304 Not Modified, ohne dass der Server ihn tatsaechlich verarbeitet).
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// ---------- Login/Session ----------
// Ohne gesetztes SESSION_SECRET wird beim Start eines generiert - das invalidiert
// bestehende Sessions bei jedem Neustart. Fuer den Produktivbetrieb SESSION_SECRET setzen.
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 30 * 24 * 60 * 60 * 1000, // 30 Tage
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production' && process.env.DISABLE_SECURE_COOKIE !== 'true',
  },
}));

const PUBLIC_PATHS = new Set([
  '/login.html', '/login.js', '/style.css', '/api/login', '/api/year-calendar.ics',
  '/manifest.json', '/favicon.png', '/umfrage-table.js',
  '/icons/apple-touch-icon.png', '/icons/icon-192.png', '/icons/icon-512.png',
  '/nk/login', '/nk-manifest.json', '/api/diktat/siri', '/diktat-manifest.json', '/icons/diktat-icon-192.png', '/icons/diktat-icon-512.png', '/icons/diktat-apple-touch-icon.png', '/sw.js', '/icons/nk-apple-touch-icon.png', '/icons/nk-icon-192.png', '/icons/nk-icon-512.png',
]);
app.use((req, res, next) => {
  if (PUBLIC_PATHS.has(req.path)) return next();
  // Freigegebene Social-Media-Bilder muessen fuer Instagram/Facebook ohne Login abrufbar sein
  if (/^\/m\/[a-f0-9]{32}\.jpg$/.test(req.path)) return next();
  // Neckarsulmer Konzerte: Kalender-Abo und Lese-Links fuer Externe (geheimer Token statt Login)
  // Umfragen: oeffentlicher Link zum Zu-/Absagen (geheimer Token statt Login)
  if (/^\/u\/[A-Za-z0-9_-]{20,40}$/.test(req.path) || /^\/api\/public\/umfrage\/[A-Za-z0-9_-]{20,40}(\/(\d+|cast))?$/.test(req.path)) return next();
  if (/^\/nk\/kalender\/[a-f0-9]{48}\.ics$/.test(req.path)) return next();
  // Abgleich Vertrags-2Dos <-> Apple-Erinnerungen (Mac-Helfer, geheimer Schluessel im Header statt Login)
  if (/^\/api\/sync\/vertrags-2dos(\/[a-z0-9-]{1,80})?$/.test(req.path)) return next();
  if (/^\/nk\/s\/[A-Za-z0-9_-]{20,64}(\/datei\/\d+)?$/.test(req.path)) return next();
  if (req.session && req.session.userId) {
    // Konto bei jeder Anfrage frisch laden, damit geaenderte Rechte/Personen-Verknuepfungen
    // sofort gelten (ohne Neu-Anmeldung) und geloeschte Konten ausgesperrt werden.
    const user = db.prepare('SELECT * FROM app_users WHERE id = ?').get(req.session.userId);
    if (user) {
      req.user = user;
      req.isAdmin = !!user.is_admin;
      req.personId = user.person_id || null;
      req.tabs = access.effectiveTabs(user);
      return next();
    }
    req.session.userId = null;
  }
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Nicht angemeldet' });
  if (req.path === '/diktat') return res.redirect('/login.html?next=/diktat');
  // Eigener Einstieg fuer Neckarsulmer Konzerte: eigene Login-Seite, Ziel (z.B. ?concert=3) bleibt erhalten
  if (req.path === '/nk' || req.path === '/nk/') {
    const q = req.originalUrl.indexOf('?');
    return res.redirect('/nk/login' + (q >= 0 ? req.originalUrl.slice(q) : ''));
  }
  return res.redirect('/login.html');
});

// Reiter-Freigaben serverseitig durchsetzen: jede API gehoert zu einem oder mehreren Reitern.
// Erster passender Praefix gewinnt. Nicht aufgefuehrte Routen (z.B. /api/me) sind frei.
const API_TAB_RULES = [
  ['/api/nk/polls', ['nk_polls']],
  ['/api/nk/concerts', ['nk_projects']],
  ['/api/nk/sponsors', ['nk_sponsors']],
  ['/api/nk/contacts', ['nk_contacts']],
  ['/api/nk/budget-sources', ['nk_projects']],
  ['/api/nk/stats', ['nk_projects']],
  ['/api/nk/report', ['nk_projects']],
  ['/api/nk/tickets', ['nk_projects']],
  ['/api/nk/program', ['nk_projects']],
  ['/api/nk/', ['nk_polls', 'nk_projects', 'nk_sponsors', 'nk_contacts']],
  ['/api/push/', ['nk_polls', 'nk_projects', 'nk_sponsors', 'nk_contacts']],
  ['/api/tasks', ['tasks', 'calendar', 'contracts']],
  ['/api/diktat', ['tasks']],
  ['/api/calendar', ['tasks', 'calendar']],
  ['/api/time-entries', ['timetracking', 'tasks']],
  ['/api/reports', ['timetracking']],
  ['/api/warnings', ['timetracking']],
  ['/api/absences', ['timetracking']],
  ['/api/time-off', ['timetracking']],
  ['/api/year-events', ['yearcalendar']],
  ['/api/external-calendars', ['yearcalendar']],
  ['/api/external-calendar-events', ['yearcalendar']],
  ['/api/school-holidays', ['yearcalendar']],
  ['/api/public-holidays', ['yearcalendar']],
  ['/api/year-calendar/', ['yearcalendar']],
  ['/api/contract-events', ['contracts', 'yearcalendar']],
  ['/api/events', ['events']],
  ['/api/surveys', ['surveys']],
  ['/api/bfd-defaults', ['people']],
  ['/api/settings', ['people', 'timetracking']],
  ['/api/projects', ['tasks', 'calendar', 'people', 'yearcalendar']],
];
app.use((req, res, next) => {
  if (!req.user || !req.path.startsWith('/api/')) return next();
  if (req.path.startsWith('/api/backup') && !req.isAdmin) return res.status(403).json({ error: 'Nur für Administratoren' });
  // Personenliste darf jeder lesen (Namen/Farben), aendern nur mit Reiter "Personen"
  if (req.path.startsWith('/api/people') && req.method !== 'GET' && !req.tabs.includes('people')) {
    return res.status(403).json({ error: 'Kein Zugriff auf diesen Bereich' });
  }
  // Finder (Förder-/Presse-/Sponsorensuche): Admins immer, sonst per Reiter-Freigabe
  if (req.path.startsWith('/api/finder')) {
    return req.isAdmin || req.tabs.includes('finder') ? next() : res.status(403).json({ error: 'Kein Zugriff auf diesen Bereich' });
  }
  // Locations › Voctails › Tourplanung: Admins immer, sonst per Reiter-Freigabe
  if (req.path.startsWith('/api/locations')) {
    return req.isAdmin || req.tabs.includes('loc_voctails_tour') ? next() : res.status(403).json({ error: 'Kein Zugriff auf diesen Bereich' });
  }
  // Marketing (Social Media & Grafik): Admins immer, sonst per Reiter-Freigabe
  if (req.path.startsWith('/api/marketing')) {
    return req.isAdmin || req.tabs.includes('marketing') ? next() : res.status(403).json({ error: 'Kein Zugriff auf diesen Bereich' });
  }
  const rule = API_TAB_RULES.find(([prefix]) => req.path.startsWith(prefix));
  if (rule && !rule[1].some(t => req.tabs.includes(t))) {
    return res.status(403).json({ error: 'Kein Zugriff auf diesen Bereich' });
  }
  next();
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Benutzername und Passwort erforderlich' });
  const user = db.prepare('SELECT * FROM app_users WHERE username = ?').get(username.trim());
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'Benutzername oder Passwort falsch' });
  }
  req.session.userId = user.id;
  req.session.username = user.username;
  res.json({ ok: true, username: user.username });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', (req, res) => {
  const person = req.personId ? db.prepare('SELECT id, name, short_code, color FROM people WHERE id = ?').get(req.personId) : null;
  const disp = access.userDisplay(req.user, person);
  res.json({
    id: req.user.id,
    username: req.user.username,
    person_id: person ? person.id : null,
    person_name: person ? person.name : null,
    display_name: disp.name,
    short_code: disp.short,
    color: disp.color,
    is_admin: req.isAdmin,
    tabs: req.tabs,
  });
});

app.post('/api/account/change-password', (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (!new_password || new_password.length < 6) {
    return res.status(400).json({ error: 'Neues Passwort muss mindestens 6 Zeichen haben' });
  }
  const user = db.prepare('SELECT * FROM app_users WHERE id = ?').get(req.session.userId);
  if (!user || !bcrypt.compareSync(current_password || '', user.password_hash)) {
    return res.status(401).json({ error: 'Aktuelles Passwort ist falsch' });
  }
  const newHash = bcrypt.hashSync(new_password, 10);
  db.prepare('UPDATE app_users SET password_hash = ? WHERE id = ?').run(newHash, user.id);
  res.json({ ok: true });
});

// Person, auf die ein Konto in der Zeiterfassung beschraenkt ist: null = Admin (keine
// Einschraenkung), -1 = Nicht-Admin ohne verknuepfte Person (darf nichts Fremdes sehen).
function restrictedPersonId(req) {
  if (req.isAdmin) return null;
  return req.personId || -1;
}

// Schuetzt Zeiterfassungs-Routen: Nicht-Admin-Logins duerfen nur mit der eigenen person_id arbeiten.
function enforceOwnPerson(req, res, next) {
  const own = restrictedPersonId(req);
  if (own === null) return next(); // Admin
  const bodyPersonId = req.body && req.body.person_id;
  const queryPersonId = req.query && req.query.person_id;
  if ((bodyPersonId && +bodyPersonId !== own) || (queryPersonId && +queryPersonId !== own)) {
    return res.status(403).json({ error: 'Nur eigene Zeiterfassung erlaubt' });
  }
  if (req.body && 'person_id' in req.body) req.body.person_id = own;
  if (req.query && !req.query.person_id) req.query.person_id = String(own);
  next();
}

// ---------- Benutzerverwaltung (weitere Login-Konten) ----------
function requireAdmin(req, res, next) {
  if (!req.isAdmin) return res.status(403).json({ error: 'Nur für Administratoren' });
  next();
}
app.use('/api/users', requireAdmin);

app.get('/api/users', (req, res) => {
  const users = db.prepare(`
    SELECT u.id, u.username, u.created_at, u.person_id, u.is_admin, u.allowed_tabs, u.display_name,
      p.name AS person_name, p.short_code AS person_short_code, p.color AS person_color
    FROM app_users u LEFT JOIN people p ON p.id = u.person_id
    ORDER BY u.username
  `).all();
  res.json(users.map(u => ({
    id: u.id, username: u.username, created_at: u.created_at, person_id: u.person_id,
    person_name: u.person_name, display_name: u.display_name, is_admin: !!u.is_admin,
    tabs: access.effectiveTabs(u), tabs_customized: u.allowed_tabs !== null,
    display: access.userDisplay(u, u.person_id ? { name: u.person_name, short_code: u.person_short_code, color: u.person_color } : null),
    is_me: u.id === req.user.id,
  })));
});

app.post('/api/users', (req, res) => {
  const { username, password, person_id, is_admin, tabs, display_name } = req.body || {};
  if (!username || !username.trim()) return res.status(400).json({ error: 'Benutzername ist erforderlich' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'Passwort muss mindestens 6 Zeichen haben' });
  const existing = db.prepare('SELECT id FROM app_users WHERE username = ?').get(username.trim());
  if (existing) return res.status(409).json({ error: 'Benutzername ist bereits vergeben' });
  const hash = bcrypt.hashSync(password, 10);
  const info = db.prepare(`
    INSERT INTO app_users (username, password_hash, person_id, is_admin, allowed_tabs, display_name) VALUES (?, ?, ?, ?, ?, ?)
  `).run(username.trim(), hash, person_id || null, is_admin ? 1 : 0, access.normalizeTabsInput(tabs), (display_name || '').trim() || null);
  res.status(201).json({ id: info.lastInsertRowid, username: username.trim() });
});

// Konto bearbeiten: verknuepfte Person (fuer die Zeiterfassung), Admin-Recht, Reiter-Freigaben, Anzeigename.
app.put('/api/users/:id', (req, res) => {
  const user = db.prepare('SELECT * FROM app_users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'Benutzer nicht gefunden' });
  const { person_id, is_admin, tabs, display_name } = req.body || {};
  const nextAdmin = is_admin === undefined ? !!user.is_admin : !!is_admin;
  if (!nextAdmin && user.id === req.user.id) {
    return res.status(400).json({ error: 'Die eigenen Admin-Rechte können nicht entfernt werden' });
  }
  if (!nextAdmin && user.is_admin) {
    const admins = db.prepare('SELECT COUNT(*) AS c FROM app_users WHERE is_admin = 1').get().c;
    if (admins <= 1) return res.status(400).json({ error: 'Es muss mindestens ein Admin-Konto bleiben' });
  }
  if (person_id) {
    const other = db.prepare('SELECT username FROM app_users WHERE person_id = ? AND id != ?').get(person_id, user.id);
    if (other) return res.status(409).json({ error: `Diese Person ist bereits mit dem Konto „${other.username}“ verknüpft` });
  }
  db.prepare('UPDATE app_users SET person_id = ?, is_admin = ?, allowed_tabs = ?, display_name = ? WHERE id = ?').run(
    person_id === undefined ? user.person_id : (person_id || null),
    nextAdmin ? 1 : 0,
    tabs === undefined ? user.allowed_tabs : access.normalizeTabsInput(tabs),
    display_name === undefined ? user.display_name : ((display_name || '').trim() || null),
    user.id
  );
  res.json({ ok: true });
});

// Admin setzt das Passwort eines Kontos neu (ohne das alte zu kennen).
app.put('/api/users/:id/password', (req, res) => {
  const { new_password } = req.body || {};
  if (!new_password || new_password.length < 6) {
    return res.status(400).json({ error: 'Neues Passwort muss mindestens 6 Zeichen haben' });
  }
  const info = db.prepare('UPDATE app_users SET password_hash = ? WHERE id = ?')
    .run(bcrypt.hashSync(new_password, 10), req.params.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Benutzer nicht gefunden' });
  res.json({ ok: true });
});

app.delete('/api/users/:id', (req, res) => {
  const totalUsers = db.prepare('SELECT COUNT(*) AS c FROM app_users').get().c;
  if (totalUsers <= 1) return res.status(400).json({ error: 'Das letzte verbleibende Konto kann nicht gelöscht werden' });
  if (+req.params.id === req.session.userId) return res.status(400).json({ error: 'Das eigene, gerade angemeldete Konto kann nicht gelöscht werden' });
  db.prepare('DELETE FROM app_users WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// ---------- Neckarsulmer Konzerte als eigene "App" (/nk) ----------
// Gleiche Oberflaeche wie das Office-Tool, aber mit eigenem Namen, Icon und Manifest, damit
// sie sich auf dem iPhone als eigenes Symbol auf den Home-Bildschirm legen laesst. Im NK-Modus
// zeigt die Oberflaeche nur die Reiter der Neckarsulmer Konzerte.
function nkVariant(file) {
  let html = fs.readFileSync(path.join(__dirname, 'public', file), 'utf8');
  html = html
    .replace('<head>', '<head>\n<base href="/">\n<script>window.NK_MODE = true; document.documentElement.classList.add(\'nk-mode\');</script>')
    .replace(/<title>[^<]*<\/title>/, file === 'login.html' ? '<title>Anmelden – Neckarsulmer Konzerte</title>' : '<title>Neckarsulmer Konzerte</title>')
    .replace('href="manifest.json"', 'href="nk-manifest.json"')
    .replace('href="favicon.png"', 'href="icons/nk-icon-192.png"')
    .replace('href="icons/apple-touch-icon.png"', 'href="icons/nk-apple-touch-icon.png"')
    .replace('name="apple-mobile-web-app-title" content="Office-Tool"', 'name="apple-mobile-web-app-title" content="NK Konzerte"');
  if (file === 'login.html') {
    html = html.replace('<h1>Office-Tool</h1>', '<img src="icons/nk-icon-192.png" alt="" class="login-app-icon"><h1>Neckarsulmer Konzerte</h1>');
  }
  return html;
}
app.get('/nk', (req, res) => {
  // "/nk/" -> "/nk", sonst zeigen die relativen Pfade (style.css, app.js) ins Leere
  if (req.path.endsWith('/')) {
    const q = req.originalUrl.indexOf('?');
    return res.redirect('/nk' + (q >= 0 ? req.originalUrl.slice(q) : ''));
  }
  res.type('html').send(nkVariant('index.html'));
});
app.get('/nk/login', (req, res) => {
  if (req.session && req.session.userId) {
    const q = req.originalUrl.indexOf('?');
    return res.redirect('/nk' + (q >= 0 ? req.originalUrl.slice(q) : ''));
  }
  res.type('html').send(nkVariant('login.html'));
});

// Schon angemeldet: Login-Seite überspringen (sonst wirkt „Zurück“ wie ein Abmelden)
app.get('/login.html', (req, res, next) => {
  if (!(req.session && req.session.userId)) return next();
  res.redirect(req.query.next === '/diktat' ? '/diktat' : '/');
});

app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;

// ---------- Helpers ----------
function sanitizePerson(p) {
  if (!p) return p;
  const { pin_hash, email, ...rest } = p;
  return rest;
}

const actualMinutesStmt = db.prepare(`
  SELECT COALESCE(SUM(duration_minutes), 0) AS m
  FROM time_entries
  WHERE task_id = ? AND duration_minutes IS NOT NULL
`);

function getTaskWithAssignments(taskId) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) return null;
  const people = db.prepare(`
    SELECT p.* FROM people p
    JOIN task_assignments ta ON ta.person_id = p.id
    WHERE ta.task_id = ?
    ORDER BY p.name
  `).all(taskId).map(sanitizePerson);
  const project = task.project_id ? db.prepare('SELECT id, name, color FROM projects WHERE id = ?').get(task.project_id) : null;
  return { ...task, people, project, actual_minutes: actualMinutesStmt.get(taskId).m };
}

function allTasksWithAssignments() {
  const tasks = db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all();
  const assignStmt = db.prepare(`
    SELECT p.* FROM people p
    JOIN task_assignments ta ON ta.person_id = p.id
    WHERE ta.task_id = ?
    ORDER BY p.name
  `);
  const projects = new Map(db.prepare('SELECT id, name, color FROM projects').all().map(p => [p.id, p]));
  return tasks.map(t => ({
    ...t,
    people: assignStmt.all(t.id).map(sanitizePerson),
    project: t.project_id ? (projects.get(t.project_id) || null) : null,
    actual_minutes: actualMinutesStmt.get(t.id).m,
  }));
}

// Stoppt eine laufende Zeiterfassung einer Person (falls vorhanden) und gibt true zurueck, wenn gestoppt wurde
function autoStopRunningForPerson(personId, now) {
  const running = db.prepare('SELECT * FROM time_entries WHERE person_id = ? AND running = 1').get(personId);
  if (!running) return false;
  const durationMin = computeMinutesBetween(running.start_time, formatHMS(now));
  db.prepare('UPDATE time_entries SET end_time = ?, duration_minutes = ?, running = 0 WHERE id = ?')
    .run(formatHMS(now), durationMin, running.id);
  recomputeDailyWarning(personId, running.date);
  return true;
}

// Maximale taegliche Arbeitszeit, ab der eine Warnung protokolliert wird (Minuten).
// 600 = 10 Std, die gesetzliche Hoechstgrenze lt. ArbZG §3 - als Orientierungswert,
// keine rechtsverbindliche Pruefung. Bei Bedarf hier anpassen.
const DAILY_MAX_MINUTES = 600;

function recomputeDailyWarning(personId, date) {
  const total = db.prepare(`
    SELECT COALESCE(SUM(duration_minutes), 0) AS m
    FROM time_entries WHERE person_id = ? AND date = ? AND duration_minutes IS NOT NULL
  `).get(personId, date).m;
  const existing = db.prepare('SELECT * FROM work_time_warnings WHERE person_id = ? AND date = ?').get(personId, date);
  if (total > DAILY_MAX_MINUTES) {
    if (existing) db.prepare('UPDATE work_time_warnings SET minutes = ? WHERE id = ?').run(total, existing.id);
    else db.prepare('INSERT INTO work_time_warnings (person_id, date, minutes) VALUES (?, ?, ?)').run(personId, date, total);
  } else if (existing) {
    db.prepare('DELETE FROM work_time_warnings WHERE id = ?').run(existing.id);
  }
}

function getMondayOf(date) {
  const d = new Date(date);
  const day = d.getDay();
  d.setDate(d.getDate() + ((day === 0 ? -6 : 1) - day));
  d.setHours(0, 0, 0, 0);
  return d;
}

// Abwesenheiten (Urlaub, Krank, Seminar, Sonstiges) je Tag mit angerechneten Minuten: eigene Stundenangabe
// der Abwesenheit (gilt jeden Tag, auch am Wochenende - z.B. krank an einem Sonntag mit 4 Std Dienst),
// sonst 8 Std je Werktag. -> Map(datum -> [{ type, note, minutes }])
function absenceDays(personId, from, to) {
  const rows = db.prepare(`
    SELECT date_from, date_to, type, note, minutes_per_day FROM absences
    WHERE person_id = ? AND date_to >= ? AND date_from <= ?
  `).all(personId, from, to);
  const days = new Map();
  rows.forEach(r => {
    const start = new Date(Math.max(new Date(r.date_from).getTime(), new Date(from).getTime()));
    const end = new Date(Math.min(new Date(r.date_to).getTime(), new Date(to).getTime()));
    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      const dow = d.getDay();
      const minutes = r.minutes_per_day != null ? r.minutes_per_day : (dow !== 0 && dow !== 6 ? 480 : 0);
      const iso = isoDateLocal(d);
      if (!days.has(iso)) days.set(iso, []);
      days.get(iso).push({ type: r.type, note: r.note, minutes });
    }
  });
  return days;
}

function absenceCreditMinutes(personId, from, to) {
  let minutes = 0;
  absenceDays(personId, from, to).forEach(list => list.forEach(a => { minutes += a.minutes; }));
  return minutes;
}

// BFD-Zuschlag: 1 Std Freizeitausgleich pro Samstagsdienst, 2 Std pro Sonn-/Feiertagsdienst,
// halbiert bei "halben Arbeitstagen" (< 4 Std an diesem Tag gearbeitet). Nur fuer Personen
// mit Vertragsart 'BFD', da dies eine BFD-spezifische Vertragsregelung ist. -> Map(datum -> Minuten)
function weekendHolidayBonusDays(personId, from, to) {
  const rows = db.prepare(`
    SELECT date, SUM(duration_minutes) AS minutes
    FROM time_entries
    WHERE person_id = ? AND date BETWEEN ? AND ? AND duration_minutes IS NOT NULL
    GROUP BY date
  `).all(personId, from, to);

  const days = new Map();
  rows.forEach(r => {
    const d = new Date(r.date);
    const dow = d.getDay();
    const holiday = isHoliday(r.date);
    if (dow !== 0 && dow !== 6 && !holiday) return; // normaler Werktag, kein Zuschlag

    const isHalfDay = r.minutes < 240;
    if (dow === 6 && !holiday) {
      days.set(r.date, isHalfDay ? 30 : 60); // Samstag: 1 Std, halbiert 30 Min
    } else {
      days.set(r.date, isHalfDay ? 60 : 120); // Sonntag oder Feiertag: 2 Std, halbiert 60 Min
    }
  });
  return days;
}

function weekendHolidayBonusMinutes(personId, from, to) {
  let bonus = 0;
  weekendHolidayBonusDays(personId, from, to).forEach(m => { bonus += m; });
  return bonus;
}

// Bereits genommener Freizeitausgleich im Zeitraum (reduziert die Ueberstunden-Bilanz)
function timeOffCompensationMinutes(personId, from, to) {
  return db.prepare(`
    SELECT COALESCE(SUM(minutes), 0) AS m FROM time_off_compensation
    WHERE person_id = ? AND date BETWEEN ? AND ?
  `).get(personId, from, to).m;
}

// BFD-Grenzwerte lt. Vereinbarung: max. 30 Ueberstunden bzw. max. 10 Minusstunden im Einzelfall
const BFD_MAX_OVERTIME_MINUTES = 30 * 60;
const BFD_MAX_UNDERTIME_MINUTES = 10 * 60;

function bfdThresholdWarning(diffMinutes) {
  if (diffMinutes === null) return null;
  if (diffMinutes > BFD_MAX_OVERTIME_MINUTES) return 'Überstunden-Grenze (30 Std) überschritten';
  if (diffMinutes < -BFD_MAX_UNDERTIME_MINUTES) return 'Minusstunden-Grenze (10 Std) überschritten';
  return null;
}

// ---- Aehnlichkeits-Schaetzung fuer Aufgabendauer ----
const STOPWORDS = new Set([
  'und', 'der', 'die', 'das', 'für', 'fuer', 'mit', 'von', 'den', 'dem', 'des',
  'ein', 'eine', 'einen', 'einem', 'einer', 'im', 'am', 'an', 'zu', 'auf', 'bei',
  'pro', 'aus', 'ist', 'sind', 'wird', 'werden', 'oder', 'als', 'auch',
]);

function tokenize(str) {
  return (str || '')
    .toLowerCase()
    .replace(/[^a-z0-9äöüß\s]/gi, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOPWORDS.has(w));
}

function jaccardSimilarity(tokensA, tokensB) {
  if (!tokensA.length || !tokensB.length) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let intersection = 0;
  for (const t of setA) if (setB.has(t)) intersection++;
  const unionSize = new Set([...setA, ...setB]).size;
  return unionSize === 0 ? 0 : intersection / unionSize;
}

function formatHMS(date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`;
}
function isoDateLocal(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function timeStrToMinutes(t) {
  const parts = t.split(':').map(Number);
  return parts[0] * 60 + parts[1] + (parts[2] || 0) / 60;
}
// Differenz zweier "HH:MM"/"HH:MM:SS"-Zeiten in Minuten. Liegt das Ende vor dem Start,
// wird ein Tagesuebertrag angenommen (z.B. Schicht 17:00-00:00 -> 7 Std, nicht negativ).
function computeMinutesBetween(startStr, endStr) {
  const start = timeStrToMinutes(startStr);
  let end = timeStrToMinutes(endStr);
  if (end < start) end += 1440;
  return Math.round(end - start);
}

const timeEntryJoinSelect = `
  SELECT te.*, p.name AS person_name, t.title AS task_title
  FROM time_entries te
  JOIN people p ON p.id = te.person_id
  LEFT JOIN tasks t ON t.id = te.task_id
`;

// ---------- People ----------
function normalizeShortCode(v) {
  const s = String(v || '').trim().toUpperCase().slice(0, 4);
  return s || null;
}

app.get('/api/people', (req, res) => {
  const people = db.prepare('SELECT * FROM people ORDER BY active DESC, name').all();
  res.json(people.map(sanitizePerson));
});

app.post('/api/people', (req, res) => {
  const {
    name, role, color, weekly_target_minutes,
    contract_type, vacation_days_total, probation_weeks, contract_start, contract_end, seminar_days_total, short_code,
  } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Name ist erforderlich' });
  const info = db.prepare(`
    INSERT INTO people (
      name, role, color, weekly_target_minutes,
      contract_type, vacation_days_total, probation_weeks, contract_start, contract_end, seminar_days_total, short_code
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    name.trim(),
    role || null,
    color || '#4f46e5',
    weekly_target_minutes || null,
    contract_type || null,
    vacation_days_total || null,
    probation_weeks || null,
    contract_start || null,
    contract_end || null,
    seminar_days_total || null,
    normalizeShortCode(short_code)
  );
  res.status(201).json(sanitizePerson(db.prepare('SELECT * FROM people WHERE id = ?').get(info.lastInsertRowid)));
});

app.put('/api/people/:id', (req, res) => {
  const {
    name, role, color, active, weekly_target_minutes,
    contract_type, vacation_days_total, probation_weeks, contract_start, contract_end, seminar_days_total, short_code,
  } = req.body;
  const existing = db.prepare('SELECT * FROM people WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Person nicht gefunden' });

  db.prepare(`
    UPDATE people SET name = ?, role = ?, color = ?, active = ?, weekly_target_minutes = ?,
      contract_type = ?, vacation_days_total = ?, probation_weeks = ?, contract_start = ?, contract_end = ?, seminar_days_total = ?,
      short_code = ?
    WHERE id = ?
  `).run(
    name ?? existing.name,
    role ?? existing.role,
    color ?? existing.color,
    active === undefined ? existing.active : (active ? 1 : 0),
    weekly_target_minutes === undefined ? existing.weekly_target_minutes : weekly_target_minutes,
    contract_type === undefined ? existing.contract_type : contract_type,
    vacation_days_total === undefined ? existing.vacation_days_total : vacation_days_total,
    probation_weeks === undefined ? existing.probation_weeks : probation_weeks,
    contract_start === undefined ? existing.contract_start : contract_start,
    contract_end === undefined ? existing.contract_end : contract_end,
    seminar_days_total === undefined ? existing.seminar_days_total : seminar_days_total,
    short_code === undefined ? existing.short_code : normalizeShortCode(short_code),
    req.params.id
  );
  res.json(sanitizePerson(db.prepare('SELECT * FROM people WHERE id = ?').get(req.params.id)));
});

app.delete('/api/people/:id', (req, res) => {
  db.prepare('DELETE FROM people WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// Standardregularien BFD, als Vorschlag zum Uebernehmen (kein Automatismus ohne Bestaetigung)
const BFD_DEFAULTS = { weekly_hours: 40, vacation_days: 28, probation_weeks: 6 };
app.get('/api/bfd-defaults', (req, res) => res.json(BFD_DEFAULTS));

// Liest eine hochgeladene BFD-Vereinbarung (PDF, als Base64) aus und extrahiert
// Dienstzeit, Urlaubstage, Probezeit, Vertragszeitraum und Seminartage per Texterkennung.
// Liefert nur Vorschlaege - die Person entscheidet im Frontend, was sie uebernimmt.
app.post('/api/people/parse-contract', async (req, res) => {
  const { file_base64 } = req.body;
  if (!file_base64) return res.status(400).json({ error: 'file_base64 ist erforderlich' });

  let text;
  try {
    const { PDFParse } = require('pdf-parse');
    const buffer = Buffer.from(file_base64, 'base64');
    const parser = new PDFParse({ data: buffer });
    const result = await parser.getText();
    text = result.text;
    await parser.destroy();
  } catch (err) {
    return res.status(400).json({ error: 'PDF konnte nicht gelesen werden: ' + err.message });
  }

  const GERMAN_NUMBER_WORDS = {
    eine: 1, einen: 1, zwei: 2, drei: 3, vier: 4, fünf: 5, fuenf: 5, sechs: 6,
    sieben: 7, acht: 8, neun: 9, zehn: 10, elf: 11, zwölf: 12, zwoelf: 12,
  };
  function parseGermanNumber(str) {
    if (!str) return null;
    const digit = str.match(/\d+/);
    if (digit) return Number(digit[0]);
    const word = str.trim().toLowerCase();
    return GERMAN_NUMBER_WORDS[word] ?? null;
  }

  const weeklyMatch = text.match(/wöchentlichen\s+Dienstzeit\s+von\s+(\d+)\s*Stunden/i);
  const vacationMatch = text.match(/(\d+)\s*Tage\s+Urlaub\s+zu\s+gewähren/i);
  const probationMatch = text.match(/ersten\s+(\w+)\s+Wochen[\s\S]{0,40}?Probezeit/i);
  const periodMatch = text.match(/dauert\s+vom\s+(\d{2}\.\d{2}\.\d{4})\s+bis(?:\s+zum)?\s+(\d{2}\.\d{2}\.\d{4})/i);
  const seminarMatch = text.match(/insgesamt\s+(\d+)\s+Seminartage/i);

  const toIsoDate = (deDate) => {
    if (!deDate) return null;
    const [d, m, y] = deDate.split('.');
    return `${y}-${m}-${d}`;
  };

  const result = {
    weekly_hours: weeklyMatch ? Number(weeklyMatch[1]) : null,
    vacation_days: vacationMatch ? Number(vacationMatch[1]) : null,
    probation_weeks: probationMatch ? parseGermanNumber(probationMatch[1]) : null,
    contract_start: periodMatch ? toIsoDate(periodMatch[1]) : null,
    contract_end: periodMatch ? toIsoDate(periodMatch[2]) : null,
    seminar_days_total: seminarMatch ? Number(seminarMatch[1]) : null,
  };
  result.found_count = Object.values(result).filter(v => v !== null).length;
  // Wenn kaum Text extrahiert werden konnte, ist das PDF vermutlich ein Scan/Foto ohne
  // Textebene - dafuer braeuchte es OCR, was dieses Tool nicht mitbringt.
  result.likely_scanned = text.replace(/\s|--\s*\d+\s*of\s*\d+\s*--/g, '').length < 200;
  if (result.likely_scanned) {
    result.message = 'Diese PDF-Datei enthält keinen erkennbaren Text (vermutlich ein Scan oder Foto ohne Textebene). Automatisches Auslesen ist so nicht möglich - bitte die Werte manuell eintragen.';
  }

  res.json(result);
});

// ---------- Tasks ----------
app.get('/api/tasks', (req, res) => {
  res.json(allTasksWithAssignments());
});

app.post('/api/tasks', (req, res) => {
  const { title, description, estimated_minutes, person_ids, priority, due_date, due_time, project_id, start_date, recurrence } = req.body;
  if (!title || !title.trim()) return res.status(400).json({ error: 'Titel ist erforderlich' });

  // Wiederholung (woechentlich/monatlich/jaehrlich) erzeugt mehrere verknuepfte Aufgaben mit
  // jeweils verschobenem Faelligkeitsdatum - braucht ein due_date als Ausgangspunkt.
  const dueDates = [due_date || null];
  if (recurrence && recurrence.type && recurrence.type !== 'keine' && recurrence.until && due_date) {
    const step = { weekly: 7, monthly: 'month', yearly: 'year' }[recurrence.type];
    if (step) {
      let current = new Date(due_date);
      const until = new Date(recurrence.until);
      while (true) {
        if (step === 'month') current.setMonth(current.getMonth() + 1);
        else if (step === 'year') current.setFullYear(current.getFullYear() + 1);
        else current.setDate(current.getDate() + step);
        if (current > until) break;
        dueDates.push(isoDateLocal(current));
        if (dueDates.length > 200) break; // Sicherheitsgrenze
      }
    }
  }
  const recurrenceGroup = dueDates.length > 1 ? crypto.randomBytes(8).toString('hex') : null;

  const stmt = db.prepare(`
    INSERT INTO tasks (title, description, estimated_minutes, priority, due_date, due_time, project_id, start_date, recurrence_group)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const assignStmt = db.prepare('INSERT OR IGNORE INTO task_assignments (task_id, person_id) VALUES (?, ?)');
  const taskIds = dueDates.map(d => {
    const info = stmt.run(title.trim(), description || null, estimated_minutes || 60, priority || 'mittel', d, due_time || null, project_id || null, start_date || null, recurrenceGroup);
    const taskId = info.lastInsertRowid;
    if (Array.isArray(person_ids)) {
      for (const pid of person_ids) assignStmt.run(taskId, pid);
    }
    return taskId;
  });

  res.status(201).json(getTaskWithAssignments(taskIds[0]));
});

app.delete('/api/tasks/series/:group', (req, res) => {
  db.prepare('DELETE FROM tasks WHERE recurrence_group = ?').run(req.params.group);
  res.status(204).end();
});

app.put('/api/tasks/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Aufgabe nicht gefunden' });
  const { title, description, estimated_minutes, status, person_ids, priority, due_date, due_time, clear_due_date, project_id, clear_project, start_date, clear_start_date, manual_rank, clear_manual_rank } = req.body;
  // 'due_time' in req.body erlaubt gezieltes Loeschen der Uhrzeit (z.B. auf null), ohne
  // gleichzeitig das Faelligkeitsdatum zu loeschen (anders als clear_due_date, das beides loescht).
  const nextDueTime = clear_due_date ? null : ('due_time' in req.body ? due_time : existing.due_time);
  db.prepare(`
    UPDATE tasks SET title = ?, description = ?, estimated_minutes = ?, status = ?, priority = ?, due_date = ?, due_time = ?, project_id = ?, start_date = ?, manual_rank = ?
    WHERE id = ?
  `).run(
    title ?? existing.title,
    description ?? existing.description,
    estimated_minutes ?? existing.estimated_minutes,
    status ?? existing.status,
    priority ?? existing.priority,
    clear_due_date ? null : (due_date ?? existing.due_date),
    nextDueTime,
    clear_project ? null : (project_id ?? existing.project_id),
    clear_start_date ? null : (start_date ?? existing.start_date),
    clear_manual_rank ? null : (manual_rank ?? existing.manual_rank),
    req.params.id
  );
  if (Array.isArray(person_ids)) {
    db.prepare('DELETE FROM task_assignments WHERE task_id = ?').run(req.params.id);
    const stmt = db.prepare('INSERT OR IGNORE INTO task_assignments (task_id, person_id) VALUES (?, ?)');
    for (const pid of person_ids) stmt.run(req.params.id, pid);
  }
  // Falls diese Aufgabe zu einem Vertraege-Flowchart-Punkt gehoert, Status dorthin
  // zurueckspiegeln (z.B. wenn jemand die Aufgabe direkt im Aufgaben-Tab erledigt).
  if (status !== undefined) {
    try { nkContractTodos.syncFromTask(+req.params.id, status, req.user && req.user.id); } catch (e) { console.error('[nk] Sync Aufgabe->2Do:', e.message); }
    const linkedItem = db.prepare('SELECT * FROM contract_flowchart_items WHERE task_id = ?').get(req.params.id);
    if (linkedItem && linkedItem.status !== status) {
      db.prepare('UPDATE contract_flowchart_items SET status = ? WHERE id = ?').run(status, linkedItem.id);
      refreshContractEventStatus(linkedItem.event_id);
    }
  }
  res.json(getTaskWithAssignments(req.params.id));
});

// Vertrags-2Dos (Neckarsulmer Konzerte) einspielen - nur Admins. Jeder Schluessel wird nur
// einmal angelegt; die Daten liegen bewusst nicht im Repo (siehe nk-contract-todos.js).
app.post('/api/nk/contract-todos/import', (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: 'Nur für Admins' });
  try { res.json(nkContractTodos.seed((req.body || {}).items)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Abgleich mit Apple-Erinnerungen: Liste lesen bzw. ein 2Do ab-/anhaken (Header X-Sync-Token)
app.get('/api/sync/vertrags-2dos', (req, res) => {
  if (!nkContractTodos.tokenOk(req.get('X-Sync-Token'))) return res.status(403).json({ error: 'Schlüssel fehlt oder falsch' });
  res.json({ items: nkContractTodos.syncList() });
});
app.post('/api/sync/vertrags-2dos/:key', (req, res) => {
  if (!nkContractTodos.tokenOk(req.get('X-Sync-Token'))) return res.status(403).json({ error: 'Schlüssel fehlt oder falsch' });
  if (typeof (req.body || {}).done !== 'boolean') return res.status(400).json({ error: 'done (true/false) fehlt' });
  if (!nkContractTodos.syncSetDone(req.params.key, req.body.done)) return res.status(404).json({ error: '2Do nicht gefunden' });
  res.json({ ok: true });
});
// Schluessel fuer den Mac-Helfer abholen (nur Admins)
app.get('/api/nk/contract-todos/sync-token', (req, res) => {
  if (!req.isAdmin) return res.status(403).json({ error: 'Nur für Admins' });
  res.json({ token: nkContractTodos.syncToken() });
});

app.delete('/api/tasks/:id', (req, res) => {
  db.prepare('DELETE FROM tasks WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// ---------- Projekte ----------
app.get('/api/projects', (req, res) => {
  res.json(db.prepare('SELECT * FROM projects ORDER BY name').all());
});

app.post('/api/projects', (req, res) => {
  const { name, color } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'Name ist erforderlich' });
  const existing = db.prepare('SELECT id FROM projects WHERE name = ?').get(name.trim());
  if (existing) return res.status(409).json({ error: 'Projekt existiert bereits' });
  const info = db.prepare('INSERT INTO projects (name, color) VALUES (?, ?)').run(name.trim(), color || '#4f46e5');
  res.status(201).json(db.prepare('SELECT * FROM projects WHERE id = ?').get(info.lastInsertRowid));
});

app.put('/api/projects/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Projekt nicht gefunden' });
  const { name, color } = req.body || {};
  db.prepare('UPDATE projects SET name = ?, color = ? WHERE id = ?')
    .run(name ?? existing.name, color ?? existing.color, req.params.id);
  res.json(db.prepare('SELECT * FROM projects WHERE id = ?').get(req.params.id));
});

app.delete('/api/projects/:id', (req, res) => {
  db.prepare('DELETE FROM projects WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// Schaetzt die Dauer einer (neuen) Aufgabe anhand frueher erfasster Zeiten aehnlicher Aufgaben
app.get('/api/tasks/estimate', (req, res) => {
  const title = (req.query.title || '').trim();
  const excludeId = req.query.exclude_id ? Number(req.query.exclude_id) : null;
  if (!title) return res.json({ suggested_minutes: null, based_on_count: 0, examples: [] });

  const rows = db.prepare(`
    SELECT t.id, t.title, COALESCE(SUM(te.duration_minutes), 0) AS actual_minutes
    FROM tasks t
    LEFT JOIN time_entries te ON te.task_id = t.id AND te.duration_minutes IS NOT NULL
    WHERE t.id != COALESCE(?, -1)
    GROUP BY t.id
    HAVING actual_minutes > 0
  `).all(excludeId);

  const queryTokens = tokenize(title);
  const scored = rows
    .map(r => ({ ...r, score: jaccardSimilarity(queryTokens, tokenize(r.title)) }))
    .filter(r => r.score >= 0.34)
    .sort((a, b) => b.score - a.score);

  if (!scored.length) return res.json({ suggested_minutes: null, based_on_count: 0, examples: [] });

  const top = scored.slice(0, 5);
  const suggested = Math.round(top.reduce((sum, r) => sum + r.actual_minutes, 0) / top.length / 5) * 5;

  res.json({
    suggested_minutes: suggested,
    based_on_count: top.length,
    examples: top.slice(0, 3).map(r => ({ title: r.title, minutes: r.actual_minutes })),
  });
});

// ---------- Calendar ----------
// Query params: from=YYYY-MM-DD&to=YYYY-MM-DD
app.get('/api/calendar', (req, res) => {
  const { from, to } = req.query;
  let rows;
  if (from && to) {
    rows = db.prepare(`
      SELECT ce.*, t.title AS task_title, t.status AS task_status, p.name AS person_name, p.color AS person_color, pr.name AS project_name, pr.color AS project_color
      FROM calendar_entries ce
      JOIN tasks t ON t.id = ce.task_id
      JOIN people p ON p.id = ce.person_id
      LEFT JOIN projects pr ON pr.id = t.project_id
      WHERE ce.date BETWEEN ? AND ?
      ORDER BY ce.date, ce.start_time
    `).all(from, to);
  } else {
    rows = db.prepare(`
      SELECT ce.*, t.title AS task_title, t.status AS task_status, p.name AS person_name, p.color AS person_color, pr.name AS project_name, pr.color AS project_color
      FROM calendar_entries ce
      JOIN tasks t ON t.id = ce.task_id
      JOIN people p ON p.id = ce.person_id
      LEFT JOIN projects pr ON pr.id = t.project_id
      ORDER BY ce.date, ce.start_time
    `).all();
  }
  res.json(rows);
});

app.post('/api/calendar', (req, res) => {
  const { task_id, person_id, date, start_time, end_time, end_date } = req.body;
  if (!task_id || !person_id || !date || !start_time || !end_time) {
    return res.status(400).json({ error: 'task_id, person_id, date, start_time und end_time sind erforderlich' });
  }

  // Mehrtages-Termin: end_date > date legt fuer jeden Tag im Zeitraum einen eigenen
  // Eintrag mit derselben Uhrzeit an, verknuepft ueber eine gemeinsame series_id.
  const dates = [date];
  if (end_date && end_date > date) {
    let cur = new Date(date);
    const last = new Date(end_date);
    while (true) {
      cur.setDate(cur.getDate() + 1);
      if (cur > last) break;
      dates.push(isoDateLocal(cur));
      if (dates.length > 60) break; // Sicherheitsgrenze
    }
  }
  const seriesId = dates.length > 1 ? crypto.randomBytes(8).toString('hex') : null;

  const stmt = db.prepare(`
    INSERT INTO calendar_entries (task_id, person_id, date, start_time, end_time, series_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const ids = dates.map(d => stmt.run(task_id, person_id, d, start_time, end_time, seriesId).lastInsertRowid);

  const row = db.prepare(`
    SELECT ce.*, t.title AS task_title, t.status AS task_status, p.name AS person_name, p.color AS person_color, pr.name AS project_name, pr.color AS project_color
    FROM calendar_entries ce
    JOIN tasks t ON t.id = ce.task_id
    JOIN people p ON p.id = ce.person_id
    LEFT JOIN projects pr ON pr.id = t.project_id
    WHERE ce.id = ?
  `).get(ids[0]);
  res.status(201).json(row);
});

app.put('/api/calendar/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM calendar_entries WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Termin nicht gefunden' });
  const { date, start_time, end_time, person_id } = req.body;
  db.prepare('UPDATE calendar_entries SET date = ?, start_time = ?, end_time = ?, person_id = ? WHERE id = ?')
    .run(
      date ?? existing.date,
      start_time ?? existing.start_time,
      end_time ?? existing.end_time,
      person_id ?? existing.person_id,
      req.params.id
    );
  const row = db.prepare(`
    SELECT ce.*, t.title AS task_title, t.status AS task_status, p.name AS person_name, p.color AS person_color, pr.name AS project_name, pr.color AS project_color
    FROM calendar_entries ce
    JOIN tasks t ON t.id = ce.task_id
    JOIN people p ON p.id = ce.person_id
    LEFT JOIN projects pr ON pr.id = t.project_id
    WHERE ce.id = ?
  `).get(req.params.id);
  res.json(row);
});

app.delete('/api/calendar/series/:seriesId', (req, res) => {
  db.prepare('DELETE FROM calendar_entries WHERE series_id = ?').run(req.params.seriesId);
  res.status(204).end();
});

app.delete('/api/calendar/:id', (req, res) => {
  db.prepare('DELETE FROM calendar_entries WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// iCal-Export der Planung im angegebenen Zeitraum
app.get('/api/calendar/export.ics', (req, res) => {
  const { from, to } = req.query;
  if (!from || !to) return res.status(400).json({ error: 'from und to sind erforderlich' });

  const rows = db.prepare(`
    SELECT ce.*, t.title AS task_title, t.description AS task_description, p.name AS person_name
    FROM calendar_entries ce
    JOIN tasks t ON t.id = ce.task_id
    JOIN people p ON p.id = ce.person_id
    LEFT JOIN projects pr ON pr.id = t.project_id
    WHERE ce.date BETWEEN ? AND ?
    ORDER BY ce.date, ce.start_time
  `).all(from, to);

  const icsEscape = (s) => String(s || '').replace(/[\\,;]/g, m => '\\' + m).replace(/\n/g, '\\n');
  const toIcsDateTime = (date, time) => `${date.replace(/-/g, '')}T${time.replace(/:/g, '').padEnd(6, '0')}`;

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Buero-Aufgabenplaner//DE',
    'CALSCALE:GREGORIAN',
  ];
  rows.forEach(r => {
    lines.push(
      'BEGIN:VEVENT',
      `UID:calendar-entry-${r.id}@office-task-tool`,
      `DTSTART:${toIcsDateTime(r.date, r.start_time)}`,
      `DTEND:${toIcsDateTime(r.date, r.end_time)}`,
      `SUMMARY:${icsEscape(r.task_title)} (${icsEscape(r.person_name)})`,
      r.task_description ? `DESCRIPTION:${icsEscape(r.task_description)}` : null,
      'END:VEVENT'
    );
  });
  lines.push('END:VCALENDAR');

  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="kalender_${from}_${to}.ics"`);
  res.send(lines.filter(Boolean).join('\r\n'));
});

// ---------- Time entries (Zeiterfassung) ----------
app.get('/api/time-entries', enforceOwnPerson, (req, res) => {
  const { person_id, from, to } = req.query;
  let query = `
    SELECT te.*, p.name AS person_name, t.title AS task_title
    FROM time_entries te
    JOIN people p ON p.id = te.person_id
    LEFT JOIN tasks t ON t.id = te.task_id
    WHERE 1=1
  `;
  const params = [];
  if (person_id) { query += ' AND te.person_id = ?'; params.push(person_id); }
  if (from) { query += ' AND te.date >= ?'; params.push(from); }
  if (to) { query += ' AND te.date <= ?'; params.push(to); }
  query += ' ORDER BY te.date DESC, te.start_time DESC';
  res.json(db.prepare(query).all(...params));
});

app.post('/api/time-entries', enforceOwnPerson, (req, res) => {
  const { person_id, task_id, date, start_time, end_time, duration_minutes, break_start, break_end, break_minutes, note } = req.body;
  if (!person_id || !date) return res.status(400).json({ error: 'person_id und date sind erforderlich' });

  let breakMin = break_minutes || null;
  if (!breakMin && break_start && break_end) breakMin = computeMinutesBetween(break_start, break_end);

  let minutes = duration_minutes;
  if (!minutes && start_time && end_time) {
    minutes = computeMinutesBetween(start_time, end_time);
    if (breakMin) minutes = Math.max(0, minutes - breakMin);
  }

  const info = db.prepare(`
    INSERT INTO time_entries (person_id, task_id, date, start_time, end_time, duration_minutes, note, break_start, break_end, break_minutes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    person_id, task_id || null, date, start_time || null, end_time || null,
    minutes || null, note || null, break_start || null, break_end || null, breakMin || null
  );

  recomputeDailyWarning(person_id, date);

  const row = db.prepare(`${timeEntryJoinSelect} WHERE te.id = ?`).get(info.lastInsertRowid);
  res.status(201).json(row);
});

app.put('/api/time-entries/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM time_entries WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Eintrag nicht gefunden' });
  const own = restrictedPersonId(req);
  if (own !== null && existing.person_id !== own) {
    return res.status(403).json({ error: 'Nur eigene Zeiterfassung erlaubt' });
  }
  if (own !== null && req.body.person_id && +req.body.person_id !== own) {
    return res.status(403).json({ error: 'Nur eigene Zeiterfassung erlaubt' });
  }
  if (existing.running) return res.status(400).json({ error: 'Laufende Zeiterfassung kann nicht bearbeitet werden, bitte zuerst stoppen' });

  const {
    person_id, task_id, date, start_time, end_time, duration_minutes,
    break_start, break_end, break_minutes, note, clear_task, clear_break,
  } = req.body;

  const newStart = start_time !== undefined ? (start_time || null) : existing.start_time;
  const newEnd = end_time !== undefined ? (end_time || null) : existing.end_time;
  const newBreakStart = clear_break ? null : (break_start !== undefined ? (break_start || null) : existing.break_start);
  const newBreakEnd = clear_break ? null : (break_end !== undefined ? (break_end || null) : existing.break_end);

  let breakMin = clear_break ? null : (break_minutes !== undefined ? break_minutes : null);
  if (!breakMin && newBreakStart && newBreakEnd) breakMin = computeMinutesBetween(newBreakStart, newBreakEnd);

  let minutes = duration_minutes;
  if (minutes === undefined) {
    if (newStart && newEnd) {
      minutes = computeMinutesBetween(newStart, newEnd);
      if (breakMin) minutes = Math.max(0, minutes - breakMin);
    } else {
      minutes = existing.duration_minutes;
    }
  }

  const newPersonId = person_id ?? existing.person_id;
  const newDate = date ?? existing.date;

  db.prepare(`
    UPDATE time_entries SET person_id = ?, task_id = ?, date = ?, start_time = ?, end_time = ?,
      duration_minutes = ?, note = ?, break_start = ?, break_end = ?, break_minutes = ?
    WHERE id = ?
  `).run(
    newPersonId,
    clear_task ? null : (task_id !== undefined ? (task_id || null) : existing.task_id),
    newDate,
    newStart,
    newEnd,
    minutes ?? null,
    note !== undefined ? note : existing.note,
    newBreakStart,
    newBreakEnd,
    breakMin || null,
    req.params.id
  );

  recomputeDailyWarning(existing.person_id, existing.date);
  if (newPersonId !== existing.person_id || newDate !== existing.date) {
    recomputeDailyWarning(newPersonId, newDate);
  }

  res.json(db.prepare(`${timeEntryJoinSelect} WHERE te.id = ?`).get(req.params.id));
});

app.delete('/api/time-entries/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM time_entries WHERE id = ?').get(req.params.id);
  const own = restrictedPersonId(req);
  if (own !== null && existing && existing.person_id !== own) {
    return res.status(403).json({ error: 'Nur eigene Zeiterfassung erlaubt' });
  }
  db.prepare('DELETE FROM time_entries WHERE id = ?').run(req.params.id);
  if (existing) recomputeDailyWarning(existing.person_id, existing.date);
  res.status(204).end();
});

// ---------- Start/Stopp-Zeiterfassung pro Aufgabe ----------
app.get('/api/time-entries/active', (req, res) => {
  const own = restrictedPersonId(req);
  const rows = own !== null
    ? db.prepare(`${timeEntryJoinSelect} WHERE te.running = 1 AND te.person_id = ? ORDER BY te.start_time`).all(own)
    : db.prepare(`${timeEntryJoinSelect} WHERE te.running = 1 ORDER BY te.start_time`).all();
  res.json(rows);
});

app.post('/api/time-entries/start', enforceOwnPerson, (req, res) => {
  const { person_id, task_id } = req.body;
  if (!person_id || !task_id) return res.status(400).json({ error: 'person_id und task_id sind erforderlich' });

  const now = new Date();
  autoStopRunningForPerson(person_id, now);

  const info = db.prepare(`
    INSERT INTO time_entries (person_id, task_id, date, start_time, running)
    VALUES (?, ?, ?, ?, 1)
  `).run(person_id, task_id, isoDateLocal(now), formatHMS(now));

  res.status(201).json(db.prepare(`${timeEntryJoinSelect} WHERE te.id = ?`).get(info.lastInsertRowid));
});

app.post('/api/time-entries/:id/stop', (req, res) => {
  const entry = db.prepare('SELECT * FROM time_entries WHERE id = ?').get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Eintrag nicht gefunden' });
  const own = restrictedPersonId(req);
  if (own !== null && entry.person_id !== own) {
    return res.status(403).json({ error: 'Nur eigene Zeiterfassung erlaubt' });
  }
  if (!entry.running) return res.status(400).json({ error: 'Dieser Eintrag laeuft nicht' });

  const now = new Date();
  const durationMin = computeMinutesBetween(entry.start_time, formatHMS(now));
  db.prepare('UPDATE time_entries SET end_time = ?, duration_minutes = ?, running = 0 WHERE id = ?')
    .run(formatHMS(now), durationMin, req.params.id);
  recomputeDailyWarning(entry.person_id, entry.date);

  res.json(db.prepare(`${timeEntryJoinSelect} WHERE te.id = ?`).get(req.params.id));
});

// CSV-Export der Zeiterfassung, z.B. fuer die Lohnabrechnung
app.get('/api/time-entries/export.csv', enforceOwnPerson, (req, res) => {
  const { person_id, from, to } = req.query;
  let query = `
    SELECT te.date, p.name AS person_name, te.start_time, te.end_time, te.break_minutes, te.duration_minutes, t.title AS task_title, te.note
    FROM time_entries te
    JOIN people p ON p.id = te.person_id
    LEFT JOIN tasks t ON t.id = te.task_id
    WHERE te.duration_minutes IS NOT NULL
  `;
  const params = [];
  if (person_id) { query += ' AND te.person_id = ?'; params.push(person_id); }
  if (from) { query += ' AND te.date >= ?'; params.push(from); }
  if (to) { query += ' AND te.date <= ?'; params.push(to); }
  query += ' ORDER BY te.date, p.name';
  const rows = db.prepare(query).all(...params);

  const csvEscape = (v) => {
    const s = String(v ?? '');
    return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ['Datum', 'Person', 'Start', 'Ende', 'Pause (Min)', 'Dauer (Min)', 'Aufgabe', 'Notiz'];
  const lines = [header.join(';')];
  rows.forEach(r => {
    lines.push([
      r.date, r.person_name, r.start_time || '', r.end_time || '', r.break_minutes ?? '',
      r.duration_minutes ?? '', r.task_title || '', r.note || '',
    ].map(csvEscape).join(';'));
  });

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="zeiterfassung_${from || 'alle'}_${to || 'alle'}.csv"`);
  res.send('\uFEFF' + lines.join('\r\n')); // BOM fuer korrekte Umlaute in Excel
});

// ---------- Warnungen (Tageshöchstarbeitszeit überschritten) ----------
app.get('/api/warnings', (req, res) => {
  const { from, to } = req.query;
  const own = restrictedPersonId(req);
  const person_id = own !== null ? own : req.query.person_id;
  let query = `
    SELECT w.*, p.name AS person_name FROM work_time_warnings w
    JOIN people p ON p.id = w.person_id
    WHERE 1=1
  `;
  const params = [];
  if (person_id) { query += ' AND w.person_id = ?'; params.push(person_id); }
  if (from) { query += ' AND w.date >= ?'; params.push(from); }
  if (to) { query += ' AND w.date <= ?'; params.push(to); }
  query += ' ORDER BY w.date DESC';
  res.json({ daily_max_minutes: DAILY_MAX_MINUTES, warnings: db.prepare(query).all(...params) });
});

// ---------- Wochenreport (Soll vs. Ist) ----------
app.get('/api/reports/week', (req, res) => {
  const refDate = req.query.date ? new Date(req.query.date) : new Date();
  const day = refDate.getDay();
  const monday = new Date(refDate);
  monday.setDate(refDate.getDate() + ((day === 0 ? -6 : 1) - day));
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  const from = isoDateLocal(monday);
  const to = isoDateLocal(sunday);

  const own = restrictedPersonId(req);
  const people = (own !== null
    ? db.prepare('SELECT * FROM people WHERE active = 1 AND id = ? ORDER BY name').all(own)
    : db.prepare('SELECT * FROM people WHERE active = 1 ORDER BY name').all()
  );
  const actualStmt = db.prepare(`
    SELECT COALESCE(SUM(duration_minutes), 0) AS m
    FROM time_entries
    WHERE person_id = ? AND date BETWEEN ? AND ? AND duration_minutes IS NOT NULL
  `);

  const toolStartDate = getToolStartDate();
  const report = people.map(p => {
    const isBfd = p.contract_type === 'BFD';
    // Wochen komplett vor dem hinterlegten Vertragsbeginn ODER vor dem globalen Tool-Start-Datum
    // bekommen kein Soll angesetzt (keine Minusstunden fuer Zeit vor der eigentlichen Taetigkeit
    // bzw. bevor das Tool ueberhaupt benutzt wurde) - gilt fuer alle Vertragsarten.
    const beforeContractStart = (p.contract_start && to < p.contract_start) || to < toolStartDate;
    let actual = actualStmt.get(p.id, from, to).m + absenceCreditMinutes(p.id, from, to);
    if (isBfd) {
      actual += weekendHolidayBonusMinutes(p.id, from, to);
      actual -= timeOffCompensationMinutes(p.id, from, to);
    }
    const targetMinutes = beforeContractStart ? null : (p.weekly_target_minutes || null);
    const diff = targetMinutes ? actual - targetMinutes : null;
    // Ueber- und Unterstunden zusammengerechnet: Stand am Ende dieser Woche (seit Beginn)
    const saldo = targetMinutes ? lifetimeBalance(p, to) : null;
    return {
      person_id: p.id,
      person_name: p.name,
      target_minutes: targetMinutes,
      actual_minutes: actual,
      diff_minutes: diff,
      saldo_minutes: saldo && saldo.available ? saldo.diff_minutes : null,
      bfd_warning: isBfd ? bfdThresholdWarning(saldo && saldo.available ? saldo.diff_minutes : diff) : null,
    };
  });

  res.json({ from, to, report });
});

// Tagesaufschluesselung (Mo-So) fuer eine Person in einer bestimmten Woche - fuer die
// anklickbaren Zeilen im (Mehrwochen-)Wochenreport.
app.get('/api/reports/week-detail', (req, res) => {
  const personId = req.query.person_id;
  if (!personId) return res.status(400).json({ error: 'person_id ist erforderlich' });
  const own = restrictedPersonId(req);
  if (own !== null && +personId !== own) {
    return res.status(403).json({ error: 'Nur eigene Zeiterfassung erlaubt' });
  }
  const person = db.prepare('SELECT * FROM people WHERE id = ?').get(personId);
  if (!person) return res.status(404).json({ error: 'Person nicht gefunden' });

  const refDate = req.query.date ? new Date(req.query.date) : new Date();
  const day = refDate.getDay();
  const monday = new Date(refDate);
  monday.setDate(refDate.getDate() + ((day === 0 ? -6 : 1) - day));

  const entriesStmt = db.prepare(`
    SELECT te.*, t.title AS task_title
    FROM time_entries te
    LEFT JOIN tasks t ON t.id = te.task_id
    WHERE te.person_id = ? AND te.date = ?
    ORDER BY te.start_time
  `);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  const from = isoDateLocal(monday), to = isoDateLocal(sunday);
  const isBfd = person.contract_type === 'BFD';
  const abwesend = absenceDays(person.id, from, to);
  const bonus = isBfd ? weekendHolidayBonusDays(person.id, from, to) : new Map();
  const ausgleich = new Map(db.prepare(`
    SELECT date, SUM(minutes) AS m FROM time_off_compensation WHERE person_id = ? AND date BETWEEN ? AND ? GROUP BY date
  `).all(person.id, from, to).map(r => [r.date, r.m]));
  const days = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    const iso = isoDateLocal(d);
    const entries = entriesStmt.all(personId, iso);
    const totalMinutes = entries.reduce((sum, e) => sum + (e.duration_minutes || 0), 0);
    days.push({
      date: iso, entries, total_minutes: totalMinutes,
      absences: abwesend.get(iso) || [],                 // Urlaub/Krank/Seminar … mit angerechneten Minuten
      bonus_minutes: bonus.get(iso) || 0,                // Wochenend-/Feiertagszuschlag (BFD)
      timeoff_minutes: isBfd ? (ausgleich.get(iso) || 0) : 0,   // genommener Freizeitausgleich (BFD)
    });
  }
  const gearbeitet = days.reduce((s_, d) => s_ + d.total_minutes, 0);
  const angerechnet = days.reduce((s_, d) => s_ + d.absences.reduce((a, x) => a + x.minutes, 0), 0);
  const zuschlag = days.reduce((s_, d) => s_ + d.bonus_minutes, 0);
  const ausgleichSumme = days.reduce((s_, d) => s_ + d.timeoff_minutes, 0);
  const vorStart = (person.contract_start && to < person.contract_start) || to < getToolStartDate();
  const soll = vorStart ? null : (person.weekly_target_minutes || null);
  const ist = gearbeitet + angerechnet + zuschlag - ausgleichSumme;
  const saldo = soll ? lifetimeBalance(person, to) : null;
  res.json({
    person_id: +personId, person_name: person.name, days,
    summary: {
      worked_minutes: gearbeitet, absence_minutes: angerechnet, bonus_minutes: zuschlag, timeoff_minutes: ausgleichSumme,
      actual_minutes: ist, target_minutes: soll, diff_minutes: soll ? ist - soll : null,
      saldo_minutes: saldo && saldo.available ? saldo.diff_minutes : null,
    },
  });
});

const DE_WEEKDAYS = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
function fmtDurationDE(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return `${h} Std ${m} Min`;
  if (h) return `${h} Std`;
  return `${m} Min`;
}
function fmtDateDE(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.${y}`;
}

// PDF-Export der Arbeitszeit einer Person ueber einen frei waehlbaren Zeitraum:
// Tabelle mit Datum, Wochentag, erfasster Dauer je Tag, plus Summe am Ende.
app.get('/api/reports/timesheet-pdf', (req, res) => {
  const { person_id, from, to } = req.query;
  if (!person_id || !from || !to) {
    return res.status(400).json({ error: 'person_id, from und to sind erforderlich' });
  }
  const own = restrictedPersonId(req);
  if (own !== null && +person_id !== own) {
    return res.status(403).json({ error: 'Nur eigene Zeiterfassung erlaubt' });
  }
  const person = db.prepare('SELECT * FROM people WHERE id = ?').get(person_id);
  if (!person) return res.status(404).json({ error: 'Person nicht gefunden' });

  const entryRows = db.prepare(`
    SELECT date, start_time, end_time, break_start, break_end, break_minutes, duration_minutes
    FROM time_entries
    WHERE person_id = ? AND date BETWEEN ? AND ? AND duration_minutes IS NOT NULL
    ORDER BY date, start_time
  `).all(person_id, from, to);
  const byDate = new Map();
  entryRows.forEach(r => {
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date).push(r);
  });

  const days = [];
  let cur = new Date(from);
  const end = new Date(to);
  while (cur <= end) {
    const iso = isoDateLocal(cur);
    const entries = byDate.get(iso) || [];
    days.push({ date: iso, entries, minutes: entries.reduce((s, e) => s + (e.duration_minutes || 0), 0) });
    cur.setDate(cur.getDate() + 1);
  }
  const total = days.reduce((sum, d) => sum + d.minutes, 0);

  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `attachment; filename="Arbeitszeit-${person.name.replace(/[^a-zA-Z0-9]/g, '_')}-${from}_bis_${to}.pdf"`);

  const doc = new PDFDocument({ margin: 40, size: 'A4' });
  doc.pipe(res);

  doc.fontSize(16).text('Arbeitszeitnachweis', { align: 'left' });
  doc.fontSize(11).moveDown(0.3);
  doc.text(`Person: ${person.name}`);
  doc.text(`Zeitraum: ${fmtDateDE(from)} – ${fmtDateDE(to)}`);
  doc.moveDown();

  const colDate = 40, colDay = 100, colStart = 165, colEnd = 215, colBreak = 265, colDuration = 350;
  const pageBottom = 780;

  function drawHeader() {
    const y = doc.y;
    doc.fontSize(9.5).font('Helvetica-Bold');
    doc.text('Datum', colDate, y);
    doc.text('Wochentag', colDay, y);
    doc.text('Beginn', colStart, y);
    doc.text('Ende', colEnd, y);
    doc.text('Pause', colBreak, y);
    doc.text('Dauer', colDuration, y);
    doc.moveDown(0.5);
    doc.font('Helvetica').fontSize(9.5);
    doc.moveTo(40, doc.y).lineTo(555, doc.y).strokeColor('#cccccc').stroke();
    doc.moveDown(0.3);
  }
  drawHeader();

  days.forEach(d => {
    if (doc.y > pageBottom) { doc.addPage(); drawHeader(); }
    const dow = DE_WEEKDAYS[new Date(d.date).getDay()];

    if (!d.entries.length) {
      const rowY = doc.y;
      doc.text(fmtDateDE(d.date), colDate, rowY);
      doc.text(dow, colDay, rowY);
      doc.text('–', colStart, rowY);
      doc.moveDown(0.4);
      return;
    }

    d.entries.forEach((e, i) => {
      if (doc.y > pageBottom) { doc.addPage(); drawHeader(); }
      const rowY = doc.y;
      doc.text(i === 0 ? fmtDateDE(d.date) : '', colDate, rowY);
      doc.text(i === 0 ? dow : '', colDay, rowY);
      doc.text(e.start_time ? e.start_time.slice(0, 5) : '–', colStart, rowY);
      doc.text(e.end_time ? e.end_time.slice(0, 5) : '–', colEnd, rowY);
      const breakText = e.break_start && e.break_end
        ? `${e.break_start.slice(0, 5)}–${e.break_end.slice(0, 5)}`
        : (e.break_minutes ? `${e.break_minutes} Min` : '–');
      doc.text(breakText, colBreak, rowY);
      doc.text(e.duration_minutes ? fmtDurationDE(e.duration_minutes) : '–', colDuration, rowY);
      doc.moveDown(0.4);
    });

    if (d.entries.length > 1) {
      if (doc.y > pageBottom) { doc.addPage(); drawHeader(); }
      const sumRowY = doc.y;
      doc.font('Helvetica-Oblique');
      doc.text('Tagessumme', colDay, sumRowY);
      doc.text(fmtDurationDE(d.minutes), colDuration, sumRowY);
      doc.font('Helvetica');
      doc.moveDown(0.4);
    }
  });

  if (doc.y > pageBottom) { doc.addPage(); }
  doc.moveDown(0.3);
  doc.moveTo(40, doc.y).lineTo(555, doc.y).strokeColor('#333333').stroke();
  doc.moveDown(0.3);
  doc.font('Helvetica-Bold').fontSize(11);
  const sumY = doc.y;
  doc.text('Gesamtsumme', colDate, sumY);
  doc.text(fmtDurationDE(total), colDuration, sumY);

  doc.end();
});

// Kumulierte Ueber-/Unterstunden einer Person seit dem ersten erfassten Zeiteintrag bis heute bzw. bis
// zum Ende der Woche von `bis` (Saldo am Ende jeder Woche im Wochenreport), inkl. Abwesenheits-Gutschrift.
function lifetimeBalance(person, bis = null) {
  if (!person.weekly_target_minutes) return { available: false };
  const firstRow = db.prepare(`
    SELECT MIN(date) AS d FROM time_entries WHERE person_id = ? AND duration_minutes IS NOT NULL
  `).get(person.id);
  if (!firstRow.d) return { available: false };

  const firstMondayFromEntries = getMondayOf(new Date(firstRow.d));
  const isBfd = person.contract_type === 'BFD';
  // Nie vor dem hinterlegten Vertragsbeginn ODER vor dem globalen Tool-Start-Datum zu zaehlen
  // anfangen, auch wenn zufaellig ein frueherer Zeiteintrag existiert - sonst wuerden Wochen vor
  // dem eigentlichen Start bzw. vor der Tool-Nutzung faelschlich als Minusstunden einfliessen.
  const toolStartMonday = getMondayOf(new Date(getToolStartDate()));
  let firstMonday = firstMondayFromEntries;
  if (person.contract_start && new Date(person.contract_start) > firstMonday) firstMonday = getMondayOf(new Date(person.contract_start));
  if (toolStartMonday > firstMonday) firstMonday = toolStartMonday;
  const heute = new Date();
  const ende = bis && new Date(bis) < heute ? new Date(bis) : heute;
  const lastMonday = getMondayOf(ende);
  const weeksCounted = Math.max(0, Math.round((lastMonday - firstMonday) / (7 * 24 * 60 * 60 * 1000)) + 1);
  const rangeFrom = isoDateLocal(firstMonday);
  // ganze Woche bis Sonntag, aber nie ueber heute hinaus
  const sonntag = new Date(lastMonday); sonntag.setDate(sonntag.getDate() + 6);
  const rangeTo = isoDateLocal(sonntag < heute ? sonntag : heute);
  if (!weeksCounted) return { available: true, total_actual_minutes: 0, total_target_minutes: 0, diff_minutes: 0, weeks_counted: 0, first_date: firstRow.d, bfd_warning: null };

  let total = db.prepare(`
    SELECT COALESCE(SUM(duration_minutes), 0) AS m FROM time_entries
    WHERE person_id = ? AND date BETWEEN ? AND ? AND duration_minutes IS NOT NULL
  `).get(person.id, rangeFrom, rangeTo).m;
  total += absenceCreditMinutes(person.id, rangeFrom, rangeTo);
  if (isBfd) {
    total += weekendHolidayBonusMinutes(person.id, rangeFrom, rangeTo);
    total -= timeOffCompensationMinutes(person.id, rangeFrom, rangeTo);
  }
  const totalTarget = weeksCounted * person.weekly_target_minutes;
  const diff = total - totalTarget;
  return {
    available: true,
    total_actual_minutes: total,
    total_target_minutes: totalTarget,
    diff_minutes: diff,
    weeks_counted: weeksCounted,
    first_date: firstRow.d,
    bfd_warning: isBfd ? bfdThresholdWarning(diff) : null,
  };
}

app.get('/api/reports/lifetime', (req, res) => {
  const personId = req.query.person_id;
  if (!personId) return res.status(400).json({ error: 'person_id ist erforderlich' });
  const own = restrictedPersonId(req);
  if (own !== null && +personId !== own) {
    return res.status(403).json({ error: 'Nur eigene Zeiterfassung erlaubt' });
  }
  const person = db.prepare('SELECT * FROM people WHERE id = ?').get(personId);
  if (!person) return res.status(404).json({ error: 'Person nicht gefunden' });
  res.json(lifetimeBalance(person, req.query.to || null));
});

// ---------- Freizeitausgleich (genommene Ausgleichszeit fuer Ueberstunden) ----------
app.get('/api/time-off', (req, res) => {
  const { person_id, from, to } = req.query;
  let query = `
    SELECT t.*, p.name AS person_name FROM time_off_compensation t
    JOIN people p ON p.id = t.person_id
    WHERE 1=1
  `;
  const params = [];
  if (person_id) { query += ' AND t.person_id = ?'; params.push(person_id); }
  if (from) { query += ' AND t.date >= ?'; params.push(from); }
  if (to) { query += ' AND t.date <= ?'; params.push(to); }
  query += ' ORDER BY t.date DESC';
  res.json(db.prepare(query).all(...params));
});

app.post('/api/time-off', (req, res) => {
  const { person_id, date, minutes, note } = req.body;
  if (!person_id || !date || !minutes) {
    return res.status(400).json({ error: 'person_id, date und minutes sind erforderlich' });
  }
  const info = db.prepare('INSERT INTO time_off_compensation (person_id, date, minutes, note) VALUES (?, ?, ?, ?)')
    .run(person_id, date, minutes, note || null);
  res.status(201).json(db.prepare(`
    SELECT t.*, p.name AS person_name FROM time_off_compensation t JOIN people p ON p.id = t.person_id WHERE t.id = ?
  `).get(info.lastInsertRowid));
});

app.delete('/api/time-off/:id', (req, res) => {
  db.prepare('DELETE FROM time_off_compensation WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// ---------- Abwesenheiten ----------
app.get('/api/absences', (req, res) => {
  const { person_id, from, to } = req.query;
  let query = `
    SELECT a.*, p.name AS person_name, p.color AS person_color
    FROM absences a
    JOIN people p ON p.id = a.person_id
    WHERE 1=1
  `;
  const params = [];
  if (person_id) { query += ' AND a.person_id = ?'; params.push(person_id); }
  if (from) { query += ' AND a.date_to >= ?'; params.push(from); }
  if (to) { query += ' AND a.date_from <= ?'; params.push(to); }
  query += ' ORDER BY a.date_from DESC';
  res.json(db.prepare(query).all(...params));
});

app.post('/api/absences', (req, res) => {
  const { person_id, date_from, date_to, type, note, minutes_per_day } = req.body;
  if (!person_id || !date_from || !date_to) {
    return res.status(400).json({ error: 'person_id, date_from und date_to sind erforderlich' });
  }
  // eigene Stundenzahl je Tag (z.B. 4 Std Dienst am Sonntag), sonst leer = 8 Std je Werktag
  const minuten = minutes_per_day === '' || minutes_per_day == null ? null : Math.max(0, Math.round(+minutes_per_day));
  const info = db.prepare(`
    INSERT INTO absences (person_id, date_from, date_to, type, note, minutes_per_day) VALUES (?, ?, ?, ?, ?, ?)
  `).run(person_id, date_from, date_to, type || 'Urlaub', note || null, Number.isFinite(minuten) ? minuten : null);
  res.status(201).json(db.prepare(`
    SELECT a.*, p.name AS person_name, p.color AS person_color FROM absences a JOIN people p ON p.id = a.person_id WHERE a.id = ?
  `).get(info.lastInsertRowid));
});

app.delete('/api/absences/:id', (req, res) => {
  db.prepare('DELETE FROM absences WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// ---------- Dropbox-Backup der Datenbank ----------
app.get('/api/backup/status', (req, res) => {
  res.json({ configured: isBackupConfigured(), last_backup: getLastBackup() });
});

app.post('/api/backup/run', async (req, res) => {
  const result = await runBackup();
  res.json(result);
});

// Taeglich um 03:00 Uhr sichern
cron.schedule('0 3 * * *', () => {
  runBackup().catch(err => console.error('[Backup] Fehler beim geplanten Lauf:', err.message));
}, { timezone: 'Europe/Berlin' });

// Einmalig kurz nach dem Start sichern (deckt u.a. Deploys/Updates ab, da diese einen Neustart ausloesen)
setTimeout(() => {
  runBackup().catch(err => console.error('[Backup] Fehler beim Start-Backup:', err.message));
}, 15000);

// ================= JAHRESKALENDER =================
// Eigenstaendiger Jahres-Uebersichtskalender, unabhaengig vom Aufgaben-Kalender
// (calendar_entries). Termine, Feiertage, BW-Schulferien und abonnierte externe
// Kalender (z.B. Turnierkalender) werden hier zusammengefuehrt, wirken sich aber
// nicht auf Aufgaben oder deren Terminplanung aus.

app.get('/api/year-events', (req, res) => {
  const year = req.query.year || new Date().getFullYear();
  const rows = db.prepare(`
    SELECT ye.*, p.name AS project_name, p.color AS project_color
    FROM year_events ye
    LEFT JOIN projects p ON p.id = ye.project_id
    WHERE substr(ye.date, 1, 4) = ?
    ORDER BY ye.date
  `).all(String(year));
  res.json(rows);
});

// Legt einen Termin an - bei angegebener Wiederholung werden mehrere Eintraege
// (eine Serie mit gemeinsamer recurrence_group) erzeugt.
app.post('/api/year-events', (req, res) => {
  const { title, date, project_id, recurrence, start_time, end_time, end_date } = req.body || {};
  if (!title || !title.trim() || !date) {
    return res.status(400).json({ error: 'title und date sind erforderlich' });
  }

  const dates = [date];
  if (end_date && end_date > date) {
    // Durchgehender Mehrtages-Block (z.B. Urlaub) - ein Eintrag pro Tag im Zeitraum
    let current = new Date(date);
    const last = new Date(end_date);
    while (true) {
      current.setDate(current.getDate() + 1);
      if (current > last) break;
      dates.push(isoDateLocal(current));
      if (dates.length > 366) break; // Sicherheitsgrenze
    }
  } else if (recurrence && recurrence.type && recurrence.type !== 'keine' && recurrence.until) {
    const step = { weekly: 7, monthly: 'month', yearly: 'year' }[recurrence.type];
    if (step) {
      let current = new Date(date);
      const until = new Date(recurrence.until);
      // Erster Termin ist schon in dates[] enthalten, hier folgen die weiteren
      while (true) {
        if (step === 'month') current.setMonth(current.getMonth() + 1);
        else if (step === 'year') current.setFullYear(current.getFullYear() + 1);
        else current.setDate(current.getDate() + step);
        if (current > until) break;
        dates.push(isoDateLocal(current));
        if (dates.length > 500) break; // Sicherheitsgrenze gegen versehentliche Endlos-Serien
      }
    }
  }

  const recurrenceGroup = dates.length > 1 ? crypto.randomBytes(8).toString('hex') : null;
  const stmt = db.prepare('INSERT INTO year_events (title, date, start_time, end_time, project_id, recurrence_group) VALUES (?, ?, ?, ?, ?, ?)');
  const insertedIds = dates.map(d => stmt.run(title.trim(), d, start_time || null, end_time || null, project_id || null, recurrenceGroup).lastInsertRowid);

  res.status(201).json({ count: insertedIds.length, ids: insertedIds, recurrence_group: recurrenceGroup });
});

app.delete('/api/year-events/:id', (req, res) => {
  db.prepare('DELETE FROM year_events WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

app.delete('/api/year-events/group/:group', (req, res) => {
  db.prepare('DELETE FROM year_events WHERE recurrence_group = ?').run(req.params.group);
  res.status(204).end();
});

// BW-Schulferien fuer ein Jahr (hinterlegte Termine, siehe schulferien.js)
app.get('/api/school-holidays', (req, res) => {
  const year = req.query.year || new Date().getFullYear();
  res.json(getSchoolHolidaysForYear(Number(year)));
});

// Gesetzliche Feiertage fuer ein Jahr (bereits vorhandene Berechnung aus holidays.js)
app.get('/api/public-holidays', (req, res) => {
  const year = Number(req.query.year) || new Date().getFullYear();
  const set = getHolidaysForYear(year);
  res.json([...set].sort());
});

// ---------- Abonnierte externe Kalender ----------
app.get('/api/external-calendars', (req, res) => {
  res.json(db.prepare('SELECT id, name, ical_url, color, last_synced_at, last_sync_error FROM external_calendars ORDER BY name').all());
});

async function syncExternalCalendar(calendarId) {
  const cal = db.prepare('SELECT * FROM external_calendars WHERE id = ?').get(calendarId);
  if (!cal) return;
  try {
    const events = await fetchAndParseIcs(cal.ical_url);
    db.prepare('DELETE FROM external_calendar_events WHERE external_calendar_id = ?').run(calendarId);
    const stmt = db.prepare('INSERT INTO external_calendar_events (external_calendar_id, title, date, end_date) VALUES (?, ?, ?, ?)');
    for (const ev of events) stmt.run(calendarId, ev.title, ev.date, ev.end_date || null);
    db.prepare('UPDATE external_calendars SET last_synced_at = datetime(\'now\'), last_sync_error = NULL WHERE id = ?').run(calendarId);
  } catch (err) {
    db.prepare('UPDATE external_calendars SET last_sync_error = ? WHERE id = ?').run(err.message, calendarId);
    throw err;
  }
}

app.post('/api/external-calendars', async (req, res) => {
  const { name, ical_url, color } = req.body || {};
  if (!name || !name.trim() || !ical_url || !ical_url.trim()) {
    return res.status(400).json({ error: 'name und ical_url sind erforderlich' });
  }
  const info = db.prepare('INSERT INTO external_calendars (name, ical_url, color) VALUES (?, ?, ?)')
    .run(name.trim(), ical_url.trim(), color || '#8a8d90');
  try {
    await syncExternalCalendar(info.lastInsertRowid);
  } catch (err) {
    // Kalender bleibt trotzdem angelegt, Fehler steht in last_sync_error
  }
  res.status(201).json(db.prepare('SELECT id, name, ical_url, color, last_synced_at, last_sync_error FROM external_calendars WHERE id = ?').get(info.lastInsertRowid));
});

app.post('/api/external-calendars/:id/sync', async (req, res) => {
  try {
    await syncExternalCalendar(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

app.delete('/api/external-calendars/:id', (req, res) => {
  db.prepare('DELETE FROM external_calendars WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

app.get('/api/external-calendar-events', (req, res) => {
  const year = req.query.year || new Date().getFullYear();
  const rows = db.prepare(`
    SELECT e.*, c.name AS calendar_name, c.color AS calendar_color
    FROM external_calendar_events e
    JOIN external_calendars c ON c.id = e.external_calendar_id
    WHERE substr(e.date, 1, 4) = ?
    ORDER BY e.date
  `).all(String(year));
  res.json(rows);
});

// ---------- Abo-Link (geheimer Link, damit der gesamte Jahreskalender in Google/Apple/
// Outlook-Kalender eingebunden werden kann, ohne dass sich die Kalender-App einloggen muss) ----------
function getOrCreateShareToken() {
  const row = db.prepare("SELECT value FROM app_settings WHERE key = 'year_calendar_share_token'").get();
  if (row) return row.value;
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('year_calendar_share_token', ?)").run(token);
  return token;
}

app.get('/api/year-calendar/share-info', (req, res) => {
  const token = getOrCreateShareToken();
  res.json({ url: `${req.protocol}://${req.get('host')}/api/year-calendar.ics?token=${token}` });
});

// Globales Tool-Start-Datum: Wochen davor bekommen im Wochenreport kein Soll angesetzt (die
// Zeiterfassung wurde vor diesem Datum schlicht noch nicht benutzt, daher keine Warnungen).
function getToolStartDate() {
  const row = db.prepare("SELECT value FROM app_settings WHERE key = 'tool_start_date'").get();
  return row ? row.value : '2026-09-01';
}

app.get('/api/settings/tool-start-date', (req, res) => {
  res.json({ tool_start_date: getToolStartDate() });
});

app.put('/api/settings/tool-start-date', (req, res) => {
  const { tool_start_date } = req.body;
  if (!tool_start_date) return res.status(400).json({ error: 'tool_start_date ist erforderlich' });
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('tool_start_date', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(tool_start_date);
  res.json({ tool_start_date });
});

app.post('/api/year-calendar/share-info/regenerate', (req, res) => {
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('year_calendar_share_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(token);
  res.json({ url: `${req.protocol}://${req.get('host')}/api/year-calendar.ics?token=${token}` });
});

// Oeffentlicher iCal-Feed (kein Login, dafuer geheimer Token in der URL) - kombiniert
// alle manuell angelegten Jahreskalender-Termine und alle abonnierten externen Termine.
app.get('/api/year-calendar.ics', (req, res) => {
  const expected = getOrCreateShareToken();
  if (!req.query.token || req.query.token !== expected) {
    return res.status(403).send('Ungueltiger oder fehlender Token.');
  }
  const yearEvents = db.prepare('SELECT * FROM year_events').all();
  const externalEvents = db.prepare('SELECT * FROM external_calendar_events').all();
  const contractEvents = db.prepare('SELECT * FROM contract_events').all();
  const combined = [
    ...contractEvents.map(e => ({ uid: `ce-${e.id}`, title: `🎪 ${e.title}`, date: e.date, start_time: e.time })),
    ...yearEvents.map(e => ({ uid: `ye-${e.id}`, title: e.title, date: e.date, start_time: e.start_time, end_time: e.end_time })),
    ...externalEvents.map(e => ({ uid: `ext-${e.id}`, title: e.title, date: e.date })),
  ];
  const ics = buildIcs(combined, 'Jahreskalender');
  res.set('Content-Type', 'text/calendar; charset=utf-8');
  res.send(ics);
});

// Externe Kalender einmal taeglich automatisch aktualisieren
cron.schedule('30 4 * * *', async () => {
  const cals = db.prepare('SELECT id FROM external_calendars').all();
  for (const c of cals) {
    await syncExternalCalendar(c.id).catch(err => console.error('[Jahreskalender] Sync-Fehler:', err.message));
  }
}, { timezone: 'Europe/Berlin' });

// ===================== VERTRAEGE / VERANSTALTUNGEN =====================

function getContractEventFull(eventId) {
  const event = db.prepare('SELECT * FROM contract_events WHERE id = ?').get(eventId);
  if (!event) return null;
  const files = db.prepare('SELECT * FROM contract_event_files WHERE event_id = ? ORDER BY uploaded_at').all(eventId);
  const items = db.prepare(`
    SELECT cfi.*, p.name AS person_name, p.color AS person_color
    FROM contract_flowchart_items cfi
    LEFT JOIN people p ON p.id = cfi.person_id
    WHERE cfi.event_id = ?
    ORDER BY cfi.date, cfi.id
  `).all(eventId);
  return { ...event, files, items };
}

// Prueft nach jeder Aenderung, ob alle Punkte einer Veranstaltung erledigt sind, und
// setzt die Veranstaltung dann automatisch auf "erledigt" (bzw. zurueck auf "offen",
// falls nachtraeglich ein Punkt wieder geoeffnet oder neu hinzugefuegt wird).
function refreshContractEventStatus(eventId) {
  const items = db.prepare('SELECT status FROM contract_flowchart_items WHERE event_id = ?').all(eventId);
  const allDone = items.length > 0 && items.every(it => it.status === 'erledigt');
  db.prepare('UPDATE contract_events SET status = ? WHERE id = ?').run(allDone ? 'erledigt' : 'offen', eventId);
}

app.get('/api/contract-events', (req, res) => {
  const events = db.prepare('SELECT * FROM contract_events ORDER BY date, time').all();
  const withCounts = events.map(e => {
    const items = db.prepare('SELECT status FROM contract_flowchart_items WHERE event_id = ?').all(e.id);
    const total = items.length;
    const done = items.filter(it => it.status === 'erledigt').length;
    return { ...e, items_total: total, items_done: done };
  });
  res.json(withCounts);
});

app.get('/api/contract-events/:id', (req, res) => {
  const full = getContractEventFull(req.params.id);
  if (!full) return res.status(404).json({ error: 'Veranstaltung nicht gefunden' });
  res.json(full);
});

app.post('/api/contract-events', (req, res) => {
  const { title, date, time, location, notes } = req.body;
  if (!title || !title.trim() || !date) return res.status(400).json({ error: 'title und date sind erforderlich' });
  const dropboxFolder = contracts.sanitizeFolderName(title);
  const info = db.prepare(`
    INSERT INTO contract_events (title, date, time, location, notes, dropbox_folder)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(title.trim(), date, time || null, location || null, notes || null, dropboxFolder);
  res.status(201).json(getContractEventFull(info.lastInsertRowid));
});

app.put('/api/contract-events/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM contract_events WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Veranstaltung nicht gefunden' });
  const { title, date, time, location, notes } = req.body;
  db.prepare(`
    UPDATE contract_events SET title = ?, date = ?, time = ?, location = ?, notes = ? WHERE id = ?
  `).run(
    title !== undefined ? title.trim() : existing.title,
    date ?? existing.date,
    time !== undefined ? time : existing.time,
    location !== undefined ? location : existing.location,
    notes !== undefined ? notes : existing.notes,
    req.params.id
  );
  res.json(getContractEventFull(req.params.id));
});

app.delete('/api/contract-events/:id', (req, res) => {
  const items = db.prepare('SELECT task_id FROM contract_flowchart_items WHERE event_id = ? AND task_id IS NOT NULL').all(req.params.id);
  for (const it of items) db.prepare('DELETE FROM tasks WHERE id = ?').run(it.task_id);
  db.prepare('DELETE FROM contract_events WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// Datei-Upload (Mietvertrag/Gastspielvertrag/Sonstiges) - landet automatisch im
// passenden Dropbox-Unterordner (angelegt beim ersten Upload fuer diese Veranstaltung).
app.post('/api/contract-events/:id/files', async (req, res) => {
  const event = db.prepare('SELECT * FROM contract_events WHERE id = ?').get(req.params.id);
  if (!event) return res.status(404).json({ error: 'Veranstaltung nicht gefunden' });
  const { category, filename, file_base64 } = req.body;
  if (!category || !filename || !file_base64) {
    return res.status(400).json({ error: 'category, filename und file_base64 sind erforderlich' });
  }
  if (!contracts.isDropboxConfigured()) {
    return res.status(400).json({ error: 'Dropbox ist auf dem Server nicht konfiguriert.' });
  }
  try {
    const buffer = Buffer.from(file_base64, 'base64');
    const accessToken = await contracts.getAccessToken();
    const dropboxPath = await contracts.uploadContractFile(accessToken, event.dropbox_folder, filename, buffer);
    const info = db.prepare(`
      INSERT INTO contract_event_files (event_id, category, filename, dropbox_path) VALUES (?, ?, ?, ?)
    `).run(event.id, category, filename, dropboxPath);
    res.status(201).json(db.prepare('SELECT * FROM contract_event_files WHERE id = ?').get(info.lastInsertRowid));
  } catch (err) {
    res.status(500).json({ error: 'Datei-Upload zu Dropbox fehlgeschlagen: ' + err.message });
  }
});

app.delete('/api/contract-events/:id/files/:fileId', async (req, res) => {
  const file = db.prepare('SELECT * FROM contract_event_files WHERE id = ? AND event_id = ?').get(req.params.fileId, req.params.id);
  if (!file) return res.status(404).json({ error: 'Datei nicht gefunden' });
  try {
    if (file.dropbox_path && contracts.isDropboxConfigured()) {
      const accessToken = await contracts.getAccessToken();
      await contracts.deleteContractFile(accessToken, file.dropbox_path);
    }
  } catch (err) { /* Dropbox-Loeschung ist best effort, DB-Eintrag wird trotzdem entfernt */ }
  db.prepare('DELETE FROM contract_event_files WHERE id = ?').run(req.params.fileId);
  res.status(204).end();
});

// Oeffnet einen hochgeladenen Vertrag (kurzlebiger Dropbox-Link).
app.get('/api/contract-events/:id/files/:fileId/download', async (req, res) => {
  const file = db.prepare('SELECT * FROM contract_event_files WHERE id = ? AND event_id = ?').get(req.params.fileId, req.params.id);
  if (!file || !file.dropbox_path) return res.status(404).send('Datei nicht gefunden');
  try {
    const token = await contracts.getAccessToken();
    res.redirect(await contracts.getTemporaryLink(token, file.dropbox_path));
  } catch (err) {
    res.status(502).send('Datei konnte nicht aus Dropbox geladen werden: ' + err.message);
  }
});

// Legt die Veranstaltung einmalig als Termin im JPMR-Tool an (keine spaetere Synchronisation).
// Braucht JPMR_URL und JPMR_IMPORT_TOKEN (muss dem IMPORT_TOKEN im JPMR-Tool entsprechen).
app.post('/api/contract-events/:id/jpmr', async (req, res) => {
  const event = db.prepare('SELECT * FROM contract_events WHERE id = ?').get(req.params.id);
  if (!event) return res.status(404).json({ error: 'Veranstaltung nicht gefunden' });
  if (event.jpmr_termin_id) return res.status(409).json({ error: 'Diese Veranstaltung wurde bereits ins JPMR-Tool übernommen.' });
  const jpmrUrl = (process.env.JPMR_URL || '').replace(/\/+$/, '');
  const token = process.env.JPMR_IMPORT_TOKEN || '';
  if (!jpmrUrl || !token) return res.status(400).json({ error: 'JPMR_URL / JPMR_IMPORT_TOKEN sind auf dem Server nicht gesetzt.' });

  try {
    const r = await fetch(`${jpmrUrl}/api/import/termin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify({
        veranstaltungsname: event.title,
        datum: event.date,
        start: event.time || null,
        ort: event.location || null,
        notizen: event.notes || null,
        externe_id: `office-${event.id}`, // JPMR legt denselben Termin dann nie doppelt an
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ error: 'JPMR-Tool: ' + (data.error || `Fehler ${r.status}`) });
    db.prepare('UPDATE contract_events SET jpmr_termin_id = ? WHERE id = ?').run(data.id, event.id);
    res.json(getContractEventFull(event.id));
  } catch (err) {
    res.status(502).json({ error: 'JPMR-Tool nicht erreichbar: ' + err.message });
  }
});

app.post('/api/contract-events/:id/items', (req, res) => {
  const event = db.prepare('SELECT * FROM contract_events WHERE id = ?').get(req.params.id);
  if (!event) return res.status(404).json({ error: 'Veranstaltung nicht gefunden' });
  const { title, date, person_id, source_quote, source_file, source_rule } = req.body;
  if (!title || !title.trim() || !date) return res.status(400).json({ error: 'title und date sind erforderlich' });

  let taskId = null;
  const taskInfo = db.prepare(`
    INSERT INTO tasks (title, estimated_minutes, status, priority, due_date)
    VALUES (?, NULL, 'offen', 'mittel', ?)
  `).run(`${event.title}: ${title.trim()}`, date);
  taskId = taskInfo.lastInsertRowid;
  if (person_id) db.prepare('INSERT OR IGNORE INTO task_assignments (task_id, person_id) VALUES (?, ?)').run(taskId, person_id);

  const info = db.prepare(`
    INSERT INTO contract_flowchart_items (event_id, title, date, person_id, task_id, source_quote, source_file, source_rule)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(event.id, title.trim(), date, person_id || null, taskId, source_quote || null, source_file || null, source_rule || null);
  refreshContractEventStatus(event.id);
  res.status(201).json(getContractEventFull(event.id));
});

app.put('/api/contract-events/:id/items/:itemId', (req, res) => {
  const item = db.prepare('SELECT * FROM contract_flowchart_items WHERE id = ? AND event_id = ?').get(req.params.itemId, req.params.id);
  if (!item) return res.status(404).json({ error: 'Punkt nicht gefunden' });
  const { title, date, person_id, status } = req.body;
  const nextTitle = title !== undefined ? title.trim() : item.title;
  const nextDate = date ?? item.date;
  const nextPersonId = person_id !== undefined ? person_id : item.person_id;
  const nextStatus = status !== undefined ? status : item.status;

  db.prepare(`
    UPDATE contract_flowchart_items SET title = ?, date = ?, person_id = ?, status = ? WHERE id = ?
  `).run(nextTitle, nextDate, nextPersonId || null, nextStatus, item.id);

  if (item.task_id) {
    const event = db.prepare('SELECT * FROM contract_events WHERE id = ?').get(req.params.id);
    db.prepare('UPDATE tasks SET title = ?, due_date = ?, status = ? WHERE id = ?')
      .run(`${event.title}: ${nextTitle}`, nextDate, nextStatus, item.task_id);
    if (nextPersonId !== item.person_id) {
      db.prepare('DELETE FROM task_assignments WHERE task_id = ?').run(item.task_id);
      if (nextPersonId) db.prepare('INSERT OR IGNORE INTO task_assignments (task_id, person_id) VALUES (?, ?)').run(item.task_id, nextPersonId);
    }
  }
  refreshContractEventStatus(req.params.id);
  res.json(getContractEventFull(req.params.id));
});

app.delete('/api/contract-events/:id/items/:itemId', (req, res) => {
  const item = db.prepare('SELECT * FROM contract_flowchart_items WHERE id = ? AND event_id = ?').get(req.params.itemId, req.params.id);
  if (!item) return res.status(404).json({ error: 'Punkt nicht gefunden' });
  if (item.task_id) db.prepare('DELETE FROM tasks WHERE id = ?').run(item.task_id);
  db.prepare('DELETE FROM contract_flowchart_items WHERE id = ?').run(item.id);
  refreshContractEventStatus(req.params.id);
  res.json(getContractEventFull(req.params.id));
});

nk.register(app);
nkMail.register(app);
nkSponsors.register(app);
nkPush.register(app);
nkPlan.register(app);
nkTickets.register(app);
nkContacts.register(app);
nkEvening.register(app);
nkShare.register(app);
nkProgram.register(app);
nkReport.register(app);
diktat.register(app);
nk.backfillFileText();
finder.register(app);
locations.register(app);
marketing.register(app);
events.register(app);
surveys.register(app);

app.listen(PORT, () => {
  console.log(`Office Task Tool laeuft auf Port ${PORT}`);
});
