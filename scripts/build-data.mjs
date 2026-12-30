// Turns GMT's GTFS schedule into the files the map uses, adding stop amenities,
// route descriptions and nearby places (food, shopping, restrooms) from OpenStreetMap.
//
//   node scripts/build-data.mjs <unzipped-gtfs-folder> [amenities.csv]
//
// Also reads route-info.json (descriptions and legend groups) from the repo root.
// Writes to public/data/. The GitHub workflow runs this nightly and on every change.

import fs from "node:fs";
import path from "node:path";

const [gtfsDir, amenitiesFile] = process.argv.slice(2);
if (!gtfsDir) { console.error("Usage: node scripts/build-data.mjs <gtfs-folder> [amenities.csv]"); process.exit(1); }
const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const OUT = path.join(ROOT, "public", "data");
fs.rmSync(path.join(OUT, "sched"), { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, "sched"), { recursive: true });

// ---------- CSV ----------
function parseCsv(text) {
  text = text.replace(/^\uFEFF/, "");
  const rows = []; let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const keys = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? "").trim()])));
}
const read = (file, optional = false) => {
  const p = path.join(gtfsDir, file);
  if (!fs.existsSync(p)) { if (optional) return []; throw new Error(`Missing ${file}`); }
  return parseCsv(fs.readFileSync(p, "utf8"));
};
const toSecs = (t) => { if (!t) return null; const [h, m, s] = t.split(":").map(Number); return h * 3600 + m * 60 + (s || 0); };
const mostCommon = (arr) => { const m = new Map(); arr.forEach((x) => m.set(x, (m.get(x) || 0) + 1)); return [...m].sort((a, b) => b[1] - a[1])[0]?.[0]; };
const write = (f, obj) => fs.writeFileSync(path.join(OUT, f), JSON.stringify(obj));

const routes = read("routes.txt");
const trips = read("trips.txt");
const stops = read("stops.txt");
const stopTimes = read("stop_times.txt");
// Frequency-based trips ("every 15 min from 7 to 9") aren't supported: GMT's feed lists every trip by its times.
// If frequencies.txt ever has rows, say so in the build log.
try { if (read("frequencies.txt").length) console.warn("WARNING: frequencies.txt has rows. The map only uses the times in stop_times.txt, so those trips will show at their listed times only."); } catch {}
const shapes = read("shapes.txt", true);
const calendar = read("calendar.txt", true);
const calendarDates = read("calendar_dates.txt", true);
const transfers = read("transfers.txt", true);

// Explicit GTFS transfers take precedence over the trip planner's DTC bay shortcut.
// Transfer type 3 forbids a transfer; type 2 provides a minimum time in seconds.
const transferRules = {};

for (const t of transfers) {
  if (!t.from_stop_id || !t.to_stop_id) continue;

  const type = Number(t.transfer_type || 0);

  transferRules[`${t.from_stop_id}|${t.to_stop_id}`] = {
    type,
    ...(type === 2 && Number.isFinite(Number(t.min_transfer_time))
      ? { seconds: Math.max(0, Number(t.min_transfer_time)) }
      : {})
  };
}

write("transfers.json", transferRules);

const routeInfo = fs.existsSync(path.join(ROOT, "route-info.json")) ? JSON.parse(fs.readFileSync(path.join(ROOT, "route-info.json"), "utf8")) : { groups: [], routes: {} };

// ---------- stop times per trip, with timepoints and interpolation ----------
const hasTimepointColumn = stopTimes.length > 0 && "timepoint" in stopTimes[0];
const timepointStops = new Set();
const byTrip = new Map();
for (const st of stopTimes) {
  const t = toSecs(st.departure_time || st.arrival_time);
  const isTimepoint = hasTimepointColumn ? st.timepoint === "1" : t != null;
  if (isTimepoint) timepointStops.add(st.stop_id);
  if (!byTrip.has(st.trip_id)) byTrip.set(st.trip_id, []);
  // 4th item, only where it applies: 1 = no pickup here (GTFS pickup_type 1), 2 = no drop-off (drop_off_type 1), 3 = neither.
  // The trip planner won't board or leave a bus there, and stop pages don't list it as a departure.
  const noBoard = st.pickup_type === "1" ? 1 : 0, noAlight = st.drop_off_type === "1" ? 2 : 0;
  byTrip.get(st.trip_id).push(noBoard | noAlight ? [st.stop_id, t, +st.stop_sequence, noBoard | noAlight] : [st.stop_id, t, +st.stop_sequence]);
}
for (const list of byTrip.values()) {
  list.sort((a, b) => a[2] - b[2]);
  let last = -1;
  for (let i = 0; i < list.length; i++) {
    if (list[i][1] == null) continue;
    if (last >= 0 && i - last > 1) {
      const step = (list[i][1] - list[last][1]) / (i - last);
      for (let j = last + 1; j < i; j++) list[j][1] = Math.round(list[last][1] + step * (j - last));
    }
    last = i;
  }
  for (let i = list.length - 1; i >= 0; i--) if (list[i][1] == null) list.splice(i, 1);
}

// ---------- calendar helpers ----------
const cal = {
  cal: calendar.map((c) => ({ s: c.service_id, a: c.start_date, b: c.end_date,
    d: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((k) => c[k] === "1") })),
  ex: {},
};
for (const x of calendarDates) {
  cal.ex[x.date] ??= { add: [], rm: [] };
  cal.ex[x.date][x.exception_type === "1" ? "add" : "rm"].push(x.service_id);
}
function servicesOn(ymd, dow) {
  const on = new Set(cal.cal.filter((c) => c.a <= ymd && ymd <= c.b && c.d[dow]).map((c) => c.s));
  const ex = cal.ex[ymd];
  if (ex) { ex.add.forEach((s) => on.add(s)); ex.rm.forEach((s) => on.delete(s)); }
  return on;
}
// The next 14 days, starting today in Vermont.
// The build normally uses today's date in Vermont. To test an older GTFS, set BUILD_DATE=YYYY-MM-DD
// (the workflow's "Run workflow" form has a box for it) to build as if it were that day.
const todayNY = /^\d{4}-\d{2}-\d{2}$/.test(process.env.BUILD_DATE || "")
  ? process.env.BUILD_DATE
  : new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date()); // YYYY-MM-DD
