// ПД: шаблон 26UA204000923824U2
// 26UA — рік + країна; 204000 — митний пост призначення; 923824 — номер; U2 — суфікс.

const PD_REGEX = /\d{2}UA\d{6}\d{6}[A-Z]\d{1,2}/i;
const PD_FULL = /^\d{2}UA\d{6}\d{6}[A-Z]\d{1,2}$/i;
const CUSTOMS_POOL = ['100000', '204000', '206000', '209000', '305000', '408000', '500000'];

function generatePdNumber({ year, customsPost, serial, suffix } = {}) {
  const yy = String(year != null ? year : 26).replace(/^20/, '').padStart(2, '0').slice(-2);
  const post = String(customsPost || CUSTOMS_POOL[Math.abs(hash('post')) % CUSTOMS_POOL.length]).replace(/\D/g, '').padStart(6, '0').slice(-6);
  const num = String(serial || (100000 + Math.floor(Math.random() * 900000))).replace(/\D/g, '').padStart(6, '0').slice(-6);
  const suf = suffix || `U${1 + Math.floor(Math.random() * 3)}`;
  return `${yy}UA${post}${num}${suf}`.toUpperCase();
}

function hash(s) {
  let h = 0;
  for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

function extractPdNumber(text) {
  const m = String(text || '').toUpperCase().replace(/\s+/g, '').match(PD_REGEX);
  if (!m) return null;
  const n = m[0].toUpperCase();
  return PD_FULL.test(n) ? n : null;
}

function isExactPdMatch(sent, expected) {
  if (!sent || !expected) return false;
  return String(sent).toUpperCase().replace(/\s/g, '') === String(expected).toUpperCase().replace(/\s/g, '');
}

function mentionsPdWithoutNumber(text) {
  if (extractPdNumber(text)) return false;
  const t = String(text || '');
  return /проформ|попередн\w*\s+декларац|(?:^|[^а-яіїєґa-z0-9])пд(?:[^а-яіїєґa-z0-9]|$)/i.test(t);
}

module.exports = {
  PD_REGEX,
  PD_FULL,
  CUSTOMS_POOL,
  generatePdNumber,
  extractPdNumber,
  isExactPdMatch,
  mentionsPdWithoutNumber,
};
