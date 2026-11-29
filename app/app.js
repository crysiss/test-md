'use strict';
/* Пелетен дневник — local-first PWA. All data stays in this browser (IndexedDB). */

const DAY = 864e5, HOUR = 36e5;
const DEFAULTS = {
  bagKg: 15, hopperBags: 9, pelletType: 'sunflower', startRateKg: 40,
  small: { kg: 200, maxDays: 7, autoTune: true },
  big: { kg: 1000, maxDays: 30, autoTune: true },
  feedDustGraceH: 12, bagsPerPallet: 70, pricePerTon: 260, currency: '€',
  storageBags: 200, leadDays: 7, countEveryDays: 14,
  plannedBig: null, onboarded: false,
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
let SIM = [];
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
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const kgOf = bags => bags * S.settings.bagKg;
const num = (n, d = 0) => Number(n).toLocaleString('bg-BG', { maximumFractionDigits: d, minimumFractionDigits: d });
const bagsTxt = b => `${num(b, b % 1 ? 1 : 0)} ${Math.abs(b) === 1 ? 'чувал' : 'чувала'}`;
const fDT = new Intl.DateTimeFormat('bg-BG', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const fD = new Intl.DateTimeFormat('bg-BG', { weekday: 'short', day: 'numeric', month: 'short' });
const dt = ms => fDT.format(ms);
const d = ms => fD.format(ms);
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
// Burn rate (kg/day): each refill tops the hopper back up, so its bags = what burned since the previous refill.
// Rate = all refills except the first in the window / time from first to last refill.
function rateInfo(t = Date.now()) {
  for (const win of [7, 14]) {
    const r = evs('refill', e => e.at <= t && e.at > t - win * DAY);
    if (r.length >= 2) {
      const span = (last(r).at - r[0].at) / DAY;
      if (span >= 3 / 24) {
        const kg = r.slice(1).reduce((s, e) => s + kgOf(e.bags), 0);
        return { kg: Math.max(1, kg / span), fromData: true };
      }
    }
  }
  return { kg: S.settings.startRateKg, fromData: false };
}
const rateAt = t => rateInfo(t).kg;

// Hopper as a balance: refills add (capped), burning subtracts, level checks overwrite.
function simulate() {
  const cap = kgOf(S.settings.hopperBags);
  const list = S.events.filter(e => e.type === 'refill' || e.type === 'level').sort((a, b) => a.at - b.at);
  const steps = []; let level = 0, cum = 0, t = null;
  for (const e of list) {
    if (t !== null) { const b = Math.min(level, rateAt(e.at - 1) * (e.at - t) / DAY); level -= b; cum += b; }
    level = e.type === 'level' || e.full ? (e.type === 'level' ? kgOf(e.bags) : cap) : Math.min(cap, level + kgOf(e.bags));
    t = e.at; steps.push({ t, level, cum });
  }
  return steps;
}
function hopperAt(T) {
  if (!SIM.length) return { level: null, cum: S.settings.startRateKg * T / DAY };
  if (T < SIM[0].t) return { level: null, cum: SIM[0].cum - S.settings.startRateKg * (SIM[0].t - T) / DAY };
  let s = SIM[0];
  for (const x of SIM) { if (x.t <= T) s = x; else break; }
  const b = Math.min(s.level, rateAt(T) * (T - s.t) / DAY);
  return { level: s.level - b, cum: s.cum + b };
}
const burnedSince = t => Math.max(0, hopperAt(Date.now()).cum - hopperAt(t).cum);

function cleaningInfo(kind) {
  const now = Date.now(), cfg = S.settings[kind];
  const lastClean = last(evs('clean', e => kind === 'small' || e.kind === 'big'));
  if (!lastClean) return { kind, none: true };
  const burned = burnedSince(lastClean.at);
  const days = (now - lastClean.at) / DAY;
  const rate = rateAt(now);
  const byKg = now + Math.max(0, cfg.kg - burned) / rate * DAY;
  const byDays = lastClean.at + cfg.maxDays * DAY;
  const info = { kind, last: lastClean, burned, days, byKg, byDays, due: Math.min(byKg, byDays), progress: Math.max(burned / cfg.kg, days / cfg.maxDays), msgs: [] };
  info.status = info.progress >= 1 ? 'red' : info.progress >= 0.7 ? 'yellow' : 'green';
  if (kind === 'small') {
    const sig = evs('signal', e => e.kind === 'feed_dust' && e.at > lastClean.at)[0];
    if (sig) {
      const deadline = sig.at + S.settings.feedDustGraceH * HOUR;
      info.due = Math.min(info.due, deadline); info.status = 'red'; info.feedDust = true;
      info.msgs.push(['red', now > deadline ? `Прах в тръбата (${dt(sig.at)}) — почистването е просрочено.` : `Прах в тръбата — почисти до ${dt(deadline)}.`]);
    }
  } else if (S.settings.plannedBig) {
    info.planned = S.settings.plannedBig;
    if (info.due < info.planned - 3 * DAY) info.msgs.push(['yellow', `По кг е около ${d(info.due)}, по-рано от плана.`]);
  }
  return info;
}

function applySmoke(sm, bg) {
  const lastAny = last(evs('clean'));
  const smoke = last(evs('signal', e => e.kind === 'smoke' && (!lastAny || e.at > lastAny.at)));
  if (!smoke) return;
  if (!sm.none && (sm.feedDust || sm.progress >= 0.7)) {
    sm.status = 'red'; sm.due = Math.min(sm.due, Date.now());
    sm.msgs.push(['red', 'Задимяване — първо направи малкото почистване. Проветри помещението.']);
  } else if (!bg.none) {
    bg.status = 'red'; bg.due = Math.min(bg.due, Date.now());
    bg.msgs.push(['red', 'Задимяване — препоръчва се голямо почистване сега. Проветри помещението.']);
  }
}

function hopperInfo() {
  const now = Date.now();
  if (!SIM.length) return { none: true };
  const { level } = hopperAt(now);
  const cap = kgOf(S.settings.hopperBags), rate = rateAt(now);
  const bags = level / S.settings.bagKg;
  return { bags, freeBags: Math.max(0, S.settings.hopperBags - bags), emptyAt: now + level / rate * DAY, status: level <= 0 ? 'red' : bags <= 1.5 ? 'yellow' : 'green', pct: level / cap };
}

function pricePerKg() {
  const p = last(evs('purchase', e => e.priceTotal > 0 && e.bags > 0));
  return p ? p.priceTotal / kgOf(p.bags) : S.settings.pricePerTon / 1000;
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
  const approx = !count || now - count.at > s.countEveryDays * DAY;
  const status = bags <= 0 || orderBy <= now ? 'red' : orderBy - now < 7 * DAY ? 'yellow' : 'green';
  return { bags, runOut, orderBy, approx, count, free: s.storageBags - bags, status };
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

function cleaningCard(i) {
  const name = i.kind === 'small' ? 'Малко' : 'Голямо';
  const cfg = S.settings[i.kind];
  if (i.none) return card({ title: name, status: 'grey', statusText: '—', sub: 'Няма данни.', actions: `<button class="small" data-act="clean" data-kind="${i.kind}">Запиши</button>` });
  const overdue = i.due < Date.now();
  return card({
    title: name, status: i.status, statusText: overdue ? 'Просрочено' : STATUS_TXT[i.status],
    big: d(i.due),
    sub: `${rel(i.due)}` +
      `<div class="kv2"><span>Изгорени</span><b>${num(i.burned)} от ${num(cfg.kg)} кг</b></div>` +
      `<div class="kv2"><span>Изминали</span><b>${num(i.days, 1)} от ${cfg.maxDays} дни</b></div>` +
      `<div class="kv2"><span>Последно</span><b>${d(i.last.at)}</b></div>` +
      (i.planned ? `<div class="kv2"><span>Планирано</span><b>${d(i.planned)}</b></div>` : '') +
      `<div class="hint">Чисти се при първото достигнато: кг или дни.</div>`,
    progress: i.progress, msgs: i.msgs,
    actions: `<button class="small" data-act="ics" data-kind="${i.kind}" aria-label="В Календар">📅</button>` + (i.kind === 'big' ? `<button class="small" data-act="plan">План</button>` : ''),
  });
}

function renderDash() {
  const s = S.settings, now = Date.now();
  const sm = cleaningInfo('small'), bg = cleaningInfo('big');
  applySmoke(sm, bg);
  const hp = hopperInfo(), st = stockInfo(), ri = rateInfo(now), ppk = pricePerKg();
  const perDay = ri.kg * ppk;
  let html = `<h1>Пелетен дневник</h1><div class="sub">${dt(now)}</div>
    <div class="actions">
      <button class="primary" data-act="refill">+ Зареждане</button>
      <button data-act="clean">✓ Почистих</button>
      <button data-act="signal">⚠ Сигнал</button>
    </div>`;
  html += `<h2>Пелети</h2><div class="grid2">`;
  html += hp.none
    ? card({ title: 'Бункер', status: 'grey', statusText: '—', sub: 'Отбележи нивото или запиши зареждане.', actions: `<button class="small" data-act="level">Ниво</button>` })
    : card({ title: 'Бункер', status: hp.status, statusText: hp.status === 'red' ? 'Празен' : hp.status === 'yellow' ? 'Зареди' : 'OK',
      big: `~${num(hp.bags, 1)}<span class="sub"> чувала</span>`, sub: `капацитет ${s.hopperBags}` + (hp.bags > 0 ? `<div class="kv2"><span>Празен около</span><b>${dt(hp.emptyAt)}</b></div><div class="hint">${rel(hp.emptyAt)}</div>` : '<div class="kv2"><b>Вероятно е празен</b></div>'),
      progress: hp.pct, actions: `<button class="small" data-act="level">Ниво</button>` });
  html += st.none
    ? card({ title: 'Склад', status: 'grey', statusText: '—', sub: 'Преброй чувалите или добави покупка.', actions: `<button class="small" data-act="count">Преброих</button>` })
    : card({ title: 'Склад', status: st.status, statusText: st.status === 'red' ? 'Поръчай' : st.status === 'yellow' ? 'Скоро' : 'OK',
      big: `<span class="${st.approx ? 'approx' : ''}">${st.approx ? '~' : ''}${num(st.bags)}</span><span class="sub"> чувала</span>`,
      sub: `свободни ~${num(Math.max(0, st.free))}<div class="kv2"><span>Стигат до</span><b>${d(st.runOut)}</b></div><div class="kv2"><span>Поръчай до</span><b>${d(st.orderBy)}</b></div>`,
      progress: Math.max(0, st.bags) / s.storageBags,
      actions: `<button class="small" data-act="count">Преброй</button><button class="small" data-act="purchase">+ Купих</button>` });
  html += `</div>`;
  if (!st.none && st.approx) {
    html += `<div class="msg yellow" style="margin-top:10px">${st.count ? `Складът е преброен ${rel(st.count.at)}. Преброй пак.` : 'Складът още не е преброен.'}</div>`;
  }
  html += `<h2>Следващи почиствания</h2><div class="grid2">${cleaningCard(sm)}${cleaningCard(bg)}</div>`;
  html += `<h2>Разход</h2>` + card({
    title: ri.fromData ? 'Последните 7 дни' : 'Стартова оценка (още няма достатъчно зареждания)',
    big: `${num(ri.kg)} кг/ден`,
    sub: `${num(ri.kg / s.bagKg, 1)} чувала/ден · ${num(perDay, 2)} ${s.currency}/ден · ~${num(perDay * 30)} ${s.currency}/месец`,
  });
  return html;
}

function eventLabel(e) {
  switch (e.type) {
    case 'refill': return ['🪣', `Зареждане · ${bagsTxt(e.bags)}${e.full ? ' · догоре' : ''}`];
    case 'clean': return [e.kind === 'big' ? '🧰' : '🧹', `${e.kind === 'big' ? 'Голямо' : 'Малко'} почистване${e.rating ? ` · ${RATING[e.rating][0]}` : ''}${e.prevKg ? ` · праг ${e.prevKg}→${e.newKg} кг` : ''}`];
    case 'signal': return [SIGNALS[e.kind]?.[0] || '⚠️', SIGNALS[e.kind]?.[1] || 'Сигнал'];
    case 'purchase': return ['🚚', `Покупка · ${bagsTxt(e.bags)}${e.priceTotal ? ` · ${num(e.priceTotal, 2)} ${S.settings.currency}` : ''}`];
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
    return `<div class="item"><span class="ic">${ic}</span><span class="t">${esc(t)}<small>${dt(e.at)}${e.note ? ' · ' + esc(e.note) : ''}</small></span><button data-act="del" data-id="${e.id}" aria-label="Изтрий">✕</button></div>`;
  }).join('') + `</div>`;
}

function field(lbl, key, val, attrs = '') { return `<label>${lbl}</label><input data-k="${key}" value="${esc(val)}" ${attrs}>`; }
function renderSettings() {
  const s = S.settings;
  const n = 'type="number" inputmode="decimal" step="any"';
  return `<h1>Настройки</h1>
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
    ${field('Чували в палет', 'bagsPerPallet', s.bagsPerPallet, n)}
    ${field(`Цена за тон (${s.currency})`, 'pricePerTon', s.pricePerTon, n)}
    ${field('Капацитет на склада (чувала)', 'storageBags', s.storageBags, n)}
    ${field('Срок за доставка (дни)', 'leadDays', s.leadDays, n)}
    ${field('Напомняне за преброяване на всеки (дни)', 'countEveryDays', s.countEveryDays, n)}
  </div>
  <div class="row"><button class="primary" data-act="save-settings" style="flex:1;padding:14px">Запази</button></div>
  <h2>Данни</h2><div class="card">
    <div class="sub">Данните са само на този телефон. Прави архив от време на време.</div>
    <div class="row"><button class="small" data-act="export">⬇ Експорт (архив)</button><button class="small" data-act="import">⬆ Импорт</button></div>
    <div class="row"><button class="small danger" data-act="reset">Изтрий всичко</button></div>
  </div>
  <p class="sub" style="text-align:center;margin-top:24px">Пелетен дневник · v1.1</p>`;
}

function renderOnboarding() {
  const now = Date.now();
  return `<h1>Добре дошъл 👋</h1>
  <p class="sub">Няколко въпроса, за да започнат прогнозите веднага. Всичко може да се промени после.</p>
  <div class="card">
    <label>Тегло на чувал (кг)</label><input id="ob-bag" type="number" inputmode="decimal" value="${S.settings.bagKg}">
    <label>Капацитет на бункера (чувала)</label><input id="ob-hopper" type="number" inputmode="decimal" value="${S.settings.hopperBags}">
    <label>Последно малко почистване</label><input id="ob-small" type="datetime-local" value="${toLocalInput(now)}">
    <label>Последно голямо почистване (приблизително)</label><input id="ob-big" type="date" value="${toDateInput(now - 14 * DAY)}">
    <label>Планирано следващо голямо почистване (по желание)</label><input id="ob-plan" type="date">
    <label>Колко чувала има сега в бункера (на око)?</label>
    <div class="chips" id="ob-level">${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => `<button data-v="${n}" class="${n === 3 ? 'on' : ''}">${n}</button>`).join('')}</div>
    <label>Колко чувала има в склада? (по желание)</label><input id="ob-stock" type="number" inputmode="numeric" placeholder="напр. 50">
  </div>
  <div class="row"><button class="primary" data-act="ob-done" style="flex:1;padding:16px">Готово</button></div>`;
}

function render() {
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
    <label>Друго количество (напр. 2.5)</label><input id="r-other" type="number" inputmode="decimal" step="0.5" placeholder="по избор">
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
    <label>Палети (по ${s.bagsPerPallet} чувала)</label>${chips('p-pal', [[0, '0'], [1, '1'], [2, '2'], [3, '3']], 1)}
    <label>или брой чувала (ако не е на палет)</label><input id="p-bags" type="number" inputmode="numeric" placeholder="по избор">
    <label>Обща цена (${s.currency})</label><input id="p-price" type="number" inputmode="decimal" step="any" placeholder="празно = по цената за тон (${s.pricePerTon} ${s.currency}/т)">
    <label>Кога</label><input id="p-at" type="datetime-local" value="${toLocalInput(Date.now())}">
    <label>Доставчик / бележка</label><input id="p-note" placeholder="по избор">
    ${foot('save-purchase')}`);
}

function sheetCount() {
  const st = stockInfo();
  openSheet(`<h3>Преброих склада</h3>
    <div class="sub">${st.none ? '' : `Очаквано: ~${num(st.bags)} чувала`}</div>
    <label>Колко чувала има?</label><input id="k-bags" type="number" inputmode="numeric" value="${st.none ? '' : Math.max(0, Math.round(st.bags))}">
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
  'save-refill'() {
    const other = parseFloat($('#r-other').value);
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
    if (refill) addEvent({ type: 'refill', at: at + 1000, bags: refill });
    commit(prevKg != null ? `Почистването е записано. Прагът стана ${S.settings[kind].kg} кг.` : 'Почистването е записано');
  },
  'save-signal'() {
    addEvent({ type: 'signal', kind: chipVal('s-kind') || 'other', at: fromInput($('#s-at').value) || Date.now(), note: $('#s-note').value.trim() || undefined });
    commit('Сигналът е записан');
  },
  'save-purchase'() {
    const s = S.settings, custom = parseInt($('#p-bags').value, 10);
    const pallets = Number(chipVal('p-pal')) || 0;
    const bags = custom > 0 ? custom : pallets * s.bagsPerPallet;
    if (!(bags > 0)) return toast('Въведи количество');
    const price = parseFloat($('#p-price').value);
    addEvent({ type: 'purchase', at: fromInput($('#p-at').value) || Date.now(), bags, pallets: custom > 0 ? undefined : pallets,
      priceTotal: price > 0 ? price : Math.round(kgOf(bags) / 1000 * s.pricePerTon * 100) / 100, note: $('#p-note').value.trim() || undefined });
    const bg = cleaningInfo('big');
    commit(!bg.none && bg.progress >= 0.7 ? 'Нов палет — добър момент за голямо почистване.' : `Добавени ${bagsTxt(bags)}`);
  },
  'save-count'() {
    const bags = parseInt($('#k-bags').value, 10);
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
      let v = inp.type === 'checkbox' ? inp.checked : inp.tagName === 'SELECT' ? inp.value : parseFloat(inp.value);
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
    const bag = parseFloat($('#ob-bag').value), hop = parseFloat($('#ob-hopper').value);
    if (bag > 0) s.bagKg = bag; if (hop > 0) s.hopperBags = hop;
    const small = fromInput($('#ob-small').value), bigV = $('#ob-big').value, plan = $('#ob-plan').value;
    if (bigV) addEvent({ type: 'clean', kind: 'big', at: new Date(bigV + 'T12:00').getTime(), seed: true });
    if (small) addEvent({ type: 'clean', kind: 'small', at: small, seed: true });
    addEvent({ type: 'level', at: now, bags: Number(chipVal('ob-level')) || 0 });
    const stock = parseInt($('#ob-stock').value, 10);
    if (stock >= 0) addEvent({ type: 'count', at: now, bags: stock });
    if (plan) s.plannedBig = new Date(plan + 'T09:00').getTime();
    s.onboarded = true;
    commit('Готово! Записвай всяко зареждане.');
  },
};

function commit(msg) { closeSheet(); save(); render(); if (msg) toast(msg); }

document.addEventListener('click', e => {
  const chip = e.target.closest('.chips button');
  if (chip) {
    const wasOn = chip.classList.contains('on'), optional = chip.parentElement.id === 'c-rating';
    chip.parentElement.querySelectorAll('button').forEach(b => b.classList.remove('on'));
    if (!(wasOn && optional)) chip.classList.add('on');
    return;
  }
  const tab = e.target.closest('#tabs button');
  if (tab) { TAB = tab.dataset.tab; render(); window.scrollTo(0, 0); return; }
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
