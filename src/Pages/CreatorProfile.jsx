import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import {
  Heart, MessageCircle, Film, BookOpen, Bookmark, Play, X, AlertTriangle, UserPlus, UserCheck,
  MapPin, Share2, Star, Pencil, Ticket, CalendarDays, ArrowRight, ArrowLeft,
} from 'lucide-react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../hooks/useAuth'
import { REEL_COLS, byCreator, normalizeReel, hydrateReels, fetchAuthors, fmtCount, timeAgo } from '../lib/reels'
import { fetchSavedReelIds } from '../lib/reelsaves'
import { copyText } from '../lib/reelshare'
import Navbar from '../components/Navbar'
import ReelThumb from '../components/ReelThumb'

// Route: /creator/:id — public creator profile.
// Layout (desktop): one floating card, three columns, no page scroll.
//   left   → identity, follow, stats, section nav
//   centre → featured-reel banner, section content (scrolls inside)
//   right  → bio, location, linked trips, tags, share   (folds into the centre below xl)
const FOLLOWS = 'Follows'        // follower_id, following_id
const BLOGS   = 'Blog_Posts'     // author_id, status = 'approved'

const countOrNull = async (q) => {
  const { count, error } = await q
  if (error) { console.error('count:', error); return null }
  return count || 0
}

const firstWord = (s) => String(s || '').split(/[,\-–|]/)[0].trim()

/* ───────────────────────── small pieces ───────────────────────── */

function Avatar({ u, className = 'h-10 w-10 text-xs' }) {
  const name = u?.full_name || u?.username || '?'
  return (
    <span className={`${className} flex flex-shrink-0 items-center justify-center overflow-hidden rounded-full bg-gradient-to-br from-violet-500 to-fuchsia-500 font-black text-white`}>
      {u?.profile_pic
        ? <img src={u.profile_pic} alt="" className="h-full w-full object-cover" />
        : name.slice(0, 2).toUpperCase()}
    </span>
  )
}

function Stat({ value, label, onClick }) {
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag onClick={onClick} className={`text-center lg:text-left ${onClick ? 'cursor-pointer transition hover:opacity-70' : ''}`}>
      <p className="text-xl font-bold tracking-tight text-slate-900 lg:text-2xl">{fmtCount(value)}</p>
      <p className="text-[11px] font-medium text-slate-400">{label}</p>
    </Tag>
  )
}

const Label = ({ children }) => (
  <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-slate-400">{children}</p>
)

function ReelTile({ reel }) {
  return (
    <Link to={`/discover?reel=${reel.id}`}
      className="group relative block aspect-[9/16] overflow-hidden rounded-2xl bg-slate-200 ring-1 ring-black/5 transition duration-300 hover:-translate-y-1 hover:shadow-xl hover:shadow-violet-950/15">
      <ReelThumb reel={reel} className="transition duration-700 group-hover:scale-105" />
      <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/0 to-black/0" />
      <Play className="absolute right-2 top-2 h-3.5 w-3.5 fill-white text-white drop-shadow" />
      <div className="absolute inset-x-2 bottom-2 flex items-center gap-2.5 text-[11px] font-bold text-white drop-shadow">
        <span className="flex items-center gap-1"><Heart className="h-3 w-3" />{fmtCount(reel.likes_count)}</span>
        <span className="flex items-center gap-1"><MessageCircle className="h-3 w-3" />{fmtCount(reel.comments_count)}</span>
      </div>
    </Link>
  )
}

