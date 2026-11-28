/**
 * @title WiEnergy energy community surplus to relay
 * @description Switches a relay (boiler, heating rod, SG-Ready contact) on while
 *   the WiEnergy energy community (Vienna, Austria) forecasts a surplus for the
 *   current quarter-hour. Community dropdown, modes with Austrian SNAP/WiNAP
 *   grid tariff windows, backup run, boiler-full detection, energy counter and
 *   LED-ring colours, grouped as one card of Virtual Components.
 * @status production
 * @link https://github.com/ALLTERCO/shelly-script-examples/blob/main/http-integrations/wienergy/wienergy-surplus-relay_vc.shelly.js
 */

/**
 * Written for small devices (Plug S/M Gen3): Shelly keeps the script source in
 * RAM, so the code is compact, uses flat callbacks, no JSON.parse of the
 * forecast and one 60 s timer. Description, settings and rules: README.md.
 *
 * Components Created (8 of the 10 allowed per device, groups included):
 * Text signal, Text status, Text counter, Enum mode, Enum backup run,
 * Number minimum community run, Number run time, Enum community, Group.
 * Components of earlier versions are deleted (only their own names).
 */

// ============================================================================
// CONFIGURATION (mode, backup run, run times and community: in the app)
// ============================================================================

let CONFIG = {
  communityId: 'RC106901', // initial community, e.g. EEG Bruckhaufen
  switchId: 0,
  minOnMinutes: 15,
  startDelayMinutes: 5, // random start delay on community surplus
  tariffDelayMinutes: 20, // random start delay in SNAP/WiNAP and backup run
  mode: 'community', // initial mode, see README
  emergency: 'off', // initial backup run: 'off' or hour, e.g. '6'
  emergencyMinutes: 60, // backup run length if the run time is 0
  fallbackMinutes: 30, // initial minimum community run
  runMinutes: 0, // initial run time, 0 = whole SNAP/WiNAP window
  fullDetection: true, // boiler full: load dropped while on
  fullMinLoadW: 300,
  fullBelowW: 50,
  fullAfterMinutes: 5,
  fullPauseMinutes: 180,
  ledRing: true, // plugs: LED ring colour follows the signal
  pollMinutes: 10,
  groupName: 'WiEnergy',
  api: 'https://api.eeg-wienergy.at/api/v1/public/communities'
};

let N = {
  signal: 'WiEnergy Ampel',
  status: 'WiEnergy Status',
  counter: 'WiEnergy Zähler',
  mode: 'WiEnergy Modus',
  emergency: 'WiEnergy Notlauf',
  fallback: 'WiEnergy Mindestlaufzeit Gemeinschaft',
  run: 'WiEnergy Laufzeit',
  community: 'WiEnergy Gemeinschaft'
};
let OLD = ['WiEnergy Gemeinschaftsüberschuss', 'WiEnergy Bilanz Gemeinschaft',
  'WiEnergy Automatik', 'WiEnergy Laufzeit SNAP/WiNAP'];
let LEVEL = { S: 'Überschuss', s: 'Überschuss', b: 'Ausgeglichen', d: 'Defizit',
  u: 'Keine verlässliche Aussage', x: 'Veraltet', w: 'Warte auf Daten' };
let REASON = { c: 'Gemeinschaft', s: 'SNAP', w: 'WiNAP', n: 'Notlauf' };
let SHORT = { c: 'Gem.', s: 'SNAP', w: 'WiNAP', n: 'Not', m: 'Hand' };

// ============================================================================
// STATE
// ============================================================================

let F = null; // forecast: { exp, len, t0, lv: 'SSbdd…', b: [W, …] }
let fetchedAt = 0;
let fetchText = '';
let lastError = '';
let community = CONFIG.communityId;
let names = {}; // community id -> name
let V = {}; // virtual component handles by key
let KEY = {}; // component keys ('text:200') by key
let groupId = null;
let mine = false; // relay switched on by this script
let reason = '';
let onSince = 0;
let startAt = 0; // pending switch-on time
let lastTick = 0;
let startedAt = 0;
let dayKey = 0;
let comMin = 0; // community minutes on this energy day
let hours = {}; // unix hour -> minutes on
let loadSeen = false;
let lowSince = 0;
let fullUntil = 0;
let fullDay = 0;
let lastFull = 0;
let cnt = { d: 0, t: {}, all: 0, u: 'kWh' };
let lastWh = -1;
let saved = 0;
let led = '';

