// server/utils/incident-scheduler.js
//
// Інцидент-планувальник для Деплою 13.
//
// Архітектура:
// 1) При підтвердженні угоди з перевізником — функція scheduleInitialIncidents
//    планує ланцюжок початкових інцидентів для рейсу (loaded_ok, at_border, ...).
// 2) Cron щохвилини викликає runDueIncidents — шукає 'pending' інциденти з
//    scheduled_at <= now, перевіряє умови, спрацьовує (створює повідомлення)
//    і планує наступні у ланцюжку.
// 3) При певних діях студента (відмова перевізника, відмова замовника тощо)
//    також викликаємо scheduleReactiveIncidents для cross-context.
//
// ВАЖЛИВО:
// - "симуляційний час" = тут все в простих ISO datetime. Cron не залежить
//   від режиму швидкості; інтервали між інцидентами фіксовані в "годинах сим",
//   які пересчитуються в реальні мс через SIM_HOUR_MS_REAL (з налаштувань).
// - 1 година сим = 1.5 хв реального часу (1.5*60*1000 мс)
//   Це залежить від поточного режиму швидкості сесії.
//   Для простоти Деплоя 13 — фіксована швидкість.

const { v4: uuidv4 } = require('uuid');
const db = require('../db');
const scenariosLib = require('./incident-scenarios');
const documentChecker = require('./document-checker');
const { getExpectedFreightRate } = require('./spravka-utils');
const simTime = require('./sim-time');
const cargoDocs = require('./cargo-docs');

// Один сим-час = 10 хв реального (день 120хв = 12 сим-год 9:00-21:00)
// Збігається з CFG.dayDuration=120 у simulator.html
const SIM_HOUR_MS_REAL = 10 * 60 * 1000;

// Швидкість фури — км за робочий день (12 сим-год)
const KM_PER_DAY = 650;
const SIM_WORK_HOURS = 12;

function simHoursToMs(hours) {
  return Math.round(hours * SIM_HOUR_MS_REAL);
}

// Переводимо відстань (км) у робочі сим-години їзди
// dist=650км → 12 сим-год (рівно робочий день)
function kmToSimHours(km) {
  if (!km || km <= 0) return 1; // мінімум 1 сим-год
  return (km / KM_PER_DAY) * SIM_WORK_HOURS;
}

/** Імпорт в UA: останній dir = UA, перший ≠ UA (або letters_v2.direction). */
function isImportLetter(letterId) {
  try {
    const v2 = db.prepare('SELECT direction FROM letters_v2 WHERE letter_id=?').get(letterId);
    if (v2 && v2.direction) {
      const d = String(v2.direction).toLowerCase();
      if (d.includes('імпорт') || d.includes('import')) return true;
      if (d.includes('експорт') || d.includes('export')) return false;
    }
  } catch (e) {}
  try {
    const letter = db.prepare('SELECT dirs FROM letters WHERE id=?').get(letterId);
    const dirs = JSON.parse(letter?.dirs || '[]');
    if (!Array.isArray(dirs) || dirs.length < 2) return false;
    return dirs[dirs.length - 1] === 'UA' && dirs[0] !== 'UA';
  } catch (e) {
    return false;
  }
}

/** Сценарії, де без ПД не можна йти далі за кордон. */
function scenarioNeedsPd(scenarioId) {
  return [2, 3, 5, 7].includes(Number(scenarioId));
}

// Допоміжне: now+ms у вигляді ISO
function nowPlus(ms) {
  return new Date(Date.now() + ms).toISOString();
}

function parseDmy(dmy) {
  const p = String(dmy || '').split('.');
  if (p.length !== 3) return null;
  const d = new Date(+p[2], +p[1] - 1, +p[0]);
  return Number.isFinite(d.getTime()) ? d : null;
}

function compareDmy(a, b) {
  const da = parseDmy(a);
  const db = parseDmy(b);
  if (!da || !db) return 0;
  const ta = da.getTime();
  const tb = db.getTime();
  if (ta < tb) return -1;
  if (ta > tb) return 1;
  return 0;
}

function dmyToSimDay(startDmy, targetDmy) {
  const start = parseDmy(startDmy);
  const target = parseDmy(targetDmy);
  if (!start || !target) return 1;
  start.setHours(0, 0, 0, 0);
  target.setHours(0, 0, 0, 0);
  return Math.round((target - start) / 86400000) + 1;
}

/**
 * Дата завантаження з угоди часто з іншим роком ніж start_date групи
 * (шаблони листів 2024 vs старт 2025) → «день 180+» і інциденти ніколи не стріляють.
 * Шукаємо найближчий день у вікні симуляції 1..8 (+невеликий запас).
 */
function resolveLoadSimDay(startDmy, loadDmy, { maxDay = 10, fallbackDay = 2 } = {}) {
  const start = parseDmy(startDmy);
  const target = parseDmy(loadDmy);
  if (!start) return fallbackDay;
  if (!target) return fallbackDay;

  const candidates = [];
  const raw = dmyToSimDay(startDmy, loadDmy);
  candidates.push(raw);

  // Той самий день/місяць у рік старту та ±1 рік
  for (const y of [start.getFullYear() - 1, start.getFullYear(), start.getFullYear() + 1]) {
    const d = new Date(y, target.getMonth(), target.getDate());
    d.setHours(0, 0, 0, 0);
    const start0 = new Date(start); start0.setHours(0, 0, 0, 0);
    candidates.push(Math.round((d - start0) / 86400000) + 1);
  }

  const inWindow = candidates.filter(d => d >= 1 && d <= maxDay);
  if (inWindow.length) {
    // Найближчий до «сирого» якщо він у вікні, інакше мінімальний валідний
    inWindow.sort((a, b) => Math.abs(a - (raw > 0 ? raw : fallbackDay)) - Math.abs(b - (raw > 0 ? raw : fallbackDay)));
    return inWindow[0];
  }
  if (raw < 1) return 1;
  return fallbackDay;
}

/** Розбіжність дат після Confirm: клієнт 27 / перевізник 28 або навпаки */
function scheduleDateMismatchIncidents({
  sessionId, studentId, letterId, clientDate, carrierDate, carrierChatId, scenarioId,
}) {
  if (!sessionId || !letterId || !clientDate || !carrierDate) return;
  if (clientDate === carrierDate) return;

  const cmp = compareDmy(clientDate, carrierDate);
  if (cmp === 0) return;

  const existing = db.prepare(`
    SELECT 1 FROM incidents
    WHERE session_id=? AND letter_id=? AND type IN ('client_date_mismatch','carrier_date_mismatch')
      AND state IN ('pending','triggered')
    LIMIT 1
  `).get(sessionId, letterId);
  if (existing) return;

  const sess = db.prepare('SELECT start_date FROM sessions WHERE id=?').get(sessionId);
  if (!sess?.start_date) return;

  const id = uuidv4();
  const nowIso = new Date().toISOString();

  if (cmp < 0) {
    // Замовник раніше: у день clientDate пише «де машина?»
    const simDay = dmyToSimDay(sess.start_date, clientDate);
    const targetSimHourAbs = (simDay - 1) * 12 + 1; // ~10:00 сим
    db.prepare(`
      INSERT INTO incidents (id, session_id, student_id, letter_id, scenario_id, type, state, scheduled_at, payload_json)
      VALUES (?,?,?,?,?,?,'pending',?,?)
    `).run(
      id, sessionId, studentId, letterId, scenarioId || null,
      'client_date_mismatch', nowIso,
      JSON.stringify({
        client_date: clientDate,
        carrier_date: carrierDate,
        target_sim_day: simDay,
        target_sim_hour_abs: targetSimHourAbs,
      })
    );
    console.log(`[incident-sched] date-mismatch: client ${clientDate} < carrier ${carrierDate} → client пише день ${simDay}`);
  } else {
    // Перевізник раніше: у день carrierDate пише «на місці, вантаж не готовий»
    const simDay = dmyToSimDay(sess.start_date, carrierDate);
    const targetSimHourAbs = (simDay - 1) * 12 + 1;
    db.prepare(`
      INSERT INTO incidents (id, session_id, student_id, letter_id, scenario_id, type, state, scheduled_at, payload_json)
      VALUES (?,?,?,?,?,?,'pending',?,?)
    `).run(
      uuidv4(), sessionId, studentId, letterId, scenarioId || null,
      'carrier_date_mismatch', nowIso,
      JSON.stringify({
        client_date: clientDate,
        carrier_date: carrierDate,
        carrier_chat_id: carrierChatId || null,
        target_sim_day: simDay,
        target_sim_hour_abs: targetSimHourAbs,
      })
    );
    console.log(`[incident-sched] date-mismatch: carrier ${carrierDate} < client ${clientDate} → carrier пише день ${simDay}`);
  }

  try {
    addResumePoint({
      sessionId, studentId, letterId,
      type: 'date_mismatch_scheduled',
      impact: -1,
      context: { client_date: clientDate, carrier_date: carrierDate },
    });
  } catch (e) {}
}

