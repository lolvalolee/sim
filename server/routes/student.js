// server/routes/student.js
const router = require('express').Router();
const { v4: uuidv4 } = require('uuid');
const fetch = require('node-fetch');
const { requireAuth } = require('../middleware/auth');
const db = require('../db');
const followupScheduler = require('../utils/followup-scheduler');
const incidentScheduler = require('../utils/incident-scheduler');
const incidentScenarios = require('../utils/incident-scenarios');
const documentChecker = require('../utils/document-checker');
const { getExpectedFreightRate } = require('../utils/spravka-utils');
const { extractPdNumber, isExactPdMatch, mentionsPdWithoutNumber } = require('../utils/pd-utils');
const cargoDocs = require('../utils/cargo-docs');
const routeMatcher = require('../utils/route-matcher');
const simTime = require('../utils/sim-time');
const sessionProfit = require('../utils/session-profit');

const STU = requireAuth(['student']);

// ── Призначення сценаріїв (1-8) для 8 листів сесії ──────────────
// Викликається при кожному GET /session — але реально щось робить
// тільки коли scenario_id ще не призначені (одноразово на сесію/призначення).
function assignScenariosIfNeeded(letterIds, assignmentId) {
  if (!letterIds || letterIds.length === 0) return;

  const letters = letterIds
    .map(lid => db.prepare('SELECT id, dirs, client_id, scenario_id, appear_day FROM letters WHERE id=?').get(lid))
    .filter(Boolean);

  const scenariosDone = letters.every(l => l.scenario_id != null);

  let savedWaves = null;
  if (assignmentId) {
    const row = db.prepare('SELECT letter_waves FROM assignments WHERE id=?').get(assignmentId);
    try { savedWaves = JSON.parse(row?.letter_waves || 'null'); } catch (e) { savedWaves = null; }
  }
  const wavesOk = savedWaves && letterIds.every(id => savedWaves[id]?.day != null);

  if (scenariosDone && wavesOk) return;

  if (scenariosDone && !wavesOk) {
    assignAppearDays(letterIds, assignmentId);
    return;
  }

  // Сценарії 1-8 у випадковому порядку.
  const scenarios = [1, 2, 3, 4, 5, 6, 7, 8];
  // Fisher-Yates shuffle
  for (let i = scenarios.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [scenarios[i], scenarios[j]] = [scenarios[j], scenarios[i]];
  }

  // Якщо листів менше або більше ніж 8 — обрізаємо/повторюємо
  const assignments = [];
  for (let i = 0; i < letters.length; i++) {
    assignments.push(scenarios[i % scenarios.length]);
  }

  // Сценарії 6 і 7 (проблема на розмитненні) — тільки для імпорту в UA
  // Імпорт = "dirs" містить НЕ-UA країну для завантаження + UA для розвантаження
  // АБО (простіше): є митний перехід у маршруті (dirs.length >= 2)
  // Якщо лист "не імпорт" — поміняємо місцями з листом який імпорт
  const isImportLetter = (letter) => {
    try {
      const dirs = JSON.parse(letter.dirs || '[]');
      if (!Array.isArray(dirs) || dirs.length < 2) return false;
      // Імпорт: останній dir = UA, перший — НЕ UA
      const last = dirs[dirs.length - 1];
      const first = dirs[0];
      return last === 'UA' && first !== 'UA';
    } catch (e) { return false; }
  };

  // Шукаємо позиції з сценаріями 6 і 7 — якщо лист там НЕ імпорт, міняємо
  for (let scen of [6, 7]) {
    const pos = assignments.indexOf(scen);
    if (pos < 0) continue;
    if (isImportLetter(letters[pos])) continue; // вже все ок

    // Знайти лист який імпорт і у якого зараз сценарій НЕ 6/7
    let swapPos = -1;
    for (let i = 0; i < letters.length; i++) {
      if (i === pos) continue;
      if (assignments[i] === 6 || assignments[i] === 7) continue;
      if (isImportLetter(letters[i])) { swapPos = i; break; }
    }
    if (swapPos >= 0) {
      [assignments[pos], assignments[swapPos]] = [assignments[swapPos], assignments[pos]];
    }
    // Якщо нікого імпортного — лишаємо як є (хай буде на не-імпорті)
  }

  // Зберігаємо сценарії
  const updateStmt = db.prepare('UPDATE letters SET scenario_id=? WHERE id=?');
  for (let i = 0; i < letters.length; i++) {
    updateStmt.run(assignments[i], letters[i].id);
  }

  // Призначаємо хвилі появи листів
  assignAppearDays(letterIds, assignmentId);

  console.log(`[scenarios] Призначено сценарії: ${letters.map((l, i) => `${l.id.slice(0,8)}=R${assignments[i]}`).join(', ')}`);
}

function buildWavePlan(n) {
  if (n === 8) {
    return [
      { day: 1, half: 1 }, { day: 1, half: 1 }, { day: 1, half: 1 }, { day: 1, half: 1 },
      { day: 2, half: 1 }, { day: 2, half: 1 },
      { day: 2, half: 2 }, { day: 2, half: 2 },
    ];
  }
  const d1 = Math.ceil(n * 0.5);
  const d2m = Math.ceil((n - d1) / 2);
  const d2a = n - d1 - d2m;
  const plan = [];
  for (let i = 0; i < d1; i++) plan.push({ day: 1, half: 1 });
  for (let i = 0; i < d2m; i++) plan.push({ day: 2, half: 1 });
  for (let i = 0; i < d2a; i++) plan.push({ day: 2, half: 2 });
  return plan;
}

function parseAssignmentWaves(assignmentId) {
  if (!assignmentId) return null;
  const row = db.prepare('SELECT letter_waves FROM assignments WHERE id=?').get(assignmentId);
  if (!row?.letter_waves) return null;
  try { return JSON.parse(row.letter_waves); } catch (e) { return null; }
}

// Хвилі 4+2+2 — зберігаємо на assignment (порядок letter_ids), не лише глобально на letters
function assignAppearDays(letterIds, assignmentId) {
  const plan = buildWavePlan(letterIds.length);
  const waves = {};
  letterIds.forEach((id, i) => {
    const p = plan[i] || { day: 1, half: 1 };
    waves[id] = p;
  });
  if (assignmentId) {
    db.prepare('UPDATE assignments SET letter_waves=? WHERE id=?').run(JSON.stringify(waves), assignmentId);
  }
  const updDay = db.prepare('UPDATE letters SET appear_day=?, appear_half=? WHERE id=?');
  letterIds.forEach((id, i) => {
    const p = plan[i] || { day: 1, half: 1 };
    updDay.run(p.day, p.half, id);
  });
  console.log(`[scenarios] Хвилі листів: 4+2+2 (assignment), n=${letterIds.length}`);
}

function freightRefForLetterId(letterId) {
  const letter = db.prepare('SELECT id, freight_amount, carrier_range_min, carrier_range_max FROM letters WHERE id=?').get(letterId);
  return routeMatcher.freightRefForLetter(db, letter);
}

/** Антишахрайство: межі торгу ref±300 (клієнт), ref±500 (збереження ставки перевізника) */
function validateNegoOffer(letterId, offer, role) {
  if (offer == null || offer === '') return { ok: true };
  const n = Number(offer);
  if (!Number.isFinite(n)) return { ok: false, error: 'invalid_offer' };
  const fref = freightRefForLetterId(letterId);
  if (!fref || fref <= 0) return { ok: true };
  if (role === 'client') {
    if (n > fref + 300) return { ok: false, error: 'offer_above_ceiling', message: 'Ціна вище допустимої межі ref+300' };
    if (n < fref - 300) return { ok: false, error: 'offer_below_floor' };
  }
  if (role === 'carrier' && (n < fref - 500 || n > fref + 500)) {
    return { ok: false, error: 'offer_out_of_range' };
  }
  return { ok: true };
}

function pickExchangeResponders(session, { route, vehicle_type, assignmentLetters }) {
  let dirsNeeded = [];
  let baseFreight = 0;
  let matchedLetter = null;
  let resolvedLetterId = null;

  try {
    const found = routeMatcher.matchLetterByRoute(route, assignmentLetters);
    if (found) {
      dirsNeeded = routeMatcher.parseDirs(found);
      baseFreight = routeMatcher.freightRefForLetter(db, found);
      matchedLetter = found;
      resolvedLetterId = found.id;
    }
  } catch (e) {}

  if (!matchedLetter) return { error: 'route_no_match', dirsNeeded, baseFreight, resolvedLetterId, responders: [] };

  const exchangeCarriers = db.prepare(`
    SELECT id, name, person, phone, dirs, vehicle_types, reliability, availability, personality, nationality
    FROM carriers WHERE active=1 AND COALESCE(for_exchange,0)=1
  `).all();

  const vt = (vehicle_type || 'Тент').toLowerCase().split(' ')[0];
  const matching = exchangeCarriers.filter(c => {
    let cdirs = []; try { cdirs = JSON.parse(c.dirs || '[]'); } catch (e) {}
    let ctypes = []; try { ctypes = JSON.parse(c.vehicle_types || '[]'); } catch (e) {}
    const dirOk = dirsNeeded.length > 0 && routeMatcher.carrierMatchesLetterDirs(cdirs, dirsNeeded);
    const typeOk = ctypes.some(t => t.toLowerCase().includes(vt) || vt.includes(t.toLowerCase()));
    return dirOk && typeOk;
  });

  if (matching.length === 0) {
    return { dirsNeeded, baseFreight, resolvedLetterId, responders: [] };
  }

  const shuffled = matching.sort(() => Math.random() - 0.5);
  const count = Math.min(shuffled.length, 1 + Math.floor(Math.random() * 4));
  const picks = shuffled.slice(0, count);

  const responders = picks.map((c, i) => {
    const givesPrice = i < 2;
    const pers = c.personality || 'local';
    let topUp = 75;
    if (['local', 'flaky', 'unreliable'].includes(pers)) topUp = 50;
    else if (['tough', 'aggressive', 'pushy', 'bargainer'].includes(pers)) topUp = 100;
    const startPrice = baseFreight > 0 ? Math.round((baseFreight + topUp) / 50) * 50 : 0;
    const readiness = Math.random() < 0.4 ? 'ready' : 'interested';
    return {
      carrier_id: c.id,
      name: c.name,
      person: c.person,
      phone: c.phone,
      dirs: c.dirs,
      vehicle_types: c.vehicle_types,
      personality: pers,
      gives_price: givesPrice,
      start_price: startPrice,
      freight_ref: baseFreight || null,
      readiness,
      wave: i < 2 ? 1 : 2,
    };
  });

  return { dirsNeeded, baseFreight, resolvedLetterId, responders };
}

function maybeScheduleDateMismatch(session, letterId) {
  const op = db.prepare('SELECT * FROM order_progress WHERE session_id=? AND letter_id=?')
    .get(session.id, letterId);
  if (!op?.client_agreed_date || !op?.carrier_agreed_date) return;
  if (op.client_agreed_date === op.carrier_agreed_date) return;

  const letter = db.prepare('SELECT scenario_id FROM letters WHERE id=?').get(letterId);
  const chat = op.carrier_id
    ? db.prepare('SELECT id FROM carrier_chats WHERE session_id=? AND carrier_id=?').get(session.id, op.carrier_id)
    : null;

  try {
    incidentScheduler.scheduleDateMismatchIncidents({
      sessionId: session.id,
      studentId: session.student_id,
      letterId,
      clientDate: op.client_agreed_date,
      carrierDate: op.carrier_agreed_date,
      carrierChatId: chat?.id || null,
      scenarioId: letter?.scenario_id || null,
    });
  } catch (e) {
    console.error('[date-mismatch] schedule error:', e.message);
  }
}

// ── GET SESSION (or create new) ───────────────────────────────
router.get('/session', STU, (req, res) => {
  // Знаходимо групу студента і перевіряємо чи стартувала симуляція
  const member = db.prepare('SELECT group_id FROM group_members WHERE student_id=?').get(req.user.id);
  if (!member) return res.status(404).json({ error: 'No group. Contact your lecturer.' });

  const group = db.prepare('SELECT id,start_date,started_at,rates,idle_pause_min FROM groups WHERE id=?').get(member.group_id);
  if (!group) return res.status(404).json({ error: 'Group not found.' });

  // Симуляція ще не доступна: група не стартована АБО start_date у майбутньому
  if (!group.started_at || simTime.isRealDateBeforeToday(group.start_date)) {
    return res.json({
      not_started: true,
      start_date: group.start_date || null,
    });
  }

  let session = db.prepare('SELECT * FROM sessions WHERE student_id=?').get(req.user.id);

  if (!session) {
    // Create new session — start_date і rates беруться з групи
    const assignment = db.prepare('SELECT * FROM assignments WHERE student_id=?').get(req.user.id);
    if (!assignment) return res.status(404).json({ error: 'No assignment. Contact your lecturer.' });

    const startDate = group.start_date;
    const groupRates = group.rates || '[41.5,41.65,41.8,41.7,41.9,42.05,41.95,42.1]';
    const id = uuidv4();
    const version = new Date().toISOString();

    db.prepare(`INSERT INTO sessions (id,student_id,assignment_id,start_date,rates,version,sim_clock_at,last_heartbeat_at) VALUES (?,?,?,?,?,?,datetime('now'),datetime('now'))`)
      .run(id, req.user.id, assignment.id, startDate, groupRates, version);

    session = db.prepare('SELECT * FROM sessions WHERE id=?').get(id);
  }

  if (session.status === 'stopped') {
    return res.status(403).json({ error: 'session_stopped', message: 'Вашу сесію зупинив лектор. Зверніться до лектора.' });
  }

  // Синхронізуємо сим-час на сервері (джерело істини)
  const clock = simTime.syncSessionTime(session.id, { heartbeat: true });
  session = db.prepare('SELECT * FROM sessions WHERE student_id=?').get(req.user.id);

  if (clock?.ended || (session.timer_day || 1) > simTime.SIM_DAYS_MAX) {
    return res.json({
      ended: true,
      profit: session.profit || 0,
      timer_day: session.timer_day,
    });
  }

  // Load assignment letters
  const assignment = db.prepare('SELECT * FROM assignments WHERE id=?').get(session.assignment_id);
  const letterIds = JSON.parse(assignment?.letter_ids || '[]');

  // Призначаємо scenario_id для листів цієї сесії якщо ще не призначені
  assignScenariosIfNeeded(letterIds, assignment?.id);

  const assignmentWaves = parseAssignmentWaves(assignment?.id);

  const letters = letterIds
    .map((lid, letterIndex) => {
      const l = db.prepare('SELECT * FROM letters WHERE id=?').get(lid);
      if (!l) return null;
      // Знаходимо параметри клієнта (місто) для зручності UI
      const client = l.client_id ? db.prepare('SELECT city FROM clients WHERE id=?').get(l.client_id) : null;
      let parsedDirs = [];
      try { parsedDirs = JSON.parse(l.dirs); } catch(e){}
      // Витягуємо to_city з адреси розвантаження або з тіла
      let fromCity = client?.city || '';
      let toCity = '';
      const route = (l.subject || '').match(/—\s*([^(]+)/);
      if (route) toCity = route[1].trim();
      // Деплой 25: навчальні параметри з letters_v2 (якщо є)
      let v2 = null;
      try {
        v2 = db.prepare('SELECT * FROM letters_v2 WHERE letter_id=?').get(l.id) || null;
      } catch (e) { v2 = null; }
      let priceVisible = !!l.freight_fixed;
      if (v2) {
        const negotiate = /погодити фрахт/i.test(v2.hidden_task || '') || /погодити фрахт/i.test(v2.data_required || '');
        priceVisible = !negotiate;
      }
      return {
        ...l,
        missing: l.missing ? JSON.parse(l.missing) : [],
        dirs: parsedDirs,
        vehicle_alternatives: l.vehicle_alternatives ? JSON.parse(l.vehicle_alternatives) : [],
        hidden_data: l.hidden_data ? JSON.parse(l.hidden_data) : {},
        from_city: fromCity,
        to_city: toCity,
        v2,
        price_visible: priceVisible ? 1 : 0,
        appear_day: assignmentWaves?.[l.id]?.day ?? l.appear_day ?? 1,
        appear_half: assignmentWaves?.[l.id]?.half ?? l.appear_half ?? 1,
        // Перші 4 листи: завантаження +2 сим-дні від start_date
        effective_load_offset: letterIndex < 4 ? 2 : (l.load_day_offset || 4),
      };
    })
    .filter(Boolean);

  // Load threads and chats
  const emailThreads = db.prepare('SELECT * FROM email_threads WHERE session_id=?').all(session.id);
  const carrierChats = db.prepare('SELECT * FROM carrier_chats WHERE session_id=?').all(session.id);
  const orderProgress = db.prepare('SELECT * FROM order_progress WHERE session_id=?').all(session.id);

  const profitBlock = sessionProfit.recomputeAndStore(session.id);

  res.json({
    session: {
      id: session.id,
      status: session.status,
      timer_ms: session.timer_ms,
      timer_day: session.timer_day,
      sim_hour: clock?.sim_hour ?? 9,
      sim_min: clock?.sim_min ?? 0,
      sim_date: clock?.sim_date ?? session.start_date,
      paused: clock?.paused ?? !!session.paused,
      auto_paused: clock?.auto_paused ?? !!session.auto_paused,
      start_date: session.start_date,
      profit: profitBlock.net,
      rates: JSON.parse(session.rates),
      version: session.version || '',
      idle_pause_min: group.idle_pause_min != null ? group.idle_pause_min : null,
      sim_days_max: simTime.SIM_DAYS_MAX,
    },
    letters,
    email_threads: emailThreads.map(t => ({ ...t, messages: JSON.parse(t.messages) })),
    carrier_chats: carrierChats.map(c => ({ ...c, messages: JSON.parse(c.messages), deal_status: c.deal_status })),
    order_progress: orderProgress,
    cargo_board: (() => {
      // №4б: повертаємо біржові пости щоб не зникали після reload
      try {
        return db.prepare('SELECT * FROM cargo_board WHERE session_id=? ORDER BY created_at').all(session.id);
      } catch (e) { return []; }
    })(),
  });
});

// GET /api/student/session/version — легкий polling для перевірки версії
// Не повертає всі дані — тільки версію і статус
router.get('/session/version', STU, (req, res) => {
  const session = db.prepare('SELECT id, version, status FROM sessions WHERE student_id=?').get(req.user.id);
  if (!session) return res.json({ exists: false });

  try { simTime.syncSessionTime(session.id, { heartbeat: true }); } catch (e) {}

  // Швидкий запуск інцидентів для цієї сесії (миттєвість при polling)
  try { incidentScheduler.runDueIncidents(session.id); } catch (e) {}
  try { incidentScheduler.runDueDocumentChecks(session.id); } catch (e) {}

  // Перечитуємо version бо runDueIncidents міг його змінити
  const fresh = db.prepare('SELECT version, status FROM sessions WHERE id=?').get(session.id);
  res.json({
    exists: true,
    version: fresh.version || '',
    status: fresh.status,
  });
});

// GET /api/student/session/time — легкий poll сим-годинника (сервер = джерело істини)
router.get('/session/time', STU, (req, res) => {
  const session = db.prepare('SELECT id, status FROM sessions WHERE student_id=?').get(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  if (session.status === 'stopped') return res.status(403).json({ error: 'session_stopped' });

  const clock = simTime.syncSessionTime(session.id, { heartbeat: true });
  if (!clock) return res.status(404).json({ error: 'No session' });

  if (clock.ended) {
    return res.json({ ended: true, timer_day: clock.timer_day });
  }

  try { incidentScheduler.runDueIncidents(session.id); } catch (e) {}

  res.json({ ok: true, clock });
});

// ── SAVE STATE (heartbeat every 30s) ─────────────────────────
router.post('/session/save', STU, (req, res) => {
  const { profit } = req.body;
  const session = db.prepare('SELECT id,status FROM sessions WHERE student_id=?').get(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  if (session.status === 'stopped') return res.status(403).json({ error: 'session_stopped' });

  simTime.syncSessionTime(session.id, { heartbeat: true });

  const profitBlock = sessionProfit.recomputeAndStore(session.id);

  const clock = simTime.getSessionClock(session.id);
  res.json({ ok: true, clock, profit: profitBlock.net });
});

// ── EMAIL THREAD ──────────────────────────────────────────────
router.get('/threads/:letterId', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  let thread = db.prepare('SELECT * FROM email_threads WHERE session_id=? AND letter_id=?')
                 .get(session.id, req.params.letterId);
  if (!thread) return res.json({ messages: [] });
  res.json({ messages: JSON.parse(thread.messages) });
});

router.post('/threads/:letterId', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  if (session.status === 'stopped') return res.status(403).json({ error: 'session_stopped' });

  const { messages } = req.body;
  const existing = db.prepare('SELECT id, messages FROM email_threads WHERE session_id=? AND letter_id=?')
                     .get(session.id, req.params.letterId);
  let toSave = Array.isArray(messages) ? messages : [];
  if (existing) {
    let serverMsgs = [];
    try { serverMsgs = JSON.parse(existing.messages || '[]'); } catch (e) { serverMsgs = []; }
    toSave = cargoDocs.mergePreservedPacks(serverMsgs, toSave);
    db.prepare("UPDATE email_threads SET messages=?, updated_at=datetime('now') WHERE id=?")
      .run(JSON.stringify(toSave), existing.id);
  } else {
    db.prepare('INSERT INTO email_threads (id,session_id,letter_id,messages) VALUES (?,?,?,?)')
      .run(uuidv4(), session.id, req.params.letterId, JSON.stringify(toSave));
  }
  res.json({ ok: true });
});

// ── CARRIER CHAT ──────────────────────────────────────────────
router.get('/chats/:carrierId', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const chat = db.prepare('SELECT * FROM carrier_chats WHERE session_id=? AND carrier_id=?')
                 .get(session.id, req.params.carrierId);
  if (!chat) return res.json({ messages: [], deal_status: 'none' });
  res.json({ messages: JSON.parse(chat.messages), deal_status: chat.deal_status });
});

