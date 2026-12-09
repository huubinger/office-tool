// ================= VERTRAGS-2DOS NECKARSULMER KONZERTE =================
// Aus den Vertraegen ausgelesene Zahlungen, Fristen und Auflagen.
// Beim Import wird jeder Punkt genau einmal angelegt: als 2Do beim Event (Quelle "vertrag",
// hervorgehoben) und als verknuepfte Aufgabe fuer Martin im Projekt "Neckarsulmer Konzerte".
// Abhaken an einer Stelle hakt die andere mit ab (siehe syncFromTodo / syncFromTask).
// Schon angelegte Schluessel stehen in app_settings, damit geloeschte 2Dos nicht wiederkommen.
//
// done = schon erledigt (Zeitpunkt), nur mit Beleg.
// due  = Tag, an dem es erledigt sein soll. Steht im Vertrag eine harte Frist, nennt das
//        Detail sie ausdruecklich; liegt "due" davor, ist das Vorlauf (Empfehlung).

const db = require('./db');

const SETTINGS_KEY = 'nk_contract_todos_seeded';
const PAY_LEAD_DAYS = 14; // Zahlungen zwei Wochen vor Faelligkeit unter "Heute" zeigen (Martin 30.11.2026)

// concert = Teil des Event-Titels (zur Sicherheit, falls sich IDs aendern)
// Die Punkte selbst (Betraege, Kontodaten, Kontakte) sind vertraulich und stehen NICHT im
// (oeffentlichen) Repo. Sie liegen in Martins Projektordner
// (Projekte/Neckarsulmer Konzerte/Vertraege und Belege/Quelle/vertrags-2dos.json) und werden
// per POST /api/nk/contract-todos/import (nur Admins) eingespielt. Format je Punkt:
// { key, concert (Teil des Event-Titels), due 'YYYY-MM-DD', title, detail, pay?, done? }

function getSeeded() {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SETTINGS_KEY);
  try { return new Set(row ? JSON.parse(row.value) : []); } catch { return new Set(); }
}