// ────────────────────────────────────────────────────────────
// Планування початкових інцидентів при підтвердженні угоди
// ────────────────────────────────────────────────────────────
function shiftIncidentSimHours(sessionId, letterId, types, addHours) {
  if (!types?.length || !addHours) return;
  const placeholders = types.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT id, payload_json FROM incidents
    WHERE session_id=? AND letter_id=? AND state='pending' AND type IN (${placeholders})
  `).all(sessionId, letterId, ...types);
  for (const row of rows) {
    let payload = {};
    try { payload = JSON.parse(row.payload_json || '{}'); } catch (e) {}
    payload.target_sim_hour_abs = (payload.target_sim_hour_abs || 0) + addHours;
    payload.target_sim_day = Math.floor(payload.target_sim_hour_abs / 12) + 1;
    db.prepare('UPDATE incidents SET payload_json=? WHERE id=?').run(JSON.stringify(payload), row.id);
  }
}

function scheduleInitialIncidents({
  sessionId, studentId, letterId, applicationId, scenarioId, carrierChatId,
  loadDateDmy, loadDateIso, distToBorder, distAfterBorder,
}) {
  if (!sessionId || !studentId || !letterId) {
    console.warn('[incident-sched] scheduleInitialIncidents: missing params');
    return;
  }
  const inc = scenariosLib.SIM_INTERVALS;
  const scenario = scenarioId || 1;

  const hoursToBorder = distToBorder ? kmToSimHours(distToBorder) : inc.loaded_to_at_border;
  const hoursAfterBorder = distAfterBorder ? kmToSimHours(distAfterBorder) : inc.at_border_to_arrived_terminal;

  const sess = db.prepare('SELECT start_date FROM sessions WHERE id=?').get(sessionId);
  const loadDmy = loadDateDmy || (loadDateIso ? loadDateIso.slice(0, 10).split('-').reverse().join('.') : null);
  const loadSimDay = loadDmy && sess?.start_date
    ? resolveLoadSimDay(sess.start_date, loadDmy, { maxDay: 10, fallbackDay: 2 })
    : 2;
  const loadSimHourAbs = (loadSimDay - 1) * 12;

  let cumHours = 0;
  const nowIso = new Date().toISOString();

  function insertStep(type, hourAbsFromLoad, payload = {}) {
    const hourAbs = loadSimHourAbs + hourAbsFromLoad;
    const targetSimDay = loadSimDay + Math.floor(hourAbsFromLoad / 12);
    const id = uuidv4();
    const payloadJson = JSON.stringify({
      ...payload,
      target_sim_day: targetSimDay,
      target_sim_hour_abs: hourAbs,
    });
    db.prepare(`
      INSERT INTO incidents (id, session_id, student_id, letter_id, application_id, scenario_id, type, state, scheduled_at, payload_json)
      VALUES (?,?,?,?,?,?,?,'pending',?,?)
    `).run(id, sessionId, studentId, letterId, applicationId || null, scenario, type, nowIso, payloadJson);
    return { id, hourAbsFromLoad, hourAbs };
  }

  function addStep(type, deltaHours, payload = {}) {
    cumHours += deltaHours;
    return insertStep(type, cumHours, payload);
  }

  // ─── ЛАНЦЮЖОК ПОДІЙ (час — target_sim_hour_abs, не календар) ───
  const loaded = addStep('loaded_ok', inc.loading_started_to_loaded, { carrier_chat_id: carrierChatId });

  let atBorderType = 'at_border_clear';
  const isImport = isImportLetter(letterId);
  // ПД потрібна лише на імпорті (в UA); на експорті перевізнику ПД від експедитора не треба
  if (isImport && [2, 3, 5, 7].includes(scenario)) atBorderType = 'at_border_need_pd';
  if ([4, 6].includes(scenario)) atBorderType = 'at_border_clear';

  const atBorder = addStep(atBorderType, hoursToBorder, {
    carrier_chat_id: carrierChatId,
    next_step: 'arrived_terminal',
  });

  // Експорт: після кордону — одразу до розвантаження (без терміналу UA і без довідки)
  let atTerminal = null;
  let askCert = null;
  if (isImport) {
    atTerminal = addStep('at_terminal', hoursAfterBorder, { carrier_chat_id: carrierChatId });
    askCert = addStep('client_ask_certificate', inc.arrived_terminal_to_ask_cert, {});
  } else {
    // експорт: «після кордону» = шлях до розвантаження
    cumHours += hoursAfterBorder;
  }

  let atUnloadingType = 'at_unloading_arrived';
  if (scenario === 4) atUnloadingType = 'at_unloading_wait';

  const unloadDelta = isImport ? inc.customs_done_to_unloading : inc.customs_done_to_unloading;
  const atUnloading = addStep(atUnloadingType, unloadDelta, { carrier_chat_id: carrierChatId });
  const unloadingDone = addStep('unloading_done', inc.unloading_to_done, { carrier_chat_id: carrierChatId });
  addStep('client_delivery_confirmed', inc.done_to_client_thanks, {});

  // ─── СЦЕНАРІЙ-СПЕЦИФІЧНІ ДОПОВНЕННЯ ───────
  if (isImport && [2, 3].includes(scenario)) {
    const pdFromLoad = atBorder.hourAbsFromLoad + inc.at_border_to_client_pd_response;
    insertStep('client_pd_tomorrow', pdFromLoad, {});
    insertStep('client_pd_sent', pdFromLoad + inc.client_pd_response_to_pd_sent, {});
    if (scenario === 2) {
      insertStep('carrier_waits_calm', pdFromLoad + 0.25, { carrier_chat_id: carrierChatId });
    }
    if (scenario === 3) {
      insertStep('carrier_simple_demand', atBorder.hourAbsFromLoad + inc.pd_requested_to_simple_demand, {
        carrier_chat_id: carrierChatId,
        amount: 50,
      });
    }
  }

  if (scenario === 4) {
    const threatBase = atTerminal ? atTerminal.hourAbsFromLoad - 2 : atUnloading.hourAbsFromLoad - 2;
    insertStep('client_threat_fine', threatBase, {});
    insertStep('client_no_fine_actually', unloadingDone.hourAbsFromLoad + inc.delivery_to_no_fine, {});
  }

  if (scenario === 5) {
    insertStep('client_cancel_order', -12, { is_breaking: true });
  }

  if (scenario === 6 && isImport && atTerminal) {
    insertStep('carrier_customs_delay', atTerminal.hourAbsFromLoad + 1, { carrier_chat_id: carrierChatId });
    insertStep('client_customs_will_delay', atTerminal.hourAbsFromLoad + 1.5, {});
    shiftIncidentSimHours(sessionId, letterId,
      ['at_unloading_arrived', 'at_unloading_wait', 'unloading_done', 'client_delivery_confirmed'], 24);
  }

  if (scenario === 7 && isImport && atTerminal) {
    insertStep('carrier_customs_delay', atTerminal.hourAbsFromLoad + 1, { carrier_chat_id: carrierChatId });
    insertStep('carrier_customs_simple_demand', atTerminal.hourAbsFromLoad + inc.arrived_terminal_to_customs_simple, {
      carrier_chat_id: carrierChatId,
      amount: 50,
    });
    shiftIncidentSimHours(sessionId, letterId,
      ['at_unloading_arrived', 'at_unloading_wait', 'unloading_done', 'client_delivery_confirmed'], 48);
  }

  if (scenario === 3) {
    db.prepare(`
      UPDATE incidents SET demand_amount=50
      WHERE session_id=? AND letter_id=? AND type='carrier_simple_demand' AND state='pending'
    `).run(sessionId, letterId);
  }

  if (scenario === 8 && askCert) {
    insertStep('client_docs_error_exw', askCert.hourAbsFromLoad + inc.cert_sent_to_docs_error, {});
  }

  console.log(`[incident-sched] R${scenario}: заплановано інциденти для letter=${letterId.slice(0, 8)} (load sim-день ${loadSimDay}, import=${isImport})`);
}

// ────────────────────────────────────────────────────────────
// Спрацьовування одного інциденту
// ────────────────────────────────────────────────────────────
function fireIncident(incident) {
  const payload = (() => { try { return JSON.parse(incident.payload_json || '{}'); } catch(e) { return {}; } })();

  if (incident.type === 'carrier_sends_docs') {
    try { cargoDocs.onFireCarrierSendsDocs(incident); } catch (e) {
      console.error('[cargo-docs] send:', e.message);
    }
    db.prepare(`UPDATE incidents SET state='triggered', fired_at=? WHERE id=?`).run(new Date().toISOString(), incident.id);
    return;
  }

  let text;
  if (incident.type === 'client_cargo_docs_verdict') {
    try { text = cargoDocs.onFireClientVerdict(incident); } catch (e) {
      text = 'Перевіряємо документи.';
      console.error('[cargo-docs] verdict:', e.message);
    }
  } else if (incident.type === 'carrier_docs_impatient') {
    const pack = cargoDocs.latestPack(incident.session_id, incident.letter_id);
    if (pack && pack.student_told_wait) {
      db.prepare(`UPDATE incidents SET state='cancelled', fired_at=? WHERE id=?`).run(new Date().toISOString(), incident.id);
      return;
    }
    text = cargoDocs.impatientText();
  } else {
    text = scenariosLib.pickRandom(scenariosLib.textPoolForType(incident.type));
  }
  if (!text) {
    console.warn(`[incident-fire] немає тексту для типу ${incident.type}`);
    db.prepare(`UPDATE incidents SET state='cancelled', fired_at=datetime('now') WHERE id=?`).run(incident.id);
    return;
  }

  // Деплой 24b: замовник присилає ПД з РЕАЛЬНИМ номером (letters.pd_number)
  if (incident.type === 'client_pd_sent') {
    const l = db.prepare('SELECT pd_number FROM letters WHERE id=?').get(incident.letter_id);
    if (l?.pd_number) text = `${text}\n\nПД № ${l.pd_number}\nПерешліть перевізнику саме цей номер.`;
  }

  const channel = scenariosLib.channelForType(incident.type);
  const nowIso = new Date().toISOString();

  if (channel === 'carrier') {
    // Пишемо у chat з перевізником
    let carrierChatId = payload.carrier_chat_id;
    if (!carrierChatId) {
      const op = db.prepare('SELECT carrier_id FROM order_progress WHERE session_id=? AND letter_id=?')
        .get(incident.session_id, incident.letter_id);
      if (op?.carrier_id) {
        const ch = db.prepare('SELECT id FROM carrier_chats WHERE session_id=? AND carrier_id=?')
          .get(incident.session_id, op.carrier_id);
        carrierChatId = ch?.id;
      }
    }
    if (!carrierChatId) {
      console.warn(`[incident-fire] немає carrier_chat_id для ${incident.id}`);
      db.prepare(`UPDATE incidents SET state='cancelled', fired_at=datetime('now') WHERE id=?`).run(incident.id);
      return;
    }
    const chat = db.prepare('SELECT * FROM carrier_chats WHERE id=?').get(carrierChatId);
    if (!chat) {
      console.warn(`[incident-fire] chat ${carrierChatId} не знайдено`);
      db.prepare(`UPDATE incidents SET state='cancelled', fired_at=datetime('now') WHERE id=?`).run(incident.id);
      return;
    }
    const msgs = JSON.parse(chat.messages || '[]');
    msgs.push({
      role: 'carrier',
      text,
      time: new Date().toLocaleTimeString('uk', { hour: '2-digit', minute: '2-digit' }),
      ts: nowIso,
      read: false,
      from_incident: incident.id,
    });
    db.prepare('UPDATE carrier_chats SET messages=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(msgs), nowIso, carrierChatId);

    // Оновлюємо order_progress.state згідно типу
    updateOrderState(incident);
  } else {
    // Пишемо у email_threads (замовник)
    const letter = db.prepare('SELECT * FROM letters WHERE id=?').get(incident.letter_id);
    if (!letter) {
      console.warn(`[incident-fire] letter ${incident.letter_id} не знайдено`);
      db.prepare(`UPDATE incidents SET state='cancelled', fired_at=datetime('now') WHERE id=?`).run(incident.id);
      return;
    }
    let thread = db.prepare('SELECT * FROM email_threads WHERE session_id=? AND letter_id=?').get(incident.session_id, incident.letter_id);
    if (!thread) {
      // Створюємо новий thread
      const tid = uuidv4();
      db.prepare(`INSERT INTO email_threads (id, session_id, letter_id, messages) VALUES (?,?,?,?)`)
        .run(tid, incident.session_id, incident.letter_id, JSON.stringify([]));
      thread = db.prepare('SELECT * FROM email_threads WHERE id=?').get(tid);
    }
    const msgs = JSON.parse(thread.messages || '[]');
    msgs.push({
      role: 'ai',
      text,
      ts: nowIso,
      from_incident: incident.id,
    });
    db.prepare('UPDATE email_threads SET messages=? WHERE id=?').run(JSON.stringify(msgs), thread.id);

    updateOrderState(incident);
  }

  // Позначаємо інцидент як виконаний
  db.prepare(`UPDATE incidents SET state='triggered', fired_at=? WHERE id=?`).run(nowIso, incident.id);

  if (incident.type === 'loaded_ok') {
    try { cargoDocs.scheduleAfterLoad(incident); } catch (e) {
      console.error('[cargo-docs] schedule:', e.message);
    }
  }

  // Реактивне планування для R5 — якщо замовник скасував, плануємо
  // інцидент "де заявка?" від перевізника на день завантаження
  if (incident.type === 'client_cancel_order') {
    const op = db.prepare(`SELECT carrier_id FROM order_progress WHERE session_id=? AND letter_id=?`)
      .get(incident.session_id, incident.letter_id);
    if (op?.carrier_id) {
      const chat = db.prepare(`SELECT id FROM carrier_chats WHERE session_id=? AND carrier_id=?`)
        .get(incident.session_id, op.carrier_id);
      if (chat) {
        scheduleReactiveIfNotInformed({
          sessionId: incident.session_id,
          studentId: incident.student_id,
          letterId: incident.letter_id,
          scenarioId: incident.scenario_id,
          carrierChatId: chat.id,
        });
      }
    }
  }

  // Реактивне нагадування ПД: перевізник попросив ПД → якщо студент
  // не переслав за 4 сим-год → перевізник нагадує з тиском.
  // Нагадування скасується коли настане стан pd_sent (updateOrderState).
  if (incident.type === 'at_border_need_pd') {
    const payload = (() => { try { return JSON.parse(incident.payload_json||'{}'); } catch(e){ return {}; } })();
    scheduleReminder({
      sessionId: incident.session_id,
      studentId: incident.student_id,
      letterId: incident.letter_id,
      scenarioId: incident.scenario_id,
      type: 'carrier_pd_reminder',
      delayHours: 4,
      payload: { carrier_chat_id: payload.carrier_chat_id, reactive: true },
    });
  }

  // Реактивне нагадування про документи: замовник вказав помилку EXW →
  // якщо студент не виправив за 4 сим-год → нагадування.
  // Скасується коли студент надішле виправлену довідку (handleCertificateSubmission).
  if (incident.type === 'client_docs_error_exw') {
    scheduleReminder({
      sessionId: incident.session_id,
      studentId: incident.student_id,
      letterId: incident.letter_id,
      scenarioId: incident.scenario_id,
      type: 'client_docs_reminder',
      delayHours: 4,
      payload: { reactive: true },
    });
  }
}

// ────────────────────────────────────────────────────────────
// Реактивне нагадування — планує інцидент-нагадування через delayHours
// ────────────────────────────────────────────────────────────
function scheduleReminder({ sessionId, studentId, letterId, scenarioId, type, delayHours, payload }) {
  // Перевіряємо що такого нагадування ще не заплановано
  const existing = db.prepare(`
    SELECT COUNT(*) as cnt FROM incidents
    WHERE session_id=? AND letter_id=? AND type=? AND state='pending'
  `).get(sessionId, letterId, type);
  if (existing.cnt > 0) return;

  const id = uuidv4();
  const scheduledAt = nowPlus(simHoursToMs(delayHours));
  db.prepare(`
    INSERT INTO incidents (id, session_id, student_id, letter_id, scenario_id, type, state, scheduled_at, payload_json)
    VALUES (?,?,?,?,?,?,'pending',?,?)
  `).run(id, sessionId, studentId, letterId, scenarioId || null, type, scheduledAt, JSON.stringify(payload || {}));
  console.log(`[incident-sched] Reactive reminder '${type}' через ${delayHours} сим-год`);
}

// ────────────────────────────────────────────────────────────
// Оновлення order_progress.state на основі типу інциденту
// ────────────────────────────────────────────────────────────
function updateOrderState(incident) {
  const stateMap = {
    'loaded_ok': { state: 'loaded', timestamp: 'loaded_at' },
    'at_border_clear': { state: 'at_border', timestamp: 'at_border_at' },
    'at_border_need_pd': { state: 'pd_requested', timestamp: 'pd_requested_at' },
    // Деплой 24b: 'client_pd_sent' БІЛЬШЕ НЕ перемикає стан — pd_sent ставиться
    // тільки коли студент переслав ПРАВИЛЬНИЙ номер перевізнику (handlePdDetection)
    'at_terminal': { state: 'at_customs_dst', timestamp: 'at_customs_at' },
    'at_unloading_arrived': { state: 'at_unloading' },
    'at_unloading_wait': { state: 'at_unloading' },
    'unloading_done': { state: 'unloaded', timestamp: 'delivered_at' },
    'client_delivery_confirmed': { state: 'closed' },
  };
  const map = stateMap[incident.type];
  if (!map) return;

  // Знаходимо order_progress для цього letter
  const op = db.prepare('SELECT * FROM order_progress WHERE session_id=? AND letter_id=?')
    .get(incident.session_id, incident.letter_id);
  if (!op) return;

  if (map.timestamp) {
    db.prepare(`UPDATE order_progress SET state=?, ${map.timestamp}=? WHERE id=?`)
      .run(map.state, new Date().toISOString(), op.id);
  } else {
    db.prepare(`UPDATE order_progress SET state=? WHERE id=?`).run(map.state, op.id);
  }

  // Коли ПД надіслано — скасовуємо реактивне нагадування про ПД
  if (incident.type === 'client_pd_sent') {
    const r = db.prepare(`
      UPDATE incidents SET state='cancelled', fired_at=datetime('now')
      WHERE session_id=? AND letter_id=? AND type='carrier_pd_reminder' AND state='pending'
    `).run(incident.session_id, incident.letter_id);
    if (r.changes > 0) console.log(`[incident-sched] Скасовано ПД-нагадування (студент переслав ПД)`);
  }

  // Деплой 24a Баг 1: коли машина завантажилась (loaded_ok) — більше не нагадуємо
  // про заявку (перевізник вже завантажився, формальна заявка може бути постфактум)
  if (incident.type === 'loaded_ok') {
    const r = db.prepare(`
      UPDATE incidents SET state='cancelled', fired_at=datetime('now')
      WHERE session_id=? AND letter_id=? AND type='carrier_asks_where_address' AND state='pending'
    `).run(incident.session_id, incident.letter_id);
    if (r.changes > 0) console.log(`[incident-sched] Скасовано нагадування про заявку (вже loaded)`);
  }
}

// ────────────────────────────────────────────────────────────
// Cron: перевірити заплановані інциденти і запустити готові
// ────────────────────────────────────────────────────────────
/**
 * Pending loaded_ok з target_sim_day > 10 (дата поза вікном симуляції) —
 * скасовуємо ланцюжок і плануємо заново з resolveLoadSimDay.
 */
function repairStuckLoadSchedules(sessionIdFilter) {
  let rows;
  if (sessionIdFilter) {
    rows = db.prepare(`
      SELECT * FROM incidents
      WHERE state='pending' AND type='loaded_ok' AND session_id=?
    `).all(sessionIdFilter);
  } else {
    rows = db.prepare(`
      SELECT * FROM incidents
      WHERE state='pending' AND type='loaded_ok'
      LIMIT 50
    `).all();
  }
  for (const inc of rows) {
    let p = {}; try { p = JSON.parse(inc.payload_json || '{}'); } catch (e) {}
    const stuck = (p.target_sim_day != null && p.target_sim_day > 10) ||
      (p.target_sim_hour_abs != null && p.target_sim_hour_abs > 120);
    if (!stuck) continue;

    const session = db.prepare('SELECT start_date, student_id FROM sessions WHERE id=?').get(inc.session_id);
    const op = db.prepare('SELECT carrier_id, carrier_agreed_date, dist_to_border FROM order_progress WHERE session_id=? AND letter_id=?')
      .get(inc.session_id, inc.letter_id);
    const letter = db.prepare('SELECT scenario_id, dist_to_border, dist_after_border FROM letters WHERE id=?').get(inc.letter_id);
    if (!session || !op?.carrier_id || !letter) continue;

    const chat = db.prepare('SELECT id FROM carrier_chats WHERE session_id=? AND carrier_id=?')
      .get(inc.session_id, op.carrier_id);
    if (!chat) continue;

    db.prepare(`
      UPDATE incidents SET state='cancelled', fired_at=datetime('now')
      WHERE session_id=? AND letter_id=? AND state='pending'
    `).run(inc.session_id, inc.letter_id);

    scheduleInitialIncidents({
      sessionId: inc.session_id,
      studentId: session.student_id || inc.student_id,
      letterId: inc.letter_id,
      applicationId: inc.application_id,
      scenarioId: letter.scenario_id || inc.scenario_id,
      carrierChatId: chat.id,
      loadDateDmy: op.carrier_agreed_date,
      distToBorder: letter.dist_to_border,
      distAfterBorder: letter.dist_after_border,
    });
    console.log(`[incident-sched] repaired stuck chain letter=${inc.letter_id.slice(0, 8)}`);
  }
}

/** Основний ланцюжок рейсу (флоу Untitled/Miro). Паралельні типи — на одному кроці. */
const TRIP_CHAIN = [
  ['loaded_ok'],
  ['at_border_clear', 'at_border_need_pd'],
  ['at_terminal'],
  ['client_ask_certificate'],
  ['at_unloading_arrived', 'at_unloading_wait'],
  ['unloading_done'],
  ['client_delivery_confirmed'],
];

function tripChainIndex(type) {
  for (let i = 0; i < TRIP_CHAIN.length; i++) {
    if (TRIP_CHAIN[i].includes(type)) return i;
  }
  return -1; // побічні інциденти (ПД tomorrow, простій, cancel…) — поза ланцюжком
}

/** Чи є раніший крок ланцюжка ще pending — тоді не стрибаємо вперед. */
function hasEarlierChainPending(sessionId, letterId, type) {
  const idx = tripChainIndex(type);
  if (idx <= 0) return false;
  const isImp = isImportLetter(letterId);
  const earlier = TRIP_CHAIN.slice(0, idx).flat().filter((t) => {
    // Експорт: термінал UA і довідка не обов'язкові (старі сесії могли мати pending)
    if (!isImp && (t === 'at_terminal' || t === 'client_ask_certificate')) return false;
    return true;
  });
  if (!earlier.length) return false;
  const placeholders = earlier.map(() => '?').join(',');
  const row = db.prepare(`
    SELECT 1 FROM incidents
    WHERE session_id=? AND letter_id=? AND state='pending' AND type IN (${placeholders})
    LIMIT 1
  `).get(sessionId, letterId, ...earlier);
  return !!row;
}

/** Імпорт: після запиту довідки не йдемо на розвантаження, поки довідку не прийнято/надіслано. */
function certificateReadyForUnload(sessionId, letterId) {
  const ask = db.prepare(`
    SELECT state FROM incidents
    WHERE session_id=? AND letter_id=? AND type='client_ask_certificate'
    ORDER BY scheduled_at DESC LIMIT 1
  `).get(sessionId, letterId);
  if (!ask) return true; // довідки в ланцюжку не було (експорт / стара схема)
  if (ask.state === 'pending') return false;
  if (ask.state === 'cancelled') return true;
  // ask triggered/fired — чекаємо документ
  try {
    const doc = db.prepare(`
      SELECT 1 FROM order_documents
      WHERE session_id=? AND letter_id=? AND doc_type='spravka'
        AND status IN ('accepted','sent')
      LIMIT 1
    `).get(sessionId, letterId);
    if (doc) return true;
  } catch (e) {}
  // fallback: spravka_json у order_progress
  try {
    const op = db.prepare(`
      SELECT spravka_json FROM order_progress WHERE session_id=? AND letter_id=?
    `).get(sessionId, letterId);
    if (op?.spravka_json) return true;
  } catch (e) {}
  return false;
}

function runDueIncidents(sessionIdFilter) {
  const now = new Date().toISOString();
  // Перед перевіркою підтягуємо сим-час (для однієї сесії — з heartbeat context уже синкнуто ззовні)
  if (sessionIdFilter) {
    try { simTime.syncSessionTime(sessionIdFilter, { heartbeat: false }); } catch (e) {}
  }
  try { repairStuckLoadSchedules(sessionIdFilter); } catch (e) {
    console.error('[incident-sched] repair:', e.message);
  }
  let pending;
  if (sessionIdFilter) {
    pending = db.prepare(`
      SELECT * FROM incidents
      WHERE state='pending' AND scheduled_at <= ? AND session_id=?
      ORDER BY COALESCE(json_extract(payload_json,'$.target_sim_hour_abs'), 0) ASC, scheduled_at ASC
      LIMIT 80
    `).all(now, sessionIdFilter);
  } else {
    pending = db.prepare(`
      SELECT * FROM incidents
      WHERE state='pending' AND scheduled_at <= ?
      ORDER BY COALESCE(json_extract(payload_json,'$.target_sim_hour_abs'), 0) ASC, scheduled_at ASC
      LIMIT 120
    `).all(now);
  }
  if (pending.length === 0) return 0;

  // Не більше 1 інциденту на letter за один прохід cron — інакше після стрибка дня
  // вивалюється вся пачка (loaded→unload→thanks) за одну секунду (Правки_14 / Miro).
  const firedThisTick = new Set(); // letter_id
  let firedCount = 0;

  for (const inc of pending) {
    const session = db.prepare(`SELECT status, paused, timer_day, timer_ms, start_date FROM sessions WHERE id=?`).get(inc.session_id);
    if (!session || session.status === 'stopped') {
      db.prepare(`UPDATE incidents SET state='cancelled', fired_at=? WHERE id=?`).run(now, inc.id);
      continue;
    }
    if (session.paused) continue;

    if (inc.letter_id && firedThisTick.has(inc.letter_id)) continue;

    let payload = {}; try { payload = JSON.parse(inc.payload_json || '{}'); } catch (e) {}
    const curSimHourAbs = simTime.timerMsToSimHourAbs(session.timer_ms || 0);
    const curDay = simTime.timerMsToParts(session.timer_ms || 0).timer_day;
    if (payload.target_sim_hour_abs != null) {
      if (curSimHourAbs < payload.target_sim_hour_abs) continue;
    } else if (payload.target_sim_day != null) {
      if (curDay < payload.target_sim_day) continue;
    }

    // Не «завантажились» раніше дати завантаження перевізника
    if (inc.type === 'loaded_ok') {
      const op = db.prepare('SELECT carrier_agreed_date FROM order_progress WHERE session_id=? AND letter_id=?')
        .get(inc.session_id, inc.letter_id);
      const loadDmy = op?.carrier_agreed_date;
      if (loadDmy && session.start_date) {
        const loadDay = resolveLoadSimDay(session.start_date, loadDmy, { maxDay: 10, fallbackDay: 1 });
        if (curDay < loadDay) continue;
      }
    }

    // Не стрибати через незавершені кроки ланцюжка (навіть якщо години вже «due» після catch-up)
    if (inc.letter_id && hasEarlierChainPending(inc.session_id, inc.letter_id, inc.type)) {
      continue;
    }

    // Без ПД не стрибаємо на термінал / довідку / розвантаження (імпорт + need_pd)
    const postPdTypes = ['at_terminal', 'client_ask_certificate', 'at_unloading_arrived', 'at_unloading_wait',
      'unloading_done', 'client_delivery_confirmed', 'carrier_customs_delay', 'client_customs_will_delay',
      'carrier_customs_simple_demand'];
    if (postPdTypes.includes(inc.type) && scenarioNeedsPd(inc.scenario_id)) {
      const op = db.prepare('SELECT state FROM order_progress WHERE session_id=? AND letter_id=?')
        .get(inc.session_id, inc.letter_id);
      const st = op?.state || '';
      const pdOk = ['pd_sent', 'at_customs_dst', 'at_unloading', 'unloaded', 'closed'].includes(st);
      if (!pdOk) continue;
    }

    // Довідка / термінал UA тільки для імпорту (старі сесії)
    if ((inc.type === 'client_ask_certificate' || inc.type === 'at_terminal') && !isImportLetter(inc.letter_id)) {
      db.prepare(`UPDATE incidents SET state='cancelled', fired_at=? WHERE id=?`).run(now, inc.id);
      continue;
    }

    // Документи після завантаження: кордон лише коли замовник сказав «можна їхати»
    if (['at_border_clear', 'at_border_need_pd'].includes(inc.type)) {
      try {
        if (!cargoDocs.docsOk(inc.session_id, inc.letter_id)) continue;
      } catch (e) {}
    }

    // Імпорт (Miro): після запиту довідки — розвантаження лише коли довідку надіслано/прийнято
    const postCertTypes = ['at_unloading_arrived', 'at_unloading_wait', 'unloading_done', 'client_delivery_confirmed'];
    if (postCertTypes.includes(inc.type) && isImportLetter(inc.letter_id)) {
      if (!certificateReadyForUnload(inc.session_id, inc.letter_id)) continue;
    }

    try {
      fireIncident(inc);
      firedCount++;
      if (inc.letter_id) firedThisTick.add(inc.letter_id);
    } catch (e) {
      console.error(`[incident-fire] error ${inc.id}:`, e.message);
      db.prepare(`UPDATE incidents SET state='cancelled', fired_at=? WHERE id=?`).run(now, inc.id);
    }
  }

  if (firedCount) console.log(`[incident-sched] Виконано ${firedCount} інцидентів (≤1 на рейс/тік)`);
  return firedCount;
}

// ════════════════════════════════════════════════════════════
// ДЕПЛОЙ 25c — перевірка документів через cron (детермінована)
// Бере order_documents зі status='sent' і check_due_at<=now,
// викликає checker, пише шаблонну фразу в чат/тред, оновлює status.
// ════════════════════════════════════════════════════════════
function runDueDocumentChecks(sessionIdFilter) {
  const now = new Date().toISOString();
  let docs;
  if (sessionIdFilter) {
    docs = db.prepare(`
      SELECT * FROM order_documents
      WHERE status='sent' AND check_due_at <= ? AND session_id=?
      ORDER BY check_due_at ASC LIMIT 50
    `).all(now, sessionIdFilter);
  } else {
    docs = db.prepare(`
      SELECT * FROM order_documents
      WHERE status='sent' AND check_due_at <= ?
      ORDER BY check_due_at ASC LIMIT 100
    `).all(now);
  }
  if (docs.length === 0) return 0;

  let processed = 0;
  for (const doc of docs) {
    const session = db.prepare(`SELECT status, paused, student_id FROM sessions WHERE id=?`).get(doc.session_id);
    if (!session || session.status === 'stopped') {
      // сесію скинуто/зупинено — позначаємо документ як перевірений без дії
      db.prepare(`UPDATE order_documents SET status='accepted', checked_at=? WHERE id=?`).run(now, doc.id);
      continue;
    }
    if (session.paused) continue; // на паузі — чекаємо

    try {
      const letterRow = db.prepare('SELECT dirs, dist_to_border, dist_after_border, incoterms FROM letters WHERE id=?').get(doc.letter_id);
      const sessionFull = db.prepare('SELECT start_date, rates FROM sessions WHERE id=?').get(doc.session_id);
      const app = db.prepare(`
        SELECT border_crossing, load_date, unload_date FROM applications
        WHERE session_id=? AND letter_id=? ORDER BY updated_at DESC LIMIT 1
      `).get(doc.session_id, doc.letter_id);
      let v2 = null;
      try { v2 = db.prepare('SELECT rate_basis FROM letters_v2 WHERE letter_id=?').get(doc.letter_id); } catch (e) {}
      let rateBasisAgreed = null;
      try {
        const opRb = db.prepare('SELECT rate_basis_agreed FROM order_progress WHERE session_id=? AND letter_id=?')
          .get(doc.session_id, doc.letter_id);
        rateBasisAgreed = opRb?.rate_basis_agreed || null;
      } catch (e) {}
      const rateInfo = getExpectedFreightRate({
        startDate: sessionFull?.start_date,
        ratesJson: sessionFull?.rates,
        rateBasis: rateBasisAgreed || v2?.rate_basis,
        loadDate: app?.load_date,
        unloadDate: app?.unload_date,
      });
      const letter = {
        ...(letterRow || {}),
        expected_rate_freight: rateInfo.expected_rate,
        border_crossing: app?.border_crossing || '',
      };
      let payload = {}; try { payload = JSON.parse(doc.payload_json || '{}'); } catch (e) {}
      const result = documentChecker.checkDocument(doc.doc_type, payload, letter);
      const text = documentChecker.buildReplyText(doc.doc_type, result);
      const nowIso = new Date().toISOString();
      const timeStr = new Date().toLocaleTimeString('uk', { hour: '2-digit', minute: '2-digit' });

      if (doc.doc_type === 'application') {
        // Заявку перевіряє ПЕРЕВІЗНИК → пишемо в carrier_chats
        if (doc.carrier_id) {
          const chat = db.prepare(`SELECT * FROM carrier_chats WHERE session_id=? AND carrier_id=?`)
            .get(doc.session_id, doc.carrier_id);
          if (chat) {
            const msgs = JSON.parse(chat.messages || '[]');
            msgs.push({ role: 'carrier', text, time: timeStr, ts: nowIso, read: false, from_doc: doc.id });
            db.prepare('UPDATE carrier_chats SET messages=?, updated_at=? WHERE id=?')
              .run(JSON.stringify(msgs), nowIso, chat.id);
          }
        }
      } else {
        // Довідку/рахунок/акт перевіряє ЗАМОВНИК → пишемо в email_threads
        let thread = db.prepare('SELECT * FROM email_threads WHERE session_id=? AND letter_id=?')
          .get(doc.session_id, doc.letter_id);
        if (!thread) {
          const tid = uuidv4();
          db.prepare(`INSERT INTO email_threads (id, session_id, letter_id, messages) VALUES (?,?,?,?)`)
            .run(tid, doc.session_id, doc.letter_id, JSON.stringify([]));
          thread = db.prepare('SELECT * FROM email_threads WHERE id=?').get(tid);
        }
        const msgs = JSON.parse(thread.messages || '[]');
        msgs.push({ role: 'ai', text, ts: nowIso, from_doc: doc.id });
        db.prepare('UPDATE email_threads SET messages=? WHERE id=?').run(JSON.stringify(msgs), thread.id);
      }

      // Оновлюємо статус документа
      db.prepare(`UPDATE order_documents SET status=?, errors_json=?, checked_at=? WHERE id=?`)
        .run(result.ok ? 'accepted' : 'error', JSON.stringify(result.errors || []), nowIso, doc.id);

      // Резюме (impact): прийнято +1, помилка -1
      try {
        addResumePoint({
          sessionId: doc.session_id, studentId: session.student_id, letterId: doc.letter_id,
          type: `doc_${doc.doc_type}_${result.ok ? 'ok' : 'err'}`,
          impact: result.ok ? 1 : -1,
          context: { doc_id: doc.id, errors: result.errors },
        });
      } catch (e) {}

      // Тригер polling браузера
      /* version НЕ чіпаємо: подія доставляється через пошту/чат, version смикає тільки лектор */
      processed++;
    } catch (e) {
      console.error(`[doc-check] error ${doc.id}:`, e.message);
      // щоб не зациклити — позначаємо accepted (не блокуємо студента)
      db.prepare(`UPDATE order_documents SET status='accepted', checked_at=? WHERE id=?`).run(now, doc.id);
    }
  }
  if (processed) console.log(`[doc-check] Перевірено ${processed} документів`);
  return processed;
}

// ────────────────────────────────────────────────────────────
// Запуск cron — викликається з index.js
// ────────────────────────────────────────────────────────────
let cronTimer = null;
function startCron(intervalMs = 60 * 1000) { // щохвилини
  if (cronTimer) clearInterval(cronTimer);
  cronTimer = setInterval(() => {
    try { simTime.syncActiveSessions(); } catch (e) { console.error('[incident-cron] sync:', e.message); }
    try { runDueIncidents(); } catch (e) { console.error('[incident-cron]', e.message); }
    try { runDueDocumentChecks(); } catch (e) { console.error('[doc-check-cron]', e.message); }
  }, intervalMs);
  console.log(`[incident-sched] Cron запущено: інтервал ${intervalMs}ms`);
}

function stopCron() {
  if (cronTimer) clearInterval(cronTimer);
  cronTimer = null;
}

// ────────────────────────────────────────────────────────────
// Reactive: студент не повідомив замовника про відмову перевізника
// ────────────────────────────────────────────────────────────
function scheduleReactiveIncidentsCarrierRefused({ sessionId, studentId, letterId, applicationId, scenarioId, loadDateIso }) {
  // Якщо студент не повідомить замовника за 6 год сим — замовник пише "де авто?"
  // Це інцидент який скасовується якщо студент таки повідомить.
  const id = uuidv4();
  const scheduledAt = nowPlus(simHoursToMs(6));
  db.prepare(`
    INSERT INTO incidents (id, session_id, student_id, letter_id, application_id, scenario_id, type, state, scheduled_at, payload_json)
    VALUES (?,?,?,?,?,?,?,'pending',?,?)
  `).run(id, sessionId, studentId, letterId, applicationId || null, scenarioId || null,
    'client_where_is_truck', scheduledAt, JSON.stringify({ reactive: true, reason: 'carrier_refused_not_informed' }));
  console.log(`[incident-sched] Reactive: 'де авто?' заплановано через 6 год сим`);
}

// Студент повідомив замовника — скасовуємо реактивний "де авто?"
function cancelReactiveIncidents({ sessionId, letterId, types }) {
  const placeholders = types.map(() => '?').join(',');
  const result = db.prepare(`
    UPDATE incidents SET state='cancelled', fired_at=datetime('now')
    WHERE state='pending' AND session_id=? AND letter_id=? AND type IN (${placeholders})
  `).run(sessionId, letterId, ...types);
  if (result.changes > 0) {
    console.log(`[incident-sched] Скасовано ${result.changes} реактивних інцидентів`);
  }
}

// ────────────────────────────────────────────────────────────
// Resume points (накопичуємо одразу)
// ────────────────────────────────────────────────────────────
function addResumePoint({ sessionId, studentId, letterId, applicationId, type, impact, context }) {
  const id = uuidv4();
  db.prepare(`
    INSERT INTO resume_points (id, session_id, student_id, letter_id, application_id, type, impact, context_json)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(id, sessionId, studentId, letterId || null, applicationId || null, type, impact, JSON.stringify(context || {}));
}