// ============================================================================
// HELPERS
// ============================================================================

// Number after "key" in a JSON text (only basic string functions are used:
// Shelly scripts lack many Array/String methods)
function num(str, key) {
  let i = str.indexOf(key);
  let j;
  if (i < 0) return null;
  i += key.length;
  j = i;
  while (j < str.length && '-.0123456789'.indexOf(str.slice(j, j + 1)) >= 0) j++;
  return j > i ? Number(str.slice(i, j)) : null;
}

function has(arr, v) {
  let i;
  for (i = 0; i < arr.length; i++) if (arr[i] === v) return true;
  return false;
}

function fmt(x, d) {
  let f = d === 2 ? 100 : d === 1 ? 10 : 1;
  let v = Math.round(Math.abs(x) * f);
  let w = Math.floor(v / f);
  let r = String(v - w * f);
  while (r.length < d) r = '0' + r;
  return (x < 0 ? '-' : '') + w + (d > 0 ? ',' + r : '');
}

function setVc(k, v) {
  if (V[k] && V[k].getValue() !== v) V[k].setValue(v);
}

function getVc(k, def) {
  let v = V[k] ? V[k].getValue() : null;
  return v === null || v === undefined || v === '' ? def : v;
}

function sw() {
  return Shelly.getComponentStatus('switch', CONFIG.switchId) || {};
}

function setRelay(on) {
  Shelly.call('Switch.Set', { id: CONFIG.switchId, on: on });
}

// Local time from the device clock: { ymd, month, minute } shifted by sh minutes
function local(t, sh) {
  let sys = Shelly.getComponentStatus('sys');
  if (!sys || !sys.time) return null;
  let off = Number(sys.time.slice(0, 2)) * 60 + Number(sys.time.slice(3, 5)) - Math.floor((t % 86400) / 60);
  if (off > 720) off -= 1440;
  if (off < -720) off += 1440;
  let lt = t + (off + sh) * 60;
  let z = Math.floor(lt / 86400);
  let m = lt - z * 86400;
  z += 719468;
  let era = Math.floor(z / 146097);
  let doe = z - era * 146097;
  let yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  let doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  let mp = Math.floor((5 * doy + 2) / 153);
  let mo = mp < 10 ? mp + 3 : mp - 9;
  let y = yoe + era * 400 + (mo <= 2 ? 1 : 0);
  return { ymd: y * 10000 + mo * 100 + doy - Math.floor((153 * mp + 2) / 5) + 1, month: mo, minute: Math.floor(m / 60) };
}

// Energy day 05:00-05:00, so a WiNAP night belongs to the evening before
function eday(t) {
  let p = local(t, -300);
  return p ? p.ymd : 0;
}

// Forecast code for time t: S surplus+go, s surplus, b, d, u, x expired, w waiting
function code(t) {
  if (!F) return 'w';
  if (t >= F.exp) return 'x';
  let i = Math.floor((t - F.t0) / F.len);
  return i >= 0 && i < F.lv.length ? F.lv.slice(i, i + 1) : 'u';
}

function balance(t) {
  if (!F) return null;
  let i = Math.floor((t - F.t0) / F.len);
  return i >= 0 && i < F.b.length ? F.b[i] : null;
}

// SNAP 1 Apr-30 Sep 10-16 h (since 2026), WiNAP 1 Oct-31 Mar 23-05 h (from Oct 2027)
// returns { k: 's'|'w', end: minutes to the end of the window } or null
function tariff(t) {
  let p = local(t, 0);
  if (!p) return null;
  if (p.month >= 4 && p.month <= 9 && p.minute >= 600 && p.minute < 960 && p.ymd >= 20260401) return { k: 's', end: 960 - p.minute };
  p = local(t, -300);
  if ((p.month >= 10 || p.month <= 3) && p.minute >= 1080 && p.ymd >= 20271001) return { k: 'w', end: 1440 - p.minute };
  return null;
}

function surplusLater(t) {
  let today = eday(t);
  let i;
  if (!F || t >= F.exp) return false;
  for (i = Math.floor((t - F.t0) / F.len) + 1; i < F.lv.length; i++) {
    if (F.lv.slice(i, i + 1) === 'S' && eday(F.t0 + i * F.len) === today) return true;
  }
  return false;
}

