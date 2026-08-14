// Пакет вантажних документів від перевізника (після завантаження).
// Псевдо-PDF: HTML-картки зі скритими помилками. Перевіряє ЗАМОВНИК.

const { v4: uuidv4 } = require('uuid');
const db = require('../db');

const DOC_META = {
  invoice: { label: 'Інвойс', short: 'Invoice' },
  packing_list: { label: 'Пакінг-ліст', short: 'Packing List' },
  cmr: { label: 'CMR', short: 'CMR' },
  eur1: { label: 'EUR.1', short: 'EUR.1' },
  ex1: { label: 'EX1 (експортна)', short: 'EX1' },
  origin_cert: { label: 'Сертифікат походження', short: 'Certificate of Origin' },
};

const REQUIRED = {
  export: ['cmr', 'invoice', 'packing_list'],
  import: ['cmr', 'invoice', 'packing_list', 'ex1'],
};

const OPTIONAL = ['eur1', 'origin_cert'];

const HIDDEN = {
  missing_signature: 'немає підпису / печатки',
  wrong_plate: 'номер авто не збігається',
  wrong_weight: 'вага не сходиться з заявкою',
  wrong_consignee: 'інший вантажоодержувач',
  wrong_date: 'невірна дата завантаження',
  blurry_scan: 'нечитабельний скан',
  number_mismatch: 'номер документа не збігається з заявкою',
};

