// server/utils/agreement-checker.js
// AI перевіряє чи дані які студент вписав у форму підтвердження
// відповідають тому що було обговорено у переписці.

// Логіка перевірки:
//
// ── ДЛЯ ПЕРЕВІЗНИКА ──
// Перевізник радо приймає більшу ціну (йому вигідніше),
// тому mismatch ЦІНИ перевіряємо тільки якщо студент вписав МЕНШЕ ніж у переписці.
//
// ── ДЛЯ ЗАМОВНИКА ──
// Замовник радо приймає меншу ціну (йому вигідніше),
// тому mismatch ЦІНИ перевіряємо тільки якщо студент вписав БІЛЬШЕ ніж у переписці.
//
// ── МАРШРУТ і ДАТА ──
// Перевіряємо строго з обох сторін — якщо не співпадає або не обговорено → reject

/** Остання ціна, яку назвав замовник (ai) у переписці. */
function extractLastNamedPrice(chatHistory, fromRoles = ['ai', 'assistant']) {
  const text = String(chatHistory || '');
  // Розбиваємо нарізно якщо є маркери ролей; інакше — увесь текст
  const chunks = [];
  const roleRe = /(?:^|\n)\s*(?:\[)?(ai|assistant|client|замовник|student|user|експедитор)(?:\])?\s*[:：\-]/gim;
  let lastIdx = 0;
  let lastRole = null;
  let m;
  const re = new RegExp(roleRe.source, 'gim');
  const matches = [];
  while ((m = re.exec(text)) !== null) matches.push(m);
  if (matches.length) {
    for (let i = 0; i < matches.length; i++) {
      const role = matches[i][1].toLowerCase();
      const start = matches[i].index + matches[i][0].length;
      const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
      chunks.push({ role, body: text.slice(start, end) });
    }
  } else {
    chunks.push({ role: 'ai', body: text });
  }
  const want = new Set(fromRoles.map(r => r.toLowerCase()));
  // також мапимо українські
  const roleAlias = { замовник: 'ai', client: 'ai', assistant: 'ai', ai: 'ai', student: 'user', user: 'user', експедитор: 'user' };
  let last = null;
  for (const c of chunks) {
    const r = roleAlias[c.role] || c.role;
    if (!want.has(r) && !want.has(c.role)) continue;
    const reNum = /(?:EUR|€|євро|евро)\s*([0-9]{3,5})|([0-9]{3,5})\s*(?:EUR|€|євро|евро)/gi;
    let nm;
    while ((nm = reNum.exec(c.body)) !== null) {
      const v = parseInt(nm[1] || nm[2], 10);
      if (v >= 100 && v <= 50000) last = v;
    }
  }
  return last;
}

/** Чи студентська ціна узгоджена з останньою ціною контрагента в чаті. */
function priceMatchesChat(studentPrice, chatHistory, { side }) {
  const roles = side === 'client' ? ['ai', 'assistant', 'замовник', 'client'] : ['ai', 'assistant', 'carrier', 'перевізник'];
  const last = extractLastNamedPrice(chatHistory, roles);
  if (last == null || studentPrice == null) return { matched: false, last };
  const p = Number(studentPrice);
  if (Math.abs(p - last) <= 50) return { matched: true, last, reason: 'equals_last' };
  // замовник радий меншій; перевізник — більшій
  if (side === 'client' && p <= last + 50) return { matched: true, last, reason: 'client_lower_or_eq' };
  if (side === 'carrier' && p >= last - 50) return { matched: true, last, reason: 'carrier_higher_or_eq' };
  return { matched: false, last };
}

function buildCarrierCheckPrompt({ chatHistory, route, price, date, carrierName }){
  return `Ти — ${carrierName}, перевізник. Ти переписувався з експедитором компанії Docaa у Viber-стилі.

КОНТЕКСТ:
Тобі надіслав експедитор формальне підтвердження угоди з такими даними:
- Маршрут: ${route}
- Ціна: €${price}
- Дата завантаження: ${date}

ТВОЯ ЗАДАЧА:
Уважно проаналізуй усю переписку нижче і дай відповідь у форматі JSON:

{
  "verdict": "approve" | "reject_price" | "reject_route" | "reject_date" | "reject_no_agreement",
  "mismatches": ["price"/"route"/"date"],
  "reply_message": "..."
}

ПРАВИЛА:
1. "approve" — все співпадає з переписки, або ціна вища (тобі вигідніше — погоджуйся). Reply: коротко "Підтверджую. €<сума>, завантаження <дата>. Чекаю від вас деталі по адресі." Українською, неформально, Viber-стиль.

2. "reject_price" — студент вписав ціну МЕНШУ за ту що обговорювалась у переписці. Reply: "У нас же домовились на €<стара ціна>, чому €<нова ціна>? Уточніть." Українською, не агресивно.

3. "reject_route" — маршрут не відповідає тому що обговорювали (або не обговорювали взагалі). Reply: "Стоп, ми ж говорили про <старий маршрут>, а не <новий>. Уточніть." 

4. "reject_date" — дата не відповідає або не обговорювалась явно. Reply: "Дату ми не уточнювали / у нас була інша дата. Уточніть, будь ласка."

5. "reject_no_agreement" — у переписці взагалі не було обговорення цього маршруту/ціни/дати. Тобто студент тисне "Підтвердити" нічого не узгодивши. Reply: "Ми ж нічого не обговорювали детально. Давайте конкретику."

ВАЖЛИВО:
- Перевіряй усю переписку, не лише останні повідомлення.
- Якщо у переписці згадка про "2200-2300 діапазон", то 2300 — це OK для перевізника (він радо візьме більше).
- Якщо студент вписав €2300, а у переписці перевізник погодився на €2200 — це OK для перевізника (більше = краще). Verdict: "approve".
- Якщо студент вписав €2100, а у переписці погодились на €2200 — це reject_price.
- Маршрут має співпадати чітко (місто-місто). Незначні варіації написання (Київ/Kyiv) — ОК.
- Дата якщо не обговорена явно — reject_date. Але якщо було "наступного тижня" і студент вписав дату наступного тижня — це approve.
- Reply_message ЗАВЖДИ українською, неформально, як перевізник у Viber.
- Тільки JSON, без додаткового тексту.

ПЕРЕПИСКА:
${chatHistory}`;
}

