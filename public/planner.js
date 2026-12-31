// GMT trip planner: finds bus trips between two points, with transfers, from the published schedule.
//
//   const trips = await GMTPlanner.plan({ from: [lon, lat], to: [lon, lat], depart: epochSeconds });
//
// It uses RAPTOR (round-based public transit routing), the method most journey planners use:
// round 1 finds everywhere reachable on one bus, round 2 adds one transfer, and so on.
// Walking: up to ACCESS_M to and from stops, up to TRANSFER_M between stops when changing buses.
// Live data: with the relay, every trip and stop gets Swiftly's live predictions before the search (applyLive), so
// every bus and transfer is timed live. Without the relay, the timetable is used.
(function () {
  const WALK_MPS = 1.25;          // walking speed, meters per second (about 2.8 mph)
  const DETOUR = 1.3;             // streets aren't straight lines: straight-line distance x 1.3
  const ACCESS_M = 1150;          // farthest walk to the first stop / from the last stop: about 20 minutes along streets
                                  // (straight-line meters; x 1.3 for streets / 1.25 m per second). Long enough to reach
                                  // a one-bus trip instead of two buses (as Google Maps does); the ranking below still
                                  // prefers shorter walks. Shown to riders as "Walks up to 20 min" in index.html --
                                  // change both together.
  const FEWER_BUSES_MIN = 10;     // a trip with fewer buses wins if it arrives no more than this many minutes later
                                  // and adds no more than this many minutes of walking (a transfer means a second
                                  // fare, a wait, and a connection that can be missed)
  const TRANSFER_M = 600;         // farthest walk between stops when transferring (about 8 min): allows cross-stop
                                  // transfers such as at UVM Medical Center without suggesting long transfer walks
  const TRANSFER_BUFFER = 120;    // at least 2 minutes to change buses
  const MAX_RIDES = 3;            // at most 3 buses (2 transfers)
  const DIRECT_WALK_M = 1600;     // also offer "just walk" if it's under about 20 minutes
  const BIKE_MPS = 4.2;           // cycling speed, about 9.5 mph
  const BIKE_ACCESS_M = 3200;     // bike-friendly mode: cycle up to ~2 miles to the first stop / from the last stop
  const HURRY_SECS = 120;         // "Leave now": also offer a bus missed by up to 2 minutes at the usual walking pace...
  const HURRY_PACE = 0.6;         // ...if a walk 40% quicker than the usual estimate makes it (a brisk 3.5 mph on direct streets)
  const BIKE_SHORT_M = 1000;      // ...but look for trips with a short ride (~5 min) to and from the bus too

  const L = () => globalThis.GMTLive;
  let net = null, netDay = null;

  const meters = ([lo1, la1], [lo2, la2]) => {
    const k = Math.cos(((la1 + la2) / 2) * Math.PI / 180);
    return Math.hypot((lo2 - lo1) * k, la2 - la1) * 111320;
  };
  const walkSecs = (m) => Math.round((m * DETOUR) / WALK_MPS);
  const bikeSecs = (m) => Math.round((m * DETOUR) / BIKE_MPS) + 60; // + a minute to lock or load the bike
  // Hills: a casual rider loses about 10 seconds for every meter climbed, and gains a little going downhill (capped,
  // so steep descents don't look unrealistically fast). dz = meters of rise from start to end (null if unknown).
  const CLIMB_SECS_PER_M = 10, DESCENT_SECS_PER_M = 2;
  const bikeHillSecs = (m, dz) => {
    const base = bikeSecs(m);
    if (dz == null || !isFinite(dz)) return base;
    return Math.max(Math.round(base * 0.8), Math.round(base + (dz > 0 ? dz * CLIMB_SECS_PER_M : dz * DESCENT_SECS_PER_M)));
  };

  // ---------- network: built once per service day from the data/ files ----------
  // Midnight in Vermont at the start of a date (YYYYMMDD), as seconds since 1970 (right across daylight-saving changes).
  // The start of the GTFS service day (noon minus 12 hours: see serviceDayStart in live.js), so times are right on
  // the days clocks change, too.
  function localMidnight(ymd) {
    if (L().serviceDayStart) return L().serviceDayStart(ymd);
    const y = +ymd.slice(0, 4), m = +ymd.slice(4, 6) - 1, d = +ymd.slice(6, 8);
    for (const h of [4, 5, 3, 6]) { // Vermont is UTC-4 (summer) or UTC-5 (winter)
      const t = Date.UTC(y, m, d, h) / 1000;
      const hh = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t * 1000));
      if (hh === "00:00") return t;
    }
    return Date.UTC(y, m, d, 5) / 1000;
  }
  // The date (and its midnight) `dayOffset` days from today in Vermont: 0 = today, 1 = tomorrow...
  function dayAt(dayOffset = 0) { const { ymd, dow } = L().shiftYmd(L().localClock().ymd, dayOffset); return { ymd, dow, midnight: localMidnight(ymd) }; }
  async function network(dayOffset = 0) {
    const target = dayAt(dayOffset);
    if (net && netDay === target.ymd) return net;
    const [meta, cal, stopsGeo] = await Promise.all([L().data("routes.json"), L().data("calendar.json"), L().data("stops.geojson")]);
    // Accessibility: "no" if EITHER source says the stop isn't accessible (GTFS wheelchair boarding, or no ADA boarding
    // pad in GMT's stop survey) -- safest for riders using wheelchairs; "yes" if a source confirms it; "" if not known.
    const acc = (p) => (p.wheelchair === "no" || p.ada_pad === "no" ? "no" : p.wheelchair === "yes" || p.ada_pad === "yes" ? "yes" : "");
    const stops = stopsGeo.features.map((f) => ({ id: f.properties.stop_id, name: f.properties.name, c: f.geometry.coordinates, acc: acc(f.properties) }));
    const idx = new Map(stops.map((s, i) => [s.id, i]));

    // The chosen day's service (its GTFS calendar), plus the day before's late-night trips still running after midnight
    // -- never the NEXT day's trips: planning "today" must only offer buses that run today (e.g. no Route 6 on Sunday
    // from Monday's schedule), and never an overnight wait. When today's service is over, plan() says when it resumes.
    const days = [-1, 0].map((o) => {
      const { ymd, dow } = L().shiftYmd(target.ymd, o);
      return { midnight: localMidnight(ymd), ymd, on: L().servicesOn(cal, ymd, dow) };
    });
    // Stops on a trip where riders can't get on (nb) or off (na): from GTFS pickup_type / drop_off_type 1.
    const noOnOff = (st) => {
      const nb = new Set(), na = new Set();
      st.forEach((x, i) => { if (x[3] & 1) nb.add(i); if (x[3] & 2) na.add(i); });
      return { ...(nb.size ? { nb } : {}), ...(na.size ? { na } : {}) };
    };
    const patterns = [], byKey = new Map();
    for (const r of meta.routes) {
      let sched;
      try { sched = await L().data(`sched/${encodeURIComponent(r.route_id)}.json`); }
      catch (err) { console.warn(`[GMT planner] Missing schedule for route ${r.route_id}; skipping`, err); continue; }
      if (!Array.isArray(sched)) continue;
      for (const day of days) for (const trip of sched) {
        if (!day.on.has(trip.s)) continue;
        const key = r.route_id + "|" + trip.st.map((x) => x[0]).join(",");
        if (!byKey.has(key)) {
          byKey.set(key, patterns.length);
          patterns.push({ route: r.route_id, stops: trip.st.map((x) => idx.get(x[0])), trips: [] });
        }
        const sched = trip.st.map((x) => day.midnight + x[1]);
        // times = what the search uses (live when available); sched = the timetable; src/midnight/ymd for live updates.
        patterns[byKey.get(key)].trips.push({ id: trip.t, headsign: trip.h, times: sched.slice(), sched, src: trip, midnight: day.midnight, ymd: day.ymd, live: false, ...noOnOff(trip.st) });
      }
    }
    // Stay on board: when a trip ends where the next trip on the same block (same bus) and route begins, within
    // 30 minutes, riders can stay on (e.g. Route 96 turning around at the St. Albans Park and Ride, from "toward
    // St. Albans" to "toward Burlington"). Each such pair becomes a through trip, so the search sees one ride.
    {
      const byBlock = new Map();
      // Same route, or INTERLINED (the bus continues as another route, e.g. Route 2 arriving downtown leaves as Route 1).
      patterns.forEach((p) => p.trips.forEach((t) => { if (t.src.b) { const k = `${t.ymd}|${t.src.b}`; (byBlock.get(k) || byBlock.set(k, []).get(k)).push({ p, t }); } }));
      for (const list of byBlock.values()) {
        list.sort((a, b) => a.t.sched[0] - b.t.sched[0]);
        for (let i = 0; i + 1 < list.length; i++) {
          const A = list[i], B = list[i + 1], aEnd = A.t.sched.length - 1;
          const gap = B.t.sched[0] - A.t.sched[aEnd];
          if (A.t.src.st[aEnd][0] !== B.t.src.st[0][0] || gap < 0 || gap > 30 * 60) continue;
          const stopsThru = [...A.p.stops, ...B.p.stops.slice(1)];
          const key = A.p.route + ">" + B.p.route + "|thru|" + [...A.t.src.st.map((x) => x[0]), ...B.t.src.st.slice(1).map((x) => x[0])].join(",");
          if (!byKey.has(key)) { byKey.set(key, patterns.length); patterns.push({ route: A.p.route, stops: stopsThru, trips: [] }); }
          // At the turnaround stop, the time is when the bus leaves again (boarding there means waiting for that).
          const sched = [...A.t.sched.slice(0, aEnd), ...B.t.sched];
          // No pickup / no drop-off stops of both halves. At the turnaround, getting off is the first half's last stop
          // and getting on is the second half's first stop.
          const nb = new Set([...(A.t.nb || [])].filter((i) => i < aEnd)), na = new Set(A.t.na || []);
          for (const j of B.t.nb || []) nb.add(aEnd + j);
          for (const j of B.t.na || []) if (j > 0) na.add(aEnd + j);
          patterns[byKey.get(key)].trips.push({ id: `${A.t.id}+${B.t.id}`, headsign: B.t.headsign, times: sched.slice(), sched, live: false, ymd: A.t.ymd,
            ...(nb.size ? { nb } : {}), ...(na.size ? { na } : {}),
            parts: [{ t: A.t, n: aEnd, route: A.p.route }, { t: B.t, n: B.t.sched.length, route: B.p.route }], stayAt: aEnd, firstHeadsign: A.t.headsign,
            ...(A.p.route !== B.p.route ? { thenRoute: B.p.route } : {}) });
        }
      }
    }
    for (const p of patterns) p.trips.sort((a, b) => a.times[0] - b.times[0]);
    const stopPatterns = stops.map(() => []);
    patterns.forEach((p, pi) => p.stops.forEach((s, pos) => s != null && stopPatterns[s].push([pi, pos])));

    // Walking transfers between nearby stops (grid lookup, so it stays fast).
    const cell = (c) => `${Math.floor(c[0] / 0.006)}:${Math.floor(c[1] / 0.004)}`;
    const grid = new Map();
    stops.forEach((s, i) => { const k = cell(s.c); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i); });
    const near = (c, maxM) => {
      const [gx, gy] = cell(c).split(":").map(Number), out = [];
      const span = Math.ceil(maxM / 400);
      for (let x = gx - span; x <= gx + span; x++) for (let y = gy - span; y <= gy + span; y++)
        for (const i of grid.get(`${x}:${y}`) || []) { const m = meters(c, stops[i].c); if (m <= maxM) out.push([i, m]); }
      return out;
    };
    // Transfers. GTFS rules (transfers.txt) come first: GMT marks the Downtown Transit Center bays (and a few other hubs)
    // as TIMED transfers (type 1: the departing bus waits for the arriving one) -- a guaranteed connection, 0 minutes,
    // as Transit and Google Maps treat it. Type 2 gives a minimum time; type 3 means not possible. Between transit center
    // bays without a rule: no walking time, but the usual connection buffer. Elsewhere: walking time.
    const dtc = (s) => /downtown transit center|\bdtc\b/i.test(s.name || "");
    const [rules] = await Promise.all([L().data("transfers.json").catch(() => ({}))]);
    const timedSelf = new Set(stops.map((s, i) => (rules[`${s.id}|${s.id}`]?.type === 1 ? i : -1)).filter((i) => i >= 0));
    const footpaths = stops.map((s, i) => near(s.c, TRANSFER_M).filter(([j]) => j !== i).flatMap(([j, m]) => {
      const rule = rules[`${s.id}|${stops[j].id}`], station = dtc(s) && dtc(stops[j]) && m <= 250;
      if (rule?.type === 3) return [];
      if (rule?.type === 1) return [[j, 0, true, station]];                 // timed transfer: guaranteed, 0 minutes
      if (rule?.type === 2 && rule.seconds != null) return [[j, rule.seconds, false, station]];
      return [[j, station ? TRANSFER_BUFFER : walkSecs(m), false, station]]; // bays: no walking, just the buffer
    }));
    net = { stops, idx, patterns, stopPatterns, footpaths, near, timedSelf, routes: Object.fromEntries(meta.routes.map((r) => [r.route_id, r])) };
    netDay = target.ymd;
    return net;
  }

  // ---------- one RAPTOR search ----------
  function raptor(n, from, to, depart, opt = {}) {
    const S = n.stops.length, INF = Infinity, accessM = opt.bike ? opt.bikeM || BIKE_ACCESS_M : opt.accessM || ACCESS_M, transferM = opt.transferM || TRANSFER_M;
    // Getting to the first stop and from the last stop. Biking includes hills when elevations are known (opt.elev):
    // so the planner prefers biking downhill to a stop and riding the bus up the hill.
    const el = opt.elev, stopEl = (i) => el?.stops?.get(n.stops[i].id);
    const dzTo = (i) => (el && el.from != null && stopEl(i) != null ? stopEl(i) - el.from : null);
    const dzFrom = (i) => (el && el.to != null && stopEl(i) != null ? el.to - stopEl(i) : null);
    const accessSecs = (i, m) => (opt.bike ? bikeHillSecs(m, dzTo(i)) : walkSecs(m));
    const egressSecs = (i, m) => (opt.bike ? bikeHillSecs(m, dzFrom(i)) : walkSecs(m));
    const usable = (i) => !opt.accessible || n.stops[i].acc !== "no"; // wheelchair mode: skip stops marked not accessible
    const access = n.near(from, accessM).filter(([i]) => usable(i)), egress = new Map(n.near(to, accessM).filter(([i]) => usable(i)).map(([i, m]) => [i, egressSecs(i, m)]));
    const tau = [new Float64Array(S).fill(INF)], label = [new Array(S)], best = new Float64Array(S).fill(INF);
    let marked = new Set();
    for (const [i, m] of access) { const a = accessSecs(i, m); tau[0][i] = depart + a; best[i] = tau[0][i]; label[0][i] = { kind: "access", secs: a }; marked.add(i); }
    // Bus trips are compared only with other bus trips: arriving at a stop by bike or on foot (no bus at all) never
    // blocks a bus arrival there, or every bus option could vanish whenever biking/walking the whole way is quicker.
    // (Walk and Bike for the whole trip are offered separately, after the bus trips.)
    const bestRide = new Float64Array(S).fill(INF);
    const targetBest = () => { let b = INF; for (const [i, w] of egress) if (bestRide[i] + w < b) b = bestRide[i] + w; return b; };

    for (let k = 1; k <= MAX_RIDES && marked.size; k++) {
      tau[k] = new Float64Array(S).fill(INF); label[k] = new Array(S);
      const queue = new Map();
      for (const s of marked) for (const [pi, pos] of n.stopPatterns[s]) if (!queue.has(pi) || pos < queue.get(pi)) queue.set(pi, pos);
      const newly = new Set(), cutoff = opt.reachUntil || targetBest(); // reach(): every stop up to a time limit
      // The bus you came on (in the previous round) when you're at stop s: you rode it there, or changed bays in a station.
      const busAt = (s) => { const l = label[k - 1][s]; return l?.kind === "ride" ? l.trip : l?.kind === "walk" && (l.station || l.timed) ? label[k - 1][l.from]?.trip : null; };
      for (const [pi, start] of queue) {
        const p = n.patterns[pi];
        let trip = null, boardPos = -1, boardStop = -1;
        for (let pos = start; pos < p.stops.length; pos++) {
          const s = p.stops[pos]; if (s == null) continue;
          if (trip && usable(s) && !trip.na?.has(pos)) {
            const arr = trip.times[pos];
            if (arr < bestRide[s] && arr < cutoff) {
              tau[k][s] = arr; bestRide[s] = arr; if (arr < best[s]) best[s] = arr; newly.add(s);
              label[k][s] = { kind: "ride", pattern: pi, trip, boardPos, alightPos: pos, from: boardStop };
            }
          }
          // Can we catch an earlier bus here than the one we're on?
          const ready = tau[k - 1][s] + (k > 1 && label[k - 1][s]?.kind === "ride" && !n.timedSelf.has(s) ? TRANSFER_BUFFER : 0);
          if (ready < INF && usable(s) && pos < p.stops.length - 1 && (!trip || ready <= trip.times[pos])) {
            let t = null; // the trip that actually leaves soonest (live delays can reorder buses)
            for (const x of p.trips) { const d = x.times[pos]; if (d >= ready && isFinite(d) && !x.nb?.has(pos) && (!t || d < t.times[pos])) t = x; }
            if (t && t !== trip) { trip = t; boardPos = pos; boardStop = s; }
            // The same next bus, but the bus you're already on also gets here first: stay on it and change here instead.
            // E.g. the 756 runs on to the Downtown Transit Center, so change there to the Route 2 bus rather than catching
            // that same bus earlier while it's still Route 1 (a tight 2-minute connection, and paying again).
            else if (t && t === trip && k > 1 && busAt(s) && busAt(s) === busAt(boardStop)) { boardPos = pos; boardStop = s; }
          }
        }
      }
      // Walk to nearby stops to change buses.
      // One walk between buses, starting where you got off: a stop reached on foot never starts another walk, or short
      // walks could chain into a long one (e.g. five transfer walks joined into a 37-minute walk).
      const offBus = [...newly].filter((s) => label[k][s]?.kind === "ride").map((s) => [s, tau[k][s]]);
      for (const [s, rideArr] of offBus) for (const [j, w, timed, station] of n.footpaths[s]) {
        if (!usable(j) || w > walkSecs(transferM)) continue;
        const arr = rideArr + w;
        if (arr < bestRide[j]) { tau[k][j] = arr; bestRide[j] = arr; if (arr < best[j]) best[j] = arr; label[k][j] = { kind: "walk", from: s, secs: w, timed, station }; newly.add(j); }
      }
      marked = newly;
    }

    if (opt.reachUntil) return { bestRide }; // reach(): earliest bus arrival at every stop
    // Preserve more than just the earliest-arrival stop. Nearby alternatives can save
    // a substantial walk for a small increase in journey time. The preference selector
    // cannot select options that have already been discarded here.
    const results = [];
    for (let k = 1; k < tau.length; k++) {
      // Trips end where you get off the bus (the final walk goes straight from there), never via a walk to another stop.
      const ends = [...egress].filter(([i, w]) => isFinite(tau[k][i]) && isFinite(w) && label[k][i]?.kind === "ride")
        .map(([i, w]) => ({ i, w, arrival: tau[k][i] + w }))
        .sort((a, b) => a.arrival - b.arrival);
      if (!ends.length) continue;
      const fastest = ends[0].arrival;
      // Walking-first must not impose an arrival-time penalty. Keep the closest
      // destination stops even when their bus arrives much later. For fastest,
      // retain the existing bounded window to control candidate count.
      const candidates = opt.preferWalking
        ? ends.sort((a, b) => a.w - b.w || a.arrival - b.arrival).slice(0, 100)
        : ends.filter(e => e.arrival <= fastest + 20 * 60).slice(0, 25);
      for (const e of candidates) {
        const option = reconstruct(n, label, k, e.i, e.w, from, to, depart, opt);
        if (option && isFinite(option.arrive) && option.depart >= depart - 60) results.push(option);
      }
    }
    return results;
  }

  // Walking-first multi-criteria label search. Preserve BOTH time and walking cost at
  // every stop, rather than suppressing later arrivals just because an earlier bus exists.
  // Exact for the enumerated stop/footpath/timetable graph *within the stated horizon*
  // when no safety cap is reached; pedestrian walking times are still estimates.
  function walkingPareto(n, from, to, depart, opt = {}) {
    const horizon = opt.horizon || depart + 3 * 3600; // set by plan() from the fastest trip (see "Least walking, within reason")
    const maxLabels = 180000;           // bound browser memory if source data is pathological
    const maxPerStop = 64;              // bound highly repetitive terminal patterns
    const accessible = i => !opt.accessible || n.stops[i].acc !== "no";
    const egress = n.near(to, ACCESS_M).filter(([i]) => accessible(i));
    const ending = new Map(egress.map(([i,m]) => [i, walkSecs(m)]));
    const perRound = Array.from({length: MAX_RIDES+1}, () => Array.from({length:n.stops.length}, () => []));
    const options = [];
    let nodes = 0, capped = false;
    function put(k, node) {
      if (nodes >= maxLabels) { capped = true; return false; }
      const bag = perRound[k][node.stop];
      // (chg: buses boarded or paid for, so the same trip without an extra route change wins a tie)
      if (bag.some(x => x.ready <= node.ready && x.walk <= node.walk && x.chg <= node.chg)) return false;
      // Keep all non-dominated alternatives. Only cap genuinely excessive labels.
      for (let i=bag.length-1; i>=0; i--) if (node.ready <= bag[i].ready && node.walk <= bag[i].walk && node.chg <= bag[i].chg) bag.splice(i,1);
      if (bag.length >= maxPerStop) {
        capped = true;
        const worst = bag.reduce((a,b) => a.walk>b.walk ? a : b);
        if (worst.walk <= node.walk) return false;
        bag.splice(bag.indexOf(worst),1);
      }
      bag.push(node); nodes++;
      return true;
    }
    for (const [i,m] of n.near(from,ACCESS_M)) if (accessible(i)) {
      const seconds=walkSecs(m);
      put(0,{stop:i,ready:depart+seconds,walk:seconds,chg:0,prev:null,kind:'access',seconds});
    }
    const candidateSet = new Set();
    const addResult = node => {
      const w=ending.get(node.stop);
      if (w === undefined || node.ready+w > horizon) return;
      const total=node.walk+w;
      // Retain the low-walking frontier, even when a journey arrives much later.
      const option=walkingReconstruct(n,node,w,from,to,depart,opt);
      if (!option || !Number.isFinite(option.arrive)) return;
      const key=option.legs.filter(l=>l.kind==='ride').map(l=>l.trip+':'+l.fromStop+':'+l.toStop).join('>');
      if (!candidateSet.has(key)) { candidateSet.add(key); options.push(option); }
    };
    for (let k=1; k<=MAX_RIDES; k++) {
      const prev=perRound[k-1], current=perRound[k];
      // Scan every active boarding label. Enumerating later departures is necessary:
      // a later bus may reduce a subsequent transfer walk substantially.
      for (let s=0;s<prev.length;s++) for (const state of prev[s]) {
        for (const [pi,pos] of n.stopPatterns[s]) {
          const pattern=n.patterns[pi];
          if (pos>=pattern.stops.length-1) continue;
          const earliest=state.ready+(k>1 && state.kind==='ride' && !n.timedSelf.has(s)?TRANSFER_BUFFER:0);
          for (const trip of pattern.trips) {
            const dep=trip.times[pos];
            if (!Number.isFinite(dep) || dep<earliest || dep>horizon || trip.nb?.has(pos)) continue;
            for (let a=pos+1;a<pattern.stops.length;a++) {
              const stop=pattern.stops[a], arr=trip.times[a];
              if (stop==null || !accessible(stop) || !Number.isFinite(arr) || arr<dep || arr>horizon || trip.na?.has(a)) continue;
              const turns = trip.parts && trip.thenRoute && trip.stayAt != null && pos < trip.stayAt && a > trip.stayAt; // becomes another route
              put(k,{stop,ready:arr,walk:state.walk,chg:state.chg+1+(turns?1:0),prev:state,kind:'ride',pattern:pi,trip,b:pos,a});
            }
          }
        }
      }
      // Transfer walking edges: maintain walking cost, time, and provenance.
      // Multi-hop walks are valid but bounded by per-transfer walking distance.
      const queue=[];
      for (const bag of current) for (const x of bag) queue.push(x);
      for (let qi=0;qi<queue.length;qi++) {
        const x=queue[qi];
        if (x.kind!=='ride') continue; // one walk between buses, starting where you got off (no chains of walks)
        if (!current[x.stop].includes(x)) continue; // dominated during expansion
        for (const [j, seconds, timed, station] of n.footpaths[x.stop]) {
          if (!accessible(j) || seconds>walkSecs(TRANSFER_M) || x.ready+seconds>horizon) continue;
          // In-station changes and timed transfers aren't walking (they don't add to walking cost).
          const node={stop:j,ready:x.ready+seconds,walk:x.walk+(station||timed?0:seconds),chg:x.chg,prev:x,kind:'walk',seconds,timed,station};
          if (put(k,node)) queue.push(node);
        }
      }
      for (const [stop] of ending) for (const node of current[stop]) addResult(node);
      if (capped && nodes>=maxLabels) break;
    }
    return { options, capped, labels:nodes, horizonHours:Math.round((horizon-depart)/360)/10 };
  }

  function walkingReconstruct(n, end, egressSecs, from, to, depart, opt={}) {
    const chain=[];
    for (let node=end;node;node=node.prev) chain.push(node);
    chain.reverse();
    if (!chain.length || chain[0].kind!=='access') return null;
    const firstStop=n.stops[chain[0].stop];
    const legs=[{kind:'walk',from,to:firstStop.c,toName:firstStop.name,secs:chain[0].seconds}];
    for (let i=1;i<chain.length;i++) {
      const step=chain[i], prior=chain[i-1];
      if (step.kind==='walk') {
        legs.push({kind:'walk',from:n.stops[prior.stop].c,to:n.stops[step.stop].c,fromName:n.stops[prior.stop].name,toName:n.stops[step.stop].name,secs:step.seconds,
          ...(step.timed?{timed:true}:{}),...(step.station?{station:true}:{})});
        continue;
      }
      const p=n.patterns[step.pattern],r=n.routes[p.route],t=step.trip;
      const leg={kind:'ride',route:p.route,short:r.short_name,color:r.color,text:r.text_color,trip:t.id,
        fromStop:n.stops[prior.stop].id,fromName:n.stops[prior.stop].name,toStop:n.stops[step.stop].id,toName:n.stops[step.stop].name,
        dep:t.times[step.b],arr:t.times[step.a],stopsCount:step.a-step.b,
        path:p.stops.slice(step.b,step.a+1).filter(x=>x!=null).map(x=>n.stops[x].c),
        live:!!t.live,depDelay:t.times[step.b]-t.sched[step.b],arrDelay:t.times[step.a]-t.sched[step.a],
        _p:p,_trip:t,_b:step.b,_a:step.a,_n:n};
      rideDetails(leg,n,p,t,step.b,step.a);
      legs.push(leg);
    }
    legs.push({kind:'walk',from:n.stops[end.stop].c,to,fromName:n.stops[end.stop].name,secs:egressSecs});
    return finalizeLegs(n,legs,from,to,depart,opt);
  }

  function reconstruct(n, label, k, stop, egressSecs, from, to, depart, opt = {}) {
    const legs = [];
    let s = stop;
    while (k >= 0) {
      const lb = label[k][s];
      if (!lb) break;
      if (lb.kind === "access") { legs.unshift({ kind: opt.bike ? "bike" : "walk", from, to: n.stops[s].c, toName: n.stops[s].name, secs: lb.secs }); break; }
      if (lb.kind === "walk") { legs.unshift({ kind: "walk", from: n.stops[lb.from].c, to: n.stops[s].c, fromName: n.stops[lb.from].name, toName: n.stops[s].name, secs: lb.secs,
        ...(lb.timed ? { timed: true } : {}), ...(lb.station ? { station: true } : {}) }); s = lb.from; continue; }
      const p = n.patterns[lb.pattern], r = n.routes[p.route];
      legs.unshift({
        kind: "ride", route: p.route, short: r.short_name, color: r.color, text: r.text_color, trip: lb.trip.id,
        fromStop: n.stops[lb.from].id, fromName: n.stops[lb.from].name, toStop: n.stops[s].id, toName: n.stops[s].name,
        dep: lb.trip.times[lb.boardPos], arr: lb.trip.times[lb.alightPos], stopsCount: lb.alightPos - lb.boardPos,
        path: p.stops.slice(lb.boardPos, lb.alightPos + 1).filter((x) => x != null).map((x) => n.stops[x].c),
        live: !!lb.trip.live, depDelay: lb.trip.times[lb.boardPos] - lb.trip.sched[lb.boardPos], arrDelay: lb.trip.times[lb.alightPos] - lb.trip.sched[lb.alightPos],
        _p: p, _trip: lb.trip, _b: lb.boardPos, _a: lb.alightPos, _n: n, // for the walking clean-up below
      });
      rideDetails(legs[0], n, p, lb.trip, lb.boardPos, lb.alightPos);
      s = lb.from; k--;
    }
    legs.push({ kind: opt.bike ? "bike" : "walk", from: n.stops[stop].c, to, fromName: n.stops[stop].name, secs: egressSecs });
    return finalizeLegs(n,legs,from,to,depart,opt);
  }

  function finalizeLegs(n,legs,from,to,depart,opt={}) {
    shortenWalks(n, legs, from, to, depart, opt);
    mergeEndLegs(legs);
    // Times: walking legs are placed right before / after the rides they connect.
    const firstRide = legs.find((l) => l.kind === "ride");
    let t = firstRide.dep - (legs[0].kind !== "ride" ? legs[0].secs : 0);
    const start = Math.max(depart, t);
    for (const l of legs) {
      if (l.kind === "ride") { t = l.arr; continue; }
      l.start = l === legs[0] ? firstRide.dep - l.secs : t; l.end = l.start + l.secs; t = l.end;
    }
    // A common GTFS block is evidence of a planned vehicle continuation, not proof of
    // an operator-approved through ride. Flag it explicitly as a scheduled possibility.
    let previousRide = null, betweenWalk = false;
    for (const leg of legs) {
      if (leg.kind !== "ride") { if (previousRide && leg.secs > 30) betweenWalk = true; continue; }
      if (previousRide && !betweenWalk) {
        const a = previousRide._trip, b = leg._trip;
        const aEnd = a?.src?.st?.length - 1;
        const sameBlock = !!a?.src?.b && a.src.b === b?.src?.b && a.ymd === b.ymd;
        const terminals = aEnd >= 0 && previousRide._a === aEnd && leg._b === 0 && String(previousRide.toStop) === String(leg.fromStop);
        if (sameBlock && terminals && b.sched[0] - a.sched[aEnd] >= 0 && b.sched[0] - a.sched[aEnd] <= 1800)
          leg.scheduledInterline = { fromRoute: previousRide.short, toRoute: leg.short, stop: leg.fromName };
      }
      previousRide = leg; betweenWalk = false;
    }
    const arrive = legs[legs.length - 1].end;
    const trueWalkingSecs = legs.filter(l => l.kind === "walk").reduce((a,l) => a+l.secs,0);
    return { _walkSecs: trueWalkingSecs, legs: legs.filter((l) => l.kind === "ride" || l.secs > 30), depart: legs[0].kind !== "ride" ? legs[0].start : firstRide.dep, arrive,
      rides: legs.filter((l) => l.kind === "ride").length, leaveBy: start,
      // Buses you board or pay for: a bus that becomes another route on the way counts twice (you tap or pay again).
      changes: legs.filter((l) => l.kind === "ride").length + legs.filter((l) => l.stayOn?.then).length };
  }

  // Least walking for the same buses: board the first bus at whichever of its stops is the shortest walk from
  // the start (if it still leaves after you could get there), and get off the last bus at whichever of its later
  // stops is the shortest walk to the destination.
  function shortenWalks(n, legs, from, to, depart, opt = {}) {
    // Only stops within the usual walking (or biking) range of the start/finish: a long trip -- especially one that
    // continues as another route -- must never "save time" by boarding far down the line after a very long walk.
    const reach = opt.bike ? opt.bikeM || BIKE_ACCESS_M : opt.accessM || ACCESS_M;
    const ok = (sIdx) => sIdx != null && (!opt.accessible || n.stops[sIdx].acc !== "no"); // wheelchair mode: never move to an inaccessible stop
    const rides = legs.filter((l) => l.kind === "ride");
    const first = rides[0], last = rides[rides.length - 1];
    const set = (l, b, a) => {
      l._b = b; l._a = a;
      l.fromStop = n.stops[l._p.stops[b]].id; l.fromName = n.stops[l._p.stops[b]].name; l.dep = l._trip.times[b];
      l.toStop = n.stops[l._p.stops[a]].id; l.toName = n.stops[l._p.stops[a]].name; l.arr = l._trip.times[a];
      l.stopsCount = a - b; l.path = l._p.stops.slice(b, a + 1).filter((x) => x != null).map((x) => n.stops[x].c);
      l.depDelay = l._trip.times[b] - l._trip.sched[b]; l.arrDelay = l._trip.times[a] - l._trip.sched[a];
      rideDetails(l, n, l._p, l._trip, b, a); // direction, shapes and stay-on for the new stops
    };
    const el = opt.elev, stopEl = (sIdx) => el?.stops?.get(n.stops[sIdx].id);
    const firstSecs = (l, sIdx, m) => (l.kind === "bike" ? bikeHillSecs(m, el?.from != null && stopEl(sIdx) != null ? stopEl(sIdx) - el.from : null) : walkSecs(m));
    const lastSecs = (l, sIdx, m) => (l.kind === "bike" ? bikeHillSecs(m, el?.to != null && stopEl(sIdx) != null ? el.to - stopEl(sIdx) : null) : walkSecs(m));
    // Getting on: the stop on this bus that lets you leave LATEST (bus time minus the walk to it), then the shorter
    // walk -- never boarding earlier and riding around a turnaround just to save a few steps.
    if (legs[0].kind !== "ride" && legs[1] === first) {
      let best = first._b, bestW = legs[0].secs, bestLeave = first._trip.times[first._b] - legs[0].secs;
      for (let pos = 0; pos < first._a; pos++) {
        const sIdx = first._p.stops[pos]; if (!ok(sIdx) || meters(from, n.stops[sIdx].c) > reach) continue;
        const w = firstSecs(legs[0], sIdx, meters(from, n.stops[sIdx].c)), leave = first._trip.times[pos] - w;
        if (!isFinite(leave) || leave < depart - 60) continue;
        if (opt.preferWalking
          ? (w < bestW - 1 || (Math.abs(w - bestW) <= 1 && leave > bestLeave))
          : (leave > bestLeave + 30 || (leave >= bestLeave - 30 && w < bestW))) {
          best = pos; bestW = w; bestLeave = leave;
        }
      }
      if (best !== first._b) { set(first, best, first._a); legs[0].to = n.stops[first._p.stops[best]].c; legs[0].toName = first.fromName; legs[0].secs = bestW; }
    }
    const lastWalk = legs[legs.length - 1];
    // Getting off: the stop on this bus that gets you to your destination SOONEST (bus time plus the walk), then the
    // shorter walk -- never riding past a closer stop around a turnaround to save a few steps.
    if (lastWalk.kind !== "ride" && legs[legs.length - 2] === last) {
      let best = last._a, bestW = lastWalk.secs, bestArrive = last._trip.times[last._a] + lastWalk.secs;
      for (let pos = last._b + 1; pos < last._p.stops.length; pos++) {
        const sIdx = last._p.stops[pos]; if (!ok(sIdx) || meters(n.stops[sIdx].c, to) > reach) continue;
        const w = lastSecs(lastWalk, sIdx, meters(n.stops[sIdx].c, to)), arrive = last._trip.times[pos] + w;
        if (!isFinite(arrive)) continue;
        if (opt.preferWalking
          ? (w < bestW - 1 || (Math.abs(w - bestW) <= 1 && arrive < bestArrive))
          : (arrive < bestArrive - 30 || (arrive <= bestArrive + 30 && w < bestW))) {
          best = pos; bestW = w; bestArrive = arrive;
        }
      }
      if (best !== last._a) { set(last, last._b, best); lastWalk.from = n.stops[last._p.stops[best]].c; lastWalk.fromName = last.toName; lastWalk.secs = bestW; }
    }
    // A transfer walk next to a changed ride starts or ends at that ride's new stop.
    for (let i = 1; i < legs.length - 1; i++) if (legs[i].kind === "walk") {
      const before = legs[i - 1], after = legs[i + 1];
      if (before.kind === "ride") { legs[i].from = n.stops[before._p.stops[before._a]].c; legs[i].fromName = before.toName; }
      if (after.kind === "ride") { legs[i].to = n.stops[after._p.stops[after._b]].c; legs[i].toName = after.fromName; }
    }
    for (const l of rides) { l.fromAcc = n.stops[l._p.stops[l._b]].acc; l.toAcc = n.stops[l._p.stops[l._a]].acc; delete l._p; delete l._trip; delete l._b; delete l._a; delete l._n; }
  }

  // Direction sign, GTFS shape(s) and stay-on-board details for a ride, from where the rider boards and gets off.
  // Recomputed whenever the boarding or drop-off stop changes (e.g. a stop the bus passes before AND after a turnaround).
  function rideDetails(l, n, p, trip, b, a) {
    const thru = trip.parts && trip.stayAt != null;
    // Every stop on this ride, with its time (live when available), for the expandable stop list: [name, time, note].
    l.stopList = p.stops.slice(b, a + 1).map((sIdx, k) => [n.stops[sIdx]?.name || "", trip.times[b + k],
      thru && b + k === trip.stayAt && b < trip.stayAt && a > trip.stayAt ? (trip.thenRoute ? "then" : "turn") : null, n.stops[sIdx]?.c || null]); // (and where it is, for the map)
    // An interlined bus boarded after it has become the second route is that route.
    const onRoute = thru && trip.thenRoute && b >= trip.stayAt ? trip.thenRoute : p.route, rr = n.routes[onRoute] || {};
    Object.assign(l, { route: onRoute, short: rr.short_name, color: rr.color, text: rr.text_color });
    const lastName = (k) => n.stops[p.stops[k]]?.name || "";
    l.headsign = (thru && a <= trip.stayAt ? trip.firstHeadsign || lastName(trip.stayAt) : trip.headsign || lastName(p.stops.length - 1));
    l.shapes = !thru ? [trip.src?.p || null]
      : b >= trip.stayAt ? [trip.parts[1].t.src.p || null]      // only the part after the turnaround
      : a <= trip.stayAt ? [trip.parts[0].t.src.p || null]      // only the part before it
      : trip.parts.map((x) => x.t.src.p || null);
    if (thru && b < trip.stayAt && a > trip.stayAt) {
      const sp = n.stops[p.stops[trip.stayAt]], then = trip.thenRoute && n.routes[trip.thenRoute];
      l.stayOn = { name: sp?.name || "", c: sp?.c, firstHeadsign: trip.firstHeadsign || sp?.name || "",
        ...(then ? { then: { route: trip.thenRoute, short: then.short_name, color: then.color, text: then.text_color } } : {}) };
    } else delete l.stayOn;
  }

  // Back-to-back walking (or walking then biking) becomes one leg, straight from the first start to the last end:
  // e.g. a transfer walk to a stop followed by a walk from that stop to the destination.
  function mergeEndLegs(legs) {
    for (let i = legs.length - 1; i > 0; i--) {
      const a = legs[i - 1], b = legs[i];
      if (a.kind === "ride" || b.kind === "ride") continue;
      const bike = a.kind === "bike" || b.kind === "bike", m = meters(a.from, b.to);
      legs.splice(i - 1, 2, { kind: bike ? "bike" : "walk", from: a.from, to: b.to, fromName: a.fromName, toName: b.toName,
        secs: Math.min(a.secs + b.secs, bike ? bikeSecs(m) : walkSecs(m)) });
    }
  }

  // ---------- public: plan a trip ----------
  // Preferences: sort = "fastest" | "walk" (least walking) | "transfers" (fewest); accessible = avoid stops marked
  // not wheelchair accessible. Least walking ranks total walking seconds before all travel-time or transfer costs.
  // This is a walking-first heuristic over feasible RAPTOR candidates, not a globally exact pedestrian-network optimum.
  // Live predictions for every trip and stop (GTFS-realtime through the relay), laid over the timetable before
  // searching, so every leg and every transfer is timed live -- as Google Maps and Transit do. A canceled trip or
  // skipped stop can't be used. Trips without live data keep their timetable times.
  async function applyLive(n) {
    let tus = null;
    try { tus = await L().liveTrips?.(); } catch { tus = null; }
    const now = Date.now() / 1000;
    let liveTrips = 0;
    const liveFor = (t) => { // live times for one timetable trip (or null to keep the timetable)
      const tu = tus?.get(t.id);
      if (!tu) return null;
      if (tu.startDate ? tu.startDate !== t.ymd : Math.abs((t.sched[0] + t.sched[t.sched.length - 1]) / 2 - now) > 12 * 3600) return null;
      if (tu.canceled) return { times: t.sched.map(() => Infinity), live: false };
      let any = false;
      const times = t.sched.map((sec, i) => { const r = L().applyRealtime(tu, t.src, i, sec, t.midnight); if (!r) return Infinity; if (r.live) any = true; return r.epoch; });
      return { times, live: any };
    };
    // Times can never go backward along a trip (a bus can't reach a stop before the previous one). Live delays can
    // otherwise produce impossible trips, e.g. a late bus "arriving" 64 stops later 5 minutes after boarding.
    // A skipped stop (a detour) stays unusable -- Infinity: no getting on or off there -- but must not make the rest of the
    // trip unusable too: only real times are compared, so the stops after it keep their own times.
    const forward = (times) => { let last = -Infinity;
      for (let i = 0; i < times.length; i++) { if (!isFinite(times[i])) continue; if (times[i] < last) times[i] = last; last = times[i]; }
      return times; };
    for (const p of n.patterns) for (const t of p.trips) if (t.parts) { // through trip: its two halves
      const A = t.parts[0], B = t.parts[1];
      const a = liveFor(A.t) || { times: A.t.sched, live: false };
      let b = liveFor(B.t);
      if (!b) {
        // No live prediction for the second half: it's the same bus, so a late arrival at the turnaround makes it leave
        // late too (less whatever layover absorbs the delay).
        const late = Math.max(0, (a.times[A.n] ?? A.t.sched[A.n]) - B.t.sched[0]);
        b = { times: B.t.sched.map((x) => x + late), live: false };
      }
      t.times = forward([...a.times.slice(0, A.n), ...b.times]); t.live = a.live || b.live;
    }
    for (const p of n.patterns) for (const t of p.trips) {
      if (t.parts) continue;
      t.times = t.sched.slice(); t.live = false;
      const tu = tus?.get(t.id);
      if (!tu) continue;
      if (tu.startDate ? tu.startDate !== t.ymd : Math.abs((t.sched[0] + t.sched[t.sched.length - 1]) / 2 - now) > 12 * 3600) continue; // that day's run only
      if (tu.canceled) { t.times = t.times.map(() => Infinity); continue; }
      let any = false;
      t.times = t.sched.map((sec, i) => { const r = L().applyRealtime(tu, t.src, i, sec, t.midnight); if (!r) return Infinity; if (r.live) any = true; return r.epoch; });
      forward(t.times);
      t.live = any; if (any) liveTrips++;
    }
    return { feed: !!tus, trips: liveTrips };
  }
  async function plan({ from, to, depart, arriveBy, prefs = {}, dayOffset = 0, elev = null }) {
    const n = await network(dayOffset);
    const live = dayOffset === 0 ? await applyLive(n) : (n.patterns.forEach((p) => p.trips.forEach((t) => { t.times = t.sched.slice(); t.live = false; })), { feed: false, trips: 0 });
    // (applyLive handles through trips too: each half gets its own trip's live times.)
    // elev (bike mode): { from, to: meters above sea level, stops: Map(stop id -> meters) }, looked up by the page.
    const opt = { accessible: !!prefs.accessible, bike: !!prefs.bike, preferWalking: prefs.sort === "walk", elev: prefs.bike ? elev || null : null };
    // Bike and bus: also search with a short bike ride to and from the bus (about 5 minutes), so the bus does the long
    // part of the trip whenever that works about as well (see "less biking" below).
    const runs = opt.bike ? [opt, { ...opt, bikeM: BIKE_SHORT_M }] : [opt];
    let result, searchAudit = null;
    if (prefs.sort === "walk" && !prefs.bike && !arriveBy) {
      // Least walking, within reason: first find the fastest trips, then search for lower-walking trips that arrive no
      // more than WALK_PREF_EXTRA later (half the fastest trip's length, between 20 and 45 minutes). Without this bound,
      // saving a few minutes of walking could mean a trip hours later.
      const fast = [], seen = new Set();
      collect(n, from, to, depart, { ...opt, preferWalking: false }, fast, seen);
      const fastest = fast.reduce((m, o) => Math.min(m, o.arrive), Infinity);
      const extra = isFinite(fastest) ? Math.min(45 * 60, Math.max(20 * 60, (fastest - depart) * 0.5)) : 3 * 3600;
      const horizon = isFinite(fastest) ? fastest + extra : depart + 3 * 3600;
      searchAudit = walkingPareto(n, from, to, depart, { ...opt, horizon });
      const pool = [...searchAudit.options, ...fast].filter((o) => o.arrive <= horizon);
      result = finish(pool, from, to);
    } else if (arriveBy) result = planArriveBy(n, from, to, arriveBy, runs);
    else {
      const options = [], seen = new Set();
      for (const o of runs) collect(n, from, to, depart, o, options, seen);
      result = finish(options, from, to);
    }
    // Bus trips slower than simply walking the whole way are dropped (as Google Maps and OpenTripPlanner do): e.g. riding
    // a bus out to the end of the line and back late at night. If none are left, the page shows the walk instead.
    if (!prefs.bike) {
      const walkAll = walkSecs(meters(from, to)), before = result.options.length;
      // Compared by how long the trip itself takes, door to door (o.depart is when you'd leave for that bus), not counting
      // the wait before it: so later and earlier departures can always be browsed, and the page's "Faster than the
      // bus" label agrees with this.
      result.options = result.options.filter((o) => o.arrive - o.depart < walkAll);
      if (before && !result.options.length) result.walkFaster = true;
    }
    // Bike and bus: of two trips that get there about the same time, the one with much less biking wins: e.g. a 2 km
    // ride to a bus, versus a 2-minute ride to a bus that arrives 3 minutes later. (Whether the bus beats biking the
    // whole way is judged by the page, with the real bike route's time.)
    if (prefs.bike) {
      result.options = result.options.filter((o) => !result.options.some((x) => x !== o && x.rides <= o.rides &&
        x.arrive <= o.arrive + 6 * 60 && x.depart >= o.depart - 10 * 60 && bikeTotal(x) <= bikeTotal(o) - 4 * 60));
    }
    // Then drop trips with an extra bus that isn't worth it (judged only against trips that are still on offer).
    result.options = result.options.filter((o) => !notWorthIt(o, result.options));
    // And trips that only add waiting: another trip leaves later (or at the same time), gets there no later, with no
    // more buses and at most 5 more minutes of walking -- e.g. the same two routes with a longer wait between them, or
    // an earlier first bus that just waits longer for the same connection. Only the trip with the least waiting shows.
    result.options = result.options.filter((o) => !result.options.some((x) => x !== o && x.rides <= o.rides &&
      x.depart >= o.depart && x.arrive <= o.arrive && (x.depart > o.depart || x.arrive < o.arrive) && effort(x) <= effort(o) + 300));
    // Fastest: a trip that leaves at the same time (or earlier) but gets there 5+ minutes later is left out, unless
    // it saves at least 10 minutes of walking -- e.g. the same first bus, then a slower connection with a shorter
    // walk at the end. (Least walking keeps those: that's what it's for.)
    if (prefs.sort !== "walk") result.options = result.options.filter((o) => !result.options.some((x) => x !== o && x.rides <= o.rides &&
      (arriveBy ? x.arrive <= o.arrive + 60 && x.depart >= o.depart + 300 : x.depart >= o.depart - 60 && x.arrive <= o.arrive - 300) && effort(x) <= effort(o) + 600));
    // And trips hours away from the others (a 5:30 PM search shouldn't offer an 8:29 PM bus beside a 6:11 PM one).
    // "Later trips" / "Earlier trips" still reach them.
    if (result.options.length > 1) {
      const FAR = 60 * 60;
      if (arriveBy) { const last = Math.max(...result.options.map((o) => o.arrive)); result.options = result.options.filter((o) => o.arrive >= last - FAR); }
      else { const first = Math.min(...result.options.map((o) => o.depart)); result.options = result.options.filter((o) => o.depart <= first + FAR); }
    }
    // Hurry ("Leave now" only): a bus you'd miss by a minute or two at the usual walking pace, if a brisk walk to the
    // first stop makes it and it gets there sooner than every trip above. The page marks it "Hurry: leave now".
    // Not for wheelchair or bike trips, or Least walking.
    if (prefs.hurry && !arriveBy && !prefs.bike && !prefs.accessible && prefs.sort !== "walk") {
      const early = [], seen = new Set();
      collect(n, from, to, depart - HURRY_SECS, { ...opt, preferWalking: false }, early, seen);
      const soonest = Math.min(...result.options.map((o) => o.arrive));
      const pick = finish(early, from, to).options.filter((o) => {
        const w = o.legs[0], ride = o.legs[1];
        if (o.depart >= depart || w?.kind !== "walk" || ride?.kind !== "ride") return false;
        const left = ride.dep - depart; // seconds from now until that bus leaves
        return left >= 60 && left >= w.secs * HURRY_PACE && o.arrive < soonest && o.arrive - depart < walkSecs(meters(from, to)); // (and quicker than walking the whole way)
      }).sort((a, b) => a.arrive - b.arrive)[0];
      if (pick) {
        const w = pick.legs[0];
        pick.legs[0] = { ...w, secs: pick.legs[1].dep - depart, usualSecs: w.secs, hurry: true };
        pick.hurry = true; pick.depart = depart;
        result.options.unshift(pick);
      }
    }
    // No bus trips left on this day: find the next day with service for this trip, and its first departure, so the
    // page can say so plainly ("Buses run again tomorrow (Monday) from 5:42 AM") instead of mixing days.
    let next = null;
    if (!result.options.length && !arriveBy && !result.walkFaster) {
      for (let k = 1; k <= 7 && !next; k++) { // up to a week after the chosen day
        const o2 = dayOffset + k, n2 = await network(o2), d2 = dayAt(o2);
        n2.patterns.forEach((p) => p.trips.forEach((t) => { t.times = t.sched.slice(); t.live = false; }));
        const found = [], seen = new Set();
        collect(n2, from, to, d2.midnight + 3 * 3600, { ...opt, preferWalking: false }, found, seen);
        const first = found.filter((x) => x.depart >= d2.midnight + 3 * 3600).sort((a, b) => a.depart - b.depart)[0];
        if (first) next = { dayOffset: o2, ymd: d2.ymd, depart: first.depart };
      }
    }
    return { ...result, options: sortByPref(result.options, prefs.sort), prefs, live, next,
      searchAudit: searchAudit && { mode:'walking-pareto', capped:searchAudit.capped, labels:searchAudit.labels, horizonHours:searchAudit.horizonHours, walkingModel:'straight-line × 1.3' } };
  }
  const walkTotal = (o) => o._walkSecs ?? o.legs.filter((l) => l.kind === "walk").reduce((a, l) => a + l.secs, 0);
  const bikeTotal = (o) => o.legs.filter((l) => l.kind === "bike").reduce((a, l) => a + l.secs, 0);
  // Time spent getting around under your own steam (walking, or biking in Bike and bus): compared between trips.
  const effort = (o) => walkTotal(o) + bikeTotal(o);
  const chg = (o) => o.changes ?? o.rides;
  function sortByPref(options, sort) {
    const by = { fastest: (a, b) => a.arrive - b.arrive || a.rides - b.rides || chg(a) - chg(b) || effort(a) - effort(b),
      walk: (a, b) => effort(a) - effort(b) || a.arrive - b.arrive || a.rides - b.rides || chg(a) - chg(b),
      transfers: (a, b) => a.rides - b.rides || chg(a) - chg(b) || a.arrive - b.arrive || effort(a) - effort(b) }[sort] || ((a, b) => a.arrive - b.arrive || a.rides - b.rides || chg(a) - chg(b));
    // The same buses at the same times, just getting off at a different stop: show it once (the one with less walking).
    const seen = new Map();
    for (const o of options.filter(sensibleBusSequence)) {
      // (by route, stops and time -- a bus that runs through to another route can appear under two trip ids)
      const k = o.legs.filter((l) => l.kind === "ride").map((l) => `${l.route}:${l.fromStop}:${l.toStop}:${Math.round((l.dep ?? 0) / 60)}`).join(">") + "@" + Math.round(o.depart / 60);
      const was = seen.get(k); if (!was || effort(o) < effort(was)) seen.set(k, o);
    }
    return [...seen.values()].sort(by).slice(0, 4).map((o) => ({ ...o, walkSecs: walkTotal(o), bikeSecs: bikeTotal(o) }));
  }
  function collect(n, from, to, depart, opt, options, seen) {
    // Search from the requested time, then again just after each option's first bus, to offer later choices too.
    let t = depart;
    for (let round = 0; round < 3; round++) {
      const found = raptor(n, from, to, t, opt);
      if (!found.length) break;
      for (const o of found) {
        const key = o.legs.filter((l) => l.kind === "ride").map((l) => `${l.trip}:${l.fromStop}:${l.toStop}`).join(">");
        if (!seen.has(key)) { seen.add(key); options.push(o); }
      }
      t = Math.min(...found.map((o) => o.legs.find((l) => l.kind === "ride").dep)) + 60;
    }
  }
  // Never recommend getting off one bus and boarding the SAME route again as a
  // connection. In particular, outbound-to-inbound backtracking is confusing and
  // unnecessary for a public trip planner. A through ride is represented by one leg.
  function sensibleBusSequence(option) {
    const rides = (option.legs || []).filter(l => l.kind === "ride");
    for (let i = 1; i < rides.length; i++) {
      if (String(rides[i - 1].route) === String(rides[i].route)) return false;
    }
    return true;
  }
  // A trip with more buses isn't worth it when one with fewer buses, around the same time, gets there nearly as soon:
  // it leaves no more than 10 minutes earlier, arrives no more than FEWER_BUSES_MIN later, and walks no more than
  // FEWER_BUSES_MIN longer. (E.g. two buses, a 1-minute ride then a transfer, arriving at 7:42 for $4 -- versus one bus
  // arriving at 7:50 for $2: riders, and Google Maps, take the one bus.)
  const m = FEWER_BUSES_MIN * 60;
  const notWorthIt = (o, all) => all.some((x) => x !== o && x.rides < o.rides && x.arrive <= o.arrive + m && x.depart >= o.depart - 600 && effort(x) <= effort(o) + m);
  function finish(options, from, to) {
    options = options.filter(sensibleBusSequence);
    // Drop options another option beats: leaving no earlier, arriving no later, with no more buses and no more walking.
    let keep = options.filter((o) => !options.some((x) => x !== o && x.depart >= o.depart && x.arrive <= o.arrive && x.rides <= o.rides && chg(x) <= chg(o) && effort(x) <= effort(o) &&
      (x.depart > o.depart || x.arrive < o.arrive || x.rides < o.rides || chg(x) < chg(o) || effort(x) < effort(o))));
    const direct = meters(from, to);
    const walkOnly = direct <= DIRECT_WALK_M ? { walkOnly: true, secs: walkSecs(direct), meters: Math.round(direct * DETOUR) } : null;
    return { options: keep, walkOnly };
  }

  // Arrive by: search forward from 3 hours before the target, collecting trips that get there in time,
  // then offer the ones that leave latest (so riders don't wait around).
  function planArriveBy(n, from, to, arriveBy, runs = [{}]) {
    const options = [], seen = new Set();
    for (const opt of runs) arriveByRun(n, from, to, arriveBy, opt, options, seen);
    const validOptions = options.filter(sensibleBusSequence);
    let keep = validOptions.filter((o) => !validOptions.some((x) => x !== o && x.depart >= o.depart && x.rides <= o.rides && effort(x) <= effort(o) && (x.depart > o.depart || x.rides < o.rides || effort(x) < effort(o))));
    keep.sort((a, b) => b.depart - a.depart || a.rides - b.rides);
    const direct = meters(from, to);
    return { options: keep, walkOnly: direct <= DIRECT_WALK_M ? { walkOnly: true, secs: walkSecs(direct), meters: Math.round(direct * DETOUR) } : null, arriveBy };
  }
  function arriveByRun(n, from, to, arriveBy, opt, options, seen) {
    let t = arriveBy - 3 * 3600;
    for (let round = 0; round < 12; round++) {
      const found = raptor(n, from, to, t, opt);
      if (!found.length) break;
      let anyInTime = false;
      for (const o of found) {
        if (o.arrive > arriveBy) continue;
        anyInTime = true;
        const key = o.legs.filter((l) => l.kind === "ride").map((l) => `${l.trip}:${l.fromStop}:${l.toStop}`).join(">");
        if (!seen.has(key)) { seen.add(key); options.push(o); }
      }
      const nextT = Math.min(...found.map((o) => o.legs.find((l) => l.kind === "ride").dep)) + 60;
      if (!anyInTime && Math.min(...found.map((o) => o.arrive)) > arriveBy) break;
      t = nextT;
    }
  }

  // Check the first bus of a trip against Swiftly's live predictions for its boarding stop.
  async function liveFirstBus(option) {
    const ride = option.legs.find((l) => l.kind === "ride");
    try {
      const r = await L().arrivals({ stop: ride.fromStop, only: [ride.route] });
      const hit = (r.arrivals[ride.fromStop] || []).find((a) => a.trip === ride.trip);
      if (hit && hit.live) return { live: true, dep: hit.time, delay: hit.time - ride.dep };
      return { live: false, feed: r.live };
    } catch { return { live: false, feed: false }; }
  }

  // ---------- public: everywhere reachable (the "Travel time" map) ----------
  // From one place at one time, the earliest arrival BY BUS at every stop within maxSecs (same engine, transfers and
  // GTFS calendar as the trip planner: only the chosen day's service), plus the speeds for finishing on foot or by bike.
  // The page turns this into 30/45/60-minute areas: min(direct walk/bike, bus to a stop + walk/bike from it).
  // windowSecs > 0: "time your trip" -- each stop's best travel time among departures every 5 minutes from depart to
  // depart + windowSecs (as if you leave just in time for a bus), instead of counting the wait from exactly depart.
  async function reach({ from, depart, dayOffset = 0, mode = "walk", maxSecs = 3600, accessible = false, windowSecs = 0 }) {
    const n = await network(dayOffset);
    if (dayOffset === 0) await applyLive(n); else n.patterns.forEach((p) => p.trips.forEach((t) => { t.times = t.sched.slice(); t.live = false; }));
    const bike = mode === "bike", best = new Float64Array(n.stops.length).fill(Infinity);
    for (let d = depart; d <= depart + windowSecs; d += 300) {
      const { bestRide } = raptor(n, from, from, d, { bike, accessible, reachUntil: d + maxSecs });
      for (let i = 0; i < n.stops.length; i++) if (bestRide[i] - d < best[i]) best[i] = bestRide[i] - d;
    }
    const stops = [];
    for (let i = 0; i < n.stops.length; i++) if (best[i] <= maxSecs) stops.push([n.stops[i].c[0], n.stops[i].c[1], Math.round(best[i])]);
    // Speeds over the ground in meters per second (streets aren't straight lines), and a minute to lock or load a bike.
    return { stops, mps: (bike ? BIKE_MPS : WALK_MPS) / DETOUR, startSecs: bike ? 60 : 0, maxSecs, bike };
  }
  // One bus's trip today: every stop with its time there (live when the bus is reporting), for "Follow this bus".
  async function tripStops(tripId) {
    const n = await network(0); await applyLive(n);
    const id = String(tripId);
    // (A trip can be listed twice -- yesterday's late-night copy and today's -- and inside a through trip: an exact
    // match wins, then the copy running closest to now.)
    const now = Date.now() / 1000, gap = (t) => { const ts = t.times.filter(isFinite); return now < ts[0] ? ts[0] - now : now > ts[ts.length - 1] ? now - ts[ts.length - 1] : 0; };
    let hit = null, best = Infinity;
    for (const p of n.patterns) for (const t of p.trips) {
      const exact = String(t.id) === id;
      if (!exact && !String(t.id).split("+").includes(id)) continue;
      const score = gap(t) + (exact ? 0 : 60);
      if (score < best) { best = score; hit = { p, t }; }
    }
    if (!hit) return null;
    return hit.p.stops.map((s, i) => (s == null || !isFinite(hit.t.times[i]) ? null : { id: n.stops[s].id, name: n.stops[s].name, c: n.stops[s].c, time: hit.t.times[i], live: !!hit.t.live }))
      .filter(Boolean);
  }
  globalThis.GMTPlanner = { plan, reach, liveFirstBus, dayAt, tripStops, settings: { WALK_MPS, ACCESS_M, TRANSFER_M, TRANSFER_BUFFER, MAX_RIDES } };
})();
