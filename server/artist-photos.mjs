// The artists' pictures: where an artist is drawn, its own picture instead of one of its covers.
// Found by the source in the network, behind the same switch as the details ("Cerca i dettagli in
// rete"), with their requests, pace and waits (details.mjs).
//
// - An artist is a whole artist credit of a track, as the app groups them (ids.mjs artistIdOf).
//   The name looked for is the credit itself, then its first name ("A feat. B": A).
// - MusicBrainz: the artists that name answers to (the name, an alias or a sort name, as for the
//   genres). The only artist of that name, asked by the whole credit: that artist. Several of
//   that name (even ones the search scores low), or the first name of a longer credit ("Bob" of
//   "Bob & Alice", who may be a duo MusicBrainz does not know): the one a song of ours by that
//   credit is found in (its title and length, the artist's id; three songs tried), else no
//   picture. A wrong face is worse than a cover.
// - Wikidata: the image of the item MusicBrainz links the artist to (P18, the preferred one), a
//   file of Wikimedia Commons, asked 1280 px wide.
// - The picture is cut to a square (ffmpeg; without it, kept as it is) and stored twice, 640 and
//   320 px, as the artist's shared cover (library.mjs, kind "artist"): it reaches the apps with the
//   library, and an app before 1.1.9 simply does not look at it.
// - One artist at a time, after the details' own queue is empty; what was found, and what was
//   not, is kept in artist-photos.json, so each artist is asked once. A failure (a service busy)
//   is tried again after 2 h, 4 h, 8 h, then once a week; "no picture" is final until
//   PHOTOS_V moves.
// - What leaves the source: the artist's name and a song's title and length to MusicBrainz (as for the
//   genres), the artist's item to Wikidata, the picture's file name to Wikimedia Commons.

import path from 'node:path'
import { artistIdOf } from './ids.mjs'
import { saveCoverBytes, UNKNOWN_ARTIST } from './media.mjs'
import { firstArtist, hintsOf, searchQuery, chooseFromSearch, wikidataOf, norm, LookupFailed, Stopped, Offline } from './details.mjs'
import { writeJsonAtomicSync, readJsonFile, logError } from './util.mjs'

// Asked again when this moves (a better way to find the artist or the picture).
export const PHOTOS_V = 1
export const PHOTO_PIXELS = { small: 320, large: 640 }
const ASK_WIDTH = 1280
const START_DELAY_MS = 90 * 1000
const IDLE_MS = 10 * 60 * 1000 // nothing to ask: the library is looked at again after this
const BUSY_MS = 15 * 1000 // the details' queue is at work: its turn first
const RETRY_BASE_MS = 2 * 3600 * 1000
const AFTER_FAILURE_MS = 60 * 1000 // a service said it is busy: a pause before the next artist
const MAX_TRIES = 4
const LATE_RETRY_MS = 7 * 24 * 3600 * 1000 // after those tries: a service down for days must not leave an artist without for good
const SONGS_TRIED = 3

