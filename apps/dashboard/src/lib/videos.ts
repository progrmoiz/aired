// The "Now send it" demo episodes, from the file the marketing site uses
// (apps/web/videos.json; apps/worker/scripts/video-help.ts writes the site's
// markup from it). An episode that isn't public on YouTube yet would show
// "Video unavailable", so it counts as missing until its go-live time.
import data from '../../../web/videos.json'

export type Episode = (typeof data.episodes)[number]

/** As GRACE_MS in video-help.ts: YouTube can take a few minutes to make a scheduled video public. */
const GRACE_MS = 10 * 60 * 1000

export function isLive(e: Pick<Episode, 'live'>, now = Date.now()): boolean {
  return now >= Date.parse(e.live) + GRACE_MS
}

/** Episode `ep`, or undefined if there's no such episode or it isn't public yet. */
export function liveEpisode(ep: number, now = Date.now()): Episode | undefined {
  const e = data.episodes.find((x) => x.ep === ep)
  return e && isLive(e, now) ? e : undefined
}

/** "0:58", "1:03", as YouTube shows a length. */
export function clock(seconds: number): string {
  const s = Math.floor(seconds)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export const watchUrl = (e: Episode) => `https://www.youtube.com/watch?v=${e.id}`
export const embedUrl = (e: Episode) => `https://www.youtube-nocookie.com/embed/${e.id}?autoplay=1&rel=0&playsinline=1`
