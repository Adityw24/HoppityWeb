import { useEffect, useState, useMemo } from "react"
import { useParams, useNavigate, useLocation, Link } from "react-router-dom"
import { ArrowLeft, Shield, Users, Clock, MapPin, ChevronDown, ChevronUp, ChevronRight, CheckCircle2, Check, Lock, X, Pencil, CalendarDays, User, Star, BedDouble } from "lucide-react"
import { supabase } from "../lib/supabase"
import Navbar from "../components/Navbar"
import { getAnonId, captureAttributionFromUrl, linkAnonAttribution } from '../lib/attribution';
import { normaliseMatrix, hasMatrix, quotePackage, bookableWindow, addDays } from "../lib/pricing"


// ─── Pricing config — DISPLAY ONLY. The server recomputes and is authoritative.
const PLATFORM_FEE_PERCENT = 3     // 3% platform fee
const GST_PERCENT          = 5     // 5% GST on base price

const FUNCTIONS_BASE = "https://wenhudcyvlhilpgazylg.supabase.co/functions/v1"


// ─── Normalise Supabase row ───────────────────────────────────────────────────
function normalise(row) {
  if (!row) return null
  return {
    ...row,
    image: row.images?.length ? row.images : row.cover_image_url ? [row.cover_image_url] : [],
    matrix: normaliseMatrix(row.pricing_matrix),
  }
}

// ─── PACKAGE PRICING: why a stay can't be priced, in plain words ─────────────
function quoteMessage(reason) {
  switch (reason) {
    case "out_of_season": return "We're not open for the whole stay on these dates. Try another check-in date or fewer nights."
    case "no_price":      return "This stay isn't offered for that many nights. Pick a different number of nights."
    case "not_in_season": return "This stay isn't available for that many nights in the season of your dates. Try another stay, length or date."
    default:              return "Please choose a stay type."
  }
}

function formatINR(n) {
  return `₹${Math.round(n).toLocaleString("en-IN")}`
}

// ─── BATCH: format a "YYYY-MM-DD" date string for display. Parsed as LOCAL time
// (not new Date("2026-09-01") which is UTC midnight and can shift a day back in
// IST). withYear toggles the trailing year.
function fmtBatchDate(d, withYear = true) {
  if (!d) return ""
  const [y, m, day] = String(d).split("-").map(Number)
  if (!y || !m || !day) return d
  return new Date(y, m - 1, day).toLocaleDateString("en-IN", {
    day: "numeric", month: "short", ...(withYear ? { year: "numeric" } : {}),
  })
}

// ─── Today's date as "YYYY-MM-DD" in the user's LOCAL time zone.
// (new Date().toISOString() is UTC, which is still "yesterday" in IST before 5:30 am.)
function todayLocal() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

// Calculate itinerary length in nights. "4D/3N" means 3 nights; "6 days"
// conventionally means 5 nights (the final day does not require an overnight).
function itineraryNightCount(trip) {
  const text = `${trip?.duration_display || ""} ${trip?.duration || ""}`

  const nightMatch = text.match(/(?:^|[^A-Za-z0-9])(\d+)\s*(?:night|nights|n)\b/i)
  if (nightMatch) return Math.max(0, Number(nightMatch[1]))

  const dayMatch = text.match(/(?:^|[^A-Za-z0-9])(\d+)\s*(?:day|days|d)\b/i)
  if (dayMatch) return Math.max(0, Number(dayMatch[1]) - 1)

  if (/^\d+$/.test(String(trip?.duration || "").trim())) {
    return Math.max(0, Number(trip.duration) - 1)
  }

  return 0
}

// ─── BATCH: label shown on the batch card / summary
// Always the real start and end dates. The start year is shown only when the
// batch crosses into a new year: "1 Dec – 17 Dec 2026", "18 Dec 2026 – 2 Jan 2027".
function batchLabel(b) {
  if (!b.end_date) return fmtBatchDate(b.start_date)
  const sameYear = String(b.start_date).slice(0, 4) === String(b.end_date).slice(0, 4)
  return `${fmtBatchDate(b.start_date, !sameYear)} – ${fmtBatchDate(b.end_date)}`
}

// ─── BATCH: seats remaining in a batch (null = unlimited / not tracked) ───────
function seatsLeft(b) {
  if (b.seats_total == null || b.seats_total === "") return null
  const total  = Number(b.seats_total)
  const booked = b.seats_booked == null || b.seats_booked === "" ? 0 : Number(b.seats_booked)
  return total - booked
}

// ─── COUPON: map RPC reason codes → friendly messages ─────────────────────────
function couponMessage(reason) {
  switch (reason) {
    case "not_found":    return "This code isn't valid."
    case "already_used": return "This code has already been used."
    case "expired":      return "This code has expired."
    case "min_amount":   return "Your booking doesn't meet the minimum for this code."
    case "not_yours":    return "This code is linked to another account."
    default:             return "This code can't be applied."
  }
}

// ─── Load Razorpay script ─────────────────────────────────────────────────────
function loadRazorpay() {
  return new Promise((resolve) => {
    if (window.Razorpay) return resolve(true)
    const script = document.createElement("script")
    script.src = "https://checkout.razorpay.com/v1/checkout.js"
    script.onload = () => resolve(true)
    script.onerror = () => resolve(false)
    document.body.appendChild(script)
  })
}

