// logic.js — pure date logic + Hebrew phrase parser. Works in the browser and in Node.
// All dates are calendar strings 'YYYY-MM-DD'. "Today" is always computed in Asia/Jerusalem.
(function (root) {
  'use strict';
  const TZ = 'Asia/Jerusalem';

  // ---------- calendar helpers (no time-of-day, so DST can never shift a date) ----------
  function pad(n) { return String(n).padStart(2, '0'); }
  function fmt(y, m, d) { return y + '-' + pad(m) + '-' + pad(d); }
  function parts(s) { const [y, m, d] = s.split('-').map(Number); return { y, m, d }; }
  function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
  function addDays(s, n) {
    const { y, m, d } = parts(s);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return fmt(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
  }
  function dow(s) { const { y, m, d } = parts(s); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); } // 0 = Sunday
  function diffDays(a, b) { // b - a in days
    const A = parts(a), B = parts(b);
    return Math.round((Date.UTC(B.y, B.m - 1, B.d) - Date.UTC(A.y, A.m - 1, A.d)) / 86400000);
  }
  function addMonthsAnchored(s, n, anchorDay) {
    const { y, m } = parts(s);
    let mm = m - 1 + n;
    const yy = y + Math.floor(mm / 12);
    mm = ((mm % 12) + 12) % 12;
    const dd = Math.min(anchorDay, daysInMonth(yy, mm + 1));
    return fmt(yy, mm + 1, dd);
  }
  function todayIL(now) {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(now || new Date());
    const g = t => p.find(x => x.type === t).value;
    return g('year') + '-' + g('month') + '-' + g('day');
  }
  function isValidDate(y, m, d) { return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m); }

  // ---------- recurrence ----------
  // rule: { freq: 'daily'|'weekly'|'monthly', interval: n, anchorDay?: 1..31 }
  function step(rule, s) {
    const n = Math.max(1, Number(rule.interval) || 1);
    if (rule.freq === 'daily') return addDays(s, n);
    if (rule.freq === 'weekly') return addDays(s, 7 * n);
    if (rule.freq === 'monthly') return addMonthsAnchored(s, n, rule.anchorDay || parts(s).d);
    throw new Error('unknown freq ' + rule.freq);
  }
  // Next occurrence: the first schedule date strictly after today (fast-forward over missed periods).
  // Steps from the series' scheduled date, never from the completion date or a postponed date.
  function nextOccurrence(rule, scheduled, today) {
    let s = step(rule, scheduled);
    let guard = 0;
    while (s <= today) { s = step(rule, s); if (++guard > 5000) throw new Error('runaway'); }
    return s;
  }
  function ruleToText(rule) {
    if (!rule) return '';
    const n = Number(rule.interval) || 1;
    if (rule.freq === 'daily') return n === 1 ? 'כל יום' : 'כל ' + n + ' ימים';
    if (rule.freq === 'weekly') return n === 1 ? 'כל שבוע' : n === 2 ? 'כל שבועיים' : 'כל ' + n + ' שבועות';
    if (rule.freq === 'monthly') return n === 1 ? 'כל חודש' : n === 2 ? 'כל חודשיים' : 'כל ' + n + ' חודשים';
    return '';
  }
  function encodeRule(rule) { return rule ? rule.freq + ':' + (rule.interval || 1) + (rule.anchorDay ? ':' + rule.anchorDay : '') : ''; }
  function decodeRule(str) {
    if (!str) return null;
    const [freq, interval, anchorDay] = String(str).split(':');
    if (!['daily', 'weekly', 'monthly'].includes(freq)) return null;
    // clamp: a malformed rule (typed in the sheet, or from an old version) must never break "done"
    const iv = Math.floor(Number(interval));
    const r = { freq, interval: iv >= 1 && iv <= 999 ? iv : 1 };
    const ad = Math.floor(Number(anchorDay));
    if (anchorDay && ad >= 1 && ad <= 31) r.anchorDay = ad;
    return r;
  }

  // ---------- search ----------
  // Case, niqqud, final letters, quote marks (" vs ״, ' vs ׳), dashes, dots and spaces never decide a match.
  const FINALS = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };
  function normSearch(s) {
    return String(s == null ? '' : s).normalize('NFKD')
      .replace(/[\u0591-\u05C7\u0300-\u036f]/g, '')
      .replace(/[ךםןףץ]/g, c => FINALS[c])
      .replace(/[׳״"'`\u2018\u2019\u201C\u201D\-\u2010-\u2015_.\s]/g, '')
      .toLowerCase();
  }

  // ---------- Hebrew date phrases ----------
  const DAY_LETTERS = { 'א': 0, 'ב': 1, 'ג': 2, 'ד': 3, 'ה': 4, 'ו': 5, 'ש': 6 };
  const DAY_NAMES = { 'ראשון': 0, 'שני': 1, 'שלישי': 2, 'רביעי': 3, 'חמישי': 4, 'שישי': 5, 'שבת': 6 };
  const G = "[׳'`]?"; // optional geresh
  const B = '(?<=^|[\\s,(])';           // start boundary
  const E = '(?=$|[\\s,.!?)])';          // end boundary

  function nextWeekday(today, target) { // same weekday as today -> next week
    let delta = (target - dow(today) + 7) % 7;
    if (delta === 0) delta = 7;
    return addDays(today, delta);
  }

  // Each matcher: regex (without prefix) + resolver(match, today) -> date or null
  const EXPRS = [
    { re: 'מחרתיים', f: (m, t) => addDays(t, 2) },
    { re: 'מחר', f: (m, t) => addDays(t, 1) },
    { re: 'היום', f: (m, t) => t },
    { re: 'סוף\\s+החודש', f: (m, t) => { const p = parts(t); return fmt(p.y, p.m, daysInMonth(p.y, p.m)); } },
    { re: 'שבוע\\s+הבא', f: (m, t) => nextWeekday(t, 0) },
    { re: 'עוד\\s+שבוע', f: (m, t) => addDays(t, 7) },
    { re: 'עוד\\s+חודש', f: (m, t) => { const p = parts(t); return addMonthsAnchored(t, 1, p.d); } },
    { re: 'עוד\\s+(\\d{1,3})\\s+ימים', f: (m, t) => addDays(t, Number(m[1])) },
    { re: 'יום\\s+(ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת)', f: (m, t) => nextWeekday(t, DAY_NAMES[m[1]]) },
    { re: 'יום\\s+([אבגדהוש])' + G, f: (m, t) => nextWeekday(t, DAY_LETTERS[m[1]]) },
    { re: '(\\d{1,2})[./](\\d{1,2})(?:[./](\\d{2}|\\d{4}))?', f: (m, t) => {
        const d = Number(m[1]), mo = Number(m[2]);
        const tp = parts(t);
        if (m[3]) { let y = Number(m[3]); if (y < 100) y += 2000; return isValidDate(y, mo, d) ? fmt(y, mo, d) : null; }
        let y = tp.y;
        if (!isValidDate(y, mo, d)) { y += 1; if (!isValidDate(y, mo, d)) return null; }
        let s = fmt(y, mo, d);
        if (s < t) { y += 1; if (!isValidDate(y, mo, d)) return null; s = fmt(y, mo, d); }
        return s;
      } },
  ];
  // bare day names only count when preceded by ב/עד (e.g. "בשבת", "עד שישי"), since "שני" is also "second"
  const BARE_NAMES = { re: '(ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת)', f: (m, t) => nextWeekday(t, DAY_NAMES[m[1]]) };

  function normalize(text) {
    return String(text || '').replace(/[׳’]/g, "'").replace(/[״”“]/g, '"').replace(/\s+/g, ' ').trim();
  }

  // Returns { title, mustBy, planned, matched } — mustBy when the phrase is preceded by "עד", otherwise planned.
  function parseHebrew(input, today) {
    const text = normalize(input);
    const found = [];
    const scan = (list, prefixRe, requirePrefix) => {
      for (const ex of list) {
        const re = new RegExp(B + '(' + prefixRe + ')' + (requirePrefix ? '' : '?') + ex.re + E, 'g');
        let m;
        while ((m = re.exec(text)) !== null) {
          const prefix = (m[1] || '').trim();
          const date = ex.f([m[0]].concat(m.slice(2)), today);
          if (!date) continue;
          const s = m.index, e = m.index + m[0].length;
          if (found.some(f => !(e <= f.start || s >= f.end))) continue;
          found.push({ start: s, end: e, kind: prefix.startsWith('עד') ? 'mustBy' : 'planned', date });
        }
      }
    };
    scan(EXPRS, 'עד\\s+|ב-?|ל-?', false);
    scan([BARE_NAMES], 'עד\\s+|ב-?', true);
    found.sort((a, b) => a.start - b.start);
    let mustBy = null, planned = null;
    for (const f of found) {
      if (f.kind === 'mustBy' && !mustBy) mustBy = f.date;
      if (f.kind === 'planned' && !planned) planned = f.date;
    }
    // Separators (dash, comma) are removed only where a date phrase was cut out, so a title the
    // user starts with "-" or "+" keeps it: "- לקנות חלב" stays as typed, "לקנות חלב - מחר" loses the dash.
    const SEP = '[\\s,\\-–]+';
    const parts = []; let last = 0;
    for (const f of found) { parts.push(text.slice(last, f.start)); last = f.end; }
    parts.push(text.slice(last));
    const title = parts.map((seg, i) => {
      if (i > 0) seg = seg.replace(new RegExp('^' + SEP), ' ');
      if (i < parts.length - 1) seg = seg.replace(new RegExp(SEP + '$'), ' ');
      return seg;
    }).join(' ').replace(/\s+/g, ' ').replace(/\s+([,.!?])/g, '$1').trim();
    return { title, mustBy, planned, matched: found.length > 0 };
  }

  // ---------- Today view classification ----------
  // tiers: 1 overdue mustBy, 2 mustBy within n days, 3 planned <= today, 4 important, 5 other
  function tierOf(task, today, n) {
    if (task.mustBy && task.mustBy < today) return 1;
    if (task.mustBy && diffDays(today, task.mustBy) <= n) return 2;
    if (task.planned && task.planned <= today) return 3;
    if (task.important) return 4;
    return 5;
  }
  function sortKey(task) { return task.mustBy || task.planned || '9999-12-31'; }

  const api = { todayIL, addDays, dow, diffDays, daysInMonth, addMonthsAnchored, step, nextOccurrence,
    ruleToText, encodeRule, decodeRule, parseHebrew, tierOf, sortKey, nextWeekday, normSearch };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Logic = api;
})(typeof window !== 'undefined' ? window : globalThis);
