import { useState, useEffect, useRef } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import {
  LogOut, Camera, MapPin, Calendar, Users, Star,
  Bookmark, MessageSquare, Heart, Clock, Edit3,
  Check, X, PenSquare, ArrowRight, Award, AlertTriangle,
  BadgeCheck, Handshake, ShieldCheck, Crown, Film,
  LayoutGrid, Settings, Play,
} from 'lucide-react'
import { supabase } from '../lib/supabase'
import { AVATAR_BUCKET, avatarPath } from '../lib/storage'
import { useAuth } from '../hooks/useAuth'
import { useProfile } from '../hooks/useProfile'
import Navbar from '../components/Navbar'
import AdminApplications from '../components/AdminApplications'
import ReelsGrid from '../components/ReelsGrid'
import ReelUploadModal from '../components/ReelUploadModal'
import { REEL_COLS, byCreator, hydrateReels, fetchCanPostReels, fmtCount } from '../lib/reels'
import ReelThumb from '../components/ReelThumb'
import bannerImg from '../assets/hero.jpg'


function badgeColors(tier) {
  switch (tier) {
    case 'gold':    return { bg: '#FEF3C7', border: '#F59E0B', text: '#B45309' }
    case 'silver':  return { bg: '#EFF6FF', border: '#3B82F6', text: '#1D4ED8' }
    case 'special': return { bg: '#F7F1FF', border: '#7C3AED', text: '#5B21B6' }
    default:        return { bg: '#F9FAFB', border: '#D1D5DB', text: '#374151' }
  }
}

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`

// Bookings has two independent state columns:
//   status         → confirmed | cancelled                     (the booking)
//   payment_status → pending | paid | failed | refunded | na    (the money)
// pay_mode (advance | full) decides how much of total_amount was due at checkout.
function bookingMoney(b) {
  const total     = Number(b.total_amount || 0)
  const advance   = Number(b.advance_amount || 0)
  const isAdvance = b.pay_mode === 'advance' && advance > 0
  const expected  = isAdvance ? advance : total                 // due at checkout
  const paid      = b.payment_status === 'paid' ? expected : 0  // actually collected
  return { total, isAdvance, expected, paid }
}

const PAY = {
  paid:     { label: 'Paid',            cls: 'text-green-700 bg-green-50 border-green-200' },
  pending:  { label: 'Payment pending', cls: 'text-amber-700 bg-amber-50 border-amber-200' },
  failed:   { label: 'Payment failed',  cls: 'text-red-700 bg-red-50 border-red-200' },
  refunded: { label: 'Refunded',        cls: 'text-slate-600 bg-slate-50 border-slate-200' },
  na:       { label: 'No payment due',  cls: 'text-slate-600 bg-slate-50 border-slate-200' },
}

// Every column we actually read off a Bookings row. No embeds — the Itineraries
// join is done as a second query and stitched on below, because PostgREST has to
// disambiguate three FKs on this table (Users, Tour_Schedules, Itineraries) and a
// failed inference returns `data: null` with an error nobody was reading.
const BOOKING_COLS = [
  'id',
  'status',
  'payment_status',
  'pay_mode',
  'total_amount',
  'advance_amount',
  'num_persons',
  'booking_date',
  'created_at',
  'razorpay_payment_id',
  'tour_id',
].join(',')

const TOUR_COLS = 'id,title,cover_image_url,category,location,duration_display,slug'

const POST_COLS = 'id,title,slug,status,category,cover_image_url,likes_count,comments_count,views_count,published_at,created_at,admin_notes'

// PostgrestBuilder is a thenable, not a real Promise — `.catch()` on it is not
// dependable. Wrap it so a throwing RPC can never take the whole load down.
const safe = (builder, fallback = { data: null, error: null }) =>
  Promise.resolve(builder).then(
    (res) => res,
    (err) => ({ ...fallback, error: err })
  )

export default function ProfilePage() {
  const { user, loading: authLoading, signOut } = useAuth()
  const { profile, setProfile } = useProfile()   // shared with Navbar
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const avatarInputRef = useRef(null)

  // Old links (?tab=reels / ?tab=stories) keep working after the rename. No ?tab → dashboard overview.
  const [tab, setTab] = useState(() => {
    const t = searchParams.get('tab')
    return ({ reels: 'content', stories: 'blogs' })[t] || t || 'overview'
  })
  const [bookings, setBookings]     = useState([])
  const [savedTours, setSavedTours] = useState([])
  const [reviews, setReviews]       = useState([])
  const [badges, setBadges]         = useState([])
  const [myPosts, setMyPosts]       = useState([])
  const [partner, setPartner]       = useState({ roles: [], applications: [] })
  const [adminInfo, setAdminInfo]   = useState(null)   // { is_founder } when this user is in public.admins
  const [myReels, setMyReels]       = useState([])
  const [canPostReels, setCanPostReels] = useState(false)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [loading, setLoading]       = useState(true)
  const [loadErrors, setLoadErrors] = useState([])   // surfaced, not swallowed
  const [editing, setEditing]       = useState(false)
  const [editForm, setEditForm]     = useState({ full_name: '', bio: '', location: '' })
  const [savingProfile, setSavingProfile] = useState(false)
  const [avatarUploading, setAvatarUploading] = useState(false)
  const [toast, setToast] = useState(null) // { msg, type: 'ok'|'err' }

  const goBack = () => {
    if (window.history.length > 2) navigate(-1)
    else navigate('/')
  }

  useEffect(() => {
    if (!authLoading && !user) navigate('/auth')
  }, [user, authLoading, navigate])

  useEffect(() => { if (user) loadAll() }, [user])

  const loadAll = async () => {
    setLoading(true)
    setLoadErrors([])
    const uid = user.id
    const errors = []

    const settled = await Promise.allSettled([
      safe(supabase.from('Users').select('*').eq('user_id', uid).single()),

      // Trips — flat fetch keyed on user_id, exactly like the iOS client does it.
      safe(
        supabase.from('Bookings')
          .select(BOOKING_COLS)
          .eq('user_id', uid)
          .order('created_at', { ascending: false })
      ),

      safe(
        supabase.from('Property_Saves')
          .select('tour_id')
          .eq('user_id', uid)
          .not('tour_id', 'is', null)
      ),

      safe(
        supabase.from('Tour_Reviews')
          .select('*, Itineraries(title,cover_image_url,slug)')
          .eq('user_id', uid)
          .order('created_at', { ascending: false })
      ),

      safe(supabase.rpc('get_my_badges', { p_user_id: uid }), { data: [] }),

      safe(
        supabase.from('Blog_Posts')
          .select(POST_COLS)
          .eq('author_id', uid)
          .order('created_at', { ascending: false })
      ),

      // Partner programme (creator / curator / property) — drives the CTA card
      safe(supabase.from('user_roles').select('role,suspended_at').eq('user_id', uid)),
      safe(
        supabase.from('partner_applications')
          .select('id,role,status,admin_notes,created_at')
          .eq('user_id', uid)
          .order('created_at', { ascending: false })
      ),

      // Admin badge — RLS only returns a row if this user is in public.admins
      safe(supabase.from('admins').select('is_founder').eq('user_id', uid).maybeSingle()),

      // Reels this user posted (own hidden ones included — RLS allows creator_id = me)
      safe(
        supabase.from('Reels')
          .select(REEL_COLS)
          .or(byCreator(uid))
          .not('video_url', 'is', null)
          .order('created_at', { ascending: false })
      ),
    ])

    // Normalise: allSettled wraps in { status, value }; safe() guarantees a
    // { data, error } shape on the happy path.
    const unwrap = (i, label) => {
      const s = settled[i]
      if (s.status === 'rejected') {
        console.error(`${label} threw:`, s.reason)
        errors.push(`${label}: ${s.reason?.message || 'request failed'}`)
        return null
      }
      const { data, error } = s.value || {}
      if (error) {
        console.error(`${label} failed:`, error)
        errors.push(`${label}: ${error.message || error.code || 'unknown error'}`)
        return null
      }
      return data
    }

    const prof        = unwrap(0, 'Profile')
    const rawBookings = unwrap(1, 'Bookings') || []
    const savedRows   = unwrap(2, 'Saved tours') || []
    const revRows     = unwrap(3, 'Reviews') || []
    const badgeRows   = unwrap(4, 'Badges') || []
    const postRows    = unwrap(5, 'Stories') || []
    const roleRows    = unwrap(6, 'Partner roles') || []
    const appRows     = unwrap(7, 'Partner applications') || []
    const adminRow    = unwrap(8, 'Admin status')
    const reelRows    = unwrap(9, 'Reels') || []

    // ── Hydrate tours for the bookings, one round-trip ─────────────────────
    // Bookings.tour_id is bigint, Itineraries.id is bigint, Bookings.id is uuid.
    // Key the lookup on String() so nothing rides on JS number coercion.
    let hydratedBookings = rawBookings.map(b => ({ ...b, Itineraries: null }))
    const tourIds = [...new Set(rawBookings.map(b => b.tour_id).filter(v => v !== null && v !== undefined))]

    if (tourIds.length > 0) {
      const { data: tours, error: tourErr } = await supabase
        .from('Itineraries')
        .select(TOUR_COLS)
        .in('id', tourIds)

      if (tourErr) {
        console.error('Itineraries hydrate failed:', tourErr)
        errors.push(`Tour details: ${tourErr.message || tourErr.code}`)
      } else {
        const byId = Object.fromEntries((tours || []).map(t => [String(t.id), t]))
        hydratedBookings = rawBookings.map(b => ({
          ...b,
          Itineraries: byId[String(b.tour_id)] || null,
        }))
      }
    }

    if (prof) {
      setProfile(prof)
      setEditForm({
        full_name: prof.full_name || '',
        bio:       prof.bio || '',
        location:  prof.location || '',
      })
    }
    setBookings(hydratedBookings)
    setReviews(revRows)
    setBadges(badgeRows)
    setMyPosts(postRows)
    setPartner({ roles: roleRows.filter(r => !r.suspended_at), applications: appRows })
    setAdminInfo(adminRow || null)
    setMyReels(await hydrateReels(reelRows, uid))
    fetchCanPostReels(uid).then(setCanPostReels)

    // ── Saved tours ───────────────────────────────────────────────────────
    const savedIds = savedRows.map(s => s.tour_id)
    if (savedIds.length > 0) {
      const { data, error } = await supabase.from('Itineraries')
        .select('id,slug,title,location,cover_image_url,category,duration_display,price_per_person')
        .in('id', savedIds).eq('is_active', true)
      if (error) {
        console.error('Saved tours hydrate failed:', error)
        errors.push(`Saved tours: ${error.message || error.code}`)
      }
      setSavedTours(data || [])
    } else {
      setSavedTours([])
    }

    setLoadErrors(errors)
    setLoading(false)
  }

  const showToast = (msg, type = 'ok') => {
    setToast({ msg, type })
    setTimeout(() => setToast(null), 3500)
  }

  const saveProfile = async () => {
    setSavingProfile(true)
    try {
      const { error } = await supabase.from('Users').update({
        full_name: editForm.full_name.trim() || null,
        bio:       editForm.bio.trim() || null,
        location:  editForm.location.trim() || null,
      }).eq('user_id', user.id)
      if (error) throw error
      setProfile(p => ({ ...p, ...editForm }))
      setEditing(false)
      showToast('Profile updated ✓')
    } catch (e) {
      console.error('saveProfile:', e)
      showToast('Could not save profile. Try again.', 'err')
    } finally {
      setSavingProfile(false)
    }
  }

  const uploadAvatar = async (file) => {
    if (!file) return
    if (!file.type.startsWith('image/')) {
      showToast('Please select an image file.', 'err'); return
    }
    if (file.size > 10 * 1024 * 1024) {
      showToast('Image too large. Please pick one under 10 MB.', 'err'); return
    }
    setAvatarUploading(true)
    try {
      const blob = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onerror = () => reject(new Error('Could not read file'))
        reader.onload = e => {
          const img = new window.Image()
          img.onerror = () => reject(new Error('Could not decode image'))
          img.onload = () => {
            const srcSize = Math.min(img.width, img.height)
            const sx = (img.width  - srcSize) / 2
            const sy = (img.height - srcSize) / 2
            const out = Math.min(512, srcSize)   // never upscale

            const canvas = document.createElement('canvas')
            canvas.width = out
            canvas.height = out

            const ctx = canvas.getContext('2d')
            ctx.imageSmoothingEnabled = true
            ctx.imageSmoothingQuality = 'high'
            ctx.drawImage(img, sx, sy, srcSize, srcSize, 0, 0, out, out)

            canvas.toBlob(b => {
              if (!b) reject(new Error('Canvas produced empty blob'))
              else resolve(b)
            }, 'image/jpeg', 0.9)
          }
          img.src = e.target.result
        }
        reader.readAsDataURL(file)
      })

      const path = avatarPath(user.id)          // profilepic/<uid>.jpg

      const { error: uploadError } = await supabase.storage
        .from(AVATAR_BUCKET)
        .upload(path, blob, { contentType: 'image/jpeg', upsert: true })
      if (uploadError) throw uploadError

      const { data: pub } = supabase.storage.from(AVATAR_BUCKET).getPublicUrl(path)
      const publicUrl = `${pub.publicUrl}?t=${Date.now()}`

      const { error: dbError } = await supabase
        .from('Users')
        .update({ profile_pic: publicUrl })
        .eq('user_id', user.id)
      if (dbError) throw dbError

      setProfile(p => ({ ...p, profile_pic: publicUrl }))   // navbar updates instantly
      showToast('Photo updated ✓')
    } catch (e) {
      console.error('uploadAvatar:', e)
      showToast(e.message || 'Upload failed. Try again.', 'err')
    } finally {
      setAvatarUploading(false)
      if (avatarInputRef.current) avatarInputRef.current.value = ''
    }
  }

  const cancelBooking = async (id) => {
    if (!confirm('Cancel this booking?')) return
    const { error } = await supabase.from('Bookings').update({ status: 'cancelled' }).eq('id', id)
    if (error) {
      console.error('cancelBooking:', error)
      showToast('Could not cancel booking. Try again.', 'err')
      return
    }
    // optimistic — no full reload needed
    setBookings(p => p.map(b => (b.id === id ? { ...b, status: 'cancelled' } : b)))
    showToast('Booking cancelled')
  }

  const deleteSaved = async (tourId) => {
    const { error } = await supabase.from('Property_Saves')
      .delete().eq('user_id', user.id).eq('tour_id', tourId)
    if (error) {
      console.error('deleteSaved:', error)
      showToast('Could not remove. Try again.', 'err')
      return
    }
    setSavedTours(p => p.filter(t => t.id !== tourId))
  }

  const deletePost = async (pid) => {
    if (!confirm('Delete this draft permanently?')) return
    const { error } = await supabase.from('Blog_Posts').delete().eq('id', pid)
    if (error) {
      console.error('deletePost:', error)
      showToast('Could not delete draft. Try again.', 'err')
      return
    }
    setMyPosts(p => p.filter(x => x.id !== pid))
  }

  // My Blogs: everything this user has written (drafts, in review, published…).
  // Re-pulled whenever the tab is opened and when the browser tab regains focus,
  // so a post written in /write shows up here without a manual refresh.
  const refreshPosts = async () => {
    if (!user) return
    const { data, error } = await supabase.from('Blog_Posts')
      .select(POST_COLS).eq('author_id', user.id).order('created_at', { ascending: false })
    if (error) console.error('refreshPosts:', error)
    else setMyPosts(data || [])
  }
  useEffect(() => { if (user && tab === 'blogs') refreshPosts() }, [tab, user])
  useEffect(() => {
    const onVisible = () => { if (!document.hidden) refreshPosts() }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [user])

  if (authLoading || !user) return (
    <div className="min-h-screen bg-[#f7f1ff] flex items-center justify-center">
      <div className="w-6 h-6 border-2 border-violet-300 border-t-violet-700 rounded-full animate-spin" />
    </div>
  )

  const displayName = profile?.full_name || profile?.username || user.email?.split('@')[0] || 'Traveller'
  const firstName = displayName.split(' ')[0]
  const initials = displayName.slice(0, 2).toUpperCase()

  // Users may not have a member_since column (or it may be null on older rows).
  // auth.users.created_at is always populated, so this can never come up empty.
  const memberSince = profile?.member_since || profile?.created_at || user?.created_at

  const tripsCount = bookings.length

  // ── Dashboard numbers ─────────────────────────────────────────────────────
  const today = new Date(); today.setHours(0, 0, 0, 0)
  const upcoming = bookings
    .filter(b => b.status !== 'cancelled' && b.booking_date && new Date(b.booking_date) >= today)
    .sort((a, b) => new Date(a.booking_date) - new Date(b.booking_date))
  const reelViews = myReels.reduce((n, r) => n + (r.views_count || 0), 0)
  const publishedPosts = myPosts.filter(p => p.status === 'approved').length
  const draftPosts = myPosts.filter(p => p.status === 'draft').length

  const hour = new Date().getHours()
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'
  const greetEmoji = hour < 12 ? '☀️' : hour < 17 ? '🌤️' : '🌙'

  const TABS = [
    { id: 'overview', label: 'Overview',   Icon: LayoutGrid },
    { id: 'content',  label: 'My Content', Icon: Film,      count: myReels.length },
    { id: 'blogs',    label: 'My Blogs',   Icon: PenSquare, count: myPosts.length },
    { id: 'trips',    label: 'Trips',      Icon: Calendar,  count: tripsCount },
    { id: 'saved',    label: 'Saved',      Icon: Bookmark,  count: savedTours.length },
    { id: 'reviews',  label: 'Reviews',    Icon: Star,      count: reviews.length },
    { id: 'badges',   label: 'Badges',     Icon: Award,     count: badges.length },
    ...(adminInfo ? [{ id: 'applications', label: 'Applications', Icon: ShieldCheck }] : []),
  ]
  const activeTab = TABS.find(t => t.id === tab) || TABS[0]

  const logout = async () => {
    try { await signOut?.() } finally { navigate('/') }
  }

  const card = 'rounded-3xl bg-white ring-1 ring-slate-100 shadow-[0_8px_30px_-14px_rgba(76,29,149,0.18)]'
  const rightColumn = (
    <>
      <QuickActions canPostReels={canPostReels} onUpload={() => setUploadOpen(true)} />
      <Upcoming trips={upcoming} onSeeAll={() => setTab('trips')} card={card} />
      {memberSince && (
        <div className="rounded-3xl bg-violet-50 p-5 ring-1 ring-violet-100">
          <p className="font-serif text-3xl leading-none text-violet-300">“</p>
          <p className="mt-1 text-sm font-medium text-slate-700">Collect stories, not souvenirs.</p>
          <p className="mt-3 text-[11px] text-slate-400">
            Exploring with Hoppity since {new Date(memberSince).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}
          </p>
        </div>
      )}
    </>
  )

  return (
    <div className="relative flex h-dvh flex-col overflow-hidden bg-white">
      <Navbar />

      {toast && (
        <div className={`fixed bottom-6 left-1/2 -translate-x-1/2 z-[90] flex items-center gap-2.5 px-5 py-3 rounded-2xl shadow-xl text-sm font-semibold transition-all animate-fade-in ${
          toast.type === 'err' ? 'bg-red-600 text-white' : 'bg-slate-900 text-white'
        }`}>
          {toast.type === 'err' ? '✗' : '✓'} {toast.msg}
        </div>
      )}

      {/* Full-width app shell below the fixed Navbar */}
      <main className="relative flex min-h-0 w-full flex-1 flex-col pt-24">
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[auto_1fr] border-t border-slate-100 lg:grid-cols-[240px_1fr] lg:grid-rows-1 xl:grid-cols-[240px_1fr_340px]">

          {/* ═════════ Sidebar ═════════ */}
          <aside className="border-b border-slate-100 bg-white lg:flex lg:flex-col lg:border-b-0 lg:border-r lg:bg-slate-50 lg:px-4 lg:py-6">
            <p className="mb-3 hidden px-3 text-[10px] font-bold uppercase tracking-[0.14em] text-slate-400 lg:block">My Profile</p>
            <nav className="flex gap-1 overflow-x-auto px-2 py-2 lg:flex-col lg:gap-1 lg:overflow-visible lg:p-0">
              {TABS.map(t => (
                <button key={t.id} onClick={() => setTab(t.id)}
                  className={`flex flex-shrink-0 cursor-pointer items-center gap-3 whitespace-nowrap rounded-xl px-3 py-2 text-sm transition ${
                    tab === t.id
                      ? 'bg-violet-100/80 font-semibold text-violet-800'
                      : 'text-slate-500 hover:bg-slate-50 hover:text-slate-800'}`}>
                  <t.Icon className="h-4 w-4" />
                  <span className="flex-1 text-left">{t.label}</span>
                  {t.count > 0 && (
                    <span className={`rounded-full px-1.5 text-[10px] font-bold ${tab === t.id ? 'bg-white text-violet-700' : 'bg-slate-100 text-slate-500'}`}>{t.count}</span>
                  )}
                </button>
              ))}
            </nav>

            <div className="mt-auto hidden space-y-1 border-t border-slate-100 pt-4 lg:block">
              <Link to="/settings" className="flex items-center gap-3 rounded-xl px-3 py-2 text-sm text-slate-500 transition hover:bg-slate-50 hover:text-slate-800">
                <Settings className="h-4 w-4" /> Settings
              </Link>
              <button onClick={logout} className="flex w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-sm text-slate-500 transition hover:bg-red-50 hover:text-red-600">
                <LogOut className="h-4 w-4" /> Log out
              </button>
            </div>
          </aside>

          {/* ═════════ Main ═════════ */}
          <section className="min-h-0 overflow-y-auto overscroll-contain px-4 py-5 sm:px-6 lg:px-10 lg:py-8">
            {/* Greeting header */}
            <header className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm text-slate-500">{greeting},</p>
                <h1 className="mt-0.5 truncate text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
                  {firstName} <span className="align-middle text-2xl">{greetEmoji}</span>
                </h1>
                <RoleBadges profile={profile} partner={partner} adminInfo={adminInfo} />
                <p className="mt-1.5 text-sm text-slate-500">
                  {upcoming.length
                    ? <>Your next trip is <span className="font-semibold text-slate-700">{upcoming[0].Itineraries?.title || 'coming up'}</span>. Get packing!</>
                    : 'Where to next? Your next adventure is a tap away.'}
                </p>
              </div>
              <div className="flex flex-shrink-0 items-center gap-4">
                <button onClick={() => setEditing(true)}
                  className="hidden cursor-pointer items-center gap-1.5 rounded-full bg-white px-3.5 py-2 text-xs font-semibold text-slate-600 ring-1 ring-slate-200 transition hover:text-violet-700 hover:ring-violet-300 sm:inline-flex">
                  <Edit3 className="h-3.5 w-3.5" /> Edit profile
                </button>
                <div className="relative">
                  <div className="flex h-20 w-20 items-center justify-center overflow-hidden rounded-full bg-violet-600 text-2xl font-black text-white ring-4 ring-white shadow-lg sm:h-28 sm:w-28 sm:text-3xl">
                    {profile?.profile_pic
                      ? <img src={profile.profile_pic} alt="" className="h-full w-full object-cover" />
                      : initials}
                  </div>
                  <button onClick={() => avatarInputRef.current?.click()} disabled={avatarUploading}
                    className="absolute bottom-0.5 right-0.5 grid h-8 w-8 cursor-pointer place-items-center rounded-full bg-violet-700 text-white ring-[3px] ring-white transition hover:bg-violet-800 disabled:opacity-50 sm:bottom-1 sm:right-1"
                    title="Change profile photo">
                    {avatarUploading
                      ? <div className="h-3.5 w-3.5 animate-spin rounded-full border border-white/50 border-t-white" />
                      : <Camera className="h-4 w-4" />}
                  </button>
                  <input ref={avatarInputRef} type="file" accept="image/jpeg,image/jpg,image/png,image/webp,image/gif"
                    className="hidden" onChange={e => e.target.files?.[0] && uploadAvatar(e.target.files[0])} />
                </div>
              </div>
            </header>

            {/* Load errors — never fail silently again */}
            {loadErrors.length > 0 && (
              <div className="mt-5 rounded-2xl border border-red-200 bg-red-50 px-4 py-3">
                <div className="flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-bold text-red-800">Some data couldn't be loaded</p>
                    <ul className="mt-1 space-y-0.5">
                      {loadErrors.map((e, i) => <li key={i} className="text-xs text-red-700 break-words">• {e}</li>)}
                    </ul>
                    <button onClick={loadAll} className="mt-2 text-xs font-bold text-red-800 underline cursor-pointer">Retry</button>
                  </div>
                  <button onClick={() => setLoadErrors([])} className="text-red-400 hover:text-red-600 cursor-pointer flex-shrink-0">
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}

            {loading ? (
              <div className="mt-6 space-y-4 animate-pulse">
                <div className="h-48 rounded-3xl bg-violet-100/70" />
                <div className="grid grid-cols-2 gap-3 md:grid-cols-4">{[...Array(4)].map((_, i) => <div key={i} className="h-32 rounded-2xl bg-violet-100/50" />)}</div>
              </div>
            ) : tab === 'overview' ? (
              <div className="mt-6 space-y-6">
                <HeroCard partner={partner} adminInfo={adminInfo} canPostReels={canPostReels}
                  onUpload={() => setUploadOpen(true)} onApplications={() => setTab('applications')} />

                <div>
                  <SectionHead title="Your journey" action="View trips" onAction={() => setTab('trips')} />
                  <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                    <StatTile tone="violet" Icon={Calendar} value={tripsCount} label="Trips"
                      sub={upcoming.length ? `${upcoming.length} upcoming` : 'None upcoming'} onClick={() => setTab('trips')} />
                    <StatTile tone="sky" Icon={Film} value={myReels.length} label="Reels"
                      sub={`${fmtCount(reelViews)} views`} onClick={() => setTab('content')} />
                    <StatTile tone="orange" Icon={PenSquare} value={myPosts.length} label="Blogs"
                      sub={`${publishedPosts} live${draftPosts ? ` · ${draftPosts} drafts` : ''}`} onClick={() => setTab('blogs')} />
                    <StatTile tone="rose" Icon={Heart} value={profile?.followers_count || 0} label="Followers"
                      sub={`${savedTours.length} saved · ${reviews.length} reviews`} onClick={() => setTab('saved')} />
                  </div>
                </div>

                <RecentStrip reels={myReels} saved={savedTours} onOpenContent={() => setTab('content')} onOpenSaved={() => setTab('saved')} />

                {/* Right column folds in here below xl */}
                <div className="grid gap-4 sm:grid-cols-2 xl:hidden">{rightColumn}</div>
              </div>
            ) : (
              <div className="mt-6">
                <div className="mb-4 flex items-center justify-between gap-3">
                  <h2 className="flex items-center gap-2 text-lg font-bold text-slate-900">
                    <activeTab.Icon className="h-5 w-5 text-violet-600" /> {activeTab.label}
                  </h2>
                  {tab === 'content' && canPostReels && (
                    <button onClick={() => setUploadOpen(true)}
                      className="flex cursor-pointer items-center gap-1.5 rounded-full bg-violet-700 px-3.5 py-2 text-xs font-bold text-white transition hover:bg-violet-800">
                      <Film className="w-3.5 h-3.5" /> Upload reel
                    </button>
                  )}
                  {tab === 'blogs' && (
                    <Link to="/write" className="flex items-center gap-1.5 rounded-full bg-violet-700 px-3.5 py-2 text-xs font-bold text-white transition hover:bg-violet-800">
                      <PenSquare className="w-3.5 h-3.5" /> New blog
                    </Link>
                  )}
                </div>

                {tab === 'trips' && (bookings.length === 0
                  ? <EmptyState icon="📅" title="No trips yet" sub="Book a tour and it shows up here" cta="/itineraries" ctaLabel="Browse tours" />
                  : <div className="grid gap-3 2xl:grid-cols-2">{bookings.map(b => <BookingCard key={b.id} booking={b} onCancel={cancelBooking} />)}</div>)}

                {tab === 'saved' && (savedTours.length === 0
                  ? <EmptyState icon="🔖" title="No saved tours" sub="Bookmark tours from the listing to save them here" cta="/itineraries" ctaLabel="Browse tours" />
                  : <div className="grid gap-3 sm:grid-cols-2">{savedTours.map(t => <SavedCard key={t.id} tour={t} onRemove={() => deleteSaved(t.id)} />)}</div>)}

                {tab === 'reviews' && (reviews.length === 0
                  ? <EmptyState icon="⭐" title="No reviews yet" sub="Complete a tour to leave a verified review" cta="/itineraries" ctaLabel="Browse tours" />
                  : <div className="space-y-3">{reviews.map(r => <ReviewCard key={r.id} review={r} />)}</div>)}

                {tab === 'content' && (
                  <ReelsGrid reels={myReels} setReels={setMyReels} user={user} isOwner
                    emptyAction={canPostReels
                      ? <button onClick={() => setUploadOpen(true)} className="inline-block mt-5 text-sm font-bold text-violet-700 hover:underline cursor-pointer">Upload your first reel →</button>
                      : <Link to="/partner" className="inline-block mt-5 text-sm font-bold text-violet-700 hover:underline">Become a creator to post reels →</Link>} />
                )}

                {tab === 'blogs' && (myPosts.length === 0
                  ? <EmptyState icon="✍️" title="No blogs yet" sub="Everything you write shows up here" cta="/write" ctaLabel="Write a blog" />
                  : <div className="grid gap-3 2xl:grid-cols-2">{myPosts.map(p => <StoryCard key={p.id} post={p} onDelete={() => deletePost(p.id)} />)}</div>)}

                {tab === 'badges' && <BadgesSection badges={badges} />}

                {tab === 'applications' && adminInfo && (
                  <AdminApplications isFounder={!!adminInfo.is_founder} onToast={showToast} />
                )}
              </div>
            )}

            {/* Mobile-only account links (the sidebar footer is desktop-only) */}
            <div className="mt-8 flex flex-wrap gap-2 border-t border-slate-100 pt-4 lg:hidden">
              <Link to="/settings" className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 px-3 py-1.5 text-xs font-semibold text-slate-600"><Settings className="h-3.5 w-3.5" /> Settings</Link>
              <button onClick={() => setEditing(true)} className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-slate-100 px-3 py-1.5 text-xs font-semibold text-slate-600"><Edit3 className="h-3.5 w-3.5" /> Edit profile</button>
              <button onClick={logout} className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-red-50 px-3 py-1.5 text-xs font-semibold text-red-600"><LogOut className="h-3.5 w-3.5" /> Log out</button>
            </div>
          </section>

          {/* ═════════ Right column (xl+) ═════════ */}
          <aside className="hidden min-h-0 space-y-5 overflow-y-auto border-l border-slate-100 bg-slate-50 px-6 py-8 xl:block">
            {rightColumn}
          </aside>
        </div>
      </main>

      {editing && (
        <EditProfileModal form={editForm} setForm={setEditForm} saving={savingProfile}
          onSave={saveProfile} onClose={() => setEditing(false)} />
      )}

      {uploadOpen && (
        <ReelUploadModal user={user} onClose={() => setUploadOpen(false)}
          onUploaded={async (row) => {
            const [hit] = await hydrateReels([row], user.id)
            setMyReels(l => [hit, ...l])
            setTab('content')
            showToast('Reel posted ✓')
          }} />
      )}
    </div>
  )
}

/* ───────────────────────── dashboard pieces ───────────────────────── */

function SectionHead({ title, action, onAction }) {
  return (
    <div className="mb-3 flex items-center justify-between">
      <h3 className="text-[15px] font-bold text-slate-900">{title}</h3>
      {action && <button onClick={onAction} className="cursor-pointer text-xs font-semibold text-violet-600 hover:text-violet-800">{action}</button>}
    </div>
  )
}

const TONES = {
  violet: { bg: 'bg-violet-50',  ring: 'ring-violet-100',  icon: 'bg-violet-100 text-violet-700',   bar: 'bg-violet-500' },
  sky:    { bg: 'bg-sky-50',     ring: 'ring-sky-100',     icon: 'bg-sky-100 text-sky-700',         bar: 'bg-sky-500' },
  orange: { bg: 'bg-orange-50',  ring: 'ring-orange-100',  icon: 'bg-orange-100 text-orange-600',   bar: 'bg-orange-500' },
  rose:   { bg: 'bg-rose-50',    ring: 'ring-rose-100',    icon: 'bg-rose-100 text-rose-600',       bar: 'bg-rose-500' },
  green:  { bg: 'bg-emerald-50', ring: 'ring-emerald-100', icon: 'bg-emerald-100 text-emerald-700', bar: 'bg-emerald-500' },
}

function StatTile({ tone, Icon, value, label, sub, onClick }) {
  const t = TONES[tone]
  return (
    <button onClick={onClick}
      className={`group cursor-pointer rounded-2xl ${t.bg} p-4 text-left ring-1 ${t.ring} transition hover:-translate-y-0.5 hover:shadow-md`}>
      <span className={`grid h-9 w-9 place-items-center rounded-full ${t.icon}`}><Icon className="h-4 w-4" /></span>
      <p className="mt-3 text-2xl font-bold tracking-tight text-slate-900">{fmtCount(value)}</p>
      <p className="text-xs font-medium text-slate-500">{label}</p>
      <p className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-400">
        <span className={`h-1.5 w-1.5 rounded-full ${t.bar}`} />{sub}
      </p>
    </button>
  )
}

// Banner card. Copy depends on where the user is in the partner programme.
function HeroCard({ partner, adminInfo, canPostReels, onUpload, onApplications }) {
  const granted = partner.roles.map(r => r.role)
  const onHold  = partner.applications.filter(a => a.status === 'on_hold')
  const pending = partner.applications.filter(a => a.status === 'pending')

  let eyebrow, title, cta
  if (adminInfo) {
    eyebrow = adminInfo.is_founder ? 'Founder' : 'Admin'
    title = 'Review new partner applications'
    cta = { label: 'Open applications', onClick: onApplications, Icon: ShieldCheck }
  } else if (onHold.length) {
    eyebrow = 'Action needed'
    title = `Your ${joinRoles(onHold.map(a => a.role))} application needs an update`
    cta = { label: 'Update application', to: '/partner', Icon: AlertTriangle }
  } else if (pending.length) {
    eyebrow = 'Under review'
    title = `Your ${joinRoles(pending.map(a => a.role))} application is with our team`
    cta = { label: 'View application', to: '/partner', Icon: Clock }
  } else if (granted.length) {
    eyebrow = `Verified ${joinRoles(granted)}`
    title = 'Share your next adventure with the community'
    cta = canPostReels
      ? { label: 'Upload a reel', onClick: onUpload, Icon: Film }
      : { label: 'Write a blog', to: '/write', Icon: PenSquare }
  } else {
    eyebrow = 'Hoppity partners'
    title = 'Share trips you love and earn on every booking'
    cta = { label: 'Become a creator', to: '/partner', Icon: Handshake }
  }

  const btn = 'inline-flex items-center gap-2 rounded-full bg-white px-4 py-2 text-xs font-bold text-slate-900 shadow-lg transition hover:scale-[1.03] cursor-pointer'
  return (
    <div className="relative h-52 overflow-hidden rounded-3xl bg-slate-800 sm:h-56">
      <img src={bannerImg} alt="" className="absolute inset-0 h-full w-full object-cover object-[50%_80%]" />
      <div className="absolute inset-0 bg-gradient-to-r from-slate-950/80 via-slate-900/45 to-transparent" />
      <div className="relative flex h-full max-w-md flex-col justify-center px-6 sm:px-8">
        <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-white/70">{eyebrow}</p>
        <h2 className="mt-2 text-xl font-semibold leading-snug text-white sm:text-[26px]">{title}</h2>
        <div className="mt-4">
          {cta.to
            ? <Link to={cta.to} className={btn}><cta.Icon className="h-3.5 w-3.5" />{cta.label}</Link>
            : <button onClick={cta.onClick} className={btn}><cta.Icon className="h-3.5 w-3.5" />{cta.label}</button>}
        </div>
      </div>
    </div>
  )
}

// First line of the caption without #hashtags, falling back to location / tour.
const reelTitle = (r) => {
  const cap = String(r.caption || '').split('\n')[0].replace(/#[\p{L}\p{N}_]+/gu, '').replace(/\s+/g, ' ').trim()
  return cap || r.location || r.tour?.title || 'Reel'
}

// "Recent" row: your latest reels, else saved tours, else starter suggestions.
function RecentStrip({ reels, saved, onOpenContent, onOpenSaved }) {
  let title, action, onAction, items
  if (reels.length) {
    title = 'Your latest reels'; action = 'See all'; onAction = onOpenContent
    items = reels.slice(0, 3).map(r => ({
      key: r.id, onClick: onOpenContent, media: <ReelThumb reel={r} />,
      // Caption first (what creators actually fill in), then location / linked tour
      name: reelTitle(r), sub: `${fmtCount(r.views_count)} views · ${fmtCount(r.likes_count)} likes`,
    }))
  } else if (saved.length) {
    title = 'Saved for later'; action = 'See all'; onAction = onOpenSaved
    items = saved.slice(0, 3).map(t => ({
      key: t.id, to: `/itinerary/${t.slug}`,
      media: t.cover_image_url ? <img src={t.cover_image_url} alt="" className="h-full w-full object-cover" /> : null,
      name: t.title, sub: [t.location, t.duration_display].filter(Boolean).join(' · '),
    }))
  } else {
    title = 'Get started'
    items = [
      { key: 'tours', to: '/itineraries', emoji: '🏔️', name: 'Browse tours', sub: 'Curated offbeat trips' },
      { key: 'reels', to: '/discover', emoji: '🎬', name: 'Watch reels', sub: 'Trips through creators’ eyes' },
      { key: 'write', to: '/write', emoji: '✍️', name: 'Write a blog', sub: 'Share a travel story' },
    ]
  }

  return (
    <div>
      <SectionHead title={title} action={action} onAction={onAction} />
      <div className="grid gap-3 sm:grid-cols-3">
        {items.map(it => {
          const inner = (
            <>
              <div className="h-28 overflow-hidden bg-gradient-to-br from-violet-100 to-fuchsia-100">
                {it.media || <div className="grid h-full place-items-center text-4xl">{it.emoji}</div>}
              </div>
              <div className="flex items-center gap-2 p-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-slate-900">{it.name}</p>
                  {it.sub && <p className="truncate text-[11px] text-slate-400">{it.sub}</p>}
                </div>
                <span className="grid h-7 w-7 flex-shrink-0 place-items-center rounded-full bg-slate-100 text-slate-500 transition group-hover:bg-violet-600 group-hover:text-white">
                  <ArrowRight className="h-3.5 w-3.5" />
                </span>
              </div>
            </>
          )
          const cls = 'group block overflow-hidden rounded-2xl bg-white text-left ring-1 ring-slate-100 transition hover:-translate-y-0.5 hover:shadow-lg hover:shadow-violet-950/10'
          return it.to
            ? <Link key={it.key} to={it.to} className={cls}>{inner}</Link>
            : <button key={it.key} onClick={it.onClick} className={`${cls} w-full cursor-pointer`}>{inner}</button>
        })}
      </div>
    </div>
  )
}

function QuickActions({ canPostReels, onUpload }) {
  const items = [
    canPostReels
      ? { label: 'Upload reel', Icon: Film, tone: 'green', onClick: onUpload }
      : { label: 'Become creator', Icon: Handshake, tone: 'green', to: '/partner' },
    { label: 'Write blog', Icon: PenSquare, tone: 'orange', to: '/write' },
    { label: 'Browse tours', Icon: MapPin, tone: 'sky', to: '/itineraries' },
    { label: 'Watch reels', Icon: Play, tone: 'violet', to: '/discover' },
  ]
  return (
    <div>
      <SectionHead title="Quick actions" />
      <div className="grid grid-cols-2 gap-2.5">
        {items.map(it => {
          const t = TONES[it.tone]
          const cls = `flex items-center gap-2.5 rounded-2xl ${t.bg} px-3 py-3 text-left text-xs font-semibold text-slate-700 ring-1 ${t.ring} transition hover:-translate-y-0.5 hover:shadow-md cursor-pointer`
          const inner = <><span className={`grid h-7 w-7 flex-shrink-0 place-items-center rounded-full bg-white ${t.icon.split(' ')[1]}`}><it.Icon className="h-3.5 w-3.5" /></span>{it.label}</>
          return it.to
            ? <Link key={it.label} to={it.to} className={cls}>{inner}</Link>
            : <button key={it.label} onClick={it.onClick} className={cls}>{inner}</button>
        })}
      </div>
    </div>
  )
}

const DOTS = ['bg-violet-500', 'bg-sky-500', 'bg-orange-500', 'bg-emerald-500']

function Upcoming({ trips, onSeeAll, card }) {
  return (
    <div className={`${card} p-5`}>
      <SectionHead title="Upcoming trips" action={trips.length ? 'View all' : null} onAction={onSeeAll} />
      {trips.length === 0 ? (
        <div className="py-3 text-center">
          <p className="text-xs text-slate-500">Nothing booked yet.</p>
          <Link to="/itineraries" className="mt-2 inline-block text-xs font-bold text-violet-700 hover:underline">Find your next trip →</Link>
        </div>
      ) : (
        <ol className="relative space-y-3.5 before:absolute before:bottom-1 before:left-[5px] before:top-1 before:w-px before:bg-slate-200">
          {trips.slice(0, 4).map((b, i) => {
            const t = b.Itineraries
            const d = new Date(b.booking_date)
            return (
              <li key={b.id} className="relative flex items-start gap-3 pl-0">
                <span className={`relative z-10 mt-1 h-[11px] w-[11px] flex-shrink-0 rounded-full ring-2 ring-white ${DOTS[i % DOTS.length]}`} />
                <div className="min-w-0 flex-1">
                  <p className="text-[11px] font-semibold text-slate-400">
                    {d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })} · {b.num_persons} {b.num_persons === 1 ? 'person' : 'people'}
                  </p>
                  {t?.slug
                    ? <Link to={`/itinerary/${t.slug}`} className="block truncate text-sm font-semibold text-slate-800 hover:text-violet-700">{t.title}</Link>
                    : <p className="truncate text-sm font-semibold text-slate-800">{t?.title || 'Tour'}</p>}
                </div>
              </li>
            )
          })}
        </ol>
      )}
    </div>
  )
}

function EditProfileModal({ form, setForm, saving, onSave, onClose }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !saving) onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [saving, onClose])

  const field = 'w-full rounded-xl border border-slate-200 px-3.5 py-2.5 text-sm outline-none focus:border-violet-400'
  return (
    <div className="fixed inset-0 z-[80] flex items-end justify-center bg-black/50 backdrop-blur-sm sm:items-center sm:p-6"
      onClick={e => { if (e.target === e.currentTarget && !saving) onClose() }}>
      <div role="dialog" aria-label="Edit profile" className="w-full max-w-md rounded-t-3xl bg-white shadow-2xl sm:rounded-3xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
          <h2 className="text-base font-bold text-slate-900">Edit profile</h2>
          <button onClick={onClose} disabled={saving} aria-label="Close" className="cursor-pointer rounded-full p-1.5 text-slate-400 hover:bg-slate-100 disabled:opacity-40">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="space-y-3 p-6">
          <label className="block">
            <span className="mb-1 block text-xs font-semibold text-slate-500">Name</span>
            <input value={form.full_name} onChange={e => setForm(f => ({ ...f, full_name: e.target.value }))}
              placeholder="Your name" className={`${field} font-semibold`} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-semibold text-slate-500">Location</span>
            <input value={form.location} onChange={e => setForm(f => ({ ...f, location: e.target.value }))}
              placeholder="e.g. Mumbai, India" className={field} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-semibold text-slate-500">Bio</span>
            <textarea value={form.bio} onChange={e => setForm(f => ({ ...f, bio: e.target.value }))}
              placeholder="Short bio…" rows={3} maxLength={200} className={`${field} resize-none`} />
            <span className="mt-1 block text-right text-[11px] text-slate-400">{form.bio.length}/200</span>
          </label>
        </div>
        <div className="flex justify-end gap-2 border-t border-slate-100 px-6 py-4">
          <button onClick={onClose} disabled={saving}
            className="cursor-pointer rounded-xl bg-slate-100 px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-200 disabled:opacity-40">Cancel</button>
          <button onClick={onSave} disabled={saving}
            className="flex cursor-pointer items-center gap-1.5 rounded-xl bg-violet-700 px-5 py-2.5 text-sm font-bold text-white hover:bg-violet-800 disabled:opacity-50">
            <Check className="h-3.5 w-3.5" />{saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  )
}

const ROLE_LABEL = { creator: 'creator', curator: 'curator', property: 'property partner' }

// Role badges under the name.
//   verified roles  → solid badge   (user_roles, falling back to the legacy Users flags)
//   pending/on hold → outlined chip (partner_applications)
//   admin           → dark badge    (public.admins; founders get a crown)
const ROLE_BADGE = {
  creator:  { label: 'Creator',          Icon: Star,       solid: 'bg-violet-700 text-white',  soft: 'border-violet-300 text-violet-700 bg-violet-50' },
  curator:  { label: 'Curator',          Icon: BadgeCheck, solid: 'bg-emerald-600 text-white', soft: 'border-emerald-300 text-emerald-700 bg-emerald-50' },
  property: { label: 'Property Partner', Icon: Handshake,  solid: 'bg-amber-600 text-white',   soft: 'border-amber-300 text-amber-700 bg-amber-50' },
}

function RoleBadges({ profile, partner, adminInfo }) {
  const verified = new Set(partner.roles.map(r => r.role))
  if (profile?.is_creator) verified.add('creator')
  if (profile?.is_curator) verified.add('curator')
  if (profile?.is_host)    verified.add('property')

  const inReview = partner.applications
    .filter(a => (a.status === 'pending' || a.status === 'on_hold') && !verified.has(a.role))

  if (!adminInfo && verified.size === 0 && inReview.length === 0) return null

  return (
    <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
      {adminInfo && (
        <span className="inline-flex items-center gap-1 bg-slate-900 text-white text-[10px] font-bold uppercase tracking-wide px-2 py-0.5 rounded"
          title={adminInfo.is_founder ? 'Hoppity founder' : 'Hoppity admin'}>
          {adminInfo.is_founder ? <Crown className="w-3 h-3" /> : <ShieldCheck className="w-3 h-3" />}
          {adminInfo.is_founder ? 'Founder' : 'Admin'}
        </span>
      )}
      {['creator', 'curator', 'property'].filter(r => verified.has(r)).map(r => {
        const b = ROLE_BADGE[r]
        return (
          <span key={r} title={`Verified ${b.label.toLowerCase()}`}
            className={`inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide px-2 py-0.5 rounded ${b.solid}`}>
            <b.Icon className="w-3 h-3" /> {b.label}
          </span>
        )
      })}
      {inReview.map(a => {
        const b = ROLE_BADGE[a.role]
        return (
          <Link key={a.id} to="/partner" title={a.status === 'on_hold' ? 'Needs an update' : 'Under review'}
            className={`inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide px-2 py-0.5 rounded border border-dashed ${b.soft}`}>
            <Clock className="w-3 h-3" /> {b.label} · {a.status === 'on_hold' ? 'action needed' : 'in review'}
          </Link>
        )
      })}
    </div>
  )
}
const joinRoles = (list) => list.map(r => ROLE_LABEL[r]).join(' & ')

function BookingCard({ booking: b, onCancel }) {
  const t = b.Itineraries
  const { total, isAdvance, expected, paid } = bookingMoney(b)
  const pay = PAY[b.payment_status] || PAY.pending
  const isCancelled = b.status === 'cancelled'
  const isFailed    = b.payment_status === 'failed'

  return (
    <div className={`bg-white rounded-2xl border overflow-hidden ${isFailed ? 'border-red-200' : 'border-violet-100'} ${isCancelled ? 'opacity-70' : ''}`}>
      <div className="flex gap-3 p-4">
        {t?.cover_image_url
          ? <img src={t.cover_image_url} alt="" className="w-20 h-20 rounded-xl object-cover flex-shrink-0" />
          : <div className="w-20 h-20 rounded-xl bg-violet-50 flex items-center justify-center text-2xl flex-shrink-0">🏔️</div>}

        <div className="flex-1 min-w-0">
          <div className="flex items-start justify-between gap-2">
            {/* Tour may be missing if the itinerary was deleted — don't render a dead link */}
            {t?.slug ? (
              <Link to={`/itinerary/${t.slug}`} className="font-bold text-sm text-slate-900 leading-snug line-clamp-2 hover:text-violet-700">
                {t.title || 'Tour'}
              </Link>
            ) : (
              <span className="font-bold text-sm text-slate-900 leading-snug line-clamp-2">
                {t?.title || 'Tour'}
              </span>
            )}
            {isCancelled && (
              <span className="text-xs font-bold px-2 py-0.5 rounded-full flex-shrink-0 text-red-600 bg-red-50">cancelled</span>
            )}
          </div>

          {t?.location && (
            <p className="flex items-center gap-1 text-xs text-slate-500 mt-0.5">
              <MapPin className="w-2.5 h-2.5" />{t.location}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2 text-xs text-slate-400">
            {b.booking_date && (
              <span className="flex items-center gap-1">
                <Calendar className="w-3 h-3" />
                {new Date(b.booking_date).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}
              </span>
            )}
            {t?.duration_display && <span className="flex items-center gap-1"><Clock className="w-3 h-3" />{t.duration_display}</span>}
            <span className="flex items-center gap-1">
              <Users className="w-3 h-3" />{b.num_persons} person{b.num_persons !== 1 ? 's' : ''}
            </span>
          </div>
        </div>
      </div>

      {/* Money row */}
      <div className="border-t border-slate-50 px-4 py-3 flex items-center justify-between gap-3">
        <span className={`text-xs font-bold px-2.5 py-1 rounded-full border ${pay.cls}`}>{pay.label}</span>
        <div className="text-right leading-tight">
          <p className={`text-sm font-black ${b.payment_status === 'paid' ? 'text-slate-900' : isFailed ? 'text-red-600' : 'text-slate-500'}`}>
            {inr(b.payment_status === 'paid' ? paid : expected)}
          </p>
          <p className="text-[11px] text-slate-400">
            {b.payment_status === 'paid'
              ? (isAdvance ? `advance of ${inr(total)}` : 'paid in full')
              : (isAdvance ? 'advance due' : 'due')}
          </p>
        </div>
      </div>

    {/*  {!isCancelled && (
        <div className="border-t border-slate-50 px-4 py-2.5 flex justify-end">
          <button onClick={() => onCancel(b.id)} className="text-xs text-red-500 hover:text-red-700 font-semibold cursor-pointer">
            Cancel booking
          </button>
        </div>
      )} */}
    </div>
  )
}

function SavedCard({ tour: t, onRemove }) {
  return (
    <div className="relative bg-white rounded-2xl border border-violet-100 overflow-hidden hover:shadow-md transition">
      <button onClick={onRemove} className="absolute top-2 right-2 z-10 w-7 h-7 bg-white/90 backdrop-blur rounded-full flex items-center justify-center text-slate-400 hover:text-red-600 hover:bg-red-50 transition cursor-pointer shadow-sm">
        <X className="w-3.5 h-3.5" />
      </button>
      <Link to={`/itinerary/${t.slug}`} className="flex gap-3 p-3">
        {t.cover_image_url && <img src={t.cover_image_url} alt="" className="w-16 h-16 rounded-xl object-cover flex-shrink-0" />}
        <div className="min-w-0 flex-1">
          <h4 className="font-bold text-sm text-slate-900 line-clamp-2 leading-snug">{t.title}</h4>
          <p className="flex items-center gap-1 text-xs text-slate-500 mt-0.5"><MapPin className="w-2.5 h-2.5" />{t.location}</p>
          <div className="flex items-center justify-between mt-1.5">
            <span className="text-xs text-slate-400">{t.duration_display}</span>
            <span className="text-xs font-bold text-violet-700">{t.price_per_person ? inr(t.price_per_person) : 'On Request'}</span>
          </div>
        </div>
      </Link>
    </div>
  )
}

function ReviewCard({ review: r }) {
  const t = r.Itineraries
  return (
    <div className="bg-white rounded-2xl border border-violet-100 p-4">
      <div className="flex items-start gap-3">
        {t?.cover_image_url && <img src={t.cover_image_url} alt="" className="w-12 h-12 rounded-xl object-cover flex-shrink-0" />}
        <div className="flex-1 min-w-0">
          <h4 className="font-bold text-sm text-slate-900 line-clamp-1">{t?.title||'Tour'}</h4>
          <div className="flex items-center gap-2 mt-0.5">
            <div className="flex text-yellow-400 text-xs">{[...Array(5)].map((_,i)=><span key={i}>{i<r.rating?'★':'☆'}</span>)}</div>
            <span className="text-xs text-slate-400">{new Date(r.created_at).toLocaleDateString('en-IN',{day:'numeric',month:'short',year:'numeric'})}</span>
          </div>
        </div>
      </div>
      {r.review_text && <p className="text-sm text-slate-600 mt-3 leading-relaxed">{r.review_text}</p>}
    </div>
  )
}

function StoryCard({ post: p, onDelete }) {
  const S = { draft:{l:'Draft',c:'bg-slate-100 text-slate-600'}, pending:{l:'⏳ Under review',c:'bg-amber-100 text-amber-700'}, approved:{l:'✓ Published',c:'bg-green-100 text-green-700'}, on_hold:{l:'⚠ On hold',c:'bg-orange-100 text-orange-700'}, rejected:{l:'✗ Not approved',c:'bg-red-100 text-red-700'} }
  const s = S[p.status] || S.draft
  return (
    <div className="bg-white rounded-2xl border border-violet-100 overflow-hidden">
      <div className="flex gap-3 p-4">
        {p.cover_image_url
          ? <img src={p.cover_image_url} alt="" className="w-14 h-14 rounded-xl object-cover flex-shrink-0" />
          : <div className="w-14 h-14 rounded-xl bg-violet-50 flex items-center justify-center text-2xl flex-shrink-0">📝</div>}
        <div className="flex-1 min-w-0">
          <div className="flex items-start justify-between gap-2">
            <h4 className="font-bold text-sm text-slate-900 line-clamp-2 leading-snug flex-1">{p.title}</h4>
            <span className={`text-xs font-semibold px-2 py-0.5 rounded-full flex-shrink-0 ${s.c}`}>{s.l}</span>
          </div>
          {p.category && <span className="text-xs text-violet-600 font-semibold">{p.category}</span>}
          {p.admin_notes && (p.status==='on_hold'||p.status==='rejected') && (
            <p className="text-xs text-orange-700 mt-1 bg-orange-50 rounded-lg px-2 py-1">Feedback: {p.admin_notes}</p>
          )}
          <div className="flex items-center gap-3 mt-1.5 text-xs text-slate-400">
            {p.views_count>0 && <span>{p.views_count} views</span>}
            {p.likes_count>0 && <span className="flex items-center gap-1"><Heart className="w-3 h-3"/>{p.likes_count}</span>}
            {p.comments_count>0 && <span className="flex items-center gap-1"><MessageSquare className="w-3 h-3"/>{p.comments_count}</span>}
            <span>{new Date(p.created_at).toLocaleDateString('en-IN',{day:'numeric',month:'short'})}</span>
          </div>
        </div>
      </div>
      <div className="border-t border-slate-50 px-4 pb-3 pt-2 flex items-center gap-3">
        {(p.status==='draft'||p.status==='on_hold') && <Link to={`/write/${p.id}`} className="flex items-center gap-1 text-xs font-semibold text-violet-700 hover:text-violet-900"><Edit3 className="w-3 h-3"/>Edit</Link>}
        {p.status==='approved' && <Link to={`/blog/${p.slug}`} className="flex items-center gap-1 text-xs font-semibold text-green-700 hover:text-green-900"><ArrowRight className="w-3 h-3"/>Read live</Link>}
        {p.status==='draft' && <button onClick={onDelete} className="text-xs text-red-400 hover:text-red-600 cursor-pointer ml-auto">Delete</button>}
      </div>
    </div>
  )
}

function BadgesSection({ badges }) {
  if (!badges.length) return (
    <div className="bg-white rounded-2xl border border-violet-100 p-8 text-center">
      <div className="text-5xl mb-4">🏅</div>
      <h3 className="font-bold text-slate-900 mb-2">No badges yet</h3>
      <p className="text-sm text-slate-500 max-w-sm mx-auto">Earn badges by saving tours, completing bookings, writing reviews, publishing stories, and growing your following.</p>
      <Link to="/itineraries" className="inline-block mt-5 text-sm font-semibold text-violet-700 hover:underline">Start exploring →</Link>
    </div>
  )
  const groups = {}
  badges.forEach(b => { if(!groups[b.category]) groups[b.category]=[]; groups[b.category].push(b) })
  const LABELS = { explorer:'🧭 Explorer', traveller:'✈️ Traveller', reviewer:'⭐ Reviewer', storyteller:'📖 Storyteller', social:'💬 Social', creator:'🎬 Creator' }
  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-500">You've earned <strong className="text-violet-700">{badges.length}</strong> badge{badges.length!==1?'s':''}.</p>
      {Object.entries(groups).map(([cat, list]) => (
        <div key={cat} className="bg-white rounded-2xl border border-violet-100 p-4">
          <p className="text-xs font-bold text-slate-400 uppercase tracking-wider mb-3">{LABELS[cat]||cat}</p>
          <div className="flex flex-wrap gap-2">
            {list.sort((a,b)=>a.sort_order-b.sort_order).map(badge => {
              const {bg,border,text} = badgeColors(badge.tier)
              return (
                <div key={badge.key} title={badge.description}
                  className="flex items-center gap-2 px-3 py-2 rounded-full text-sm font-bold cursor-default hover:scale-105 transition"
                  style={{background:bg, border:`1.5px solid ${border}`, color:text}}>
                  <span className="text-base">{badge.emoji}</span>
                  <span>{badge.name}</span>
                </div>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}

function EmptyState({ icon, title, sub, cta, ctaLabel }) {
  return (
    <div className="text-center py-14 bg-white rounded-2xl border border-violet-100">
      <div className="text-5xl mb-4">{icon}</div>
      <h3 className="font-bold text-slate-900">{title}</h3>
      {sub && <p className="text-sm text-slate-500 mt-1">{sub}</p>}
      {cta && <Link to={cta} className="inline-block mt-5 text-sm font-bold text-violet-700 hover:underline">{ctaLabel} →</Link>}
    </div>
  )
}