router.post('/chats/:carrierId', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  if (session.status === 'stopped') return res.status(403).json({ error: 'session_stopped' });

  const { messages, deal_status } = req.body;
  const existing = db.prepare('SELECT id, messages FROM carrier_chats WHERE session_id=? AND carrier_id=?')
                     .get(session.id, req.params.carrierId);
  let toSave = Array.isArray(messages) ? messages : [];
  if (existing) {
    let serverMsgs = [];
    try { serverMsgs = JSON.parse(existing.messages || '[]'); } catch (e) { serverMsgs = []; }
    toSave = cargoDocs.mergePreservedPacks(serverMsgs, toSave);
    db.prepare("UPDATE carrier_chats SET messages=?, deal_status=?, updated_at=datetime('now') WHERE id=?")
      .run(JSON.stringify(toSave), deal_status || 'none', existing.id);
  } else {
    db.prepare('INSERT INTO carrier_chats (id,session_id,carrier_id,messages,deal_status) VALUES (?,?,?,?,?)')
      .run(uuidv4(), session.id, req.params.carrierId, JSON.stringify(toSave), deal_status || 'none');
  }

  // Q2 — якщо студент відповів на нагадування — пробуємо переносити/скасовувати тригери
  try {
    const lastStudentMsg = Array.isArray(messages)
      ? [...messages].reverse().find(m => m.role === 'student' || m.role === 'user')
      : null;
    if (lastStudentMsg?.text) {
      followupScheduler.handleStudentReplyToFollowup({
        db,
        sessionId: session.id,
        carrierId: req.params.carrierId,
        studentText: lastStudentMsg.text,
      });
      // ── Деплой 24b (Баг 5): детекція номера ПД у повідомленні студента ──
      try {
        handlePdDetection(session, req.params.carrierId, lastStudentMsg.text);
      } catch (e) { console.error('[pd-detect]', e.message); }
      try {
        cargoDocs.handleStudentChat({ session, carrierId: req.params.carrierId, text: lastStudentMsg.text });
      } catch (e) { console.error('[cargo-docs]', e.message); }
      // №2: скасування угоди тепер через КНОПКУ (cancel-deal endpoint),
      // не через детекцію слів — regex був ненадійний ("все пливло").
    }
  } catch(e){}

  res.json({ ok: true });
});

// ── №9/11: запис/оновлення угоди в session_deals (джерело істини) ──
function upsertDeal(sessionId, letterId, role, counterpartyId, price, loadDate) {
  try {
    let name = '';
    if (role === 'carrier' && counterpartyId) {
      const c = db.prepare('SELECT name FROM carriers WHERE id=?').get(counterpartyId);
      name = c?.name || '';
    } else if (role === 'client') {
      const l = db.prepare('SELECT company FROM letters WHERE id=?').get(letterId);
      name = l?.company || '';
    }
    db.prepare(`
      INSERT INTO session_deals (id, session_id, letter_id, role, counterparty_id, counterparty_name, agreed_price, load_date, status)
      VALUES (?,?,?,?,?,?,?,?, 'active')
      ON CONFLICT(session_id, letter_id, role)
      DO UPDATE SET counterparty_id=excluded.counterparty_id, counterparty_name=excluded.counterparty_name,
                    agreed_price=excluded.agreed_price, load_date=excluded.load_date,
                    status='active', agreed_at=datetime('now')
    `).run(uuidv4(), sessionId, letterId, role, counterpartyId || null, name, price, loadDate);
  } catch (e) { console.error('[upsertDeal]', e.message); }
}

// ── №2: студент скасовує угоду з перевізником ─────────────────
// ── №2/9/11/14: POST /chats/:carrierId/cancel-deal — скасування угоди КНОПКОЮ ──
// Тільки ДО завантаження (рейс не loaded/in_transit). Звільняє рейс повністю:
// галочка гасне, маршрут знову доступний для нового перевізника. Функціональне
// повідомлення в чат. Штраф €50 студенту якщо < 24 сим-год до завантаження.
router.post('/chats/:carrierId/cancel-deal', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  if (session.status === 'stopped') return res.status(403).json({ error: 'session_stopped' });

  const carrierId = req.params.carrierId;
  const reason = String(req.body?.reason || '').trim().slice(0, 300);

  // Рейс цього перевізника з підтвердженою угодою, ДО завантаження
  const op = db.prepare(`
    SELECT * FROM order_progress
    WHERE session_id=? AND carrier_id=? AND carrier_agreed_at IS NOT NULL
    ORDER BY updated_at DESC LIMIT 1
  `).get(session.id, carrierId);
  if (!op) return res.status(404).json({ error: 'no_active_deal' });

  // №14: скасування тільки ДО завантаження. №1 (fix): головний критерій —
  // СИМ-ДАТА завантаження. Якщо вона ще НЕ настала, рейс фізично не може бути
  // завантажений — дозволяємо скасування незалежно від op.state (бо state міг
  // помилково стати 'loaded' через старий інцидент).
  const LOADED_STATES = ['loaded','at_border','pd_requested','pd_sent','at_customs_dst','at_unloading','unloaded','closed','closed_completed'];
  let loadDatePassed = false;
  const loadStr = op.carrier_agreed_date || op.client_agreed_date;
  const sessForDate = db.prepare('SELECT start_date, timer_day FROM sessions WHERE id=?').get(session.id);
  if (loadStr && sessForDate && sessForDate.start_date) {
    try {
      const [d,m,y] = loadStr.split('.').map(Number);
      const [sd,sm,sy] = sessForDate.start_date.split('.').map(Number);
      const loadD = new Date(y,m-1,d);
      const startD = new Date(sy,sm-1,sd);
      const loadDayNum = Math.round((loadD - startD)/86400000) + 1;
      loadDatePassed = (sessForDate.timer_day || 1) >= loadDayNum;
    } catch(e){}
  }
  // Блокуємо скасування ТІЛЬКИ якщо сим-дата завантаження настала І стан loaded
  if (loadDatePassed && LOADED_STATES.includes(op.state)) {
    return res.status(409).json({ error: 'already_loaded', message: 'Рейс уже завантажений — скасувати не можна.' });
  }

  // Звільняємо рейс
  db.prepare("UPDATE carrier_chats SET deal_status='cancelled' WHERE session_id=? AND carrier_id=?")
    .run(session.id, carrierId);
  try {
    db.prepare("UPDATE session_deals SET status='cancelled' WHERE session_id=? AND letter_id=? AND role='carrier'")
      .run(session.id, op.letter_id);
  } catch(e){}
  db.prepare("UPDATE order_progress SET carrier_id=NULL, carrier_agreed_at=NULL, carrier_freight=NULL, carrier_agreed_price=NULL, state='client_agreed' WHERE id=?")
    .run(op.id);

  // Скасовуємо заплановані інциденти цього рейсу (щоб не писали по скасованому)
  try {
    db.prepare("UPDATE incidents SET state='cancelled' WHERE session_id=? AND letter_id=? AND state='pending'")
      .run(session.id, op.letter_id);
  } catch(e){}

  // Функціональне повідомлення в чат перевізнику
  const chat = db.prepare('SELECT messages FROM carrier_chats WHERE session_id=? AND carrier_id=?').get(session.id, carrierId);
  if (chat) {
    let msgs = []; try { msgs = JSON.parse(chat.messages || '[]'); } catch(e){}
    msgs.push({
      role: 'system', isSystem: true, system_kind: 'deal_cancelled',
      text: reason ? `Угоду скасовано. Причина: ${reason}` : 'Угоду скасовано.',
      time: null, ts: new Date().toISOString(),
    });
    db.prepare('UPDATE carrier_chats SET messages=? WHERE session_id=? AND carrier_id=?')
      .run(JSON.stringify(msgs), session.id, carrierId);
  }

  // Штраф €50 студенту якщо < 24 сим-год до завантаження
  let fined = false;
  const loadDateStr = op.carrier_agreed_date || op.client_agreed_date;
  const sess = db.prepare('SELECT start_date, timer_day, timer_ms, student_id FROM sessions WHERE id=?').get(session.id);
  if (loadDateStr && sess) {
    const already = db.prepare(
      "SELECT 1 FROM order_charges WHERE session_id=? AND letter_id=? AND type='student_cancel_fine'"
    ).get(session.id, op.letter_id);
    if (!already) {
      try {
        const parseD = (s) => { const [d,m,y]=s.split('.').map(Number); return new Date(y,m-1,d); };
        const start = parseD(sess.start_date);
        const load = parseD(loadDateStr);
        const loadDayNum = Math.round((load - start) / 86400000) + 1;
        const curDay = sess.timer_day || 1;
        const SIM_HOUR_MS_REAL = 10 * 60 * 1000;
        const curHourInDay = Math.min(12, Math.floor((sess.timer_ms || 0) / SIM_HOUR_MS_REAL));
        const hoursLeft = (loadDayNum - curDay) * 12 - curHourInDay;
        if (hoursLeft < 24) {
          const carrier = db.prepare('SELECT name FROM carriers WHERE id=?').get(carrierId);
          const FINE = 50;
          db.prepare(`INSERT INTO order_charges (id, session_id, letter_id, type, amount, reason, carrier_name)
            VALUES (?,?,?,?,?,?,?)`)
            .run(uuidv4(), session.id, op.letter_id, 'student_cancel_fine', FINE,
                 `Штраф €${FINE} за скасування менш ніж за 24 год до завантаження`, carrier?.name || '');
          fined = true;
          try {
            incidentScheduler.addResumePoint({
              sessionId: session.id, studentId: sess.student_id, letterId: op.letter_id,
              type: 'student_cancel_fine', impact: -1, context: { fine: FINE, carrier: carrier?.name, hours_left: hoursLeft },
            });
          } catch(e){}
        }
      } catch(e){}
    }
  }

  if (fined) {
    try { sessionProfit.recomputeAndStore(session.id); } catch (e) {}
  }

  console.log(`[cancel-deal] рейс ${op.letter_id} звільнено від ${carrierId}, штраф=${fined}`);
  res.json({ ok: true, fined });
});


// ── Деплой 24b: детекція і перевірка ПД ──────────────────────
// Студент пересилає номер ПД перевізнику в чат. Regex ловить номер,
// звіряємо з letters.pd_number ТА чи замовник уже прислав ПД (client_pd_sent fired).
// Збіг → state=pd_sent, скасування нагадувань, резюме +.
// Невірний/вигаданий → через 1 сим-год перевізник пише "ПД не вірне", резюме −.
// Невірний/вигаданий → через 1 сим-год перевізник пише "ПД не вірне", резюме −.

