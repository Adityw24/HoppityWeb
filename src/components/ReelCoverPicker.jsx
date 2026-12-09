import { useEffect, useRef, useState } from 'react'
import { ImagePlus, Loader2, X } from 'lucide-react'
import { coverBlob, imageFileToCover, setReelCover } from '../lib/reels'

// A cover is { blob, url, kind }:
//   kind 'frame'   → a frame grabbed from the video
//   kind 'image'   → an image the creator uploaded
//   kind 'current' → the reel's existing cover (blob is null; nothing to upload)
export const makeCover = (blob, kind) => ({ blob, url: URL.createObjectURL(blob), kind })
export const revokeCover = (c) => { if (c?.url?.startsWith('blob:')) URL.revokeObjectURL(c.url) }

// Scrub the video to choose a frame, or upload your own image.
export default function ReelCoverPicker({ videoSrc, cover, onChange, disabled, startAt = 0.5 }) {
  const videoRef  = useRef(null)
  const fileRef   = useRef(null)
  const wantFrame = useRef(false)
  const timer     = useRef(null)
  const coverRef  = useRef(cover)
  coverRef.current = cover

  const [duration, setDuration] = useState(0)
  const [time, setTime]         = useState(startAt)
  const [busy, setBusy]         = useState(false)
  const [error, setError]       = useState('')
  const [pending, setPending]   = useState(false)   // scrubbing, frame not captured yet

  // The live video is the preview only while choosing a frame; otherwise show the image.
  const showVideo = pending || !cover || cover.kind === 'frame'

  const replace = (next) => { revokeCover(coverRef.current); onChange(next) }

  const capture = async () => {
    const v = videoRef.current
    if (!v) return
    try {
      setError('')
      replace(makeCover(await coverBlob(v, v.videoWidth, v.videoHeight), 'frame'))
    } catch (e) { setError(e.message) }
    finally { setPending(false) }
  }

  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    const onMeta = () => {
      setDuration(v.duration || 0)
      v.currentTime = Math.min(startAt, (v.duration || 0) / 2)
    }
    const onSeeked = () => {
      if (!wantFrame.current) return
      clearTimeout(timer.current)
      timer.current = setTimeout(() => { wantFrame.current = false; capture() }, 200)
    }
    v.addEventListener('loadedmetadata', onMeta)
    v.addEventListener('seeked', onSeeked)
    return () => {
      clearTimeout(timer.current)
      v.removeEventListener('loadedmetadata', onMeta)
      v.removeEventListener('seeked', onSeeked)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoSrc])

  const scrub = (t) => {
    setTime(t)
    setPending(true)
    wantFrame.current = true
    if (videoRef.current) videoRef.current.currentTime = t
  }

  const pickImage = async (file) => {
    if (!file) return
    setBusy(true); setError('')
    try { replace(makeCover(await imageFileToCover(file), 'image')) }
    catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }

  return (
    <div className="flex gap-4">
      <div className="relative aspect-[9/16] w-28 flex-shrink-0 overflow-hidden rounded-xl bg-slate-900 ring-1 ring-violet-200">
        {/* crossOrigin so frames of an already-uploaded (Supabase-hosted) video can be captured */}
        <video ref={videoRef} src={videoSrc} crossOrigin="anonymous" muted playsInline preload="auto"
          className={`h-full w-full object-cover ${showVideo ? '' : 'hidden'}`} />
        {!showVideo && cover?.url && <img src={cover.url} alt="Reel cover" className="h-full w-full object-cover" />}
        {busy && (
          <div className="absolute inset-0 grid place-items-center bg-black/40">
            <Loader2 className="h-5 w-5 animate-spin text-white" />
          </div>
        )}
      </div>

      <div className="flex min-w-0 flex-1 flex-col justify-center gap-3">
        <div>
          <p className="text-xs font-semibold text-slate-600">Pick a frame</p>
          <input type="range" min={0} max={duration || 1} step={0.1} value={time}
            disabled={disabled || !duration} onChange={e => scrub(Number(e.target.value))}
            className="mt-1.5 w-full cursor-pointer accent-violet-600 disabled:opacity-40" />
          <p className="text-[11px] text-slate-400">{time.toFixed(1)}s of {duration.toFixed(1)}s</p>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-300">or</span>
          <button type="button" disabled={disabled || busy} onClick={() => fileRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-violet-200 bg-violet-50 px-3 py-1.5 text-xs font-bold text-violet-700 transition hover:bg-violet-100 disabled:opacity-40 cursor-pointer">
            <ImagePlus className="h-3.5 w-3.5" /> Upload image
          </button>
          <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden"
            onChange={e => { pickImage(e.target.files?.[0]); e.target.value = '' }} />
        </div>

        {cover?.kind === 'image' && <p className="text-[11px] text-slate-400">Using your image. Move the slider to use a frame instead.</p>}
        {error && <p className="text-[11px] font-semibold text-red-600">{error}</p>}
      </div>
    </div>
  )
}

// Modal for changing the cover of an already-posted reel.
// Rendered only from the creator's own profile grid (ReelsGrid with isOwner).
export function ReelCoverEditor({ reel, user, onClose, onSaved }) {
  const [cover, setCover] = useState(() =>
    reel.thumbnail_url ? { blob: null, url: reel.thumbnail_url, kind: 'current' } : null)
  const [busy, setBusy]   = useState(false)
  const [error, setError] = useState('')
  const coverRef = useRef(cover)
  coverRef.current = cover

  useEffect(() => () => revokeCover(coverRef.current), [])
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !busy) onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [busy, onClose])

  const save = async () => {
    if (!cover?.blob || busy) return
    setBusy(true); setError('')
    try {
      onSaved(await setReelCover(reel, user.id, cover.blob))
      onClose()
    } catch (e) {
      console.error('setReelCover:', e)
      setError(e.message || 'Could not update the cover. Try again.')
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-end justify-center bg-black/60 backdrop-blur-sm sm:items-center sm:p-6">
      <div role="dialog" aria-label="Edit reel cover" className="w-full max-w-md rounded-t-3xl bg-white shadow-2xl sm:rounded-3xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
          <h2 className="text-base font-black text-slate-900">Edit cover</h2>
          <button onClick={onClose} disabled={busy} aria-label="Close"
            className="rounded-full p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-40 cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-6">
          <ReelCoverPicker videoSrc={reel.video_url} cover={cover} onChange={setCover} disabled={busy} />
          <p className="mt-4 text-[11px] text-slate-400">This is what people see on your profile and in the feed before the reel plays.</p>
          {error && <p className="mt-3 rounded-xl bg-red-50 px-3.5 py-2.5 text-xs font-semibold text-red-700">{error}</p>}
        </div>

        <div className="flex justify-end gap-2 border-t border-slate-100 px-6 py-4">
          <button onClick={onClose} disabled={busy}
            className="rounded-xl bg-slate-100 px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-200 disabled:opacity-40 cursor-pointer">
            Cancel
          </button>
          <button onClick={save} disabled={!cover?.blob || busy}
            className="flex items-center gap-2 rounded-xl bg-violet-700 px-5 py-2.5 text-sm font-bold text-white hover:bg-violet-800 disabled:opacity-40 cursor-pointer">
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}
            {busy ? 'Saving…' : 'Save cover'}
          </button>
        </div>
      </div>
    </div>
  )
}