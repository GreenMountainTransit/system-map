// Route lines drawn side by side where routes share a street (like a printed transit map), instead of piled on top
// of each other. Used by build-data.mjs; it writes the result to public/data/route-lines.json.
//
// How it works, in short:
//  1. Every route shape is walked in small steps. Each step snaps to a shared point if another shape already passed
//     within a few meters, so routes on the same street end up on the same chain of points (one center line).
//  2. Each piece of street remembers which routes use it, and in which direction.
//  3. Pieces used by the same set of routes are joined into stretches ("corridors"), each with a fixed order of routes,
//     so a route keeps the same place in the bundle all along a street.
//  4. Each route gets its own line per stretch, with its place in the bundle. The map works out the actual sideways
//     shift from the routes that are showing, so a route shown alone runs down the middle of the street.
//
// To test it on its own:  node scripts/route-lines.mjs public/data/routes.geojson public/data/routes.json

const SNAP_M = 11;   // shapes closer than this (meters) count as the same street
const STEP_M = 7;    // walking step along each shape (meters)
const LAT0 = 44.5, KX = Math.cos((LAT0 * Math.PI) / 180) * 111320, KY = 110574; // meters per degree around Burlington

export function buildRouteLines(lineFeatures, rankOf) {
  // ---- 1. shared points ----
  const nodes = []; // { x, y, sx, sy, n }
  const grid = new Map(); // spatial hash for snapping
  const cellOf = (x, y) => `${Math.floor(x / SNAP_M)},${Math.floor(y / SNAP_M)}`;
  const snap = (x, y) => {
    const cx = Math.floor(x / SNAP_M), cy = Math.floor(y / SNAP_M);
    let best = -1, bd = SNAP_M * SNAP_M;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const id of grid.get(`${cx + i},${cy + j}`) || []) {
      const d = (nodes[id].x - x) ** 2 + (nodes[id].y - y) ** 2; if (d < bd) { bd = d; best = id; }
    }
    if (best < 0) { best = nodes.length; nodes.push({ x, y, sx: 0, sy: 0, n: 0 }); const k = cellOf(x, y); (grid.get(k) || grid.set(k, []).get(k)).push(best); }
    const nd = nodes[best]; nd.sx += x; nd.sy += y; nd.n++;
    return best;
  };
  const adj = new Map(); // node -> Set(node)
  const link = (a, b) => { (adj.get(a) || adj.set(a, new Set()).get(a)).add(b); (adj.get(b) || adj.set(b, new Set()).get(b)).add(a); };
  const edges = new Map(); // "a|b" (a<b) -> Map(route -> bits: 1 = a->b, 2 = b->a)
  const props = new Map(); // route -> properties
  const use = (r, a, b) => {
    if (a === b) return;
    const k = a < b ? `${a}|${b}` : `${b}|${a}`, bit = a < b ? 1 : 2;
    const m = edges.get(k) || edges.set(k, new Map()).get(k);
    m.set(r, (m.get(r) || 0) | bit); link(a, b);
  };
  // Routes in their bundle order, so the first ones laid down set the shared center lines.
  const feats = [...lineFeatures].filter((f) => f.geometry?.coordinates?.length > 1).sort((a, b) => rankOf(a.properties.route_id) - rankOf(b.properties.route_id));
  const paths = []; // [route, [node ids in the order the bus goes]]
  for (const f of feats) {
    const r = f.properties.route_id;
    if (!props.has(r)) { const { shape_id, also, ...p } = f.properties; props.set(r, p); }
    const pts = f.geometry.coordinates.map(([lo, la]) => [lo * KX, la * KY]);
    const path = []; paths.push([r, path]);
    let prev = -1;
    for (let i = 0; i < pts.length; i++) {
      const [x1, y1] = pts[i], [x0, y0] = i ? pts[i - 1] : pts[i];
      const len = Math.hypot(x1 - x0, y1 - y0), steps = Math.max(1, Math.ceil(len / STEP_M));
      for (let s = i ? 1 : 0; s <= steps; s++) {
        const t = s / steps, id = snap(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t);
        if (id === prev) continue;
        if (prev >= 0) {
          // Jumped over a point that's already shared with these two? Go through it, so the street stays one chain.
          const via = [...(adj.get(prev) || [])].find((w) => w !== id && adj.get(w)?.has(id));
          if (via !== undefined) { use(r, prev, via); use(r, via, id); path.push(via); } else use(r, prev, id);
        }
        path.push(id); prev = id;
      }
    }
  }
  const pos = (id) => { const n = nodes[id]; return [n.sx / n.n / KX, n.sy / n.n / KY]; };

  const ek = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const len = (a, b) => Math.hypot(nodes[a].sx / nodes[a].n - nodes[b].sx / nodes[b].n, nodes[a].sy / nodes[a].n - nodes[b].sy / nodes[b].n);

  // ---- 3. stretches with the same routes, each with one direction that counts as "forward" ----
  // (A route's place in a bundle is measured from that direction, so all the routes on a stretch agree which side is which.)
  const keyOf = (m) => [...m.keys()].sort((a, b) => rankOf(a) - rankOf(b)).join(",");
  const setKey = new Map([...edges].map(([k, m]) => [k, keyOf(m)]));
  const byNode = new Map();
  for (const k of edges.keys()) for (const id of k.split("|").map(Number)) (byNode.get(id) || byNode.set(id, []).get(id)).push(k);
  const fwdOf = new Map(); // edge -> [from, to] along its stretch
  const other = (k, id) => { const [a, b] = k.split("|").map(Number); return a === id ? b : a; };
  const nextOf = (id, k) => { const same = (byNode.get(id) || []).filter((x) => setKey.get(x) === setKey.get(k)); return same.length === 2 ? same.find((x) => x !== k && !fwdOf.has(x)) || null : null; };
  for (const start of edges.keys()) {
    if (fwdOf.has(start)) continue;
    const [a0, b0] = start.split("|").map(Number); fwdOf.set(start, [a0, b0]);
    for (let end = b0, k = start, nk; (nk = nextOf(end, k)); k = nk) { const to = other(nk, end); fwdOf.set(nk, [end, to]); end = to; }
    for (let end = a0, k = start, nk; (nk = nextOf(end, k)); k = nk) { const to = other(nk, end); fwdOf.set(nk, [to, end]); end = to; }
  }

  // ---- 4. each route's own path, cut where the routes it shares the street with change ----
  const out = [], seen = new Set(), SHORT_M = 90;
  for (const [r, path] of paths) {
    const steps = [];
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i], k = ek(a, b), f = fwdOf.get(k); if (!f) continue;
      steps.push({ a, b, rs: setKey.get(k), sg: f[0] === a ? 1 : -1, m: len(a, b) });
    }
    // Runs of the same routes; a short run between two that match (a spot where shapes wobble apart, or a quick
    // side street) takes its neighbors' routes and side, so the line doesn't jog in and out of the bundle.
    const runs = [];
    for (const st of steps) { const last = runs[runs.length - 1]; if (last && last.rs === st.rs && last.sg === st.sg) { last.steps.push(st); last.m += st.m; } else runs.push({ rs: st.rs, sg: st.sg, steps: [st], m: st.m }); }
    for (let i = 1; i < runs.length - 1; i++) if (runs[i].m < SHORT_M && runs[i - 1].rs === runs[i + 1].rs && runs[i - 1].sg === runs[i + 1].sg && runs[i - 1].rs.split(",").includes(r)) {
      runs[i].rs = runs[i - 1].rs; runs[i].sg = runs[i - 1].sg;
    }
    const merged = [];
    for (const run of runs) { const last = merged[merged.length - 1]; if (last && last.rs === run.rs && last.sg === run.sg) { last.steps.push(...run.steps); } else merged.push({ ...run, steps: [...run.steps] }); }
    for (const run of merged) {
      const ids = [run.steps[0].a, ...run.steps.map((x) => x.b)], key = `${r}:${run.rs}:${run.sg}:${ids.join(",")}`;
      if (seen.has(key)) continue; seen.add(key); // (the same stretch from another version of the route)
      out.push(feature({ ...props.get(r), rs: run.rs, sg: run.sg }, simplify(ids.map(pos))));
    }
  }
  return { type: "FeatureCollection", features: out };
}