if (process.env.BUILD_DATE) console.log(`Building as of ${todayNY} (BUILD_DATE override)`);
const upcoming = Array.from({ length: 14 }, (_, i) => {
  const d = new Date(`${todayNY}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + i);
  return { ymd: d.toISOString().slice(0, 10).replace(/-/g, ""), dow: (d.getUTCDay() + 6) % 7 };
});

// ---------- per-route schedules, stop order, service summaries ----------
const routeById = Object.fromEntries(routes.map((r) => [r.route_id, r]));
const stopById = Object.fromEntries(stops.map((s) => [s.stop_id, s]));
const routeStops = {};
const stopRoutes = new Map();
const headsigns = {};
const tripsByRoute = new Map();
for (const t of trips) {
  if (!byTrip.has(t.trip_id) || !routeById[t.route_id]) continue;
  if (!tripsByRoute.has(t.route_id)) tripsByRoute.set(t.route_id, []);
  tripsByRoute.get(t.route_id).push(t);
  headsigns[t.trip_id] = t.trip_headsign || "";
}

// How often a route runs on a given day, by time of day, measured at its busiest stop in its busiest direction.
const PERIODS = { am: [6, 9], mid: [9, 15], pm: [15, 18], eve: [18, 30] }; // hours
function headwayIn(times, [h0, h1]) {
  const t = times.filter((x) => x >= h0 * 3600 && x < h1 * 3600);
  if (t.length < 3) return null;
  const gaps = t.slice(1).map((x, i) => x - t[i]).sort((a, b) => a - b);
  return Math.max(5, Math.round(gaps[Math.floor(gaps.length / 2)] / 60 / 5) * 5);
}
function daySummary(sched, ymd, dow) {
  const on = servicesOn(ymd, dow);
  const running = sched.filter((x) => on.has(x.s));
  if (!running.length) return null;
  const dir = mostCommon(running.map((x) => x.d));
  const inDir = running.filter((x) => x.d === dir);
  const refStop = mostCommon(inDir.flatMap((x) => x.st.slice(0, -1).map((s) => s[0])));
  const times = inDir.map((x) => x.st.find((s) => s[0] === refStop)?.[1]).filter((t) => t != null).sort((a, b) => a - b);
  const periods = Object.fromEntries(Object.entries(PERIODS).map(([k, w]) => [k, headwayIn(times, w)]));
  // Trip counts by part of day, for routes with only a few trips.
  const parts = { morning: 0, midday: 0, afternoon: 0, evening: 0 };
  for (const t of times) parts[t < 10 * 3600 ? "morning" : t < 15 * 3600 ? "midday" : t < 19 * 3600 ? "afternoon" : "evening"]++;
  // First and last departure from each direction's starting point (e.g. "from Downtown Transit Center").
  const dirs = [...new Set(running.map((x) => x.d))].sort().map((d) => {
    const ts = running.filter((x) => x.d === d);
    const origin = mostCommon(ts.map((x) => x.st[0][0]));
    const deps = ts.map((x) => x.st.slice(0, -1).find((s) => s[0] === origin)?.[1]).filter((t) => t != null).sort((a, b) => a - b);
    return deps.length ? { from: stopById[origin]?.stop_name || "", first: deps[0], last: deps[deps.length - 1], trips: deps.length } : null;
  }).filter(Boolean);
  return {
    trips: inDir.length, headway: headwayIn(times, [7, 19]), periods, parts, dirs,
    first: running.map((x) => x.st[0][1]).sort((a, b) => a - b)[0],
    last: running.map((x) => x.st[x.st.length - 1][1]).sort((a, b) => b - a)[0],
  };
}

const service = {};
const schedByRoute = new Map();
for (const [routeId, list] of tripsByRoute) {
  // b = block: trips on the same block are the same bus, so the trip planner can let riders stay on board when one
  // trip ends where the next begins (e.g. Route 96 turning around at the St. Albans Park and Ride).
  // p = the trip's GTFS shape, so the trip planner draws exactly the path this trip takes (variants differ by time of day).
  const sched = list.map((t) => ({ t: t.trip_id, s: t.service_id, h: t.trip_headsign || "", d: t.direction_id || "0", ...(t.block_id ? { b: t.block_id } : {}), ...(t.shape_id ? { p: t.shape_id } : {}), st: byTrip.get(t.trip_id) }));
  fs.writeFileSync(path.join(OUT, "sched", `${encodeURIComponent(routeId)}.json`), JSON.stringify(sched));

  routeStops[routeId] = {};
  for (const d of [...new Set(sched.map((x) => x.d))].sort()) {
    const inDir = sched.filter((x) => x.d === d);
    const pattern = mostCommon(inDir.map((x) => x.st.map((s) => s[0]).join("|")));
    const matching = inDir.filter((x) => x.st.map((s) => s[0]).join("|") === pattern);
    routeStops[routeId][d] = { headsign: mostCommon(matching.map((x) => x.h)) || "", stops: pattern.split("|") };
  }
  for (const x of sched) for (const [sid] of x.st) {
    if (!stopRoutes.has(sid)) stopRoutes.set(sid, new Set());
    stopRoutes.get(sid).add(routeId);
  }

  // The days the route runs in a normal week: holiday closures (calendar_dates removals) don't count, so a week with no
  // service on Christmas Day still says "Weekdays" on the route's page, not "Mon, Tue, Wed, Thu".
  const days = [0, 1, 2, 3, 4, 5, 6].map((dow) => upcoming.filter((u) => u.dow === dow).some((u) => {
    const base = new Set(cal.cal.filter((c) => c.a <= u.ymd && u.ymd <= c.b && c.d[dow]).map((c) => c.s));
    const on = servicesOn(u.ymd, u.dow); return sched.some((x) => base.has(x.s) || on.has(x.s));
  }));
  const pick = (dows) => { for (const u of upcoming) if (dows.includes(u.dow)) { const s = daySummary(sched, u.ymd, u.dow); if (s) return s; } return null; };
  service[routeId] = { days, weekday: pick([0, 1, 2, 3, 4]), saturday: pick([5]), sunday: pick([6]) };
  schedByRoute.set(routeId, sched);
}

// ---------- legend groups and descriptions ----------
// Staff descriptions in route-info.json "routes": { "<route number>": "<text>" }. Blank means "use the GTFS description".
// Mistakes are warnings in the build summary, never a failed build: a route number that isn't in the schedule, or a
// value that isn't text, is skipped and the rest publishes normally.
const staffDesc = (short) => { const v = routeInfo.routes?.[short]; return typeof v === "string" ? v.trim() : ""; };
// Staff's two lines for the route list (route-info.json "legend_lines"): ["days it runs", "how often"]. Always written by
// hand, so holidays and schedule changes never change them. Passed to the page as "days ∙ how often" (the page splits it).
// Staff's route name (route-info.json "names"); blank keeps the GTFS name.
const staffName = (short) => { const v = routeInfo.names?.[short]; return typeof v === "string" ? v.trim() : ""; };
const staffLegend = (short) => {
  const v = routeInfo.legend_lines?.[short];
  const parts = (Array.isArray(v) ? v : typeof v === "string" ? v.split(/\s+[·∙]\s+/) : []).map((x) => String(x ?? "").trim()).filter(Boolean);
  return parts.join(" ∙ ");
};
{
  const known = new Set(routes.map((r) => String(r.route_short_name || "").trim()));
  for (const [k, v] of [...Object.entries(routeInfo.routes || {}), ...Object.entries(routeInfo.legend_lines || {}), ...Object.entries(routeInfo.names || {})]) {
    if (k.startsWith("_")) continue;
    const lines = Array.isArray(v) && v.every((x) => typeof x === "string");
    if (!known.has(k)) { if (typeof v === "string" ? v.trim() : lines && v.join("").trim()) console.log(`::warning::route-info.json describes route "${k}", which isn't in the current schedule (check the route number).`); }
    else if (typeof v !== "string" && !lines) console.log(`::warning::route-info.json: route ${k}'s text isn't in quotes, so it was skipped.`);
  }
}
function groupFor(short) {
  for (const g of routeInfo.groups || []) {
    if (g.routes?.includes(short)) return g.id;
    if (g.range && /^\d+$/.test(short) && +short >= g.range[0] && +short <= g.range[1]) return g.id;
  }
  return (routeInfo.groups || [])[0]?.id || "local";
}
const routeMeta = (r) => {
  const short = r.route_short_name || r.route_id;
  const group = groupFor(short);
  return {
    route_id: r.route_id, short_name: short, long_name: staffName(short) || r.route_long_name || "",
    color: "#" + (r.route_color || "00703C"), text_color: "#" + (r.route_text_color || "FFFFFF"),
    sort: Number(r.route_sort_order) || 0, group,
    // Description: route-info.json (staff) first, then the GTFS route_desc, then (Neighborhood Specials) an automatic line.
    legend: staffLegend(short), // staff override for the route list's short line ("" = automatic)
    description: staffDesc(short) || (r.route_desc || "").trim() || (group === "neighborhood" ? "Neighborhood Special: open to the public during the school year. Regular fares apply." : ""),
    service: service[r.route_id] || null,
  };
};

// ---------- route lines: every distinct shape the route uses ----------
const shapesByRoute = new Map(); // route_id -> Set(shape_id)
for (const t of trips) if (t.shape_id && routeById[t.route_id] && byTrip.has(t.trip_id)) {
  if (!shapesByRoute.has(t.route_id)) shapesByRoute.set(t.route_id, new Set());
  shapesByRoute.get(t.route_id).add(t.shape_id);
}
const shapePts = new Map();
for (const s of shapes) {
  if (!shapePts.has(s.shape_id)) shapePts.set(s.shape_id, []);
  shapePts.get(s.shape_id).push([+s.shape_pt_sequence, +(+s.shape_pt_lon).toFixed(5), +(+s.shape_pt_lat).toFixed(5)]);
}
const lineFeatures = [];
for (const routeId of tripsByRoute.keys()) {
  const props = (({ route_id, short_name, color, group }) => ({ route_id, short_name, color, group }))(routeMeta(routeById[routeId]));
  const seen = new Set();
  for (const shapeId of shapesByRoute.get(routeId) || []) {
    const pts = shapePts.get(shapeId); if (!pts) continue;
    const coords = pts.sort((a, b) => a[0] - b[0]).map(([, lo, la]) => [lo, la]);
    const key = coords.join(";"); if (seen.has(key)) { const f = lineFeatures.find((x) => x.properties.route_id === routeId && x.geometry.coordinates.join(";") === key); if (f) (f.properties.also ??= []).push(shapeId); continue; } seen.add(key);
    lineFeatures.push({ type: "Feature", properties: { ...props, shape_id: shapeId }, geometry: { type: "LineString", coordinates: coords } });
  }
  if (!seen.size) for (const d of Object.values(routeStops[routeId])) // no shapes.txt: connect stops in order
    lineFeatures.push({ type: "Feature", properties: props,
      geometry: { type: "LineString", coordinates: d.stops.map((id) => stopById[id]).filter(Boolean).map((s) => [+s.stop_lon, +s.stop_lat]) } });
}

// ---------- frequency map: combined frequency on every street segment between stops ----------
// Local routes only, weekdays only. Routes sharing a street add up, so corridors like Main Street
// show their real combined frequency.
const FREQ_WINDOWS = {
  peak: { day: "weekday", hours: [[7, 9], [16, 18]] },
  mid: { day: "weekday", hours: [[9, 15]] },
  eve: { day: "weekday", hours: [[19, 22]] },
};
// The frequency map always shows GMT's REGULAR WEEKDAY schedule, whatever day the map is built: the services
// the GTFS calendar runs Monday-Friday, ignoring date-specific exceptions (holidays, one-off changes). That way a
// holiday running the Sunday schedule can't drop routes that don't run Sundays (like Route 8). The date below
// only picks which schedule period applies (the current one); if a feed has no regular calendar, the busiest
// upcoming weekday is used instead.
// A service counts as regular weekday service if it runs on most weekdays in the next two weeks, reading both
// calendar.txt and calendar_dates.txt (some feeds define services only by date). A holiday or one-off change is a
// single day, so it can't flip that, and routes defined only by date (like Route 8 may be) are still included.
const weekdaysAhead = upcoming.filter((u) => u.dow < 5);
const serviceDays = new Map();
for (const u of weekdaysAhead) for (const sid of servicesOn(u.ymd, u.dow)) serviceDays.set(sid, (serviceDays.get(sid) || 0) + 1);
const regularSet = new Set([...serviceDays].filter(([, n]) => n >= Math.ceil(weekdaysAhead.length * 0.6)).map(([sid]) => sid));
const regularWeekdayServices = () => regularSet;
const tripsWith = (on) => { let n = 0; for (const sc of schedByRoute.values()) for (const t of sc) if (on.has(t.s)) n++; return n; };
const weekdayChoices = upcoming.filter((u) => u.dow < 5).map((u) => {
  const regular = regularWeekdayServices(u.ymd);
  const on = regular.size ? regular : servicesOn(u.ymd, u.dow);
  return { u, on, n: tripsWith(on), regular: regular.size > 0 };
}).filter((x) => x.n > 0);
const freqChoice = weekdayChoices.find((x) => x.regular) || weekdayChoices.reduce((best, x) => (!best || x.n > best.n ? x : best), null);
const freqDays = { weekday: freqChoice?.u };
const freqServices = freqChoice?.on || new Set();
if (freqChoice) console.log(`Frequency map uses the ${freqChoice.regular ? "regular weekday schedule" : "busiest upcoming weekday"} (${freqChoice.n} trips; schedule period of ${freqChoice.u.ymd})`);
const freqFeatures = [];
{
  const tripShape = Object.fromEntries(trips.map((t) => [t.trip_id, t.shape_id]));
  const segs = new Map(); // "a>b" -> { coords, n: {peak, mid, ...}, routes:Set }
  // Inbound = the trip ends at the Downtown Transit Center.
  const isInbound = (trip) => /downtown transit center/i.test(stopById[trip.st[trip.st.length - 1][0]]?.stop_name || "");
  const sliceCache = new Map();
  // Cut a shape into pieces between consecutive stops by projecting each stop onto it in order.
  function hops(shapeId, stopIds) {
    const key = shapeId + "|" + stopIds.join(",");
    if (sliceCache.has(key)) return sliceCache.get(key);
    const line = shapeId && shapePts.get(shapeId) ? shapePts.get(shapeId).slice().sort((a, b) => a[0] - b[0]).map(([, lo, la]) => [lo, la]) : null;
    const pts = stopIds.map((id) => stopById[id] && [+stopById[id].stop_lon, +stopById[id].stop_lat]);
    let out;
    if (!line || line.length < 2 || pts.some((p) => !p)) out = pts.slice(1).map((p, i) => [pts[i], p].filter(Boolean));
    else {
      const k = Math.cos((pts[0][1] * Math.PI) / 180);
      // Where a stop sits along the path, searching forward from the previous stop. Take the FIRST place the path
      // passes within 40 m of the stop (then the closest point in the next ~150 m of path), not the closest point
      // anywhere ahead: a loop like Route 8 starts and ends at the same transit center, and matching its first stop
      // to the END of the loop used to squeeze every later stop into nothing. With no point that close, use the
      // closest point anywhere ahead, as before.
      const M_PER_DEG = 111320, NEAR_STOP = 40;
      const proj = (p, from) => {
        let best = { d: Infinity, i: from, t: 0, pt: line[from] }, near = null, along = 0;
        for (let i = from; i < line.length - 1; i++) {
          const [ax, ay] = line[i], [bx, by] = line[i + 1];
          const dx = (bx - ax) * k, dy = by - ay, px = (p[0] - ax) * k, py = p[1] - ay;
          const L = dx * dx + dy * dy, t = L ? Math.max(0, Math.min(1, (px * dx + py * dy) / L)) : 0;
          const d = (px - t * dx) ** 2 + (py - t * dy) ** 2, hit = { d, i, t, pt: [ax + (bx - ax) * t, ay + (by - ay) * t] };
          if (d < best.d) best = hit;
          const meters = Math.sqrt(d) * M_PER_DEG;
          if (!near && meters <= NEAR_STOP) { near = hit; along = 0; continue; }
          if (near) {
            if (d < near.d) near = hit;
            along += Math.sqrt(L) * M_PER_DEG;
            if (along > 150) break; // the closest point near the first match is enough
          }
        }
        return near || best;
      };
      let prev = proj(pts[0], 0);
      out = [];
      for (let j = 1; j < pts.length; j++) {
        const cur = proj(pts[j], prev.i);
        out.push([prev.pt, ...line.slice(prev.i + 1, cur.i + 1), cur.pt].map(([x, y]) => [+x.toFixed(5), +y.toFixed(5)]));
        prev = cur;
      }
    }
    sliceCache.set(key, out);
    return out;
  }
  const windowsFor = Object.fromEntries(Object.keys(freqDays).map((day) => [day, Object.entries(FREQ_WINDOWS).filter(([, w]) => w.day === day)]));
  for (const [day, u] of Object.entries(freqDays)) {
    if (!u) continue;
    const on = freqServices; // regular weekday schedule (see above)
    for (const [routeId, sched] of schedByRoute) {
      const g = groupFor(routeById[routeId].route_short_name || routeId);
      if (g !== "local") continue; // no commuter/express, Neighborhood Special or shopping routes
      for (const trip of sched) {
        if (!on.has(trip.s)) continue;
        const ids = trip.st.map((x) => x[0]);
        const pieces = hops(tripShape[trip.t], ids);
        for (let i = 0; i < ids.length - 1; i++) {
          if (ids[i] === ids[i + 1]) continue;
          const key = ids[i] + ">" + ids[i + 1];
          if (!segs.has(key)) segs.set(key, { coords: pieces[i], trips: new Map(), routes: new Set(), inbound: new Set() });
          const sg = segs.get(key);
          sg.routes.add(routeId); sg.trips.set(trip.t, [trip.st[i][1], trip.st[i + 1][1]]); // leaves stop i, reaches stop i+1
          if (isInbound(trip)) sg.inbound.add(routeId);
        }
      }
    }
  }
  // ---- Frequency = average time between buses ----
  // Window minutes divided by the number of buses passing in the window (rounded). Generous by design:
  // buses that run close together still count separately, and the busier direction is used.
  const avgHeadway = (times, def) => {
    let n = 0, minutes = 0;
    for (const [h0, h1] of def.hours) { minutes += (h1 - h0) * 60; n += times.filter((x) => x >= h0 * 3600 && x < h1 * 3600).length; }
    return n ? Math.round(minutes / n) : null;
  };
  // Frequency is measured by STREET, not by stop pair: every bus passing a point on the street counts,
  // whichever route it is and whichever stops it uses (routes on the same street often use different
  // stop IDs). Each trip is counted once at each point.
  const directed = [...segs.values()].filter((sg) => sg.coords && sg.coords.length >= 2);
  const M = 111320, kx = Math.cos((44.5 * Math.PI) / 180);
  const xy = ([lon, lat]) => [lon * M * kx, lat * M];
  const grid = new Map(), CELL = 40, NEAR = 25; // meters
  const samples = directed.map((d, idx) => {
    const pts = d.coords.map(xy), out = [];
    const lens = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]));
    const total = lens.reduce((a, b) => a + b, 0);
    const at = total < 50 ? [total / 2] : Array.from({ length: Math.floor((total - 30) / 25) + 1 }, (_, i) => 15 + i * 25); // skip the ends, where routes join and leave
    let seg = 0, acc = 0;
    for (const dist of at) {
      while (seg < lens.length - 1 && acc + lens[seg] < dist) acc += lens[seg++];
      const [ax, ay] = pts[seg], [bx, by] = pts[seg + 1], L = lens[seg] || 1, t = (dist - acc) / L;
      out.push({ x: ax + (bx - ax) * t, y: ay + (by - ay) * t, ux: (bx - ax) / L, uy: (by - ay) / L, idx, frac: total ? dist / total : 0.5 });
    }
    for (const sm of out) { const k = `${Math.floor(sm.x / CELL)}:${Math.floor(sm.y / CELL)}`; if (!grid.has(k)) grid.set(k, []); grid.get(k).push(sm); }
    return out;
  });
  // Each bus's time at this exact point on the street, interpolated between its two stops,
  // so routes with differently spaced stops line up correctly. Each trip counts once.
  // Frequency is measured the way GMT schedules service: by departures from each route's origin station. Each trip
  // gets ONE reference time -- when it's at the Downtown Transit Center (leaving it, arriving at it, or passing
  // through), or at its first stop if it never goes there (e.g. Route 4 from the Essex Junction Amtrak station) --
  // and that time decides which period (rush hour, midday, evening) it counts toward, on every street it serves.
  // A street's frequency is the period's length divided by the trips serving it (clockface: 3 an hour = every 20 min).
  const dtcStops = new Set(stops.filter((st) => /downtown transit center/i.test(st.stop_name || "")).map((st) => st.stop_id));
  const refTime = new Map(), outbound = new Set(), tripRoute = new Map();
  for (const [routeId, sc] of schedByRoute) {
    const reg = sc.filter((t) => freqServices.has(t.s));
    // For a route that never touches the transit center, its origin = its most common first stop (e.g. Amtrak).
    const firsts = new Map(); for (const t of reg) firsts.set(t.st[0][0], (firsts.get(t.st[0][0]) || 0) + 1);
    const origin = [...firsts].sort((a, b) => b[1] - a[1])[0]?.[0];
    for (const t of reg) {
      tripRoute.set(t.t, routeId);
      const i = t.st.findIndex((x) => dtcStops.has(x[0]));
      refTime.set(t.t, (i >= 0 ? t.st[i] : t.st[0])[1]);
      // Outbound: leaves the transit center (or runs through it), or leaves the origin; inbound: ends at the transit center.
      if (i >= 0 ? i < t.st.length - 1 : t.st[0][0] === origin) outbound.add(t.t);
    }
  }
  // Each point, route by route: count the route's departures passing it (outbound trips; inbound only where none of
  // its outbound trips pass), or use the route's manual setting for that period (route-info.json frequency_overrides),
  // then add the routes together: a street's frequency = the period's minutes / all the departures serving it.
  // The routes listed for a street piece: those running along at least 40% of it (plus the piece's own routes), not every
  // route that merely crosses or touches it -- so "Routes 7, 8 combined" only appears where both really share the street.
  const mainRoutes = (atSample, own) => {
    const n = new Map(); for (const x of atSample) for (const r of x.routes) n.set(r, (n.get(r) || 0) + 1);
    const keep = new Set([...own, ...[...n].filter(([, c]) => c >= Math.max(1, atSample.length * 0.4)).map(([r]) => r)]);
    return [...keep].map((id) => routeById[id].route_short_name || id).sort((x, y) => x.localeCompare(y, undefined, { numeric: true })).join(", ");
  };
  const gapsAt = (near) => { // near: Map(segment idx -> fraction along that segment), both sides of the street
    const byRoute = new Map(), inboundHere = new Set();
    for (const [i, frac] of near) {
      directed[i].inbound?.forEach((r) => inboundHere.add(r));
      for (const [t, [t0, t1]] of directed[i].trips) {
        const r = tripRoute.get(t) || [...directed[i].routes][0];
        if (!byRoute.has(r)) byRoute.set(r, new Map());
        if (!byRoute.get(r).has(t)) byRoute.get(r).set(t, refTime.get(t) ?? t0 + (t1 - t0) * frac);
      }
    }
    return Object.fromEntries(Object.entries(FREQ_WINDOWS).map(([w, def]) => {
      const minutes = def.hours.reduce((a, [h0, h1]) => a + (h1 - h0) * 60, 0);
      let buses = 0;
      for (const [r, trips] of byRoute) {
        const o = overrides[shortOf(r)];
        if (o && o[w] && (!o.inbound_only || inboundHere.has(r))) { buses += minutes / o[w]; continue; } // manual setting
        const out = [...trips].filter(([t]) => outbound.has(t)), use = out.length ? out : [...trips];
        buses += use.filter(([, x]) => def.hours.some(([h0, h1]) => x >= h0 * 3600 && x < h1 * 3600)).length;
      }
      return [w, buses ? Math.round(minutes / buses) : null];
    }));
  };
  // Manual frequency settings (route-info.json "frequency_overrides"): a route's setting REPLACES its timetable count for
  // that period, wherever it runs, faster or slower; other routes on the same street still add their departures.
  // Each override is minutes for every time period ("8": 30), or per period, optionally for inbound trips only
  // (toward the Downtown Transit Center): "2": { "peak": 20, "mid": 20 }, "9": { "mid": 30, "inbound_only": true }.
  const overrides = {};
  for (const [k, v] of Object.entries(routeInfo.frequency_overrides || {})) {
    if (k.startsWith("_")) continue;
    if (typeof v === "number" && v > 0) overrides[String(k)] = { peak: v, mid: v, eve: v };
    else if (v && typeof v === "object") overrides[String(k)] = { ...Object.fromEntries(Object.keys(FREQ_WINDOWS).filter((w) => +v[w] > 0).map((w) => [w, +v[w]])), inbound_only: !!v.inbound_only };
  }
  const overrideText = (o) => { const set = o ? Object.keys(FREQ_WINDOWS).filter((w) => o[w]) : []; // "" for an empty entry (timetable)
    return set.length ? set.map((w) => `${w} every ${o[w]} min`).join(", ") + (o.inbound_only ? " (inbound)" : "") : ""; };
  const shortOf = (rid) => String(routeById[rid]?.route_short_name || rid);
  const candidates = [];
  for (const [idx, d] of directed.entries()) {
    const props = {}, perSample = Object.fromEntries(Object.keys(FREQ_WINDOWS).map((w) => [w, []])), routesHere = new Set(d.routes);
    const atSample = []; // per sample: { values by window, routes }, so a part of this piece can be described on its own
    for (const sm of samples[idx]) {
      // Nearest sample of every other segment within NEAR meters, split by direction.
      const same = new Map([[idx, sm.frac]]), opp = new Map(), best = new Map();
      const cx = Math.floor(sm.x / CELL), cy = Math.floor(sm.y / CELL);
      for (let i = cx - 1; i <= cx + 1; i++) for (let j = cy - 1; j <= cy + 1; j++) for (const o of grid.get(`${i}:${j}`) || []) {
        if (o.idx === idx) continue;
        const dist = Math.hypot(o.x - sm.x, o.y - sm.y), dot = o.ux * sm.ux + o.uy * sm.uy;
        if (dist > NEAR || Math.abs(dot) < 0.8 || (best.has(o.idx) && best.get(o.idx) <= dist)) continue;
        best.set(o.idx, dist);
        (dot > 0 ? same : opp).set(o.idx, o.frac);
      }
      const g = gapsAt(new Map([...same, ...opp])), go = null; // both sides together: outbound trips set the frequency
      const routesAtPoint = new Set(), inboundAtPoint = new Set();
      [...same.keys(), ...opp.keys()].forEach((i) => { directed[i].routes.forEach((r) => { routesHere.add(r); routesAtPoint.add(r); }); directed[i].inbound?.forEach((r) => inboundAtPoint.add(r)); });
      // The override that applies here in a time period: the route runs here (inbound, if the override says so).
      const floorFor = (w) => Math.min(...[...routesAtPoint].map((r) => { const o = overrides[shortOf(r)];
        return o && o[w] && (!o.inbound_only || inboundAtPoint.has(r)) ? o[w] : Infinity; }));
      const here = { v: {}, routes: routesAtPoint };
      for (const w of Object.keys(FREQ_WINDOWS)) {
        // One value per point, from outbound departures (see gapsAt), or an override where set.
        const vals = [g[w]].filter((x) => x != null); // manual settings are applied route by route in gapsAt
        if (vals.length) { perSample[w].push(Math.min(...vals)); here.v[w] = Math.min(...vals); }
      }
      atSample.push(here);
    }
    // A segment's value is the middle of its sampled points (ignores odd spots where routes join or leave).
    for (const w of Object.keys(FREQ_WINDOWS)) {
      const v = perSample[w].sort((a, b) => a - b);
      props["h_" + w] = v.length ? v[Math.floor((v.length - 1) / 2)] : null;
    }
    if (Object.keys(FREQ_WINDOWS).every((w) => props["h_" + w] == null)) continue;
    props.routes = mainRoutes(atSample, d.routes);
    candidates.push({ idx, props, coords: d.coords, routeIds: [...d.routes], atSample });
  }
  // No directionality on the map: draw each street once. Both directions (and routes sharing a street)
  // are usually separate, slightly offset lines broken at different stops; keep the longest pieces and
  // drop any piece that's mostly already drawn within 20 m, whichever way it runs.
  const len = (c) => c.slice(1).reduce((m, p, i) => m + Math.hypot((p[0] - c[i][0]) * M * kx, (p[1] - c[i][1]) * M), 0);
  candidates.sort((a, b) => len(b.coords) - len(a.coords));
  const drawn = new Map(), DCELL = 30, drawnByRoute = new Map();
  // Cut out the stretches of a line whose samples aren't covered (each sample stands for ~25 m of street).
  // Properties for part of a piece, from just the samples on that part (middle value; routes found there).
  const describe = (c, from, to) => {
    const props = { ...c.props }, part = c.atSample.slice(from, to + 1);
    for (const w of Object.keys(FREQ_WINDOWS)) {
      const v = part.map((x) => x.v[w]).filter((x) => x != null).sort((a, b) => a - b);
      props["h_" + w] = v.length ? v[Math.floor((v.length - 1) / 2)] : null;
    }
    props.routes = mainRoutes(part, new Set()) || c.props.routes;
    return props;
  };
  function uncoveredParts(coords, sm, isCovered) {
    const pts = coords.map(xy), cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    const total = cum[cum.length - 1] || 1, out = [];
    const at = (dist) => { let i = 1; while (i < cum.length - 1 && cum[i] < dist) i++; const t = (dist - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1);
      return [coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * t, coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * t]; };
    let runStart = null;
    for (let i = 0; i <= sm.length; i++) {
      const open = i < sm.length && !isCovered[i];
      if (open && runStart == null) runStart = i;
      if (!open && runStart != null) {
        const d0 = Math.max(0, sm[runStart].frac * total - 13), d1 = Math.min(total, sm[i - 1].frac * total + 13);
        const mid = coords.filter((_, j) => cum[j] > d0 && cum[j] < d1);
        out.push({ coords: [at(d0), ...mid, at(d1)].map(([x, y]) => [+x.toFixed(5), +y.toFixed(5)]), from: runStart, to: i - 1 });
        runStart = null;
      }
    }
    return out;
  }
  for (const c of candidates) {
    const sm = samples[c.idx];
    const isCovered = sm.map((p) => {
      const cx = Math.floor(p.x / DCELL), cy = Math.floor(p.y / DCELL);
      for (let i = cx - 1; i <= cx + 1; i++) for (let j = cy - 1; j <= cy + 1; j++)
        for (const q of drawn.get(`${i}:${j}`) || []) if (Math.hypot(q.x - p.x, q.y - p.y) <= 20) return true;
      return false;
    });
    const covered = isCovered.filter(Boolean).length;
    if (sm.length && covered === sm.length) continue; // entirely drawn already
    // Which periods have buses at each point ("yyn" = rush and midday, no evening). A piece that runs from a main line
    // onto a branch only some trips use (e.g. Route 2's GlobalFoundries spur, served at rush hour and in the evening
    // but not midday) is split where that changes, so each part shows only the periods its own buses run.
    const W = Object.keys(FREQ_WINDOWS), sig = (c.atSample || []).map((h) => W.map((w) => (h.v[w] != null ? "y" : "n")).join(""));
    for (let i = 1; i + 1 < sig.length; i++) if (sig[i - 1] === sig[i + 1] && sig[i] !== sig[i - 1]) sig[i] = sig[i - 1]; // smooth single odd points
    const sigs = [...new Set(sig.filter((_, i) => !isCovered[i]))];
    // Draw only the parts not already drawn (the whole piece if none of it is, and its service doesn't change along it).
    // Skipping a mostly-covered piece outright used to leave its uncovered end as a gap in the line.
    const pieces = (covered === 0 || !sm.length) && sigs.length <= 1 ? [{ coords: c.coords, whole: true }]
      : sigs.flatMap((g) => uncoveredParts(c.coords, sm, isCovered.map((cv, i) => cv || sig[i] !== g)).map((pc) => ({ ...pc, sig: g })));
    for (const p of sm.filter((_, i) => !isCovered[i])) { const k = `${Math.floor(p.x / DCELL)}:${Math.floor(p.y / DCELL)}`; if (!drawn.has(k)) drawn.set(k, []); drawn.get(k).push(p); }
    for (const pc of pieces) if (pc.coords.length >= 2) {
      const props = pc.whole ? c.props : describe(c, pc.from, pc.to);
      if (pc.sig) W.forEach((w, k) => { if (pc.sig[k] === "n") props["h_" + w] = null; }); // no buses in that period here
      if (Object.keys(FREQ_WINDOWS).every((w) => props["h_" + w] == null)) continue;
      freqFeatures.push({ type: "Feature", properties: props, geometry: { type: "LineString", coordinates: pc.coords } });
      for (const id of c.routeIds) drawnByRoute.set(id, (drawnByRoute.get(id) || 0) + 1);
    }
  }
  // Fallback: a route with a set frequency (frequency_overrides) that the timetable method couldn't draw is drawn
  // from its own route path at that frequency -- only the parts of streets not already drawn for other routes.
  // Periods without a set frequency use the route's own timetable (trips leaving its first stop in that period).
  const fallbackDrawn = new Map();
  for (const [routeId, sched] of schedByRoute) {
    const short = shortOf(routeId), o = overrides[short];
    if (!o || groupFor(short) !== "local" || drawnByRoute.get(routeId)) continue;
    const firstDeps = sched.filter((t) => freqServices.has(t.s)).map((t) => t.st[0][1]);
    const props = { routes: short };
    for (const [w, def] of Object.entries(FREQ_WINDOWS)) props["h_" + w] = o[w] ?? avgHeadway(firstDeps, def);
    if (Object.keys(FREQ_WINDOWS).every((w) => props["h_" + w] == null)) continue;
    let n = 0;
    for (const f of lineFeatures.filter((x) => x.properties.route_id === routeId)) {
      const coords = f.geometry.coordinates, pts = coords.map(xy), sm = [], cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      const total = cum[cum.length - 1]; if (!total) continue;
      for (let d = 12.5; d < total; d += 25) { let i = 1; while (i < cum.length - 1 && cum[i] < d) i++; const t = (d - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1);
        sm.push({ x: pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, y: pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t, frac: d / total }); }
      const isCovered = sm.map((p) => { const cx = Math.floor(p.x / DCELL), cy = Math.floor(p.y / DCELL);
        for (let i = cx - 1; i <= cx + 1; i++) for (let j = cy - 1; j <= cy + 1; j++) for (const q of drawn.get(`${i}:${j}`) || []) if (Math.hypot(q.x - p.x, q.y - p.y) <= 20) return true; return false; });
      const parts = isCovered.every(Boolean) ? [] : isCovered.some(Boolean) ? uncoveredParts(coords, sm, isCovered).map((x) => x.coords) : [coords];
      for (const p of sm.filter((_, i) => !isCovered[i])) { const k = `${Math.floor(p.x / DCELL)}:${Math.floor(p.y / DCELL)}`; if (!drawn.has(k)) drawn.set(k, []); drawn.get(k).push(p); }
      for (const c of parts) if (c.length >= 2) { freqFeatures.push({ type: "Feature", properties: props, geometry: { type: "LineString", coordinates: c } }); n++; }
    }
    if (n) { fallbackDrawn.set(routeId, n); drawnByRoute.set(routeId, n); }
  }
  // 3. Report each local route, so a route missing from the frequency map is easy to spot and explain.
  const day = freqDays.weekday;
  if (day) {
    const on = freqServices, report = [];
    for (const [routeId, sched] of schedByRoute) {
      const short = shortOf(routeId);
      if (groupFor(short) !== "local") continue;
      const weekday = sched.filter((t) => on.has(t.s));
      const inWindows = weekday.filter((t) => Object.values(FREQ_WINDOWS).some((def) => def.hours.some(([h0, h1]) => t.st[0][1] < h1 * 3600 && t.st[t.st.length - 1][1] >= h0 * 3600)));
      const drawnN = drawnByRoute.get(routeId) || 0;
      const why = !weekday.length ? "no trips in the regular weekday schedule" : !inWindows.length ? "no trips during the rush hour, midday or evening windows" : !drawnN ? "every street it uses is already drawn under other routes" : "";
      const fb = fallbackDrawn.get(routeId);
      report.push(`Route ${short}: ${drawnN} piece${drawnN === 1 ? "" : "s"}${overrideText(overrides[short]) ? ` (set: ${overrideText(overrides[short])})` : ""}${fb ? " -- drawn from its route path at the set frequency" : why ? " -- " + why : ""}`);
      // Details for a route the timetable method couldn't draw, to find out why.
      if ((fb || !drawnN) && weekday.length) {
        const withShape = weekday.filter((t) => tripShape[t.t] && shapePts.get(tripShape[t.t])).length;
        const segsWith = directed.filter((d) => d.routes.has(routeId)).length, candsWith = candidates.filter((c) => c.routeIds.includes(routeId)).length;
        console.log(`::warning::Frequency map: Route ${short} -- timetable method found no lines of its own${fb ? " (shown from its route path instead)" : ""}. Details: ${weekday.length} weekday trips (${inWindows.length} in the time windows), ${withShape} with a route path; ${segsWith} street pieces, ${candsWith} with a frequency.`);
      }
    }
    console.log("Frequency map by route: " + report.join("; "));
  }
}

