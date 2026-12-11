/* CleanAir Routes LIVE - engine.
   1. Pulls the most recent 72 h of hourly PM2.5 at every Chennai station (Open-Meteo air-quality API, CAMS, free, no key).
   2. Builds a 48 h forecast from that record: recent level x the station's own daily cycle (persistence),
      blended with the CAMS model forecast using the horizon weights validated on LinuxONE (metrics.js),
      plus a calibrated worst-likely (p90) band for sensitive travellers.
   3. Routes on the OSM road graph (IDW pollution on every road + Dijkstra on time / inhaled dose), same as engine.js.
   Falls back to the last saved snapshot, then to the bundled Dec-2025 replay, if the network is unavailable. */
(function () {
  const M = window.CA_META, MET = window.CA_METRICS || {};
  const API = 'https://air-quality-api.open-meteo.com/v1/air-quality';
  const PAST_H = 72, AHEAD_H = 48, CACHE = 'cleanair_live_v2', LOG = 'cleanair_live_log_v1';
  const STATIONS = Object.fromEntries(Object.entries(M.stations).filter(([k]) => k !== 'US Diplomatic Post: Chennai' && k !== 'Chennai'));
  // the two above duplicate nearby points in a grid model; keep the 9 distinct monitoring sites
  const COORD = { ...STATIONS };               // name -> [lat, lon]; real sensor sites are added when OpenAQ answers
  const OAQ = 'https://api.openaq.org/v3';

  // ---------------------------------------------------------------- horizon weights + p90 scale from validation
  const hz = Object.keys(MET.horizons || {}).map(Number).sort((a, b) => a - b);
  function interp(h, f, dflt) {
    if (!hz.length) return dflt;
    if (h <= hz[0]) return f(MET.horizons[hz[0]]);
    for (let i = 1; i < hz.length; i++) if (h <= hz[i]) {
      const a = hz[i - 1], b = hz[i], t = (h - a) / (b - a);
      return f(MET.horizons[a]) * (1 - t) + f(MET.horizons[b]) * t;
    }
    return f(MET.horizons[hz[hz.length - 1]]);
  }
  // weight on the model (vs. recent-record persistence); beyond 24 h lean further on the model
  const wModel = h => h > 24 ? Math.min(1, interp(24, v => v.hybrid_model_weight ?? 0.8, 0.8) + (h - 24) * 0.01) : interp(h, v => v.hybrid_model_weight ?? 0.7, 0.7);
  const p90Scale = h => interp(Math.min(h, 24), v => v.p90_scale ?? 1.15, 1.15);

  // ---------------------------------------------------------------- time helpers (Asia/Kolkata, IST has no DST)
  const pad = n => String(n).padStart(2, '0');
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function istNowHour() { // "YYYY-MM-DDTHH:00" in IST
    const d = new Date(Date.now() + 5.5 * 3600e3);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:00`;
  }
  const label = iso => { const d = new Date(iso + ':00Z'); return `${DAYS[d.getUTCDay()]} ${iso.slice(11, 16)}`; };
  const addH = (iso, h) => { const d = new Date(new Date(iso + ':00Z').getTime() + h * 3600e3); return d.toISOString().slice(0, 16); };

  // ---------------------------------------------------------------- fetch the recent record
  async function fetchRecord(coords) {
    const names = Object.keys(coords);
    const q = new URLSearchParams({
      latitude: names.map(n => coords[n][0].toFixed(4)).join(','),
      longitude: names.map(n => coords[n][1].toFixed(4)).join(','),
      hourly: 'pm2_5', past_days: '3', forecast_days: '3', timezone: 'Asia/Kolkata', domains: 'cams_global'
    });
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 15000);
    const res = await fetch(`${API}?${q}`, { signal: ctl.signal }).finally(() => clearTimeout(to));
    if (!res.ok) throw new Error('air-quality service answered ' + res.status);
    let js = await res.json();
    if (!Array.isArray(js)) js = [js];
    const out = {};
    names.forEach((n, i) => { const h = js[i] && js[i].hourly; if (h && h.time) out[n] = { t: h.time, v: h.pm2_5 }; });
    if (!Object.keys(out).length) throw new Error('no data returned');
    return out;
  }

  // ---------------------------------------------------------------- real sensor readings (OpenAQ v3, needs a free key in config.js)
  async function oaq(path, key) {
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 15000);
    const px = (window.CA_CONFIG || {}).openaqProxy;           // proxy (Cloudflare Worker) holds the key and adds CORS headers
    const res = await fetch((px ? px.replace(/\/+$/, '') + '/v3' : OAQ) + path, { headers: px ? {} : { 'X-API-Key': key }, signal: ctl.signal }).finally(() => clearTimeout(to));
    if (!res.ok) throw new Error('OpenAQ answered ' + res.status);
    return res.json();
  }
  const istHour = it => {                       // period start of an hourly value -> "YYYY-MM-DDTHH:00" in IST
    const p = it.period && it.period.datetimeFrom; if (!p) return null;
    if (p.local && /\+05:30$/.test(p.local)) return p.local.slice(0, 13) + ':00';
    if (p.utc) { const d = new Date(new Date(p.utc).getTime() + 5.5 * 3600e3); return d.toISOString().slice(0, 13) + ':00'; }
    return null;
  };
  async function fetchOpenAQ(nowIso, key) {
    const [s, w, n, e] = M.area.bbox;
    const locs = await oaq(`/locations?bbox=${w},${s},${e},${n}&limit=200`, key);
    const sites = [];
    for (const L of locs.results || []) {
      const sen = (L.sensors || []).find(x => x.parameter && /^pm25$/i.test(x.parameter.name || ''));
      const c = L.coordinates; if (!sen || !c || c.latitude == null) continue;
      sites.push({ id: L.id, sensor: sen.id, name: (L.name || ('Station ' + L.id)).replace(/\s*-\s*(CPCB|TNPCB|IMD).*$/i, '').trim(), coords: [c.latitude, c.longitude] });
    }
    const from = new Date(Date.now() - (PAST_H + 6) * 3600e3).toISOString(), to = new Date().toISOString();
    const got = await Promise.allSettled(sites.slice(0, 15).map(x =>
      oaq(`/sensors/${x.sensor}/hours?datetime_from=${from}&datetime_to=${to}&limit=200`, key).then(r => ({ x, r }))));
    const obs = {}, coords = {};
    for (const g of got) {
      if (g.status !== 'fulfilled') continue;
      const { x, r } = g.value, t = [], v = [];
      for (const it of r.results || []) {
        const h = istHour(it), val = it.value;
        if (h && typeof val === 'number' && val >= 0 && val < 1500) { t.push(h); v.push(val); }
      }
      if (v.length < 12) continue;                              // too little data to trust
      let name = x.name; if (obs[name]) name += ' #' + x.id;
      obs[name] = { t, v }; coords[name] = x.coords;
    }
    return { obs, coords };
  }

  // ---------------------------------------------------------------- forecast from the record
  function fill(a) { // linear-fill nulls
    const v = a.map(x => (x == null || isNaN(x)) ? NaN : +x);
    let last = -1;
    for (let i = 0; i < v.length; i++) if (!isNaN(v[i])) {
      if (last >= 0) for (let k = last + 1; k < i; k++) v[k] = v[last] + (v[i] - v[last]) * (k - last) / (i - last);
      else for (let k = 0; k < i; k++) v[k] = v[i];
      last = i;
    }
    if (last >= 0) for (let k = last + 1; k < v.length; k++) v[k] = v[last];
    return v;
  }
  const r1 = x => Math.round(x * 10) / 10, r2 = x => Math.round(x * 100) / 100;
  function build(raw, nowIso, source, obs) {
    const stations = {}, times = [], labels = [];
    for (let h = 0; h <= AHEAD_H; h++) { const t = addH(nowIso, h); times.push(t); labels.push(label(t)); }
    const histTimes = []; for (let h = -PAST_H; h <= 0; h++) histTimes.push(addH(nowIso, h));
    for (const [name, r] of Object.entries(raw)) {
      const idx = new Map(r.t.map((t, i) => [t, i]));
      const i0 = idx.get(nowIso); if (i0 == null) continue;
      const all = fill(r.v);
      const hist = histTimes.map(t => idx.has(t) ? all[idx.get(t)] : NaN);
      const model = times.map(t => idx.has(t) ? all[idx.get(t)] : NaN);
      let hf = fill(hist), mf = fill(model), src = 'cams', level, obsHH = 0;
      const o = obs && obs[name];
      if (o) {                                                   // real sensor record for this station
        const om = new Map(o.t.map((t, i) => [t, o.v[i]]));
        const ho = histTimes.map(t => om.has(t) ? om.get(t) : NaN);
        const ok = ho.map((v, i) => isNaN(v) ? -1 : i).filter(i => i >= 0);
        if (ok.length >= 12 && ho.length - 1 - ok[ok.length - 1] <= 12) {
          const last = ok[ok.length - 1], tail = ok.slice(-3).map(i => ho[i]);
          level = tail.reduce((a, b) => a + b, 0) / tail.length; obsHH = +histTimes[last].slice(11, 13);
          // CAMS is a coarse model: rescale its forecast to this sensor's level over the last 24 h
          let so = 0, sm = 0; for (let k = Math.max(0, hf.length - 24); k < hf.length; k++) if (!isNaN(ho[k]) && !isNaN(hist[k])) { so += ho[k]; sm += hist[k]; }
          const sc = sm > 0 ? Math.min(3, Math.max(0.3, so / sm)) : 1;
          mf = mf.map(x => x * sc); hf = fill(ho); src = 'openaq';
        }
      }
      // the station's own daily cycle from its record: mean by hour-of-day / overall mean
      const byH = Array(24).fill(0), cnt = Array(24).fill(0); let tot = 0;
      hf.forEach((v, k) => { const hh = +histTimes[k].slice(11, 13); byH[hh] += v; cnt[hh]++; tot += v; });
      const mean = tot / hf.length || 1, cyc = byH.map((s, k) => cnt[k] ? (s / cnt[k]) / mean : 1);
      const nowHH = +nowIso.slice(11, 13);
      if (src === 'cams') { level = (hf[hf.length - 1] * 2 + hf[hf.length - 2] + hf[hf.length - 3]) / 4; obsHH = nowHH; } // smoothed latest
      // recent-record volatility -> extra p90 spread
      let dv = 0; for (let k = 1; k < hf.length; k++) dv += Math.abs(hf[k] - hf[k - 1]); dv /= Math.max(1, hf.length - 1);
      const median = [], p90 = [];
      for (let h = 0; h <= AHEAD_H; h++) {
        const persist = level * cyc[(nowHH + h) % 24] / (cyc[obsHH] || 1);
        const w = h === 0 ? 0 : wModel(h);
        const m = Math.max(0, (1 - w) * persist + w * mf[h]);
        median.push(r1(m));
        p90.push(r1(h === 0 ? m : m * p90Scale(h) + dv * Math.sqrt(Math.min(h, 12)) * 0.5));
      }
      median[0] = r1(src === 'openaq' ? level * cyc[nowHH] / (cyc[obsHH] || 1) : hf[hf.length - 1]); p90[0] = median[0];
      stations[name] = { median, p90, history: hf.map(r1), coords: COORD[name], src, now_cat: aqiCategory(median[0])[0] };
    }
    const sensors = Object.values(stations).filter(v => v.src === 'openaq').length;
    return { now: nowIso, times, labels, histTimes, stations, source, sensors, fetched: new Date().toISOString() };
  }

  // fallback: the bundled replay snapshot, re-labelled honestly
  function replayFallback() {
    const f = (window.CA_FC || [])[0]; if (!f) return null;
    const stations = {};
    for (const [k, v] of Object.entries(f.stations)) stations[k] = { median: [...v.median, ...Array(24).fill(v.median[24])], p90: [...v.p90, ...Array(24).fill(v.p90[24])], history: [], coords: v.coords, now_cat: v.now_cat };
    const now = f.now.slice(0, 16).replace(' ', 'T'), times = [], labels = [];
    for (let h = 0; h <= AHEAD_H; h++) { const t = addH(now, h); times.push(t); labels.push(label(t)); }
    return { now, times, labels, histTimes: [], stations, source: 'replay', fetched: null };
  }

  let FC = null;
  async function load(force) {
    const nowIso = istNowHour();
    let cached = null; try { cached = JSON.parse(localStorage.getItem(CACHE) || 'null'); } catch (e) {}
    if (!force && cached && cached.now === nowIso && cached.source === 'live') { FC = cached; return FC; }
    try {
      let obs = null, set = STATIONS, oerr = null;
      const key = (window.CA_CONFIG || {}).openaqKey, proxy = (window.CA_CONFIG || {}).openaqProxy;
      if (key || proxy) {
        try { const o = await fetchOpenAQ(nowIso, key); if (Object.keys(o.coords).length >= 3) { obs = o.obs; set = o.coords; Object.assign(COORD, o.coords); } else oerr = 'OpenAQ returned fewer than 3 usable PM2.5 sensors'; }
        catch (e) { oerr = String(e.message || e); }
      }
      FC = build(await fetchRecord(set), nowIso, 'live', obs);
      if (oerr) FC.openaqError = oerr;
      if (!Object.keys(FC.stations).length) throw new Error('record does not cover the current hour');
      try {
        localStorage.setItem(CACHE, JSON.stringify(FC));
        const log = JSON.parse(localStorage.getItem(LOG) || '[]');           // your own running record of city-wide PM2.5
        const avg = Object.values(FC.stations).reduce((s, v) => s + v.median[0], 0) / Object.keys(FC.stations).length;
        if (!log.length || log[log.length - 1].t !== nowIso) log.push({ t: nowIso, pm: r1(avg) });
        localStorage.setItem(LOG, JSON.stringify(log.slice(-24 * 30)));
      } catch (e) {}
    } catch (err) {
      FC = cached ? { ...cached, source: 'cached', error: String(err.message || err) } : { ...replayFallback(), error: String(err.message || err) };
    }
    return FC;
  }

  // ---------------------------------------------------------------- road graph + routing (as engine.js)
  function b64(s, T) { const bin = atob(s), u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return new T(u8.buffer); }
  function hav(a1, o1, a2, o2) {
    const r = Math.PI / 180, dA = (a2 - a1) * r, dO = (o2 - o1) * r;
    const a = Math.sin(dA / 2) ** 2 + Math.cos(a1 * r) * Math.cos(a2 * r) * Math.sin(dO / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.sqrt(a));
  }
  let G = null, Gst = null;
  function graph(stNames) {
    const key = stNames.join('|');
    if (G && Gst === key) return G;
    const g = window.CA_GRAPH, n = g.n, m = g.m;
    if (!G) {
      const lat = b64(g.lat, Int32Array), lon = b64(g.lon, Int32Array);
      const U = b64(g.u, Int32Array), V = b64(g.v, Int32Array), LEN = b64(g.len, Float32Array), HW = b64(g.hw, Uint8Array);
      const la = new Float64Array(n), lo = new Float64Array(n);
      for (let i = 0; i < n; i++) { la[i] = lat[i] / 1e6; lo[i] = lon[i] / 1e6; }
      const up = new Float64Array(m), midLa = new Float64Array(m), midLo = new Float64Array(m);
      const upl = g.classes.map(c => M.road_uplift[c] ?? 1.0), deg = new Int32Array(n + 1);
      for (let e = 0; e < m; e++) { up[e] = upl[HW[e]]; midLa[e] = (la[U[e]] + la[V[e]]) / 2; midLo[e] = (lo[U[e]] + lo[V[e]]) / 2; deg[U[e] + 1]++; deg[V[e] + 1]++; }
      for (let i = 0; i < n; i++) deg[i + 1] += deg[i];
      const nbr = new Int32Array(2 * m), eid = new Int32Array(2 * m), fl = deg.slice(0, n);
      for (let e = 0; e < m; e++) { nbr[fl[U[e]]] = V[e]; eid[fl[U[e]]++] = e; nbr[fl[V[e]]] = U[e]; eid[fl[V[e]]++] = e; }
      G = { n, m, la, lo, U, V, LEN, up, midLa, midLo, off: deg, nbr, eid, time: new Float64Array(m), conc: new Float64Array(m), dose: new Float64Array(m) };
    }
    const S = stNames.length, W = new Float32Array(G.m * S); // IDW power = value chosen by leave-one-station-out (meta.js)
    for (let s = 0; s < S; s++) {
      const [sl, so] = COORD[stNames[s]];
      for (let e = 0; e < G.m; e++) W[e * S + s] = 1 / Math.pow(Math.max(hav(G.midLa[e], G.midLo[e], sl, so), 0.05), M.power);
    }
    G.st = stNames; G.S = S; G.W = W; Gst = key;
    return G;
  }
  const vec = vals => { const v = new Float64Array(G.S); for (let s = 0; s < G.S; s++) v[s] = vals[G.st[s]] ?? NaN; return v; };
  function concEdge(e, v) { let num = 0, den = 0; for (let s = 0; s < G.S; s++) if (!isNaN(v[s])) { const w = G.W[e * G.S + s]; num += w * v[s]; den += w; } return (den ? num / den : 0) * G.up[e]; }
  function setPollution(vals, mode) {
    const v = vec(vals), md = M.modes[mode]; let cw = 0, lw = 0;
    for (let e = 0; e < G.m; e++) { const c = concEdge(e, v), t = G.LEN[e] / md.speed_kmh; G.conc[e] = c; G.time[e] = t; G.dose[e] = c * md.vent_m3h * t; cw += c * G.LEN[e]; lw += G.LEN[e]; }
    G.meanConc = lw ? cw / lw : 0; G.vent = md.vent_m3h;
  }
  function nearest(lat, lon) { const c = Math.cos(lat * Math.PI / 180); let b = 0, bd = Infinity; for (let i = 0; i < G.n; i++) { const d = (G.la[i] - lat) ** 2 + ((G.lo[i] - lon) * c) ** 2; if (d < bd) { bd = d; b = i; } } return b; }
  function sp(a, b, wfn) {
    const n = G.n, dist = new Float64Array(n).fill(Infinity), pe = new Int32Array(n).fill(-1), done = new Uint8Array(n);
    let hk = new Float64Array(1024), hv = new Int32Array(1024), hn = 0;
    const push = (k, x) => { if (hn === hk.length) { const k2 = new Float64Array(hn * 2), v2 = new Int32Array(hn * 2); k2.set(hk); v2.set(hv); hk = k2; hv = v2; }
      let i = hn++; while (i > 0) { const p = (i - 1) >> 1; if (hk[p] <= k) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p; } hk[i] = k; hv[i] = x; };
    const pop = () => { const top = hv[0], k = hk[--hn], x = hv[hn]; let i = 0;
      while (true) { let c = 2 * i + 1; if (c >= hn) break; if (c + 1 < hn && hk[c + 1] < hk[c]) c++; if (hk[c] >= k) break; hk[i] = hk[c]; hv[i] = hv[c]; i = c; }
      hk[i] = k; hv[i] = x; return top; };
    dist[a] = 0; push(0, a);
    while (hn) { const u = pop(); if (done[u]) continue; done[u] = 1; if (u === b) break;
      for (let j = G.off[u]; j < G.off[u + 1]; j++) { const v = G.nbr[j], e = G.eid[j], nd = dist[u] + wfn(e); if (nd < dist[v]) { dist[v] = nd; pe[v] = e; push(nd, v); } } }
    const nodes = [b], edges = []; let x = b;
    while (x !== a && pe[x] >= 0) { const e = pe[x]; edges.push(e); x = G.U[e] === x ? G.V[e] : G.U[e]; nodes.push(x); }
    return { nodes: nodes.reverse(), edges: edges.reverse() };
  }
  function summ(p) {
    let t = 0, d = 0, L = 0; for (const e of p.edges) { t += G.time[e]; d += G.dose[e]; L += G.LEN[e]; }
    return { minutes: r1(60 * t), km: r2(L), dose_ug: r2(d), avg_pm25: t ? r1(d / (G.vent * t)) : 0,
             coords: p.nodes.map(i => [G.la[i], G.lo[i]]), seg_pm25: p.edges.map(e => r1(G.conc[e])), _p: p };
  }
  function doseAlong(p, vals, mode) {
    if (!p.edges.length) return [0, 0];
    const v = vec(vals), md = M.modes[mode]; let d = 0, cw = 0, L = 0;
    for (const e of p.edges) { const c = concEdge(e, v), t = G.LEN[e] / md.speed_kmh; d += c * md.vent_m3h * t; cw += c * G.LEN[e]; L += G.LEN[e]; }
    return [d, cw / L];
  }

  // ---------------------------------------------------------------- AQI + advice
  function pm25ToAqi(c) { c = Math.max(0, +c); for (const [lo, hi, alo, ahi] of M.breaks) if (c <= hi + 0.999) return Math.round(alo + (ahi - alo) * (Math.min(c, hi) - lo) / (hi - lo)); return 500; }
  function aqiCategory(c) { const a = pm25ToAqi(c); for (const [, , , ahi, name] of M.breaks) if (a <= ahi) return [name, a]; return ['Severe', a]; }
  const catLabel = (c, lang) => lang === 'ta' ? (M.cat_ta[c] || c) : c;
  const SENS = ['asthma', 'elderly', 'child'];

  function route({ from, to, mode = 'walk', profile = 'general', hour = 0, lang = 'en' }) {
    const t0 = performance.now();
    const [s, w, n, e] = M.area.bbox, inside = p => p[0] >= s && p[0] <= n && p[1] >= w && p[1] <= e;
    if (!inside(from) || !inside(to)) return { error: 'Please pick both points inside the highlighted Chennai area.' };
    const names = Object.keys(FC.stations); names.forEach(k => { COORD[k] = FC.stations[k].coords; }); graph(names);
    const key = SENS.includes(profile) ? 'p90' : 'median';
    const vals = h => Object.fromEntries(names.map(k => [k, FC.stations[k][key][h]]));
    setPollution(vals(hour), mode);
    const a = nearest(from[0], from[1]), b = nearest(to[0], to[1]);
    const F = summ(sp(a, b, e => G.time[e])), C = summ(sp(a, b, e => G.dose[e]));
    let B = C.minutes <= F.minutes * 1.25 ? C : F; const k = G.vent * G.meanConc;
    for (const al of [0.5, 1, 2]) { if (B === C) break; const S2 = summ(sp(a, b, e => G.dose[e] + al * k * G.time[e])); if (S2.minutes <= F.minutes * 1.25 && S2.dose_ug < B.dose_ug) B = S2; }
    const saving = F.dose_ug ? 100 * (1 - C.dose_ug / F.dose_ug) : 0;
    const timeline = [];
    for (let hh = 0; hh <= 24; hh++) { const [d, c] = doseAlong(B._p, vals(hh), mode); timeline.push({ hour: hh, time: FC.times[hh], label: FC.labels[hh], dose_ug: r2(d), avg_pm25: r1(c) }); }
    const best = timeline.reduce((x, y) => y.dose_ug < x.dose_ug ? y : x);
    const [cat, aqi] = aqiCategory(B.avg_pm25), L = M.advice[lang] ? lang : 'en';
    const advice = M.advice[L][SENS.includes(profile) ? 'sensitive' : 'general'][cat];
    const routes = { fastest: F, balanced: B, cleanest: C };
    for (const v of Object.values(routes)) delete v._p;
    return { routes, saving_pct: r1(saving), timeline, best, basis: key, aqi, category: cat, category_label: catLabel(cat, L), color: M.colors[cat], advice, ms: r1(performance.now() - t0) };
  }

  function csv() {
    const rows = ['station,time,hours_ahead,pm25_forecast,pm25_worst_case_p90,aqi,category'];
    for (const [st, v] of Object.entries(FC.stations)) for (let h = 0; h <= AHEAD_H; h++) { const [c, a] = aqiCategory(v.median[h]); rows.push([st, FC.times[h], h, v.median[h], v.p90[h], a, c].join(',')); }
    return rows.join('\n');
  }
  function myLog() { try { return JSON.parse(localStorage.getItem(LOG) || '[]'); } catch (e) { return []; } }

  window.CAL = { load, route, csv, myLog, aqiCategory, pm25ToAqi, fc: () => FC, warm: () => setTimeout(() => FC && graph(Object.keys(FC.stations)), 50), AHEAD_H };
})();
