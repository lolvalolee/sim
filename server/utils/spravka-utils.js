// Курс EUR/UAH для довідки: день завантаження або розвантаження (rate_basis з листа).

const DEFAULT_RATES = [41.5, 41.65, 41.8, 41.7, 41.9, 42.05, 41.95, 42.1];

function parseDmy(s) {
  const [d, m, y] = String(s || '').split('.').map(Number);
  if (!d || !m || !y) return null;
  return new Date(y, m - 1, d);
}

function dmyToSimDay(startDmy, targetDmy) {
  const start = parseDmy(startDmy);
  const target = parseDmy(targetDmy);
  if (!start || !target) return 1;
  start.setHours(0, 0, 0, 0);
  target.setHours(0, 0, 0, 0);
  return Math.max(1, Math.round((target - start) / 86400000) + 1);
}

function parseRates(json) {
  try {
    const r = JSON.parse(json || '[]');
    return Array.isArray(r) && r.length ? r.map(Number) : DEFAULT_RATES.slice();
  } catch (e) {
    return DEFAULT_RATES.slice();
  }
}

function rateForSimDay(rates, simDay1based) {
  const idx = Math.max(0, (simDay1based || 1) - 1);
  const arr = rates.length ? rates : DEFAULT_RATES;
  if (idx < arr.length) return arr[idx];
  return arr[arr.length - 1];
}

function normalizeRateBasis(rateBasis) {
  const basis = String(rateBasis || 'завантаження').toLowerCase();
  return basis.includes('розван') ? 'розвантаження' : 'завантаження';
}

/** Витягнути з тексту переписки, на який день домовились фіксувати курс. */
function detectRateBasisFromText(text) {
  const t = String(text || '');
  if (/курс[^.!?\n]{0,40}(?:на\s+)?(?:день|дату)\s+розвантаж|фіксу\w*\s+на\s+(?:день|дату)\s+розвантаж|(?:день|дата)\s+розвантаж[^.!?\n]{0,20}курс/i.test(t)) {
    return 'розвантаження';
  }
  if (/курс[^.!?\n]{0,40}(?:на\s+)?(?:день|дату)\s+завантаж|фіксу\w*\s+на\s+(?:день|дату)\s+завантаж|(?:день|дата)\s+завантаж[^.!?\n]{0,20}курс/i.test(t)) {
    return 'завантаження';
  }
  return null;
}

function getExpectedFreightRate({ startDate, ratesJson, rateBasis, loadDate, unloadDate }) {
  const useUnload = normalizeRateBasis(rateBasis) === 'розвантаження';
  const dateStr = useUnload ? (unloadDate || loadDate) : (loadDate || unloadDate);
  let simDay = dmyToSimDay(startDate, dateStr);
  const rates = parseRates(ratesJson);
  // Дата поза вікном симуляції (інший рік у листі) — кламп до довжини курсів
  if (simDay > rates.length + 2) {
    const altYears = [2024, 2025, 2026, 2027];
    const start = parseDmy(startDate);
    const target = parseDmy(dateStr);
    if (start && target) {
      let best = simDay;
      for (const y of altYears) {
        const t = new Date(y, target.getMonth(), target.getDate());
        t.setHours(0, 0, 0, 0);
        const s = new Date(start);
        s.setHours(0, 0, 0, 0);
        const d = Math.round((t - s) / 86400000) + 1;
        if (d >= 1 && d <= rates.length + 2 && Math.abs(d - 1) < Math.abs(best - 1)) best = d;
      }
      simDay = best;
    }
  }
  simDay = Math.max(1, Math.min(simDay, Math.max(rates.length, 8)));
  return {
    expected_rate: rateForSimDay(rates, simDay),
    rate_date: dateStr || null,
    sim_day: simDay,
    rate_basis: useUnload ? 'розвантаження' : 'завантаження',
  };
}

module.exports = {
  DEFAULT_RATES,
  dmyToSimDay,
  parseRates,
  rateForSimDay,
  normalizeRateBasis,
  detectRateBasisFromText,
  getExpectedFreightRate,
};
