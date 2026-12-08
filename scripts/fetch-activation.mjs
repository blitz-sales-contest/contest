// Activation: every Closed Won deal from the Sales Pipeline in the last ~65 days, grouped by
// Org ID, with committed DRR (HubSpot) vs actual pickups (Metabase) tracked through a 60-day
// onboarding window (Setup D0-7, Ramp D8-21, Scale D22-45, Stabilise D46-60).
import { writeFileSync } from 'node:fs';

const OWNERS = {
  '76903564': 'Krutika Pawar',
  '166075194': 'Noor Mohammed',
  '166420471': 'Prathush Nair',
  '167774851': 'Pritam Mazumdar',
  '1576618867': 'Sumanth MN',
};

const token = process.env.HUBSPOT_TOKEN;
const mbUrl = process.env.METABASE_URL, mbKey = process.env.METABASE_API_KEY;
if (!token) { console.error('HUBSPOT_TOKEN secret is not set'); process.exit(1); }

const DAY = 86400000;
const now = Date.now();
const WINDOW_DAYS = 65; // a few days of slack past the 60-day activation window
const FROM = now - WINDOW_DAYS * DAY;

async function search(filters, properties) {
  const rows = [];
  let after;
  for (let page = 0; page < 20; page++) {
    const body = { filterGroups: [{ filters }], properties, limit: 200, sorts: [{ propertyName: 'closedate', direction: 'DESCENDING' }] };
    if (after) body.after = after;
    const res = await fetch('https://api.hubapi.com/crm/v3/objects/deals/search', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error('HubSpot ' + res.status + ': ' + (await res.text()).slice(0, 300));
    const j = await res.json();
    rows.push(...(j.results || []));
    after = j.paging && j.paging.next && j.paging.next.after;
    if (!after) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  return rows;
}

let won = [], wonError = null;
try {
  won = await search([
    { propertyName: 'pipeline', operator: 'EQ', value: 'default' },
    { propertyName: 'dealstage', operator: 'EQ', value: 'closedwon' },
    { propertyName: 'closedate', operator: 'GTE', value: String(FROM) },
  ], ['dealname', 'hubspot_owner_id', 'closedate', 'drr', 'org_id', 'service_type']);
} catch (e) {
  wonError = String(e.message || e).slice(0, 300);
  console.log('HubSpot pull failed: ' + wonError);
}

// Group by Org ID (a brand can have more than one deal / service type).
const brands = new Map(); // org_id -> { orgId, names:[], owners:Set, closeAt, drr, serviceTypes:[] }
const noOrg = [];
for (const d of won) {
  const p = d.properties;
  const org = p.org_id && String(p.org_id).trim();
  const closeAt = Date.parse(p.closedate);
  const drr = p.drr == null || p.drr === '' ? 0 : Number(p.drr);
  const name = p.dealname || ('Deal ' + d.id);
  const owner = OWNERS[p.hubspot_owner_id] || p.hubspot_owner_id || 'Unassigned';
  if (!org) { noOrg.push([d.id, name, owner, p.closedate, drr]); continue; }
  const b = brands.get(org) || { orgId: org, names: [], owner, closeAt: Infinity, drr: 0, serviceTypes: new Set() };
  b.names.push(name);
  b.closeAt = Math.min(b.closeAt, Number.isNaN(closeAt) ? Infinity : closeAt);
  b.drr += drr;
  if (p.service_type) b.serviceTypes.add(p.service_type);
  brands.set(org, b);
}

// Daily pickups per Org ID for the whole window (Metabase: metrics_user_service_city_zone).
let pickups = new Map(); // org_id -> Map(day 'YYYY-MM-DD' -> count)
let mbError = null;
const orgIds = [...brands.keys()].map(Number).filter((n) => !Number.isNaN(n));
if (mbUrl && mbKey && orgIds.length) {
  try {
    const res = await fetch(mbUrl.replace(/\/$/, '') + '/api/dataset', {
      method: 'POST',
      headers: { 'x-api-key': mbKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ database: 9, type: 'query', query: {
        'source-table': 1816,
        aggregation: [['sum', ['field', 36074, null]]],
        breakout: [['field', 36087, null], ['field', 36068, { 'temporal-unit': 'day' }]],
        filter: ['and', ['time-interval', ['field', 36068, null], -WINDOW_DAYS, 'day'], ['=', ['field', 36087, null], ...orgIds]],
      } }),
    });
    if (!res.ok) throw new Error('Metabase ' + res.status + ': ' + (await res.text()).slice(0, 200));
    const j = await res.json();
    for (const [org, dateStr, n] of (j.data && j.data.rows) || []) {
      const key = String(org);
      if (!pickups.has(key)) pickups.set(key, new Map());
      pickups.get(key).set(String(dateStr).slice(0, 10), Number(n) || 0);
    }
    console.log(`Pickups pulled for ${pickups.size} of ${orgIds.length} orgs`);
  } catch (e) {
    mbError = String(e.message || e).slice(0, 300);
    console.log('Metabase pull failed: ' + mbError);
  }
}

const istDay = (t) => new Date(t + 19800000).toISOString().slice(0, 10);
const PHASES = [[7, 'Setup'], [21, 'Ramp'], [45, 'Scale'], [60, 'Stabilise']];
const phaseOf = (day) => (PHASES.find(([lim]) => day <= lim) || [null, 'Handover'])[1];
const gate = (day) => day >= 60 ? 1 : day >= 45 ? 0.8 : day >= 21 ? 0.5 : day >= 14 ? 0.3 : 0;

const rows = [];
for (const [org, b] of brands) {
  if (b.closeAt === Infinity) continue;
  const day = Math.floor((now - b.closeAt) / DAY);
  if (day > 60) continue; // past the activation window; drop from the live tracker
  const d = pickups.get(org) || new Map();
  const dayKeys = [...d.keys()].filter((k) => d.get(k) > 0).sort();
  const firstPickup = dayKeys[0] || null;
  const ttfp = firstPickup ? Math.max(0, Math.round((Date.parse(firstPickup + 'T00:00:00Z') - b.closeAt) / DAY)) : null;
  let win7 = 0, last3 = 0;
  for (let i = 0; i < 14; i++) {
    const key = istDay(now - i * DAY);
    const v = d.get(key) || 0;
    if (i < 7) win7 += v;
    if (i < 3) last3 += v;
  }
  const avg7 = win7 / 7;
  const committed = b.drr || 0;
  const pctDrr = committed ? avg7 / committed : 0;
  const tgt = gate(day);
  const spark = Array.from({ length: 14 }, (_, i) => d.get(istDay(now - (13 - i) * DAY)) || 0);

  let status, reason;
  if (day <= 7) { status = 'Green'; reason = firstPickup ? 'Setup gate passed' : 'Awaiting first pickup'; if (!firstPickup) status = 'Setup'; }
  else if (!firstPickup) { status = 'Red'; reason = `No pickup in ${day} days`; }
  else if (last3 === 0) { status = 'Red'; reason = 'No pickups in the last 3 days'; }
  else if (tgt === 0) { status = pctDrr >= 0.15 ? 'Green' : 'Amber'; reason = pctDrr >= 0.15 ? 'Ramping on track' : 'Live but under 15% at day 8+'; }
  else if (pctDrr >= tgt) { status = 'Green'; reason = `On track (${Math.round(tgt * 100)}% gate)`; }
  else if (pctDrr >= tgt * 0.8) { status = 'Amber'; reason = `Slightly behind the ${Math.round(tgt * 100)}% gate`; }
  else { status = 'Red'; reason = `Below the ${Math.round(tgt * 100)}% gate`; }

  rows.push({
    org, brand: b.names[0].replace(/\s*-\s*(New Deal|RE\+.*|SDD.*|DS\+.*)$/i, '').trim() || b.names[0],
    deals: b.names, esm: b.owner, closedAt: new Date(b.closeAt).toISOString(), day, phase: phaseOf(day),
    committedDrr: Math.round(committed * 100) / 100, avg7: Math.round(avg7 * 10) / 10, pct: Math.round(pctDrr * 1000) / 1000,
    status, reason, firstPickup, ttfp, spark, serviceTypes: [...b.serviceTypes],
  });
}
rows.sort((a, b) => b.day - a.day);

const data = {
  updated_at: new Date().toISOString(),
  error: wonError,
  metabase_error: mbError,
  metabase_on: !!(mbUrl && mbKey),
  no_org_id: noOrg,
  rows,
};
writeFileSync('site/activation.json', JSON.stringify(data));
console.log(`Wrote site/activation.json: ${rows.length} brands in window, ${noOrg.length} Closed Won deals missing Org ID`);