function ran24(t) {
  let h = Math.floor(t / 3600);
  let s = 0;
  let keep = {};
  let k;
  for (k in hours) {
    if (Number(k) > h - 24) {
      keep[k] = hours[k];
      s += hours[k];
    }
  }
  hours = keep;
  return s;
}

// ============================================================================
// DECISION
// ============================================================================

// Why the relay should be on: 'c' community, 's' SNAP, 'w' WiNAP, 'n' backup run, '' none
function want(t) {
  let mode = getVc('mode', CONFIG.mode);
  let run = getVc('run', CONFIG.runMinutes);
  let fb = run > 0 ? run : getVc('fallback', CONFIG.fallbackMinutes);
  let em = getVc('emergency', CONFIG.emergency);
  let w = tariff(t);
  let p;
  if (mode === 'off' || t < fullUntil) return '';
  if (mode !== 'tariff' && code(t) === 'S') return 'c';
  if (w && (run <= 0 || w.end <= run + CONFIG.tariffDelayMinutes)) {
    if (mode === 'tariff' || mode === 'community_or_tariff') return w.k;
    if (mode === 'community_else_tariff' && (F || t - startedAt >= 900) &&
      !(dayKey === eday(t) && comMin >= fb) && fullDay !== eday(t) && !surplusLater(t)) return w.k;
  }
  if (em !== 'off' && !(lastFull && t - lastFull < 86400)) {
    run = run > 0 ? run : CONFIG.emergencyMinutes;
    p = local(t, 0);
    let end = p ? (Number(em) * 60 - p.minute + 1440) % 1440 : 0;
    if (end > 0 && end <= run + CONFIG.tariffDelayMinutes && ran24(t) < run) return 'n';
  }
  return '';
}

// ============================================================================
// COUNTER, BOILER FULL, LED
// ============================================================================

function count(t, on, dt) {
  let st = sw();
  let a = 0;
  let k = on && mine ? reason : 'm';
  if (cnt.d !== dayKey) {
    cnt.d = dayKey;
    cnt.t = {};
  }
  if (st.aenergy) {
    cnt.u = 'kWh';
    if (lastWh >= 0 && st.aenergy.total >= lastWh) a = (st.aenergy.total - lastWh) / 1000;
    lastWh = st.aenergy.total;
  } else {
    cnt.u = 'min';
    a = on ? dt : 0;
  }
  if (a <= 0 || a > 10) return;
  cnt.t[k] = (cnt.t[k] || 0) + a;
  if (k === 'c') cnt.all += a;
  if (t - saved >= 600 && Script.storage) {
    saved = t;
    Script.storage.setItem('wie', JSON.stringify(cnt));
  }
}

function counterText() {
  let d = cnt.u === 'kWh' ? 2 : 0;
  let s = 0;
  let p = '';
  let k;
  for (k in SHORT) {
    if (cnt.t[k] > 0) {
      s += cnt.t[k];
      p += (p ? ' · ' : ': ') + SHORT[k] + ' ' + fmt(cnt.t[k], d);
    }
  }
  return 'Heute ' + fmt(s, d) + ' ' + cnt.u + p + ' | gesamt Gemeinschaft ' + fmt(cnt.all, d ? 1 : 0) + ' ' + cnt.u;
}

function checkFull(t, on) {
  let p = sw().apower;
  if (!CONFIG.fullDetection || !on || typeof p !== 'number') {
    lowSince = 0;
    return;
  }
  if (p >= CONFIG.fullMinLoadW) loadSeen = true;
  if (!loadSeen || p >= CONFIG.fullBelowW) {
    lowSince = 0;
    return;
  }
  if (!lowSince) lowSince = t;
  if (t - lowSince >= CONFIG.fullAfterMinutes * 60) {
    print('WiEnergy: boiler full');
    fullUntil = t + CONFIG.fullPauseMinutes * 60;
    fullDay = dayKey;
    lastFull = t;
    lowSince = 0;
    if (mine) {
      setRelay(false);
      mine = false;
    }
  }
}

