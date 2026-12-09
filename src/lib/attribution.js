import { supabase } from './supabase'

const ANON_KEY = 'hoppity_anon_id';
const SEEN_KEY = 'hoppity_attr_seen'; // avoids re-logging the same URL on re-renders

function safeGet(storage, key) {
  try { return storage.getItem(key); } catch { return null; }
}
function safeSet(storage, key, value) {
  try { storage.setItem(key, value); } catch { /* private mode etc. */ }
}

/** Stable per-browser id, created on first visit. */
export function getAnonId() {
  let id = safeGet(localStorage, ANON_KEY);
  if (!id) {
    id = (crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    safeSet(localStorage, ANON_KEY, id);
  }
  return id;
}

async function logEvent({ reelId = null, refCode = null }) {
  const { error } = await supabase.rpc('log_attribution_event', {
    p_anon_id: getAnonId(),
    p_reel_id: reelId,
    p_ref_code: refCode,
    p_landing_path: window.location.pathname,
  });
  if (error) console.warn('[attribution] log failed', error.message);
}

/** Call when a viewer taps "Book Now" / "Explore" on a reel. */
export function logReelClick(reelId) {
  if (!reelId) return Promise.resolve();
  return logEvent({ reelId });
}

/**
 * Call on every route change (App-level). Picks up:
 *   ?ref_reel=<reel uuid>   – reel CTA links (your current checkout URL)
 *   ?ref=<creator code>     – creator referral links, e.g. hoppity.in/explore?ref=creator123
 */
export function captureAttributionFromUrl(search = window.location.search) {
  const params = new URLSearchParams(search);
  const reelId = params.get('ref_reel');
  const refCode = params.get('ref');
  if (!reelId && !refCode) return;

  const fingerprint = `${reelId ?? ''}|${refCode ?? ''}`;
  if (safeGet(sessionStorage, SEEN_KEY) === fingerprint) return;
  safeSet(sessionStorage, SEEN_KEY, fingerprint);

  if (reelId) logEvent({ reelId });
  else logEvent({ refCode });
}

/** Call once when the user signs in: links their anonymous clicks to the account. */
export async function linkAnonAttribution() {
  const { error } = await supabase.rpc('link_anon_attribution', { p_anon_id: getAnonId() });
  if (error) console.warn('[attribution] link failed', error.message);
}

/** Wire-up helper: call once at app start. */
export function initAttribution() {
  captureAttributionFromUrl();
  const { data } = supabase.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_IN') linkAnonAttribution();
  });
  return () => data?.subscription?.unsubscribe();
}