function seed(items) {
  const seeded = getSeeded();
  const todo0 = (Array.isArray(items) ? items : []).filter(it => it && it.key && it.title && it.concert && /^\d{4}-\d{2}-\d{2}$/.test(it.due || '')).filter(it => !seeded.has(it.key));
  const todo = todo0;
  if (!todo.length) return { added: 0, skipped: 0 };
  const concerts = db.prepare('SELECT id, title FROM nk_concerts').all();
  const person = db.prepare("SELECT id FROM people WHERE name = 'Martin Renner'").get();
  const user = person ? db.prepare('SELECT id FROM app_users WHERE person_id = ?').get(person.id) : null;
  const project = db.prepare("SELECT id FROM projects WHERE name = 'Neckarsulmer Konzerte'").get();
  const insTask = db.prepare('INSERT INTO tasks (title, description, estimated_minutes, status, priority, due_date, project_id, lead_days) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insAssign = db.prepare('INSERT OR IGNORE INTO task_assignments (task_id, person_id) VALUES (?, ?)');
  const insTodo = db.prepare("INSERT INTO nk_todos (concert_id, title, assignee_id, due_date, created_by, source, detail, task_id, contract_key) VALUES (?, ?, ?, ?, ?, 'vertrag', ?, ?, ?)");
  let added = 0;
  db.transaction(() => {
    for (const it of todo) {
      const c = concerts.find(x => x.title.toLowerCase().includes(it.concert.toLowerCase()));
      if (!c) continue; // Event (noch) nicht vorhanden - beim naechsten Start erneut versuchen
      const info = insTask.run(it.title, `${it.detail}\n\nEvent: ${c.title} (Neckarsulmer Konzerte → 2Dos)`, it.pay ? 15 : 30, 'offen', it.pay ? 'hoch' : 'mittel', it.due, project ? project.id : null, it.pay ? PAY_LEAD_DAYS : null);
      if (person) insAssign.run(info.lastInsertRowid, person.id);
      const todoInfo = insTodo.run(c.id, it.title, user ? user.id : null, it.due, user ? user.id : null, it.detail, info.lastInsertRowid, it.key);
      if (it.done) { // schon erledigt (belegt, z. B. per Mail) -> gleich abhaken
        db.prepare('UPDATE nk_todos SET done = 1, done_by = ?, done_at = ? WHERE id = ?').run(user ? user.id : null, it.done, todoInfo.lastInsertRowid);
        db.prepare("UPDATE tasks SET status = 'erledigt' WHERE id = ?").run(info.lastInsertRowid);
      }
      seeded.add(it.key);
      added++;
    }
    db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(SETTINGS_KEY, JSON.stringify([...seeded]));
  })();
  if (added) console.log(`[nk] ${added} Vertrags-2Dos angelegt`);
  return { added, skipped: todo.length - added };
}

// 2Do beim Event abgehakt -> verknuepfte Aufgabe mitziehen
function syncFromTodo(todoId) {
  const t = db.prepare('SELECT task_id, done FROM nk_todos WHERE id = ?').get(todoId);
  if (!t || !t.task_id) return;
  const task = db.prepare('SELECT status FROM tasks WHERE id = ?').get(t.task_id);
  if (!task) return;
  const want = t.done ? 'erledigt' : (task.status === 'erledigt' ? 'offen' : task.status);
  if (want !== task.status) db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(want, t.task_id);
}

// Aufgabe im Aufgaben-Reiter erledigt -> 2Do beim Event mitziehen
function syncFromTask(taskId, status, userId) {
  const t = db.prepare('SELECT id, done FROM nk_todos WHERE task_id = ?').get(taskId);
  if (!t) return;
  const done = status === 'erledigt';
  if (done === !!t.done) return;
  db.prepare('UPDATE nk_todos SET done = ?, done_by = ?, done_at = ? WHERE id = ?').run(
    done ? 1 : 0, done ? (userId || null) : null,
    done ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null, t.id);
}

// Einmalig: schon importierte Zahlungs-Aufgaben (beim Import 15 Min. + Prioritaet hoch)
// bekommen den Vorlauf nachtraeglich.
function migratePayLead() {
  const KEY = 'nk_contract_pay_lead_v1';
  if (db.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(KEY)) return;
  const r = db.prepare(`UPDATE tasks SET lead_days = ? WHERE lead_days IS NULL AND estimated_minutes = 15 AND priority = 'hoch'
    AND id IN (SELECT task_id FROM nk_todos WHERE source = 'vertrag' AND task_id IS NOT NULL)`).run(PAY_LEAD_DAYS);
  db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(KEY, String(r.changes));
  if (r.changes) console.log(`[nk] ${r.changes} Vertrags-Zahlungen mit ${PAY_LEAD_DAYS} Tagen Vorlauf versehen`);
}

// Einmalig (Martin 30.11.2026): diese beiden Zahlungen schon ab 01.12.2026 unter "Heute" zeigen
function migrateEarlyPay() {
  const KEY = 'nk_contract_pay_early_2026_12_01';
  if (db.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(KEY)) return;
  const r = db.prepare(`UPDATE tasks SET lead_days = CAST(julianday(due_date) - julianday('2026-12-01') AS INTEGER)
    WHERE due_date > '2026-12-01' AND id IN (SELECT task_id FROM nk_todos WHERE contract_key IN ('skow-rate1', 'bv-rate1'))`).run();
  db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(KEY, String(r.changes));
  if (r.changes) console.log(`[nk] ${r.changes} Zahlungen ab 01.12. unter Heute`);
}

// Einmalig: Vorlauf der Zahlungen von 7 auf 14 Tage (laengere Vorlaeufe bleiben)
function migratePayLead14() {
  const KEY = 'nk_contract_pay_lead_v2_14';
  if (db.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(KEY)) return;
  const r = db.prepare(`UPDATE tasks SET lead_days = ? WHERE (lead_days IS NULL OR lead_days < ?) AND estimated_minutes = 15 AND priority = 'hoch'
    AND id IN (SELECT task_id FROM nk_todos WHERE source = 'vertrag' AND task_id IS NOT NULL)`).run(PAY_LEAD_DAYS, PAY_LEAD_DAYS);
  db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(KEY, String(r.changes));
  if (r.changes) console.log(`[nk] ${r.changes} Vertrags-Zahlungen auf ${PAY_LEAD_DAYS} Tage Vorlauf`);
}


// ---------- Abgleich mit Apple-Erinnerungen (Martin 09.12.2026) ----------
// Ein Mac-Helfer (Projektordner Neckarsulmer Konzerte/Verträge und Belege/Quelle/erinnerungen-sync)
// legt fuer jedes offene Vertrags-2Do eine Erinnerung an und gleicht die Haken in beide Richtungen ab.
// Zugang ohne Login ueber einen geheimen Schluessel (app_settings, nur Admins sehen ihn).
const crypto = require('crypto');
const SYNC_KEY = 'nk_reminder_sync_token';
function syncToken() {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SYNC_KEY);
  if (row) return row.value;
  const t = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run(SYNC_KEY, t);
  return t;
}
function tokenOk(given) {
  const a = Buffer.from(String(given || '')), b = Buffer.from(syncToken());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// alle Vertrags-2Dos mit Schluessel (auch erledigte, damit der Helfer Haken nachziehen kann)
function syncList() {
  return db.prepare(`SELECT t.contract_key AS key, t.title, t.detail, t.due_date AS due, t.done, c.title AS concert, k.lead_days
    FROM nk_todos t JOIN nk_concerts c ON c.id = t.concert_id LEFT JOIN tasks k ON k.id = t.task_id
    WHERE t.source = 'vertrag' AND t.contract_key IS NOT NULL ORDER BY t.due_date`).all()
    .map(r => ({ ...r, done: !!r.done }));
}
function syncSetDone(key, done) {
  const t = db.prepare("SELECT id, done FROM nk_todos WHERE contract_key = ? AND source = 'vertrag'").get(key);
  if (!t) return false;
  if (!!t.done !== !!done) {
    const person = db.prepare("SELECT id FROM people WHERE name = 'Martin Renner'").get();
    const user = person ? db.prepare('SELECT id FROM app_users WHERE person_id = ?').get(person.id) : null;
    db.prepare('UPDATE nk_todos SET done = ?, done_by = ?, done_at = ? WHERE id = ?').run(
      done ? 1 : 0, done ? (user ? user.id : null) : null,
      done ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null, t.id);
    syncFromTodo(t.id);
  }
  return true;
}

module.exports = { syncToken, tokenOk, syncList, syncSetDone, seed, syncFromTodo, syncFromTask, migratePayLead, migrateEarlyPay, migratePayLead14 };