function handlePdDetection(session, carrierId, text) {
  const op = db.prepare(`
    SELECT * FROM order_progress
    WHERE session_id=? AND carrier_id=? AND state IN ('pd_requested','at_border')
    ORDER BY updated_at DESC LIMIT 1
  `).get(session.id, carrierId);
  if (!op) return;

  const sentPd = extractPdNumber(text);
  if (!sentPd) {
    if (mentionsPdWithoutNumber(text)) {
      const chat = db.prepare('SELECT * FROM carrier_chats WHERE session_id=? AND carrier_id=?')
        .get(session.id, carrierId);
      if (chat) {
        const msgs = JSON.parse(chat.messages || '[]');
        msgs.push({
          role: 'carrier',
          text: 'ПД без номера не приймаємо. Скиньте повний номер, як у замовника.',
          time: new Date().toLocaleTimeString('uk', { hour: '2-digit', minute: '2-digit' }),
          ts: new Date().toISOString(),
          read: false,
        });
        db.prepare('UPDATE carrier_chats SET messages=?, updated_at=? WHERE id=?')
          .run(JSON.stringify(msgs), new Date().toISOString(), chat.id);
      }
    }
    return;
  }

  const letter = db.prepare('SELECT pd_number FROM letters WHERE id=?').get(op.letter_id);
  const correctPd = letter?.pd_number || '';

  const clientSent = db.prepare(`
    SELECT 1 FROM incidents
    WHERE session_id=? AND letter_id=? AND type='client_pd_sent' AND state IN ('triggered','fired')
  `).get(session.id, op.letter_id);

  const isCorrect = !!clientSent && isExactPdMatch(sentPd, correctPd);

  if (isCorrect) {
    // ПД вірна → стан pd_sent, скасувати нагадування, резюме +
    db.prepare(`UPDATE order_progress SET state='pd_sent', pd_sent_at=? WHERE id=?`)
      .run(new Date().toISOString(), op.id);
    db.prepare(`
      UPDATE incidents SET state='cancelled', fired_at=datetime('now')
      WHERE session_id=? AND letter_id=? AND type IN ('carrier_pd_reminder','carrier_pd_wrong') AND state='pending'
    `).run(session.id, op.letter_id);
    try {
      incidentScheduler.addResumePoint({
        sessionId: session.id, studentId: session.student_id, letterId: op.letter_id,
        type: 'pd_forwarded', impact: 1, context: { pd: sentPd },
      });
    } catch(e){}
    /* version НЕ чіпаємо: подія доставляється через пошту/чат, version смикає тільки лектор */
    console.log(`[pd-detect] ПД вірна (${sentPd}) → pd_sent`);
  } else {
    // Невірний номер АБО замовник ще не присилав (вигадана ПД)
    // → плануємо інцидент "ПД не вірне" через 1 сим-год (10 хв реальних)
    const already = db.prepare(`
      SELECT 1 FROM incidents
      WHERE session_id=? AND letter_id=? AND type='carrier_pd_wrong' AND state='pending'
    `).get(session.id, op.letter_id);
    if (!already) {
      const SIM_HOUR_MS = 10 * 60 * 1000;
      const scheduledAt = new Date(Date.now() + SIM_HOUR_MS).toISOString();
      const chat = db.prepare('SELECT id FROM carrier_chats WHERE session_id=? AND carrier_id=?')
        .get(session.id, carrierId);
      db.prepare(`
        INSERT INTO incidents (id, session_id, student_id, letter_id, type, state, scheduled_at, payload_json)
        VALUES (?,?,?,?,?,'pending',?,?)
      `).run(uuidv4(), session.id, session.student_id, op.letter_id, 'carrier_pd_wrong',
             scheduledAt, JSON.stringify({
               carrier_chat_id: chat?.id || null,
               sent_pd: sentPd,
               reason: clientSent ? 'wrong_number' : 'client_not_sent',
             }));
      try {
        incidentScheduler.addResumePoint({
          sessionId: session.id, studentId: session.student_id, letterId: op.letter_id,
          type: 'pd_wrong', impact: -1, context: { sent_pd: sentPd, correct: correctPd, client_sent: !!clientSent },
        });
      } catch(e){}
      console.log(`[pd-detect] ПД НЕвірна (${sentPd}, очік. ${correctPd}, client_sent=${!!clientSent}) → інцидент через 1 сим-год`);
    }
  }
}

// PATCH /api/student/chats/:carrierId/read
// Body: { indices: [0, 1, 5] } — індекси повідомлень які відмічаємо прочитаними
// Або: { all: true } — позначити всі непрочитані як прочитані
router.patch('/chats/:carrierId/read', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const chat = db.prepare('SELECT * FROM carrier_chats WHERE session_id=? AND carrier_id=?')
    .get(session.id, req.params.carrierId);
  if (!chat) return res.json({ ok: true, updated: 0 });

  let messages = [];
  try { messages = JSON.parse(chat.messages || '[]'); } catch(e){}

  const { indices, all } = req.body || {};
  let updated = 0;
  if (all) {
    for (const m of messages) {
      if ((m.role === 'ai' || m.role === 'carrier') && !m.isSystem && m.read !== true) {
        m.read = true;
        updated++;
      }
    }
  } else if (Array.isArray(indices)) {
    for (const i of indices) {
      if (typeof i === 'number' && messages[i] && messages[i].read !== true) {
        messages[i].read = true;
        updated++;
      }
    }
  }

  if (updated > 0) {
    db.prepare("UPDATE carrier_chats SET messages=?, updated_at=datetime('now') WHERE id=?")
      .run(JSON.stringify(messages), chat.id);
  }
  res.json({ ok: true, updated });
});

// GET /api/student/chats/unread-summary
// Повертає кількість непрочитаних по кожному перевізнику
// + загальну кількість непрочитаних повідомлень
router.get('/chats/unread-summary', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  // Швидкий запуск інцидентів для цієї сесії (миттєвість)
  try { incidentScheduler.runDueIncidents(session.id); } catch (e) {}
  try { incidentScheduler.runDueDocumentChecks(session.id); } catch (e) {}

  const chats = db.prepare('SELECT carrier_id, messages, updated_at FROM carrier_chats WHERE session_id=?')
    .all(session.id);

  const byCarrier = {};
  let total = 0;
  for (const c of chats) {
    let messages = [];
    try { messages = JSON.parse(c.messages || '[]'); } catch(e){}
    // Рахуємо повідомлення від AI/carrier які не системні і не прочитані
    let unread = 0;
    let lastMsgTime = null;
    for (const m of messages) {
      if ((m.role === 'ai' || m.role === 'carrier') && !m.isSystem && m.read !== true) {
        unread++;
      }
      if (m.timestamp || m.time) {
        lastMsgTime = m.timestamp || m.time;
      }
    }
    byCarrier[c.carrier_id] = {
      unread,
      last_msg_time: lastMsgTime,
      updated_at: c.updated_at,
      total_msgs: messages.length,
    };
    total += unread;
  }
  res.json({ total, by_carrier: byCarrier });
});