function BlogCard({ blog }) {
  return (
    <Link to={`/blog/${blog.slug || blog.id}`}
      className="group flex gap-3 rounded-2xl bg-white p-2.5 ring-1 ring-slate-100 transition duration-300 hover:-translate-y-0.5 hover:shadow-lg hover:shadow-violet-950/10">
      {blog.cover_image_url
        ? <img src={blog.cover_image_url} alt="" className="h-20 w-24 flex-shrink-0 rounded-xl object-cover" />
        : <span className="flex h-20 w-24 flex-shrink-0 items-center justify-center rounded-xl bg-violet-50"><BookOpen className="h-5 w-5 text-violet-400" /></span>}
      <div className="min-w-0 py-0.5">
        {blog.category && <p className="text-[10px] font-bold uppercase tracking-wider text-fuchsia-500">{blog.category}</p>}
        <h3 className="line-clamp-2 text-sm font-bold text-slate-900 group-hover:text-violet-700">{blog.title}</h3>
        <p className="mt-1 text-[11px] text-slate-400">{timeAgo(blog.published_at || blog.created_at)}</p>
      </div>
    </Link>
  )
}

function Empty({ icon: Icon, title, hint }) {
  return (
    <div className="flex flex-col items-center gap-2 py-12 text-center">
      <span className="grid h-14 w-14 place-items-center rounded-full bg-violet-50"><Icon className="h-6 w-6 text-violet-400" /></span>
      <p className="mt-1 text-sm font-bold text-slate-800">{title}</p>
      <p className="max-w-xs text-xs text-slate-500">{hint}</p>
    </div>
  )
}

const CHIP_COLORS = [
  'bg-sky-500', 'bg-fuchsia-500', 'bg-emerald-500', 'bg-amber-500', 'bg-violet-500', 'bg-rose-500',
]

// Bio, location, trips, tags, share. Rendered in the right column (xl+) or inside the centre column.
function About({ creator, firstName, trips, tags, memberSince, onShare }) {
  const hasAny = creator.bio || creator.location || trips.length || tags.length
  return (
    <div className="space-y-5">
      <div>
        <Label>Biography</Label>
        <p className="mt-1.5 text-[13px] leading-relaxed text-slate-600">
          {creator.bio || `${firstName} hasn't written a bio yet.`}
        </p>
      </div>

      {creator.location && (
        <div>
          <Label>Based in</Label>
          <p className="mt-1.5 flex items-center gap-1.5 text-[13px] font-medium text-slate-700">
            <MapPin className="h-3.5 w-3.5 text-fuchsia-500" /> {creator.location}
          </p>
        </div>
      )}

      {trips.length > 0 && (
        <div>
          <Label>Trips featured</Label>
          <div className="mt-2 space-y-1.5">
            {trips.map(t => (
              <Link key={t.id} to={`/itinerary/${t.slug}`}
                className="group flex items-center gap-2 text-[13px] font-semibold text-violet-700 hover:text-fuchsia-600">
                <Ticket className="h-3.5 w-3.5 flex-shrink-0" />
                <span className="truncate">{t.title}</span>
                <ArrowRight className="h-3 w-3 flex-shrink-0 opacity-0 transition group-hover:translate-x-0.5 group-hover:opacity-100" />
              </Link>
            ))}
          </div>
        </div>
      )}

      {tags.length > 0 && (
        <div>
          <Label>Travels for</Label>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {tags.map((t, i) => (
              <span key={t} className={`rounded-full px-2.5 py-1 text-[10px] font-bold text-white ${CHIP_COLORS[i % CHIP_COLORS.length]}`}>
                #{t}
              </span>
            ))}
          </div>
        </div>
      )}

      {!hasAny && <p className="text-xs text-slate-400">More about {firstName} soon.</p>}

      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-slate-100 pt-4">
        {memberSince
          ? <p className="flex items-center gap-1.5 whitespace-nowrap text-[11px] text-slate-400"><CalendarDays className="h-3.5 w-3.5" />Since {memberSince}</p>
          : <span />}
        <button onClick={onShare}
          className="inline-flex flex-shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full bg-slate-900 px-3.5 py-2 text-xs font-bold text-white transition hover:bg-slate-700">
          <Share2 className="h-3.5 w-3.5" /> Share profile
        </button>
      </div>
    </div>
  )
}