// ---------- amenities (amenities.csv: stop_id, shelter, seating, schedule_box, ada_pad -- yes / no / blank) ----------
const AMENITY_COLUMNS = { shelter: "Shelter", seating: "Seating", schedule_box: "Schedule box",
  bike_rack: "Bike rack", trash_can: "Trash can", lighting: "Lighting", real_time_sign: "Arrival sign" };
const amenities = new Map();
if (amenitiesFile) for (const row of parseCsv(fs.readFileSync(amenitiesFile, "utf8"))) {
  const yes = (v) => /^(y|yes|true|1|x)$/i.test(v || ""), no = (v) => /^(n|no|false|0)$/i.test(v || "");
  amenities.set(row.stop_id, {
    have: Object.keys(AMENITY_COLUMNS).filter((col) => yes(row[col])),
    lack: Object.keys(AMENITY_COLUMNS).filter((col) => no(row[col])), // ("no", as opposed to blank: not surveyed)
    ada_pad: yes(row.ada_pad) ? "yes" : no(row.ada_pad) ? "no" : "",
    notes: row.notes || "",
  });
}

// ---------- nearby places from OpenStreetMap (one Overpass query per build) ----------
const NEARBY_METERS = 200; // about a 2–3 minute walk
const usedStops = [...stopRoutes.keys()].map((id) => stopById[id]).filter(Boolean);
async function loadPlaces() {
  if (process.env.OVERPASS_FILE) return JSON.parse(fs.readFileSync(process.env.OVERPASS_FILE, "utf8")).elements; // for testing
  const lats = usedStops.map((s) => +s.stop_lat), lons = usedStops.map((s) => +s.stop_lon);
  const pad = 0.004, bbox = [Math.min(...lats) - pad, Math.min(...lons) - pad, Math.max(...lats) + pad, Math.max(...lons) + pad].join(",");
  const food = `["amenity"~"^(restaurant|cafe|fast_food|food_court|ice_cream)$"]`;
  const shop = `["shop"~"^(supermarket|convenience|grocery|greengrocer|mall|department_store|general|variety_store|bakery|deli|chemist)$"]`;
  const query = `[out:json][timeout:120];(nwr${food}(${bbox});nwr${shop}(${bbox});nwr["amenity"="pharmacy"](${bbox});nwr["amenity"="toilets"](${bbox}););out center tags;`;
  for (const url of [process.env.OVERPASS_URL, "https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"].filter(Boolean)) {
    try {
      const res = await fetch(url, { method: "POST", body: "data=" + encodeURIComponent(query),
        headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "GMT system map build (github.com/GreenMountainTransit/system-map)" },
        signal: AbortSignal.timeout(150000) });
      if (res.ok) return (await res.json()).elements;
      console.warn(`Overpass ${url} returned ${res.status}`);
    } catch (e) { console.warn(`Overpass ${url} failed: ${e.message}`); }
  }
  console.warn("Nearby places unavailable this build; stops will show without them.");
  return null;
}
const places = await loadPlaces();
const nearby = new Map(); // stop_id -> {food, shopping, restroom}
if (places) {
  const kind = (t = {}) => {
    if (t.amenity === "toilets") return ["private", "no", "customers"].includes(t.access) ? null : "restroom";
    if (["restaurant", "cafe", "fast_food", "food_court", "ice_cream"].includes(t.amenity)) return "food";
    if (t.shop || t.amenity === "pharmacy") return "shopping";
    return null;
  };
  const cell = (lat, lon) => `${Math.floor(lat / 0.005)}:${Math.floor(lon / 0.005)}`;
  const grid = new Map();
  for (const p of places) {
    const k = kind(p.tags), lat = p.lat ?? p.center?.lat, lon = p.lon ?? p.center?.lon;
    if (!k || lat == null) continue;
    const c = cell(lat, lon); if (!grid.has(c)) grid.set(c, []); grid.get(c).push({ k, lat, lon });
  }
  const dist = (a, b, c, d) => { const R = 6371000, r = Math.PI / 180, x = (d - b) * r * Math.cos(((a + c) / 2) * r), y = (c - a) * r; return Math.hypot(x, y) * R; };
  for (const s of usedStops) {
    const lat = +s.stop_lat, lon = +s.stop_lon, counts = { food: 0, shopping: 0, restroom: 0 };
    const [ci, cj] = cell(lat, lon).split(":").map(Number);
    for (let i = ci - 1; i <= ci + 1; i++) for (let j = cj - 1; j <= cj + 1; j++)
      for (const p of grid.get(`${i}:${j}`) || []) if (dist(lat, lon, p.lat, p.lon) <= NEARBY_METERS) counts[p.k]++;
    nearby.set(s.stop_id, counts);
  }
}