function buildClientCheckPrompt({ chatHistory, route, price, date, clientName, originalLetter }){
  return `Ти — ${clientName}, замовник. Ти переписувався з експедитором Docaa.

КОНТЕКСТ ЛИСТА (твій початковий запит):
Маршрут: ${originalLetter.route || '?'}
Фрахт (твоя пропозиція): €${originalLetter.proposedPrice || '?'}
Дата завантаження (з листа): ${originalLetter.loadDate || '?'}

ЕКСПЕДИТОР ПІДТВЕРДЖУЄ УГОДУ з такими даними:
- Маршрут: ${route}
- Ціна: €${price}
- Дата завантаження: ${date}

ТВОЯ ЗАДАЧА:
Проаналізуй переписку і дай відповідь у JSON:

{
  "verdict": "approve" | "reject_price" | "reject_route" | "reject_date" | "reject_no_agreement",
  "mismatches": ["price"/"route"/"date"],
  "reply_message": "..."
}

ПРАВИЛА:
1. "approve" — все співпадає або ціна менша за ту що обговорювали (тобі вигідніше — погоджуйся). Reply: коротко "Підтверджую. €<сума>, завантаження <дата>. Готую заявку, скину на пошту." Українською, ділово.

2. "reject_price" — студент вписав ціну БІЛЬШУ за ту що обговорювалась у переписці. Reply: "У нас же була ціна €<стара>, чому €<нова>?" Українською.

3. "reject_route" — маршрут не відповідає тому що в листі/переписці.

4. "reject_date" — дата не відповідає або не обговорювалась.

5. "reject_no_agreement" — переписка коротка, домовленостей не було.

ВАЖЛИВО:
- Перевіряй усю переписку, не лише останні повідомлення.
- ГОЛОВНЕ для ціни: бери ОСТАННЮ суму, яку ТИ (замовник) назвав або зафіксував у переписці ("фіксуємо", "домовились", "ок, EUR …"). НЕ орієнтуйся лише на початковий лист, якщо в чаті вже була інша узгоджена цифра.
- Якщо студент вписав рівно ту суму (або ±50), яку ти останньою назвав/погодив — Verdict: "approve".
- Якщо студент вписав €2500, а в переписці погодились на €2700 — це OK для тебе (менше = краще для замовника). Verdict: "approve".
- Якщо студент вписав €2900, а ОСТАННЯ твоя узгоджена була €2700 — це reject_price.
- Маршрут має співпадати з листом і переписки.
- Дата — якщо співпадає з листом або уточненими у переписці — OK.
- Reply_message українською, як замовник у листуванні (ділово, без жаргону).
- Тільки JSON, без додаткового тексту.

ПЕРЕПИСКА:
${chatHistory}`;
}

// Парсимо JSON-відповідь AI
function parseAiVerdict(aiText){
  // AI може обернути JSON у markdown ```json...```
  const jsonMatch = aiText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return { verdict: 'reject_no_agreement', mismatches: [], reply_message: 'Помилка обробки. Спробуйте ще раз.', _parse_error: true };
  }
  try {
    const data = JSON.parse(jsonMatch[0]);
    return {
      verdict: data.verdict || 'reject_no_agreement',
      mismatches: data.mismatches || [],
      reply_message: data.reply_message || '',
    };
  } catch (e) {
    return { verdict: 'reject_no_agreement', mismatches: [], reply_message: 'Помилка обробки.', _parse_error: true };
  }
}

module.exports = {
  buildCarrierCheckPrompt,
  buildClientCheckPrompt,
  parseAiVerdict,
  extractLastNamedPrice,
  priceMatchesChat,
};