function seedInt(s) {
  let h = 2166136261;
  for (const ch of String(s)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}
function pick(arr, seed) {
  return arr[seed % arr.length];
}

function requiredTypes(isImport) {
  return (isImport ? REQUIRED.import : REQUIRED.export).slice();
}

function filenameFor(type, serial) {
  const m = DOC_META[type] || { short: type };
  return `${m.short.replace(/\s+/g, '_')}_${serial}.pdf`;
}

function shellHtml(title, rows, note) {
  const body = rows.map(([k, v]) =>
    `<tr><td style="padding:7px 10px;border:1px solid #ccc;background:#f5f5f5;width:38%;font-weight:600">${k}</td>
     <td style="padding:7px 10px;border:1px solid #ccc">${v || '—'}</td></tr>`).join('');
  return `<!DOCTYPE html><html lang="uk"><head><meta charset="UTF-8"><title>${title}</title>
<style>body{font-family:Arial,sans-serif;font-size:12px;color:#111;padding:24px;background:#fff}
h1{font-size:16px;margin:0 0 4px} .sub{color:#666;font-size:11px;margin-bottom:14px}
table{width:100%;border-collapse:collapse} .stamp{margin-top:28px;color:#444;font-size:11px}</style></head>
<body>
<div style="font-weight:900;letter-spacing:1px">DOCAA · SCAN</div>
<h1>${title}</h1>
<div class="sub">Скан документа · для навчальної симуляції</div>
<table>${body}</table>
<div class="stamp">${note || 'Signed / stamped copy'}</div>
</body></html>`;
}

function buildHtml(type, ctx, hidden) {
  const blur = hidden.includes('blurry_scan') ? ' [unclear scan]' : '';
  const plate = hidden.includes('wrong_plate') ? 'AA0000XX / XX0000AA' : (ctx.plate || 'KA1234BB / KA5678XP');
  const weight = hidden.includes('wrong_weight') ? '9.10 t' : (ctx.weight || '21.40 t');
  const consignee = hidden.includes('wrong_consignee') ? 'Random Trade LLC, Warsaw' : (ctx.consignee || ctx.client || 'Consignee');
  const date = hidden.includes('wrong_date') ? '01.01.2020' : (ctx.loadDate || '—');
  const sig = hidden.includes('missing_signature') ? '—' : 'Signed';
  const num = hidden.includes('number_mismatch') ? 'XX-000000' : (ctx.docNo || 'TR-0001');
  const route = ctx.route || '—';
  if (type === 'invoice') {
    return shellHtml('COMMERCIAL INVOICE' + blur, [
      ['Invoice No.', num], ['Seller', ctx.shipper || 'Exporter'], ['Buyer', consignee],
      ['Date', date], ['Goods', ctx.cargo || 'General cargo'], ['Gross weight', weight],
      ['Amount', ctx.amount || 'EUR —'], ['Route', route],
    ], `Signature: ${sig}`);
  }
  if (type === 'packing_list') {
    return shellHtml('PACKING LIST' + blur, [
      ['Packing list No.', num], ['Shipper', ctx.shipper || 'Exporter'], ['Consignee', consignee],
      ['Packages', ctx.packages || '22 pal.'], ['Net / Gross', `${weight}`],
      ['Goods', ctx.cargo || 'General cargo'], ['Loading date', date],
    ], `Signature: ${sig}`);
  }
  if (type === 'cmr') {
    return shellHtml('CMR · INTERNATIONAL CONSIGNMENT NOTE' + blur, [
      ['CMR No.', num], ['1 Sender', ctx.shipper || 'Shipper'], ['2 Consignee', consignee],
      ['16 Carrier', ctx.carrier || 'Carrier'], ['Place / date of taking over', date],
      ['Delivery place', ctx.unload || '—'], ['Registration', plate],
      ['Goods', ctx.cargo || 'General cargo'], ['Gross weight', weight],
    ], `Box 23 stamp: ${sig}`);
  }
  if (type === 'ex1') {
    return shellHtml('EX1 · EXPORT DECLARATION' + blur, [
      ['MRN / EX1', num], ['Exporter', ctx.shipper || 'Exporter'],
      ['Customs office of export', ctx.customsOut || 'UA000000'],
      ['Goods', ctx.cargo || 'General cargo'], ['Gross mass', weight], ['Date', date],
    ], `Customs endorsement: ${sig}`);
  }
  if (type === 'eur1') {
    return shellHtml('MOVEMENT CERTIFICATE EUR.1' + blur, [
      ['Certificate No.', num], ['Exporter', ctx.shipper || 'Exporter'],
      ['Consignee', consignee], ['Country of origin', ctx.origin || 'UA'],
      ['Transport', route], ['Date', date],
    ], `Customs: ${sig}`);
  }
  return shellHtml('CERTIFICATE OF ORIGIN' + blur, [
    ['Certificate No.', num], ['Exporter', ctx.shipper || 'Exporter'],
    ['Importer', consignee], ['Origin', ctx.origin || 'Ukraine'],
    ['Goods', ctx.cargo || 'General cargo'], ['Date', date],
  ], `Chamber stamp: ${sig}`);
}

function scenarioFor(seed) {
  const r = seed % 10;
  if (r < 4) return 'ok';
  if (r < 7) return 'error';
  return 'missing';
}

function letterContext(letterId, sessionId) {
  const letter = db.prepare('SELECT * FROM letters WHERE id=?').get(letterId) || {};
  const op = db.prepare('SELECT * FROM order_progress WHERE session_id=? AND letter_id=?').get(sessionId, letterId) || {};
  let dirs = [];
  try { dirs = JSON.parse(letter.dirs || '[]'); } catch (e) {}
  const app = db.prepare(`
    SELECT load_address, unload_address, load_date, cargo, vehicle_data, number_seq
    FROM applications WHERE session_id=? AND letter_id=? ORDER BY updated_at DESC LIMIT 1
  `).get(sessionId, letterId);
  let vehicle = {};
  try { vehicle = JSON.parse(op.vehicle_data || app?.vehicle_data || '{}'); } catch (e) {}
  const carrier = op.carrier_id
    ? db.prepare('SELECT name FROM carriers WHERE id=?').get(op.carrier_id)
    : null;
  return {
    letter, op, dirs,
    isImport: dirs.length >= 2 && dirs[dirs.length - 1] === 'UA' && dirs[0] !== 'UA',
    plate: [vehicle.plate_truck || op.carrier_plate, vehicle.plate_trailer].filter(Boolean).join(' / '),
    weight: app?.cargo || '',
    cargo: letter.cargo_type || app?.cargo || letter.subject || 'General cargo',
    client: letter.company || '',
    consignee: letter.company || '',
    shipper: letter.company || 'Shipper',
    carrier: carrier?.name || 'Carrier',
    loadDate: op.carrier_agreed_date || app?.load_date || '',
    unload: app?.unload_address || '',
    route: dirs.join(' → '),
    amount: op.client_freight ? `EUR ${op.client_freight}` : '',
    customsOut: letter.customs_out || '',
    origin: dirs[0] === 'UA' ? 'UA' : (dirs[0] || 'UA'),
    docNo: app?.number_seq ? `TR-${String(app.number_seq).padStart(4, '0')}` : `TR-${String(letterId).slice(0, 4).toUpperCase()}`,
    packages: '22 pal.',
  };
}

function isImportLetter(letterId) {
  try {
    const v2 = db.prepare('SELECT direction FROM letters_v2 WHERE letter_id=?').get(letterId);
    if (v2?.direction) {
      const d = String(v2.direction).toLowerCase();
      if (d.includes('імпорт') || d.includes('import')) return true;
      if (d.includes('експорт') || d.includes('export')) return false;
    }
  } catch (e) {}
  try {
    const letter = db.prepare('SELECT dirs FROM letters WHERE id=?').get(letterId);
    const dirs = JSON.parse(letter?.dirs || '[]');
    return Array.isArray(dirs) && dirs.length >= 2 && dirs[dirs.length - 1] === 'UA' && dirs[0] !== 'UA';
  } catch (e) {
    return false;
  }
}

function latestPack(sessionId, letterId) {
  return db.prepare(`
    SELECT * FROM cargo_doc_packs WHERE session_id=? AND letter_id=?
    ORDER BY created_at DESC, revision DESC LIMIT 1
  `).get(sessionId, letterId);
}

function packFiles(packId) {
  return db.prepare('SELECT * FROM cargo_docs WHERE pack_id=? ORDER BY doc_type').all(packId);
}

/** Останній пересланий файл кожного типу — замовник уже має попередні скани. */
function forwardedFilesByType(sessionId, letterId) {
  const rows = db.prepare(`
    SELECT * FROM cargo_docs
    WHERE session_id=? AND letter_id=? AND status='forwarded'
    ORDER BY created_at DESC
  `).all(sessionId, letterId);
  const byType = {};
  for (const r of rows) {
    if (!byType[r.doc_type]) byType[r.doc_type] = r;
  }
  return Object.values(byType);
}

function evaluateFiles(files, isImport) {
  const types = files.map(f => f.doc_type);
  const missing = requiredTypes(isImport).filter(t => !types.includes(t));
  if (missing.length) {
    return { verdict: 'missing', missing, errors: [] };
  }
  const errors = [];
  for (const f of files) {
    let hidden = [];
    try { hidden = JSON.parse(f.hidden_json || '[]'); } catch (e) {}
    for (const code of hidden) {
      errors.push({ doc_type: f.doc_type, filename: f.filename, code, label: HIDDEN[code] || code });
    }
  }
  if (errors.length) return { verdict: 'error', missing: [], errors };
  return { verdict: 'ok', missing: [], errors: [] };
}

function insertPack({ sessionId, letterId, carrierId, revision, forceScenario, onlyTypes, clearErrors }) {
  const ctx = letterContext(letterId, sessionId);
  const isImport = ctx.isImport || isImportLetter(letterId);
  const seed = seedInt(`${sessionId}:${letterId}:${revision || 1}`);
  const scenario = forceScenario || scenarioFor(seed);
  let types = requiredTypes(isImport).slice();
  if ((seed % 3) === 0) types.push(pick(OPTIONAL, seed >> 3));

  let missing = [];
  if (scenario === 'missing' && !onlyTypes) {
    missing = [types[seed % types.length]];
    types = types.filter(t => t !== missing[0]);
  }
  if (onlyTypes) types = onlyTypes.slice();

  const packId = uuidv4();
  db.prepare(`
    INSERT INTO cargo_doc_packs (id, session_id, letter_id, carrier_id, scenario, missing_json, client_verdict, revision)
    VALUES (?,?,?,?,?,?,'pending',?)
  `).run(packId, sessionId, letterId, carrierId || null, scenario, JSON.stringify(missing), revision || 1);

  const files = [];
  types.forEach((type, i) => {
    let hidden = [];
    if (scenario === 'error' && !clearErrors && i === (seed % Math.max(types.length, 1))) {
      hidden = [pick(Object.keys(HIDDEN), seed + i)];
    }
    const id = uuidv4();
    const filename = filenameFor(type, ctx.docNo || '001');
    const html = buildHtml(type, ctx, hidden);
    db.prepare(`
      INSERT INTO cargo_docs (id, pack_id, session_id, letter_id, carrier_id, doc_type, filename, html, hidden_json, status)
      VALUES (?,?,?,?,?,?,?,?,?,'inbox')
    `).run(id, packId, sessionId, letterId, carrierId || null, type, filename, html, JSON.stringify(hidden));
    files.push({ id, doc_type: type, filename, label: (DOC_META[type] || {}).label || type, hidden_count: hidden.length });
  });
  return { packId, scenario, missing, files, isImport };
}

function chatAttachment(packId) {
  const files = packFiles(packId).map(f => ({
    id: f.id,
    doc_type: f.doc_type,
    filename: f.filename,
    label: (DOC_META[f.doc_type] || {}).label || f.doc_type,
  }));
  return { type: 'cargo_pack', pack_id: packId, files };
}

function appendCarrierChat({ sessionId, carrierId, text, attachment }) {
  const chat = db.prepare('SELECT * FROM carrier_chats WHERE session_id=? AND carrier_id=?').get(sessionId, carrierId);
  if (!chat) return false;
  const nowIso = new Date().toISOString();
  const msgs = JSON.parse(chat.messages || '[]');
  msgs.push({
    role: 'carrier',
    text,
    time: new Date().toLocaleTimeString('uk', { hour: '2-digit', minute: '2-digit' }),
    ts: nowIso,
    read: false,
    attachment: attachment || null,
  });
  db.prepare('UPDATE carrier_chats SET messages=?, updated_at=? WHERE id=?').run(JSON.stringify(msgs), nowIso, chat.id);
  return true;
}

function scheduleIncident({ sessionId, studentId, letterId, type, delayHours, payload }) {
  const existing = db.prepare(`
    SELECT COUNT(*) as cnt FROM incidents WHERE session_id=? AND letter_id=? AND type=? AND state='pending'
  `).get(sessionId, letterId, type);
  if (existing.cnt > 0) return;
  const ms = Math.round((delayHours || 0.5) * 10 * 60 * 1000);
  const scheduledAt = new Date(Date.now() + ms).toISOString();
  db.prepare(`
    INSERT INTO incidents (id, session_id, student_id, letter_id, type, state, scheduled_at, payload_json)
    VALUES (?,?,?,?,?,'pending',?,?)
  `).run(uuidv4(), sessionId, studentId, letterId, type, scheduledAt, JSON.stringify(payload || {}));
}

function scheduleAfterLoad(incident) {
  const payload = (() => { try { return JSON.parse(incident.payload_json || '{}'); } catch (e) { return {}; } })();
  const seed = seedInt(`${incident.session_id}:${incident.letter_id}:load`);
  const delay = seed % 2 === 0 ? 0.4 : 2.5; // сам скидає швидко АБО чекає прохання
  scheduleIncident({
    sessionId: incident.session_id,
    studentId: incident.student_id,
    letterId: incident.letter_id,
    type: 'carrier_sends_docs',
    delayHours: delay,
    payload: { carrier_chat_id: payload.carrier_chat_id, carrier_id: null },
  });
}

function deliverPack({ sessionId, studentId, letterId, carrierId, revision, forceScenario, onlyTypes, clearErrors, text }) {
  const op = db.prepare('SELECT carrier_id FROM order_progress WHERE session_id=? AND letter_id=?').get(sessionId, letterId);
  const cid = carrierId || op?.carrier_id;
  if (!cid) return null;
  const created = insertPack({
    sessionId, letterId, carrierId: cid,
    revision: revision || 1,
    forceScenario, onlyTypes, clearErrors,
  });
  const names = created.files.map(f => f.filename).join(', ');
  const msg = text || `Скинув скани після завантаження: ${names}`;
  appendCarrierChat({
    sessionId,
    carrierId: cid,
    text: msg,
    attachment: chatAttachment(created.packId),
  });
  return created;
}

function onFireCarrierSendsDocs(incident) {
  const existing = latestPack(incident.session_id, incident.letter_id);
  if (existing) return; // уже скинули (самі або на прохання)
  const op = db.prepare('SELECT carrier_id FROM order_progress WHERE session_id=? AND letter_id=?')
    .get(incident.session_id, incident.letter_id);
  deliverPack({
    sessionId: incident.session_id,
    studentId: incident.student_id,
    letterId: incident.letter_id,
    carrierId: op?.carrier_id,
    revision: 1,
  });
}

function clientReplyText(verdict, evalResult) {
  if (verdict === 'ok') return 'Все гаразд, можна їхати.';
  if (verdict === 'missing') {
    const names = (evalResult.missing || []).map(t => (DOC_META[t] || {}).label || t).join(', ');
    return `Не вистачає документів, будь ласка дошліть: ${names}.`;
  }
  const hints = (evalResult.errors || []).slice(0, 2).map(e => {
    const n = (DOC_META[e.doc_type] || {}).label || e.doc_type;
    return `${n} (${e.label})`;
  }).join('; ');
  return hints
    ? `Поки що чекаємо, є помилка в документах: ${hints}. Повідомте перевізника, що треба чекати виправлення.`
    : 'Поки що чекаємо, є помилка в документах.';
}

function onFireClientVerdict(incident) {
  const pack = latestPack(incident.session_id, incident.letter_id);
  if (!pack) return 'Документи ще не бачили.';
  const files = forwardedFilesByType(incident.session_id, incident.letter_id);
  const evalResult = evaluateFiles(files.length ? files : packFiles(pack.id), isImportLetter(incident.letter_id));
  const text = clientReplyText(evalResult.verdict, evalResult);
  db.prepare(`UPDATE cargo_doc_packs SET client_verdict=?, client_checked_at=? WHERE id=?`)
    .run(evalResult.verdict, new Date().toISOString(), pack.id);
  if (evalResult.verdict === 'ok' || evalResult.verdict === 'missing') {
    db.prepare(`
      UPDATE incidents SET state='cancelled', fired_at=datetime('now')
      WHERE session_id=? AND letter_id=? AND type='carrier_docs_impatient' AND state='pending'
    `).run(incident.session_id, incident.letter_id);
  }
  if (evalResult.verdict === 'error') {
    scheduleIncident({
      sessionId: incident.session_id,
      studentId: incident.student_id,
      letterId: incident.letter_id,
      type: 'carrier_docs_impatient',
      delayHours: 2,
      payload: {},
    });
  }
  return text;
}

function docsOk(sessionId, letterId) {
  try {
    const pack = latestPack(sessionId, letterId);
    return pack && pack.client_verdict === 'ok';
  } catch (e) {
    return true; // таблиці ще немає — не блокуємо
  }
}

function asksForDocs(text) {
  return /документ|скан|cmr|інвойс|инвойс|invoice|пакінг|packing|ex-?1|євр\.?1|eur\.?1|сертифікат походж|комплект/i.test(String(text || ''));
}
function tellsToWait(text) {
  return /чека|стійте|стойте|не виїждж|не їдь|зупині|документи.*помилк|помилк.*документ|треба чекати/i.test(String(text || ''));
}
function asksFix(text) {
  return /виправ|перероб|нову копі|дошл|не вистача|скинь ще|ще раз/i.test(String(text || ''));
}

function handleStudentChat({ session, carrierId, text }) {
  const op = db.prepare(`
    SELECT * FROM order_progress WHERE session_id=? AND carrier_id=?
    ORDER BY updated_at DESC LIMIT 1
  `).get(session.id, carrierId);
  if (!op) return;
  const loadedStates = ['loaded', 'at_border', 'pd_requested', 'pd_sent', 'at_customs_dst', 'at_unloading'];
  if (!loadedStates.includes(op.state)) return;

  const pack = latestPack(session.id, op.letter_id);

  if (asksForDocs(text) && !pack) {
    deliverPack({
      sessionId: session.id, studentId: session.student_id, letterId: op.letter_id, carrierId,
      revision: 1,
      text: 'Ось скани з завантаження.',
    });
    db.prepare(`
      UPDATE incidents SET state='cancelled', fired_at=datetime('now')
      WHERE session_id=? AND letter_id=? AND type='carrier_sends_docs' AND state='pending'
    `).run(session.id, op.letter_id);
    return;
  }

  if (pack && pack.client_verdict === 'error' && tellsToWait(text)) {
    db.prepare('UPDATE cargo_doc_packs SET student_told_wait=1 WHERE id=?').run(pack.id);
    db.prepare(`
      UPDATE incidents SET state='cancelled', fired_at=datetime('now')
      WHERE session_id=? AND letter_id=? AND type='carrier_docs_impatient' AND state='pending'
    `).run(session.id, op.letter_id);
    appendCarrierChat({
      sessionId: session.id, carrierId,
      text: 'Ок, стоїмо. Чекаємо виправлені документи, не виїжджаємо.',
    });
  }

  if (pack && pack.client_verdict === 'missing' && (asksFix(text) || asksForDocs(text))) {
    let missing = [];
    try { missing = JSON.parse(pack.missing_json || '[]'); } catch (e) {}
    if (!missing.length) missing = requiredTypes(isImportLetter(op.letter_id));
    deliverPack({
      sessionId: session.id, studentId: session.student_id, letterId: op.letter_id, carrierId,
      revision: Number(pack.revision) + 1,
      forceScenario: 'ok',
      onlyTypes: missing,
      clearErrors: true,
      text: 'Досилаю те, чого не вистачало.',
    });
    return;
  }

  if (pack && pack.client_verdict === 'error' && asksFix(text)) {
    const prev = packFiles(pack.id);
    deliverPack({
      sessionId: session.id, studentId: session.student_id, letterId: op.letter_id, carrierId,
      revision: Number(pack.revision) + 1,
      forceScenario: 'ok',
      onlyTypes: prev.map(f => f.doc_type),
      clearErrors: true,
      text: 'Виправили, скинув нові скани.',
    });
  }
}

function impatientText() {
  return pick([
    'Документи ще не підтвердили, а ми вже готові. Стоїмо чи виїжджаємо?',
    'Що з документами? Якщо немає відповіді — будемо простоювати.',
    'Чекаємо рішення по документах. Без підтвердження стояти довго не можемо.',
  ], Date.now());
}

function listForStudent(sessionId) {
  const packs = db.prepare(`
    SELECT * FROM cargo_doc_packs WHERE session_id=? ORDER BY created_at DESC
  `).all(sessionId);
  return packs.map(p => ({
    ...p,
    missing: (() => { try { return JSON.parse(p.missing_json || '[]'); } catch (e) { return []; } })(),
    files: packFiles(p.id).map(f => ({
      id: f.id,
      doc_type: f.doc_type,
      filename: f.filename,
      label: (DOC_META[f.doc_type] || {}).label || f.doc_type,
      status: f.status,
      html: undefined,
    })),
  }));
}

function getDoc(sessionId, docId) {
  return db.prepare('SELECT * FROM cargo_docs WHERE id=? AND session_id=?').get(docId, sessionId);
}

function saveDoc(sessionId, docId) {
  const row = getDoc(sessionId, docId);
  if (!row) return null;
  db.prepare(`UPDATE cargo_docs SET status='saved' WHERE id=? AND session_id=? AND status='inbox'`).run(docId, sessionId);
  return getDoc(sessionId, docId);
}

function savePack(sessionId, packId) {
  db.prepare(`UPDATE cargo_docs SET status='saved' WHERE pack_id=? AND session_id=? AND status='inbox'`).run(packId, sessionId);
}

function forwardToClient({ sessionId, studentId, letterId, docIds }) {
  const pack = latestPack(sessionId, letterId);
  if (!pack) return { ok: false, error: 'no_pack' };
  let files = packFiles(pack.id);
  if (Array.isArray(docIds) && docIds.length) {
    const set = new Set(docIds);
    files = files.filter(f => set.has(f.id));
  }
  if (!files.length) return { ok: false, error: 'no_files' };
  db.prepare(`UPDATE cargo_docs SET status='forwarded' WHERE id IN (${files.map(() => '?').join(',')})`)
    .run(...files.map(f => f.id));

  let thread = db.prepare('SELECT * FROM email_threads WHERE session_id=? AND letter_id=?').get(sessionId, letterId);
  if (!thread) {
    const tid = uuidv4();
    db.prepare(`INSERT INTO email_threads (id, session_id, letter_id, messages) VALUES (?,?,?,?)`)
      .run(tid, sessionId, letterId, JSON.stringify([]));
    thread = db.prepare('SELECT * FROM email_threads WHERE id=?').get(tid);
  }
  const nowIso = new Date().toISOString();
  const msgs = JSON.parse(thread.messages || '[]');
  const attach = {
    type: 'cargo_pack',
    pack_id: pack.id,
    files: files.map(f => ({
      id: f.id, doc_type: f.doc_type, filename: f.filename,
      label: (DOC_META[f.doc_type] || {}).label || f.doc_type,
    })),
  };
  msgs.push({
    role: 'student',
    text: 'Надсилаємо документи з завантаження у вкладенні.',
    ts: nowIso,
    attachment: attach,
  });
  db.prepare('UPDATE email_threads SET messages=? WHERE id=?').run(JSON.stringify(msgs), thread.id);

  db.prepare(`UPDATE cargo_doc_packs SET client_verdict='pending' WHERE id=?`).run(pack.id);
  scheduleIncident({
    sessionId, studentId, letterId,
    type: 'client_cargo_docs_verdict',
    delayHours: 0.4,
    payload: { pack_id: pack.id },
  });
  return { ok: true, pack_id: pack.id, files: attach.files };
}

/** POST чату перезаписує messages — не губимо вже скинуті пакети. */
function mergePreservedPacks(serverMsgs, clientMsgs) {
  const client = Array.isArray(clientMsgs) ? clientMsgs.slice() : [];
  const server = Array.isArray(serverMsgs) ? serverMsgs : [];
  const have = new Set(client.filter(m => m?.attachment?.pack_id).map(m => m.attachment.pack_id));
  for (const ex of server) {
    const pid = ex?.attachment?.pack_id;
    if (!pid || ex.attachment.type !== 'cargo_pack' || have.has(pid)) continue;
    have.add(pid);
    const ts = ex.ts || '';
    const idx = ts ? client.findIndex(m => (m.ts || '') > ts) : -1;
    if (idx < 0) client.push(ex);
    else client.splice(idx, 0, ex);
  }
  return client;
}

module.exports = {
  DOC_META,
  REQUIRED,
  scheduleAfterLoad,
  onFireCarrierSendsDocs,
  onFireClientVerdict,
  docsOk,
  handleStudentChat,
  impatientText,
  listForStudent,
  getDoc,
  saveDoc,
  savePack,
  forwardToClient,
  latestPack,
  isImportLetter,
  mergePreservedPacks,
};
