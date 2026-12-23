// Downloads the basemap picture for the embed start card (public/embed-card.html): one Mapbox Static Images request
// per build, for the same center and zoom as the route picture (public/data/preview.json, written by build-data.mjs),
// saved as public/data/preview-map.jpg. Visitors never call Mapbox for it.
//
// Run by the publish workflow, after the data build:  node scripts/preview-basemap.mjs
// Needs MAPBOX_TOKEN. If anything goes wrong it only warns: the card then shows the routes on a plain background.
import fs from "node:fs";

// GMT's own map style (Mapbox Studio, "gmtplanning" account), the same as the map's Map button, so the card matches.
// If it ever fails, try "mapbox/light-v11" (a quiet gray Mapbox map) here instead.
const STYLE = "gmtplanning/cvx0x5p1ugeq7he007su1y223";
const OUT = "public/data";
const warn = (m) => { console.log(`::warning::Start card basemap: ${m} The card will show the routes on a plain background.`); process.exit(0); };

try {
  const token = process.env.MAPBOX_TOKEN;
  if (!token) warn("no MAPBOX_TOKEN.");
  const view = JSON.parse(fs.readFileSync(`${OUT}/preview.json`, "utf8"));
  const [lon, lat] = view.center;
  const url = `https://api.mapbox.com/styles/v1/${STYLE}/static/${lon},${lat},${view.zoom}/${view.size}x${view.size}.jpeg`
    + `?attribution=false&logo=false&access_token=${encodeURIComponent(token)}`; // credit is shown on the card itself
  // The token only works from the map's own site, so say that's where the request is for.
  const [owner, repo] = (process.env.GITHUB_REPOSITORY || "greenmountaintransit/system-map").split("/");
  const res = await fetch(url, { headers: { Referer: `https://${owner.toLowerCase()}.github.io/${repo}/` } });
  if (!res.ok) warn(`Mapbox answered ${res.status} ${res.statusText}.`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 10000) warn("the picture came back empty.");
  fs.writeFileSync(`${OUT}/preview-map.jpg`, buf);
  console.log(`Start card basemap saved (${Math.round(buf.length / 1024)} KB).`);
} catch (e) {
  warn(e.message);
}