const feature = (properties, coordinates) => ({ type: "Feature", properties, geometry: { type: "LineString", coordinates: coordinates.map(([x, y]) => [+x.toFixed(5), +y.toFixed(5)]) } });

// Drop points that sit on a straight line (within about 1.5 m), to keep the file small.
function simplify(pts, tol = 1.5) {
  if (pts.length < 3) return pts;
  const m = pts.map(([lo, la]) => [lo * KX, la * KY]), keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop(); let best = -1, bd = tol;
    const [ax, ay] = m[i], [bx, by] = m[j], L = Math.hypot(bx - ax, by - ay) || 1;
    for (let k = i + 1; k < j; k++) { const d = Math.abs((bx - ax) * (ay - m[k][1]) - (ax - m[k][0]) * (by - ay)) / L; if (d > bd) { bd = d; best = k; } }
    if (best > 0) { keep[best] = 1; stack.push([i, best], [best, j]); }
  }
  return pts.filter((_, k) => keep[k]);
}

// Bundle order: local routes first, then the rest, by route number (so a route keeps the same side of a bundle).
export function rankFrom(routesList, groupOrder = ["local", "express", "sunday", "shopping", "neighborhood"]) {
  const num = (s) => { const n = parseInt(s, 10); return Number.isFinite(n) ? n : 999; };
  const sorted = [...routesList].sort((a, b) => (groupOrder.indexOf(a.group) + 1 || 99) - (groupOrder.indexOf(b.group) + 1 || 99) || num(a.short_name) - num(b.short_name) || String(a.short_name).localeCompare(String(b.short_name)));
  const rank = new Map(sorted.map((r, i) => [String(r.route_id), i]));
  return (id) => rank.get(String(id)) ?? 999;
}

// Run on its own (for testing): node scripts/route-lines.mjs <routes.geojson> <routes.json> [out.json]
if (import.meta.url === `file://${process.argv[1]}`) {
  const fs = await import("node:fs");
  const [linesFile, metaFile, outFile] = process.argv.slice(2);
  const lines = JSON.parse(fs.readFileSync(linesFile, "utf8")), meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
  const t0 = Date.now(), res = buildRouteLines(lines.features, rankFrom(meta.routes));
  const json = JSON.stringify(res);
  if (outFile) fs.writeFileSync(outFile, json);
  const shared = res.features.filter((f) => f.properties.rs.includes(",")).length;
  console.log(`${res.features.length} lines (${shared} on shared streets), ${(json.length / 1024).toFixed(0)} KB, ${Date.now() - t0} ms`);
}