// ---------- stops ----------
const stopFeatures = [];
let overriddenStops = 0;
for (const [sid, rs] of stopRoutes) {
  const s = stopById[sid]; if (!s) continue;
  const ids = [...rs].sort((a, b) => (routeById[a].route_short_name || a).localeCompare(routeById[b].route_short_name || b, undefined, { numeric: true }));
  let a = amenities.get(sid);
  // route-info.json "amenity_overrides": e.g. every Downtown Transit Center bay has a shelter, seating, a posted
  // schedule and an ADA pad, whatever the stop survey says.
  for (const o of routeInfo.amenity_overrides || []) {
    if (!o.name_contains || !s.stop_name.toLowerCase().includes(o.name_contains.toLowerCase())) continue;
    const set = o.set || {}, have = new Set(a?.have || []), lack = new Set(a?.lack || []);
    for (const [col, v] of Object.entries(set)) if (col !== "ada_pad" && AMENITY_COLUMNS[col]) { if (v === "yes") { have.add(col); lack.delete(col); } else { have.delete(col); lack.add(col); } }
    a = { ...(a || { notes: "" }), have: Object.keys(AMENITY_COLUMNS).filter((c) => have.has(c)), lack: Object.keys(AMENITY_COLUMNS).filter((c) => lack.has(c)), ada_pad: set.ada_pad ?? a?.ada_pad ?? "" };
    overriddenStops++;
  }
  stopFeatures.push({
    type: "Feature",
    properties: {
      stop_id: sid, name: s.stop_name, code: s.stop_code || "",
      routes: ids, routes_key: "|" + ids.join("|") + "|",
      timepoint: timepointStops.has(sid),
      wheelchair: s.wheelchair_boarding === "1" ? "yes" : s.wheelchair_boarding === "2" ? "no" : "",
      ada_pad: a ? a.ada_pad : "",
      amenities: a ? a.have.map((c) => AMENITY_COLUMNS[c]) : [], amenities_no: a ? (a.lack || []).map((c) => AMENITY_COLUMNS[c]) : [],
      amenity_notes: a ? a.notes : "",
      nearby: nearby.get(sid) || null,
    },
    geometry: { type: "Point", coordinates: [+(+s.stop_lon).toFixed(6), +(+s.stop_lat).toFixed(6)] },
  });
}