function setLed(c) {
  let rgb = c === 'S' || c === 's' ? [0, 100, 0] : c === 'b' ? [100, 70, 0] : c === 'd' ? [100, 0, 0] : [100, 100, 100];
  let br = rgb[1] === 100 && rgb[0] === 100 ? 15 : 100;
  let key = rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' + br;
  if (!CONFIG.ledRing || key === led || !Shelly.getComponentConfig('plugs_ui')) return;
  led = key;
  let col = {};
  col['switch:' + CONFIG.switchId] = { on: { rgb: rgb, brightness: br }, off: { rgb: rgb, brightness: br } };
  Shelly.call('PLUGS_UI.SetConfig', { config: { leds: { mode: 'switch', colors: col } } });
}

// ============================================================================
// MAIN LOOP (every 60 s)
// ============================================================================

function tick() {
  let sys = Shelly.getComponentStatus('sys');
  let t = sys ? sys.unixtime : null;
  let on = sw().output === true;
  let c = getVc('community', community);
  let r;
  let dt;
  if (c !== community) {
    community = c;
    F = null;
    fetchedAt = 0;
    renameGroup();
  }
  if (!t) {
    setVc('status', 'Uhrzeit noch nicht gesetzt');
    return;
  }
  if (t - fetchedAt >= Math.max(5, CONFIG.pollMinutes) * 60) fetchForecast(t);
  if (mine && !on) mine = false;
  dt = lastTick ? Math.min(5, (t - lastTick) / 60) : 0;
  lastTick = t;
  if (eday(t) !== dayKey) {
    dayKey = eday(t);
    comMin = 0;
  }
  if (on) hours[Math.floor(t / 3600)] = (hours[Math.floor(t / 3600)] || 0) + dt;
  if (on && mine && reason === 'c') comMin += dt;
  count(t, on, dt);
  checkFull(t, on);
  on = sw().output === true;

  r = want(t);
  if (getVc('mode', CONFIG.mode) === 'off' && mine && on) {
    setRelay(false);
    mine = false;
  } else if (r && !on) {
    if (!startAt) startAt = t + Math.floor(Math.random() * (r === 'c' ? CONFIG.startDelayMinutes : CONFIG.tariffDelayMinutes)) * 60;
    if (t >= startAt) {
      startAt = 0;
      setRelay(true);
      mine = true;
      reason = r;
      onSince = t;
      on = true;
    }
  } else if (!r) {
    startAt = 0;
    if (on && mine && t - onSince >= CONFIG.minOnMinutes * 60) {
      setRelay(false);
      mine = false;
      on = false;
    }
  } else if (mine) {
    reason = r;
  }

  c = code(t);
  setLed(c);
  let b = c === 'x' || c === 'w' ? null : balance(t);
  setVc('signal', LEVEL[c] + (b === null ? '' : ' · ' + (b > 0 ? '+' : '') + fmt(b / 1000, 1) + ' kW'));
  setVc('status', (t < fullUntil ? 'Boiler voll · ' : '') + (on && mine ? 'Ein: ' + REASON[reason] + ' · ' : '') +
    (lastError ? 'Abruf fehlgeschlagen: ' + lastError : fetchText ? 'Stand ' + fetchText : LEVEL.w));
  setVc('counter', counterText());
}

// ============================================================================
// FORECAST (string scan instead of JSON.parse to save memory)
// ============================================================================

function fetchForecast(t) {
  fetchedAt = t;
  Shelly.call('HTTP.GET', { url: CONFIG.api + '/' + community + '/current', timeout: 20 }, onForecast, community);
}

function onForecast(res, err, msg, id) {
  if (id !== community) return;
  if (err !== 0 || !res || res.code !== 200) {
    lastError = err !== 0 ? String(msg || err) : 'HTTP ' + (res ? res.code : '?');
    print('WiEnergy: ' + lastError);
    return;
  }
  let s = res.body;
  let p = s.indexOf('"intervals":[');
  let f = { exp: num(s, '"expiresAt":'), len: num(s, '"intervalSeconds":') || 900, t0: null, lv: '', b: [] };
  let a;
  let e;
  let seg;
  if (p < 0 || !f.exp) {
    lastError = 'unerwartete Antwort';
    return;
  }
  while (true) {
    a = s.indexOf('{', p);
    e = s.indexOf('}', a);
    if (a < 0 || e < 0) break;
    seg = s.slice(a, e);
    if (f.t0 === null) f.t0 = num(seg, '"t":');
    let lv = seg.indexOf('"surplus"') >= 0 ? (seg.indexOf('"go":true') >= 0 ? 'S' : 's') :
      seg.indexOf('"balanced"') >= 0 ? 'b' : seg.indexOf('"deficit"') >= 0 ? 'd' : 'u';
    f.lv += lv;
    f.b.push(num(seg, '"balanceW":'));
    p = e + 1;
    if (s.slice(p, p + 1) === ']') break;
  }
  F = f.t0 === null ? null : f;
  lastError = '';
  let sys = Shelly.getComponentStatus('sys');
  fetchText = sys && sys.time ? sys.time : '';
}