// ── ORDER PROGRESS ────────────────────────────────────────────
router.post('/orders/:letterId', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  if (session.status === 'stopped') return res.status(403).json({ error: 'session_stopped' });

  const { status, client_freight, carrier_id, carrier_freight, carrier_plate, carrier_driver } = req.body;
  const existing = db.prepare('SELECT id FROM order_progress WHERE session_id=? AND letter_id=?')
                     .get(session.id, req.params.letterId);

  if (existing) {
    db.prepare(`UPDATE order_progress SET
      status=COALESCE(?,status), client_freight=COALESCE(?,client_freight),
      carrier_id=COALESCE(?,carrier_id), carrier_freight=COALESCE(?,carrier_freight),
      carrier_plate=COALESCE(?,carrier_plate), carrier_driver=COALESCE(?,carrier_driver),
      updated_at=datetime('now') WHERE id=?`)
      .run(status||null, client_freight||null, carrier_id||null, carrier_freight||null,
           carrier_plate||null, carrier_driver||null, existing.id);
  } else {
    db.prepare(`INSERT INTO order_progress (id,session_id,letter_id,status,client_freight,carrier_id,carrier_freight,carrier_plate,carrier_driver)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(uuidv4(), session.id, req.params.letterId, status||'new',
           client_freight||null, carrier_id||null, carrier_freight||null,
           carrier_plate||null, carrier_driver||null);
  }

  // Update profit (order_progress + order_charges)
  const profitBlock = sessionProfit.recomputeAndStore(session.id);

  res.json({ ok: true, profit: profitBlock.net });
});

// ── AI PROXY ──────────────────────────────────────────────────
const aiLimiter = require('express-rate-limit')({
  windowMs: 60 * 1000,
  max: parseInt(process.env.MAX_AI_REQUESTS_PER_MINUTE) || 30,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: { error: 'Too many AI requests. Please wait.' }
});

router.post('/ai', STU, aiLimiter, async (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  if (session.status === 'stopped') return res.status(403).json({ error: 'session_stopped' });

  const { system, messages, max_tokens } = req.body;
  if (!system || !messages) return res.status(400).json({ error: 'system and messages required' });

  // Basic profanity check
  const STOP_WORDS = ['хуй','пизда','блядь','fuck','shit','bitch'];
  const lastMsg = messages[messages.length-1]?.content || '';
  if (STOP_WORDS.some(w => lastMsg.toLowerCase().includes(w))) {
    return res.status(400).json({ error: 'profanity_blocked' });
  }

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: max_tokens || 800,
        system,
        messages,
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      return res.status(response.status).json({ error: err });
    }

    const data = await response.json();
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: 'AI service unavailable' });
  }
});

function getSession(studentId) {
  return db.prepare('SELECT * FROM sessions WHERE student_id=?').get(studentId);
}

// GET /api/student/carriers — всі довідникові + біржові з якими є чат у цій сесії
// (Деплой 24a, баги 2 і 3: чати не зникають після перезавантаження + біржовий
// доступний для оформлення заявки після підтвердження угоди)
router.get('/carriers', STU, (req, res) => {
  const session = getSession(req.user.id);
  // Довідникові (зберігаємо існуючу поведінку — у клієнта вони показуються в "Перевізники")
  const directory = db.prepare(
    'SELECT id,name,person,phone,dirs,vehicle_types,reliability,availability,personality,nationality FROM carriers WHERE active=1 AND COALESCE(for_exchange,0)=0 ORDER BY nationality,name'
  ).all();

  let exchangeWithChat = [];
  if (session) {
    // Біржові з якими є чат у цій сесії — повертаємо з прапорцем from_exchange=1
    // щоб клієнт міг приховати їх у пошуку "Перевізники", але показав у "Переговори" і автокомпліті заявки
    exchangeWithChat = db.prepare(`
      SELECT c.id, c.name, c.person, c.phone, c.dirs, c.vehicle_types,
             c.reliability, c.availability, c.personality, c.nationality,
             1 AS from_exchange
      FROM carriers c
      INNER JOIN carrier_chats cc ON cc.carrier_id = c.id AND cc.session_id = ?
      WHERE c.active=1 AND COALESCE(c.for_exchange,0)=1
    `).all(session.id);
  }
  res.json([...directory, ...exchangeWithChat]);
});
// ─── CONFIRMATION (Підтвердження угоди) ─────────────────────────────
// Дві окремі точки входу:
//   POST /orders/:letterId/confirm-client   — з модалки у чаті з замовником
//   POST /chats/:carrierId/confirm-carrier  — з модалки у чаті з перевізником
//
// Логіка для обох:
//   1. Студент вписав у формі: рейс (для перевізника), ціну, дату
//   2. AI читає переписку і перевіряє чи дані відповідають обговореному
//   3. Якщо approve → стан рейсу оновлюється, AI пише підтвердження
//   4. Якщо reject → AI пише уточнюючу репліку, угода НЕ закривається
//      (модалка залишається відкритою на клієнті щоб студент виправив)

const appBuilder = require('../utils/application-builder');
const agreementChecker = require('../utils/agreement-checker');

// Helper: запис в order_events (журнал)
function logOrderEvent(sessionId, letterId, type, payload){
  try {
    db.prepare('INSERT INTO order_events (id,session_id,letter_id,type,payload) VALUES (?,?,?,?,?)')
      .run(uuidv4(), sessionId, letterId, type, JSON.stringify(payload || {}));
  } catch(e) {
    console.error('logOrderEvent failed:', e.message);
  }
}

// Helper: обчислення нового стану рейсу
// Залежить від client_agreed_at і carrier_agreed_at
function computeOrderState(op){
  if (!op) return 'new';
  const hasClient = !!op.client_agreed_at;
  const hasCarrier = !!op.carrier_agreed_at;

  if (hasClient && hasCarrier) {
    // Перевіряємо чи був перетрейд → closed_changed
    if ((op.renegotiated_count || 0) > 0) return 'closed_changed';
    return 'closed';
  }
  if (hasClient) return 'client_agreed';
  if (hasCarrier) return 'carrier_agreed';

  // Якщо є переписка але домовленостей нема
  if (op.client_freight || op.carrier_id) return 'in_progress';

  return 'new';
}

// ─── ПІДТВЕРДЖЕННЯ З ЗАМОВНИКОМ ───
// Body: { price: number, date: "DD.MM.YYYY" }
router.post('/orders/:letterId/confirm-client', STU, async (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  if (session.status === 'stopped') return res.status(403).json({ error: 'session_stopped' });

  const letterId = req.params.letterId;
  const { price, date } = req.body || {};

  if (!price || isNaN(parseFloat(price))) return res.status(400).json({ error: 'invalid_price' });
  if (!date || !/^\d{2}\.\d{2}\.\d{4}$/.test(date)) return res.status(400).json({ error: 'invalid_date' });

  // Завантажуємо лист
  const letter = db.prepare('SELECT * FROM letters WHERE id=?').get(letterId);
  if (!letter) return res.status(404).json({ error: 'letter_not_found' });

  // №11 (A): захист від абсурдних сум ("мільйони"). Орієнтир — freight_ref з v2
  // №4: раніше блокувало >2×ref ("нереальна ціна"), але це заважало легітимній
  // домовленості — якщо замовник ПОГОДИВ ціну в чаті, система має пропустити.
  // Детермінований торг (B) уже не дає замовнику погодити вище ref+300, тож тут
  // блокуємо лише явний абсурд (дописані зайві нулі: >10× орієнтиру).
  {
    let ref = 0;
    try {
      const v2 = db.prepare('SELECT freight_ref FROM letters_v2 WHERE letter_id=?').get(letterId);
      ref = (v2 && v2.freight_ref) || letter.freight_amount || 0;
    } catch(e){ ref = letter.freight_amount || 0; }
    if (ref > 0 && parseFloat(price) > ref * 10) {
      return res.status(400).json({
        error: 'price_unrealistic',
        message: `Сума €${parseFloat(price)} явно помилкова (зайві цифри). Перевірте.`,
      });
    }
  }

  // Замовник
  const client = letter.client_id ? db.prepare('SELECT * FROM clients WHERE id=?').get(letter.client_id) : null;

  // Тред email
  const thread = db.prepare('SELECT * FROM email_threads WHERE session_id=? AND letter_id=?').get(session.id, letterId);
  const messages = thread ? JSON.parse(thread.messages || '[]') : [];

  // Має бути хоч одне повідомлення від студента
  const studentMsgs = messages.filter(m => m.role === 'student' || m.role === 'user');
  if (studentMsgs.length === 0) {
    return res.status(400).json({ error: 'no_conversation', message: 'Спочатку напишіть замовнику і обговоріть умови.' });
  }

  // Будуємо рядок переписки для AI
  const chatHistory = messages.filter(m => !m.loading).map(m => {
    const role = (m.role === 'student' || m.role === 'user') ? 'Експедитор' : 'Замовник';
    return `${role}: ${m.text || m.content || ''}`;
  }).join('\n');

  // Витягуємо РЕАЛЬНИЙ маршрут (міста, не лише країни) з листа
  const route = (() => {
    // Пріоритет 1: з subject листа — "Запит на перевезення: Коломия (UA) — Новий Сонч (PL)"
    if (letter.subject) {
      const m1 = letter.subject.match(/:\s*(.+?)\s*$/);
      if (m1 && m1[1].includes(' — ')) return m1[1].trim();
      const m2 = letter.subject.match(/(.+?)\s*[—–-]\s*(.+)$/);
      if (m2) return `${m2[1].trim()} — ${m2[2].trim()}`;
    }
    // Пріоритет 2: з body — "Маршрут: ..."
    if (letter.body) {
      const m = letter.body.match(/Маршрут:\s*(.+?)(?:\n|$)/);
      if (m) return m[1].trim();
      const m2 = letter.body.match(/Route:\s*(.+?)(?:\n|$)/);
      if (m2) return m2[1].trim();
    }
    // Фолбек: країни (як було)
    try {
      const dirs = JSON.parse(letter.dirs || '[]');
      return dirs.join(' → ');
    } catch(e) { return ''; }
  })();

  const originalLetter = {
    route,
    proposedPrice: letter.freight_fixed ? letter.freight_amount : (letter.freight_min || letter.freight_amount || ''),
    loadDate: '', // дата вираховується відносно симуляції — для AI не критично
  };

  // Детермінована перевірка ціни: остання сума від замовника в чаті
  const priceChat = agreementChecker.priceMatchesChat(parseFloat(price), chatHistory, { side: 'client' });

  const prompt = agreementChecker.buildClientCheckPrompt({
    chatHistory,
    route: route || '?',
    price: parseFloat(price),
    date,
    clientName: client?.person || letter.from_name || 'Замовник',
    originalLetter,
  });

  // Виклик AI
  let aiVerdict;
  try {
    const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 600,
        system: prompt,
        messages: [{ role: 'user', content: '[Перевір переписку і дай відповідь у JSON]' }],
      }),
    });
    if (!aiRes.ok) {
      const txt = await aiRes.text();
      return res.status(502).json({ error: 'ai_error', details: txt.slice(0, 200) });
    }
    const data = await aiRes.json();
    const aiText = (data.content && data.content[0] && data.content[0].text) || '';
    aiVerdict = agreementChecker.parseAiVerdict(aiText);
  } catch (e) {
    return res.status(502).json({ error: 'ai_unavailable', details: String(e).slice(0, 200) });
  }

  // Якщо AI відхилив ціну, але в чаті замовник сам назвав цю суму — approve по ціні
  if (aiVerdict.verdict === 'reject_price' && priceChat.matched) {
    aiVerdict.verdict = 'approve';
    aiVerdict.mismatches = (aiVerdict.mismatches || []).filter(m => m !== 'price');
    if (!aiVerdict.reply_message || /чому|не була|у нас же була/i.test(aiVerdict.reply_message)) {
      aiVerdict.reply_message = `Підтверджую. €${parseFloat(price)}, завантаження ${date}. Готую заявку, скину на пошту.`;
    }
  }

  const { verdict, mismatches, reply_message } = aiVerdict;
  const isApprove = verdict === 'approve';

  // Додаємо повідомлення замовника у тред
  const now = new Date().toISOString();
  const newMsg = {
    role: 'ai',
    text: reply_message || (isApprove ? 'Підтверджую. Готую заявку.' : 'Уточніть будь ласка.'),
    timestamp: now,
  };

  // Якщо APPROVE — генеруємо заявку (вкладення або текст)
  if (isApprove) {
    const variant = appBuilder.pickVariant();
    let applicationData = appBuilder.buildApplicationData({
      letter,
      client,
      messages,
      simulationDate: session.start_date,
      vehicleScenario: 'asked_before',
    });

    // Підставляємо узгоджену з форми ціну
    applicationData.freight.amount_eur = parseFloat(price);
    applicationData.loading.date = date;

    let missingFields = [];
    if (variant === 'incomplete_attachment' || variant === 'incomplete_text') {
      missingFields = appBuilder.pickMissingFields();
      applicationData = appBuilder.applyMissingFields(applicationData, missingFields);
    }

    newMsg.attachment = {
      type: 'application',
      variant,
      data: applicationData,
      missing_fields: missingFields,
    };

    if (variant === 'text' || variant === 'incomplete_text') {
      newMsg.text = (reply_message ? reply_message + '\n\n' : '') + renderApplicationAsText(applicationData, missingFields);
    }
  }

  // Зберігаємо в email_threads
  messages.push(newMsg);
  if (thread) {
    db.prepare("UPDATE email_threads SET messages=?, updated_at=datetime('now') WHERE id=?")
      .run(JSON.stringify(messages), thread.id);
  } else {
    db.prepare('INSERT INTO email_threads (id,session_id,letter_id,messages) VALUES (?,?,?,?)')
      .run(uuidv4(), session.id, letterId, JSON.stringify(messages));
  }

  // Якщо APPROVE — оновлюємо order_progress і журнал
  if (isApprove) {
    const opExists = db.prepare('SELECT * FROM order_progress WHERE session_id=? AND letter_id=?').get(session.id, letterId);
    const attachment = newMsg.attachment;

    if (opExists) {
      db.prepare(`UPDATE order_progress SET
        application_sent=1,
        application_data=?,
        application_variant=?,
        application_missing=?,
        application_sent_at=?,
        confirm_blocked=1,
        client_agreed_price=?,
        client_agreed_date=?,
        client_agreed_at=datetime('now'),
        client_freight=?
        WHERE id=?`)
        .run(
          JSON.stringify(attachment.data),
          attachment.variant,
          JSON.stringify(attachment.missing_fields || []),
          now,
          parseFloat(price),
          date,
          parseFloat(price),
          opExists.id
        );
      // Обчислюємо новий state
      const fresh = db.prepare('SELECT * FROM order_progress WHERE id=?').get(opExists.id);
      const newState = computeOrderState(fresh);
      db.prepare('UPDATE order_progress SET state=? WHERE id=?').run(newState, opExists.id);
    } else {
      const newId = uuidv4();
      const newState = 'client_agreed'; // лише клієнт, перевізника ще нема
      db.prepare(`INSERT INTO order_progress
        (id,session_id,letter_id,status,state,client_freight,
         application_sent,application_data,application_variant,application_missing,
         application_sent_at,confirm_blocked,
         client_agreed_price,client_agreed_date,client_agreed_at)
        VALUES (?,?,?,?,?,?,1,?,?,?,?,1,?,?,datetime('now'))`)
        .run(newId, session.id, letterId, 'work', newState, parseFloat(price),
             JSON.stringify(attachment.data),
             attachment.variant,
             JSON.stringify(attachment.missing_fields || []),
             now,
             parseFloat(price),
             date);
    }

    logOrderEvent(session.id, letterId, 'client_agreed', {
      price: parseFloat(price),
      date,
      route,
    });
    // №9/11: фіксуємо угоду в session_deals (джерело істини для перевірок)
    upsertDeal(session.id, letterId, 'client', null, parseFloat(price), date);
    maybeScheduleDateMismatch(session, letterId);
  } else {
    // reject — у журнал теж пишемо для дебагу
    logOrderEvent(session.id, letterId, 'client_confirm_rejected', {
      verdict,
      mismatches,
      attempted_price: parseFloat(price),
      attempted_date: date,
    });
  }

  res.json({
    verdict,
    mismatches: mismatches || [],
    message: newMsg,
    approved: isApprove,
  });
});

// ─── ПІДТВЕРДЖЕННЯ З ПЕРЕВІЗНИКОМ ───
// Body: { letterId: string, price: number, date: "DD.MM.YYYY" }
router.post('/chats/:carrierId/confirm-carrier', STU, async (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  if (session.status === 'stopped') return res.status(403).json({ error: 'session_stopped' });

  const carrierId = req.params.carrierId;
  const { letterId, price, date } = req.body || {};

  if (!letterId) return res.status(400).json({ error: 'letter_required' });
  if (!price || isNaN(parseFloat(price))) return res.status(400).json({ error: 'invalid_price' });
  if (!date || !/^\d{2}\.\d{2}\.\d{4}$/.test(date)) return res.status(400).json({ error: 'invalid_date' });

  // Завантажуємо перевізника
  const carrier = db.prepare('SELECT * FROM carriers WHERE id=?').get(carrierId);
  if (!carrier) return res.status(404).json({ error: 'carrier_not_found' });

  // Завантажуємо лист (рейс на який підтверджуємо)
  const letter = db.prepare('SELECT * FROM letters WHERE id=?').get(letterId);
  if (!letter) return res.status(404).json({ error: 'letter_not_found' });

  // Тред чату з перевізником
  const chat = db.prepare('SELECT * FROM carrier_chats WHERE session_id=? AND carrier_id=?').get(session.id, carrierId);
  const messages = chat ? JSON.parse(chat.messages || '[]') : [];

  // Має бути хоч одне повідомлення від студента
  const studentMsgs = messages.filter(m => m.role === 'student' || m.role === 'user');
  if (studentMsgs.length === 0) {
    return res.status(400).json({ error: 'no_conversation', message: 'Спочатку напишіть перевізнику.' });
  }

  // Будуємо переписку
  const chatHistory = messages.filter(m => !m.loading).map(m => {
    const role = (m.role === 'student' || m.role === 'user') ? 'Експедитор' : 'Перевізник';
    return `${role}: ${m.text || m.content || ''}`;
  }).join('\n');

  // Витягуємо РЕАЛЬНИЙ маршрут (міста, не лише країни) з листа
  const route = (() => {
    if (letter.subject) {
      const m1 = letter.subject.match(/:\s*(.+?)\s*$/);
      if (m1 && m1[1].includes(' — ')) return m1[1].trim();
      const m2 = letter.subject.match(/(.+?)\s*[—–-]\s*(.+)$/);
      if (m2) return `${m2[1].trim()} — ${m2[2].trim()}`;
    }
    if (letter.body) {
      const m = letter.body.match(/Маршрут:\s*(.+?)(?:\n|$)/);
      if (m) return m[1].trim();
      const m2 = letter.body.match(/Route:\s*(.+?)(?:\n|$)/);
      if (m2) return m2[1].trim();
    }
    try {
      const dirs = JSON.parse(letter.dirs || '[]');
      return dirs.join(' → ');
    } catch(e) { return ''; }
  })();

  const prompt = agreementChecker.buildCarrierCheckPrompt({
    chatHistory,
    route: route || '?',
    price: parseFloat(price),
    date,
    carrierName: carrier.person || carrier.name || 'Перевізник',
  });

  // Виклик AI — ТІЛЬКИ для генерації живої відповіді перевізника і виявлення
  // невідповідностей (для резюме). Рішення approve/reject AI НЕ приймає:
  // за моделлю системи угоду фіксує КНОПКА (студент відповідає за рішення).
  let aiVerdict = { verdict: 'approve', mismatches: [], reply_message: '' };
  try {
    const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 600,
        system: prompt,
        messages: [{ role: 'user', content: '[Перевір переписку і дай відповідь у JSON]' }],
      }),
    });
    if (aiRes.ok) {
      const data = await aiRes.json();
      const aiText = (data.content && data.content[0] && data.content[0].text) || '';
      const parsed = agreementChecker.parseAiVerdict(aiText);
      // Беремо текст відповіді і невідповідності, але verdict ЗАВЖДИ approve
      aiVerdict.mismatches = parsed.mismatches || [];
      aiVerdict.reply_message = parsed.reply_message || '';
    }
  } catch (e) { /* AI недоступний — підтверджуємо детерміновано */ }

  // №1/№9: КНОПКА завжди підтверджує угоду. mismatches (невідповідності ціни/
  // маршруту проти переписки) — навчальний фідбек у резюме, НЕ блокування.
  const { mismatches, reply_message } = aiVerdict;
  const isApprove = true;

  // Додаємо повідомлення перевізника у чат
  const now = new Date().toISOString();
  const newMsg = {
    role: 'ai',
    text: reply_message || (isApprove ? 'Підтверджую угоду.' : 'Уточніть будь ласка.'),
    timestamp: now,
  };
  messages.push(newMsg);

  // Зберігаємо чат
  if (chat) {
    db.prepare("UPDATE carrier_chats SET messages=?, deal_status=?, updated_at=datetime('now') WHERE id=?")
      .run(JSON.stringify(messages), isApprove ? 'confirmed' : (chat.deal_status || 'talk'), chat.id);
  } else {
    db.prepare("INSERT INTO carrier_chats (id,session_id,carrier_id,messages,deal_status) VALUES (?,?,?,?,?)")
      .run(uuidv4(), session.id, carrierId, JSON.stringify(messages), isApprove ? 'confirmed' : 'talk');
  }

  // Якщо APPROVE — оновлюємо order_progress
  if (isApprove) {
    const opExists = db.prepare('SELECT * FROM order_progress WHERE session_id=? AND letter_id=?').get(session.id, letterId);

    if (opExists) {
      // Перевіряємо чи цей рейс уже мав перевізника → перетрейд
      const isRenegotiation = !!opExists.carrier_id && opExists.carrier_id !== carrierId;
      const prevCarrierId = isRenegotiation ? opExists.carrier_id : null;

      db.prepare(`UPDATE order_progress SET
        carrier_id=?,
        carrier_freight=?,
        carrier_agreed_price=?,
        carrier_agreed_date=?,
        carrier_agreed_at=datetime('now'),
        renegotiated_count=COALESCE(renegotiated_count,0)+?,
        prev_carrier_id=COALESCE(?,prev_carrier_id)
        WHERE id=?`)
        .run(
          carrierId,
          parseFloat(price),
          parseFloat(price),
          date,
          isRenegotiation ? 1 : 0,
          prevCarrierId,
          opExists.id
        );

      const fresh = db.prepare('SELECT * FROM order_progress WHERE id=?').get(opExists.id);
      const newState = computeOrderState(fresh);
      db.prepare('UPDATE order_progress SET state=? WHERE id=?').run(newState, opExists.id);

      if (isRenegotiation) {
        logOrderEvent(session.id, letterId, 'carrier_renegotiated', {
          new_carrier_id: carrierId,
          new_price: parseFloat(price),
          new_date: date,
          prev_carrier_id: prevCarrierId,
        });
      } else {
        logOrderEvent(session.id, letterId, 'carrier_agreed', {
          carrier_id: carrierId,
          price: parseFloat(price),
          date,
        });
      }
    } else {
      // Новий запис — лише перевізник (замовник ще не закритий)
      const newId = uuidv4();
      db.prepare(`INSERT INTO order_progress
        (id,session_id,letter_id,status,state,
         carrier_id,carrier_freight,carrier_agreed_price,carrier_agreed_date,carrier_agreed_at)
        VALUES (?,?,?,?,?,?,?,?,?,datetime('now'))`)
        .run(newId, session.id, letterId, 'work', 'carrier_agreed',
             carrierId, parseFloat(price), parseFloat(price), date);

      logOrderEvent(session.id, letterId, 'carrier_agreed', {
        carrier_id: carrierId,
        price: parseFloat(price),
        date,
      });
    }
    // №9/11: фіксуємо угоду перевізника в session_deals (заміна → перезапис)
    upsertDeal(session.id, letterId, 'carrier', carrierId, parseFloat(price), date);

    // Навчальний фідбек: якщо AI помітив невідповідності ціни/маршруту проти
    // переписки — пишемо в resume (не блокуємо угоду, студент має право вирішувати).
    if (Array.isArray(mismatches) && mismatches.length) {
      try {
        incidentScheduler.addResumePoint({
          sessionId: session.id, studentId: req.user.id, letterId,
          type: 'carrier_deal_mismatch', impact: -1,
          context: { mismatches, price: parseFloat(price), date },
        });
      } catch(e){}
    }
  }

  // Resume: поєднання джерел (база + біржа).
  // Якщо студент вів переговори і з довідниковим, і з біржовим перевізником
  // у цій сесії — +бал за порівняння джерел (одноразово).
  if (isApprove) {
    // Деплой 25: оцінка правильності типу ТЗ (Варіант C — об'єктивно по угоді)
    // Порівнюємо тип ТЗ перевізника з vehicle_required/vehicle_alternative з letters_v2
    try {
      const v2 = db.prepare('SELECT vehicle_required, vehicle_alternative FROM letters_v2 WHERE letter_id=?').get(letterId);
      if (v2 && v2.vehicle_required) {
        let carrierTypes = [];
        try { carrierTypes = JSON.parse(carrier.vehicle_types || '[]'); } catch(e) {}
        const norm = s => String(s||'').toLowerCase().trim();
        const reqV = norm(v2.vehicle_required);
        const alts = (v2.vehicle_alternative||'').split(/[,;]/).map(norm).filter(Boolean);
        const ok = carrierTypes.some(t => {
          const tn = norm(t);
          return tn.includes(reqV) || reqV.includes(tn) || alts.some(a => tn.includes(a) || a.includes(tn));
        });
        incidentScheduler.addResumePoint({
          sessionId: session.id, studentId: req.user.id, letterId,
          type: ok ? 'vehicle_correct' : 'vehicle_wrong',
          impact: ok ? 1 : -1,
          context: { required: v2.vehicle_required, alternative: v2.vehicle_alternative, carrier_types: carrierTypes },
        });
      }
    } catch (e) { /* letters_v2 ще нема — пропускаємо */ }
  }
  if (isApprove) {
    try {
      const already = db.prepare(`
        SELECT COUNT(*) c FROM resume_points
        WHERE session_id=? AND type='compared_sources'
      `).get(session.id).c;
      if (already === 0) {
        // Чи є чати і з біржовим, і з довідниковим?
        const chats = db.prepare(`
          SELECT cc.carrier_id, COALESCE(c.for_exchange,0) AS fe
          FROM carrier_chats cc JOIN carriers c ON c.id = cc.carrier_id
          WHERE cc.session_id=?
        `).all(session.id);
        const hasExchange = chats.some(x => x.fe === 1);
        const hasDirectory = chats.some(x => x.fe === 0);
        if (hasExchange && hasDirectory) {
          incidentScheduler.addResumePoint({
            sessionId: session.id, studentId: req.user.id, letterId,
            type: 'compared_sources', impact: 2,
            context: { note: 'вів переговори і з базою, і з біржею' },
          });
        }
      }
    } catch(e) { console.error('compared_sources resume:', e.message); }
  }

  // Якщо approve — плануємо followup-тригери "де заявка"
  // Тільки якщо є activна заявка для цього letter
  if (isApprove) {
    let activeApp = null;
    try {
      activeApp = db.prepare(`
        SELECT * FROM applications
        WHERE session_id=? AND letter_id=? AND sent_to_carrier_at IS NULL
        ORDER BY created_at DESC LIMIT 1
      `).get(session.id, letterId);

      followupScheduler.scheduleFollowups({
        db,
        session,
        application: activeApp || null,
        letterId,
        carrierId,
        sessionStartDateStr: session.start_date,
        loadDateStr: date,
      })
      // Якщо заявки ще нема — followups запланються коли студент її створить
      // (можна додати окремо в POST /applications, але поки що тільки тут)
    } catch (e) {
      console.error('scheduleFollowups error:', e.message);
    }

    // Плануємо інциденти рейсу — ланцюжок подій від завантаження до доставки
    try {
      const chatForCarrier = db.prepare('SELECT id FROM carrier_chats WHERE session_id=? AND carrier_id=?')
        .get(session.id, carrierId);
      const letterScenario = db.prepare('SELECT scenario_id, dist_to_border, dist_after_border, border_name FROM letters WHERE id=?').get(letterId);
      // Перевіряємо чи вже не плановано інциденти для цього letter+carrier
      let alreadyPlanned = db.prepare(`
        SELECT COUNT(*) as cnt FROM incidents
        WHERE session_id=? AND letter_id=? AND state IN ('pending','triggered')
      `).get(session.id, letterId);

      // Якщо pending «завантаження» відкладене на день поза вікном симуляції (кривий рік дати) — перепланувати
      if (alreadyPlanned.cnt > 0) {
        const pendingLoad = db.prepare(`
          SELECT id, payload_json FROM incidents
          WHERE session_id=? AND letter_id=? AND type='loaded_ok' AND state='pending'
        `).get(session.id, letterId);
        if (pendingLoad) {
          let p = {}; try { p = JSON.parse(pendingLoad.payload_json || '{}'); } catch (e) {}
          if ((p.target_sim_day != null && p.target_sim_day > 10) ||
              (p.target_sim_hour_abs != null && p.target_sim_hour_abs > 12 * 10)) {
            db.prepare(`
              UPDATE incidents SET state='cancelled', fired_at=datetime('now')
              WHERE session_id=? AND letter_id=? AND state='pending'
            `).run(session.id, letterId);
            alreadyPlanned = { cnt: 0 };
            console.warn(`[incident-sched] cancelled stuck pending for letter=${letterId.slice(0,8)} (target_sim_day=${p.target_sim_day})`);
          }
        }
      }

      if (alreadyPlanned.cnt === 0 && chatForCarrier && letterScenario) {
        incidentScheduler.scheduleInitialIncidents({
          sessionId: session.id,
          studentId: req.user.id,
          letterId,
          applicationId: activeApp?.id || null,
          scenarioId: letterScenario.scenario_id,
          carrierChatId: chatForCarrier.id,
          loadDateDmy: date,
          distToBorder: letterScenario.dist_to_border,
          distAfterBorder: letterScenario.dist_after_border,
        });
      } else if (!chatForCarrier) {
        console.warn(`[incident-sched] skip: no carrier chat session=${session.id} carrier=${carrierId}`);
      } else if (!letterScenario) {
        console.warn(`[incident-sched] skip: letter not found ${letterId}`);
      }
    } catch (e) {
      console.error('scheduleInitialIncidents error:', e.message);
    }

    maybeScheduleDateMismatch(session, letterId);
  }

  res.json({
    verdict: 'approve',
    mismatches: mismatches || [],
    message: newMsg,
    approved: isApprove,
    letterId,
  });
});

// Рендер заявки як текст для варіанта 'text' / 'incomplete_text'
function renderApplicationAsText(d, missing){
  const isMissing = (field) => missing && missing.includes(field);
  const lines = [];
  lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  lines.push('ЗАЯВКА НА ПЕРЕВЕЗЕННЯ № ' + d.order_number);
  lines.push('Дата: ' + (d.order_date || ''));
  lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

  if (d.client) {
    lines.push('');
    lines.push('Замовник: ' + d.client.company);
    lines.push('Адреса: ' + d.client.address);
    if (d.client.vat_id) lines.push(d.client.vat_id);
    if (d.client.phone) lines.push('Тел.: ' + d.client.phone);
  }

  lines.push('');
  lines.push('━━ ТРАНСПОРТНИЙ ЗАСІБ ━━');
  lines.push('Тип ТЗ: ' + d.vehicle);

  lines.push('');
  lines.push('━━ ВАНТАЖ ━━');
  lines.push('Опис: ' + (d.cargo.description || '—'));
  if (d.cargo.weight_kg && !isMissing('weight')) lines.push('Вага: ' + d.cargo.weight_kg + ' кг');
  if (d.cargo.volume_m3 && !isMissing('pallets')) lines.push('Об\'єм: ' + d.cargo.volume_m3 + ' м³');
  if (d.cargo.pallets && !isMissing('pallets')) lines.push('Палет: ' + d.cargo.pallets + ' EPAL');

  lines.push('');
  lines.push('━━ ЗАВАНТАЖЕННЯ ━━');
  if (d.loading.date && !isMissing('load_date')) lines.push('Дата: ' + d.loading.date + (d.loading.time_window ? ', ' + d.loading.time_window : ''));
  lines.push('Адреса: ' + (d.loading.address || '—'));
  if (d.loading.contact_name) lines.push('Контакт: ' + d.loading.contact_name + (d.loading.contact_phone ? ', ' + d.loading.contact_phone : ''));

  lines.push('');
  lines.push('━━ МИТНИЦЯ ━━');
  if (d.customs_out) lines.push('Замитнення: ' + d.customs_out);
  if (d.customs_in) lines.push('Розмитнення: ' + d.customs_in);

  lines.push('');
  lines.push('━━ РОЗВАНТАЖЕННЯ ━━');
  lines.push('Адреса: ' + (d.unloading.address || '—'));
  if (d.unloading.contact_name) lines.push('Контакт: ' + d.unloading.contact_name + (d.unloading.contact_phone ? ', ' + d.unloading.contact_phone : ''));

  lines.push('');
  lines.push('━━ ФРАХТ ━━');
  if (d.freight.amount_eur) lines.push('Сума: €' + d.freight.amount_eur);
  if (d.freight.payment_terms) lines.push('Умови оплати: ' + d.freight.payment_terms);

  if (d.vehicle_data) {
    lines.push('');
    lines.push('━━ АВТО / ВОДІЙ ━━');
    lines.push('ТЗ: ' + d.vehicle_data.plate);
    lines.push('Водій: ' + d.vehicle_data.driver_name);
    lines.push('Тел.: ' + d.vehicle_data.driver_phone);
  }

  lines.push('');
  lines.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  return lines.join('\n');
}

// ─── APPLICATIONS (Заявки) ─────────────────────────────────────
// Студент сам створює заявки після підтверджень (або раніше — як чорновик).
// Винагорода = client_freight - carrier_freight, але 0 якщо немає підтверджень з обома.
// Валідація НЕ блокує збереження — лише записує warnings для резюме.

const appValidator = require('../utils/application-validator');

// Обчислюємо наступний номер заявки для студента
function getNextApplicationNumber(studentId){
  const year = new Date().getFullYear();
  const row = db.prepare('SELECT MAX(number_seq) as max_seq FROM applications WHERE student_id=? AND number_year=?')
    .get(studentId, year);
  const nextSeq = (row?.max_seq || 0) + 1;
  return { number_seq: nextSeq, number_year: year };
}

// GET /api/student/applications — список усіх заявок студента
// Деплой 24a баг 8: status тягнеться з order_progress.state (актуальний етап рейсу)
router.get('/applications', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const rows = db.prepare(`
    SELECT a.*, op.state AS op_state
    FROM applications a
    LEFT JOIN order_progress op ON op.session_id = a.session_id AND op.letter_id = a.letter_id
    WHERE a.session_id=? ORDER BY a.number_seq DESC
  `).all(session.id);

  // Мапа стану рейсу → відображуваний статус заявки
  const stateToStatus = {
    'new': 'new',
    'closed': 'new',
    'closed_changed': 'new',
    'loaded': 'in_transit',
    'at_border': 'in_transit',
    'pd_requested': 'in_transit',
    'pd_sent': 'in_transit',
    'at_customs_dst': 'in_transit',
    'at_unloading': 'in_transit',
    'unloaded': 'completed',
    'closed_completed': 'completed',
    'cancelled': 'cancelled',
    'cancelled_by_client': 'cancelled',
  };

  const result = rows.map(r => {
    // Якщо є стан рейсу — пріоритетніше нього
    const dynamicStatus = r.op_state ? (stateToStatus[r.op_state] || r.status) : r.status;
    return {
      ...r,
      status: dynamicStatus,
      validation_warnings: r.validation_warnings ? JSON.parse(r.validation_warnings) : [],
    };
  });
  res.json(result);
});

// GET /api/student/applications/:id — одна заявка
router.get('/applications/:id', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const row = db.prepare('SELECT * FROM applications WHERE id=? AND session_id=?').get(req.params.id, session.id);
  if (!row) return res.status(404).json({ error: 'not_found' });

  res.json({
    ...row,
    validation_warnings: row.validation_warnings ? JSON.parse(row.validation_warnings) : [],
  });
});

// POST /api/student/applications — створити заявку
router.post('/applications', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  if (session.status === 'stopped') return res.status(403).json({ error: 'session_stopped' });

  const body = req.body || {};

  // Базова валідація обов'язкових полів
  // R-поля з воркфлоу: Замовник, Перевізник, адреси завант./розв., вага,
  // тип вантажу, дата завант., тип ТЗ, номери, водій+тел, фрахти
  const required = {
    client_id: 'Замовник',
    carrier_id: 'Перевізник',
    load_address: 'Адреса завантаження',
    unload_address: 'Адреса розвантаження',
    cargo_description: 'Тип і характер вантажу',
    cargo_weight: 'Вага',
    load_date: 'Дата завантаження',
    vehicle_type: 'Тип ТЗ',
    truck_plate: '№ тягача',
    trailer_plate: '№ напівпричіпа',
    driver_name: 'Водій',
    driver_phone: 'Телефон водія',
    client_freight: 'Фрахт замовника',
    carrier_freight: 'Фрахт перевізника',
  };
  const missing = [];
  for (const [field, label] of Object.entries(required)) {
    const val = body[field];
    if (val === undefined || val === null || val === '') missing.push(label);
  }
  if (missing.length > 0) {
    return res.status(400).json({
      error: 'missing_required',
      message: `Обов'язкові поля не заповнені: ${missing.join(', ')}`,
      missing,
    });
  }

  // Завантажуємо контекст для валідації (letter, order_progress)
  let letter = null, client = null, carrier = null, orderProgress = null;
  if (body.letter_id) {
    letter = db.prepare('SELECT * FROM letters WHERE id=?').get(body.letter_id);
    orderProgress = db.prepare('SELECT * FROM order_progress WHERE session_id=? AND letter_id=?')
      .get(session.id, body.letter_id);
  }
  if (body.client_id) {
    client = db.prepare('SELECT * FROM clients WHERE id=?').get(body.client_id);
  }
  if (body.carrier_id) {
    carrier = db.prepare('SELECT * FROM carriers WHERE id=?').get(body.carrier_id);
  }

  // Якщо letter_id не передано — пробуємо знайти letter за client_id
  // у поточному assignment студента
  if (!letter && body.client_id) {
    const assignment = session.assignment_id
      ? db.prepare('SELECT letter_ids FROM assignments WHERE id=?').get(session.assignment_id)
      : null;
    if (assignment?.letter_ids) {
      let letterIds = [];
      try { letterIds = JSON.parse(assignment.letter_ids); } catch(e){}
      if (letterIds.length > 0) {
        // Створюємо placeholder list для IN
        const placeholders = letterIds.map(() => '?').join(',');
        letter = db.prepare(
          `SELECT * FROM letters WHERE id IN (${placeholders}) AND client_id = ? LIMIT 1`
        ).get(...letterIds, body.client_id);
        if (letter) {
          orderProgress = db.prepare('SELECT * FROM order_progress WHERE session_id=? AND letter_id=?')
            .get(session.id, letter.id);
        }
      }
    }
  }

  // Запускаємо валідацію
  const warnings = appValidator.validateApplication({
    formData: body, orderProgress, letter, client, carrier,
  });

  // Обчислюємо винагороду
  const reward = appValidator.computeReward({ formData: body, orderProgress });

  // Генеруємо номер
  const { number_seq, number_year } = getNextApplicationNumber(req.user.id);

  // Зберігаємо
  const id = uuidv4();
  db.prepare(`INSERT INTO applications (
    id, session_id, student_id, number_seq, number_year,
    letter_id, client_id, carrier_id,
    load_address, customs_out, customs_in, unload_address, border_crossing,
    cargo_description, cargo_weight, cargo_volume, adr_class,
    load_date, unload_date,
    vehicle_type, vehicle_requirements,
    truck_plate, trailer_plate, driver_name, driver_phone,
    client_freight, carrier_freight, reward,
    additional_info, status, validation_warnings
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'new',?)`).run(
    id, session.id, req.user.id, number_seq, number_year,
    letter?.id || null, body.client_id || null, body.carrier_id || null,
    body.load_address || null, body.customs_out || null, body.customs_in || null,
    body.unload_address || null, body.border_crossing || null,
    body.cargo_description || null, parseFloat(body.cargo_weight) || null,
    parseFloat(body.cargo_volume) || null, body.adr_class || null,
    body.load_date || null, body.unload_date || null,
    body.vehicle_type || null, body.vehicle_requirements || null,
    body.truck_plate || null, body.trailer_plate || null,
    body.driver_name || null, body.driver_phone || null,
    parseFloat(body.client_freight) || null,
    parseFloat(body.carrier_freight) || null,
    reward,
    body.additional_info || null,
    JSON.stringify(warnings),
  );

  // Якщо угода з обома вже закрита — плануємо followups одразу
  // (інакше followups плануються при confirm-carrier)
  if (orderProgress && orderProgress.client_agreed_at && orderProgress.carrier_agreed_at && body.carrier_id) {
    try {
      const justCreated = db.prepare('SELECT * FROM applications WHERE id=?').get(id);
      followupScheduler.scheduleFollowups({
        db,
        session,
        application: justCreated,
        letterId: body.letter_id || letter?.id,
        carrierId: body.carrier_id,
        sessionStartDateStr: session.start_date,
        loadDateStr: body.load_date,
      });
    } catch(e) {
      console.error('scheduleFollowups error on create:', e.message);
    }
  }

  res.json({
    id,
    number_seq,
    number_year,
    number_display: `${String(number_seq).padStart(4,'0')}/${number_year}`,
    reward,
    warnings,
    status: 'new',
  });
});

