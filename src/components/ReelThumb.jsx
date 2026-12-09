// The one place a reel's grid thumbnail is rendered — used by the owner's
// profile grid AND the public creator page, so both always show the same cover.
// Reads cover_url / image_url directly too, so it works even on un-normalized rows.
export default function ReelThumb({ reel, className = '' }) {
  const src = reel.thumbnail_url || reel.cover_url || reel.image_url
  return src
    ? <img src={src} alt="" loading="lazy" className={`h-full w-full object-cover ${className}`} />
    : <video src={`${reel.video_url}#t=0.5`} preload="metadata" muted playsInline
        className="h-full w-full object-cover" />
}