export default function Checkout() {
  const { slug } = useParams()

  const [trip, setTrip]           = useState(null)
  const [loading, setLoading]     = useState(true)
  const [travelers, setTravelers] = useState(1)
  const [showBreakdown, setShowBreakdown] = useState(false)
  const [paying, setPaying]       = useState(false)
  const [verifying, setVerifying] = useState(false)
  const [success, setSuccess]     = useState(false)
  const [verifyError, setVerifyError] = useState(null)

  // ─── BATCH: which departure batch is selected (index into the open list) ────
  const [selectedBatchIdx, setSelectedBatchIdx] = useState(-1)

  // ─── PACKAGE PRICING: chosen stay type + number of nights ──────────────────
  const [stayOptionId, setStayOptionId] = useState("")
  const [nights, setNights]             = useState(0)

  // ─── COUPON: state ─────────────────────────────────────────────────────────
  const [couponCode, setCouponCode]       = useState("")
  const [coupon, setCoupon]               = useState(null)   // { code, discount, coupon_id }
  const [couponError, setCouponError]     = useState(null)
  const [couponLoading, setCouponLoading] = useState(false)

  // Form state
  const navigate = useNavigate()
  const location = useLocation()
  const [form, setForm] = useState({
    name: "", email: "", phone: "",
    travelDate: "", specialReq: "",
  })
  const [errors, setErrors] = useState({})

  useEffect(() => {
    window.scrollTo(0, 0)

    // ─── ATTRIBUTION: a shared /checkout/...?ref_reel=<id> link counts as a reel click.
    // The server saves it in attribution_events; after that the URL no longer matters,
    // so going back to the itinerary page and returning can't lose the creator.
    captureAttributionFromUrl(location.search)

    supabase.auth.getSession().then(({ data: { session } }) => {
      if (!session) {
        // keep ?ref_reel=… on the return trip from login
        navigate('/auth', { state: { returnTo: `/checkout/${slug}${location.search}` } })
        return
      }
      // ─── ATTRIBUTION: attach any clicks made while logged out to this account
      linkAnonAttribution()
    })
    if (!slug) { setLoading(false); return }

    supabase
      .from("Itineraries")
      .select("id,slug,title,location,state,duration,duration_display,price,price_per_person,tag,blurb,max_group_size,images,cover_image_url,rating,review_count,inclusions,batches,gst_included,pricing_matrix")
      .eq("slug", slug)
      .eq("is_active", true)
      .single()
      .then(({ data, error }) => {
        if (error) console.error(error.message)
        setTrip(normalise(data))
        setLoading(false)
      })
  }, [slug])

  // ─── BATCH: does this trip define batches at all? (any status, any date) ────
  // If it does, batch selection is REQUIRED. If it doesn't, we fall back to the
  // old free-date input so non-batch / custom trips still work.
  const tripHasBatches = (trip?.batches?.length || 0) > 0

  // ─── BATCH: bookable batches — open + not yet ENDED — sorted by date ────────
  // A batch that has already started but runs until a future end_date (e.g. a
  // 1–17 Dec season window viewed on 8 Dec) is still bookable from today.
  const openBatches = useMemo(() => {
    const today = todayLocal()
    return (trip?.batches || [])
      .filter(b => (b.status || "open") === "open" && b.start_date && (b.end_date || b.start_date) >= today)
      .sort((a, b) => a.start_date.localeCompare(b.start_date))
  }, [trip])

  const selectedBatch = openBatches[selectedBatchIdx] || null

  // ─── PACKAGE PRICING ───────────────────────────────────────────────────────
  // Trips with a pricing grid are priced by stay type × nights × season instead
  // of price_per_person. Display only: create-razorpay-order runs the same
  // quotePackage() and decides the real amount.
  const usesMatrix = hasMatrix(trip?.matrix)
  const window_    = usesMatrix ? bookableWindow(trip.matrix) : null

  // Sensible starting choice once the trip loads: first stay type, 2 nights if
  // offered (the usual pick), otherwise the shortest package.
  useEffect(() => {
    if (!usesMatrix) return
    const m = trip.matrix
    setStayOptionId(id => (m.options.some(o => o.id === id) ? id : m.options[0].id))
    setNights(n => (m.nights.includes(n) ? n : m.nights.includes(2) ? 2 : m.nights[0]))
  }, [trip, usesMatrix])

  // ─── BATCH + PACKAGE PRICING: a batch is a booking WINDOW for stay trips.
  // After picking it, the guest chooses their own check-in date inside it; the
  // whole stay (check-in + nights) must fit before the batch's last night.
  const pickInBatch = Boolean(usesMatrix && selectedBatch?.end_date && selectedBatch.end_date > selectedBatch.start_date)
  const batchMin    = selectedBatch ? (selectedBatch.start_date < todayLocal() ? todayLocal() : selectedBatch.start_date) : null
  const batchMax    = pickInBatch ? addDays(selectedBatch.end_date, -((nights || 1) - 1)) : null

  const quote = useMemo(() => {
    if (!usesMatrix || !stayOptionId || !nights) return null
    return quotePackage(trip.matrix, {
      optionId: stayOptionId, nights, travelers, checkIn: form.travelDate || null,
    })
  }, [usesMatrix, trip, stayOptionId, nights, travelers, form.travelDate])

  // ─── BATCH: pick a batch. Sets travelDate (so the rest of the flow — pricing,
  // order body, success screen — keeps working unchanged) and clamps the
  // traveller count down if the batch has fewer seats than currently selected.
  function chooseBatch(idx, b) {
    const left = seatsLeft(b)
    if (left != null && left <= 0) return
    setSelectedBatchIdx(idx)
    // Ongoing batch → travel date can't be in the past, so start from today.
    const today = todayLocal()
    setForm(f => ({ ...f, travelDate: b.start_date < today ? today : b.start_date }))
    setErrors(e => ({ ...e, travelDate: null }))
    if (left != null && travelers > left) setTravelers(Math.max(1, left))
  }

  // ─── COUPON: clear applied coupon if traveller count changes, since the
  // discounted total (and the min-booking check) is no longer guaranteed valid.
  useEffect(() => {
    if (coupon) {
      setCoupon(null)
      setCouponError("Traveller count changed — re-apply your coupon.")
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [travelers, stayOptionId, nights, usesMatrix ? form.travelDate : null])

  // ─── Pricing calculations (display only — server recomputes) ───────────────
  const pricing = useMemo(() => {
    if (!trip) return null
    // PACKAGE PRICING: unit price is per person, or per room for 'unit' stays.
    const q             = usesMatrix && quote?.ok ? quote : null
    const basePerPerson = usesMatrix ? (q?.unitPrice || 0) : (Number(trip.price_per_person) || 0)
    const baseTotal     = usesMatrix ? (q?.total || 0) : basePerPerson * travelers
    const gstIncluded   = Boolean(trip.gst_included)
    const platformFee   = Math.round((baseTotal * PLATFORM_FEE_PERCENT) / 100)
    const gst           = gstIncluded ? 0 : Math.round((baseTotal * GST_PERCENT) / 100)
    const hasPricing    = usesMatrix || basePerPerson > 0
    // No check-in date yet → shown as a "from" price without season surcharge.
    const isEstimate    = usesMatrix && (!q || q.estimate)
    const taxesAndFees  = gst

    // ─── COUPON: flat ₹ off, applied to the payable total, clamped so it can
    // never exceed the amount due. Server MUST mirror this exact formula.
    const couponDiscount = coupon
      ? Math.min(Number(coupon.discount) || 0, baseTotal + taxesAndFees)
      : 0

    const grandTotal    = Math.max(0, baseTotal + taxesAndFees - couponDiscount)

    return {
      basePerPerson, baseTotal,
      platformFee, gst, taxesAndFees,
      couponDiscount,
      grandTotal,
      hasPricing, gstIncluded,
      quote: q, isEstimate,
    }
  }, [trip, travelers, coupon, usesMatrix, quote])


  // ─── COUPON: validate against the server RPC (single source of truth) ──────
  async function applyCoupon() {
    const code = couponCode.trim()
    if (!code || !pricing) return
    setCouponError(null)
    setCouponLoading(true)
    try {
      // validate_coupon uses auth.uid() for the "not transferable" check; the
      // user is already logged in on this page, so the RPC runs as them.
      const { data, error } = await supabase.rpc("validate_coupon", {
        p_code: code,
        p_booking_amount: pricing.baseTotal,
      })
      if (error) throw error

      const row = Array.isArray(data) ? data[0] : data
      if (!row || !row.valid) {
        setCoupon(null)
        setCouponError(couponMessage(row?.reason))
        return
      }

      setCoupon({
        code: code.toUpperCase(),
        discount: Number(row.discount_amount) || 0,
        coupon_id: row.coupon_id,
      })
      setCouponError(null)
    } catch (err) {
      console.error("Coupon validation failed:", err)
      setCoupon(null)
      setCouponError("Could not validate coupon. Please try again.")
    } finally {
      setCouponLoading(false)
    }
  }

  function removeCoupon() {
    setCoupon(null)
    setCouponCode("")
    setCouponError(null)
  }


  // ─── Validation ───────────────────────────────────────────────────────────
  function validate() {
    const e = {}
    if (!form.name.trim())        e.name      = "Name is required"
    if (!form.email.trim())       e.email     = "Email is required"
    else if (!/\S+@\S+\.\S+/.test(form.email)) e.email = "Enter a valid email"
    if (!form.phone.trim())       e.phone     = "Phone number is required"
    else if (form.phone.length < 10) e.phone  = "Enter a valid 10-digit number"
    // BATCH: batch trips require a chosen batch; others require a free date.
    if (!form.travelDate)         e.travelDate = tripHasBatches ? "Please select a departure batch" : "Please select a travel date"
    // PACKAGE PRICING: the stay must be priceable for the chosen dates.
    if (usesMatrix) {
      if (!stayOptionId)          e.stay = "Please choose a stay type"
      else if (form.travelDate && quote && !quote.ok) e.travelDate = quoteMessage(quote.reason)
    }
    // BATCH window: check-in must be inside the batch and the stay must end in it.
    if (pickInBatch && form.travelDate) {
      if (form.travelDate < batchMin) e.travelDate = `Pick a check-in date from ${fmtBatchDate(batchMin)}`
      else if (batchMax < batchMin) e.travelDate = `This batch is too short for ${nights} nights — pick fewer nights or another batch`
      else if (form.travelDate > batchMax) e.travelDate = `For ${nights} night${nights > 1 ? "s" : ""}, check in by ${fmtBatchDate(batchMax)} so your stay ends within this batch`
    }
    setErrors(e)
    return Object.keys(e).length === 0
  }


  // ─── Razorpay payment handler ─────────────────────────────────────────────
  async function handlePay() {
    if (!validate()) return
    setVerifyError(null)
    setPaying(true)

    const loaded = await loadRazorpay()
    if (!loaded) {
      alert("Failed to load payment gateway. Please try again.")
      setPaying(false)
      return
    }

    // ── Step 1: Create Razorpay order (server inserts the pending booking) ──
    let order_id    = null
    let booking_id  = null
    let orderAmount = null
    let keyId       = null

    try {
      const { data: { session } } = await supabase.auth.getSession()

      if (!session?.access_token) {
        alert("Please log in to continue booking.")
        setPaying(false)
        return
      }

      const res = await fetch(`${FUNCTIONS_BASE}/create-razorpay-order`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          tour_id:         trip.id,
          num_persons:     travelers,
          booking_date:    form.travelDate,
          batch_date:     selectedBatch?.start_date || form.travelDate || null, // ─── BATCH: the chosen departure (server should validate + reserve seats)
          special_request: form.specialReq || null,
          pay_mode:        "full",
          coupon_code:     coupon?.code || null,   // ─── COUPON: server validates + applies + stores it
          stay_option_id:  usesMatrix ? stayOptionId : null,   // ─── PACKAGE PRICING: server re-runs quotePackage()
          nights:          usesMatrix ? nights : null,
          lead_name:       form.name,
          lead_phone:      form.phone,
          lead_email:      form.email,
          travellers:      [{ name: form.name, email: form.email, phone: form.phone }],
          anon_id:         getAnonId(),   // ─── ATTRIBUTION: lets the server match this booking to reel clicks made on this browser
        }),
      })

      const data = await res.json()
      if (!res.ok) {
        alert(data.error || "Could not initiate payment. Please try again.")
        setPaying(false)
        return
      }

      order_id    = data.order_id
      booking_id  = data.booking_id
      orderAmount = data.amount      // paise, server-authoritative (already discounted)
      keyId       = data.key_id      // from server, not hardcoded

    } catch (err) {
      console.error("Order creation failed:", err)
      alert("Could not initiate payment. Please try again.")
      setPaying(false)
      return
    }

    // ── Step 2: Open Razorpay checkout ─────────────────────────
    const options = {
      key:         keyId,
      amount:      orderAmount,
      currency:    "INR",
      name:        "Hoppity",
      order_id:    order_id,
      description: `${trip.title} — ${travelers} traveller${travelers > 1 ? "s" : ""}`,
      image:       trip.image?.[0] || "",

      prefill: {
        name:    form.name,
        email:   form.email,
        contact: form.phone,
      },

      notes: {
        slug:           trip.slug,
        travelers:      String(travelers),
        travel_date:    form.travelDate,
        batch_start:    selectedBatch?.start_date || "",   // ─── BATCH: audit reference
        pay_mode:       "full",
        special_req:    form.specialReq || "",
        traveler_name:  form.name,
        traveler_email: form.email,
        traveler_phone: form.phone,
        coupon_code:    coupon?.code || "",   // ─── COUPON: for reference/audit only
        stay:           pricing?.quote ? `${pricing.quote.option.name} · ${nights}N` : "",   // ─── PACKAGE PRICING: audit
      },

      theme: { color: "#7c3aed" },

      // ── Step 3: Hand the signature to the server.
      // The browser NEVER writes to Bookings or Payments. verify-razorpay-payment
      // re-computes the HMAC and calls confirm_razorpay_booking, which flips the
      // booking to paid and inserts the Payments row atomically — same path iOS
      // and Flutter use.
      handler: async function (response) {
        setPaying(false)
        setVerifying(true)

        try {
          const { data: { session } } = await supabase.auth.getSession()

          const res = await fetch(`${FUNCTIONS_BASE}/verify-razorpay-payment`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${session?.access_token}`,
            },
            body: JSON.stringify({
              booking_id:          booking_id,
              razorpay_order_id:   response.razorpay_order_id,
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_signature:  response.razorpay_signature,
            }),
          })

          const data = await res.json()

          if (!res.ok || !data.success) {
            // The money may well have been captured — razorpay-webhook is the
            // server-side backstop. Never tell the user the payment failed here,
            // or they will pay twice.
            console.error("Verification failed:", data)
            setVerifying(false)
            setVerifyError(
              "Your payment went through, but we couldn't confirm the booking automatically. " +
              "Our team will confirm it shortly — please don't pay again."
            )
            return
          }

          setVerifying(false)
          setSuccess(true)
          window.scrollTo(0, 0)

        } catch (err) {
          console.error("Verification request failed:", err)
          setVerifying(false)
          setVerifyError(
            "Your payment went through, but we couldn't reach our servers to confirm it. " +
            "Our team will confirm your booking shortly — please don't pay again."
          )
        }
      },

      modal: {
        ondismiss: () => setPaying(false),
      },
    }

    const rzp = new window.Razorpay(options)
    rzp.on("payment.failed", (resp) => {
      console.error("Payment failed:", resp.error)
      alert(`Payment failed: ${resp.error.description}`)
      setPaying(false)
    })
    rzp.open()
  }

  // ─── Loading ──────────────────────────────────────────────────────────────
  if (loading) return (
    <div className="min-h-screen bg-[#f7f1ff] flex items-center justify-center">
      <div className="w-10 h-10 border-2 border-violet-200 border-t-violet-600 rounded-full animate-spin" />
    </div>
  )

  if (!trip) return (
    <div className="min-h-screen bg-[#f7f1ff] flex flex-col items-center justify-center px-6 text-center">
      <div className="text-6xl mb-5">🗺️</div>
      <h1 className="text-2xl font-black text-slate-900 mb-2">Trip not found</h1>
      <Link to="/itineraries" className="mt-4 text-violet-700 font-semibold hover:underline">← Browse all trips</Link>
    </div>
  )

  // ─── Verifying screen ─────────────────────────────────────────────────────
  if (verifying) return (
    <div className="min-h-screen bg-[#f7f1ff]">
      <Navbar />
      <div className="max-w-xl mx-auto px-6 pt-32 pb-20 text-center">
        <div className="bg-white rounded-3xl border border-violet-100 shadow-sm p-12">
          <div className="w-12 h-12 border-2 border-violet-200 border-t-violet-600 rounded-full animate-spin mx-auto mb-6" />
          <h1 className="text-2xl font-black text-slate-900 mb-2">Confirming your booking…</h1>
          <p className="text-slate-500 text-sm">Payment received. Please don't close this window.</p>
        </div>
      </div>
    </div>
  )

  // ─── Success screen ───────────────────────────────────────────────────────
  if (success) return (
    <div className="min-h-screen bg-[#f7f1ff]">
      <Navbar />
      <div className="max-w-xl mx-auto px-6 pt-32 pb-20 text-center">
        <div className="bg-white rounded-3xl border border-violet-100 shadow-sm p-12">
          <div className="w-20 h-20 rounded-full bg-green-50 border-2 border-green-200 flex items-center justify-center mx-auto mb-6">
            <CheckCircle2 className="w-10 h-10 text-green-600" />
          </div>
          <h1 className="text-3xl font-black text-slate-900 mb-2">Booking Confirmed! 🎉</h1>
          <p className="text-slate-500 mb-2">A confirmation has been sent to <strong>{form.email}</strong></p>
          <p className="text-slate-500 text-sm mb-8">Our team will reach out on <strong>+91 {form.phone}</strong> within 24 hours.</p>

          <div className="rounded-2xl bg-[#f8f5ff] border border-violet-100 p-5 text-left mb-8">
            <p className="text-xs font-bold uppercase tracking-widest text-violet-600 mb-3">Booking Summary</p>
            <div className="space-y-2 text-sm">
              <div className="flex justify-between"><span className="text-slate-500">Trip</span><span className="font-semibold text-slate-800">{trip.title}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">Travellers</span><span className="font-semibold text-slate-800">{travelers}</span></div>
              {pricing?.quote && (
                <div className="flex justify-between"><span className="text-slate-500">Stay</span><span className="font-semibold text-slate-800">{pricing.quote.option.name} · {pricing.quote.nights}N</span></div>
              )}
              <div className="flex justify-between">
                <span className="text-slate-500">{usesMatrix ? "Check-in" : selectedBatch ? "Departure" : "Travel Date"}</span>
                <span className="font-semibold text-slate-800">
                  {usesMatrix
                    ? `${fmtBatchDate(form.travelDate)}${pricing?.quote?.checkOut ? ` – ${fmtBatchDate(pricing.quote.checkOut)}` : ""}`
                    : selectedBatch ? batchLabel(selectedBatch) : fmtBatchDate(form.travelDate)}
                </span>
              </div>
              {coupon && (
                <div className="flex justify-between"><span className="text-slate-500">Coupon ({coupon.code})</span><span className="font-semibold text-green-700">−{formatINR(pricing.couponDiscount)}</span></div>
              )}
              <div className="flex justify-between border-t border-violet-100 pt-2 mt-2">
                <span className="text-slate-500">Amount Paid</span>
                <span className="font-black text-violet-700 text-base">{formatINR(pricing.grandTotal)}</span>
              </div>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-3">
            <Link to={`/itinerary/${trip.slug}`}
              className="flex-1 text-center rounded-2xl border border-violet-200 text-violet-700 px-5 py-3 text-sm font-semibold hover:bg-violet-50 transition">
              View Itinerary
            </Link>
            <Link to="/"
              className="flex-1 text-center rounded-2xl bg-slate-950 text-white px-5 py-3 text-sm font-semibold hover:bg-slate-800 transition">
              Back to Home
            </Link>
          </div>
        </div>
      </div>
    </div>
  )

  // ─── Display helpers for the redesigned layout (no effect on pricing/booking) ──
  const checkInDate  = form.travelDate || selectedBatch?.start_date || ""
  const itineraryCheckOutDate = !usesMatrix && form.travelDate
    ? addDays(form.travelDate, itineraryNightCount(trip))
    : ""
  const checkOutDate = usesMatrix
    ? (quote?.ok ? quote.checkOut : "")
    : (selectedBatch?.end_date || itineraryCheckOutDate)
  const nameOk  = form.name.trim().length > 1
  const emailOk = /\S+@\S+\.\S+/.test(form.email)
  const phoneOk = form.phone.length === 10
  const seatCap = selectedBatch && seatsLeft(selectedBatch) != null ? seatsLeft(selectedBatch) : null
  const maxTravellers = Math.min(trip.max_group_size || 20, seatCap ?? Infinity)
  const scrollTo = (id) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" })

  return (
    <div className="min-h-screen bg-[#f7f1ff] font-sans">
      <style dangerouslySetInnerHTML={{ __html: `
        @keyframes fadeInUp { from{opacity:0;transform:translateY(16px)} to{opacity:1;transform:translateY(0)} }
        .fade-up { animation: fadeInUp 0.5s ease-out both; }
        .shimmer-button {
          background: linear-gradient(90deg,#7c3aed,#a78bfa,#7c3aed);
          background-size: 200% 100%;
          animation: shimmer 3s linear infinite;
        }
        @keyframes shimmer { 0%{background-position:-200% 0} 100%{background-position:200% 0} }
        .input-field {
          width: 100%; border-radius: 0.875rem; border: 1.5px solid #e9e5f5;
          padding: 0.8rem 1rem; font-size: 0.875rem; outline: none;
          background: white; color: #1a1a1a; transition: border-color 0.2s, box-shadow 0.2s;
        }
        .input-field::placeholder { color: #a8a3b8; }
        .input-field:focus { border-color: #7c3aed; box-shadow: 0 0 0 4px rgba(124,58,237,0.08); }
        .input-field.valid { border-color: #a78bfa; }
        .input-field.error { border-color: #ef4444; }
        .field-label { font-size: 0.6875rem; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: #9893a8; margin-bottom: 0.45rem; display: block; }
        .scroll-mt { scroll-margin-top: 6.5rem; }
      `}} />

      <Navbar />

      <div className="w-full max-w-[1440px] mx-auto px-3 sm:px-6 lg:px-10 pt-24 pb-12">
        <div className="bg-white rounded-[32px] border border-violet-100/80 shadow-[0_30px_80px_-50px_rgba(124,58,237,0.5)]">

          {/* ── Top strip: back pill + breadcrumb ─────────────────────────────── */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 sm:px-8 lg:px-12 py-4 border-b border-violet-100/80">
            <Link to={`/itinerary/${slug}${location.search}`}
              className="inline-flex items-center gap-1.5 rounded-full border border-violet-200 px-4 py-2 text-sm font-semibold text-slate-700 hover:border-violet-400 hover:text-violet-700 transition">
              <ArrowLeft className="w-4 h-4" /> Back to trip
            </Link>
            <nav className="hidden sm:flex items-center gap-2 text-sm min-w-0">
              <Link to="/itineraries" className="text-slate-400 hover:text-violet-700 transition">Trips</Link>
              <ChevronRight className="w-3.5 h-3.5 text-slate-300 flex-shrink-0" />
              <Link to={`/itinerary/${slug}${location.search}`} className="font-semibold text-slate-600 hover:text-violet-700 transition truncate max-w-[280px]">{trip.title}</Link>
              <ChevronRight className="w-3.5 h-3.5 text-slate-300 flex-shrink-0" />
              <span className="font-semibold text-violet-700">Checkout</span>
            </nav>
          </div>

          {/* Verification fallback banner */}
          {verifyError && (
            <div className="mx-5 sm:mx-8 lg:mx-12 mt-6 rounded-2xl bg-amber-50 border border-amber-200 p-4">
              <p className="text-sm font-semibold text-amber-800 mb-1">Payment received — confirmation pending</p>
              <p className="text-xs text-amber-700 leading-relaxed">{verifyError}</p>
              <a href="https://wa.me/919039016952?text=Hi%20Hoppity%2C%20my%20payment%20went%20through%20but%20my%20booking%20isn%27t%20confirmed"
                target="_blank" rel="noopener noreferrer"
                className="inline-block mt-2 text-xs font-bold text-amber-900 underline">
                Contact us on WhatsApp →
              </a>
            </div>
          )}

          <div className="grid lg:grid-cols-[minmax(0,1fr)_420px] xl:grid-cols-[minmax(0,1fr)_460px] gap-10 xl:gap-16 px-5 sm:px-8 lg:px-12 pt-8 lg:pt-12 pb-10 lg:pb-14">

            {/* ═══ LEFT: the booking ═════════════════════════════════════════ */}
            <div className="min-w-0 fade-up">

              <p className="text-xs font-bold uppercase tracking-[0.2em] text-violet-600 mb-2">Secure checkout</p>
              <h1 className="text-4xl md:text-5xl font-black text-slate-950 tracking-tight leading-[1.05]">
                Confirm and <span style={{
                  background: "linear-gradient(135deg,#7c3aed,#a78bfa)",
                  WebkitBackgroundClip: "text", WebkitTextFillColor: "transparent", backgroundClip: "text"
                }}>book</span>
              </h1>

              {/* ── Your trip: quick tiles ──────────────────────────────────── */}
              <section className="mt-8 pt-8 border-t border-violet-100">
                <h2 className="text-xl font-bold text-slate-900 mb-4">Your trip</h2>
                <div className={`grid grid-cols-1 sm:grid-cols-2 ${usesMatrix ? "xl:grid-cols-3" : ""} gap-3`}>

                  {/* Travellers tile with inline stepper */}
                  <div className="rounded-2xl bg-[#f7f3ff] px-4 py-3.5 flex items-center justify-between gap-3">
                    <div>
                      <p className="text-xs text-slate-500">Travellers</p>
                      <p className="text-base font-semibold text-slate-900">{travelers} traveller{travelers > 1 ? "s" : ""}</p>
                      <p className="text-[11px] text-slate-400 mt-0.5 flex items-center gap-1">
                        <Users className="w-3 h-3" />
                        {seatCap != null ? `${seatCap} left in this batch` : trip.max_group_size ? `Max ${trip.max_group_size}` : "Group booking"}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button onClick={() => setTravelers(t => Math.max(1, t - 1))} disabled={travelers <= 1} aria-label="Fewer travellers"
                        className="w-9 h-9 rounded-full bg-white border border-violet-200 text-violet-700 font-black text-lg flex items-center justify-center hover:border-violet-400 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed">−</button>
                      <button
                        onClick={() => setTravelers(t => {
                          // BATCH: cap at the selected batch's remaining seats, if any.
                          const batchCap = selectedBatch && seatsLeft(selectedBatch) != null ? seatsLeft(selectedBatch) : Infinity
                          const cap = Math.min(trip.max_group_size || 20, batchCap)
                          return Math.min(cap, t + 1)
                        })}
                        disabled={travelers >= maxTravellers} aria-label="More travellers"
                        className="w-9 h-9 rounded-full bg-violet-600 text-white font-black text-lg flex items-center justify-center hover:bg-violet-700 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed">+</button>
                    </div>
                  </div>

                  {/* Dates tile */}
                  <button type="button" onClick={() => scrollTo("dates")}
                    className="text-left rounded-2xl bg-[#f7f3ff] px-4 py-3.5 flex items-center justify-between gap-3 hover:bg-violet-100/70 transition cursor-pointer">
                    <div className="min-w-0">
                      <p className="text-xs text-slate-500">{tripHasBatches ? (usesMatrix ? "Batch & check-in" : "Departure") : usesMatrix ? "Check-in" : "Travel date"}</p>
                      <p className={`text-base font-semibold truncate ${checkInDate ? "text-slate-900" : "text-slate-400"}`}>
                        {checkInDate
                          ? (checkOutDate ? `${fmtBatchDate(checkInDate, false)} – ${fmtBatchDate(checkOutDate)}` : fmtBatchDate(checkInDate))
                          : tripHasBatches ? "Pick a batch" : "Pick a date"}
                      </p>
                    </div>
                    <Pencil className="w-4 h-4 text-violet-500 flex-shrink-0" />
                  </button>

                  {/* Stay tile (package trips) */}
                  {usesMatrix && (
                    <button type="button" onClick={() => scrollTo("stay")}
                      className="text-left rounded-2xl bg-[#f7f3ff] px-4 py-3.5 flex items-center justify-between gap-3 hover:bg-violet-100/70 transition cursor-pointer sm:col-span-2 xl:col-span-1">
                      <div className="min-w-0">
                        <p className="text-xs text-slate-500">Stay</p>
                        <p className="text-base font-semibold text-slate-900 truncate">
                          {pricing?.quote ? `${pricing.quote.option.name} · ${nights}N` : `${nights || "–"} night${nights > 1 ? "s" : ""}`}
                        </p>
                      </div>
                      <Pencil className="w-4 h-4 text-violet-500 flex-shrink-0" />
                    </button>
                  )}
                </div>
              </section>

              {/* ── PACKAGE PRICING: stay type + nights ───────────────────────── */}
              {usesMatrix && (
                <section id="stay" className="scroll-mt mt-8 pt-8 border-t border-violet-100">
                  <div className="flex flex-wrap items-end justify-between gap-2 mb-5">
                    <div>
                      <h2 className="text-xl font-bold text-slate-900">Choose your stay</h2>
                      <p className="text-xs text-slate-400 mt-1">Package prices depend on the season of your check-in date.</p>
                    </div>
                    {/* Nights as a segmented control */}
                    <div className="inline-flex flex-wrap rounded-full bg-[#f7f3ff] p-1">
                      {trip.matrix.nights.map(n => (
                        <button key={n} type="button" onClick={() => setNights(n)}
                          className={`px-4 py-1.5 rounded-full text-sm font-semibold transition cursor-pointer ${
                            n === nights ? "bg-violet-600 text-white shadow-sm" : "text-slate-600 hover:text-violet-700"}`}>
                          {n} Night{n > 1 ? "s" : ""}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 2xl:grid-cols-3 gap-3">
                    {trip.matrix.options.map(o => {
                      // Season-aware: with a date → that season's price; without → lowest ("from").
                      const oq     = quotePackage(trip.matrix, { optionId: o.id, nights, travelers: 1, checkIn: form.travelDate || null })
                      const price  = oq.ok ? oq.unitPrice : null
                      const active = o.id === stayOptionId
                      const off    = price == null
                      return (
                        <button key={o.id} type="button" disabled={off}
                          onClick={() => { setStayOptionId(o.id); setErrors(e => ({ ...e, stay: null })) }}
                          className={`text-left rounded-2xl border-[1.5px] p-4 transition ${
                            active ? "border-violet-500 bg-violet-50/60"
                            : off  ? "border-slate-100 bg-slate-50 opacity-60 cursor-not-allowed"
                            :        "border-violet-100 bg-white hover:border-violet-300 cursor-pointer"}`}>
                          <div className="flex items-start justify-between gap-2">
                            <span className="flex items-center gap-2 text-sm font-bold text-slate-900">
                              <BedDouble className="w-4 h-4 text-violet-500 flex-shrink-0" />{o.name}
                            </span>
                            <span className={`w-5 h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 ${active ? "border-violet-600 bg-violet-600" : "border-slate-300"}`}>
                              {active && <Check className="w-3 h-3 text-white" strokeWidth={3} />}
                            </span>
                          </div>
                          <p className="text-xs mt-2 text-slate-500">
                            {off
                              ? (oq.reason === "out_of_season" ? "Not open on these dates" : `Not offered for ${nights} night${nights > 1 ? "s" : ""}${oq.season ? ` in ${oq.season.name}` : ""}`)
                              : <>
                                  {oq.estimate && "from "}
                                  <span className="text-base font-bold text-slate-900">{formatINR(price)}</span>
                                  {o.per === "unit" ? ` / room · sleeps ${o.capacity}` : " / person"}
                                </>}
                          </p>
                        </button>
                      )
                    })}
                  </div>
                  {errors.stay && <p className="text-xs text-red-500 mt-2">{errors.stay}</p>}
                  {pricing?.quote?.option.per === "unit" && (
                    <p className="text-xs text-slate-500 mt-3">
                      {travelers} traveller{travelers > 1 ? "s" : ""} → {pricing.quote.units} room{pricing.quote.units > 1 ? "s" : ""} needed
                    </p>
                  )}
                </section>
              )}

              {/* ── Dates: BATCH picker / free date ───────────────────────────── */}
              <section id="dates" className="scroll-mt mt-8 pt-8 border-t border-violet-100">
                {tripHasBatches ? (
                  <>
                    <h2 className="text-xl font-bold text-slate-900 mb-5">Choose a departure batch</h2>
                    {openBatches.length === 0 ? (
                      <div className="rounded-2xl bg-amber-50 border border-amber-200 p-4 text-sm text-amber-800 leading-relaxed">
                        No open departures for this trip right now.{" "}
                        <a href={`https://wa.me/919039016952?text=Hi%20Hoppity%2C%20I%27d%20like%20upcoming%20batch%20dates%20for%20${encodeURIComponent(trip.title)}`}
                          target="_blank" rel="noopener noreferrer" className="font-bold underline text-amber-900">
                          Ask us about upcoming dates →
                        </a>
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 2xl:grid-cols-3 gap-3">
                        {openBatches.map((b, i) => {
                          const left   = seatsLeft(b)
                          const full   = left != null && left <= 0
                          const active = i === selectedBatchIdx
                          return (
                            <button key={i} type="button" disabled={full} onClick={() => chooseBatch(i, b)}
                              className={`text-left rounded-2xl border-[1.5px] p-4 transition ${
                                active ? "border-violet-500 bg-violet-50/60"
                                : full  ? "border-slate-100 bg-slate-50 opacity-60 cursor-not-allowed"
                                :         "border-violet-100 bg-white hover:border-violet-300 cursor-pointer"}`}>
                              <div className="flex items-start justify-between gap-2">
                                <span className="flex items-center gap-2 text-sm font-bold text-slate-900">
                                  <CalendarDays className="w-4 h-4 text-violet-500 flex-shrink-0" />{batchLabel(b)}
                                </span>
                                <span className={`w-5 h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 ${active ? "border-violet-600 bg-violet-600" : "border-slate-300"}`}>
                                  {active && <Check className="w-3 h-3 text-white" strokeWidth={3} />}
                                </span>
                              </div>
                              {left != null && (
                                <p className={`text-xs mt-2 font-medium ${full ? "text-red-500" : left <= 3 ? "text-amber-600" : "text-slate-400"}`}>
                                  {full ? "Fully booked" : `${left} seat${left > 1 ? "s" : ""} left`}
                                </p>
                              )}
                            </button>
                          )
                        })}
                      </div>
                    )}

                    {/* BATCH + PACKAGE PRICING: choose your own check-in date inside the batch */}
                    {pickInBatch && (
                      <div className="mt-5 grid sm:grid-cols-2 gap-4 items-start rounded-2xl bg-[#f7f3ff] p-4">
                        <div>
                          <label className="field-label">Your check-in date *</label>
                          <input type="date" className={`input-field ${errors.travelDate ? "error" : ""}`}
                            min={batchMin}
                            max={batchMax >= batchMin ? batchMax : batchMin}
                            value={form.travelDate}
                            onChange={e => { setForm({ ...form, travelDate: e.target.value }); setErrors(er => ({ ...er, travelDate: null })) }} />
                        </div>
                        <div className="sm:pt-6 text-xs leading-relaxed">
                          <p className="text-slate-500">
                            Any date from {fmtBatchDate(batchMin)} to {fmtBatchDate(batchMax >= batchMin ? batchMax : batchMin)} for a {nights}-night stay.
                          </p>
                          {form.travelDate && quote && (
                            quote.ok ? (
                              <p className="text-slate-700 mt-1">
                                Check-out {fmtBatchDate(quote.checkOut)}
                                {quote.season && <> · <span className="font-semibold text-violet-700">{quote.season.name} rate</span></>}
                              </p>
                            ) : !errors.travelDate && (
                              <p className="text-amber-700 mt-1">{quoteMessage(quote.reason)}</p>
                            )
                          )}
                        </div>
                      </div>
                    )}
                    {errors.travelDate && <p className="text-xs text-red-500 mt-2">{errors.travelDate}</p>}
                  </>
                ) : (
                  <>
                    <h2 className="text-xl font-bold text-slate-900 mb-5">{usesMatrix ? "When do you check in?" : "When would you like to travel?"}</h2>
                    <div className="grid sm:grid-cols-2 gap-4 items-start">
                      <div>
                        <label className="field-label">{usesMatrix ? "Check-in date *" : "Preferred travel date *"}</label>
                        <input type="date" className={`input-field ${errors.travelDate ? "error" : ""}`}
                          min={window_ && window_.first > todayLocal() ? window_.first : todayLocal()}
                          max={window_?.last || undefined}
                          value={form.travelDate}
                          onChange={e => { setForm({ ...form, travelDate: e.target.value }); setErrors(er => ({ ...er, travelDate: null })) }} />
                        {errors.travelDate && <p className="text-xs text-red-500 mt-1.5">{errors.travelDate}</p>}
                      </div>
                      <div>
                        <label className="field-label">{usesMatrix ? "Check-out date" : "End date"}</label>
                        {usesMatrix ? (
                          <>
                            <input type="date" className="input-field bg-slate-50" value={quote?.ok ? quote.checkOut : ""} readOnly />
                            {form.travelDate && quote && !quote.ok && !errors.travelDate && (
                              <p className="text-xs text-amber-700 mt-1.5">{quoteMessage(quote.reason)}</p>
                            )}
                          </>
                        ) : (
                          <input type="date" className="input-field bg-slate-50" value={itineraryCheckOutDate} readOnly />
                        )}
                      </div>
                    </div>
                  </>
                )}
              </section>

              {/* ── Lead traveller details ────────────────────────────────────── */}
              <section className="mt-8 pt-8 border-t border-violet-100">
                <h2 className="text-xl font-bold text-slate-900">Lead traveller</h2>
                <p className="text-xs text-slate-400 mt-1 mb-5">We'll send your confirmation and trip updates here.</p>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-5">
                  <div className="sm:col-span-2">
                    <label className="field-label">Full name *</label>
                    <div className="relative">
                      <input className={`input-field !pr-10 ${errors.name ? "error" : nameOk ? "valid" : ""}`}
                        placeholder="As per government ID"
                        value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} />
                      {nameOk && !errors.name && <Check className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-violet-600" />}
                    </div>
                    {errors.name && <p className="text-xs text-red-500 mt-1">{errors.name}</p>}
                  </div>

                  <div>
                    <label className="field-label">Email address *</label>
                    <div className="relative">
                      <input type="email" className={`input-field !pr-10 ${errors.email ? "error" : emailOk ? "valid" : ""}`}
                        placeholder="you@example.com"
                        value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} />
                      {emailOk && !errors.email && <Check className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-violet-600" />}
                    </div>
                    {errors.email && <p className="text-xs text-red-500 mt-1">{errors.email}</p>}
                  </div>

                  <div>
                    <label className="field-label">WhatsApp number *</label>
                    <div className="relative">
                      <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-sm font-semibold text-slate-500">+91</span>
                      <input type="tel" maxLength={10}
                        className={`input-field !pl-12 !pr-10 ${errors.phone ? "error" : phoneOk ? "valid" : ""}`}
                        placeholder="10-digit number"
                        value={form.phone}
                        onChange={e => setForm({ ...form, phone: e.target.value.replace(/\D/g, "") })} />
                      {phoneOk && !errors.phone && <Check className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-violet-600" />}
                    </div>
                    {errors.phone && <p className="text-xs text-red-500 mt-1">{errors.phone}</p>}
                  </div>

                  <div className="sm:col-span-2">
                    <label className="field-label">Special requests <span className="normal-case tracking-normal font-normal">(optional)</span></label>
                    <textarea rows={3} className="input-field resize-none"
                      placeholder="Dietary needs, accessibility requirements, celebrations, etc."
                      value={form.specialReq} onChange={e => setForm({ ...form, specialReq: e.target.value })} />
                  </div>
                </div>
              </section>

              {/* ── Included + trust ─────────────────────────────────────────── */}
              {trip.inclusions?.length > 0 && (
                <section className="mt-8 pt-8 border-t border-violet-100">
                  <h2 className="text-xl font-bold text-slate-900 mb-4">What's included</h2>
                  <div className="grid sm:grid-cols-2 gap-x-6 gap-y-2.5">
                    {trip.inclusions.slice(0, 6).map((item, i) => (
                      <div key={i} className="flex items-start gap-2">
                        <CheckCircle2 className="w-4 h-4 text-violet-600 mt-0.5 flex-shrink-0" />
                        <p className="text-sm text-slate-600 leading-relaxed">{item}</p>
                      </div>
                    ))}
                  </div>
                  {trip.inclusions.length > 6 && (
                    <Link to={`/itinerary/${slug}`} className="inline-block mt-3 text-xs text-violet-600 font-semibold hover:underline">
                      +{trip.inclusions.length - 6} more inclusions →
                    </Link>
                  )}
                </section>
              )}

              <div className="mt-8 flex flex-wrap gap-x-6 gap-y-2 text-xs font-semibold text-slate-500">
                <span className="flex items-center gap-1.5"><Shield className="w-4 h-4 text-green-600" /> 100% secure payment</span>
                <span className="flex items-center gap-1.5"><CheckCircle2 className="w-4 h-4 text-violet-600" /> Instant confirmation</span>
                <span className="flex items-center gap-1.5"><Lock className="w-4 h-4 text-blue-600" /> Data encrypted</span>
              </div>
            </div>

            {/* ═══ RIGHT: summary card (sticky) ═════════════════════════════ */}
            <aside className="min-w-0 fade-up" style={{ animationDelay: "0.08s" }}>
              <div className="lg:sticky lg:top-24 space-y-4">
                <div className="rounded-[28px] border border-violet-100 bg-white p-5 sm:p-6 shadow-[0_24px_60px_-35px_rgba(124,58,237,0.45)]">

                  {/* Trip header */}
                  <div className="flex gap-4">
                    <div className="relative w-28 h-28 sm:w-32 sm:h-32 rounded-2xl overflow-hidden flex-shrink-0 bg-gradient-to-br from-violet-600 to-purple-900">
                      {trip.image?.[0] && <img src={trip.image[0]} alt={trip.title} className="absolute inset-0 w-full h-full object-cover" />}
                    </div>
                    <div className="min-w-0 flex flex-col">
                      {trip.tag && <span className="self-start rounded-full bg-violet-50 text-violet-700 px-2.5 py-0.5 text-[11px] font-bold mb-1.5">{trip.tag}</span>}
                      <h3 className="text-base font-bold text-slate-900 leading-snug line-clamp-2">{trip.title}</h3>
                      <p className="text-xs text-slate-500 mt-1 flex items-center gap-1"><MapPin className="w-3 h-3" />{trip.location}</p>
                      <p className="text-xs text-slate-500 mt-0.5 flex items-center gap-1"><Clock className="w-3 h-3" />{trip.duration_display || trip.duration}</p>
                      {trip.rating > 0 && (
                        <p className="mt-auto pt-2 text-xs text-slate-600 flex items-center gap-1">
                          <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" />
                          <span className="font-bold text-slate-900">{Number(trip.rating).toFixed(1)}</span>
                          {trip.review_count > 0 && <span className="text-slate-400">({trip.review_count} reviews)</span>}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Trip facts box */}
                  <div className="mt-5 rounded-2xl bg-[#f7f3ff] p-4 grid grid-cols-2 gap-y-4">
                    <div className="flex gap-2.5 pr-3 border-r border-violet-200/70">
                      <CalendarDays className="w-4 h-4 text-violet-500 mt-0.5 flex-shrink-0" />
                      <div className="min-w-0">
                        <p className="text-[11px] text-slate-500">{usesMatrix ? "Check-in" : "Start"}</p>
                        <p className={`text-sm font-semibold ${checkInDate ? "text-slate-900" : "text-slate-400"}`}>{checkInDate ? fmtBatchDate(checkInDate) : "—"}</p>
                      </div>
                    </div>
                    <div className="flex gap-2.5 pl-4">
                      <CalendarDays className="w-4 h-4 text-violet-500 mt-0.5 flex-shrink-0" />
                      <div className="min-w-0">
                        <p className="text-[11px] text-slate-500">{usesMatrix ? "Check-out" : "End"}</p>
                        <p className={`text-sm font-semibold ${checkOutDate ? "text-slate-900" : "text-slate-400"}`}>{checkOutDate ? fmtBatchDate(checkOutDate) : "—"}</p>
                      </div>
                    </div>
                    <div className="flex gap-2.5 pr-3 border-r border-violet-200/70">
                      <User className="w-4 h-4 text-violet-500 mt-0.5 flex-shrink-0" />
                      <div>
                        <p className="text-[11px] text-slate-500">Travellers</p>
                        <p className="text-sm font-semibold text-slate-900">{travelers}</p>
                      </div>
                    </div>
                    <div className="flex gap-2.5 pl-4">
                      {usesMatrix ? <BedDouble className="w-4 h-4 text-violet-500 mt-0.5 flex-shrink-0" /> : <Clock className="w-4 h-4 text-violet-500 mt-0.5 flex-shrink-0" />}
                      <div className="min-w-0">
                        <p className="text-[11px] text-slate-500">{usesMatrix ? "Stay" : "Duration"}</p>
                        <p className="text-sm font-semibold text-slate-900 leading-snug">
                          {usesMatrix ? (pricing?.quote ? `${pricing.quote.option.name} · ${nights}N` : "—") : (trip.duration_display || trip.duration || "—")}
                        </p>
                      </div>
                    </div>
                  </div>

                  {/* Price details */}
                  {pricing && (
                    <>
                      <h3 className="mt-6 mb-3 text-lg font-bold text-slate-900">Price details</h3>
                      <div className="text-sm">
                        {usesMatrix ? (
                          pricing.quote ? (
                            <div className="flex justify-between py-2">
                              <span className="text-slate-500">
                                {formatINR(pricing.quote.unitPrice)} × {pricing.quote.units}{" "}
                                {pricing.quote.option.per === "unit"
                                  ? `room${pricing.quote.units > 1 ? "s" : ""}`
                                  : `traveller${pricing.quote.units > 1 ? "s" : ""}`}
                                {pricing.quote.season && <span className="block text-[11px] text-violet-600">{pricing.quote.season.name} rate</span>}
                                {pricing.isEstimate && <span className="block text-[11px] text-slate-400">Lowest rate — pick a date for your season's price</span>}
                              </span>
                              <span className="font-semibold text-slate-800">{formatINR(pricing.baseTotal)}</span>
                            </div>
                          ) : (
                            <p className="py-2 text-xs text-slate-400">
                              {quote && !quote.ok ? quoteMessage(quote.reason) : "Choose a stay to see the price."}
                            </p>
                          )
                        ) : (
                          <div className="flex justify-between py-2">
                            <span className="text-slate-500">{formatINR(pricing.basePerPerson)} × {travelers} traveller{travelers > 1 ? "s" : ""}</span>
                            <span className="font-semibold text-slate-800">{formatINR(pricing.baseTotal)}</span>
                          </div>
                        )}

                        {pricing.gstIncluded ? (
                          <div className="flex items-center justify-between py-2">
                            <span className="text-slate-500">Taxes & fees</span>
                            <span className="text-xs font-semibold text-green-700 flex items-center gap-1">
                              <CheckCircle2 className="w-3.5 h-3.5" /> GST included
                            </span>
                          </div>
                        ) : (
                          <>
                            <button onClick={() => setShowBreakdown(b => !b)}
                              className="w-full flex items-center justify-between py-2 cursor-pointer group">
                              <span className="text-slate-500 flex items-center gap-1 group-hover:text-violet-700 transition">
                                Taxes & fees {showBreakdown ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                              </span>
                              <span className="font-semibold text-slate-800">{formatINR(pricing.taxesAndFees)}</span>
                            </button>
                            {showBreakdown && (
                              <div className="flex justify-between pl-3 pb-2 text-xs">
                                <span className="text-slate-400">GST ({GST_PERCENT}%)</span>
                                <span className="text-slate-600">{formatINR(pricing.gst)}</span>
                              </div>
                            )}
                          </>
                        )}

                        {coupon && (
                          <div className="flex items-center justify-between py-2">
                            <span className="text-slate-500 flex items-center gap-1.5">
                              Coupon <span className="rounded-md bg-green-50 text-green-700 px-1.5 py-0.5 text-[11px] font-bold">{coupon.code}</span>
                              <button onClick={removeCoupon} title="Remove coupon" className="text-slate-400 hover:text-red-500 cursor-pointer">
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </span>
                            <span className="font-semibold text-green-700">−{formatINR(pricing.couponDiscount)}</span>
                          </div>
                        )}

                        {/* ─── COUPON: input ───────────────────────────────────── */}
                        {pricing.hasPricing && !coupon && (
                          <div className="py-2">
                            <div className="flex gap-2">
                              <input
                                className={`input-field !py-2.5 !text-sm uppercase ${couponError ? "error" : ""}`}
                                placeholder="Coupon code"
                                value={couponCode}
                                onChange={e => { setCouponCode(e.target.value.toUpperCase()); setCouponError(null) }}
                                onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); applyCoupon() } }}
                              />
                              <button onClick={applyCoupon} disabled={couponLoading || !couponCode.trim()}
                                className={`px-4 rounded-xl text-sm font-bold transition ${couponLoading || !couponCode.trim() ? "bg-violet-100 text-violet-300 cursor-not-allowed" : "bg-violet-600 text-white hover:bg-violet-700 cursor-pointer"}`}>
                                {couponLoading ? "…" : "Apply"}
                              </button>
                            </div>
                            {couponError && <p className="text-xs text-red-500 mt-1">{couponError}</p>}
                          </div>
                        )}

                        {/* Total */}
                        <div className="mt-2 flex items-center justify-between rounded-xl bg-violet-50 px-3.5 py-3">
                          <span className="font-semibold text-slate-900">
                            {pricing.isEstimate ? "From" : "Total"} <span className="font-normal text-slate-500 text-xs">({pricing.gstIncluded ? "GST incl." : "incl. taxes"})</span>
                          </span>
                          <span className="text-lg font-black text-violet-700">{formatINR(pricing.grandTotal)}</span>
                        </div>
                      </div>

                      {/* Pay button */}
                      {pricing.hasPricing ? (
                        <button onClick={handlePay} disabled={paying}
                          className={`shimmer-button w-full mt-5 py-4 rounded-2xl text-white font-black text-base cursor-pointer transition ${paying ? "opacity-70 cursor-not-allowed" : "hover:shadow-xl hover:shadow-violet-300/50 hover:-translate-y-0.5"}`}>
                          {paying
                            ? <span className="flex items-center justify-center gap-2">
                                <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                                Opening Payment...
                              </span>
                            : usesMatrix && !pricing.quote
                              ? "Continue →"
                              : `Pay ${formatINR(pricing.grandTotal)} →`
                          }
                        </button>
                      ) : (
                        <a href={`https://wa.me/919039016952?text=Hi%20Hoppity%2C%20I%27d%20like%20a%20quote%20for%20${encodeURIComponent(trip.title)}`}
                          target="_blank" rel="noopener noreferrer"
                          className="flex items-center justify-center gap-2 w-full mt-5 py-4 rounded-2xl bg-slate-900 text-white font-black text-base hover:bg-slate-700 transition">
                          💬 Request a Price Quote
                        </a>
                      )}

                      <p className="mt-3 flex items-center justify-center gap-1.5 text-[11px] text-slate-400">
                        <Lock className="w-3 h-3" /> Secured by Razorpay · UPI, Cards, Net Banking
                      </p>
                    </>
                  )}
                </div>

                {/* WhatsApp help */}
                <a href="https://wa.me/919039016952?text=Hi%20Hoppity%2C%20I%20need%20help%20with%20my%20booking"
                  target="_blank" rel="noopener noreferrer"
                  className="flex items-center justify-center gap-2 w-full py-3 rounded-2xl border border-green-200 bg-green-50 text-green-800 text-sm font-semibold hover:bg-green-100 transition">
                  💬 Need help? Chat with us
                </a>
              </div>
            </aside>
          </div>
        </div>
      </div>

      {/* Footer */}
      <footer className="py-8 text-center text-xs text-slate-400">
        <p>© 2026 Hoppity — Discover Real India</p>
        <a href="mailto:sales@hoppity.in" className="mt-1 block hover:text-violet-600 transition">sales@hoppity.in</a>
      </footer>
    </div>
  )
}