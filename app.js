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
  function load() {
    try {
      const d = JSON.parse(localStorage.getItem(LS) || '{}');
      return Object.assign({ tasks: {}, queue: [], since: 0, settings: { url: '', token: '', n: 3, k: 10 }, lastSync: 0, lastError: '' }, d);
    } catch (e) { return { tasks: {}, queue: [], since: 0, settings: { url: '', token: '', n: 3, k: 10 }, lastSync: 0, lastError: '' }; }
  }
  function save() { try { localStorage.setItem(LS, JSON.stringify(db)); } catch (e) { toast('שמירה במכשיר נכשלה'); } }
  const SAFE_ID = /^(?!(?:constructor|prototype)$)[A-Za-z0-9-]{1,64}$/;
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2));
  const today = () => L.todayIL();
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
    if (rule && (status === ST.DONE || status === ST.SKIP) && !t.spawnedId) {
      const nextDate = L.nextOccurrence(rule, t.scheduled || t[t.ruleField] || today(), today());
      const nid = uid();
      const n = { title: t.title, important: !!t.important, status: ST.OPEN, createdAt: Date.now(), rule: t.rule, ruleField: t.ruleField,
        seriesId: t.seriesId, scheduled: nextDate, spawnedId: '', doneAt: null, mustBy: null, planned: null };
      n[t.ruleField] = nextDate;
      change(nid, n, { isNew: true });
      f.spawnedId = nid;
    }
    change(id, f);
    if (status === ST.DONE) toast('בוצע' + (f.spawnedId ? ' · המופע הבא נוצר' : ''));
    if (status === ST.SKIP) toast('דולג · המופע הבא נוצר', { label: 'שחזור', fn: () => undoDone(id) });
    render();
  }
  function undoDone(id) {
    const t = db.tasks[id]; if (!t) return;
    const f = { status: ST.OPEN, doneAt: null };
    if (t.spawnedId) {
      const n = db.tasks[t.spawnedId];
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

  function render() {
    const td = today();
    $('#hDate').textContent = 'יום ' + DOW[L.dow(td)] + ', ' + dm(td);
    document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.view === view));
    $('#fab').classList.toggle('hidden', view === 'settings');
    renderSync();
    if (!db.settings.url || !db.settings.token) { if (view !== 'settings') { view = 'settings'; return render(); } }
    if (view === 'today') renderToday(td);
    else if (view === 'all') renderAll(td);
    else renderSettings();
  }

  function renderSync() {
    const dot = $('#syncDot'), txt = $('#syncTxt');
    dot.className = 'dot' + (db.lastError ? ' err' : db.queue.length ? ' pending' : db.lastSync ? '' : ' none');
    txt.textContent = db.lastError ? 'לא מסונכרן' : db.queue.length ? 'ממתין לסנכרון' : db.lastSync ? 'מסונכרן' : '';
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
      <div class="actions"><button class="a1" data-act="tomorrow">מחר</button><button class="a2" data-act="sunday">ראשון</button><button class="a3" data-act="pick">תאריך</button></div>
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
    else h += `<div class="card"><div class="empty">${all.length ? 'אין משימות להיום.' : 'אין משימות פתוחות. לחיצה על + מוסיפה משימה.'}</div></div>`;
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
    const q = query.trim();
    let rows = Object.values(db.tasks).filter(t => showArchive || !CLOSED.includes(t.status));
    if (q) rows = rows.filter(t => (t.title || '').includes(q));
    const groups = [
      ['קרוב', t => !CLOSED.includes(t.status) && t.status !== ST.WAIT && (t.mustBy || t.planned) && L.diffDays(td, L.sortKey(t)) <= 7],
      ['בהמשך', t => !CLOSED.includes(t.status) && t.status !== ST.WAIT && (t.mustBy || t.planned) && L.diffDays(td, L.sortKey(t)) > 7],
      ['בלי תאריך', t => !CLOSED.includes(t.status) && t.status !== ST.WAIT && !t.mustBy && !t.planned],
      ['ממתין לאחרים', t => t.status === ST.WAIT],
      ['ארכיון', t => CLOSED.includes(t.status)],
    ];
    let h = `<div class="search"><input class="field" id="q" type="search" placeholder="חיפוש" aria-label="חיפוש משימות" value="${esc(query)}"></div>
      <div class="opts" style="margin:6px"><button class="toggle ${showArchive ? 'on' : ''}" data-act="archive">כולל ארכיון</button></div>`;
    let any = false;
    groups.forEach(([name, fn]) => {
      const g = rows.filter(fn).sort((a, b) => L.sortKey(a).localeCompare(L.sortKey(b)));
      if (!g.length) return; any = true;
      h += `<div class="section-title">${name} · ${g.length}</div><div class="card">` + g.map(t => taskRow(t, td, { archive: true })).join('') + '</div>';
    });
    if (!any) h += '<div class="card"><div class="empty">לא נמצאו משימות.</div></div>';
    $('#main').innerHTML = h;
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
        <label class="l" for="sTok">מפתח גישה</label><input class="field" id="sTok" dir="ltr" value="${esc(s.token)}" autocomplete="off">
        <div class="hint">סנכרון אחרון: ${esc(last)}${db.lastError ? ' · שגיאה: ' + esc(db.lastError) : ''}</div>
        <button class="save" id="sSave" style="margin-top:12px">שמירה וסנכרון</button>
      </div>
      <div class="section-title">רשימת היום</div>
      <div class="card">
        <div class="grid2">
          <div><label class="l" for="sN">סף ימים למועד חובה</label><input class="field" id="sN" type="number" min="0" max="30" value="${s.n}"></div>
          <div><label class="l" for="sK">כמה משימות להציג</label><input class="field" id="sK" type="number" min="3" max="50" value="${s.k}"></div>
        </div>
      </div>
      <div class="hint" style="margin:14px 8px">משימות ממתינות לשליחה: ${db.queue.length}</div>
    </div>`;
    $('#sSave').onclick = () => {
      s.url = $('#sUrl').value.trim(); s.token = $('#sTok').value.trim();
      s.n = Math.max(0, Number($('#sN').value) || 3); s.k = Math.max(3, Number($('#sK').value) || 10);
      const bad = !/^https:\/\/script\.google\.com\/.+\/exec$/.test(s.url);
      $('#sUrl').setAttribute('aria-invalid', bad ? 'true' : 'false');
      // the expected URL sits on its own LTR line so mixed text never reorders
      $('#sUrlErr').innerHTML = bad ? 'כתובת לא תקינה. הפורמט הנכון:<div dir="ltr" style="text-align:left">https://script.google.com/…/exec</div>' : '';
      if (bad) { $('#sUrl').focus(); return; }
      db.since = 0; save(); view = 'today'; sync(true);
    };
  }

  // ---------------- capture / edit sheet ----------------
  const RULES = [['', 'בלי חזרה'], ['daily:1', 'כל יום'], ['weekly:1', 'כל שבוע'], ['monthly:1', 'כל חודש'], ['monthly:2', 'כל חודשיים'], ['monthly:3', 'כל 3 חודשים']];
  function dfmt(v) { if (!v) return 'ללא'; const [y, m, d] = v.split('-'); return `${+d}.${+m}.${y}`; }
  function dateField(id, label, v) {
    return `<div><label class="l" for="${id}">${label}</label><div class="field dbox"><span class="dval${v ? '' : ' empty'}">${dfmt(v)}</span><input id="${id}" type="date" value="${v || ''}"></div></div>`;
  }
  ['input', 'change'].forEach(ev => document.addEventListener(ev, e => {
    const i = e.target; if (!i.matches || !i.matches('.dbox input')) return;
    const s = i.previousElementSibling; s.textContent = dfmt(i.value); s.classList.toggle('empty', !i.value);
  }));
  function openSheet(html) { $('#sheet').innerHTML = html; $('#sheet').classList.add('open'); $('#sheetBg').classList.add('open'); }
  function closeSheet() { $('#sheet').classList.remove('open'); $('#sheetBg').classList.remove('open'); }

  function openAdd() {
    let important = false, ruleCode = '';
    openSheet(`<h2>משימה חדשה</h2>
      <input class="field" id="aText" dir="auto" maxlength="2000" aria-label="משימה חדשה" placeholder="למשל: לשלם מכס עד יום ה׳" enterkeyhint="done" autocomplete="off">
      <div class="preview" id="aPrev"></div>
      <div class="opts"><button class="toggle" id="aImp">חשוב</button>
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
    inp.addEventListener('input', upd);
    $('#aImp').onclick = () => { important = !important; $('#aImp').classList.toggle('on', important); };
    $('#aRule').onchange = e => { ruleCode = e.target.value; upd(); };
    let saved = false; // a double tap (or Enter + tap) must not create the task twice
    const doSave = () => {
      if (saved) return;
      const r = upd(); if (!r.title) return;
      saved = true;
      createTask({ title: r.title, mustBy: r.mustBy, planned: r.planned, important, rule: ruleCode ? L.decodeRule(ruleCode) : null });
      closeSheet(); render();
    };
    $('#aSave').onclick = doSave;
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doSave(); } });
  }

  function openEdit(id) {
    const t = db.tasks[id]; if (!t) return;
    const ruleNow = t.rule ? t.rule.split(':').slice(0, 2).join(':') : '';
    openSheet(`<h2>עריכה</h2>
      <input class="field" id="eTitle" dir="auto" maxlength="2000" value="${esc(t.title)}">
      <div class="grid2">
        ${dateField('eMust', 'חייב עד', t.mustBy)}
        ${dateField('ePlan', 'מתוכנן ל', t.planned)}
      </div>
      <div class="opts" style="margin-top:12px">
        <button class="toggle ${t.important ? 'on' : ''}" id="eImp">חשוב</button>
        <button class="toggle ${t.status === ST.WAIT ? 'on' : ''}" id="eWait">ממתין לאחרים</button>
        <select class="toggle" id="eRule">${RULES.map(r => `<option value="${r[0]}" ${r[0] === ruleNow ? 'selected' : ''}>${r[1]}</option>`).join('')}</select>
      </div>
      ${t.rule ? '<div class="hint">שינוי החזרה חל על המופע הזה ועל כל המופעים הבאים.</div>' : ''}
      <button class="save" id="eSave">שמירה</button>
      ${t.rule && t.status === ST.OPEN ? '<button class="danger" id="eSkip" style="color:var(--accent-2)">דלג על המופע הזה</button>' : ''}
      <button class="danger" id="eCancel">ביטול המשימה</button>`);
    let imp = !!t.important, wait = t.status === ST.WAIT;
    $('#eImp').onclick = () => { imp = !imp; $('#eImp').classList.toggle('on', imp); };
    $('#eWait').onclick = () => { wait = !wait; $('#eWait').classList.toggle('on', wait); };
    $('#eSave').onclick = () => {
      const f = {};
      const title = $('#eTitle').value.trim(); if (!title) { toast('צריך כותרת'); return; }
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
      } else if (t.rule && (f.mustBy !== undefined || f.planned !== undefined) && f[t.ruleField] !== undefined && f[t.ruleField]) {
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
      swipedRecently = true; setTimeout(() => { swipedRecently = false; }, 350);
      el = null;
    });
  })();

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
  let syncTimer = 0, syncing = false, again = false;
  function scheduleSync() { renderSync(); clearTimeout(syncTimer); syncTimer = setTimeout(() => sync(), 1200); }
  async function sync(loud) {
    const s = db.settings;
    if (!s.url || !s.token) return;
    if (syncing) { again = true; return; }
    if (!navigator.onLine) { renderSync(); return; }
    syncing = true;
    const sent = db.queue.slice();
    try {
      // A hung request would block every later sync, so give up after 30s; the queue is kept and retried.
      const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 30000);
      let res;
      try { res = await fetch(s.url, { method: 'POST', body: JSON.stringify({ token: s.token, since: db.since, changes: sent }), signal: ctl.signal }); }
      catch (e) { throw new Error(e.name === 'AbortError' ? 'השרת לא ענה בזמן' : 'אין חיבור לשרת'); }
      finally { clearTimeout(timer); }
      const data = await res.json();
      if (!data.ok) throw new Error(data.error === 'unauthorized' ? 'מפתח גישה שגוי' : (data.error || 'שגיאת שרת'));
      // remove what was sent; keep anything added while the request was in flight
      const sentIds = new Map(sent.map(c => [c.id, c.ts]));
      db.queue = db.queue.filter(c => !(sentIds.has(c.id) && sentIds.get(c.id) === c.ts));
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
      if (loud) toast('מסונכרן');
    } catch (e) {
      db.lastError = String(e.message || e).slice(0, 80);
      if (loud) toast('הסנכרון נכשל: ' + db.lastError);
    } finally {
      syncing = false; save(); render();
      if (again) { again = false; scheduleSync(); }
    }
  }
  window.addEventListener('online', () => sync());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { render(); sync(); } });
  setInterval(() => { if (!document.hidden) sync(); }, 60000);

  // midnight rollover while open
  let lastDay = today();
  setInterval(() => { const d = today(); if (d !== lastDay) { lastDay = d; render(); } }, 30000);

  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  render();
  sync();
})();
