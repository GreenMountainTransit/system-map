# GMT System Map

Green Mountain Transit's live system map and trip planner: routes, stops, live buses, departures, detours and
alerts, a trip planner, and frequency and travel-time maps.

- **Live site:** https://greenmountaintransit.github.io/system-map/
- **One route only:** add `?route=2` (any route number) to the address.
- **On ridegmt.com:** the code in `embed/ridegmt-embed-with-backup.html`, pasted into a CivicPlus **Custom HTML** widget.

## How it works

```
GMT's GTFS (Trillium) ──► GitHub Actions, every night ──► public/data ──► GitHub Pages (the website)
Swiftly (live buses) ───► Cloudflare Worker "relay" ────────────────────► the map, every 15 seconds
Mapbox ─────────────────► the basemap and address search
```

- **Schedules** rebuild automatically every night at 4:15 AM, and again whenever a file in this repo changes.
  If a build fails, the current site stays up and GitHub opens an issue titled **"Map update failed"**.
- **Live data** goes through the relay (`src/worker.js`, deployed in Cloudflare). It keeps the Swiftly key private
  and makes one Swiftly request for everyone, however many people are using the map.
- **The ridegmt.com embed** shows a start card first. The map, live data and Mapbox only load once a visitor taps
  **Open live map**. If the map doesn't load within 5 seconds, the embed switches to Swiftly's map on
  its own.

## Everyday edits (no coding)

Edit files on GitHub (open the file, click the pencil, then **Commit changes**). The site updates by itself in about 3
minutes. Check progress under the **Actions** tab.

| To change | Edit | Notes |
|---|---|---|
| Route descriptions, route names, route-list lines, route groups | `route-info.json` | Step-by-step instructions are inside the file. Keep the quotes and commas. |
| Gas price and driving-cost figures (trip planner) | `route-info.json` → `trip_costs` | Update `gas_price` and `gas_price_as_of` every few months. |
| Fares (trip planner) | `route-info.json` → `trip_costs` | `bus_fare`, `bus_fare_daily_cap`, `bus_fare_monthly_cap`, `bus_fare_discounted`. |
| Stop amenities | `amenities.csv` | Columns: `stop_id, shelter, seating, schedule_box, ada_pad`, each `yes`, `no` or blank. Blank shows as "Not known" on the stop's amenity table. |
| One stop's amenities, without editing the CSV | `route-info.json` → `amenity_overrides` | |
| Wording on the ridegmt.com start card | `public/embed-card.html` | |
| The look of the base map (colors, street names, which places are labeled) | Mapbox Studio → style **GMT System Map** (`gmtplanning` account) | Edit, then **Publish**: the map and the start card pick it up, nothing to change here. 3D mode uses Mapbox Standard instead. |

To check whether a JSON edit is valid, paste the file into https://jsonlint.com. If the build fails after an edit,
the error is in the Actions log, and the site stays on the last good version.

## Accounts and keys

| What | Where | Used for |
|---|---|---|
| GitHub repo secrets: `MAPBOX_TOKEN`, `RELAY_URL` | Repo → Settings → Secrets and variables → Actions | Added to the site when it's published. |
| Mapbox token | console.mapbox.com | Basemap and search. URL-restricted to `greenmountaintransit.github.io`. The first 50,000 map loads a month are free; check **Statistics**. |
| Cloudflare Worker `gmt-live-relay` (Workers Paid plan) | dash.cloudflare.com → Workers | The relay. Secret `SWIFTLY_KEY`; variable `VEHICLES_TTL` = 5. Smart Placement is on. |
| Swiftly API key | GMT's Swiftly account | Stored only in the Cloudflare Worker. |
| Ridership | GMT's ArcGIS Online layer, set in `scripts/build-data.mjs` | Read during each build. If it can't be read, the map carries on without ridership. |

To change the relay: edit `src/worker.js`, paste the whole file into the Worker's code editor in Cloudflare, then
click **Deploy**. The file in this repo is the reference copy.

## If something breaks

| Problem | What to do |
|---|---|
| A **"Map update failed"** issue | Open the run linked in the issue and read the last lines of the red step. The usual cause is an expired GTFS feed or a moved feed link. The link is `CURRENT_GTFS` in `.github/workflows/build-data.yml`. |
| No live buses | Open https://gmt-live-relay.ridegmt.workers.dev/v1/vehicles. If it shows an error, check Cloudflare → the Worker → Logs. Add `?debug=1` to the map's address to see live-data status on screen. |
| The whole map is down | The ridegmt.com embed already shows Swiftly's map instead. Check GitHub → Actions and the Pages settings. |
| Unexpected Mapbox bill | Check Mapbox **Statistics**. Map loads come from visitors opening the map. |

**Testing a new GTFS feed before it goes live:** Actions → **Build map data and publish** → **Run workflow**. Paste the
feed's link, tick **Test only**, and view it at `.../system-map/?preview=1`. The live map isn't affected.

## Once a year

- Update `trip_costs` in `route-info.json`: gas price, plus AAA's "Your Driving Costs" maintenance figure.
- Confirm fares in `route-info.json` match GMT's current fares.
- Check the Mapbox token's URL restriction and the Cloudflare plan.
- If GitHub warns that a Node.js version is old, raise `node-version` in the workflow.

## Files

| File | What it is |
|---|---|
| `public/index.html` | The map: page layout, styles and almost all behavior. |
| `public/planner.js` | The trip planner and travel-time calculations. |
| `public/live.js` | Live buses, departures and alerts, read from the relay. |
| `public/bus3d.js`, `public/bus3d-layer.js`, `public/vendor/three/` | The 3D buses: the 3D button on computers, and a hidden extra on phones (turn the phone sideways: the map goes full screen in 3D; tap a bus to ride along). three.js is a fixed copy (MIT license). |
| `public/embed-card.html` | The start card shown on ridegmt.com before the map opens. |
| `public/fonts/` | The map's two typefaces, both free: TeX Gyre Adventor (a relative of Century Gothic, used in GMT's printed bus map and guides) for headings and route names, and Overpass (in the style of Interstate and road signs) for everything else. Their licenses are in the same folder. |
| `scripts/build-data.mjs` | Turns the GTFS, `route-info.json`, `amenities.csv` and ridership into `public/data/`. |
| `scripts/preview-basemap.mjs` | Downloads the start card's basemap picture during each build. |
| `src/worker.js` | The live-data relay (reference copy of the Cloudflare Worker). |
| `embed/ridegmt-embed-with-backup.html` | The code pasted into ridegmt.com. |
| `.github/workflows/build-data.yml` | The nightly build and publish. |
