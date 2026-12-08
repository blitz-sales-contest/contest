# Blitz November Sales Contest board

A static scoreboard published with GitHub Pages. A GitHub Actions job pulls deal data
from HubSpot every 15 minutes (7 AM to midnight IST) and republishes the page.

- Page: `site/index.html`
- HubSpot pull: `scripts/fetch-hubspot.mjs` (reads the `HUBSPOT_TOKEN` repository secret)
- Activation pull: `scripts/fetch-activation.mjs` — every Closed Won deal (Sales Pipeline) from
  the last ~65 days, grouped by Org ID, with committed DRR (HubSpot) vs actual pickups
  (Metabase, `METABASE_URL` / `METABASE_API_KEY` secrets) tracked through the 60-day
  onboarding window before handover to a KAM
- Schedule: `.github/workflows/refresh.yml` (contest + SDR, every 15 min, 7 AM–midnight IST)
  and `.github/workflows/activation.yml` (Activation tab only, 8 AM and 4 PM IST on weekdays)

Deal data is never committed to this repository; it only exists in the published page, with
one exception: `site/activation.json` is committed on its twice-daily refresh so the tab still
shows the latest numbers on every contest/SDR deploy in between.
