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

function getExpectedFreightRate({ startDate, ratesJson, rateBasis, loadDate, unloadDate }) {
  const basis = String(rateBasis || 'завантаження').toLowerCase();
  const useUnload = basis.includes('розван');
  const dateStr = useUnload ? (unloadDate || loadDate) : (loadDate || unloadDate);
  const simDay = dmyToSimDay(startDate, dateStr);
  const rates = parseRates(ratesJson);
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
  getExpectedFreightRate,
};