// PATCH /api/student/applications/:id — редагувати заявку
router.patch('/applications/:id', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  if (session.status === 'stopped') return res.status(403).json({ error: 'session_stopped' });

  const existing = db.prepare('SELECT * FROM applications WHERE id=? AND session_id=?')
    .get(req.params.id, session.id);
  if (!existing) return res.status(404).json({ error: 'not_found' });

  // Не дозволяємо редагувати завершені заявки
  if (existing.status === 'completed') {
    return res.status(400).json({ error: 'cannot_edit', message: 'Заявку вже виконано, редагування неможливе.' });
  }

  const body = req.body || {};

  // Базова валідація (як у create)
  const required = {
    client_id: 'Замовник',
    carrier_id: 'Перевізник',
    load_address: 'Адреса завантаження',
    unload_address: 'Адреса розвантаження',
    cargo_description: 'Тип і характер вантажу',
    cargo_weight: 'Вага',
    load_date: 'Дата завантаження',
    vehicle_type: 'Тип ТЗ',
    truck_plate: '№ тягача',
    trailer_plate: '№ напівпричіпа',
    driver_name: 'Водій',
    driver_phone: 'Телефон водія',
    client_freight: 'Фрахт замовника',
    carrier_freight: 'Фрахт перевізника',
  };
  const missing = [];
  for (const [field, label] of Object.entries(required)) {
    const val = body[field];
    if (val === undefined || val === null || val === '') missing.push(label);
  }
  if (missing.length > 0) {
    return res.status(400).json({
      error: 'missing_required',
      message: `Обов'язкові поля не заповнені: ${missing.join(', ')}`,
      missing,
    });
  }

  // Контекст для валідації
  let letter = null, client = null, carrier = null, orderProgress = null;
  const letterId = body.letter_id || existing.letter_id;
  if (letterId) {
    letter = db.prepare('SELECT * FROM letters WHERE id=?').get(letterId);
    orderProgress = db.prepare('SELECT * FROM order_progress WHERE session_id=? AND letter_id=?')
      .get(session.id, letterId);
  }
  if (body.client_id) client = db.prepare('SELECT * FROM clients WHERE id=?').get(body.client_id);
  if (body.carrier_id) {
    carrier = db.prepare('SELECT id, name FROM carriers WHERE id=?').get(body.carrier_id);
    if (!carrier) {
      return res.status(400).json({
        error: 'invalid_carrier',
        message: 'Оберіть перевізника зі списку (клік по підказці)',
      });
    }
  }

  // Якщо немає letter — пробуємо знайти за client_id у поточному assignment
  if (!letter && body.client_id) {
    const assignment = session.assignment_id
      ? db.prepare('SELECT letter_ids FROM assignments WHERE id=?').get(session.assignment_id)
      : null;
    if (assignment?.letter_ids) {
      let letterIds = [];
      try { letterIds = JSON.parse(assignment.letter_ids); } catch(e){}
      if (letterIds.length > 0) {
        const placeholders = letterIds.map(() => '?').join(',');
        letter = db.prepare(
          `SELECT * FROM letters WHERE id IN (${placeholders}) AND client_id = ? LIMIT 1`
        ).get(...letterIds, body.client_id);
        if (letter) {
          orderProgress = db.prepare('SELECT * FROM order_progress WHERE session_id=? AND letter_id=?')
            .get(session.id, letter.id);
        }
      }
    }
  }

  const warnings = appValidator.validateApplication({
    formData: body, orderProgress, letter, client, carrier,
  });

  const reward = appValidator.computeReward({ formData: body, orderProgress });

  db.prepare(`UPDATE applications SET
    letter_id=?, client_id=?, carrier_id=?,
    load_address=?, customs_out=?, customs_in=?, unload_address=?, border_crossing=?,
    cargo_description=?, cargo_weight=?, cargo_volume=?, adr_class=?,
    load_date=?, unload_date=?,
    vehicle_type=?, vehicle_requirements=?,
    truck_plate=?, trailer_plate=?, driver_name=?, driver_phone=?,
    client_freight=?, carrier_freight=?, reward=?,
    additional_info=?, validation_warnings=?,
    updated_at=datetime('now')
    WHERE id=?`).run(
    letter?.id || null, body.client_id || null, body.carrier_id || null,
    body.load_address || null, body.customs_out || null, body.customs_in || null,
    body.unload_address || null, body.border_crossing || null,
    body.cargo_description || null, parseFloat(body.cargo_weight) || null,
    parseFloat(body.cargo_volume) || null, body.adr_class || null,
    body.load_date || null, body.unload_date || null,
    body.vehicle_type || null, body.vehicle_requirements || null,
    body.truck_plate || null, body.trailer_plate || null,
    body.driver_name || null, body.driver_phone || null,
    parseFloat(body.client_freight) || null,
    parseFloat(body.carrier_freight) || null,
    reward,
    body.additional_info || null,
    JSON.stringify(warnings),
    req.params.id,
  );

  res.json({
    id: req.params.id,
    reward,
    warnings,
    updated: true,
  });
});