// ---------- ridership from GMT's ArcGIS Online stops layer ----------
// One record per month, route and stop with estimated boardings. Added up to STOP totals (route-level
// numbers are not published) and summarized per stop for every
// months into public/data/ridership.json. If the layer can't be read, the build carries on without it.
const RIDERSHIP = { layer: "https://services6.arcgis.com/1pxfKKnRqKBsikRV/arcgis/rest/services/Detail_Ridership_V2/FeatureServer/0",
  dashboard: "https://ridegmt.com/dashboards/", ...(routeInfo.ridership || {}) };
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
async function loadRidership() {
  if (process.env.RIDERSHIP_FILE) return JSON.parse(fs.readFileSync(process.env.RIDERSHIP_FILE, "utf8")); // for testing
  const rows = [];
  for (let offset = 0; offset < 500000; offset += 1000) {
    // Rows with routes_token "|0|" are the layer's all-routes totals (used by the AGOL dashboard); skip them so
    // boardings aren't counted twice. They're also filtered again below in case this filter is ignored.
    const q = new URLSearchParams({ where: "routes_token IS NULL OR routes_token <> '|0|'", outFields: "date,year,month,route,routes_token,stop_id,total_boardings", returnGeometry: "false",
      orderByFields: "ObjectId", resultOffset: String(offset), resultRecordCount: "1000", f: "json" });
    const res = await fetch(`${RIDERSHIP.layer}/query?${q}`, { signal: AbortSignal.timeout(60000) });
    const body = await res.json();
    if (body.error) throw new Error(body.error.message || "ArcGIS error");
    rows.push(...(body.features || []).map((f) => f.attributes));
    if (!body.exceededTransferLimit && (body.features || []).length < 1000) break;
  }
  return rows;
}
let ridership = null;
try {
  const rows = await loadRidership();
  const monthKey = (r) => {
    if (typeof r.date === "string" && /^\d{4}-\d{2}/.test(r.date)) return r.date.slice(0, 7);
    if (typeof r.date === "number") return new Date(r.date).toISOString().slice(0, 7);
    const m = MONTHS.indexOf(String(r.month || "").trim().slice(0, 3).toLowerCase());
    if (r.year && m >= 0) return `${r.year}-${String(m + 1).padStart(2, "0")}`;
    if (/^\d{4}-\d{2}/.test(String(r.month || ""))) return String(r.month).slice(0, 7);
    return null;
  };
  const isSummary = (r) => String(r.routes_token ?? "").trim() === "|0|" || Number(r.route) === 0;
  const months = [...new Set(rows.filter((r) => !isSummary(r)).map(monthKey).filter(Boolean))].sort(); // every month, for the "All" view
  const mi = new Map(months.map((m, i) => [m, i]));
  const byStop = {};
  for (const r of rows) {
    const m = mi.get(monthKey(r)), sid = r.stop_id == null ? null : String(r.stop_id), n = Number(r.total_boardings) || 0;
    if (m == null || !sid) continue;
    if (String(r.routes_token ?? "").trim() === "|0|" || Number(r.route) === 0) continue; // all-routes summary row, not real boardings
    const st = (byStop[sid] ??= { t: Array(months.length).fill(0) });
    st.t[m] += n; // stop-level totals only: route-level numbers are not published
  }
  // Average monthly boardings over the last 12 months, and each stop's rank by it.
  const last12 = Math.max(0, months.length - 12);
  const avg = (arr) => { const a = arr.slice(last12); return a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0; };
  const ranked = Object.entries(byStop).map(([sid, st]) => [sid, avg(st.t)]).sort((a, b) => b[1] - a[1]);
  ranked.forEach(([sid, a], i) => { byStop[sid].avg = a; byStop[sid].rank = i + 1; });
  ridership = { months, of: ranked.length, dashboard: RIDERSHIP.dashboard, stops: byStop };
  write("ridership.json", ridership);
  const matched = stopFeatures.filter((f) => byStop[f.properties.stop_id]).length;
  console.log(`Ridership: ${rows.length} records, ${months[0] || "?"} to ${months[months.length - 1] || "?"}, ${matched} of ${stopFeatures.length} map stops matched`);
} catch (e) {
  console.log(`::warning::Ridership data unavailable this build (${e.message}); stops will show without it.`);
}