// ────────────────────────────────────────────────────────────
// ТОРГ ПРОСТОЯМИ
// ────────────────────────────────────────────────────────────

// Знаходимо активний інцидент простою для рейсу студента
function findActiveSimpleIncident({ sessionId, letterId }) {
  return db.prepare(`
    SELECT * FROM incidents
    WHERE session_id=? AND letter_id=? AND state='triggered'
    AND type IN ('carrier_simple_demand','carrier_customs_simple_demand',
                 'carrier_simple_demand_round2','carrier_simple_demand_firm','carrier_simple_demand_compromise')
    ORDER BY scheduled_at DESC
    LIMIT 1
  `).get(sessionId, letterId);
}

// Студент пробує домовитись з перевізником про менший простій
// Викликається при натисканні кнопки у модалці
function studentNegotiateCarrier({ sessionId, letterId, action, payload }) {
  const incident = findActiveSimpleIncident({ sessionId, letterId });
  if (!incident) return { ok: false, error: 'no_active_simple' };

  const round = (incident.negotiation_round || 0) + 1;
  let newType = null;
  let resumeImpact = 0;
  let resumeType = null;

  if (action === 'try_drop') {
    // Спробувати відмовити в простоях повністю (тиснути)
    // 50% — перевізник погоджується, 50% — наполягає
    const success = Math.random() < 0.5;
    newType = success ? 'carrier_simple_demand_dropped' : 'carrier_simple_demand_firm';
    if (success) {
      resumeType = 'simple_avoided';
      resumeImpact = 2;
    }
  } else if (action === 'try_lower') {
    // Спробувати скинути ціну
    // 70% — перевізник зменшує
    const success = Math.random() < 0.7;
    newType = success ? 'carrier_simple_demand_compromise' : 'carrier_simple_demand_round2';
    if (success) {
      resumeType = 'simple_compromise';
      resumeImpact = 1;
    }
  }

  if (!newType) return { ok: false, error: 'unknown_action' };

  // Створюємо НОВИЙ інцидент-відповідь від перевізника (триггериться відразу)
  const newId = uuidv4();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO incidents (id, session_id, student_id, letter_id, application_id, scenario_id,
                            type, state, scheduled_at, payload_json, negotiation_round)
    VALUES (?,?,?,?,?,?,?,'pending',?,?,?)
  `).run(newId, incident.session_id, incident.student_id, incident.letter_id, incident.application_id,
         incident.scenario_id, newType, now,
         JSON.stringify({ ...JSON.parse(incident.payload_json || '{}'), parent_incident: incident.id }),
         round);

  // Записуємо resume_point якщо потрібно
  if (resumeType) {
    addResumePoint({
      sessionId: incident.session_id,
      studentId: incident.student_id,
      letterId: incident.letter_id,
      applicationId: incident.application_id,
      type: resumeType,
      impact: resumeImpact,
      context: { round, action },
    });
  }

  // Виконуємо одразу — щоб студент побачив відповідь негайно
  const newInc = db.prepare(`SELECT * FROM incidents WHERE id=?`).get(newId);
  fireIncident(newInc);

  // Оновлюємо session.version
  /* version НЕ чіпаємо: подія доставляється через пошту/чат, version смикає тільки лектор */

  return { ok: true, round, new_type: newType };
}

// Студент пробує домовитись з замовником про оплату простоїв
function studentNegotiateClient({ sessionId, letterId, amount }) {
  const incident = findActiveSimpleIncident({ sessionId, letterId });
  if (!incident) return { ok: false, error: 'no_active_simple' };

  // 60% — замовник відмовляється повністю
  // 30% — часткова згода
  // 10% — повна згода
  const roll = Math.random();
  let clientType, clientDecision;
  if (roll < 0.6) {
    clientType = 'client_simple_refuse';
    clientDecision = 'refused';
  } else if (roll < 0.9) {
    clientType = 'client_simple_partial';
    clientDecision = 'partial';
  } else {
    clientType = 'client_simple_agree';
    clientDecision = 'agreed';
  }

  // Створюємо інцидент-відповідь від замовника
  const newId = uuidv4();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO incidents (id, session_id, student_id, letter_id, application_id, scenario_id,
                            type, state, scheduled_at, payload_json, client_decision)
    VALUES (?,?,?,?,?,?,?,'pending',?,?,?)
  `).run(newId, incident.session_id, incident.student_id, incident.letter_id, incident.application_id,
         incident.scenario_id, clientType, now,
         JSON.stringify({ parent_incident: incident.id, requested: amount }),
         clientDecision);

  // Оновлюємо вихідний інцидент
  db.prepare(`UPDATE incidents SET client_decision=? WHERE id=?`).run(clientDecision, incident.id);

  // Виконуємо одразу
  const newInc = db.prepare(`SELECT * FROM incidents WHERE id=?`).get(newId);
  fireIncident(newInc);

  // Resume point — окремі типи для звіту лектору
  const resumeByDecision = {
    refused: { type: 'client_simple_refused', impact: 0 },
    partial: { type: 'client_simple_partial', impact: 1 },
    agreed: { type: 'client_simple_agreed', impact: 2 },
  };
  const rp = resumeByDecision[clientDecision] || { type: 'informed_client_about_simple', impact: 1 };
  addResumePoint({
    sessionId: incident.session_id,
    studentId: incident.student_id,
    letterId: incident.letter_id,
    applicationId: incident.application_id,
    type: rp.type,
    impact: rp.impact,
    context: { decision: clientDecision, amount },
  });

  /* version НЕ чіпаємо: подія доставляється через пошту/чат, version смикає тільки лектор */

  return { ok: true, client_decision: clientDecision, client_type: clientType };
}

