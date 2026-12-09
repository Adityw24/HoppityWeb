// ─────────────────────────────────────────────────────────────────────────────
// Dynamic package pricing — ONE file, copied unchanged into:
//   web    → src/lib/pricing.js
//   admin  → src/lib/pricing.js
//   server → supabase/functions/_shared/pricing.js   (create-razorpay-order)
//
// Pure JS, no imports, so it runs in the browser and in Deno alike. The server
// copy decides what the customer is charged; the browser copies only display
// the same numbers. Change all three together.
//
// Stored on Itineraries.pricing_matrix (jsonb):
// {
//   enabled: true,
//   nights:  [1, 2, 3],                          // package lengths offered
//   options: [                                   // stay types
//     { id, name, per: 'person' },               // price is per person
//     { id, name, per: 'unit', capacity: 4 },    // price is per room / suite
//   ],
//   seasons: [                                   // each season = its OWN full prices
//     { id, name,
//       ranges: [{ start: "2026-12-01", end: "2026-12-17" }],   // inclusive NIGHT dates
//       prices: { "premium-tent": { "1": 13000, "2": 25415 } } } // full package price
//   ],
//   notes: "Rates exclude taxes · Children below 6 stay free"
// }
//
// No seasons? Then each option carries its own prices: { ..., prices: { "1": 10695 } }
// and those apply on every date.
//
// Rules:
// • The price shown/charged is exactly the number typed for that season,
//   stay type and length — nothing is added on top.
// • With seasons, a stay is bookable only if EVERY night falls inside a season.
// • If the nights cross two seasons, the higher of the two prices applies.
// • A blank price = that stay/length isn't sold in that season.
// • 'unit' options need ceil(travellers / capacity) rooms.
// ─────────────────────────────────────────────────────────────────────────────

const num = (v) => (v === '' || v == null || isNaN(Number(v)) ? null : Number(v))

// "YYYY-MM-DD" + k days, done in UTC so it never shifts across time zones.
export function addDays(ymd, k) {
  const [y, m, d] = String(ymd).split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + k)).toISOString().slice(0, 10)
}

// Clean up whatever the admin form, the AI parser or older data stored.
// Always returns the same shape, or null when there is nothing usable.
// Older grids that used per-season "addon" surcharges are converted into
// full per-season prices (base + surcharge), so nothing saved earlier breaks.
export function normaliseMatrix(raw) {
  if (!raw || typeof raw !== 'object') return null

  const nights = [...new Set((raw.nights || []).map(Number))]
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b)
  if (nights.length === 0) return null

  const pickMap = (m) =>
    Object.fromEntries(nights.map((n) => [String(n), num(m?.[n] ?? m?.[String(n)])]))

  const rawOptions = (raw.options || []).filter((o) => o && String(o.name || '').trim())
  const options = rawOptions.map((o, i) => {
    const per = o.per === 'unit' ? 'unit' : 'person'
    return {
      id:       String(o.id || `opt-${i + 1}`),
      name:     String(o.name).trim(),
      per,
      capacity: per === 'unit' ? Math.max(1, parseInt(o.capacity, 10) || 2) : null,
      prices:   pickMap(o.prices),   // used only when there are no seasons
    }
  })

  const seasons = (raw.seasons || [])
    .filter((s) => s && String(s.name || '').trim())
    .map((s, i) => {
      const prices = {}
      options.forEach((o, oi) => {
        if (s.prices && s.prices[o.id]) {
          prices[o.id] = pickMap(s.prices[o.id])
        } else if (s.addon) {
          // Legacy: base price + per-person surcharge (if that stay carried it).
          const legacy = rawOptions[oi]
          const carries = legacy.per === 'unit' ? Boolean(legacy.season_addon) : legacy.season_addon !== false
          prices[o.id] = Object.fromEntries(nights.map((n) => {
            const base = o.prices[String(n)]
            const add = carries ? num(s.addon[n] ?? s.addon[String(n)]) || 0 : 0
            return [String(n), base == null ? null : base + add]
          }))
        } else {
          prices[o.id] = pickMap(null)
        }
      })
      return {
        id:     String(s.id || `season-${i + 1}`),
        name:   String(s.name).trim(),
        ranges: (s.ranges || [])
          .filter((r) => r && r.start && r.end && String(r.start) <= String(r.end))
          .map((r) => ({ start: String(r.start), end: String(r.end) }))
          .sort((a, b) => a.start.localeCompare(b.start)),
        prices,
      }
    })

  return {
    enabled: raw.enabled !== false,
    nights,
    options,
    seasons,
    notes: String(raw.notes || '').trim(),
  }
}