// ---------- safety checks: never publish a map with no service ----------
// If the feed is empty, broken, expired, or only covers future service, stop here. The workflow fails,
// GitHub emails the repo admins, and the site keeps showing the last good build.
{
  const feedDates = [...cal.cal.flatMap((c) => [c.a, c.b]), ...Object.keys(cal.ex)].sort();
  const fmt = (d) => d ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : "?";
  console.log(`Feed covers ${fmt(feedDates[0])} to ${fmt(feedDates[feedDates.length - 1])}`);
  const servedDays = upcoming.slice(0, 7).filter((u) => { const on = servicesOn(u.ymd, u.dow); return [...schedByRoute.values()].some((sc) => sc.some((x) => on.has(x.s))); });
  const problems = [];
  if (tripsByRoute.size === 0) problems.push("no routes with trips");
  if (stopRoutes.size === 0) problems.push("no stops");
  if (servedDays.length === 0) problems.push(`no service in the 7 days from ${todayNY}, so the feed is expired or only covers future dates`);
  if (problems.length && !process.env.ALLOW_NO_SERVICE) {
    console.error(`::error::GTFS check failed: ${problems.join("; ")}. Not publishing; the current site stays up.`);
    process.exit(1);
  }
  const lastDay = feedDates[feedDates.length - 1];
  const inTwoWeeks = upcoming[upcoming.length - 1].ymd;
  if (lastDay && lastDay < inTwoWeeks) console.log(`::warning::The GTFS feed ends ${fmt(lastDay)}. If GMT doesn't publish a new one by then, the nightly build will stop updating the map.`);
}

