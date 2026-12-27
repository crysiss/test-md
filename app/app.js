'use strict';
/* Пелетен дневник — local-first PWA. All data stays in this browser (IndexedDB). */

const VERSION = '28'; // keep in sync with CACHE in sw.js
const DAY = 864e5, HOUR = 36e5;
const DEFAULTS = {
  bagKg: 15, hopperBags: 9, pelletType: 'sunflower', startRateKg: 40,
  small: { kg: 200, maxDays: 7, autoTune: true },
  big: { kg: 1000, maxDays: 30, autoTune: true },
  feedDustGraceH: 12, bagsPerPallet: 70, pricePerTon: 260, deliveryCost: 0, currency: '€',
  storageBags: 200, leadDays: 7, countEveryDays: 14,
  plannedBig: null, onboarded: false, theme: 'auto',
};
const LIMITS = { small: [50, 400], big: [500, 1500] };
const RATING = { 1: ['Почти чисто', 1.10], 2: ['Леко', 1.05], 3: ['Навреме', 1], 4: ['Доста мръсно', 0.90], 5: ['Прекалено', 0.80] };
const SIGNALS = {
  feed_dust: ['🌫️', 'Прах/пепел в тръбата към горелката'],
  smoke: ['💨', 'Задимяване в котелното'],
  bad_burn: ['🔥', 'Лошо горене'],
  black_glass: ['⬛', 'Черно стъкло'],
  error: ['⚠️', 'Грешка на котела'],
  other: ['📝', 'Друго'],
};

let S = { settings: structuredClone(DEFAULTS), events: [] };
let SIM = null;
let TAB = 'dash';