// ============================================================================
// VIRTUAL COMPONENTS (own minimal setup: create, reuse by name, never delete
// foreign ones; group only renamed and refilled)
// ============================================================================

let specs = [];
let found = {}; // name -> { key, cfg }
let used = {}; // used group ids
let queue = [];
let qi = 0;

function label(view, extra) {
  let c = { name: extra.name, persisted: !!extra.persisted, meta: { ui: { view: view }, cloud: ['log'] } };
  let k;
  for (k in extra) if (k !== 'name' && k !== 'persisted') c[k] = extra[k];
  return c;
}

function listIds(list) {
  let r = [];
  let i;
  for (i = 0; i < list.length; i++) r.push(list[i].id);
  return r;
}

function buildSpecs(list) {
  let opts = [];
  let titles = {};
  let i;
  if (!has(listIds(list), CONFIG.communityId)) opts.push(CONFIG.communityId);
  for (i = 0; i < list.length; i++) {
    opts.push(list[i].id);
    titles[list[i].id] = list[i].name;
    names[list[i].id] = list[i].name;
  }
  let ce = label('dropdown', { name: N.community, persisted: true, options: opts, default_value: CONFIG.communityId });
  ce.meta.ui.titles = titles;
  let me = label('dropdown', { name: N.mode, persisted: true, default_value: CONFIG.mode,
    options: ['community', 'community_else_tariff', 'community_or_tariff', 'tariff', 'off'] });
  me.meta.ui.titles = { community: 'Nur Gemeinschaft', community_else_tariff: 'Gemeinschaft, sonst SNAP/WiNAP',
    community_or_tariff: 'Gemeinschaft und SNAP/WiNAP', tariff: 'Nur SNAP/WiNAP', off: 'Aus (keine Automatik)' };
  let ee = label('dropdown', { name: N.emergency, persisted: true, default_value: CONFIG.emergency,
    options: ['off', '5', '6', '7', '18', '21'] });
  ee.meta.ui.titles = { off: 'Aus', '5': 'fertig bis 5 Uhr', '6': 'fertig bis 6 Uhr', '7': 'fertig bis 7 Uhr',
    '18': 'fertig bis 18 Uhr', '21': 'fertig bis 21 Uhr' };
  let fe = label('field', { name: N.fallback, persisted: true, default_value: CONFIG.fallbackMinutes, min: 0, max: 480 });
  fe.meta.ui.unit = 'min';
  let re = label('field', { name: N.run, persisted: true, default_value: CONFIG.runMinutes, min: 0, max: 360 });
  re.meta.ui.unit = 'min';
  specs = [
    ['signal', 'text', label('label', { name: N.signal, default_value: '' })],
    ['status', 'text', label('label', { name: N.status, default_value: '' })],
    ['counter', 'text', label('label', { name: N.counter, default_value: '' })],
    ['mode', 'enum', me],
    ['emergency', 'enum', ee],
    ['fallback', 'number', fe],
    ['run', 'number', re],
    ['community', 'enum', ce]
  ];
}

function scan(offset) {
  Shelly.call('Shelly.GetComponents', { dynamic_only: true, offset: offset, include: ['config'] }, onScan, offset);
}

function onScan(res, err, msg, offset) {
  let l = res && res.components ? res.components : [];
  let i;
  let c;
  let n;
  for (i = 0; i < l.length; i++) {
    c = l[i];
    n = c.config && c.config.name ? c.config.name : '';
    if (c.key.indexOf('group:') === 0) {
      used[c.key.slice(6)] = true;
      if (groupId === null && (n === CONFIG.groupName || n.indexOf(CONFIG.groupName + ' ') === 0)) groupId = Number(c.key.slice(6));
    } else if (has(OLD, n)) {
      queue.push(['Virtual.Delete', { key: c.key }]);
    } else {
      found[n] = { key: c.key, cfg: c.config };
    }
  }
  if (err === 0 && res && offset + l.length < res.total && l.length > 0) {
    scan(offset + l.length);
    return;
  }
  Shelly.call('HTTP.GET', { url: CONFIG.api, timeout: 20 }, onList);
}

