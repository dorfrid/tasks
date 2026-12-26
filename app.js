/* app.js — local-first task app. Data lives in localStorage and syncs to Google Sheets through Apps Script. */
(function () {
  'use strict';
  const L = window.Logic;
  const LS = 'tasks.v1';
  const $ = s => document.querySelector(s);
  const ST = { OPEN: 'פתוח', WAIT: 'ממתין', DONE: 'הושלם', CANCEL: 'בוטל', SKIP: 'דולג' };
  const CLOSED = [ST.DONE, ST.CANCEL, ST.SKIP];

  // ---------------- state ----------------
  let db = load();
  function fresh() { return { tasks: {}, queue: [], rejected: [], since: 0, settings: { url: '', token: '', n: 3, k: 10 }, lastSync: 0, lastError: '' }; }
  function load() {
    try {
      const d = JSON.parse(localStorage.getItem(LS) || '{}');
      const o = Object.assign(fresh(), d);
      if (!Array.isArray(o.rejected)) o.rejected = [];
      return o;
    } catch (e) { return fresh(); }
  }
  function save() { try { localStorage.setItem(LS, JSON.stringify(db)); } catch (e) { toast('שמירה במכשיר נכשלה'); } }
  const SAFE_ID = /^(?!(?:constructor|prototype)$)[A-Za-z0-9-]{1,64}$/;
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2));
  const today = () => L.todayIL();
  // fields that come from the server/sheet are used as object keys; only known values are allowed
  const RF = f => (f === 'mustBy' || f === 'planned') ? f : '';
  const taskById = id => (SAFE_ID.test(String(id)) && Object.prototype.hasOwnProperty.call(db.tasks, id)) ? db.tasks[id] : null;
  let view = 'today';
  let showAllDecisions = false;
  let showArchive = false;
  let query = '';

  // A change = field patch. base = the value this device last saw (lets the server detect real conflicts).
  function change(id, fields, opts) {
    const t = db.tasks[id] || {};
    const base = {};
    Object.keys(fields).forEach(k => { base[k] = t[k] === undefined ? null : t[k]; });
    const isNew = !!(opts && opts.isNew);
    db.tasks[id] = Object.assign({}, t, fields, { id }, isNew ? {} : { touched: true });
    const rj = db.rejected.find(c => c.id === id);
    if (rj) { Object.assign(rj.fields, fields); rj.ts = Date.now(); save(); renderSync(); return; }
    const q = db.queue.find(c => c.id === id);
    if (q) { Object.assign(q.fields, fields); Object.keys(base).forEach(k => { if (!(k in q.base)) q.base[k] = base[k]; }); q.ts = Date.now(); }
    else db.queue.push({ id, fields: Object.assign({}, fields), base: isNew ? {} : base, ts: Date.now(), isNew });
    // offline net-out: a task created and cancelled before it ever reached the server is dropped entirely
    const q2 = db.queue.find(c => c.id === id);
    if (q2 && q2.isNew && fields.status === ST.CANCEL) { db.queue = db.queue.filter(c => c.id !== id); delete db.tasks[id]; }
    save();
    scheduleSync();
  }

  // ---------------- task operations ----------------
  function createTask(p) {
    const id = uid();
    const t = { title: p.title, mustBy: p.mustBy || null, planned: p.planned || null, important: !!p.important,
      status: ST.OPEN, createdAt: Date.now(), rule: '', ruleField: '', seriesId: '', scheduled: null, spawnedId: '', doneAt: null };
    if (p.rule) {
      const field = t.mustBy ? 'mustBy' : 'planned';
      if (!t[field]) t[field] = today();
      const r = Object.assign({}, p.rule);
      if (r.freq === 'monthly') r.anchorDay = Number(t[field].slice(8, 10));
      t.rule = L.encodeRule(r); t.ruleField = field; t.seriesId = uid(); t.scheduled = t[field];
    }
    change(id, t, { isNew: true });
    if (!inToday(t, today(), db.settings.n)) toast('נשמר · יופיע ברשימת היום כשיתקרב · כרגע ב"כל המשימות"');
    return id;
  }
  function closeTask(id, status) {
    const t = db.tasks[id]; if (!t) return;
    const f = { status, doneAt: status === ST.DONE ? Date.now() : null };
    const rule = L.decodeRule(t.rule);
    const rf = RF(t.ruleField) || 'planned';
    let spawnFailed = false;
    if (rule && (status === ST.DONE || status === ST.SKIP) && !t.spawnedId) {
      // a broken rule or date (e.g. edited by hand in the sheet) must never stop the task from being closed
      let nextDate = null;
      try { nextDate = L.nextOccurrence(rule, t.scheduled || t[rf] || today(), today()); } catch (e) { nextDate = null; }
      if (nextDate && /^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
        const nid = uid();
        const n = { title: t.title, important: !!t.important, status: ST.OPEN, createdAt: Date.now(), rule: t.rule, ruleField: rf,
          seriesId: t.seriesId, scheduled: nextDate, spawnedId: '', doneAt: null, mustBy: null, planned: null };
        n[rf] = nextDate;
        change(nid, n, { isNew: true });
        f.spawnedId = nid;
      } else spawnFailed = true;
    }
    change(id, f);
    if (spawnFailed) toast('המשימה נסגרה, אבל כלל החזרה שלה פגום ולכן לא נוצר מופע הבא');
    else if (status === ST.DONE) toast('בוצע' + (f.spawnedId ? ' · המופע הבא נוצר' : ''));
    else if (status === ST.SKIP) toast('דולג · המופע הבא נוצר', { label: 'שחזור', fn: () => undoDone(id) });
    render();
  }
  function undoDone(id) {
    const t = db.tasks[id]; if (!t) return;
    const f = { status: ST.OPEN, doneAt: null };
    if (t.spawnedId) {
      const n = taskById(t.spawnedId);
      if (n && n.status === ST.OPEN && !n.touched) { change(n.id, { status: ST.CANCEL }); f.spawnedId = ''; }
      else if (n) toast('המופע הבא כבר שונה, לכן הוא לא בוטל');
    }
    change(id, f);
    render();
  }
  function setPlanned(id, date) { change(id, { planned: date }); toast('נדחה ל-' + dm(date)); render(); }

  // ---------------- view model ----------------
  function openTasks() { return Object.values(db.tasks).filter(t => t.status === ST.OPEN || !t.status); }
  function inToday(t, td, n) {
    const tier = L.tierOf(t, td, n);
    if (tier <= 4) return true;
    return !t.mustBy && !t.planned; // undated "other" tasks stay visible; future-dated ones live in "all"
  }
  function overdueUndecided(td) { return openTasks().filter(t => t.mustBy && t.mustBy < td && t.planned !== td); }

  // ---------------- rendering ----------------
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function dm(s) { if (!s) return ''; const [y, m, d] = s.split('-'); return Number(d) + '/' + Number(m); }
  const DOW = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
  function niceDate(s, td) {
    if (!s) return '';
    const d = L.diffDays(td, s);
    if (d === 0) return 'היום'; if (d === 1) return 'מחר'; if (d === -1) return 'אתמול';
    if (d > 1 && d < 7) return 'יום ' + DOW[L.dow(s)];
    return dm(s);
  }

  // While the user is typing in the page (search, settings) or a sheet is open, a background sync only
  // refreshes the header; the full screen is redrawn on the next user action.
  function busyTyping() {
    const a = document.activeElement;
    return $('#sheet').classList.contains('open') || (a && a.closest && a.closest('#main') && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName));
  }
  function render() {
    const td = today();
    $('#hDate').textContent = 'יום ' + DOW[L.dow(td)] + ', ' + dm(td);
    document.querySelectorAll('nav button').forEach(b => { const on = b.dataset.view === view; b.classList.toggle('on', on); if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
    $('#fab').classList.toggle('hidden', view === 'settings');
    renderSync();
    if (!db.settings.url || !db.settings.token) { if (view !== 'settings') { view = 'settings'; return render(); } }
    if (view === 'today') renderToday(td);
    else if (view === 'all') renderAll(td);
    else renderSettings();
  }

  // The header must never claim "synced" when it is not: offline, in flight, failed and stale are all shown.
  const plural = (n, one, many) => n === 1 ? one : n + ' ' + many;
  function ago(ms) {
    const h = Math.floor(ms / 36e5);
    if (h < 24) return h <= 1 ? 'לפני שעה' : 'לפני ' + h + ' שעות';
    const d = Math.floor(h / 24);
    return d === 1 ? 'אתמול' : 'לפני ' + d + ' ימים';
  }
  function renderSync() {
    const dot = $('#syncDot'), txt = $('#syncTxt');
    const n = db.queue.length, off = !navigator.onLine, age = db.lastSync ? Date.now() - db.lastSync : 0;
    let cls, t;
    if (off) { cls = 'none'; t = 'אין רשת' + (n ? ' · ' + plural(n, 'שינוי אחד ממתין', 'ממתינים') : ''); }
    else if (syncing) { cls = 'pending'; t = 'מסנכרן…'; }
    else if (db.lastError) { cls = 'err'; t = 'לא מסונכרן'; }
    else if (db.rejected.length) { cls = 'err'; t = plural(db.rejected.length, 'שינוי אחד נדחה', 'שינויים נדחו'); }
    else if (n) { cls = 'pending'; t = 'ממתין לסנכרון'; }
    else if (!db.lastSync) { cls = 'none'; t = ''; }
    else if (age > 36e5) { cls = 'pending'; t = 'עודכן ' + ago(age); }
    else { cls = ''; t = 'מסונכרן'; }
    dot.className = 'dot' + (cls ? ' ' + cls : '');
    txt.textContent = t;
  }

  function taskRow(t, td, opts) {
    const tier = L.tierOf(t, td, db.settings.n);
    const tags = [];
    if (t.mustBy) tags.push(`<span class="tag ${t.mustBy < td ? 'red' : tier === 2 ? 'red' : ''}">${t.mustBy < td ? 'באיחור · ' : ''}עד ${esc(niceDate(t.mustBy, td))}</span>`);
    if (t.planned && !(t.planned <= td && !t.mustBy && opts.today)) tags.push(`<span class="tag ${t.planned <= td ? 'amber' : ''}">${esc(niceDate(t.planned, td))}</span>`);
    if (t.important) tags.push('<span class="tag">חשוב</span>');
    if (t.rule) tags.push(`<span class="tag">↻ ${esc(L.ruleToText(L.decodeRule(t.rule)))}</span>`);
    if (t.status === ST.WAIT) tags.push('<span class="tag">ממתין</span>');
    if (opts.archive && CLOSED.includes(t.status)) tags.push(`<span class="tag">${esc(t.status)}</span>`);
    const cls = opts.today ? 't' + tier : '';
    return `<div class="row ${cls}" data-id="${esc(t.id)}">
      <div class="actions"><button class="a1" data-act="tomorrow" tabindex="-1">מחר</button><button class="a2" data-act="sunday" tabindex="-1">ראשון</button><button class="a3" data-act="pick" tabindex="-1">תאריך</button></div>
      <div class="row-inner">
        <button class="check" data-act="done" aria-label="סימון בוצע"></button>
        <div class="body" data-act="edit" role="button" tabindex="0"><div class="title" dir="auto">${esc(t.title)}</div>${tags.length ? '<div class="meta">' + tags.join('') + '</div>' : ''}</div>
      </div></div>`;
  }

  function renderToday(td) {
    $('#hTitle').textContent = 'היום';
    const n = db.settings.n, k = db.settings.k;
    const all = openTasks();
    const overIds = new Set(overdueUndecided(td).map(t => t.id));
    const cand = all.filter(t => inToday(t, td, n) && !overIds.has(t.id))
      .sort((a, b) => (L.tierOf(a, td, n) - L.tierOf(b, td, n)) || L.sortKey(a).localeCompare(L.sortKey(b)) || (a.createdAt || 0) - (b.createdAt || 0));
    const shown = cand.slice(0, k);
    const over = overdueUndecided(td);
    const doneToday = Object.values(db.tasks).filter(t => t.status === ST.DONE && t.doneAt && L.todayIL(new Date(t.doneAt)) === td);
    const waiting = Object.values(db.tasks).filter(t => t.status === ST.WAIT).length;

    const overdueCount = all.filter(t => t.mustBy && t.mustBy < td).length;
    const st = $('#status');
    st.classList.remove('hidden');
    st.classList.toggle('bad', overdueCount > 0);
    st.textContent = (overdueCount ? 'באיחור: ' + overdueCount : 'אין איחורים') + ' · להיום: ' + (shown.length + over.length) +
      (cand.length > k ? ' · לא מוצגות: ' + (cand.length - k) : '') + (waiting ? ' · ממתינות: ' + waiting : '');

    let h = '';
    if (over.length) {
      const list = (over.length > 3 && !showAllDecisions) ? [] : over;
      h += `<div class="card decision"><div class="head"><span>${over.length} עם מועד חובה שעבר · להחליט</span>
        ${over.length > 3 ? `<button class="undo" data-act="toggleDecisions">${showAllDecisions ? 'צמצום' : 'הצגה'}</button>` : ''}</div>`;
      list.forEach(t => {
        h += `<div class="drow" data-id="${esc(t.id)}"><div class="t" dir="auto">${esc(t.title)}</div>
          <div class="m">מועד החובה היה ${esc(dm(t.mustBy))}</div>
          <div class="btns"><button class="primary" data-act="dToday">להיום</button><button data-act="dDate">תאריך חדש</button><button data-act="dCancel">בוטל</button></div></div>`;
      });
      h += '</div>';
    }
    if (shown.length) h += '<div class="card" id="list">' + shown.map(t => taskRow(t, td, { today: true })).join('') + '</div>';
    else {
      // first run on a new device: the sheet may hold tasks that have not arrived yet
      const firstLoad = !db.lastSync && !Object.keys(db.tasks).length;
      const msg = firstLoad ? (db.lastError ? 'לא הצלחתי לטעון את המשימות מהגיליון: ' + db.lastError : 'טוען משימות מהגיליון…')
        : all.length ? 'אין משימות להיום.' : 'אין משימות פתוחות. לחיצה על + מוסיפה משימה.';
      h += `<div class="card"><div class="empty">${esc(msg)}</div></div>`;
    }
    if (cand.length > k) h += `<button class="more" data-act="goAll">עוד ${cand.length - k} ברשימה המלאה</button>`;
    if (doneToday.length) {
      h += '<div class="section-title">בוצעו היום</div><div class="card">' + doneToday.map(t =>
        `<div class="row done" data-id="${esc(t.id)}"><div class="row-inner"><button class="check on" data-act="undo" aria-label="ביטול בוצע"></button>
         <div class="body"><div class="title" dir="auto">${esc(t.title)}</div></div><button class="undo" data-act="undo">ביטול</button></div></div>`).join('') + '</div>';
    }
    $('#main').innerHTML = h;
  }

  function renderAll(td) {
    $('#hTitle').textContent = 'כל המשימות';
    $('#status').classList.add('hidden');
    const nq = L.normSearch(query);
    const hit = t => !nq || L.normSearch(t.title).includes(nq);
    let rows = Object.values(db.tasks).filter(t => (showArchive || !CLOSED.includes(t.status)) && hit(t));
    // a match that only exists in the hidden archive is pointed out instead of a bare "nothing found"
    const inArchive = nq && !showArchive ? Object.values(db.tasks).filter(t => CLOSED.includes(t.status) && hit(t)).length : 0;
    const groups = [
      ['קרוב', t => !CLOSED.includes(t.status) && t.status !== ST.WAIT && (t.mustBy || t.planned) && L.diffDays(td, L.sortKey(t)) <= 7],
      ['בהמשך', t => !CLOSED.includes(t.status) && t.status !== ST.WAIT && (t.mustBy || t.planned) && L.diffDays(td, L.sortKey(t)) > 7],
      ['בלי תאריך', t => !CLOSED.includes(t.status) && t.status !== ST.WAIT && !t.mustBy && !t.planned],
      ['ממתין לאחרים', t => t.status === ST.WAIT],
      ['ארכיון', t => CLOSED.includes(t.status)],
    ];
    let h = `<div class="search"><input class="field" id="q" type="search" enterkeyhint="search" placeholder="חיפוש" aria-label="חיפוש משימות" value="${esc(query)}"></div>
      <div class="opts" style="margin:6px"><button class="toggle ${showArchive ? 'on' : ''}" data-act="archive" aria-pressed="${showArchive}">כולל ארכיון</button></div>`;
    let any = false, total = 0;
    groups.forEach(([name, fn]) => {
      const g = rows.filter(fn).sort((a, b) => L.sortKey(a).localeCompare(L.sortKey(b)));
      if (!g.length) return; any = true; total += g.length;
      h += `<div class="section-title">${name} · ${g.length}</div><div class="card">` + g.map(t => taskRow(t, td, { archive: true })).join('') + '</div>';
    });
    if (!any) h += inArchive
      ? `<div class="card"><div class="empty">לא נמצאו משימות פתוחות · ${inArchive} בארכיון<br><button class="undo" data-act="archive">הצגת הארכיון</button></div></div>`
      : '<div class="card"><div class="empty">לא נמצאו משימות.</div></div>';
    $('#main').innerHTML = h;
    announce(nq ? (total ? 'נמצאו ' + total : 'לא נמצאו משימות') : '');
    const qi = $('#q');
    qi.addEventListener('input', () => { query = qi.value; const pos = qi.selectionStart; renderAll(td); const n = $('#q'); n.focus(); n.setSelectionRange(pos, pos); });
  }

  function renderSettings() {
    $('#hTitle').textContent = 'הגדרות';
    $('#status').classList.add('hidden');
    const s = db.settings;
    const last = db.lastSync ? new Date(db.lastSync).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' }) : 'עדיין לא';
    $('#main').innerHTML = `<div class="settings">
      <div class="section-title">חיבור לגיליון</div>
      <div class="card">
        <label class="l" for="sUrl">כתובת השרת (Web app URL)</label><input class="field" id="sUrl" dir="ltr" type="url" inputmode="url" aria-describedby="sUrlErr" value="${esc(s.url)}" placeholder="https://script.google.com/macros/s/.../exec"><div class="err" id="sUrlErr" role="alert"></div>
        <label class="l" for="sTok">מפתח גישה</label><input class="field" id="sTok" dir="ltr" value="${esc(s.token)}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" aria-describedby="sTokErr"><div class="err" id="sTokErr" role="alert"></div>
        <div class="hint">סנכרון אחרון: ${esc(last)}</div>
        ${db.lastError ? `<div class="hint">שגיאה אחרונה: <span dir="auto">${esc(db.lastError)}</span></div>` : ''}
        ${db.rejected.length ? `<div class="err">${plural(db.rejected.length, 'שינוי אחד נדחה', 'שינויים נדחו')} על ידי השרת ולא נשמרו בגיליון.</div>
          <div class="opts"><button class="toggle" id="rjRetry">לנסות שוב</button><button class="toggle" id="rjDrop">לוותר עליהם</button></div>` : ''}
        <button class="save" id="sSave" style="margin-top:12px">שמירה וסנכרון</button>
      </div>
      <div class="section-title">רשימת היום</div>
      <div class="card">
        <div class="grid2">
          <div><label class="l" for="sN">סף ימים למועד חובה</label><input class="field" id="sN" type="number" inputmode="numeric" min="0" max="30" value="${esc(s.n)}"></div>
          <div><label class="l" for="sK">כמה משימות להציג</label><input class="field" id="sK" type="number" inputmode="numeric" min="3" max="50" value="${esc(s.k)}"></div>
        </div>
      </div>
      <div class="hint" style="margin:14px 8px">משימות ממתינות לשליחה: ${db.queue.length}</div>
    </div>`;
    const clamp = (v, lo, hi, def) => { const x = Math.round(Number(v)); return Number.isFinite(x) && v !== '' ? Math.min(hi, Math.max(lo, x)) : def; };
    $('#sSave').onclick = () => {
      const url = $('#sUrl').value.trim(), tok = $('#sTok').value.trim();
      const bad = !/^https:\/\/script\.google\.com\/.+\/exec$/.test(url);
      $('#sUrl').setAttribute('aria-invalid', bad ? 'true' : 'false');
      // the expected URL sits on its own LTR line so mixed text never reorders
      $('#sUrlErr').innerHTML = bad ? 'כתובת לא תקינה. הפורמט הנכון:<div dir="ltr" style="text-align:left">https://script.google.com/…/exec</div>' : '';
      $('#sTok').setAttribute('aria-invalid', tok ? 'false' : 'true');
      $('#sTokErr').textContent = tok ? '' : 'צריך להזין מפתח גישה';
      if (bad) { $('#sUrl').focus(); return; }
      if (!tok) { $('#sTok').focus(); return; }
      s.url = url; s.token = tok;
      s.n = clamp($('#sN').value, 0, 30, 3); s.k = clamp($('#sK').value, 3, 50, 10);
      const btn = $('#sSave'); btn.disabled = true; btn.textContent = 'מסנכרן…';
      db.since = 0; save();
      sync(true).then(() => { if (!db.lastError && navigator.onLine) view = 'today'; render(); });
    };
    if ($('#rjRetry')) $('#rjRetry').onclick = () => {
      db.rejected.forEach(c => { if (!db.queue.some(q => q.id === c.id)) db.queue.push(c); });
      db.rejected = []; save(); render(); sync(true);
    };
    if ($('#rjDrop')) $('#rjDrop').onclick = () => {
      // tasks that never reached the sheet disappear; edits to existing tasks are replaced by the sheet's copy
      db.rejected.forEach(c => { if (c.isNew) delete db.tasks[c.id]; });
      db.rejected = []; db.since = 0; save(); render(); sync(true);
    };
  }

  // ---------------- capture / edit sheet ----------------
  const RULES = [['', 'בלי חזרה'], ['daily:1', 'כל יום'], ['weekly:1', 'כל שבוע'], ['monthly:1', 'כל חודש'], ['monthly:2', 'כל חודשיים'], ['monthly:3', 'כל 3 חודשים']];
  function dfmt(v) { if (!v) return 'ללא'; const [y, m, d] = v.split('-'); return `${+d}.${+m}.${y}`; }
  function dateField(id, label, v) {
    return `<div><label class="l" for="${id}">${label}</label><div class="field dbox"><span class="dval${v ? '' : ' dval-empty'}">${esc(dfmt(v))}</span><input id="${id}" type="date" value="${esc(v || '')}"></div></div>`;
  }
  ['input', 'change'].forEach(ev => document.addEventListener(ev, e => {
    const i = e.target; if (!i.matches || !i.matches('.dbox input')) return;
    const s = i.previousElementSibling; s.textContent = dfmt(i.value); s.classList.toggle('dval-empty', !i.value);
  }));
  // Bottom sheets behave as modal dialogs: a visible close button, focus moves in, the page behind is inert,
  // and focus returns to where it was. A closed sheet is inert too, so it never sits in the Tab order.
  const BEHIND = ['header', '#status', 'main', 'nav', '#fab'];
  let lastFocus = null;
  function openSheet(html) {
    const sh = $('#sheet');
    if (!sh.classList.contains('open')) {
      const a = document.activeElement, row = a && a.closest && a.closest('[data-id]');
      lastFocus = { el: a, id: row && row.dataset.id };
    }
    sh.innerHTML = '<button type="button" class="sheet-x" data-close aria-label="סגירה">✕</button>' + html;
    const h = sh.querySelector('h2'); if (h) { h.id = 'sheetTitle'; sh.setAttribute('aria-labelledby', 'sheetTitle'); }
    sh.inert = false; BEHIND.forEach(q => { const el = $(q); if (el) el.inert = true; });
    sh.classList.add('open'); $('#sheetBg').classList.add('open');
    // focus the dialog itself (not a field), so the keyboard does not pop up unless the sheet asks for it
    setTimeout(() => { if (!sh.contains(document.activeElement)) sh.focus({ preventScroll: true }); }, 80);
  }
  function closeSheet() {
    const sh = $('#sheet');
    sh.classList.remove('open'); $('#sheetBg').classList.remove('open');
    sh.inert = true; BEHIND.forEach(q => { const el = $(q); if (el) el.inert = false; });
    if (needRender && view !== 'settings') { needRender = false; render(); }
    const lf = lastFocus; lastFocus = null;
    if (!lf) return;
    // the row is usually redrawn by the save, so find it again by id; fall back to the + button
    setTimeout(() => {
      let el = lf.el && lf.el.isConnected ? lf.el : null;
      if (!el && lf.id && SAFE_ID.test(lf.id)) el = document.querySelector(`[data-id="${lf.id}"] .body`) || document.querySelector(`[data-id="${lf.id}"] button:not([tabindex="-1"])`);
      if (!el || el === document.body) el = $('#fab').classList.contains('hidden') ? $('nav button.on') : $('#fab');
      if (el && el.focus) el.focus({ preventScroll: true });
    }, 0);
  }
  $('#sheet').addEventListener('click', e => { if (e.target.closest('[data-close]')) closeSheet(); });

  // Draft of the add sheet: kept on this device only (never synced), cleared on save, expires after 7 days.
  const DRAFT = 'tasks.draft';
  function readDraft() { try { const d = JSON.parse(localStorage.getItem(DRAFT) || 'null'); return d && d.text && Date.now() - d.ts < 7 * 864e5 ? d : null; } catch (e) { return null; } }
  function writeDraft(d) { try { if (d) localStorage.setItem(DRAFT, JSON.stringify(Object.assign({}, d, { ts: Date.now() }))); else localStorage.removeItem(DRAFT); } catch (e) {} }

  function openAdd() {
    let important = false, ruleCode = '';
    const draft = readDraft();
    openSheet(`<h2>משימה חדשה</h2>
      <input class="field" id="aText" dir="auto" maxlength="2000" aria-label="משימה חדשה" placeholder="למשל: לשלם מכס עד יום ה׳" enterkeyhint="done" autocomplete="off">
      <div class="preview" id="aPrev"></div>
      <div class="opts"><button class="toggle" id="aImp" aria-pressed="false">חשוב</button>
        <select class="toggle" id="aRule">${RULES.map(r => `<option value="${r[0]}">${r[1]}</option>`).join('')}</select></div>
      <button class="save" id="aSave" disabled>שמירה</button>`);
    const inp = $('#aText');
    setTimeout(() => inp.focus(), 60);
    const upd = () => {
      const r = L.parseHebrew(inp.value, today());
      const p = [];
      const both = d => { const n = niceDate(d, today()); return n === dm(d) ? n : n + ' (' + dm(d) + ')'; };
      if (r.mustBy) p.push(`<span class="tag red">חייב עד ${esc(both(r.mustBy))}</span>`);
      if (r.planned) p.push(`<span class="tag amber">מתוכנן ${esc(both(r.planned))}</span>`);
      if (ruleCode) p.push(`<span class="tag">↻ ${esc(RULES.find(x => x[0] === ruleCode)[1])}${r.mustBy ? ' · מועד חובה' : ''}</span>`);
      $('#aPrev').innerHTML = p.join('');
      $('#aSave').disabled = !r.title;
      return r;
    };
    const setImp = v => { important = v; $('#aImp').classList.toggle('on', v); $('#aImp').setAttribute('aria-pressed', String(v)); };
    let dt = 0;
    const keepDraft = () => { clearTimeout(dt); dt = setTimeout(() => writeDraft(inp.value.trim() ? { text: inp.value, important, rule: ruleCode } : null), 500); };
    if (draft) {
      inp.value = draft.text; setImp(!!draft.important);
      if (RULES.some(r => r[0] === draft.rule)) { ruleCode = draft.rule; $('#aRule').value = ruleCode; }
      $('#aPrev').insertAdjacentHTML('afterend', '<div class="hint" id="aDraft">טיוטה שוחזרה · <button type="button" class="undo" id="aDraftX">מחיקה</button></div>');
      $('#aDraftX').onclick = () => { writeDraft(null); inp.value = ''; setImp(false); ruleCode = ''; $('#aRule').value = ''; $('#aDraft').remove(); upd(); inp.focus(); };
    }
    inp.addEventListener('input', () => { upd(); keepDraft(); });
    $('#aImp').onclick = () => { setImp(!important); keepDraft(); };
    $('#aRule').onchange = e => { ruleCode = e.target.value; upd(); keepDraft(); };
    let saved = false; // a double tap (or Enter + tap) must not create the task twice
    const doSave = () => {
      if (saved) return;
      const r = upd(); if (!r.title) return;
      saved = true;
      createTask({ title: r.title, mustBy: r.mustBy, planned: r.planned, important, rule: ruleCode ? L.decodeRule(ruleCode) : null });
      clearTimeout(dt); writeDraft(null);
      closeSheet(); render();
    };
    $('#aSave').onclick = doSave;
    upd();
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doSave(); } });
  }

  function openEdit(id) {
    const t = db.tasks[id]; if (!t) return;
    const ruleNow = t.rule ? t.rule.split(':').slice(0, 2).join(':') : '';
    openSheet(`<h2>עריכה</h2>
      <input class="field" id="eTitle" dir="auto" maxlength="2000" enterkeyhint="done" aria-label="כותרת המשימה" aria-describedby="eTitleErr" value="${esc(t.title)}"><div class="err" id="eTitleErr" role="alert"></div>
      <div class="grid2">
        ${dateField('eMust', 'חייב עד', t.mustBy)}
        ${dateField('ePlan', 'מתוכנן ל', t.planned)}
      </div>
      <div class="opts" style="margin-top:12px">
        <button class="toggle ${t.important ? 'on' : ''}" id="eImp" aria-pressed="${!!t.important}">חשוב</button>
        <button class="toggle ${t.status === ST.WAIT ? 'on' : ''}" id="eWait" aria-pressed="${t.status === ST.WAIT}">ממתין לאחרים</button>
        <select class="toggle" id="eRule">${RULES.map(r => `<option value="${r[0]}" ${r[0] === ruleNow ? 'selected' : ''}>${r[1]}</option>`).join('')}</select>
      </div>
      ${t.rule ? '<div class="hint">שינוי החזרה חל על המופע הזה ועל כל המופעים הבאים.</div>' : ''}
      <button class="save" id="eSave">שמירה</button>
      ${t.rule && t.status === ST.OPEN ? '<button class="danger" id="eSkip" style="color:var(--accent-2)">דלג על המופע הזה</button>' : ''}
      <button class="danger sep" id="eCancel">ביטול המשימה</button>`);
    let imp = !!t.important, wait = t.status === ST.WAIT;
    $('#eImp').onclick = () => { imp = !imp; $('#eImp').classList.toggle('on', imp); $('#eImp').setAttribute('aria-pressed', String(imp)); };
    $('#eWait').onclick = () => { wait = !wait; $('#eWait').classList.toggle('on', wait); $('#eWait').setAttribute('aria-pressed', String(wait)); };
    $('#eTitle').addEventListener('input', () => { $('#eTitleErr').textContent = ''; $('#eTitle').removeAttribute('aria-invalid'); });
    $('#eTitle').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('#eSave').click(); } });
    $('#eSave').onclick = () => {
      const f = {};
      const title = $('#eTitle').value.trim();
      if (!title) { $('#eTitleErr').textContent = 'צריך כותרת'; $('#eTitle').setAttribute('aria-invalid', 'true'); $('#eTitle').focus(); return; }
      if (title !== t.title) f.title = title;
      const mb = $('#eMust').value || null, pl = $('#ePlan').value || null;
      if (mb !== (t.mustBy || null)) f.mustBy = mb;
      if (pl !== (t.planned || null)) f.planned = pl;
      if (imp !== !!t.important) f.important = imp;
      const ns = wait ? ST.WAIT : (t.status === ST.WAIT ? ST.OPEN : t.status);
      if (ns !== t.status) f.status = ns;
      const rv = $('#eRule').value;
      if (rv !== ruleNow) {
        if (!rv) { f.rule = ''; f.ruleField = ''; }
        else {
          const r = L.decodeRule(rv);
          const field = (f.mustBy !== undefined ? f.mustBy : t.mustBy) ? 'mustBy' : 'planned';
          let base = (f[field] !== undefined ? f[field] : t[field]) || today();
          if (field === 'planned' && !t.planned && f.planned === undefined) f.planned = base;
          if (r.freq === 'monthly') r.anchorDay = Number(base.slice(8, 10));
          f.rule = L.encodeRule(r); f.ruleField = field; f.scheduled = base; if (!t.seriesId) f.seriesId = uid();
        }
      } else if (t.rule && RF(t.ruleField) && (f.mustBy !== undefined || f.planned !== undefined) && f[t.ruleField] !== undefined && f[t.ruleField]) {
        // explicit edit of the series date in the edit sheet = edit series: future occurrences follow it
        const r = L.decodeRule(t.rule);
        if (r.freq === 'monthly') { r.anchorDay = Number(f[t.ruleField].slice(8, 10)); f.rule = L.encodeRule(r); }
        f.scheduled = f[t.ruleField];
      }
      if (Object.keys(f).length) change(id, f);
      closeSheet(); render();
    };
    if ($('#eSkip')) $('#eSkip').onclick = () => { closeSheet(); closeTask(id, ST.SKIP); };
    $('#eCancel').onclick = () => { closeSheet(); cancelTask(id, 'המשימה בוטלה'); };
  }

  // ---------------- date picker helper ----------------
  // iOS Safari will not open a hidden date input from script (showPicker is a silent no-op there),
  // so the date is chosen in a small sheet: quick picks, or a visible date field the user taps.
  function pickDate(cb, initial, title) {
    const td = today();
    const quick = [['מחר', Logic.addDays(td, 1)], ['יום ראשון', Logic.nextWeekday(td, 0)], ['עוד שבוע', Logic.addDays(td, 7)]];
    openSheet(`<h2>${esc(title || 'בחירת תאריך')}</h2>
      <div class="qd">${quick.map(q => `<button data-d="${q[1]}"><span class="qn">${q[0]}</span><span class="qv">${dm(q[1])}</span></button>`).join('')}</div>
      ${dateField('pdIn', 'או תאריך אחר', initial || Logic.addDays(td, 1))}
      <button class="save" id="pdOk" style="margin-top:14px">שמירה</button><button class="danger" id="pdNo" style="color:var(--muted)">ביטול</button>`);
    const done = d => { closeSheet(); if (d) cb(d); };
    $('#sheet').querySelectorAll('.qd button').forEach(b => { b.onclick = () => done(b.dataset.d); });
    $('#pdOk').onclick = () => done($('#pdIn').value);
    $('#pdNo').onclick = () => closeSheet();
  }

  // Keep bottom sheets above the iOS on-screen keyboard (it shrinks the visual viewport, not the layout).
  if (window.visualViewport) {
    const vv = window.visualViewport;
    const fit = () => document.documentElement.style.setProperty('--kb', Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop)) + 'px');
    vv.addEventListener('resize', fit); vv.addEventListener('scroll', fit);
  }

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && $('#sheet').classList.contains('open')) { closeSheet(); return; }
    const rb = e.target.closest && e.target.closest('[role="button"][data-act]');
    if (rb && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); rb.click(); }
  });

  // ---------------- events ----------------
  document.addEventListener('click', e => {
    const actEl = e.target.closest('[data-act]');
    if (!actEl) return;
    const act = actEl.dataset.act;
    const rowEl = actEl.closest('[data-id]');
    const id = rowEl && rowEl.dataset.id;
    const td = today();
    switch (act) {
      case 'done': closeTask(id, ST.DONE); break;
      case 'undo': undoDone(id); break;
      case 'edit': if (!swipedRecently) openEdit(id); break;
      case 'tomorrow': setPlanned(id, L.addDays(td, 1)); break;
      case 'sunday': setPlanned(id, L.nextWeekday(td, 0)); break;
      case 'pick': pickDate(d => setPlanned(id, d), null, 'לתכנן לתאריך'); break;
      case 'dToday': change(id, { planned: td }); toast('נקבע להיום · מועד החובה המקורי נשמר'); render(); break;
      case 'dDate': pickDate(d => { change(id, { mustBy: d }); toast('מועד חובה חדש: ' + dm(d)); render(); }, null, 'מועד חובה חדש'); break;
      case 'dCancel': cancelTask(id, 'בוטל'); break;
      case 'toggleDecisions': showAllDecisions = !showAllDecisions; render(); break;
      case 'goAll': view = 'all'; render(); break;
      case 'archive': showArchive = !showArchive; render(); break;
    }
  });
  document.querySelectorAll('nav button').forEach(b => b.onclick = () => { view = b.dataset.view; window.scrollTo(0, 0); render(); });
  $('#fab').onclick = openAdd;
  $('#sheetBg').onclick = closeSheet;

  // swipe a row to reveal reschedule actions
  let swipedRecently = false;
  (function swipe() {
    let sx = 0, sy = 0, el = null, dx = 0, active = false;
    const OPEN = 252;
    document.addEventListener('touchstart', e => {
      const inner = e.target.closest('.row-inner');
      document.querySelectorAll('.row-inner.opened').forEach(o => { if (o !== inner) { o.style.transform = ''; o.classList.remove('opened'); } });
      if (!inner || inner.closest('.row.done')) { el = null; return; }
      el = inner; sx = e.touches[0].clientX; sy = e.touches[0].clientY; dx = 0; active = false;
    }, { passive: true });
    document.addEventListener('touchmove', e => {
      if (!el) return;
      const x = e.touches[0].clientX - sx, y = e.touches[0].clientY - sy;
      if (!active && Math.abs(x) > 12 && Math.abs(x) > Math.abs(y) * 1.5) active = true;
      if (!active) return;
      const base = el.classList.contains('opened') ? OPEN : 0;
      dx = Math.max(0, Math.min(OPEN, base + x));
      el.style.transition = 'none';
      el.style.transform = `translateX(${dx}px)`;
    }, { passive: true });
    document.addEventListener('touchend', () => {
      if (!el || !active) return;
      el.style.transition = '';
      const open = dx > OPEN / 2;
      el.style.transform = open ? `translateX(${OPEN}px)` : '';
      el.classList.toggle('opened', open);
      el.parentElement.querySelectorAll('.actions button').forEach(b => b.tabIndex = open ? 0 : -1);
      swipedRecently = true; setTimeout(() => { swipedRecently = false; }, 350);
      el = null;
    });
  })();

  // screen-reader announcement outside #main (which is re-rendered on every keystroke of the search)
  let liveTimer = 0;
  function announce(msg) { clearTimeout(liveTimer); liveTimer = setTimeout(() => { $('#live').textContent = msg; }, 450); }

  // the + button steps aside while scrolling down (so it never hides a row for long) and returns on scroll up
  let lastY = window.scrollY;
  window.addEventListener('scroll', () => {
    const y = window.scrollY, fab = $('#fab');
    const atEnd = innerHeight + y >= document.documentElement.scrollHeight - 40;
    if (y > lastY + 8 && y > 40 && !atEnd) fab.classList.add('away');
    else if (y < lastY - 8 || y <= 40 || atEnd) fab.classList.remove('away');
    const away = fab.classList.contains('away');
    fab.tabIndex = away ? -1 : 0; fab.setAttribute('aria-hidden', String(away));
    lastY = y;
  }, { passive: true });

  let toastTimer = 0;
  function toast(msg, action) {
    const t = $('#toast'); clearTimeout(toastTimer);
    t.innerHTML = `<span>${esc(msg)}</span>` + (action ? `<button type="button" class="t-act">${esc(action.label)}</button>` : '');
    if (action) t.querySelector('.t-act').onclick = () => { t.style.display = 'none'; action.fn(); };
    t.style.display = 'flex';
    toastTimer = setTimeout(() => { t.style.display = 'none'; }, action ? 6000 : 2600);
  }
  // Cancelling is one tap, so it gets an undo instead of a confirmation dialog.
  function cancelTask(id, msg) {
    const t = db.tasks[id]; if (!t) return;
    const prev = t.status;
    // a task that never reached the server is dropped on cancel (net-out), so keep a full copy for undo
    const snap = JSON.parse(JSON.stringify(t)), qs = db.queue.find(c => c.id === id), qsnap = qs && JSON.parse(JSON.stringify(qs));
    change(id, { status: ST.CANCEL }); render();
    toast(msg, { label: 'שחזור', fn: () => {
      if (db.tasks[id]) change(id, { status: prev });
      else { db.tasks[id] = snap; if (qsnap) db.queue.push(qsnap); save(); scheduleSync(); }
      render();
    } });
  }

  // ---------------- sync ----------------
  let syncTimer = 0, syncing = false, again = false, againLoud = false, needRender = false;
  const BATCH = 200; // the server refuses more than 500 changes or 1 MB per request; the rest go in the next round
  // server error codes -> short Hebrew messages (never a raw English parser error)
  const ERR = { unauthorized: 'מפתח גישה שגוי', setup_needed: 'יש להריץ apiSetup בגיליון', busy: 'השרת עסוק, ננסה שוב',
    too_large: 'יותר מדי שינויים בבת אחת', too_many: 'יותר מדי שינויים בבת אחת', bad_json: 'בקשה לא תקינה', server_error: 'שגיאת שרת' };
  function scheduleSync() { renderSync(); clearTimeout(syncTimer); syncTimer = setTimeout(() => sync(), 1200); }
  async function sync(loud) {
    const s = db.settings;
    if (!s.url || !s.token) return;
    // a sync already running: remember to run again, and keep the "loud" request so its result is still shown
    if (syncing) { again = true; againLoud = againLoud || !!loud; return; }
    if (!navigator.onLine) { renderSync(); if (loud) toast('אין רשת · השינויים יישלחו כשהחיבור יחזור'); return; }
    syncing = true; renderSync();
    const sent = [];
    let bytes = 0;
    for (const c of db.queue) {
      const n = JSON.stringify(c).length;
      if (sent.length && (sent.length >= BATCH || bytes + n > 600000)) break;
      sent.push(c); bytes += n;
    }
    const sentIds = new Map(sent.map(c => [c.id, c.ts])); // snapshot now: an edit during the request bumps c.ts
    try {
      // A hung request would block every later sync, so give up after 30s; the queue is kept and retried.
      const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 30000);
      let res;
      try { res = await fetch(s.url, { method: 'POST', body: JSON.stringify({ token: s.token, since: db.since, changes: sent }), signal: ctl.signal }); }
      catch (e) { throw new Error(e.name === 'AbortError' ? 'השרת לא ענה בזמן' : 'אין חיבור לשרת'); }
      finally { clearTimeout(timer); }
      let data;
      try { data = await res.json(); }
      catch (e) { throw new Error(res.ok ? 'השרת לא החזיר נתונים. לבדוק את כתובת השרת ואת הרשאות הפריסה' : 'שגיאת שרת (' + res.status + ')'); }
      if (!data || !data.ok) throw new Error(ERR[data && data.error] || 'שגיאת שרת');
      // remove what was sent; keep anything added or edited while the request was in flight
      db.queue = db.queue.filter(c => !(sentIds.has(c.id) && sentIds.get(c.id) === c.ts));
      // changes the server refused are kept aside and shown, never silently treated as saved
      const rej = new Set((Array.isArray(data.rejected) ? data.rejected : []).map(String));
      if (rej.size) {
        sent.filter(c => rej.has(String(c.id)) && !db.queue.includes(c)).forEach(c => { if (!db.rejected.some(r => r.id === c.id && r.ts === c.ts)) db.rejected.push(c); });
        toast(plural(rej.size, 'שינוי אחד נדחה', 'שינויים נדחו') + ' על ידי השרת · פרטים בהגדרות');
      }
      (data.rows || []).forEach(r => {
        // same id rule as the server: ids such as "__proto__" must never become keys of db.tasks
        if (!r || !SAFE_ID.test(String(r.id))) return;
        const pending = db.queue.find(c => c.id === r.id);
        const local = Object.prototype.hasOwnProperty.call(db.tasks, r.id) ? db.tasks[r.id] : {};
        const merged = Object.assign({}, r, pending ? pending.fields : {});
        // "touched" = edited after it was created (here or on the desktop); an undo must not cancel such an occurrence
        merged.touched = !!local.touched || (!!local.syncedAt && Number(r.updatedAt) > Number(local.syncedAt));
        merged.syncedAt = r.updatedAt;
        db.tasks[r.id] = merged;
      });
      (data.conflicts || []).forEach(c => toast('שינוי מהמחשב נשמר במקום שינוי מהטלפון: ' + (c && SAFE_ID.test(String(c.id)) && db.tasks[c.id] ? db.tasks[c.id].title : '')));
      db.since = data.serverTime || db.since;
      db.lastSync = Date.now(); db.lastError = '';
      if (db.queue.length) again = true; // more than one batch was waiting
      if (loud && !rej.size) toast('מסונכרן');
    } catch (e) {
      db.lastError = String(e.message || e).slice(0, 80);
      if (loud) toast('הסנכרון נכשל: ' + db.lastError);
    } finally {
      syncing = false; save();
      if (busyTyping() || view === 'settings' && !loud) { renderSync(); needRender = true; } else render();
      if (again) { const l = againLoud; again = againLoud = false; if (l) sync(true); else scheduleSync(); }
    }
  }
  window.addEventListener('online', () => sync());
  window.addEventListener('offline', renderSync);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { if (busyTyping()) renderSync(); else render(); sync(); } });
  setInterval(() => { if (!document.hidden) sync(); }, 60000);

  // midnight rollover while open
  let lastDay = today();
  setInterval(() => { const d = today(); if (d !== lastDay) { lastDay = d; render(); } }, 30000);

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    // a new version: say so once it is installed, instead of silently showing it on the launch after next
    navigator.serviceWorker.register('sw.js').then(reg => {
      reg.addEventListener('updatefound', () => {
        const w = reg.installing; if (!w) return;
        w.addEventListener('statechange', () => {
          if (w.state === 'activated' && navigator.serviceWorker.controller) toast('גרסה חדשה של האפליקציה מוכנה', { label: 'רענון', fn: () => location.reload() });
        });
      });
    }).catch(() => {});
  }
  render();
  sync();
})();