// GET /api/student/clients — список замовників (тих хто надсилав листи цьому студенту)
router.get('/clients', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  // Беремо замовників ТІЛЬКИ з листів поточного assignment студента
  // (а не всіх assignments — інакше після рестарту бачив би старих)
  if (!session.assignment_id) return res.json([]);
  const assignment = db.prepare('SELECT letter_ids FROM assignments WHERE id=?')
    .get(session.assignment_id);
  if (!assignment?.letter_ids) return res.json([]);

  let letterIds = [];
  try { letterIds = JSON.parse(assignment.letter_ids); } catch(e){}
  if (letterIds.length === 0) return res.json([]);

  const placeholders = letterIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT DISTINCT c.id, c.company, c.person
    FROM clients c
    INNER JOIN letters l ON l.client_id = c.id
    WHERE l.id IN (${placeholders})
    ORDER BY c.company
  `).all(...letterIds);
  res.json(rows);
});

// GET /api/student/all-carriers — повний список перевізників (для dropdown заявки)
router.get('/all-carriers', STU, (req, res) => {
  const rows = db.prepare(`
    SELECT id, name, person, phone FROM carriers
    WHERE active=1 AND COALESCE(for_exchange,0)=0
    ORDER BY name
  `).all();
  res.json(rows);
});

// GET /api/student/carriers/search?q=... — пошук для автокомпліту
// УВАГА: SQLite LOWER() і COLLATE NOCASE працюють тільки з ASCII.
// Для кирилиці нормалізуємо в Node.js (toLowerCase() українська працює коректно).
router.get('/carriers/search', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const q = (req.query.q || '').trim().toLowerCase();
  if (q.length < 2) return res.json([]);

  // Беремо всіх активних довідникових + біржових з якими є чат у цій сесії
  // (Деплой 24a, баг 3: біржовий доступний для заявки після підтвердження угоди)
  const all = db.prepare(`
    SELECT c.id, c.name, c.person, c.phone,
           COALESCE(c.for_exchange,0) AS from_exchange,
           CASE WHEN EXISTS(
             SELECT 1 FROM carrier_chats cc
             WHERE cc.session_id = ? AND cc.carrier_id = c.id
           ) THEN 1 ELSE 0 END AS had_chat
    FROM carriers c
    WHERE c.active=1 AND (
      COALESCE(c.for_exchange,0) = 0
      OR EXISTS(SELECT 1 FROM carrier_chats cc2 WHERE cc2.session_id=? AND cc2.carrier_id=c.id)
    )
  `).all(session.id, session.id);

  // Фільтр у Node.js — коректно з кирилицею
  const filtered = all.filter(c => {
    const name = (c.name || '').toLowerCase();
    const person = (c.person || '').toLowerCase();
    return name.includes(q) || person.includes(q);
  });

  // Сортуємо: спочатку ті з ким уже спілкувались, потім за алфавітом
  filtered.sort((a, b) => {
    if (a.had_chat !== b.had_chat) return b.had_chat - a.had_chat;
    return (a.name || '').localeCompare(b.name || '', 'uk');
  });

  res.json(filtered.slice(0, 20));
});

// ─── НАДСИЛАННЯ ЗАЯВКИ ПЕРЕВІЗНИКУ ────────────────────────────
// POST /api/student/applications/:id/send-to-carrier
// Body: { carrier_id }

router.post('/applications/:id/send-to-carrier', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  if (session.status === 'stopped') return res.status(403).json({ error: 'session_stopped' });

  const appId = req.params.id;
  const targetCarrierId = req.body?.carrier_id;

  if (!targetCarrierId) {
    return res.status(400).json({ error: 'carrier_required', message: 'Оберіть перевізника зі списку' });
  }

  // Завантажуємо заявку
  const app = db.prepare('SELECT * FROM applications WHERE id=? AND session_id=?')
    .get(appId, session.id);
  if (!app) return res.status(404).json({ error: 'application_not_found' });

  // Перевіряємо: угода має бути підтверджена з обома сторонами
  // (це означає що order_progress має client_agreed_at AND carrier_agreed_at)
  if (app.letter_id) {
    const op = db.prepare('SELECT * FROM order_progress WHERE session_id=? AND letter_id=?')
      .get(session.id, app.letter_id);
    if (!op || !op.client_agreed_at || !op.carrier_agreed_at) {
      return res.status(400).json({
        error: 'deal_not_closed',
        message: 'Не можна надіслати заявку: спочатку підтвердіть угоду з замовником і перевізником.',
      });
    }
  }

  // Перевіряємо перевізника
  const carrier = db.prepare('SELECT * FROM carriers WHERE id=?').get(targetCarrierId);
  if (!carrier) return res.status(404).json({ error: 'carrier_not_found' });

  const now = new Date().toISOString();
  const msgId = uuidv4();

  // Збираємо дані заявки у структуру для вкладення
  let letter = null, client = null;
  if (app.letter_id) letter = db.prepare('SELECT * FROM letters WHERE id=?').get(app.letter_id);
  if (app.client_id) client = db.prepare('SELECT * FROM clients WHERE id=?').get(app.client_id);

  const attachment = {
    type: 'application_to_carrier',
    application_id: app.id,
    msg_id: msgId,
    data: {
      number_seq: app.number_seq,
      number_year: app.number_year,
      number_display: `${String(app.number_seq).padStart(4,'0')}/${app.number_year}`,
      created_date: now,
      // Сторони
      docaa: {
        company: 'Docaa LLC',
        address: 'м. Івано-Франківськ, вул. Української Дивізії 27',
        vat_id: 'ЄДРПОУ 37794411',
        phone: '+380 342 26 07 42',
      },
      carrier: {
        name: carrier.name,
        person: carrier.person,
        phone: carrier.phone,
      },
      // Маршрут
      load_address: app.load_address,
      customs_out: app.customs_out,
      border_crossing: app.border_crossing,
      unload_address: app.unload_address,
      customs_in: app.customs_in,
      // Вантаж
      cargo_description: app.cargo_description,
      cargo_weight: app.cargo_weight,
      cargo_volume: app.cargo_volume,
      adr_class: app.adr_class,
      // Дати
      load_date: app.load_date,
      unload_date: app.unload_date,
      // ТЗ
      vehicle_type: app.vehicle_type,
      vehicle_requirements: app.vehicle_requirements,
      truck_plate: app.truck_plate,
      trailer_plate: app.trailer_plate,
      driver_name: app.driver_name,
      driver_phone: app.driver_phone,
      // Фінанси (тільки фрахт перевізнику!)
      freight: app.carrier_freight,
      // Додатково
      additional_info: app.additional_info,
    },
  };

  // Додаємо повідомлення з вкладенням у carrier_chats
  const chat = db.prepare('SELECT * FROM carrier_chats WHERE session_id=? AND carrier_id=?')
    .get(session.id, targetCarrierId);

  // Системне-вихідне повідомлення (від студента)
  const outMsg = {
    id: msgId,
    role: 'student',
    text: `📋 Надіслав заявку №${String(app.number_seq).padStart(4,'0')}/${app.number_year}`,
    timestamp: now,
    attachment,
    isSystem: true, // ознака — не звичайне повідомлення
  };

  // ТИМЧАСОВА реакція перевізника (поки не маємо текстів від користувача)
  const tempReplies = [
    'Прийняв заявку. Виходимо в рейс.',
    'Все ок, бачу заявку. Чекаю завантаження.',
    'Прийняв, виходимо за маршрутом.',
    'Ок, прийнято. Деталі ще раз перевірю.',
  ];
  const replyMsg = {
    role: 'ai',
    text: tempReplies[Math.floor(Math.random() * tempReplies.length)],
    timestamp: new Date(Date.now() + 1000).toISOString(),
    read: false,
  };

  let messages = [];
  if (chat) {
    try { messages = JSON.parse(chat.messages || '[]'); } catch(e){}
  }
  messages.push(outMsg);
  messages.push(replyMsg);

  if (chat) {
    db.prepare("UPDATE carrier_chats SET messages=?, deal_status='confirmed', updated_at=datetime('now') WHERE id=?")
      .run(JSON.stringify(messages), chat.id);
  } else {
    db.prepare("INSERT INTO carrier_chats (id,session_id,carrier_id,messages,deal_status) VALUES (?,?,?,?,'confirmed')")
      .run(uuidv4(), session.id, targetCarrierId, JSON.stringify(messages));
  }

  // Оновлюємо applications
  db.prepare(`UPDATE applications SET
    sent_to_carrier_at=?, sent_to_carrier_id=?, sent_message_id=?,
    updated_at=datetime('now')
    WHERE id=?`)
    .run(now, targetCarrierId, msgId, app.id);

  // Скасовуємо всі попередні followups для цієї заявки / рейсу
  followupScheduler.cancelFollowups({ db, applicationId: app.id });
  if (app.letter_id && targetCarrierId) {
    followupScheduler.cancelFollowupsForDeal({
      db, sessionId: session.id, letterId: app.letter_id, carrierId: targetCarrierId,
    });
  }

  // Записуємо подію
  if (app.letter_id) {
    try {
      db.prepare('INSERT INTO order_events (id,session_id,letter_id,type,payload) VALUES (?,?,?,?,?)')
        .run(uuidv4(), session.id, app.letter_id, 'application_sent_to_carrier', JSON.stringify({
          application_id: app.id,
          carrier_id: targetCarrierId,
          carrier_name: carrier.name,
        }));
    } catch(e){}

    // Деплой 24a Баг 1: якщо заявка надіслана після дати завантаження — фіксуємо
    // пізнє оформлення в резюме (-1)
    try {
      const letter = db.prepare('SELECT load_day_offset FROM letters WHERE id=?').get(app.letter_id);
      const op = db.prepare('SELECT state, loaded_at FROM order_progress WHERE session_id=? AND letter_id=?')
        .get(session.id, app.letter_id);
      // Якщо стан вже loaded або далі — це пізнє надсилання
      const isLateState = op && ['loaded','at_border','pd_requested','pd_sent','at_customs_dst','at_unloading','unloaded','closed_completed'].includes(op.state);
      if (isLateState) {
        incidentScheduler.addResumePoint({
          sessionId: session.id, studentId: req.user.id, letterId: app.letter_id,
          type: 'order_late', impact: -1,
          context: { sent_after_state: op.state, note: 'Заявку оформлено постфактум' },
        });
      }
    } catch(e) { console.error('order_late resume:', e.message); }

    // Якщо інциденти ще не заплановані (студент надіслав заявку без confirm-carrier) — плануємо зараз
    try {
      const alreadyPlanned = db.prepare(`
        SELECT COUNT(*) as cnt FROM incidents
        WHERE session_id=? AND letter_id=? AND state IN ('pending','triggered')
      `).get(session.id, app.letter_id);
      if ((alreadyPlanned?.cnt || 0) === 0) {
        const chatForCarrier = db.prepare('SELECT id FROM carrier_chats WHERE session_id=? AND carrier_id=?')
          .get(session.id, targetCarrierId);
        const letterScenario = db.prepare('SELECT scenario_id, dist_to_border, dist_after_border FROM letters WHERE id=?').get(app.letter_id);
        const op = db.prepare('SELECT carrier_agreed_date FROM order_progress WHERE session_id=? AND letter_id=?')
          .get(session.id, app.letter_id);
        if (chatForCarrier && letterScenario) {
          incidentScheduler.scheduleInitialIncidents({
            sessionId: session.id,
            studentId: req.user.id,
            letterId: app.letter_id,
            applicationId: app.id,
            scenarioId: letterScenario.scenario_id,
            carrierChatId: chatForCarrier.id,
            loadDateDmy: app.load_date || op?.carrier_agreed_date || null,
            distToBorder: letterScenario.dist_to_border,
            distAfterBorder: letterScenario.dist_after_border,
          });
        }
      }
    } catch (e) { console.error('scheduleInitialIncidents on send-app:', e.message); }

    // Деплой 24a Баг 1: скасовуємо реактивне нагадування про заявку
    // (carrier_asks_where_address) бо студент вже надіслав
    try {
      db.prepare(`
        UPDATE incidents SET state='cancelled', fired_at=datetime('now')
        WHERE session_id=? AND letter_id=? AND type='carrier_asks_where_address' AND state='pending'
      `).run(session.id, app.letter_id);
    } catch(e) {}
  }

  res.json({
    sent: true,
    msg_id: msgId,
    carrier_id: targetCarrierId,
    carrier_name: carrier.name,
    reply: replyMsg,
  });
});

// Хук — при підтвердженні угоди з перевізником ПЛАНУЄМО followups
// Це викликається з confirm-carrier endpoint. Знаходимо його і додаємо виклик.
// (зроблено нижче через wrapping middleware)

// ── ТОРГ ПРОСТОЯМИ ──────────────────────────────────────────
// Студент клікає кнопку у модалці "Простої" або у чаті з перевізником

// GET /api/student/orders/:letterId/simple-status
// Перевіряє чи є активний інцидент простою для рейсу
router.get('/orders/:letterId/simple-status', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  const incident = incidentScheduler.findActiveSimpleIncident({
    sessionId: session.id,
    letterId: req.params.letterId,
  });
  if (!incident) return res.json({ active: false });
  res.json({
    active: true,
    incident_id: incident.id,
    type: incident.type,
    round: incident.negotiation_round || 0,
    demand_amount: incident.demand_amount || 50,
    client_decision: incident.client_decision,
    should_open_modal: incidentScheduler.shouldAutoOpenSimpleModal({
      sessionId: session.id,
      letterId: req.params.letterId,
    }),
  });
});

// POST /api/student/orders/:letterId/simple-negotiate-carrier
// Студент тисне на перевізника: try_drop (відмовити) або try_lower (зменшити)
router.post('/orders/:letterId/simple-negotiate-carrier', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  const { action } = req.body;
  if (!['try_drop', 'try_lower'].includes(action)) {
    return res.status(400).json({ error: 'invalid_action' });
  }
  const result = incidentScheduler.studentNegotiateCarrier({
    sessionId: session.id,
    letterId: req.params.letterId,
    action,
  });
  res.json(result);
});

// POST /api/student/orders/:letterId/simple-negotiate-client
// Студент звертається до замовника з проханням оплатити простій
router.post('/orders/:letterId/simple-negotiate-client', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  const { amount } = req.body;
  const result = incidentScheduler.studentNegotiateClient({
    sessionId: session.id,
    letterId: req.params.letterId,
    amount: parseFloat(amount) || 50,
  });
  res.json(result);
});

// POST /api/student/orders/:letterId/simple-resolve
// Студент приймає рішення: student_pays / client_pays / carrier_dropped
router.post('/orders/:letterId/simple-resolve', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  const { decision, amount } = req.body;
  if (!['student_pays', 'client_pays', 'carrier_dropped'].includes(decision)) {
    return res.status(400).json({ error: 'invalid_decision' });
  }
  const result = incidentScheduler.studentResolveSimple({
    sessionId: session.id,
    letterId: req.params.letterId,
    decision,
    amount: parseFloat(amount) || 0,
  });
  if (result.ok) {
    try { sessionProfit.recomputeAndStore(session.id); } catch (e) {}
  }
  res.json(result);
});

// POST /api/student/orders/:letterId/submit-certificate
// Студент згенерував і "надсилає" довідку про транспортні витрати замовнику.
// Перевіряємо чи рейс EXW і чи у тексті є згадка про навантажувальні роботи.
router.post('/orders/:letterId/submit-certificate', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  const { notes, before, after, fee } = req.body;

  const letter = db.prepare('SELECT scenario_id, body FROM letters WHERE id=?').get(req.params.letterId);
  if (!letter) return res.status(404).json({ error: 'Letter not found' });

  // Чи це EXW сценарій?
  const isEXW = letter.scenario_id === 8 || (letter.body || '').toLowerCase().includes('exw');
  // Чи у нотатках є згадка про навантажувальні роботи?
  const notesText = (notes || '').toLowerCase();
  const hasLoadingNote = notesText.includes('навантаж') || notesText.includes('завантаж') || notesText.includes('exw');

  const result = incidentScheduler.handleCertificateSubmission({
    sessionId: session.id,
    studentId: req.user.id,
    letterId: req.params.letterId,
    notes: notes || '',
    isEXW,
    hasLoadingNote,
  });

  res.json(result);
});

// Варіант 2: PATCH /api/student/chats/:carrierId/lock — закріпити рейс за чатом
// (внутрішнє, студент не бачить; для правильних цін/деталей). Закріплення ≠ угода.
router.patch('/chats/:carrierId/lock', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  const { letter_id } = req.body || {};
  try {
    const chat = db.prepare('SELECT id FROM carrier_chats WHERE session_id=? AND carrier_id=?')
      .get(session.id, req.params.carrierId);
    if (chat) {
      db.prepare('UPDATE carrier_chats SET locked_letter_id=? WHERE id=?').run(letter_id || null, chat.id);
    } else {
      db.prepare("INSERT INTO carrier_chats (id,session_id,carrier_id,messages,deal_status,locked_letter_id) VALUES (?,?,?,'[]','talk',?)")
        .run(uuidv4(), session.id, req.params.carrierId, letter_id || null);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'lock_failed' }); }
});

// B: PATCH /api/student/orders/:letterId/nego — зберегти стан торгу
// (поточна ставка перевізника/замовника), щоб reload не скидав торг.
router.patch('/orders/:letterId/nego', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  const { carrier_nego_offer, client_nego_offer, carrier_id, rate_basis_agreed } = req.body || {};
  try {
    if (client_nego_offer != null) {
      const v = validateNegoOffer(req.params.letterId, client_nego_offer, 'client');
      if (!v.ok) return res.status(400).json(v);
    }
    if (carrier_nego_offer != null) {
      const v = validateNegoOffer(req.params.letterId, carrier_nego_offer, 'carrier');
      if (!v.ok) return res.status(400).json(v);
    }
    const op = db.prepare('SELECT id FROM order_progress WHERE session_id=? AND letter_id=?')
      .get(session.id, req.params.letterId);
    if (op) {
      if (client_nego_offer != null)
        db.prepare('UPDATE order_progress SET client_nego_offer=? WHERE id=?').run(client_nego_offer, op.id);
      if (rate_basis_agreed != null) {
        const { normalizeRateBasis } = require('../utils/spravka-utils');
        const rb = normalizeRateBasis(rate_basis_agreed);
        try {
          db.prepare('UPDATE order_progress SET rate_basis_agreed=? WHERE id=?').run(rb, op.id);
        } catch (e) { /* колонка з'явиться після migrate-v31 */ }
      }
    }
    // ставка перевізника — в carrier_chats цього перевізника
    if (carrier_id != null && carrier_nego_offer != null) {
      db.prepare('UPDATE carrier_chats SET nego_offer=? WHERE session_id=? AND carrier_id=?')
        .run(carrier_nego_offer, session.id, carrier_id);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'nego_save_failed' }); }
});

// GET /api/student/orders/:letterId/trip-state
// Повертає поточний стан рейсу (для cross-context в AI промптах)
router.get('/orders/:letterId/trip-state', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const op = db.prepare(`
    SELECT state, loaded_at, at_border_at, at_customs_at, delivered_at,
           pd_requested_at, pd_sent_at, simple_paid_by_student, simple_paid_by_client
    FROM order_progress WHERE session_id=? AND letter_id=?
  `).get(session.id, req.params.letterId);

  if (!op) return res.json({ state: 'new' });

  // Чи є активний інцидент простою?
  const simple = db.prepare(`
    SELECT type, demand_amount, negotiation_round, client_decision
    FROM incidents
    WHERE session_id=? AND letter_id=? AND state='triggered'
    AND type IN ('carrier_simple_demand','carrier_customs_simple_demand',
                 'carrier_simple_demand_round2','carrier_simple_demand_firm')
    ORDER BY scheduled_at DESC LIMIT 1
  `).get(session.id, req.params.letterId);

  let cargoDocsVerdict = null;
  try {
    const pack = cargoDocs.latestPack(session.id, req.params.letterId);
    cargoDocsVerdict = pack?.client_verdict || null;
  } catch (e) {}

  res.json({
    state: op.state || 'new',
    loaded_at: op.loaded_at,
    at_border_at: op.at_border_at,
    at_customs_at: op.at_customs_at,
    delivered_at: op.delivered_at,
    cancelled: op.state === 'cancelled_by_client',
    simple_demand_active: !!simple,
    simple_demand_amount: simple?.demand_amount || 0,
    simple_paid_by_student: op.simple_paid_by_student || 0,
    cargo_docs_verdict: cargoDocsVerdict,
  });
});

// POST /api/student/orders/:letterId/cancel-trip
// Студент повідомляє перевізника що замовник скасував рейс
// (викликається з пошти коли студент бачить лист про скасування)
router.post('/orders/:letterId/cancel-trip', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const result = incidentScheduler.studentCancelTrip({
    sessionId: session.id,
    studentId: req.user.id,
    letterId: req.params.letterId,
  });
  res.json(result);
});

// GET /api/student/resume — резюме студента (для UI у симуляторі)
router.get('/resume', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const points = db.prepare(`
    SELECT rp.id, rp.type, rp.impact, rp.context_json, rp.letter_id, rp.created_at,
           l.subject, l.scenario_id
    FROM resume_points rp
    LEFT JOIN letters l ON l.id = rp.letter_id
    WHERE rp.session_id=?
    ORDER BY rp.created_at DESC
  `).all(session.id);

  // Розбираємо JSON
  const enriched = points.map(p => ({
    id: p.id,
    type: p.type,
    impact: p.impact,
    context: (() => { try { return JSON.parse(p.context_json || '{}'); } catch (e) { return {}; } })(),
    letter_id: p.letter_id,
    letter_subject: p.subject,
    scenario_id: p.scenario_id,
    created_at: p.created_at,
  }));

  // Агрегати
  const totalScore = enriched.reduce((s, p) => s + p.impact, 0);

  // По рейсах
  const byLetter = {};
  for (const p of enriched) {
    if (!p.letter_id) continue;
    if (!byLetter[p.letter_id]) {
      byLetter[p.letter_id] = {
        letter_id: p.letter_id,
        letter_subject: p.letter_subject,
        scenario_id: p.scenario_id,
        score: 0,
        points: [],
      };
    }
    byLetter[p.letter_id].score += p.impact;
    byLetter[p.letter_id].points.push(p);
  }

  const profitBlock = sessionProfit.computeSessionProfit(session.id);

  res.json({
    total_score: totalScore,
    total_points: enriched.length,
    profit: {
      revenue: profitBlock.revenue,
      carrier_paid: profitBlock.carrier_paid,
      simples_paid_self: profitBlock.simples_self,
      simples_paid_by_client: profitBlock.simples_client,
      charges_total: profitBlock.charges_total,
      net: profitBlock.net,
    },
    by_letter: Object.values(byLetter),
    points: enriched,
  });
});

// GET /api/student/resume/analysis — AI-аналіз 6 параметрів (важкий запит до Claude)
router.get('/resume/analysis', STU, async (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const points = db.prepare(`
    SELECT type, impact, context_json FROM resume_points WHERE session_id=?
  `).all(session.id);

  // Підрахунок по типах
  const typeCounts = {};
  for (const p of points) {
    typeCounts[p.type] = (typeCounts[p.type] || 0) + 1;
  }

  // 6 параметрів рахуємо локально (без AI) — швидко і дешево
  // Кожен у діапазоні 0-100
  const tactfulness = Math.max(0, Math.min(100,
    50 +
    (typeCounts['informed_client_about_simple'] || 0) * 10 +
    (typeCounts['informed_carrier_about_cancel'] || 0) * 10 -
    (typeCounts['cert_repeated_error_exw'] || 0) * 15
  ));

  const confidence = Math.max(0, Math.min(100,
    50 +
    (typeCounts['simple_avoided'] || 0) * 20 +
    (typeCounts['simple_compromise'] || 0) * 10 -
    (typeCounts['simple_paid_self'] || 0) * 10
  ));

  const initiative = Math.max(0, Math.min(100,
    40 +
    (typeCounts['pd_proactive'] || 0) * 20 +
    (typeCounts['pd_forwarded'] || 0) * 10 +
    (typeCounts['compared_sources'] || 0) * 15 +
    (typeCounts['used_exchange'] || 0) * 5 -
    (typeCounts['pd_not_forwarded'] || 0) * 15
  ));

  const creativity = Math.max(0, Math.min(100,
    50 +
    (typeCounts['simple_compromise'] || 0) * 15 +
    (typeCounts['simple_paid_by_client'] || 0) * 15
  ));

  const discipline = Math.max(0, Math.min(100,
    50 +
    (typeCounts['cert_submitted_exw_ok'] || 0) * 20 +
    (typeCounts['cert_resubmitted_exw_ok'] || 0) * 10 -
    (typeCounts['cert_submitted_exw_missing'] || 0) * 10 -
    (typeCounts['cert_repeated_error_exw'] || 0) * 25
  ));

  const profitBlock = sessionProfit.computeSessionProfit(session.id);
  const margin = profitBlock.net;
  // Мета — €1000 маржі
  const result = Math.max(0, Math.min(100, Math.round((margin / 1000) * 100)));

  res.json({
    metrics: {
      tactfulness: Math.round(tactfulness),
      confidence: Math.round(confidence),
      initiative: Math.round(initiative),
      creativity: Math.round(creativity),
      discipline: Math.round(discipline),
      result: Math.round(result),
    },
    margin,
    type_counts: typeCounts,
  });
});

// ── БІРЖА ВАНТАЖІВ (Деплой 21) ──────────────────────────────
// POST /api/student/exchange/post — студент розміщує вантаж на біржі.
// Сервер підбирає 1-4 біржових перевізники (for_exchange=1) за напрямком/типом,
// призначає ролі (ціна/питання) і ціни, повертає клієнту для показу відгуків.
router.post('/exchange/post', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const { route, vehicle_type, weight, volume, load_date, notes, cargo_id: existingCargoId } = req.body;
  if (!route) return res.status(400).json({ error: 'route_required' });

  const assignment = session.assignment_id
    ? db.prepare('SELECT letter_ids FROM assignments WHERE id=?').get(session.assignment_id)
    : null;
  let assignmentLetterIds = [];
  try { assignmentLetterIds = JSON.parse(assignment?.letter_ids || '[]'); } catch (e) {}

  const assignmentLetters = assignmentLetterIds
    .map(id => db.prepare('SELECT id, dirs, load_address, unload_address, freight_amount, carrier_range_min, carrier_range_max FROM letters WHERE id=?').get(id))
    .filter(Boolean);

  const picked = pickExchangeResponders(session, { route, vehicle_type, assignmentLetters });
  if (picked.error === 'route_no_match') {
    return res.status(400).json({
      error: 'route_no_match',
      message: 'Маршрут не збігається з жодним рейсом з ваших листів. Вкажіть міста завантаження та розвантаження (напр. Суми → Краків).',
    });
  }

  const resolvedLetterId = picked.resolvedLetterId;
  let cargoId = existingCargoId;
  let isReschedule = false;

  if (cargoId) {
    const row = db.prepare('SELECT id FROM cargo_board WHERE id=? AND session_id=? AND status=?')
      .get(cargoId, session.id, 'active');
    if (row) {
      isReschedule = true;
      db.prepare(`UPDATE cargo_board SET route=?, vehicle_type=?, weight=?, volume=?, load_date=?, notes=?, letter_id=? WHERE id=?`)
        .run(route, vehicle_type || 'Тент', weight || '', volume || '', load_date || '', notes || '', resolvedLetterId, cargoId);
    } else {
      cargoId = null;
    }
  }

  if (!cargoId) {
    cargoId = uuidv4();
    try {
      db.prepare(`
        INSERT INTO cargo_board (id, session_id, student_id, route, vehicle_type, weight, volume, load_date, notes, status, letter_id)
        VALUES (?,?,?,?,?,?,?,?,?,'active',?)
      `).run(cargoId, session.id, req.user.id, route, vehicle_type || 'Тент', weight || '', volume || '', load_date || '', notes || '', resolvedLetterId);
    } catch (e) {
      console.error('cargo_board insert:', e.message);
    }
  }

  const responders = picked.responders;
  if (responders.length === 0) {
    return res.json({ ok: true, cargo_id: cargoId, letter_id: resolvedLetterId || null, responders: [] });
  }

  if (!isReschedule) {
    try {
      incidentScheduler.addResumePoint({
        sessionId: session.id, studentId: req.user.id,
        letterId: resolvedLetterId || null,
        type: 'used_exchange', impact: 0,
        context: { route, responders: responders.length },
      });
    } catch (e) {}
  }

  res.json({ ok: true, cargo_id: cargoId, letter_id: resolvedLetterId || null, responders });
});

// №3: PATCH /api/student/exchange/:cargoId — оновлення полів біржового поста
// (інакше зміни — напр. вписав "т" до ваги — губились після reload).
router.patch('/exchange/:cargoId', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  const { vehicle_type, weight, volume, load_date, notes } = req.body || {};
  try {
    db.prepare(`UPDATE cargo_board SET
      vehicle_type=COALESCE(?,vehicle_type), weight=COALESCE(?,weight),
      volume=COALESCE(?,volume), load_date=COALESCE(?,load_date), notes=COALESCE(?,notes)
      WHERE id=? AND session_id=?`)
      .run(vehicle_type ?? null, weight ?? null, volume ?? null, load_date ?? null, notes ?? null,
           req.params.cargoId, session.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'update_failed' }); }
});

// №6: DELETE /api/student/exchange/:cargoId — видалення біржового поста.
// Раніше видалення було тільки локальним (фронт splice) → reload повертав пост із БД.
router.delete('/exchange/:cargoId', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  try {
    db.prepare('DELETE FROM cargo_board WHERE id=? AND session_id=?').run(req.params.cargoId, session.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'delete_failed' });
  }
});

// ─── ДОКУМЕНТИ (Деплой 23) ────────────────────────────────────
// Допоміжно: повна назва кордону зі скороченої (для перевірки введення)
const BORDER_FULL_NAMES = {
  'Ужгород': 'Ужгород',
  'Ягодин': 'Ягодин',
  'Шегині': 'Шегині',
  'Краківець': 'Краківець',
  'Рава-Руська': 'Рава-Руська',
  'Порубне': 'Порубне',
  'Дякове': 'Дякове',
  'Чоп': 'Чоп',
  'Грушів': 'Грушів',
  'Угринів': 'Угринів',
  'Устилуг': 'Устилуг',
  'Рені': 'Рені',
};

// POST /api/student/orders/:letterId/submit-spravka
// Студент створив довідку і надсилає замовнику. Сервер перевіряє:
// - Це імпорт (в UA)? Якщо ні → resume −1 (зробив непотрібну)
// - before + after + fee = freight_uah (точно)
// - before ±10% від розрахованого
// - after ±10% від розрахованого
// - EXW: notes має містити навантажувальні роботи
router.post('/orders/:letterId/submit-spravka', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const letterId = req.params.letterId;
  const { before, after, fee, rate_freight, rate_carrier, notes, freight_eur, carrier_freight_eur } = req.body || {};

  // Валідація
  const beforeUAH = parseFloat(before) || 0;
  const afterUAH = parseFloat(after) || 0;
  const feeUAH = parseFloat(fee) || 0;
  const rateFr = parseFloat(rate_freight) || 0;
  const rateC = parseFloat(rate_carrier) || 0;
  const freightEur = parseFloat(freight_eur) || 0;
  const carrierEur = parseFloat(carrier_freight_eur) || 0;

  if (!freightEur || !carrierEur || !rateFr || !rateC) {
    return res.status(400).json({ error: 'missing_amounts', message: 'Заповніть усі суми та курси' });
  }
  if (beforeUAH <= 0 || afterUAH <= 0 || feeUAH <= 0) {
    return res.status(400).json({ error: 'missing_rows', message: 'Заповніть розбивку (до кордону, після кордону, винагорода)' });
  }

  // Дані рейсу
  const letter = db.prepare('SELECT id, dirs, dist_to_border, dist_after_border, scenario_id, body, incoterms FROM letters WHERE id=?').get(letterId);
  if (!letter) return res.status(404).json({ error: 'letter_not_found' });
  let dirs = []; try { dirs = JSON.parse(letter.dirs || '[]'); } catch(e){}
  const isImport = dirs.length && dirs[dirs.length - 1] === 'UA';

  // Розрахунки (як ми обговорили)
  const freightUAH = freightEur * rateFr;
  const expectedFeeUAH = (freightEur - carrierEur) * rateFr;
  const totalKm = (letter.dist_to_border || 0) + (letter.dist_after_border || 0);
  const sumWithoutFee = freightUAH - expectedFeeUAH;
  const expectedPerKm = totalKm > 0 ? sumWithoutFee / totalKm : 0;
  const expectedBefore = expectedPerKm * (letter.dist_to_border || 0);
  const expectedAfter = freightUAH - expectedBefore - expectedFeeUAH;

  // Перевірки
  const enteredTotal = beforeUAH + afterUAH + feeUAH;
  const totalDiff = Math.abs(enteredTotal - freightUAH);
  const totalOk = totalDiff <= 1; // 1 грн допуск на округлення

  const beforePercent = expectedBefore > 0 ? Math.abs(beforeUAH - expectedBefore) / expectedBefore * 100 : 0;
  const afterPercent = expectedAfter > 0 ? Math.abs(afterUAH - expectedAfter) / expectedAfter * 100 : 0;
  const beforeOk = beforePercent <= 10;
  const afterOk = afterPercent <= 10;

  // EXW
  const isEXW = (letter.incoterms || '').toUpperCase().includes('EXW');
  const exwOk = !isEXW || /навантаж|EXW|exw/i.test(notes || '');

  const errors = [];
  if (!totalOk) errors.push(`Сума рядків (${enteredTotal.toFixed(2)}) не дорівнює фрахту замовника в грн (${freightUAH.toFixed(2)})`);
  if (!beforeOk) errors.push(`Сума до кордону відрізняється на ${beforePercent.toFixed(1)}% від очікуваної (понад 10%)`);
  if (!afterOk) errors.push(`Сума після кордону відрізняється на ${afterPercent.toFixed(1)}% від очікуваної (понад 10%)`);
  if (!exwOk) errors.push('Умови EXW — додайте у примітках рядок про навантажувальні роботи');

  const ok = errors.length === 0;

  // Зберігаємо у order_progress.spravka_json
  const spravkaData = {
    submitted_at: new Date().toISOString(),
    before: beforeUAH, after: afterUAH, fee: feeUAH,
    rate_freight: rateFr, rate_carrier: rateC,
    freight_eur: freightEur, carrier_freight_eur: carrierEur,
    notes: notes || '',
    is_import: isImport,
    is_exw: isEXW,
    ok,
    errors,
    expected: { before: expectedBefore, after: expectedAfter, fee: expectedFeeUAH },
  };
  try {
    db.prepare(`
      INSERT INTO order_progress (id, session_id, letter_id, state, spravka_json)
      VALUES (?,?,?,'closed',?)
      ON CONFLICT(session_id, letter_id) DO UPDATE SET spravka_json=excluded.spravka_json
    `).run(uuidv4(), session.id, letterId, JSON.stringify(spravkaData));
  } catch(e) {
    // Fallback якщо нема UNIQUE constraint
    const existing = db.prepare('SELECT id FROM order_progress WHERE session_id=? AND letter_id=?').get(session.id, letterId);
    if (existing) db.prepare('UPDATE order_progress SET spravka_json=? WHERE id=?').run(JSON.stringify(spravkaData), existing.id);
  }

  // Resume
  if (!isImport) {
    // Зробив для експорту — мінус
    incidentScheduler.addResumePoint({
      sessionId: session.id, studentId: req.user.id, letterId,
      type: 'spravka_for_export', impact: -1,
      context: { note: 'Довідка для експорту не потрібна' },
    });
  } else if (ok) {
    incidentScheduler.addResumePoint({
      sessionId: session.id, studentId: req.user.id, letterId,
      type: 'spravka_correct', impact: 2,
      context: { note: 'Довідка правильна' },
    });
  } else {
    incidentScheduler.addResumePoint({
      sessionId: session.id, studentId: req.user.id, letterId,
      type: 'spravka_errors', impact: -1,
      context: { errors },
    });
  }

  res.json({ ok, errors, expected_for_debug: spravkaData.expected });
});

// POST /api/student/orders/:letterId/submit-doc
// Універсальний endpoint для рахунку і акту: перевіряємо що студент дозаповнив пропуски
router.post('/orders/:letterId/submit-doc', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const letterId = req.params.letterId;
  const { doc_type, attempt, fields, expected } = req.body || {};
  // doc_type: 'rakhunok' | 'akt'
  // attempt: 1 або 2
  // fields: { truck_plate: '...', trailer_plate: '...', border: '...', doc_date: '...' }
  // expected: { ... } — те що очікуємо (передає клієнт зі своїх даних)

  if (!['rakhunok', 'akt'].includes(doc_type)) {
    return res.status(400).json({ error: 'bad_doc_type' });
  }

  // Нормалізатор для порівняння
  const norm = (s) => String(s || '').trim().replace(/\s+/g, '').toLowerCase();

  const errors = [];
  for (const key of Object.keys(expected || {})) {
    const got = norm(fields?.[key]);
    const exp = norm(expected[key]);
    if (exp && got !== exp) {
      errors.push(key);
    }
  }
  const ok = errors.length === 0;

  // Зберігаємо стан
  const col = doc_type === 'rakhunok' ? 'rakhunok_json' : 'akt_json';
  const data = {
    submitted_at: new Date().toISOString(),
    attempt: attempt || 1,
    fields,
    expected,
    ok,
    errors,
  };
  try {
    const existing = db.prepare('SELECT id, ' + col + ' as cur FROM order_progress WHERE session_id=? AND letter_id=?').get(session.id, letterId);
    if (existing) {
      db.prepare('UPDATE order_progress SET ' + col + '=? WHERE id=?').run(JSON.stringify(data), existing.id);
    } else {
      db.prepare(`INSERT INTO order_progress (id, session_id, letter_id, state, ${col}) VALUES (?,?,?,'closed',?)`)
        .run(uuidv4(), session.id, letterId, JSON.stringify(data));
    }
  } catch(e) { console.error('submit-doc:', e.message); }

  // Resume points за результатом
  if (ok && (attempt || 1) === 1) {
    incidentScheduler.addResumePoint({
      sessionId: session.id, studentId: req.user.id, letterId,
      type: `${doc_type}_passed_first`, impact: 2,
      context: { fields },
    });
  } else if (ok && attempt === 2) {
    incidentScheduler.addResumePoint({
      sessionId: session.id, studentId: req.user.id, letterId,
      type: `${doc_type}_passed_second`, impact: 0,
      context: { fields },
    });
  } else if (!ok && attempt === 2) {
    // Друга спроба теж не вдалась → −бал, повертаємо expected щоб клієнт показав правильні
    incidentScheduler.addResumePoint({
      sessionId: session.id, studentId: req.user.id, letterId,
      type: `${doc_type}_failed`, impact: -2,
      context: { errors, fields },
    });
    return res.json({ ok: false, errors, attempt: 2, give_up: true, correct: expected });
  }

  res.json({ ok, errors, attempt: attempt || 1 });
});

// ════════════════════════════════════════════════════════════════
// ДЕПЛОЙ 25c — документи v2: курси на заявку + єдиний флоу
// ════════════════════════════════════════════════════════════════

// POST /api/student/applications/:appId/rates — зберегти/оновити курси заявки
router.post('/applications/:appId/rates', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  const { rate_client, rate_carrier } = req.body || {};
  try {
    const app = db.prepare('SELECT id FROM applications WHERE id=? AND student_id=?').get(req.params.appId, req.user.id);
    if (!app) return res.status(404).json({ error: 'application_not_found' });
    db.prepare('UPDATE applications SET rate_client=?, rate_carrier=? WHERE id=?')
      .run(rate_client != null ? String(rate_client) : null, rate_carrier != null ? String(rate_carrier) : null, req.params.appId);
    res.json({ ok: true });
  } catch (e) {
    console.error('[rates] error:', e.message);
    res.status(500).json({ error: 'save_failed', detail: e.message });
  }
});

// Хелпер: випадкова затримка 1–20 сим-хв у реальних мс (1 сим-хв = 10 сек реальних)
function docCheckDelayMs() {
  const simMinutes = 1 + Math.floor(Math.random() * 20); // 1..20
  return simMinutes * 10 * 1000; // сек → мс
}

// POST /api/student/orders/:letterId/documents — згенерувати+зберегти+надіслати
// Єдиний флоу для 4 типів. НЕ повертає помилки одразу — перевірка через cron.
// body: { doc_type, application_id, carrier_id?, payload, html }
router.post('/orders/:letterId/documents', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const letterId = req.params.letterId;
  const { doc_type, application_id, carrier_id, payload, html } = req.body || {};
  if (!['application', 'spravka', 'rakhunok', 'akt'].includes(doc_type)) {
    return res.status(400).json({ error: 'bad_doc_type' });
  }

  try {
    // Версія: для spravka/rakhunok/akt — наступна по рейсу; application — завжди 1 (окремі записи)
    let version = 1;
    if (doc_type !== 'application') {
      const last = db.prepare(
        'SELECT MAX(version) as mx FROM order_documents WHERE session_id=? AND letter_id=? AND doc_type=?'
      ).get(session.id, letterId, doc_type);
      version = (last?.mx || 0) + 1;
    }

    const dueMs = docCheckDelayMs();
    const checkDueAt = new Date(Date.now() + dueMs).toISOString();
    const docId = uuidv4();

    db.prepare(`
      INSERT INTO order_documents
        (id, session_id, letter_id, application_id, doc_type, version, carrier_id, payload_json, html, status, check_due_at)
      VALUES (?,?,?,?,?,?,?,?,?, 'sent', ?)
    `).run(docId, session.id, letterId, application_id || null, doc_type, version,
           carrier_id || null, JSON.stringify(payload || {}), html || '', checkDueAt);

    res.json({ ok: true, doc_id: docId, version, status: 'sent', check_due_at: checkDueAt });
  } catch (e) {
    console.error('[documents] error:', e.message);
    res.status(500).json({ error: 'save_failed', detail: e.message });
  }
});

// GET /api/student/orders/:letterId/documents — список документів рейсу (для панелі)
router.get('/orders/:letterId/documents', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  try {
    const rows = db.prepare(`
      SELECT id, doc_type, version, carrier_id, status, errors_json, created_at, checked_at
      FROM order_documents
      WHERE session_id=? AND letter_id=?
      ORDER BY doc_type, version
    `).all(session.id, req.params.letterId);
    res.json(rows.map(r => ({ ...r, errors: safeParse(r.errors_json, []) })));
  } catch (e) {
    res.status(500).json({ error: 'list_failed', detail: e.message });
  }
});

// GET /api/student/documents/:docId — html однієї версії (перегляд/друк)
router.get('/documents/:docId', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  try {
    const doc = db.prepare(`
      SELECT id, doc_type, version, status, html, payload_json, errors_json, created_at, checked_at
      FROM order_documents WHERE id=? AND session_id=?
    `).get(req.params.docId, session.id);
    if (!doc) return res.status(404).json({ error: 'doc_not_found' });
    res.json({ ...doc, payload: safeParse(doc.payload_json, {}), errors: safeParse(doc.errors_json, []) });
  } catch (e) {
    res.status(500).json({ error: 'fetch_failed', detail: e.message });
  }
});

function safeParse(s, fallback) { try { return JSON.parse(s); } catch (e) { return fallback; } }

// ── Деплой 24b: штрафи/списання ──────────────────────────────
// GET /api/student/charges — всі списання сесії (для ⚠ на заявках і модалки)
router.get('/charges', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  try {
    const rows = db.prepare(`
      SELECT id, letter_id, type, amount, reason, carrier_name, acknowledged, created_at
      FROM order_charges WHERE session_id=? ORDER BY created_at DESC
    `).all(session.id);
    res.json(rows);
  } catch (e) { res.json([]); } // таблиці ще нема — порожньо
});

// POST /api/student/charges/:chargeId/ack — модалка "ОК" натиснута
router.post('/charges/:chargeId/ack', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });
  try {
    db.prepare('UPDATE order_charges SET acknowledged=1 WHERE id=? AND session_id=?')
      .run(req.params.chargeId, session.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'ack_failed' }); }
});

// GET /api/student/orders/:letterId/doc-context
// Повертає всі дані потрібні для генерації документів по рейсу:
// реквізити замовника, перевізника, фрахти, кордон (з заявки), відстані
router.get('/orders/:letterId/doc-context', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'No session' });

  const letterId = req.params.letterId;
  const letter = db.prepare(`
    SELECT id, subject, from_name, company, country, dirs,
           dist_to_border, dist_after_border, border_name, incoterms,
           client_address, client_iban, client_bank, client_edrpou,
           client_director, client_contract_no, freight_amount
    FROM letters WHERE id=?
  `).get(letterId);
  if (!letter) return res.status(404).json({ error: 'letter_not_found' });

  // Заявка — кордон і дати для довідки
  const app = db.prepare(`
    SELECT border_crossing, load_date, unload_date FROM applications
    WHERE session_id=? AND letter_id=? ORDER BY updated_at DESC LIMIT 1
  `).get(session.id, letterId);

  // Перевізник з угоди
  let op;
  try {
    op = db.prepare('SELECT carrier_id, client_freight, client_agreed_price, carrier_freight, carrier_plate, vehicle_data, rate_basis_agreed FROM order_progress WHERE session_id=? AND letter_id=?').get(session.id, letterId);
  } catch (e) {
    op = db.prepare('SELECT carrier_id, client_freight, client_agreed_price, carrier_freight, carrier_plate, vehicle_data FROM order_progress WHERE session_id=? AND letter_id=?').get(session.id, letterId);
  }
  let carrier = null;
  if (op?.carrier_id) {
    carrier = db.prepare('SELECT id, name, person, phone, nationality, edrpou, address FROM carriers WHERE id=?').get(op.carrier_id);
  }
  // Номери авто: з vehicle_data (JSON), fallback на carrier_plate. Клієнт добере з application_data.
  let chat = {};
  try { chat = (op && op.vehicle_data) ? JSON.parse(op.vehicle_data) : {}; } catch (e) { chat = {}; }
  if (!chat.plate_truck && op && op.carrier_plate) chat.plate_truck = op.carrier_plate;

  let dirs = []; try { dirs = JSON.parse(letter.dirs || '[]'); } catch(e){}

  // Деплой 25: дані з letters_v2 (rate_basis, точні км) — пріоритет над letters
  let v2 = null;
  try { v2 = db.prepare('SELECT * FROM letters_v2 WHERE letter_id=?').get(letterId) || null; } catch(e){}

  let rateBasisAgreed = null;
  try { rateBasisAgreed = op?.rate_basis_agreed || null; } catch (e) {}
  if (rateBasisAgreed == null && op?.id) {
    try {
      const row = db.prepare('SELECT rate_basis_agreed FROM order_progress WHERE id=?').get(op.id);
      rateBasisAgreed = row?.rate_basis_agreed || null;
    } catch (e) {}
  }
  const letterRateBasis = (v2 && v2.rate_basis) || 'завантаження';
  const effectiveRateBasis = rateBasisAgreed || letterRateBasis;

  const rateInfo = getExpectedFreightRate({
    startDate: session.start_date,
    ratesJson: session.rates,
    rateBasis: effectiveRateBasis,
    loadDate: app?.load_date,
    unloadDate: app?.unload_date,
  });

  const borderFromApp = app?.border_crossing || '';

  res.json({
    letter_id: letter.id,
    dirs,
    is_import: v2 ? (v2.direction === 'імпорт') : (dirs.length && dirs[dirs.length - 1] === 'UA'),
    border_name: borderFromApp || (v2 && v2.border_short) || letter.border_name || '',
    border_crossing: borderFromApp,
    load_date: app?.load_date || '',
    unload_date: app?.unload_date || '',
    dist_to_border: (v2 && v2.km_before_border) || letter.dist_to_border || 0,
    dist_after_border: (v2 && v2.km_after_border) || letter.dist_after_border || 0,
    incoterms: (v2 && v2.incoterms) || letter.incoterms || '',
    rate_basis: effectiveRateBasis,
    rate_basis_letter: letterRateBasis,
    expected_rate_freight: rateInfo.expected_rate,
    rate_date: rateInfo.rate_date,
    freight_ref: (v2 && v2.freight_ref) || null,
    client: {
      name: letter.company || '',
      director: letter.client_director || '',
      address: letter.client_address || '',
      iban: letter.client_iban || '',
      bank: letter.client_bank || '',
      edrpou: letter.client_edrpou || '',
      contract: letter.client_contract_no || '№ 001 від 01.01.2018р.',
    },
    carrier: carrier ? {
      name: carrier.name,
      person: carrier.person,
      edrpou: carrier.edrpou || '',
      address: carrier.address || '',
      freight: op.carrier_freight || 0,
      plate_truck: chat?.plate_truck || '',
      plate_trailer: chat?.plate_trailer || '',
    } : null,
    freight_client: op?.client_freight || op?.client_agreed_price || letter.freight_amount || 0,
  });
});

// GET /api/student/orders/:letterId/order-progress
// Деплой 24a баг 9: повертає поточний стан рейсу + JSON-документи якщо є
router.get('/orders/:letterId/order-progress', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'no_session' });
  const op = db.prepare('SELECT * FROM order_progress WHERE session_id=? AND letter_id=?')
    .get(session.id, req.params.letterId);
  res.json(op || {});
});

// POST /api/student/session/pause — Деплой 24a баг 7
// Клієнт повідомляє про паузу сесії — cron не запускатиме інциденти
router.post('/session/pause', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'no_session' });
  try {
    simTime.pauseSession(session.id, { auto: false });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/session/resume', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'no_session' });
  try {
    const sess = db.prepare('SELECT paused_at FROM sessions WHERE id=?').get(session.id);
    if (sess?.paused_at) {
      const pausedAt = new Date(sess.paused_at + 'Z').getTime();
      const now = Date.now();
      const elapsedMs = now - pausedAt;
      if (elapsedMs > 0) {
        const shiftSec = Math.floor(elapsedMs / 1000);
        db.prepare(`
          UPDATE incidents
          SET scheduled_at = datetime(scheduled_at, '+' || ? || ' seconds')
          WHERE session_id=? AND state='pending'
        `).run(shiftSec, session.id);
      }
    }
    simTime.resumeSession(session.id);
    const clock = simTime.getSessionClock(session.id);
    res.json({ ok: true, clock });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Вантажні документи від перевізника (v1) ──────────────────
router.get('/cargo-docs', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'no_session' });
  try {
    res.json({ packs: cargoDocs.listForStudent(session.id) });
  } catch (e) {
    res.status(500).json({ error: e.message, packs: [] });
  }
});

router.get('/cargo-docs/:id/html', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'no_session' });
  const doc = cargoDocs.getDoc(session.id, req.params.id);
  if (!doc) return res.status(404).json({ error: 'not_found' });
  res.json({ id: doc.id, filename: doc.filename, doc_type: doc.doc_type, html: doc.html });
});

router.post('/cargo-docs/:id/save', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'no_session' });
  const row = cargoDocs.saveDoc(session.id, req.params.id);
  if (!row) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true });
});

router.post('/cargo-docs/packs/:packId/save', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'no_session' });
  cargoDocs.savePack(session.id, req.params.packId);
  res.json({ ok: true });
});

router.post('/orders/:letterId/cargo-docs/forward', STU, (req, res) => {
  const session = getSession(req.user.id);
  if (!session) return res.status(404).json({ error: 'no_session' });
  try {
    const result = cargoDocs.forwardToClient({
      sessionId: session.id,
      studentId: session.student_id || req.user.id,
      letterId: req.params.letterId,
      docIds: req.body?.doc_ids || [],
    });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