/* ---------- storage ---------- */
const store = {
  db: null,
  async open() {
    if (this.db) return this.db;
    this.db = await new Promise((res, rej) => {
      const r = indexedDB.open('peleten', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return this.db;
  },
  async get() {
    try {
      const db = await this.open();
      return await new Promise((res, rej) => {
        const q = db.transaction('kv').objectStore('kv').get('state');
        q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
      });
    } catch { try { return JSON.parse(localStorage.getItem('peleten-state')); } catch { return null; } }
  },
  async set(v) {
    try {
      const db = await this.open();
      await new Promise((res, rej) => {
        const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, 'state');
        t.oncomplete = res; t.onerror = () => rej(t.error);
      });
    } catch { try { localStorage.setItem('peleten-state', JSON.stringify(v)); } catch {} }
  },
};
const save = () => store.set(S);

function mergeSettings(s) {
  const out = { ...structuredClone(DEFAULTS), ...(s || {}) };
  out.small = { ...DEFAULTS.small, ...(s?.small || {}) };
  out.big = { ...DEFAULTS.big, ...(s?.big || {}) };
  return out;
}

/* ---------- helpers ---------- */
const $ = (sel, el = document) => el.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const parseNum = v => parseFloat(String(v ?? '').trim().replace(/\s/g, '').replace(',', '.'));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const kgOf = bags => bags * S.settings.bagKg;
const num = (n, d = 0) => Number(n).toLocaleString('bg-BG', { maximumFractionDigits: d, minimumFractionDigits: d });
const bagsTxt = b => `${num(b, b % 1 ? 1 : 0)} ${Math.abs(b) === 1 ? 'чувал' : 'чувала'}`;
const fDT = new Intl.DateTimeFormat('bg-BG', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const fD = new Intl.DateTimeFormat('bg-BG', { weekday: 'short', day: 'numeric', month: 'short' });
const dt = ms => fDT.format(ms);
const d = ms => fD.format(ms);
const fWD = new Intl.DateTimeFormat('bg-BG', { weekday: 'long' });
const dl = ms => { const x = new Date(ms); return `${fWD.format(x)}, ${x.getDate()}.${x.getMonth() + 1}`; };
const dtl = ms => { const x = new Date(ms); return `${dl(ms)}, ${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')}`; };
const dd = ms => { const x = new Date(ms); return `${x.getDate()}.${x.getMonth() + 1}`; };
function rel(ms) {
  const diff = ms - Date.now(), a = Math.abs(diff);
  let s;
  if (a < HOUR) s = `${Math.max(1, Math.round(a / 6e4))} мин`;
  else if (a < 36 * HOUR) s = `${Math.round(a / HOUR)} ч`;
  else { const n = Math.round(a / DAY); s = `${n} ${n === 1 ? 'ден' : 'дни'}`; }
  return diff >= 0 ? `след ${s}` : `преди ${s}`;
}
const toLocalInput = ms => { const x = new Date(ms); x.setMinutes(x.getMinutes() - x.getTimezoneOffset()); return x.toISOString().slice(0, 16); };
const toDateInput = ms => toLocalInput(ms).slice(0, 10);
const fromInput = v => (v ? new Date(v).getTime() : null);
const evs = (type, pred) => S.events.filter(e => e.type === type && (!pred || pred(e))).sort((a, b) => a.at - b.at);
const last = arr => arr[arr.length - 1];

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2600);
}

/* ---------- model ---------- */
// Burn model. "Filled to top" refills and level checks are anchors: the hopper level right after them is known.
// Between two anchors: burned = level after the first + everything added in between (incl. the closing refill)
// − level after the second, spread evenly over the time between them. Partial refills only add pellets.
// After the last anchor the burn is estimated with the rate of the latest exact stretches.
function simulate() {
  const cap = kgOf(S.settings.hopperBags);
  const list = S.events.filter(e => e.type === 'refill' || e.type === 'level').sort((a, b) => a.at - b.at);
  if (!list.length) return null;
  const isAnchor = e => e.type === 'level' || e.full;
  const levelAfter = e => e.type === 'level' ? kgOf(e.bags) : e.full ? cap : Math.min(cap, kgOf(e.bags));
  const segs = []; let anchor = null, adds = [], cum = 0;
  for (const e of list) {
    if (!anchor) { anchor = { t: e.at, level: levelAfter(e) }; continue; }
    if (!isAnchor(e)) { adds.push(e); continue; }
    const added = adds.reduce((a, x) => a + kgOf(x.bags), 0) + (e.type === 'refill' ? kgOf(e.bags) : 0);
    const kg = Math.max(0, anchor.level + added - levelAfter(e));
    if (e.at > anchor.t) segs.push({ a: anchor.t, b: e.at, kg, cum0: cum });
    cum += kg; anchor = { t: e.at, level: levelAfter(e) }; adds = [];
  }
  return { segs, open: { a: anchor.t, level: anchor.level, adds, cum0: cum }, start: list[0].at, cap };
}
// Fallback while there is no exact stretch yet: refilled bags ≈ burned since the previous refill.
function legacyRate(t) {
  for (const r of [evs('refill', e => e.at <= t).slice(-3), evs('refill', e => e.at <= t && e.at > t - 14 * DAY)]) {
    if (r.length >= 2 && last(r).at - r[0].at >= 3 * HOUR) return Math.max(1, r.slice(1).reduce((a, e) => a + kgOf(e.bags), 0) / ((last(r).at - r[0].at) / DAY));
  }
  return S.settings.startRateKg;
}
// Rate for forecasts: the latest exact stretches covering at least 2 days (reacts to a cold snap within a few refills).
function shortRate(t = Date.now()) {
  const segs = SIM ? SIM.segs.filter(x => x.b <= t) : [];
  if (!segs.length) return legacyRate(t);
  let kg = 0, span = 0;
  for (let i = segs.length - 1; i >= 0 && span < 2 * DAY; i--) { kg += segs[i].kg; span += segs[i].b - segs[i].a; }
  return Math.max(1, kg / (span / DAY));
}
// Open stretch since the last anchor: step through the partial refills burning at the estimated rate.
function openAt(T) {
  const o = SIM.open, R = shortRate(Date.now());
  let level = o.level, t = o.a, cum = 0;
  for (const e of [...o.adds.filter(x => x.at <= T), { at: T, bags: 0 }]) {
    const b = Math.min(level, R * (e.at - t) / DAY);
    level = Math.min(SIM.cap, level - b + kgOf(e.bags)); cum += b; t = e.at;
  }
  return { level, cum };
}
// Cumulative kg burned at time T (only differences matter) and the hopper level (known only in the open stretch).
function hopperAt(T) {
  if (!SIM) return { level: null, cum: S.settings.startRateKg * T / DAY };
  if (T < SIM.start) return { level: null, cum: -S.settings.startRateKg * (SIM.start - T) / DAY };
  if (T >= SIM.open.a) { const o = openAt(T); return { level: o.level, cum: SIM.open.cum0 + o.cum }; }
  const g = SIM.segs.find(x => T >= x.a && T < x.b);
  return { level: null, cum: g ? g.cum0 + g.kg * (T - g.a) / (g.b - g.a) : 0 };
}
// Average burn over the last 7 days (exact where closed, estimated since the last full refill).
function rateInfo(t = Date.now()) {
  if (!SIM || !SIM.segs.length) return { kg: SIM ? shortRate(t) : S.settings.startRateKg, fromData: false };
  const from = Math.max(SIM.start, t - 7 * DAY);
  if (t - from < 3 * HOUR) return { kg: shortRate(t), fromData: true };
  return { kg: Math.max(1, (hopperAt(t).cum - hopperAt(from).cum) / ((t - from) / DAY)), fromData: true };
}
const rateAt = t => rateInfo(t).kg;
const burnedSince = t => Math.max(0, hopperAt(Date.now()).cum - hopperAt(t).cum);

function cleaningInfo(kind) {
  const now = Date.now(), cfg = S.settings[kind];
  const lastClean = last(evs('clean', e => kind === 'small' || e.kind === 'big'));
  if (!lastClean) return { kind, none: true };
  const burned = burnedSince(lastClean.at);
  const days = (now - lastClean.at) / DAY;
  const rate = shortRate(now);
  let byKg;
  if (burned < cfg.kg) byKg = now + (cfg.kg - burned) / rate * DAY;
  else { // already past the threshold: find when it was actually crossed
    const target = hopperAt(lastClean.at).cum + cfg.kg;
    let lo = lastClean.at, hi = now;
    for (let k = 0; k < 40; k++) { const mid = (lo + hi) / 2; if (hopperAt(mid).cum < target) lo = mid; else hi = mid; }
    byKg = hi;
  }
  const byDays = lastClean.at + cfg.maxDays * DAY;
  const info = { kind, last: lastClean, burned, days, byKg, byDays, due: Math.min(byKg, byDays), progress: Math.max(burned / cfg.kg, days / cfg.maxDays), msgs: [] };
  info.status = info.progress >= 1 ? 'red' : info.progress >= 0.7 ? 'yellow' : 'green';
  if (kind === 'small') {
    const sig = evs('signal', e => e.kind === 'feed_dust' && e.at > lastClean.at)[0];
    if (sig) {
      const deadline = sig.at + S.settings.feedDustGraceH * HOUR;
      info.due = Math.min(info.due, deadline); info.status = 'red'; info.feedDust = true;
      info.msgs.push(['red', now > deadline ? `Прах в тръбата (${dt(sig.at)}) — почистването е просрочено.` : `Прах в тръбата — почисти до ${dt(deadline)}.`, 'Прах в тръбата']);
    }
  } else if (S.settings.plannedBig) {
    info.planned = S.settings.plannedBig;
    if (info.due < info.planned - 3 * DAY) info.msgs.push(['yellow', `По кг е около ${d(info.due)}, по-рано от плана.`, 'По-рано от плана']);
  }
  return info;
}

function applySmoke(sm, bg) {
  const lastAny = last(evs('clean'));
  const smoke = last(evs('signal', e => e.kind === 'smoke' && (!lastAny || e.at > lastAny.at)));
  if (!smoke) return;
  if (!sm.none && (sm.feedDust || sm.progress >= 0.7)) {
    sm.status = 'red'; sm.due = Math.min(sm.due, smoke.at);
    sm.msgs.push(['red', 'Задимяване — първо направи малкото почистване. Проветри помещението.', 'Задимяване']);
  } else if (!bg.none) {
    bg.status = 'red'; bg.due = Math.min(bg.due, smoke.at);
    bg.msgs.push(['red', 'Задимяване — препоръчва се голямо почистване сега. Проветри помещението.', 'Задимяване']);
  }
}

function hopperInfo() {
  const now = Date.now();
  if (!SIM) return { none: true };
  const { level } = hopperAt(now);
  const cap = kgOf(S.settings.hopperBags), rate = shortRate(now);
  const bags = level / S.settings.bagKg;
  return { bags, freeBags: Math.max(0, S.settings.hopperBags - bags), emptyAt: now + level / rate * DAY, status: level <= 0 ? 'red' : bags <= 1.5 ? 'yellow' : 'green', pct: level / cap };
}

const purchaseTotal = e => (e.priceTotal || 0) + (e.delivery || 0);
function pricePerKg() {
  const p = last(evs('purchase', e => e.priceTotal > 0 && e.bags > 0));
  return p ? purchaseTotal(p) / kgOf(p.bags) : S.settings.pricePerTon / 1000;
}

function stockInfo() {
  const now = Date.now(), s = S.settings;
  const count = last(evs('count'));
  const t0 = count ? count.at : -Infinity;
  const purchases = evs('purchase', e => e.at > t0), refills = evs('refill', e => e.at > t0);
  if (!count && !purchases.length) return { none: true };
  const bags = (count ? count.bags : 0) + purchases.reduce((a, e) => a + e.bags, 0) - refills.reduce((a, e) => a + e.bags, 0);
  const rate = rateAt(now);
  const runOut = now + Math.max(0, kgOf(bags)) / rate * DAY;
  const orderBy = runOut - s.leadDays * DAY;
  const approx = !count; // refills are trusted; a count is only an optional correction
  const status = bags <= 0 || orderBy <= now ? 'red' : orderBy - now < 7 * DAY ? 'yellow' : 'green';
  // If ordered today: free space when the delivery arrives (leadDays later), in whole pallets.
  const arrive = now + s.leadDays * DAY, freeAtArrive = s.storageBags - Math.max(0, bags - rate * s.leadDays / s.bagKg);
  const fit = free => Math.max(0, Math.floor(free / s.bagsPerPallet));
  // If ordered on the order-by date the delivery lands when the stock runs out: the whole storage is free.
  const palletsFit = fit(freeAtArrive), palletsAtOrderBy = fit(s.storageBags - Math.max(0, bags - rate * Math.max(0, runOut - now) / DAY / s.bagKg));
  return { bags, runOut, orderBy, approx, count, free: s.storageBags - bags, status, arrive, freeAtArrive, palletsFit, palletsAtOrderBy };
}

// Self-tuning of thresholds after a cleaning. Returns previous threshold (for undo) or null.
function tune(kind, rating, at) {
  const cfg = S.settings[kind];
  if (!cfg.autoTune) return null;
  const prev = cfg.kg; let next = prev;
  const prevClean = last(evs('clean', e => e.at < at && (kind === 'small' || e.kind === 'big')));
  if (!prevClean) return null;
  if (kind === 'small') {
    const sig = evs('signal', e => e.kind === 'feed_dust' && e.at > prevClean.at && e.at <= at)[0];
    if (sig) {
      const b = hopperAt(sig.at).cum - hopperAt(prevClean.at).cum;
      if (b > 20) next = (prev + 0.9 * b) / 2;
    } else if (rating) next = prev * RATING[rating][1];
  } else {
    const smoke = evs('signal', e => e.kind === 'smoke' && e.at > prevClean.at && e.at <= at)[0];
    const smallBefore = last(evs('clean', e => e.at < (smoke?.at ?? 0)));
    const smallOk = smoke && smallBefore && (hopperAt(smoke.at).cum - hopperAt(smallBefore.at).cum) < S.settings.small.kg;
    if (smoke && smallOk && hopperAt(smoke.at).cum - hopperAt(prevClean.at).cum < prev) next = prev * 0.85;
    else if (rating) next = prev * RATING[rating][1];
  }
  next = Math.min(prev * 1.2, Math.max(prev * 0.8, next)); // at most ±20% per cleaning
  const [lo, hi] = LIMITS[kind];
  next = Math.round(Math.min(hi, Math.max(lo, next)) / 5) * 5;
  if (next === prev) return null;
  cfg.kg = next;
  return prev;
}

/* ---------- calendar (.ics) ---------- */
function icsFor(title, due) {
  // Put the reminder at 09:00 on the due day (or the day before, if due earlier than 09:00).
  const x = new Date(due); if (x.getHours() < 9) x.setDate(x.getDate() - 1); x.setHours(9, 0, 0, 0);
  const z = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Peleten dnevnik//BG', 'CALSCALE:GREGORIAN', 'BEGIN:VEVENT',
    `UID:${uid()}@peleten`, `DTSTAMP:${z(Date.now())}`, `DTSTART:${z(x.getTime())}`, `DTEND:${z(x.getTime() + HOUR)}`,
    `SUMMARY:${title}`, 'DESCRIPTION:Напомняне от Пелетен дневник', 'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${title}`, 'TRIGGER:-PT0M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
}
async function shareFile(name, type, text) {
  const file = new File([text], name, { type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function addToCalendar(title, due) {
  const text = icsFor(title, due);
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isIOS) { location.href = 'data:text/calendar;charset=utf-8,' + encodeURIComponent(text); return; }
  shareFile('pochistvane.ics', 'text/calendar', text);
}

/* ---------- render ---------- */
function card({ title, status, statusText, big, sub, progress, msgs = [], actions = '' }) {
  return `<section class="card">
    <div class="head"><span class="title">${title}</span>${status ? `<span class="pill ${status}">${statusText}</span>` : ''}</div>
    ${big ? `<div class="big">${big}</div>` : ''}${sub ? `<div class="sub">${sub}</div>` : ''}
    ${progress != null ? `<div class="bar"><i class="${status}" style="width:${Math.min(100, Math.max(2, progress * 100))}%"></i></div>` : ''}
    ${msgs.map(([c, m]) => `<div class="msg ${c}">${m}</div>`).join('')}
    ${actions ? `<div class="row">${actions}</div>` : ''}
  </section>`;
}
const STATUS_TXT = { green: 'OK', yellow: 'Скоро', red: 'Чисти сега' };

const perBag = () => pricePerKg() * S.settings.bagKg;
const bagsDay = kg => kg / S.settings.bagKg;
const kv = (k, v) => `<div class="kv2"><span>${k}</span><b>${v}</b></div>`;
const bar = (status, p, cls = '') => `<div class="bar ${cls}"><i class="${status}" style="width:${Math.min(100, Math.max(2, p * 100))}%"></i></div>`;

function dashData() {
  const sm = cleaningInfo('small'), bg = cleaningInfo('big');
  applySmoke(sm, bg);
  return { sm, bg, hp: hopperInfo(), st: stockInfo(), ri: rateInfo() };
}

function cleaningTile(i) {
  const name = i.kind === 'small' ? 'Малко' : 'Голямо';
  if (i.none) return `<button class="tile" data-act="clean-info" data-kind="${i.kind}"><div class="head"><span class="title">${name}</span><span class="pill grey">—</span></div><div class="sub">Няма данни</div></button>`;
  const overdue = i.due < Date.now();
  const flag = i.msgs.length ? `<div class="flag ${i.msgs[0][0]}">⚠ ${i.msgs[0][2]}</div>` : '';
  return `<button class="tile" data-act="clean-info" data-kind="${i.kind}">
    <div class="head"><span class="title">${name}</span><span class="pill ${i.status}">${overdue ? 'Просрочено' : STATUS_TXT[i.status]}</span></div>
    <div class="mid${dl(i.due).length > 14 ? ' long' : ''}">${dl(i.due)}</div><div class="sub">${rel(i.due)}</div>
    ${bar(i.status, i.progress)}${flag}
  </button>`;
}

function renderDash() {
  const s = S.settings, now = Date.now();
  const { sm, bg, hp, st, ri } = dashData();
  const eurDay = ri.kg * pricePerKg();
  let html = `<div class="ver">v${VERSION}</div>`;
  const pa = periodAvg(), paEur = pa.kg * pricePerKg();
  const rateLine = `<button class="topline" data-act="rate-info"><span class="muted">${pa.from ? `От ${dd(pa.from)}` : 'Оценка'}</span>
      <span>${pa.from ? '' : '~'}${num(bagsDay(pa.kg), 1)} чувала/ден · ${num(paEur, 2)} €/ден · ~${num(paEur * 30)} €/мес.</span></button>`;
  // Hopper — the hero card
  html += hp.none
    ? `<section class="card hero" data-act="hopper-info"><div class="head"><span class="title">Бункер</span><span class="pill grey">—</span></div>
        <div class="sub">Отбележи нивото или запиши зареждане.</div><button class="primary wide" data-act="refill">+ Зареждане</button></section>`
    : `<section class="card hero" data-act="hopper-info">
        <div class="head"><span class="title">Бункер</span><span class="pill ${hp.status}">${hp.status === 'red' ? 'Празен' : hp.status === 'yellow' ? 'Зареди' : 'OK'}</span></div>
        <div class="heroRow"><div class="big">~${num(hp.bags, 1)} <span class="sub">от ${s.hopperBags} чувала</span></div>
          <button class="small refillBtn" data-act="refill">+ Зареди</button></div>
        ${bar(hp.status, hp.pct, 'thick')}
        <div class="sub">${hp.bags > 0 ? `Празен ${rel(hp.emptyAt)} · <b class="ink">${hp.emptyAt - Date.now() < 6 * DAY ? `${fWD.format(hp.emptyAt)}, ${new Date(hp.emptyAt).toTimeString().slice(0, 5)}` : dtl(hp.emptyAt)}</b>` : 'Вероятно е празен'}</div>
      </section>`;
  html += renderChart() + rateLine;
  // Stock — one compact row
  html += st.none
    ? `<section class="card strip" data-act="stock-info"><div><span class="title">Склад</span> <span class="sub">— преброй или добави покупка</span></div><button class="small" data-act="count">Преброй</button></section>`
    : `<section class="card strip ${st.status !== 'green' ? 'alert ' + st.status : ''}" data-act="stock-info">
        <div class="grow"><div><span class="title">Склад</span> <b>${st.approx ? '~' : ''}${num(st.bags)}</b> <span class="sub">чувала</span></div>
        <div class="sub">стигат до <b class="${st.status === 'green' ? 'ink' : 'c-' + st.status}">${dd(st.runOut)}</b> · поръчай ${dd(st.orderBy)} (${st.palletsAtOrderBy} п)</div></div>
        <button class="small ${st.status !== 'green' ? 'btn-' + st.status : ''}" data-act="order">Поръчай</button>
      </section>`;
  html += `<h2>Следващи почиствания</h2><div class="grid2">${cleaningTile(sm)}${cleaningTile(bg)}</div>`;
  html += `<div class="actions2"><button data-act="clean">✓ Почистих</button><button data-act="signal">⚠ Сигнал</button></div>`;
  html += renderRecent();
  return html;
}

/* detail sheets (secondary info, on tap) */
function sheetHopperInfo() {
  const { hp, ri } = dashData(), s = S.settings;
  openSheet(`<h3>Бункер</h3>
    ${hp.none ? '<div class="sub">Още няма данни.</div>' : kv('В бункера (оценка)', `~${num(hp.bags, 1)} от ${s.hopperBags} чувала`) + kv('Събират се още', `~${num(hp.freeBags, 1)} чувала`) + (hp.bags > 0 ? kv('Празен около', `${dtl(hp.emptyAt)} (${rel(hp.emptyAt)})`) : '')}
    ${kv('Скорост (последните пълни зареждания)', `${num(bagsDay(shortRate()), 1)} чувала/ден`)}
    <div class="hint">Оценката се поправя при всяко „Напълних догоре“ или с „Ниво“.</div>
    <div class="sheet-foot"><button data-act="level">Ниво на око</button><button class="primary" data-act="refill">+ Зареждане</button></div>`);
}
function sheetStockInfo() {
  const { st } = dashData(), s = S.settings;
  openSheet(`<h3>Склад</h3>
    ${st.none ? '<div class="sub">Още няма данни. Преброй чувалите.</div>' :
      kv('Наличност', `${st.approx ? '~' : ''}${num(st.bags)} чувала`) + kv('Свободни места', `~${num(Math.max(0, st.free))} от ${s.storageBags}`) +
      kv('Стигат до', dl(st.runOut)) + kv('Поръчай до', `${dl(st.orderBy)} (доставка ${s.leadDays} дни)`) +
      kv('Последно преброяване', st.count ? `${dtl(st.count.at)} (${rel(st.count.at)})` : 'няма')}
    <div class="hint">Наличността намалява сама с всяко зареждане. „Коригирай“ е нужно само ако си пропуснал да запишеш нещо.</div>
    <div class="sheet-foot"><button data-act="count">Коригирай</button><button class="primary" data-act="purchase">+ Купих</button></div>`);
}
function sheetOrder() {
  const { st } = dashData(), s = S.settings;
  if (st.none) return sheetCount();
  const freeBags = Math.max(0, Math.floor(st.free)), pallets = st.palletsFit, pl = n => `${n} ${n === 1 ? 'палет' : 'палета'}`;
  openSheet(`<h3>Поръчка на пелети</h3>
    ${kv('Поръчай до', `${dl(st.orderBy)} · ${rel(st.orderBy)}`)}
    ${kv('Наличните стигат до', dl(st.runOut))}
    ${kv('Място в склада сега', `~${num(freeBags)} чувала (${pl(Math.floor(freeBags / s.bagsPerPallet))})`)}
    ${kv(`Поръчка днес (доставка ~${dd(st.arrive)})`, `${pallets ? pl(pallets) : 'не се събира палет'} · място ~${num(Math.max(0, Math.floor(st.freeAtArrive)))} чувала`)}
    ${kv(`Поръчка на ${dd(st.orderBy)}`, pl(st.palletsAtOrderBy))}
    ${st.palletsAtOrderBy ? kv('Ориентировъчна цена', `~${num(st.palletsAtOrderBy * s.bagsPerPallet * perBag())} € за ${pl(st.palletsAtOrderBy)}`) : ''}
    <div class="sheet-foot"><button data-act="ics-order">📅 Напомни ми</button><button class="primary" data-act="purchase">+ Купих</button></div>`);
}
function sheetCleanInfo(kind) {
  const { sm, bg } = dashData(), i = kind === 'small' ? sm : bg, cfg = S.settings[kind];
  const name = kind === 'small' ? 'Малко почистване' : 'Голямо почистване';
  if (i.none) return sheetClean(kind);
  openSheet(`<h3>${name}</h3>
    ${kv('Препоръчано', `${dl(i.due)} · ${rel(i.due)}`)}
    ${kv('Изгорени', `${num(i.burned)} от ${num(cfg.kg)} кг (~${num(i.burned / S.settings.bagKg)} от ${num(cfg.kg / S.settings.bagKg)} чувала)`)}
    ${kv('Изминали', `${num(i.days, 1)} от ${cfg.maxDays} дни`)}
    ${kv('Последно', dtl(i.last.at))}
    ${i.planned ? kv('Планирано', dl(i.planned)) : ''}
    ${i.msgs.map(([c, m]) => `<div class="msg ${c}">${m}</div>`).join('')}
    <div class="hint">Чисти се при първото достигнато: кг или дни.</div>
    <div class="sheet-foot"><button data-act="ics" data-kind="${kind}">📅</button>${kind === 'big' ? '<button data-act="plan">План</button>' : ''}<button class="primary" data-act="clean" data-kind="${kind}">✓ Почистих</button></div>`);
}
// Average over the whole recorded period (first to last refill).
function periodAvg() {
  const segs = SIM ? SIM.segs : [];
  if (segs.length && last(segs).b - segs[0].a >= 3 * HOUR) {
    const kg = segs.reduce((a, x) => a + x.kg, 0);
    return { kg: kg / ((last(segs).b - segs[0].a) / DAY), from: segs[0].a };
  }
  const r = evs('refill');
  if (r.length >= 2 && last(r).at - r[0].at >= 3 * HOUR) return { kg: legacyRate(Date.now()), from: r[0].at };
  return { kg: S.settings.startRateKg, from: null };
}
// Bags burned per calendar day: exact stretches between full refills spread evenly over their time;
// the open stretch since the last full refill is an estimate.
function dailyBags(days = 14) {
  const now = Date.now(), t0 = new Date(now); t0.setHours(0, 0, 0, 0);
  const start = t0.getTime() - (days - 1) * DAY;
  const val = Array(days).fill(0), cov = Array(days).fill(false), est = Array(days).fill(false);
  const spread = (a, b, bags, isEst) => {
    if (b <= a) return;
    for (let k = 0; k < days; k++) {
      const ds = start + k * DAY, de = ds + DAY, ov = Math.min(b, de) - Math.max(a, ds);
      if (ov > 0) { val[k] += bags * ov / (b - a); cov[k] = true; if (isEst) est[k] = true; }
    }
  };
  if (SIM) {
    for (const g of SIM.segs) spread(g.a, g.b, g.kg / S.settings.bagKg, false);
    spread(SIM.open.a, now, openAt(now).cum / S.settings.bagKg, true);
  }
  return val.map((v, k) => ({ day: start + k * DAY, bags: cov[k] ? v : null, est: est[k], today: k === days - 1 }));
}
const fNarrow = new Intl.DateTimeFormat('bg-BG', { weekday: 'narrow' });
function renderChart() {
  const data = dailyBags(14), known = data.filter(x => x.bags != null && !x.today);
  const max = Math.max(1, ...data.map(x => x.bags || 0));
  const avg = known.length ? known.reduce((a, x) => a + x.bags, 0) / known.length : null;
  return `<section class="card chartCard" data-act="rate-info">
    <div class="head"><span class="title">Последни 14 дни</span><span class="sub">${avg != null ? `средно ${num(avg, 1)} чувала/ден` : 'още няма данни'}</span></div>
    <div class="chart">${data.map(x => `<button class="col" data-act="bar" data-tip="${esc(`${dl(x.day)}: ${x.bags == null ? 'няма данни' : `${x.est ? '~' : ''}${num(x.bags, 1)} чувала${x.today ? ' (досега)' : ''}`}`)}">
      <span class="barv ${x.est ? 'est' : ''}" style="height:${x.bags == null ? 0 : Math.max(4, x.bags / max * 100)}%"></span>
      <span class="lbl ${x.today ? 'today' : ''}">${fNarrow.format(x.day)}</span></button>`).join('')}</div>
  </section>`;
}
function renderRecent() {
  const list = [...S.events].filter(e => e.type !== 'level').sort((a, b) => b.at - a.at).slice(0, 5);
  return `<div class="recent"><div class="head"><h2>Последни записи</h2><button class="link" data-tab-go="history">Всички ›</button></div>` +
    list.map(e => { const [ic, t] = eventLabel(e); return `<button class="ritem" data-act="rec" data-id="${e.id}"><span class="ic">${ic}</span><span class="t">${esc(t)}</span><span class="sub">${rel(e.at)}</span></button>`; }).join('') + `</div>`;
}
// Tooltip pinned to the top of the chart card, above the tapped bar (not under the finger).
function showBarTip(el) {
  const cardEl = el.closest('.chartCard'); if (!cardEl) return;
  cardEl.querySelectorAll('.col.sel').forEach(c => c.classList.remove('sel'));
  el.classList.add('sel');
  let tip = cardEl.querySelector('.tip');
  if (!tip) { tip = document.createElement('div'); tip.className = 'tip'; cardEl.appendChild(tip); }
  tip.textContent = el.dataset.tip;
  const cr = cardEl.getBoundingClientRect(), br = el.getBoundingClientRect();
  tip.style.left = '0px'; tip.hidden = false;
  const w = tip.offsetWidth, x = br.left - cr.left + br.width / 2 - w / 2;
  tip.style.left = Math.max(8, Math.min(cr.width - w - 8, x)) + 'px';
  clearTimeout(showBarTip.t);
  showBarTip.t = setTimeout(() => { tip.hidden = true; el.classList.remove('sel'); }, 3500);
}
function sheetRecord(id) {
  const e = S.events.find(x => x.id === id); if (!e) return;
  const [ic, t] = eventLabel(e);
  if (e.type === 'purchase') {
    const c = S.settings.currency, kg = kgOf(e.bags), tot = purchaseTotal(e);
    return openSheet(`<h3>${ic} Покупка · ${bagsTxt(e.bags)}</h3>${kv('Кога', `${dtl(e.at)} (${rel(e.at)})`)}
      ${kv('Количество', `${num(kg)} кг`)}${tot ? kv('Общо', `${num(tot, 2)} ${c} · ${num(tot / kg * 1000)} ${c}/т`) : ''}
      <label>Цена на пелетите (${c})</label><input id="e-price" type="text" inputmode="decimal" autocomplete="off" value="${e.priceTotal ? num(e.priceTotal, 2) : ''}">
      <label>Доставка (${c})</label><input id="e-del" type="text" inputmode="decimal" autocomplete="off" placeholder="0" value="${e.delivery ? num(e.delivery, 2) : ''}">
      <label>Доставчик / бележка</label><input id="e-note" value="${esc(e.note || '')}" placeholder="по избор">
      <div class="sheet-foot"><button class="danger" data-act="del" data-id="${e.id}">Изтрий</button><button class="primary" data-act="save-rec" data-id="${e.id}">Запази</button></div>`);
  }
  if (e.type === 'refill') {
    return openSheet(`<h3>${ic} Зареждане · ${bagsTxt(e.bags)}</h3>${kv('Кога', `${dtl(e.at)} (${rel(e.at)})`)}${e.note ? kv('Бележка', esc(e.note)) : ''}
      <label><input type="checkbox" id="e-full" ${e.full ? 'checked' : ''} style="width:auto"> Напълних догоре</label>
      <div class="sheet-foot"><button class="danger" data-act="del" data-id="${e.id}">Изтрий</button><button class="primary" data-act="save-refill-rec" data-id="${e.id}">Запази</button></div>`);
  }
  openSheet(`<h3>${ic} ${esc(t)}</h3>${kv('Кога', `${dtl(e.at)} (${rel(e.at)})`)}${e.note ? kv('Бележка', esc(e.note)) : ''}
    <div class="hint">Ако е грешно — изтрий го и го запиши наново.</div>
    <div class="sheet-foot"><button data-act="close">Затвори</button><button class="danger" data-act="del" data-id="${e.id}">Изтрий</button></div>`);
}

function sheetRateInfo() {
  const ri = rateInfo(), e = ri.kg * pricePerKg();
  openSheet(`<h3>Разход</h3>
    <div class="sub">${ri.fromData ? 'Последните 7 дни: точно между зарежданията догоре, след последното — оценка.' : 'Оценка — точно става след две зареждания догоре.'}</div>
    ${kv('Чували на ден', num(bagsDay(ri.kg), 1))}
    ${kv('Евро на ден', `${num(e, 2)} €`)}
    ${kv('Евро на месец', `~${num(e * 30)} €`)}
    ${kv('Цена на чувал', `${num(perBag(), 2)} €`)}
    ${kv('Килограми на ден', num(ri.kg))}
    <div class="sheet-foot"><button data-act="close">Затвори</button></div>`);
}

function eventLabel(e) {
  switch (e.type) {
    case 'refill': return ['🪣', `Зареждане · ${bagsTxt(e.bags)}${e.full ? ' · догоре' : ''}`];
    case 'clean': return [e.kind === 'big' ? '🧰' : '🧹', `${e.kind === 'big' ? 'Голямо' : 'Малко'} почистване${e.rating ? ` · ${RATING[e.rating][0]}` : ''}${e.prevKg ? ` · праг ${e.prevKg}→${e.newKg} кг` : ''}`];
    case 'signal': return [SIGNALS[e.kind]?.[0] || '⚠️', SIGNALS[e.kind]?.[1] || 'Сигнал'];
    case 'purchase': return ['🚚', `Покупка · ${bagsTxt(e.bags)}${purchaseTotal(e) ? ` · ${num(purchaseTotal(e), 2)} ${S.settings.currency}` : ''}`];
    case 'count': return ['🔢', `Преброяване · ${bagsTxt(e.bags)}`];
    case 'level': return ['📏', `Ниво в бункера · ${bagsTxt(e.bags)}`];
    default: return ['•', e.type];
  }
}
function renderHistory() {
  const list = [...S.events].sort((a, b) => b.at - a.at);
  if (!list.length) return `<h1>История</h1><p class="sub">Все още няма записи.</p>`;
  return `<h1>История</h1><div class="list">` + list.map(e => {
    const [ic, t] = eventLabel(e);
    return `<div class="item" data-act="rec" data-id="${e.id}"><span class="ic">${ic}</span><span class="t">${esc(t)}<small>${dt(e.at)}${e.note ? ' · ' + esc(e.note) : ''}</small></span><button data-act="del" data-id="${e.id}" aria-label="Изтрий">✕</button></div>`;
  }).join('') + `</div>`;
}

function field(lbl, key, val, attrs = '') { return `<label>${lbl}</label><input data-k="${key}" value="${esc(val)}" ${attrs}>`; }
function renderSettings() {
  const s = S.settings;
  const n = 'type="text" inputmode="decimal" autocomplete="off"';
  return `<h1>Настройки</h1>
  <h2>Изглед</h2><div class="card">
    <label>Тема</label>${chips('theme', [['auto', 'Автоматично'], ['light', 'Светла'], ['dark', 'Тъмна']], s.theme || 'auto', 'wide')}
  </div>
  <h2>Котел</h2><div class="card">
    ${field('Тегло на чувал (кг)', 'bagKg', s.bagKg, n)}
    ${field('Капацитет на бункера (чувала)', 'hopperBags', s.hopperBags, n)}
    <label>Вид пелети</label><select data-k="pelletType">
      ${[['sunflower', 'Слънчогледови люспи'], ['wood', 'Дървесни'], ['other', 'Друг']].map(([v, l]) => `<option value="${v}" ${s.pelletType === v ? 'selected' : ''}>${l}</option>`).join('')}
    </select>
    ${field('Стартова скорост на горене (кг/ден)', 'startRateKg', s.startRateKg, n)}
  </div>
  <h2>Малко почистване</h2><div class="card">
    ${field('Праг (кг изгорени)', 'small.kg', s.small.kg, n)}
    ${field('Най-много дни', 'small.maxDays', s.small.maxDays, n)}
    ${field('Срок след „прах в тръбата“ (часа)', 'feedDustGraceH', s.feedDustGraceH, n)}
    <label><input type="checkbox" data-k="small.autoTune" ${s.small.autoTune ? 'checked' : ''} style="width:auto"> Самонастройка на прага</label>
  </div>
  <h2>Голямо почистване</h2><div class="card">
    ${field('Праг (кг изгорени)', 'big.kg', s.big.kg, n)}
    ${field('Най-много дни', 'big.maxDays', s.big.maxDays, n)}
    <label><input type="checkbox" data-k="big.autoTune" ${s.big.autoTune ? 'checked' : ''} style="width:auto"> Самонастройка на прага</label>
  </div>
  <h2>Склад и цени</h2><div class="card">
    ${field(`Чували в палет (сега ${num(kgOf(s.bagsPerPallet))} кг)`, 'bagsPerPallet', s.bagsPerPallet, n)}
    ${field(`Цена за тон (${s.currency})`, 'pricePerTon', s.pricePerTon, n)}
    ${field(`Доставка, обичайна цена (${s.currency})`, 'deliveryCost', s.deliveryCost, n)}
    ${field('Капацитет на склада (чувала)', 'storageBags', s.storageBags, n)}
    ${field('Срок за доставка (дни)', 'leadDays', s.leadDays, n)}
  </div>
  <div class="row"><button class="primary" data-act="save-settings" style="flex:1;padding:14px">Запази</button></div>
  <h2>Данни</h2><div class="card">
    <div class="sub">Данните са само на този телефон. Прави архив от време на време.</div>
    <div class="row"><button class="small" data-act="export">⬇ Експорт (архив)</button><button class="small" data-act="import">⬆ Импорт</button></div>
    <div class="row"><button class="small danger" data-act="reset">Изтрий всичко</button></div>
  </div>
  <p class="sub" style="text-align:center;margin-top:24px">Пелетен дневник · версия ${VERSION}</p>`;
}

function renderOnboarding() {
  const now = Date.now();
  return `<h1>Добре дошъл 👋</h1>
  <p class="sub">Няколко въпроса, за да започнат прогнозите веднага. Всичко може да се промени после.</p>
  <div class="card">
    <label>Тегло на чувал (кг)</label><input id="ob-bag" type="text" inputmode="decimal" autocomplete="off" value="${S.settings.bagKg}">
    <label>Капацитет на бункера (чувала)</label><input id="ob-hopper" type="text" inputmode="decimal" autocomplete="off" value="${S.settings.hopperBags}">
    <label>Последно малко почистване</label><input id="ob-small" type="datetime-local" value="${toLocalInput(now)}">
    <label>Последно голямо почистване (приблизително)</label><input id="ob-big" type="date" value="${toDateInput(now - 14 * DAY)}">
    <label>Планирано следващо голямо почистване (по желание)</label><input id="ob-plan" type="date">
    <label>Колко чувала има сега в бункера (на око)?</label>
    <div class="chips" id="ob-level">${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => `<button data-v="${n}" class="${n === 3 ? 'on' : ''}">${n}</button>`).join('')}</div>
    <label>Колко чувала има в склада? (по желание)</label><input id="ob-stock" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" placeholder="напр. 50">
  </div>
  <div class="row"><button class="primary" data-act="ob-done" style="flex:1;padding:16px">Готово</button></div>`;
}

function applyTheme() {
  const t = S.settings.theme || 'auto';
  if (t === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
}

function render() {
  applyTheme();
  SIM = simulate();
  const app = $('#app');
  $('#tabs').hidden = !S.settings.onboarded;
  if (!S.settings.onboarded) { app.innerHTML = renderOnboarding(); return; }
  app.innerHTML = TAB === 'dash' ? renderDash() : TAB === 'history' ? renderHistory() : renderSettings();
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === TAB));
}

/* ---------- sheets ---------- */
function openSheet(html) {
  const sh = $('#sheet'); $('.panel', sh).innerHTML = html; sh.hidden = false;
}
const closeSheet = () => { $('#sheet').hidden = true; };
const chipVal = id => { const b = $(`#${id} button.on`); return b ? b.dataset.v : null; };
const foot = (act, label = 'Запиши') => `<div class="sheet-foot"><button data-act="close">Отказ</button><button class="primary" data-act="${act}">${label}</button></div>`;
const chips = (id, values, on, cls = '') => `<div class="chips ${cls}" id="${id}">${values.map(([v, l]) => `<button data-v="${v}" class="${String(v) === String(on) ? 'on' : ''}">${l}</button>`).join('')}</div>`;
const bagChips = (id, on, from = 1) => chips(id, Array.from({ length: S.settings.hopperBags - from + 1 }, (_, i) => [i + from, i + from]), on);
function fillDefault() {
  const hp = hopperInfo();
  return hp.none ? Math.min(4, S.settings.hopperBags) : Math.max(1, Math.min(S.settings.hopperBags, Math.floor(hp.freeBags)));
}

function sheetRefill() {
  const hp = hopperInfo();
  openSheet(`<h3>Зареждане</h3>
    <div class="sub">${hp.none ? '' : `В бункера има ~${num(hp.bags, 1)} чувала · събират се още ~${num(hp.freeBags, 1)}`}</div>
    <label>Чувала</label>${bagChips('r-bags', fillDefault())}
    <label>Друго количество (напр. 3,8)</label><input id="r-other" type="text" inputmode="decimal" autocomplete="off" placeholder="по избор" oninput="if(this.value.trim())document.querySelectorAll('#r-bags button.on').forEach(b=>b.classList.remove('on'))">
    <label><input type="checkbox" id="r-full" checked style="width:auto"> Напълних догоре</label>
    <label>Кога</label><input id="r-at" type="datetime-local" value="${toLocalInput(Date.now())}">
    <label>Бележка</label><input id="r-note" placeholder="по избор">
    ${foot('save-refill')}`);
}

function sheetClean(kind = 'small') {
  openSheet(`<h3>Почистих</h3>
    <label>Вид</label>${chips('c-kind', [['small', 'Малко'], ['big', 'Голямо (вкл. малко)']], kind, 'wide')}
    <label>Кога</label><input id="c-at" type="datetime-local" value="${toLocalInput(Date.now())}">
    <label>Колко мръсен беше? (по желание — учи праговете)</label>
    ${chips('c-rating', Object.entries(RATING).map(([k, [l]]) => [k, `${k}<small style="font-weight:400;font-size:11px">${l}</small>`]), '')}
    <label>Зареди ли след почистването?</label>${chips('c-refill', [[0, 'Не'], ...Array.from({ length: S.settings.hopperBags }, (_, i) => [i + 1, i + 1])], fillDefault())}
    <label><input type="checkbox" id="c-full" checked style="width:auto"> Напълних догоре</label>
    <label>Бележка</label><input id="c-note" placeholder="по избор">
    ${foot('save-clean')}`);
}

function sheetSignal() {
  openSheet(`<h3>Сигнал</h3>
    <label>Какво забеляза?</label>${chips('s-kind', Object.entries(SIGNALS).map(([k, [i, l]]) => [k, `${i} ${l}`]), 'feed_dust', 'wide')}
    <div class="warn" id="s-warn">Ако от тръбата към горелката излиза <b>дим или искри</b> (а не само прах), има риск от обратен огън към бункера. При задимяване проветри и провери детектора за въглероден оксид (CO).</div>
    <label>Кога</label><input id="s-at" type="datetime-local" value="${toLocalInput(Date.now())}">
    <label>Бележка</label><input id="s-note" placeholder="по избор">
    ${foot('save-signal')}`);
}

function sheetPurchase() {
  const s = S.settings;
  openSheet(`<h3>Покупка</h3>
    <label>Палети (по ${s.bagsPerPallet} чувала = ${num(kgOf(s.bagsPerPallet))} кг)</label>${chips('p-pal', [[0, '0'], [1, '1'], [2, '2'], [3, '3']], 1)}
    <label>или брой чувала (ако не е на палет)</label><input id="p-bags" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" placeholder="по избор" oninput="purchaseCalc()">
    <label>Цена на пелетите (${s.currency})</label><input id="p-price" type="text" inputmode="decimal" autocomplete="off" oninput="purchaseCalc()">
    <label>Доставка (${s.currency})</label><input id="p-del" type="text" inputmode="decimal" autocomplete="off" placeholder="0" value="${s.deliveryCost ? num(s.deliveryCost, 2) : ''}" oninput="purchaseCalc()">
    <div class="calc" id="p-calc"></div>
    <label>Кога</label><input id="p-at" type="datetime-local" value="${toLocalInput(Date.now())}">
    <label>Доставчик / бележка</label><input id="p-note" placeholder="по избор">
    ${foot('save-purchase')}`);
  purchaseCalc();
}
function purchaseForm() {
  const s = S.settings, custom = Math.round(parseNum($('#p-bags').value));
  const pallets = Number(chipVal('p-pal')) || 0;
  const bags = custom > 0 ? custom : pallets * s.bagsPerPallet, kg = kgOf(bags);
  const byTon = Math.round(kg / 1000 * s.pricePerTon * 100) / 100;
  const typed = parseNum($('#p-price').value), price = typed > 0 ? typed : byTon;
  const del = Math.max(0, parseNum($('#p-del').value) || 0);
  return { custom, pallets, bags, kg, byTon, price, del, total: price + del };
}
function purchaseCalc() {
  const f = purchaseForm(), s = S.settings, c = s.currency;
  $('#p-price').placeholder = `${num(f.byTon, 2)} (по ${s.pricePerTon} ${c}/т)`;
  $('#p-calc').innerHTML = f.bags > 0
    ? `${num(f.kg)} кг · пелети ${num(f.price, 2)} ${c}${f.del ? ` + доставка ${num(f.del, 2)} ${c}` : ''}<br><b>Общо ${num(f.total, 2)} ${c}</b> · ${num(f.total / f.kg * 1000)} ${c}/т · ${num(f.total / f.bags, 2)} ${c}/чувал`
    : '';
}

function sheetCount() {
  const st = stockInfo();
  openSheet(`<h3>Преброих склада</h3>
    <div class="sub">${st.none ? '' : `Очаквано: ~${num(st.bags)} чувала`}</div>
    <label>Колко чувала има?</label><input id="k-bags" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" value="${st.none ? '' : Math.max(0, Math.round(st.bags))}">
    <label>Кога</label><input id="k-at" type="datetime-local" value="${toLocalInput(Date.now())}">
    ${foot('save-count')}`);
}

function sheetLevel() {
  const h = S.settings.hopperBags, q = v => Math.round(h * v * 2) / 2;
  openSheet(`<h3>Ниво в бункера</h3><div class="sub">На око — поправя оценката.</div>
    <label>Ниво</label>${chips('l-lvl', [[0, 'Празен'], [q(.25), '¼'], [q(.5), '½'], [q(.75), '¾'], [h, 'Пълен']], q(.5), 'wide')}
    ${foot('save-level')}`);
}

function sheetPlan() {
  const p = S.settings.plannedBig;
  openSheet(`<h3>Планирай голямо почистване</h3>
    <label>Дата</label><input id="pl-date" type="date" value="${p ? toDateInput(p) : ''}">
    <div class="sheet-foot"><button data-act="clear-plan">Махни</button><button class="primary" data-act="save-plan">Запиши</button></div>`);
}

/* ---------- actions ---------- */
function addEvent(e) { S.events.push({ id: uid(), ...e }); }

const ACTIONS = {
  close: closeSheet,
  refill: sheetRefill, clean: el => sheetClean(el.dataset.kind), signal: sheetSignal,
  purchase: sheetPurchase, count: sheetCount, level: sheetLevel, plan: sheetPlan,
  'hopper-info': sheetHopperInfo, 'stock-info': sheetStockInfo, order: sheetOrder, 'rate-info': sheetRateInfo,
  'clean-info': el => sheetCleanInfo(el.dataset.kind),
  bar: showBarTip, rec: el => sheetRecord(el.dataset.id),
  'ics-order'() { const st = stockInfo(); if (!st.none) addToCalendar('Поръчай пелети', st.orderBy); },
  'save-refill'() {
    const other = parseNum($('#r-other').value);
    const bags = other > 0 ? other : Number(chipVal('r-bags'));
    if (!(bags > 0)) return toast('Избери брой чували');
    addEvent({ type: 'refill', at: fromInput($('#r-at').value) || Date.now(), bags, full: $('#r-full').checked || undefined, note: $('#r-note').value.trim() || undefined });
    commit(`Записано: ${bagsTxt(bags)}`);
  },
  'save-clean'() {
    const kind = chipVal('c-kind'), at = fromInput($('#c-at').value) || Date.now();
    const rating = Number(chipVal('c-rating')) || null, refill = Number(chipVal('c-refill')) || 0;
    SIM = simulate();
    const prevKg = tune(kind, rating, at);
    const ev = { type: 'clean', kind, at, rating: rating || undefined, note: $('#c-note').value.trim() || undefined };
    if (prevKg != null) Object.assign(ev, { prevKg, newKg: S.settings[kind].kg });
    addEvent(ev);
    if (kind === 'big' && S.settings.plannedBig && S.settings.plannedBig < at + 10 * DAY) S.settings.plannedBig = null;
    if (refill) addEvent({ type: 'refill', at: at + 1000, bags: refill, full: $('#c-full').checked || undefined });
    commit(prevKg != null ? `Почистването е записано. Прагът стана ${S.settings[kind].kg} кг.` : 'Почистването е записано');
  },
  'save-signal'() {
    addEvent({ type: 'signal', kind: chipVal('s-kind') || 'other', at: fromInput($('#s-at').value) || Date.now(), note: $('#s-note').value.trim() || undefined });
    commit('Сигналът е записан');
  },
  'save-refill-rec'(el) {
    const e = S.events.find(x => x.id === el.dataset.id); if (!e) return;
    e.full = $('#e-full').checked || undefined;
    commit('Записано');
  },
  'save-rec'(el) {
    const e = S.events.find(x => x.id === el.dataset.id); if (!e) return;
    const pr = parseNum($('#e-price').value), dl_ = parseNum($('#e-del').value);
    e.priceTotal = pr > 0 ? pr : undefined; e.delivery = dl_ > 0 ? dl_ : undefined; e.note = $('#e-note').value.trim() || undefined;
    commit('Записано');
  },
  'save-purchase'() {
    const { custom, pallets, bags, price, del } = purchaseForm();
    if (!(bags > 0)) return toast('Въведи количество');
    addEvent({ type: 'purchase', at: fromInput($('#p-at').value) || Date.now(), bags, pallets: custom > 0 ? undefined : pallets,
      priceTotal: price, delivery: del || undefined, note: $('#p-note').value.trim() || undefined });
    const bg = cleaningInfo('big');
    commit(!bg.none && bg.progress >= 0.7 ? 'Нов палет — добър момент за голямо почистване.' : `Добавени ${bagsTxt(bags)}`);
  },
  'save-count'() {
    const bags = Math.round(parseNum($('#k-bags').value));
    if (!(bags >= 0)) return toast('Въведи брой');
    const st = stockInfo();
    addEvent({ type: 'count', at: fromInput($('#k-at').value) || Date.now(), bags });
    const diff = st.none ? 0 : Math.round(bags - st.bags);
    commit(st.none || Math.abs(diff) < 2 ? 'Преброяването е записано' : `Очаквах ~${num(st.bags)}, преброи ${bags} (${diff > 0 ? '+' : ''}${diff})`);
  },
  'save-level'() {
    addEvent({ type: 'level', at: Date.now(), bags: Number(chipVal('l-lvl')) });
    commit('Нивото е записано');
  },
  'save-plan'() {
    const v = $('#pl-date').value; if (!v) return toast('Избери дата');
    S.settings.plannedBig = new Date(v + 'T09:00').getTime(); commit('Планирано');
  },
  'clear-plan'() { S.settings.plannedBig = null; commit('Планът е махнат'); },
  ics(el) {
    const i = cleaningInfo(el.dataset.kind); applySmoke(el.dataset.kind === 'small' ? i : cleaningInfo('small'), el.dataset.kind === 'big' ? i : cleaningInfo('big'));
    if (i.none) return;
    addToCalendar(el.dataset.kind === 'small' ? 'Малко почистване на котела' : 'Голямо почистване на котела', i.kind === 'big' && i.planned ? Math.min(i.planned, i.due) : i.due);
  },
  del(el) {
    const e = S.events.find(x => x.id === el.dataset.id); if (!e) return;
    const [, t] = eventLabel(e);
    if (!confirm(`Да изтрия ли „${t}“ от ${dt(e.at)}?`)) return;
    if (e.type === 'clean' && e.prevKg != null && last(evs('clean', x => x.kind === e.kind && x.prevKg != null)) === e) S.settings[e.kind].kg = e.prevKg;
    S.events = S.events.filter(x => x !== e); commit('Изтрито');
  },
  'save-settings'() {
    document.querySelectorAll('#app [data-k]').forEach(inp => {
      const path = inp.dataset.k.split('.');
      let v = inp.type === 'checkbox' ? inp.checked : inp.tagName === 'SELECT' ? inp.value : parseNum(inp.value);
      if (typeof v === 'number' && !(v > 0)) return;
      if (path.length === 2) S.settings[path[0]][path[1]] = v; else S.settings[path[0]] = v;
    });
    commit('Настройките са запазени');
  },
  export() {
    const stamp = new Date().toISOString().slice(0, 10);
    shareFile(`peleten-${stamp}.json`, 'application/json', JSON.stringify(S, null, 1));
  },
  import() {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json,application/json';
    inp.onchange = async () => {
      try {
        const data = JSON.parse(await inp.files[0].text());
        if (!Array.isArray(data.events) || typeof data.settings !== 'object') throw new Error();
        if (!confirm(`Импорт на ${data.events.length} записа. Текущите данни ще бъдат заменени. Продължи?`)) return;
        S = { settings: mergeSettings(data.settings), events: data.events }; commit('Импортирано');
      } catch { toast('Файлът не е валиден архив'); }
    };
    inp.click();
  },
  reset() {
    if (!confirm('Да изтрия ли ВСИЧКИ данни? Направи първо експорт.')) return;
    if (!confirm('Сигурен ли си? Това не може да се върне.')) return;
    S = { settings: structuredClone(DEFAULTS), events: [] }; TAB = 'dash'; commit('Всичко е изтрито');
  },
  'ob-done'() {
    const s = S.settings, now = Date.now();
    const bag = parseNum($('#ob-bag').value), hop = parseNum($('#ob-hopper').value);
    if (bag > 0) s.bagKg = bag; if (hop > 0) s.hopperBags = hop;
    const small = fromInput($('#ob-small').value), bigV = $('#ob-big').value, plan = $('#ob-plan').value;
    if (bigV) addEvent({ type: 'clean', kind: 'big', at: new Date(bigV + 'T12:00').getTime(), seed: true });
    if (small) addEvent({ type: 'clean', kind: 'small', at: small, seed: true });
    addEvent({ type: 'level', at: now, bags: Number(chipVal('ob-level')) || 0 });
    const stock = Math.round(parseNum($('#ob-stock').value));
    if (stock >= 0) addEvent({ type: 'count', at: now, bags: stock });
    if (plan) s.plannedBig = new Date(plan + 'T09:00').getTime();
    s.onboarded = true;
    commit('Готово! Записвай всяко зареждане.');
  },
};

function commit(msg) { closeSheet(); save(); render(); if (msg) toast(msg); }

document.addEventListener('click', e => {
  const chip = e.target.closest('.chips button');
  if (chip && chip.parentElement.id === 'theme') {
    chip.parentElement.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === chip));
    S.settings.theme = chip.dataset.v; save(); applyTheme(); return;
  }
  if (chip) {
    const wasOn = chip.classList.contains('on'), optional = chip.parentElement.id === 'c-rating';
    chip.parentElement.querySelectorAll('button').forEach(b => b.classList.remove('on'));
    if (!(wasOn && optional)) chip.classList.add('on');
    if (chip.parentElement.id === 'p-pal') purchaseCalc();
    return;
  }
  const go = e.target.closest('[data-tab-go]');
  if (go) { TAB = go.dataset.tabGo; render(); $('#app').scrollTo(0, 0); return; }
  const tab = e.target.closest('#tabs button');
  if (tab) { TAB = tab.dataset.tab; render(); $('#app').scrollTo(0, 0); return; }
  const el = e.target.closest('[data-act]');
  if (el && ACTIONS[el.dataset.act]) ACTIONS[el.dataset.act](el);
});

/* ---------- boot ---------- */
(async function boot() {
  const saved = await store.get();
  if (saved && saved.events) S = { settings: mergeSettings(saved.settings), events: saved.events };
  render();
  setInterval(() => { if ($('#sheet').hidden && TAB === 'dash') render(); }, 60e3);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && $('#sheet').hidden) render(); });
  try { navigator.storage?.persist?.(); } catch {}
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