const routeList = [...tripsByRoute.keys()].map((id) => routeMeta(routeById[id])).sort((a, b) =>
  (a.sort - b.sort) || a.short_name.localeCompare(b.short_name, undefined, { numeric: true }));
// Every published route needs its route list lines written by hand in route-info.json.
for (const r of routeList) if (!r.legend) console.log(`::warning::route-info.json: route ${r.short_name} has no route list lines under "legend_lines", so its lines are blank.`);

write("routes.geojson", { type: "FeatureCollection", features: lineFeatures });
// The start card shown in embeds (public/embed-card.html): a picture of the routes, centered on the Downtown Transit
// Center, redrawn with every build. It lines up exactly with data/preview-map.jpg, the basemap picture that the
// publish step downloads from Mapbox for the same center and zoom (scripts/preview-basemap.mjs, using preview.json).
{
  const dtc = stops.filter((st) => /downtown transit center/i.test(st.stop_name || "") && +st.stop_lat);
  const center = dtc.length ? [dtc.reduce((a, st) => a + +st.stop_lon, 0) / dtc.length, dtc.reduce((a, st) => a + +st.stop_lat, 0) / dtc.length] : [-73.2129, 44.4772];
  const ZOOM = 12, SIZE = 1280; // about 17 km across: Burlington, Winooski, South Burlington and toward Essex and Williston
  const world = 512 * 2 ** ZOOM; // Web Mercator pixels, as Mapbox draws (512-pixel tiles)
  const merc = ([lon, lat]) => { const s = Math.sin((lat * Math.PI) / 180); return [((lon + 180) / 360) * world, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * world]; };
  const c0 = merc(center), xy = (c) => { const p = merc(c); return [SIZE / 2 + p[0] - c0[0], SIZE / 2 + p[1] - c0[1]]; };
  const inside = (c) => { const [x, y] = xy(c); return x > -60 && x < SIZE + 60 && y > -60 && y < SIZE + 60; };
  const toPath = (coords) => { // a point every ~4 px, in whole pixels; a new piece wherever the route leaves the picture
    let d = "", last = null, gap = true;
    coords.forEach((c, i) => {
      if (!inside(c)) { gap = true; return; }
      const p = xy(c);
      if (!gap && last && i < coords.length - 1 && Math.hypot(p[0] - last[0], p[1] - last[1]) < 4) return;
      d += (gap ? "M" : "L") + Math.round(p[0]) + " " + Math.round(p[1]); last = p; gap = false;
    });
    return d;
  };
  const lines = lineFeatures.filter((f) => ["local", "express", "sunday"].includes(f.properties.group) && f.geometry?.type === "LineString")
    .map((f) => [f.properties.color || "#00703c", toPath(f.geometry.coordinates)])
    .filter(([c, d], i, all) => d.includes("L") && all.findIndex((x) => x[1] === d) === i); // (route variants often share a path)
  fs.writeFileSync(path.join(OUT, "preview.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SIZE} ${SIZE}" preserveAspectRatio="xMidYMid slice">`
    + `<style>path{vector-effect:non-scaling-stroke}</style>` // lines stay the same width however big the picture is shown
    + `<g fill="none" stroke-linecap="round" stroke-linejoin="round">`
    + lines.map(([, d]) => `<path d="${d}" stroke="#fff" stroke-width="5.5"/>`).join("")
    + lines.map(([c, d]) => `<path d="${d}" stroke="${c}" stroke-width="3"/>`).join("") + `</g></svg>`);
  write("preview.json", { center: center.map((v) => +v.toFixed(5)), zoom: ZOOM, size: SIZE });
}
write("frequency.geojson", { type: "FeatureCollection", features: freqFeatures });
write("stops.geojson", { type: "FeatureCollection", features: stopFeatures });
if (overriddenStops) console.log(`Amenity overrides applied to ${overriddenStops} stop${overriddenStops === 1 ? "" : "s"} (route-info.json)`);
// Each route's last regular-weekday departure from the Downtown Transit Center (shown in the frequency map's evening view).
{
  const dtc = new Set(stops.filter((st) => /downtown transit center/i.test(st.stop_name || "")).map((st) => st.stop_id));
  const fmt = (sec) => { const h = Math.floor(sec / 3600) % 24, m = Math.floor((sec % 3600) / 60); return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };
  for (const r of routeList) {
    let last = -1;
    for (const t of schedByRoute.get(r.route_id) || []) {
      if (!freqServices.has(t.s)) continue;
      for (let i = 0; i < t.st.length - 1; i++) if (dtc.has(t.st[i][0]) && t.st[i][1] > last) last = t.st[i][1]; // departures only (not the last stop)
    }
    if (last >= 0) r.last_from_dtc = fmt(last);
  }
}
// feed: the dates the GTFS covers. preview: set for a "Test only" build (PREVIEW_FEED = the test feed's link), so the
// page can show a preview banner and behave as if it were the date the test was built for.
const feedRange = (() => {
  const d = [...cal.cal.flatMap((c) => [c.a, c.b]), ...Object.keys(cal.ex)].filter(Boolean).sort(), f = (x) => `${x.slice(0, 4)}-${x.slice(4, 6)}-${x.slice(6, 8)}`;
  return d.length ? { start: f(d[0]), end: f(d[d.length - 1]) } : null;
})();
write("routes.json", { tripCosts: routeInfo.trip_costs || null, transitApp: typeof routeInfo.transit_app_link === "string" ? routeInfo.transit_app_link.trim() : "", electricBuses: (Array.isArray(routeInfo.electric_buses) ? routeInfo.electric_buses : []).map((x) => String(x).trim()).filter(Boolean), built: todayNY, feed: feedRange,
  ...(process.env.PREVIEW_FEED ? { preview: { date: todayNY, url: process.env.PREVIEW_FEED, made: new Date().toISOString() } } : {}), groups: (routeInfo.groups || []).map(({ id, name, default: d, collapsed }) => ({ id, name, default: d, collapsed })), routes: routeList, stops: routeStops });
write("calendar.json", cal);
write("headsigns.json", headsigns);
write("trip-routes.json", Object.fromEntries(trips.filter((t) => byTrip.has(t.trip_id) && routeById[t.route_id]).map((t) => [t.trip_id, t.route_id])));

const withAmenities = stopFeatures.filter((f) => amenities.has(f.properties.stop_id)).length;
console.log(`Built ${routeList.length} routes (${lineFeatures.length} route patterns), ${stopFeatures.length} stops ` +
  `(${stopFeatures.filter((f) => f.properties.timepoint).length} timepoints), ${Object.keys(headsigns).length} trips`);
console.log(amenitiesFile ? `Amenities: ${withAmenities} of ${stopFeatures.length} stops matched a row in ${path.basename(amenitiesFile)}` : "Amenities: none (no amenities.csv)");
console.log(`Frequency map: ${freqFeatures.length} street pieces (each street drawn once), local routes, regular weekday schedule`);
console.log(places ? `Nearby places: ${places.length} from OpenStreetMap` : "Nearby places: skipped");