/** The image of a Wikidata item's claims: the file name of its preferred P18 statement, else the first. */
export function imageOf (claims) {
  const list = claims && Array.isArray(claims.P18) ? claims.P18 : []
  const names = (rank) => list
    .filter((c) => c && c.rank === rank && c.mainsnak && c.mainsnak.datavalue && typeof c.mainsnak.datavalue.value === 'string')
    .map((c) => c.mainsnak.datavalue.value.trim())
    .filter((s) => s !== '' && s.length <= 240 && !/[\u0000-\u001f#<>[\]|{}]/.test(s))
  return names('preferred')[0] || names('normal')[0] || null
}

export class ArtistPhotos {
  /**
   * @param {object} deps
   * @param {import('./library.mjs').Library} deps.library
   * @param {import('./details.mjs').Details} deps.details  its switch, requests and pace
   * @param {string} deps.dataDir
   * @param {((bytes: Buffer, px: number) => Promise<Buffer|null>)|null} [deps.square]  the picture cut to a square
   * @param {number} [deps.startDelayMs]
   * @param {number} [deps.idleMs]
   * @param {number} [deps.busyMs]
   * @param {number} [deps.retryBaseMs]
   * @param {() => number} [deps.now]
   */
  constructor ({ library, details, dataDir, square = null, startDelayMs = START_DELAY_MS, idleMs = IDLE_MS, busyMs = BUSY_MS, retryBaseMs = RETRY_BASE_MS, failureMs = AFTER_FAILURE_MS, now = Date.now }) {
    this.library = library
    this.details = details
    this.square = square
    this.startDelayMs = startDelayMs
    this.idleMs = idleMs
    this.busyMs = busyMs
    this.retryBaseMs = retryBaseMs
    this.failureMs = failureMs
    this.now = now
    this.file = path.join(path.resolve(dataDir), 'artist-photos.json')
    this._records = new Map() // artist id -> { v, state: 'found'|'none'|'failed', at, tries }
    this._timer = null
    this._running = false
    this._abort = null
    this._closed = false
    this._waiters = []
    this.stats = { found: 0, none: 0, failed: 0 }
  }

  get active () {
    return this.details !== null && this.details.active && Boolean(this.details.urls.commons) && Boolean(this.details.urls.wikidata)
  }

  /** Read artist-photos.json and plan the first round. */
  start () {
    const data = readJsonFile(this.file)
    if (data && data.schema === 1 && data.artists && typeof data.artists === 'object') {
      for (const [id, r] of Object.entries(data.artists)) {
        if (r && typeof r === 'object' && ['found', 'none', 'failed'].includes(r.state) && Number.isFinite(r.at)) {
          this._records.set(id, { v: r.v, state: r.state, at: r.at, tries: Number.isInteger(r.tries) ? r.tries : 1 })
        }
      }
    }
    if (this.active) this._later(this.startDelayMs)
  }

  close () {
    this._closed = true
    if (this._timer !== null) clearTimeout(this._timer)
    this._timer = null
    if (this._abort !== null) this._abort.abort()
    const waiters = this._waiters
    this._waiters = []
    for (const resolve of waiters) resolve()
  }

  /** Resolves when a round ended with nothing left to ask now (tests). */
  settled () {
    if (this._closed || !this.active) return Promise.resolve()
    return new Promise((resolve) => this._waiters.push(resolve))
  }

  /** The numbers of /admin/health. */
  health () {
    const counts = { found: 0, none: 0, failed: 0 }
    for (const r of this._records.values()) if (r.v === PHOTOS_V) counts[r.state]++
    return { enabled: this.active && this.details.enabled, ...counts, left: this.active ? this._due().length : 0 }
  }

  _later (ms) {
    if (this._closed) return
    if (this._timer !== null) clearTimeout(this._timer)
    this._timer = setTimeout(() => {
      this._timer = null
      this._round().catch((err) => {
        logError('artist pictures: ' + (err && err.message))
        this._later(this.idleMs)
      })
    }, ms)
    if (typeof this._timer.unref === 'function') this._timer.unref()
  }

  /** The artists of the library, each credit once: id -> { name, tracks }. */
  _artists () {
    const out = new Map()
    for (const t of this.library.tracks.values()) {
      const name = typeof t.artist === 'string' ? t.artist : ''
      if (name === '' || name === UNKNOWN_ARTIST) continue
      const id = artistIdOf(name)
      let a = out.get(id)
      if (a === undefined) out.set(id, (a = { id, name, tracks: [] }))
      if (a.tracks.length < SONGS_TRIED) a.tracks.push(t)
    }
    return out
  }

  _retryAt (r) {
    if (r.state !== 'failed') return Infinity
    return r.at + (r.tries >= MAX_TRIES ? Math.max(LATE_RETRY_MS, this.retryBaseMs) : this.retryBaseMs * 2 ** (r.tries - 1))
  }

  /** The artists to ask now: never asked by this version, or a failure whose time came. A picture already there is left alone. */
  _due () {
    const now = this.now()
    const due = []
    for (const a of this._artists().values()) {
      if (this.library.customCovers.artist.has(a.id)) continue
      const r = this._records.get(a.id)
      // "found" with no picture here: the library came back from a copy without it.
      if (r === undefined || r.v !== PHOTOS_V || r.state === 'found' || this._retryAt(r) <= now) due.push(a)
    }
    return due
  }

  _settle () {
    const waiters = this._waiters
    this._waiters = []
    for (const resolve of waiters) resolve()
  }

  async _round () {
    if (this._closed || this._running) return
    if (!this.active || !this.details.enabled) {
      this._settle()
      return this._later(this.idleMs)
    }
    // The details of the songs first: they share the same services.
    if (this.details.queued > 0) return this._later(this.busyMs)
    const due = this._due()
    if (due.length === 0) {
      this._settle()
      return this._later(this.idleMs)
    }
    this._running = true
    let wait = 0
    try {
      wait = await this._ask(due[0])
    } finally {
      this._running = false
    }
    this._later(wait)
  }

  // One artist. Returns how long to wait before the next one.
  async _ask (artist) {
    const prev = this._records.get(artist.id)
    const tries = prev !== undefined && prev.v === PHOTOS_V && prev.state === 'failed' ? prev.tries + 1 : 1
    this._abort = new AbortController()
    const ctx = { throttled: 0, signal: this._abort.signal, answered: false, keySkipped: false }
    let state = 'none'
    try {
      const picture = await this._find(artist, ctx)
      if (picture !== null && !this._closed) {
        const stored = await this._store(artist, picture)
        // The artist left the library meanwhile: nothing is known of it, it is asked when it is back.
        if (stored === 'gone') return 0
        if (stored === 'stored') state = 'found'
      }
    } catch (err) {
      if (err instanceof Stopped || this._closed) return this.idleMs
      // The network is away: nothing is written, the same artist again later.
      if (err instanceof Offline) return this.idleMs
      // Why, once per try: without it a service that refuses everything looks like bad luck.
      logError('picture of ' + artist.id + ' not found now: ' + (err && err.message))
      state = 'failed'
    } finally {
      this._abort = null
    }
    // Closing cut the work short (a picture not cut, not stored): that says nothing of the artist.
    if (this._closed) return this.idleMs
    this._records.set(artist.id, { v: PHOTOS_V, state, at: this.now(), tries })
    this.stats[state]++
    this._save()
    return state === 'failed' ? this.failureMs : 0
  }

  // The picture's bytes, or null: no such artist, no item, no image.
  async _find (artist, ctx) {
    const d = this.details
    const first = firstArtist(artist.name)
    const names = [artist.name.trim()]
    if (first !== null && norm(first) !== norm(names[0])) names.push(first)
    let mbid = null
    for (const name of names) {
      mbid = await this._artistNamed(name, artist, name !== names[0], ctx)
      if (mbid !== null) break
    }
    if (mbid === null) return null
    const answer = await d._mb('/ws/2/artist/' + encodeURIComponent(mbid) + '?inc=url-rels&fmt=json', ctx)
    const qid = answer === null ? null : wikidataOf(answer)
    if (qid === null) return null
    // Its image statements alone: the whole item of a famous artist is megabytes.
    const item = await d._wd('/w/api.php?action=wbgetclaims&entity=' + qid + '&property=P18&format=json', ctx)
    const file = item ? imageOf(item.claims) : null
    if (file === null) return null
    return d._commons(file, ASK_WIDTH, ctx)
  }

  // The one MusicBrainz artist of a name: the only one of that name (when the name is the whole
  // credit), else the one a song of ours is found in.
  async _artistNamed (name, artist, partOfCredit, ctx) {
    const d = this.details
    const ids = await d._artistsNamed(name, ctx)
    if (ids.length === 0) return null
    if (ids.length === 1 && !partOfCredit && !(d._artistHomonyms.get(norm(name)) > 1)) return ids[0]
    for (const track of artist.tracks) {
      const hints = hintsOf(track)
      const ms = typeof track.duration === 'number' ? Math.round(track.duration * 1000) : null
      if (!hints.usable || ms === null) continue
      for (const id of ids) {
        const q = searchQuery({ title: hints.title, artist: null }, ms) + ' AND arid:' + id
        const found = await d._mb('/ws/2/recording?query=' + encodeURIComponent(q) + '&fmt=json&limit=10', ctx)
        if (found !== null && chooseFromSearch(found, { ...hints, artist: null }, ms) !== null) return id
      }
    }
    return null
  }

  // The picture as the artist's shared cover, in its two sizes: 'stored', or 'gone' (the artist
  // left the library meanwhile, or the source is closing), or 'has' (it got one meanwhile).
  async _store (artist, bytes) {
    const sized = {}
    for (const size of ['large', 'small']) {
      let cut = null
      if (this.square !== null) {
        try {
          cut = await this.square(bytes, PHOTO_PIXELS[size])
        } catch (err) {
          logError('picture of ' + artist.id + ' not cut to a square: ' + (err && err.message))
        }
      }
      sized[size] = cut !== null ? cut : bytes
    }
    if (this._closed || !this._artists().has(artist.id)) return 'gone'
    if (this.library.customCovers.artist.has(artist.id)) return 'has'
    const large = saveCoverBytes(sized.large, this.library.coversDir)
    const small = saveCoverBytes(sized.small, this.library.coversDir)
    this.library.batch(() => {
      this.library.setCustomCover('artist', artist.id, 'large', large)
      this.library.setCustomCover('artist', artist.id, 'small', small)
    })
    return 'stored'
  }

  _save () {
    try {
      writeJsonAtomicSync(this.file, { schema: 1, artists: Object.fromEntries(this._records) })
    } catch (err) {
      logError('artist-photos.json write failed: ' + err.message)
    }
  }
}
