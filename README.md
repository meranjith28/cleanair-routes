# CleanAir Routes — live Chennai PM2.5 forecast + cleanest-route guidance

### ▶ Live app (real time): https://meranjith28.github.io/cleanair-routes/
### ▶ Demo video: https://youtu.be/gsfDoFJA_Lc

CleanAir Routes shows how polluted Chennai's air is **right now**, forecasts the next 48 hours, and plans walking or
cycling routes that minimise the PM2.5 you breathe in — with advice for asthma patients, elders and children
(English and Tamil).

## What's new: real-time version
The first version replayed a fixed test period (20 Dec 2025). The app now runs on **live data**:

1. **Record.** On every visit it fetches the **last 72 hours** of hourly PM2.5. With a free OpenAQ key in `config.js`
   this comes from **real CPCB/TNPCB monitoring sensors** in Chennai (OpenAQ v3). Without a key, or if OpenAQ is
   unreachable, it uses Open-Meteo's CAMS air-quality model for 9 station locations (free, no key). A fresh fetch
   happens every new hour. The status pill shows **Live · sensors** or **Live · model**.
2. **Forecast.** From that record it builds a **48-hour forecast** per station: the latest level, shaped by that
   station's own daily cycle, blended with the CAMS model forecast (rescaled to each sensor's level over the last 24 h when sensors are used) using the **horizon weights and p90 calibration
   validated on IBM LinuxONE** (`metrics.js`). A worst-likely (p90) band is used for sensitive travellers.
3. **Routing.** Pollution is estimated on every road (inverse-distance weighting between stations, road-class uplift),
   then Dijkstra finds the **fastest, balanced and cleanest** routes by inhaled dose, plus the **best time to leave**
   in the next 24 h. It runs fully in the browser on 120,000+ OpenStreetMap junctions.
4. **Your own record.** Each visit stores that hour's city average in your browser, building a personal history.
5. **Fallbacks.** If the data service is unreachable it shows the last saved record, then the Dec 2025 replay,
   and labels the page clearly ("Saved" / "Offline demo").

## Pages
| Page | What it is |
|---|---|
| `index.html` | **Live app** (real-time map, forecast, routing) |
| `replay.html` | Original Dec 2025 validation replay (held-out winter, step through hour by hour) |
| `officials.html` | Health officials' dashboard: 24 h outlook, alerts, bulletin (replay data) |

## Validation (held-out winter, 1 Dec 2025 – 28 Feb 2026)
| Horizon | "No change" error | Our error | Better by |
|---|---|---|---|
| +1 h | 10.69 | 10.34 | 3.3 % |
| +3 h | 18.41 | 16.36 | 11.1 % |
| +6 h | 23.18 | 19.24 | 17.0 % |
| +12 h | 26.17 | 22.66 | 13.4 % |
| +24 h | 24.10 | 23.62 | 2.0 % |

These numbers come from the gradient-boosting models trained on **IBM LinuxONE (IBM z17, s390x)** for the IBM Z
Datathon 2026 (Team FAVELA), including a neural forecaster on the z17's on-chip AI accelerator (~20× faster than CPU,
same accuracy). The live page uses a **lightweight browser version** of the forecast (recent record + daily cycle +
CAMS) with the same validated blend weights; it has not been separately back-tested. Full model code and LinuxONE
notebook: https://github.com/meranjith28/FAVELA-CleanAir-Routes-IBMZ-Datathon-2026

## Data and limitations
- **Air data:** with an OpenAQ key, real sensor readings (sensors can report with a delay of a few hours; a station with
  no data in the last 12 h falls back to the model). Without a key: CAMS model output via Open-Meteo (~40 km grid) —
  modelled, so nearby stations show almost identical values.
- **API key:** browsers block direct calls to OpenAQ, so the app talks to a small free Cloudflare Worker
  (`worker/openaq-proxy.js`) that holds the key as a secret and adds CORS headers. Put the Worker URL in `config.js`
  (`openaqProxy`). Never put the key itself in a file on GitHub Pages — it would be public.
- **Roads:** OpenStreetMap. **Map tiles:** OpenStreetMap.
- **AI advice** (IBM Granite) appears only in the recorded Dec 2025 demo; live advice is rule-based from the AQI tables.
- Health guidance is informational, not medical advice.

## Run locally
```
python3 -m http.server 8000      # then open http://localhost:8000
```
Deploy: GitHub Pages → Settings → Pages → branch `main`, folder `/ (root)`.

## Files
`index.html` + `live.js` + `config.js` (live app) · `worker/openaq-proxy.js` (key-hiding proxy) · `replay.html` + `engine.js` + `forecast.js` (replay) · `officials.html` +
`officials.js` · `meta.js` (profiles, AQI tables, stations) · `metrics.js` (validation) · `graph.js` (road network) ·
`genai.js` (recorded Granite outputs) · `leaflet.*`, `chart.umd.js` (libraries)

![Architecture](architecture.png)