// Студент приймає рішення у модалці "Простої"
function studentResolveSimple({ sessionId, letterId, decision, amount }) {
  // decision: 'student_pays', 'client_pays', 'carrier_dropped'
  const incident = findActiveSimpleIncident({ sessionId, letterId });
  if (!incident) return { ok: false, error: 'no_active_simple' };

  const op = db.prepare('SELECT * FROM order_progress WHERE session_id=? AND letter_id=?')
    .get(sessionId, letterId);

  let resumeImpact = 0;
  let resumeType = '';
  const finalAmount = amount || incident.demand_amount || 50;

  if (decision === 'student_pays') {
    // Студент платить простій сам — зменшується маржа
    if (op) {
      db.prepare(`UPDATE order_progress SET simple_paid_by_student = COALESCE(simple_paid_by_student,0) + ? WHERE id=?`)
        .run(finalAmount, op.id);
    }
    resumeType = 'simple_paid_self';
    resumeImpact = -1;
  } else if (decision === 'client_pays') {
    if (op) {
      db.prepare(`UPDATE order_progress SET simple_paid_by_client = COALESCE(simple_paid_by_client,0) + ? WHERE id=?`)
        .run(finalAmount, op.id);
    }
    resumeType = 'simple_paid_by_client';
    resumeImpact = 2;
  } else if (decision === 'carrier_dropped') {
    resumeType = 'simple_avoided';
    resumeImpact = 2;
  }

  // Закриваємо інцидент
  db.prepare(`UPDATE incidents SET state='resolved', student_decision=?, margin_delta=?, fired_at=datetime('now') WHERE id=?`)
    .run(decision, decision === 'student_pays' ? -finalAmount : 0, incident.id);

  if (resumeType) {
    addResumePoint({
      sessionId,
      studentId: incident.student_id,
      letterId,
      applicationId: incident.application_id,
      type: resumeType,
      impact: resumeImpact,
      context: { decision, amount: finalAmount },
    });
  }

  /* version НЕ чіпаємо: подія доставляється через пошту/чат, version смикає тільки лектор */

  return { ok: true, decision, amount: finalAmount };
}

