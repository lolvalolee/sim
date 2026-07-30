// Словник логістичних термінів (із тестерського ODS) для промптів AI.
const fs = require('fs');
const path = require('path');

let _cache = null;

function loadDictionary() {
  if (_cache) return _cache;
  const p = path.join(__dirname, 'logistics-dictionary.json');
  try {
    _cache = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    _cache = [];
  }
  return _cache;
}

/** Компактний блок для system-промпту замовника/перевізника */
function buildDictionaryPromptBlock() {
  const entries = loadDictionary();
  if (!entries.length) return '';
  const lines = entries.map(e => {
    const al = (e.aliases || []).length ? ` (= ${(e.aliases || []).join(', ')})` : '';
    return `- ${e.term}${al}: ${e.definition}`;
  });
  return `
=== СЛОВНИК ГАЛУЗІ (говори природно цими словами, не плутай значення) ===
${lines.join('\n')}
Правила:
- «кордон / погран / границя / пункт пропуску» — перетин UA↔ЄС, НЕ митний термінал розмитнення.
- «замитнення» — оформлення на виїзд (експорт); «розмитнення» — очищення на в'їзді (імпорт).
- «завантаження/розвантаження» — склади, не кордон.
- «простій» — платна затримка авто, не просто «чекаємо».
- «довантаження / LTL / догруз» — збірний вантаж, не повний фура-FTL.
- Ролі: замовник платить і дає вантаж; перевізник їде; експедитор (студент) — посередник. Не плутай хто є хто.
`;
}

module.exports = { loadDictionary, buildDictionaryPromptBlock };