function onList(res, err) {
  let list = [];
  let s = err === 0 && res && res.code === 200 ? res.body : '';
  let p = 0;
  let a;
  let b;
  while (s && (a = s.indexOf('"id":"', p)) >= 0) {
    b = s.indexOf('"', a + 6);
    let n = s.indexOf('"name":"', b);
    list.push({ id: s.slice(a + 6, b), name: s.slice(n + 8, s.indexOf('"', n + 8)) });
    p = b;
  }
  let ex = found[N.community];
  if (!list.length && ex) {
    for (a = 0; a < ex.cfg.options.length; a++) {
      b = ex.cfg.options[a];
      list.push({ id: b, name: ex.cfg.meta && ex.cfg.meta.ui && ex.cfg.meta.ui.titles && ex.cfg.meta.ui.titles[b] || b });
    }
  }
  buildSpecs(list);
  let i;
  for (i = 0; i < specs.length; i++) {
    ex = found[specs[i][2].name];
    if (!ex) {
      queue.push(['Virtual.Add', { type: specs[i][1], config: specs[i][2] }, specs[i][0]]);
    } else {
      V[specs[i][0]] = Virtual.getHandle(ex.key);
      KEY[specs[i][0]] = ex.key;
      if (specs[i][1] === 'enum' && JSON.stringify(ex.cfg.options) !== JSON.stringify(specs[i][2].options)) {
        queue.push(['Enum.SetConfig', { id: Number(ex.key.slice(5)), config: specs[i][2] }]);
      }
    }
  }
  queue.push(['group']);
  found = {};
  next();
}

function next() {
  let q = qi < queue.length ? queue[qi] : null;
  qi++;
  if (!q) {
    start();
    return;
  }
  if (q[0] === 'group') {
    setupGroup();
    return;
  }
  Shelly.call(q[0], q[1], onStep, q);
}

function onStep(res, err, msg, q) {
  if (err !== 0) print('WiEnergy: ' + q[0] + ' ' + msg);
  else if (q[0] === 'Virtual.Add' && q[2]) {
    KEY[q[2]] = q[1].type + ':' + res.id;
    V[q[2]] = Virtual.getHandle(KEY[q[2]]);
  }
  Timer.set(150, false, next);
}

function setupGroup() {
  let m = [];
  let i;
  for (i = 0; i < specs.length; i++) if (KEY[specs[i][0]]) m.push(KEY[specs[i][0]]);
  if (groupId === null) {
    i = 200;
    while (i < 300 && used[i]) i++;
    groupId = i < 300 ? i : null;
    if (groupId !== null) queue.push(['Virtual.Add', { type: 'group', id: groupId, config: { name: groupTitle(), meta: { ui: { view: 'group' } } } }]);
  } else {
    queue.push(['Group.SetConfig', { id: groupId, config: { name: groupTitle() } }]);
  }
  if (groupId !== null) queue.push(['Group.Set', { id: groupId, value: m }]);
  next();
}

function groupTitle() {
  return CONFIG.groupName + ' ' + (names[community] || community);
}

function renameGroup() {
  if (groupId !== null) Shelly.call('Group.SetConfig', { id: groupId, config: { name: groupTitle() } });
}

function start() {
  // setup data is no longer needed: free it (memory per script is ~25 KB)
  specs = [];
  queue = [];
  used = {};
  community = getVc('community', CONFIG.communityId);
  let s = Script.storage ? Script.storage.getItem('wie') : null;
  if (s) {
    try {
      cnt = JSON.parse(s);
    } catch (e) {
      cnt = { d: 0, t: {}, all: 0, u: 'kWh' };
    }
  }
  let sys = Shelly.getComponentStatus('sys');
  startedAt = sys && sys.unixtime ? sys.unixtime : 0;
  // first forecast within one minute, so devices do not poll in sync
  fetchedAt = startedAt - Math.max(5, CONFIG.pollMinutes) * 60 + Math.floor(Math.random() * 60);
  Timer.set(60000, true, tick);
  tick();
}

scan(0);