// Перевірка чи потрібна автомодалка простоїв
// (2+ безуспішних раундів негоціації)
function shouldAutoOpenSimpleModal({ sessionId, letterId }) {
  const incident = findActiveSimpleIncident({ sessionId, letterId });
  if (!incident) return false;
  // 2 невдалі раунди = модалка
  return (incident.negotiation_round || 0) >= 2;
}

// ────────────────────────────────────────────────────────────
// ДОВІДКА ПРО ТРАНСПОРТНІ ВИТРАТИ (R8 — EXW перевірка)
// ────────────────────────────────────────────────────────────
function handleCertificateSubmission({ sessionId, studentId, letterId, notes, isEXW, hasLoadingNote }) {
  // Знаходимо активний інцидент client_docs_error_exw (запланований для R8)
  const pendingError = db.prepare(`
    SELECT * FROM incidents
    WHERE session_id=? AND letter_id=? AND type='client_docs_error_exw'
    AND state='pending' LIMIT 1
  `).get(sessionId, letterId);

  // Чи студент уже подавав довідку раніше (повторна подача = виправлення)
  const previousAttempt = db.prepare(`
    SELECT * FROM resume_points
    WHERE session_id=? AND letter_id=? AND type IN ('cert_submitted_exw_ok','cert_submitted_exw_missing','cert_resubmitted_exw_ok')
    ORDER BY created_at DESC LIMIT 1
  `).get(sessionId, letterId);

  const now = new Date().toISOString();

  if (isEXW) {
    if (hasLoadingNote) {
      // Все правильно
      if (previousAttempt && previousAttempt.type === 'cert_submitted_exw_missing') {
        // Виправлення після помилки
        addResumePoint({
          sessionId, studentId, letterId,
          type: 'cert_resubmitted_exw_ok',
          impact: 1,
          context: { notes_excerpt: (notes || '').slice(0, 100) },
        });
        // Скасовуємо інцидент-помилку якщо ще не спрацював
        if (pendingError) {
          db.prepare(`UPDATE incidents SET state='cancelled', fired_at=? WHERE id=?`)
            .run(now, pendingError.id);
        }
        // Скасовуємо реактивне нагадування про документи
        db.prepare(`
          UPDATE incidents SET state='cancelled', fired_at=?
          WHERE session_id=? AND letter_id=? AND type='client_docs_reminder' AND state='pending'
        `).run(now, sessionId, letterId);
        // Створюємо інцидент "ок"
        scheduleClientDocsOkAfterFix({ sessionId, studentId, letterId });
        return { ok: true, status: 'fixed', message: 'Довідка прийнята' };
      } else {
        // Студент сам врахував EXW з першої подачі
        addResumePoint({
          sessionId, studentId, letterId,
          type: 'cert_submitted_exw_ok',
          impact: 2,
          context: { notes_excerpt: (notes || '').slice(0, 100) },
        });
        // Скасовуємо інцидент-помилку (зайвий бо студент усе зробив правильно)
        if (pendingError) {
          db.prepare(`UPDATE incidents SET state='cancelled', fired_at=? WHERE id=?`)
            .run(now, pendingError.id);
        }
        return { ok: true, status: 'ok', message: 'Довідка ок' };
      }
    } else {
      // EXW але без згадки про навантажувальні
      if (!previousAttempt || previousAttempt.type !== 'cert_submitted_exw_missing') {
        // Перша спроба з помилкою
        addResumePoint({
          sessionId, studentId, letterId,
          type: 'cert_submitted_exw_missing',
          impact: -1,
          context: { notes_excerpt: (notes || '').slice(0, 100) },
        });
      } else {
        // Повторна помилка
        addResumePoint({
          sessionId, studentId, letterId,
          type: 'cert_repeated_error_exw',
          impact: -2,
          context: { notes_excerpt: (notes || '').slice(0, 100) },
        });
      }
      // Тригеримо інцидент відразу (замовник пише про помилку)
      if (pendingError) {
        fireIncident(pendingError);
      }
      return { ok: true, status: 'has_error', message: 'Довідка надіслана. Замовник перевіряє...' };
    }
  } else {
    // Не EXW — просто фіксуємо що довідка надіслана
    addResumePoint({
      sessionId, studentId, letterId,
      type: 'cert_submitted_ok',
      impact: 0,
      context: {},
    });
    return { ok: true, status: 'ok', message: 'Довідка ок' };
  }
}