function FollowersModal({ creatorId, onClose }) {
  const [people, setPeople] = useState(null)

  useEffect(() => {
    let alive = true
    ;(async () => {
      const { data, error } = await supabase.from(FOLLOWS).select('follower_id')
        .eq('following_id', creatorId).limit(100)
      if (error) throw error
      const ids = (data || []).map(r => r.follower_id)
      const map = ids.length ? await fetchAuthors(ids) : {}
      if (alive) setPeople(ids.map(id => ({ id, ...(map[id] || {}) })))
    })().catch(e => { console.error('followers:', e); if (alive) setPeople([]) })
    return () => { alive = false }
  }, [creatorId])

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <>
      <button aria-label="Close followers" onClick={onClose} className="fixed inset-0 z-[70] cursor-default bg-black/40 backdrop-blur-sm" />
      <div role="dialog" aria-label="Followers"
        className="fixed left-1/2 top-1/2 z-[71] flex max-h-[70dvh] w-[92vw] max-w-sm -translate-x-1/2 -translate-y-1/2 flex-col rounded-3xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
          <h3 className="text-sm font-bold text-slate-900">Followers</h3>
          <button onClick={onClose} className="cursor-pointer rounded-full p-1.5 text-slate-400 hover:bg-slate-100">
            <X className="h-4 w-4" />
          </button>
        </div>
        <ul className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
          {people === null && <li className="text-xs text-slate-400">Loading…</li>}
          {people?.length === 0 && <li className="py-8 text-center text-xs text-slate-400">No followers yet.</li>}
          {people?.map(p => (
            <li key={p.id}>
              <Link to={`/creator/${p.id}`} onClick={onClose} className="flex items-center gap-3">
                <Avatar u={p} />
                <span className="min-w-0">
                  <span className="block truncate text-sm font-bold text-slate-800">{p.full_name || p.username || 'Traveller'}</span>
                  {p.username && <span className="block truncate text-xs text-slate-400">@{p.username}</span>}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </>
  )
}

/* ───────────────────────── page ───────────────────────── */

export default function CreatorProfile() {
  const { id } = useParams()
  const { user } = useAuth()
  const navigate = useNavigate()
  const isOwner = user?.id === id

  const [creator, setCreator]   = useState(null)
  const [reels, setReels]       = useState([])
  const [loading, setLoading]   = useState(true)
  const [error, setError]       = useState('')
  const [followers, setFollowers] = useState(0)
  const [following, setFollowing] = useState(false)
  const [followBusy, setFollowBusy] = useState(false)
  const [showFollowers, setShowFollowers] = useState(false)
  const [note, setNote] = useState('')

  const [tab, setTab]             = useState('reels')
  const [tabData, setTabData]     = useState({})     // { blogs, saved } — reels come with the header
  const [tabLoading, setTabLoading] = useState(false)
  const contentRef = useRef(null)
  const noteTimer  = useRef(null)

  // ---------- profile + reels + follow state ----------
  const load = useCallback(async () => {
    setLoading(true); setError(''); setTab('reels'); setTabData({})
    try {
      // Full Users row (bio, location, counters…). Falls back to the public author lookup.
      let { data: c } = await supabase.from('Users').select('*').eq('user_id', id).maybeSingle()
      if (!c) c = (await fetchAuthors([id]))?.[id] || null
      if (!c) { setCreator(null); setError('This creator could not be found.'); return }
      setCreator(c)

      const [reelRes, followerCount, mine] = await Promise.all([
        supabase.from('Reels').select(REEL_COLS)
          .or(byCreator(id)).eq('status', 'published').not('video_url', 'is', null)
          .order('created_at', { ascending: false }).limit(60),
        countOrNull(supabase.from(FOLLOWS).select('*', { count: 'exact', head: true }).eq('following_id', id)),
        user?.id && user.id !== id
          ? supabase.from(FOLLOWS).select('follower_id').eq('follower_id', user.id).eq('following_id', id).maybeSingle()
          : Promise.resolve({ data: null }),
      ])
      if (reelRes.error) console.error('reels:', reelRes.error)
      setReels(await hydrateReels(reelRes.data || [], user?.id))
      setFollowers(followerCount ?? c.followers_count ?? 0)
      setFollowing(!!mine?.data)
    } catch (e) {
      console.error('creator load:', e)
      setError(e.message || 'Could not load this profile')
    } finally { setLoading(false) }
  }, [id, user?.id])

  useEffect(() => { load() }, [load])
  useEffect(() => () => clearTimeout(noteTimer.current), [])

  // ---------- blogs / saved: loaded on first visit ----------
  useEffect(() => {
    if (!creator || tab === 'reels' || tabData[tab]) return
    let alive = true
    setTabLoading(true)
    ;(async () => {
      let rows = []
      if (tab === 'blogs') {
        const { data, error } = await supabase.from(BLOGS)
          .select('id,title,slug,category,cover_image_url,published_at,created_at')
          .eq('author_id', id).eq('status', 'approved')
          .order('created_at', { ascending: false }).limit(60)
        if (error) throw error
        rows = data || []
      } else if (tab === 'saved' && isOwner) {
        const ids = [...(await fetchSavedReelIds(user.id))]
        if (ids.length) {
          const { data, error } = await supabase.from('Reels').select(REEL_COLS)
            .in('id', ids).eq('status', 'published').not('video_url', 'is', null)
          if (error) throw error
          rows = (data || []).map(normalizeReel)
        }
      }
      if (alive) setTabData(d => ({ ...d, [tab]: rows }))
    })()
      .catch(e => { console.error(`${tab} load:`, e); if (alive) setTabData(d => ({ ...d, [tab]: [] })) })
      .finally(() => { if (alive) setTabLoading(false) })
    return () => { alive = false }
  }, [tab, creator, id, isOwner, user?.id, tabData])

  // ---------- derived ----------
  const totalLikes = useMemo(() => reels.reduce((n, r) => n + (r.likes_count || 0), 0), [reels])
  const popular = useMemo(
    () => [...reels].sort((a, b) => (b.likes_count - a.likes_count) || (new Date(b.created_at) - new Date(a.created_at))).slice(0, 8),
    [reels])
  const featured = popular[0] || null
  const trips = useMemo(() => {
    const seen = new Map()
    reels.forEach(r => { if (r.tour?.slug && !seen.has(r.tour.id)) seen.set(r.tour.id, r.tour) })
    return [...seen.values()].slice(0, 4)
  }, [reels])
  const tags = useMemo(() => {
    const n = {}
    reels.forEach(r => (r.hashtags || []).forEach(t => { n[t] = (n[t] || 0) + 1 }))
    return Object.entries(n).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t]) => t)
  }, [reels])

  // ---------- actions ----------
  const flash = (msg) => {
    setNote(msg)
    clearTimeout(noteTimer.current)
    noteTimer.current = setTimeout(() => setNote(''), 1800)
  }

  const toggleFollow = async () => {
    if (!user) { navigate('/auth'); return }
    if (followBusy || isOwner) return
    const next = !following
    setFollowBusy(true); setFollowing(next)
    setFollowers(n => Math.max(0, n + (next ? 1 : -1)))
    const { error } = next
      ? await supabase.from(FOLLOWS).insert({ follower_id: user.id, following_id: id })
      : await supabase.from(FOLLOWS).delete().eq('follower_id', user.id).eq('following_id', id)
    if (error) {
      console.error('follow:', error)
      setFollowing(!next)
      setFollowers(n => Math.max(0, n + (next ? -1 : 1)))
      flash('Could not update follow')
    }
    setFollowBusy(false)
  }

  const shareProfile = async () => {
    const url = `${window.location.origin}/creator/${id}`
    if (navigator.share) {
      try { await navigator.share({ title: `${name} on Hoppity`, url }); return }
      catch (e) { if (e?.name === 'AbortError') return }
    }
    flash((await copyText(url)) ? 'Profile link copied' : 'Could not copy link')
  }

  // React Router keeps its history index in history.state.idx; 0 means this page
  // was opened directly (new tab / shared link), so there's nothing to go back to.
  const goBack = () => {
    if ((window.history.state?.idx ?? 0) > 0) navigate(-1)
    else navigate('/')
  }

  const goTab = (key) => {
    setTab(key)
    requestAnimationFrame(() => contentRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
  }

  // ---------- view ----------
  const name = creator?.full_name || creator?.username || 'Traveller'
  const firstName = name.split(' ')[0]
  const isCreator = !!creator?.is_creator || reels.length > 0
  const role = creator?.is_curator ? 'Curator & travel creator' : isCreator ? 'Travel creator' : 'Traveller'
  const memberSince = (creator?.member_since || creator?.created_at)
    ? new Date(creator.member_since || creator.created_at).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' })
    : null
  const heroTitle = firstWord(featured?.location) || firstWord(featured?.tour?.title) || firstName

  const tabs = [
    { key: 'reels', label: 'Reels', icon: Film, count: reels.length },
    { key: 'blogs', label: 'Blogs', icon: BookOpen, count: tabData.blogs?.length },
    ...(isOwner ? [{ key: 'saved', label: 'Saved', icon: Bookmark, count: tabData.saved?.length }] : []),
  ]
  const rows = tab === 'reels' ? reels : tabData[tab]
  const busyTab = tab !== 'reels' && (tabLoading || !rows)
  const card = 'rounded-3xl bg-white shadow-[0_8px_30px_-12px_rgba(76,29,149,0.18)] ring-1 ring-slate-100'
  const aboutProps = { creator: creator || {}, firstName, trips, tags, memberSince, onShare: shareProfile }

  return (
    <div className="relative flex h-dvh flex-col overflow-hidden bg-slate-50 text-slate-900">
      <Navbar />

      <main className="relative mx-auto flex min-h-0 w-full max-w-7xl flex-1 flex-col px-2 pb-2 pt-24 sm:px-4 sm:pb-5">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[28px] bg-white shadow-xl shadow-slate-900/5 ring-1 ring-slate-200/70">

          {loading && (
            <div className="grid min-h-0 flex-1 animate-pulse gap-6 p-6 lg:grid-cols-[240px_1fr] xl:grid-cols-[240px_1fr_250px]">
              <div className="flex items-center gap-4 lg:flex-col lg:items-start">
                <div className="h-20 w-20 rounded-full bg-violet-100 lg:h-36 lg:w-36" />
                <div className="space-y-2"><div className="h-5 w-32 rounded bg-violet-100" /><div className="h-3 w-20 rounded bg-violet-100" /></div>
              </div>
              <div className="space-y-4"><div className="h-48 rounded-3xl bg-violet-100" /><div className="h-28 rounded-3xl bg-violet-100/70" /></div>
              <div className="hidden space-y-3 xl:block"><div className="h-3 w-20 rounded bg-violet-100" /><div className="h-24 rounded bg-violet-100/70" /></div>
            </div>
          )}

          {!loading && error && (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
              <AlertTriangle className="h-8 w-8 text-red-400" />
              <p className="text-sm font-bold text-slate-800">{error}</p>
              <button onClick={load} className="cursor-pointer rounded-full bg-white px-4 py-2 text-sm font-bold text-violet-700 ring-1 ring-violet-200 hover:bg-violet-50">Retry</button>
            </div>
          )}

          {!loading && !error && creator && (
            <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[auto_1fr] lg:grid-cols-[250px_1fr] lg:grid-rows-1 xl:grid-cols-[250px_1fr_270px]">

              {/* ═════════ LEFT: identity ═════════ */}
              <aside className="border-b border-slate-100 px-4 pb-3 pt-4 lg:flex lg:flex-col lg:border-b-0 lg:border-r lg:px-7 lg:py-6">
                <button onClick={goBack} aria-label="Go back"
                  className="mb-3 inline-flex cursor-pointer items-center gap-1.5 self-start rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-slate-600 ring-1 ring-slate-200 transition hover:text-violet-700 hover:ring-violet-300 lg:mb-5">
                  <ArrowLeft className="h-3.5 w-3.5" /> Back
                </button>
                <div className="flex flex-col items-center gap-3 text-center lg:items-start lg:gap-0 lg:text-left">
                  <div className="relative flex-shrink-0">
                    <Avatar u={creator} className="h-24 w-24 text-2xl shadow-xl shadow-violet-950/20 ring-4 ring-white lg:h-36 lg:w-36 lg:text-4xl" />
                    {isCreator && (
                      <span title="Travel creator"
                        className="absolute right-0.5 top-0.5 grid h-7 w-7 place-items-center rounded-full bg-gradient-to-br from-fuchsia-500 to-orange-400 text-white shadow-md ring-2 ring-white lg:right-1 lg:top-1 lg:h-8 lg:w-8">
                        <Star className="h-3 w-3 fill-white lg:h-4 lg:w-4" />
                      </span>
                    )}
                  </div>

                  <div className="w-full min-w-0 lg:mt-5">
                    <h1 className="truncate text-lg font-semibold tracking-tight text-slate-900 lg:text-2xl">{name}</h1>
                    <p className="truncate text-xs font-bold text-slate-500">{role}{creator.username ? <span className="font-medium text-slate-400"> · @{creator.username}</span> : null}</p>
                    <div className="mt-2.5">
                      {isOwner ? (
                        <Link to="/profile"
                          className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 px-4 py-1.5 text-xs font-bold text-slate-700 transition hover:bg-slate-200">
                          <Pencil className="h-3 w-3" /> Edit profile
                        </Link>
                      ) : (
                        <button onClick={toggleFollow} disabled={followBusy}
                          className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-bold transition disabled:opacity-60 ${
                            following
                              ? 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                              : 'bg-gradient-to-r from-fuchsia-500 to-orange-400 text-white shadow-md shadow-fuchsia-500/30 hover:brightness-110'}`}>
                          {following ? <><UserCheck className="h-3.5 w-3.5" /> Following</> : <><UserPlus className="h-3.5 w-3.5" /> Follow</>}
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <div className="mt-4 flex justify-center gap-8 lg:mt-7 lg:justify-start lg:gap-7 lg:border-b lg:border-slate-100 lg:pb-6">
                  <Stat value={reels.length} label="Reels" />
                  <Stat value={followers} label="Followers" onClick={() => setShowFollowers(true)} />
                  <Stat value={totalLikes} label="Likes" />
                </div>

                {/* Section nav: vertical list on desktop, pills on mobile */}
                <nav className="-mx-1 mt-4 flex justify-center gap-1 overflow-x-auto lg:mx-0 lg:mt-6 lg:flex-col lg:justify-start lg:gap-0.5">
                  {tabs.map(t => (
                    <button key={t.key} onClick={() => goTab(t.key)}
                      className={`flex flex-shrink-0 cursor-pointer items-center gap-2 rounded-full px-3.5 py-1.5 text-sm transition lg:rounded-none lg:px-0 lg:py-1.5 lg:text-[15px] ${
                        tab === t.key
                          ? 'bg-slate-900 font-semibold text-white lg:bg-transparent lg:text-slate-900'
                          : 'text-slate-400 hover:text-slate-700'}`}>
                      <span className={`hidden h-1.5 w-1.5 rounded-full lg:inline-block ${tab === t.key ? 'bg-gradient-to-r from-fuchsia-500 to-orange-400' : 'bg-transparent'}`} />
                      {t.label}
                      {t.count > 0 && <span className={`text-[11px] ${tab === t.key ? 'text-white/70 lg:text-slate-400' : 'text-slate-300'}`}>{t.count}</span>}
                    </button>
                  ))}
                </nav>

                <p className="mt-auto hidden pt-6 text-[10px] font-medium uppercase tracking-[0.14em] text-slate-300 lg:block">Hoppity creator</p>
              </aside>

              {/* ═════════ CENTRE: banner, popular, content (scrolls) ═════════ */}
              <section className="min-h-0 space-y-4 overflow-y-auto overscroll-contain p-3 sm:p-5 lg:space-y-5 lg:p-6">
                {/* Featured banner */}
                <div className="relative h-44 overflow-hidden rounded-3xl bg-violet-700 sm:h-56">
                  {featured && <ReelThumb reel={featured} className="absolute inset-0 scale-105" />}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-black/20 to-black/10" />
                  <div className="absolute inset-0 flex flex-col items-center justify-center px-4 text-center">
                    <h2 className="line-clamp-1 max-w-full text-4xl font-black uppercase tracking-tight text-white drop-shadow-lg sm:text-6xl">
                      {heroTitle}
                    </h2>
                    {featured ? (
                      <Link to={`/discover?reel=${featured.id}`}
                        className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-gradient-to-r from-fuchsia-500 to-orange-400 px-4 py-1.5 text-xs font-bold text-white shadow-lg shadow-black/20 transition hover:scale-105">
                        <Play className="h-3 w-3 fill-white" /> Featured reel
                      </Link>
                    ) : (
                      <p className="mt-2 text-xs font-semibold text-white/80">{role} on Hoppity</p>
                    )}
                  </div>
                </div>

                {/* Section content */}
                <div ref={contentRef} className={`${card} scroll-mt-4 p-4`}>
                  <div className="mb-4 flex items-center justify-between">
                    <Label>{tabs.find(t => t.key === tab)?.label}</Label>
                    {tab === 'saved' && <span className="text-[10px] text-slate-400">Only you can see this</span>}
                  </div>

                  {busyTab && (
                    <div className="grid grid-cols-3 gap-2.5 md:grid-cols-4">
                      {[...Array(8)].map((_, i) => <div key={i} className="aspect-[9/16] animate-pulse rounded-2xl bg-violet-100/70" />)}
                    </div>
                  )}

                  {!busyTab && tab === 'reels' && (rows.length
                    ? <div className="grid grid-cols-3 gap-2.5 md:grid-cols-4">{rows.map(r => <ReelTile key={r.id} reel={r} />)}</div>
                    : <Empty icon={Film} title="No reels yet" hint={`${firstName} hasn't posted any reels.`} />)}

                  {!busyTab && tab === 'blogs' && (rows.length
                    ? <div className="grid gap-3 md:grid-cols-2">{rows.map(b => <BlogCard key={b.id} blog={b} />)}</div>
                    : <Empty icon={BookOpen} title="No blogs yet" hint={`${firstName} hasn't published any blogs.`} />)}

                  {!busyTab && tab === 'saved' && (rows.length
                    ? <div className="grid grid-cols-3 gap-2.5 md:grid-cols-4">{rows.map(r => <ReelTile key={r.id} reel={r} />)}</div>
                    : <Empty icon={Bookmark} title="Nothing saved" hint="Reels you save will show up here." />)}
                </div>

                {/* About — only below xl (on xl it has its own column) */}
                <div className={`${card} p-5 xl:hidden`}><About {...aboutProps} /></div>
              </section>

              {/* ═════════ RIGHT: about (xl+) ═════════ */}
              <aside className="hidden min-h-0 overflow-y-auto border-l border-slate-100 px-6 py-7 xl:block">
                <About {...aboutProps} />
              </aside>
            </div>
          )}
        </div>
      </main>

      {note && (
        <div className="pointer-events-none fixed bottom-6 left-1/2 z-[75] -translate-x-1/2 rounded-full bg-slate-900/90 px-4 py-2 text-xs font-semibold text-white shadow-lg">
          {note}
        </div>
      )}
      {showFollowers && <FollowersModal creatorId={id} onClose={() => setShowFollowers(false)} />}
    </div>
  )
}