// True when the itinerary should use package pricing instead of price_per_person.
export function hasMatrix(m) {
  return Boolean(m && m.enabled && m.options.length > 0)
}

// Price for one stay type + length in one season (or the no-season price). null = not sold.
export function priceFor(m, season, optionId, nights) {
  const key = String(nights)
  if (season) return season.prices?.[optionId]?.[key] ?? null
  return m.options.find((o) => o.id === optionId)?.prices?.[key] ?? null
}

// Season covering one night ("YYYY-MM-DD"), or null.
export function seasonForNight(m, ymd) {
  return m.seasons.find((s) => s.ranges.some((r) => r.start <= ymd && ymd <= r.end)) || null
}

// The season to show first: the one running today, else the next one to start,
// else the first in the list.
export function currentSeason(m, today) {
  if (!m.seasons.length) return null
  const now = seasonForNight(m, today)
  if (now) return now
  let next = null, nextStart = null
  for (const s of m.seasons) {
    for (const r of s.ranges) {
      if (r.start > today && (nextStart == null || r.start < nextStart)) { next = s; nextStart = r.start }
    }
  }
  return next || m.seasons[0]
}

// First and last bookable night across all seasons (for date pickers).
export function bookableWindow(m) {
  const all = m.seasons.flatMap((s) => s.ranges)
  if (all.length === 0) return null
  return {
    first: all.reduce((a, r) => (r.start < a ? r.start : a), all[0].start),
    last:  all.reduce((a, r) => (r.end > a ? r.end : a), all[0].end),
  }
}

// Lowest price for a stay + length across all seasons (shown before a date is picked).
export function lowestPrice(m, optionId, nights) {
  if (!m.seasons.length) return priceFor(m, null, optionId, nights)
  let best = null
  for (const s of m.seasons) {
    const p = priceFor(m, s, optionId, nights)
    if (p != null && (best == null || p < best)) best = p
  }
  return best
}

// Price one package.
//   checkIn omitted → lowest price across seasons, flagged estimate:true
//   Returns { ok:false, reason } when it can't be priced.
export function quotePackage(m, { optionId, nights, travelers, checkIn }) {
  const opt = m.options.find((o) => o.id === optionId)
  if (!opt) return { ok: false, reason: 'no_option' }

  const n = Number(nights)
  if (!m.nights.includes(n)) return { ok: false, reason: 'no_price' }
  const pax = Math.max(1, parseInt(travelers, 10) || 1)

  let season = null
  let unitPrice = null
  let estimate = false

  if (m.seasons.length === 0) {
    unitPrice = priceFor(m, null, opt.id, n)
  } else if (!checkIn) {
    estimate = true
    unitPrice = lowestPrice(m, opt.id, n)
  } else {
    // Every night must be in a season; the most expensive season touched wins.
    for (let k = 0; k < n; k++) {
      const s = seasonForNight(m, addDays(checkIn, k))
      if (!s) return { ok: false, reason: 'out_of_season' }
      const p = priceFor(m, s, opt.id, n)
      if (p == null) return { ok: false, reason: 'not_in_season', season: s }
      if (unitPrice == null || p > unitPrice) { unitPrice = p; season = s }
    }
  }
  if (unitPrice == null) return { ok: false, reason: 'no_price' }

  const units = opt.per === 'unit' ? Math.ceil(pax / opt.capacity) : pax
  return {
    ok: true,
    estimate,
    option: opt,
    nights: n,
    season,
    unitPrice,          // per person, or per room for 'unit' options
    units,              // travellers, or rooms needed
    total: unitPrice * units,
    checkOut: checkIn ? addDays(checkIn, n) : null,
  }
}

// Lowest "per night" headline price across everything, e.g. ₹7,245 per person per night.
// Prefers per-person stays; falls back to per-room ones.
export function fromPrice(m) {
  const tables = m.seasons.length ? m.seasons.map((s) => s) : [null]
  const pick = (opts) => {
    let best = null
    for (const o of opts) {
      for (const s of tables) {
        for (const n of m.nights) {
          const p = priceFor(m, s, o.id, n)
          if (p == null) continue
          const perNight = p / n
          if (best == null || perNight < best) best = perNight
        }
      }
    }
    return best
  }
  const person = pick(m.options.filter((o) => o.per === 'person'))
  if (person != null) return { amount: Math.round(person), per: 'person' }
  const unit = pick(m.options.filter((o) => o.per === 'unit'))
  if (unit != null) return { amount: Math.round(unit), per: 'unit' }
  return null
}