// Запланувати інцидент "замовник підтверджує що довідка ок" після виправлення EXW
function scheduleClientDocsOkAfterFix({ sessionId, studentId, letterId }) {
  const id = uuidv4();
  // Через ~30 хв сим
  const scheduledAt = nowPlus(simHoursToMs(0.5));
  const letter = db.prepare('SELECT scenario_id FROM letters WHERE id=?').get(letterId);
  db.prepare(`
    INSERT INTO incidents (id, session_id, student_id, letter_id, scenario_id, type, state, scheduled_at, payload_json)
    VALUES (?,?,?,?,?,?,'pending',?,?)
  `).run(id, sessionId, studentId, letterId, letter?.scenario_id || null,
    'client_docs_ok_after_fix', scheduledAt, JSON.stringify({}));
}

// ────────────────────────────────────────────────────────────
// СКАСУВАННЯ РЕЙСУ (R5 — зрив)
// ────────────────────────────────────────────────────────────

// Студент натиснув кнопку "Скасувати рейс і повідомити перевізника" у пошті
function studentCancelTrip({ sessionId, studentId, letterId }) {
  // Знайти перевізника з угодою для цього рейсу
  const op = db.prepare(`
    SELECT carrier_id FROM order_progress WHERE session_id=? AND letter_id=?
  `).get(sessionId, letterId);
  const carrierId = op?.carrier_id;
  if (!carrierId) {
    return { ok: false, error: 'no_carrier' };
  }

  // Знайти чат з цим перевізником
  const chat = db.prepare(`
    SELECT * FROM carrier_chats WHERE session_id=? AND carrier_id=?
  `).get(sessionId, carrierId);

  const cancelTexts = [
    'Замовник щойно скасував вантаж. На жаль, рейс не відбудеться.',
    'Перепрошуємо — замовник скасував. Виходимо з рейсу.',
    'Маємо скасувати — замовник зняв замовлення.',
  ];
  const text = cancelTexts[Math.floor(Math.random() * cancelTexts.length)];
  const nowIso = new Date().toISOString();

  if (chat) {
    const msgs = JSON.parse(chat.messages || '[]');
    msgs.push({
      role: 'student',
      text,
      time: new Date().toLocaleTimeString('uk', { hour: '2-digit', minute: '2-digit' }),
      ts: nowIso,
      isSystem: true,
    });
    db.prepare('UPDATE carrier_chats SET messages=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(msgs), nowIso, chat.id);
  }

  // Скасовуємо ВСІ ЩЕ НЕВИКОНАНІ інциденти для цього рейсу
  const result = db.prepare(`
    UPDATE incidents SET state='cancelled', fired_at=?
    WHERE session_id=? AND letter_id=? AND state='pending'
  `).run(nowIso, sessionId, letterId);

  // Update order_progress state
  db.prepare(`UPDATE order_progress SET state='cancelled_by_client' WHERE session_id=? AND letter_id=?`)
    .run(sessionId, letterId);

  // Resume point +2 — студент діяв правильно
  addResumePoint({
    sessionId, studentId, letterId,
    type: 'informed_carrier_about_cancel',
    impact: 2,
    context: { cancelled_incidents: result.changes },
  });

  /* version НЕ чіпаємо: подія доставляється через пошту/чат, version смикає тільки лектор */

  return { ok: true, message: 'Перевізника повідомлено', cancelled_incidents: result.changes };
}

// При спрацюванні client_cancel_order — створюємо реактивний інцидент:
// "якщо студент не повідомив перевізника за 6 год сим — перевізник пише 'де заявка'"
function scheduleReactiveIfNotInformed({ sessionId, studentId, letterId, scenarioId, carrierChatId, loadDateIso }) {
  // Через 6 год сим — інцидент від перевізника "де адреса?"
  const id = uuidv4();
  const scheduledAt = nowPlus(simHoursToMs(6));
  db.prepare(`
    INSERT INTO incidents (id, session_id, student_id, letter_id, scenario_id, type, state, scheduled_at, payload_json)
    VALUES (?,?,?,?,?,?,'pending',?,?)
  `).run(id, sessionId, studentId, letterId, scenarioId || null,
    'carrier_asks_where_address', scheduledAt,
    JSON.stringify({ carrier_chat_id: carrierChatId, reactive: true }));
  console.log(`[incident-sched] Reactive: 'де заявка?' заплановано для R5`);
}

module.exports = {
  scheduleInitialIncidents,
  scheduleDateMismatchIncidents,
  scheduleReactiveIncidentsCarrierRefused,
  scheduleReactiveIfNotInformed,
  cancelReactiveIncidents,
  runDueIncidents,
  runDueDocumentChecks,
  startCron,
  stopCron,
  addResumePoint,
  findActiveSimpleIncident,
  studentNegotiateCarrier,
  studentNegotiateClient,
  studentResolveSimple,
  shouldAutoOpenSimpleModal,
  handleCertificateSubmission,
  studentCancelTrip,
  SIM_HOUR_MS_REAL,
};
