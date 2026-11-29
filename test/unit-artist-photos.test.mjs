// The artists' pictures with fake MusicBrainz, Wikidata and Wikimedia Commons servers
// (test/fake-services.mjs): who gets one and who does not, what is asked and how often, what is
// kept between two starts, and how a picture reaches the apps.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createMPfy } from '../server/app.mjs'
import { artistIdOf, albumIdOf } from '../server/ids.mjs'
import { imageOf, PHOTOS_V } from '../server/artist-photos.mjs'
import { squareArgs } from '../server/ffmpeg.mjs'
import { fnvId } from '../web/js/merge.js'
import { tmpDir, cleanup, json, makeMp3, fakePng, makeProfile, device, testWhoIs, fakeTool, fakeFfmpeg, waitFor } from './helpers.mjs'
import { fakeServices } from './fake-services.mjs'

const body = (r) => json(r)
const FAST = { acoustid: 0, musicbrainz: 0, caa: 0, wikidata: 0, commons: 0 }
const PHOTOS = { startDelayMs: 30, idleMs: 60, busyMs: 20, failureMs: 20 }

function jpeg (seed) {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from('JFIF\0' + seed.padEnd(9, '.')), Buffer.from([0xff, 0xd9])])
}
const wikidata = (qid) => [{ type: 'wikidata', url: { resource: 'https://www.wikidata.org/wiki/' + qid } }]
const image = (qid, ...claims) => ({ entities: { [qid]: { claims: { P18: claims.map(([value, rank = 'normal']) => ({ rank, mainsnak: { datavalue: { value, type: 'string' } } })) } } } })
const named = (name) => 'artist?query=' + encodeURIComponent('artist:"' + name + '" OR alias:"' + name + '" OR sortname:"' + name + '"') + '&fmt=json&limit=5'

async function start (t, { svc, ff = null, dir = null, opts = {}, profile = null } = {}) {
  const c = cleanup(t)
  const dataDir = dir || c.dir(tmpDir())
  const work = c.dir(tmpDir('mpfy-photos-'))
  const fpcalc = fakeTool(work, 'fpcalc', {})
  const ffmpeg = ff === null ? null : fakeFfmpeg(work, ff)
  const app = c.close(await createMPfy({
    dataDir, port: 0, adminPort: 0, p2p: false, debounceMs: 10, ffmpeg: ffmpeg === null ? null : ffmpeg.command, fpcalc: fpcalc.command, sevenZip: null, whoIs: testWhoIs,
    detailsUrls: svc.urls, detailsFillDelayMs: 20, detailsPace: FAST, detailsPollMs: 100, detailsGenres: false, artistPhotosOptions: PHOTOS, ...opts
  }))
  await app.jobsStarted
  if (profile === null) app.people.openClaim(30)
  const mine = profile || makeProfile()
  const owner = device(app, { profile: mine, name: 'Bacca' })
  assert.equal(body(await owner.call('GET', '/api/profile')).role, 'owner')
  const upload = async (title, artist, n) => {
    const r = await owner.call('PUT', '/api/upload/' + encodeURIComponent(title + '.mp3'), { body: makeMp3({ frames: 2000, title, artist, album: 'Disco di ' + artist, cover: fakePng(n) }) })
    assert.equal(r.status, 200, r.body.toString())
    return body(r).track
  }
  return { app, dir: dataDir, owner, upload, ffmpeg, profile: mine }
}

// Every artist asked, none left: the rounds end.
const asked = (app) => waitFor(() => (app.artistPhotos.health().left === 0 && app.details.queued === 0 ? true : null), { what: 'the artists\' pictures' })

test('the ids and the rules: the artist id is the web\'s; the image of an item; a square cut', () => {
  for (const name of ['Vaundy', 'ヨルシカ', 'A feat. B', '', 'Sinéad O\'Connor', '𝄞 clef']) assert.equal(artistIdOf(name), fnvId(name), JSON.stringify(name))
  assert.notEqual(artistIdOf('Queen'), albumIdOf({ artist: 'Queen', album: '' }), 'an artist and an album of the same name never share an id')
  const claim = (value, rank = 'normal') => ({ rank, mainsnak: { datavalue: { value, type: 'string' } } })
  assert.equal(imageOf({ P18: [claim('Uno.jpg'), claim('Due.jpg', 'preferred')] }), 'Due.jpg', 'the preferred one')
  assert.equal(imageOf({ P18: [claim('Vecchia.jpg', 'deprecated'), claim('Uno.jpg')] }), 'Uno.jpg', 'never a deprecated one')
  assert.equal(imageOf({ P18: [{ rank: 'normal', mainsnak: { snaktype: 'novalue' } }] }), null)
  assert.equal(imageOf({ P18: [claim('a|b.jpg'), claim('x'.repeat(300))] }), null, 'no file name that could not be one')
  assert.equal(imageOf({}), null)
  assert.equal(imageOf(null), null)
  const vf = squareArgs('in', 640, 'out')[squareArgs('in', 640, 'out').indexOf('-vf') + 1]
  assert.match(vf, /^crop='min\(iw,ih\)':'min\(iw,ih\)':'\(iw-min\(iw,ih\)\)\/2':'\(ih-min\(iw,ih\)\)\/5',scale=w='min\(640,iw\)':h='min\(640,ih\)'$/)
})

test('an artist with an image on its Wikidata item gets it as its shared cover, in two sizes; the others keep none; each artist is asked once and what was found outlives a restart', async (t) => {
  const svc = await fakeServices()
  cleanup(t).close(svc)
  svc.answers.mb = {
    [named('Vaundy')]: { artists: [{ id: 'a1', name: 'Vaundy', score: 100 }] },
    'artist/a1': { id: 'a1', relations: wikidata('Q1') },
    // No item on MusicBrainz.
    [named('Senza Voce')]: { artists: [{ id: 'a2', name: 'Senza Voce', score: 100 }] },
    'artist/a2': { id: 'a2', relations: [] },
    // An item with no image.
    [named('Senza Volto')]: { artists: [{ id: 'a3', name: 'Senza Volto', score: 100 }] },
    'artist/a3': { id: 'a3', relations: wikidata('Q3') },
    // A credit of two: the credit is no artist, its first name is one a song of ours is found in.
    [named('Ado, Ospite')]: { artists: [] },
    [named('Ado')]: { artists: [{ id: 'a4', name: 'Ado', score: 100 }] },
    'artist/a4': { id: 'a4', relations: wikidata('Q4') },
    // A file Commons does not have (any more).
    [named('Sparita')]: { artists: [{ id: 'a5', name: 'Sparita', score: 100 }] },
    'artist/a5': { id: 'a5', relations: wikidata('Q5') }
  }
  svc.answers.wikidata = {
    'Q1|claims': image('Q1', ['Vaundy in 2023.jpg']),
    'Q3|claims': { entities: { Q3: { claims: { P136: [] } } } },
    'Q4|claims': image('Q4', ['Ado logo.svg'], ['Ado live.jpg', 'preferred']),
    'Q5|claims': image('Q5', ['Tolta.jpg'])
  }
  svc.answers.commons = { 'Vaundy_in_2023.jpg': jpeg('vaundy'), 'Ado_live.jpg': jpeg('ado') }
  svc.answers.mbSearch = (q) => {
    const m = /dur:\[(\d+) TO (\d+)\]/.exec(q)
    const length = m ? (Number(m[1]) + Number(m[2])) / 2 : 0
    const title = /recording:"([^"]+)"/.exec(q)[1]
    return { recordings: title === 'Cinque' && q.includes('arid:a4') ? [{ id: 'r5', score: 100, title, length, 'artist-credit': [{ name: 'Ado' }, { name: 'Ospite' }] }] : [] }
  }
  const first = await start(t, { svc })
  const { app, upload, owner } = first
  await upload('Uno', 'Vaundy', 1)
  await upload('Due', 'Vaundy', 2)
  await upload('Tre', 'Senza Voce', 3)
  await upload('Quattro', 'Senza Volto', 4)
  await upload('Cinque', 'Ado, Ospite', 5)
  await upload('Sei', 'Sparita', 6)
  await upload('Sette', 'Mai Sentita', 7)
  await asked(app)

  const covers = app.library.coversSnapshot().artist
  assert.deepEqual(Object.keys(covers).sort(), [artistIdOf('Vaundy'), artistIdOf('Ado, Ospite')].sort(), 'the two with a picture, by the id of their whole credit')
  const v = covers[artistIdOf('Vaundy')]
  assert.equal(v.small, v.large, 'without ffmpeg the picture is kept as it came')
  assert.deepEqual(fs.readFileSync(path.join(first.dir, 'covers', v.large + '.jpg')), jpeg('vaundy'))
  assert.deepEqual(fs.readFileSync(path.join(first.dir, 'covers', covers[artistIdOf('Ado, Ospite')].large + '.jpg')), jpeg('ado'), 'the preferred image of the first artist of the credit')

  const commons = svc.of('commons')
  assert.deepEqual(commons.map((r) => decodeURIComponent(r.path)).sort(), ['/wiki/Special:FilePath/Ado_live.jpg', '/wiki/Special:FilePath/Tolta.jpg', '/wiki/Special:FilePath/Vaundy_in_2023.jpg'])
  assert.ok(commons.every((r) => r.query === '?width=1280'), 'asked 1280 px wide')
  assert.ok(commons.every((r) => /^MPfy\//.test(r.headers['user-agent'])))
  const mb = svc.of('musicbrainz').map((r) => r.path)
  assert.equal(mb.filter((p) => p === '/ws/2/artist').length, 7, 'each name once: six credits and the first name of the credit of two')
  assert.deepEqual(app.artistPhotos.health(), { enabled: true, found: 2, none: 4, failed: 0, left: 0 })

  // The app gets them with the library, whole and as what moved.
  const lib = body(await owner.call('GET', '/api/library?delta=1'))
  assert.deepEqual(lib.covers.artist, covers)
  const saved = JSON.parse(fs.readFileSync(path.join(first.dir, 'artist-photos.json'), 'utf8'))
  assert.equal(saved.schema, 1)
  assert.deepEqual(saved.artists[artistIdOf('Mai Sentita')].state, 'none')
  assert.equal(saved.artists[artistIdOf('Vaundy')].v, PHOTOS_V)
  // The picture is served like any cover, in the size asked (as it is: nothing to scale it with here).
  for (const size of ['small', 'large']) {
    const got = await owner.call('GET', '/api/cover/' + v[size] + '?size=' + size)
    assert.equal(got.status, 200)
    assert.deepEqual(got.body, jpeg('vaundy'))
  }
  // A cover in use is not swept away.
  app.library._cleanCovers()
  assert.ok(fs.existsSync(path.join(first.dir, 'covers', v.large + '.jpg')))

  // A new artist after the others: only that one is asked, and the delta carries only its picture.
  const requestsBefore = svc.requests.length
  svc.answers.mb[named('Nuova')] = { artists: [{ id: 'a9', name: 'Nuova', score: 100 }] }
  svc.answers.mb['artist/a9'] = { id: 'a9', relations: wikidata('Q9') }
  svc.answers.wikidata['Q9|claims'] = image('Q9', ['Nuova.png'])
  svc.answers.commons['Nuova.png'] = jpeg('nuova')
  await upload('Otto', 'Nuova', 8)
  await waitFor(() => (app.library.customCovers.artist.has(artistIdOf('Nuova')) ? true : null), { what: 'the picture of the new artist' })
  await asked(app)
  assert.deepEqual(svc.requests.slice(requestsBefore).map((r) => r.service + ' ' + decodeURIComponent(r.path)), ['musicbrainz /ws/2/artist', 'musicbrainz /ws/2/artist/a9', 'wikidata /w/api.php', 'commons /wiki/Special:FilePath/Nuova.png'])
  // No person puts or clears an artist's picture, not even the owner.
  assert.equal((await owner.call('PUT', '/api/cover-for/artist/' + artistIdOf('Nuova') + '?size=small', { body: jpeg('mia') })).status, 400)
  assert.equal((await owner.call('DELETE', '/api/cover-for/artist/' + artistIdOf('Nuova'))).status, 400)
  assert.ok(app.library.customCovers.artist.has(artistIdOf('Nuova')))
  const delta = body(await owner.call('GET', '/api/library?delta=1&have=' + lib.version + '&he=' + lib.epochs.shared + '&uv=' + lib.userVersion + '&ue=' + lib.epochs.user))
  assert.deepEqual(Object.keys(delta.covers.artist), [artistIdOf('Nuova')], 'what moved: the new picture alone')
  assert.deepEqual(delta.covers.album, {})

  // After a restart nothing is asked again, and the pictures are still there.
  await app.close()
  const count = svc.requests.length
  const second = await start(t, { svc, dir: first.dir, profile: first.profile })
  await asked(second.app)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(svc.requests.length, count, 'no request after the restart')
  assert.equal(Object.keys(second.app.library.coversSnapshot().artist).length, 3)
})

test('a name several artists answer to: the one a song of ours is found in, else no picture; a service that fails is tried again later; the switch off asks nothing', async (t) => {
  const svc = await fakeServices()
  cleanup(t).close(svc)
  const searches = []
  svc.answers.mbSearch = (q) => {
    searches.push(q)
    const m = /dur:\[(\d+) TO (\d+)\]/.exec(q)
    const length = m ? (Number(m[1]) + Number(m[2])) / 2 : 0
    const title = /recording:"([^"]+)"/.exec(q)[1]
    return { recordings: title === 'Nostra' && q.includes('arid:e2') ? [{ id: 'r1', score: 100, title, length, 'artist-credit': [{ name: 'Eve' }] }] : [] }
  }
  svc.answers.mb = {
    [named('Eve')]: { artists: [{ id: 'e1', name: 'Eve', score: 100 }, { id: 'e2', name: 'Eve', score: 98 }, { id: 'e3', name: 'Eve', score: 60 }] },
    'artist/e2': { id: 'e2', relations: wikidata('Q2') },
    [named('Queen')]: { artists: [{ id: 'q1', name: 'Queen', score: 100 }, { id: 'q2', name: 'Queen', score: 100 }] },
    [named('Lenta')]: { artists: [{ id: 'l1', name: 'Lenta', score: 100 }] },
    'artist/l1': 500,
    // A duo MusicBrainz does not know, and a lone Bob it does: his face is not theirs.
    [named('Bob & Alice')]: { artists: [] },
    [named('Bob')]: { artists: [{ id: 'b1', name: 'Bob', score: 100 }] },
    'artist/b1': { id: 'b1', relations: wikidata('Q8') },
    // One of two of the same name scores low: still two, and our song is in neither.
    [named('Doppia')]: { artists: [{ id: 'd1', name: 'Doppia', score: 100 }, { id: 'd2', name: 'Doppia', score: 70 }] },
    'artist/d1': { id: 'd1', relations: wikidata('Q8') }
  }
  svc.answers.wikidata = { 'Q2|claims': image('Q2', ['Eve.jpg']), 'Q8|claims': image('Q8', ['Altro.jpg']) }
  svc.answers.commons = { 'Eve.jpg': jpeg('eve'), 'Altro.jpg': jpeg('altro') }
  const clock = { now: Date.now() }
  const { app, upload, owner, ffmpeg } = await start(t, { svc, ff: {}, opts: { artistPhotosOptions: { ...PHOTOS, retryBaseMs: 1000, now: () => clock.now } } })
  await upload('Nostra', 'Eve', 1)
  await upload('Ignota', 'Queen', 2)
  await upload('Piano', 'Lenta', 3)
  await upload('Insieme', 'Bob & Alice', 5)
  await upload('Sola', 'Doppia', 6)
  await asked(app)
  const covers = app.library.coversSnapshot().artist
  assert.deepEqual(Object.keys(covers), [artistIdOf('Eve')], 'the Eve our song is in; no Queen, no lone Bob for the duo, no homonym rather than the wrong one')
  assert.equal(svc.of('commons').filter((r) => r.path.includes('Altro')).length, 0, 'the picture of another artist is not even fetched')
  assert.ok(searches.some((q) => q.includes('arid:e1')) && searches.some((q) => q.includes('arid:e2')) && !searches.some((q) => q.includes('arid:e3')), 'the song looked for inside the artists the name answers to')
  assert.notEqual(covers[artistIdOf('Eve')].small, covers[artistIdOf('Eve')].large, 'with ffmpeg: two sizes')
  const cuts = ffmpeg.calls().map((c) => c.args[c.args.indexOf('-vf') + 1]).filter((vf) => vf.startsWith('crop='))
  assert.deepEqual(cuts.map((vf) => /scale=w='min\((\d+),iw\)'/.exec(vf)[1]), ['640', '320'], 'cut to a square, 640 and 320 px')
  assert.deepEqual(app.artistPhotos.health(), { enabled: true, found: 1, none: 3, failed: 1, left: 0 })

  // The service answers again: nothing before the wait is over, the picture after it.
  svc.answers.mb['artist/l1'] = { id: 'l1', relations: wikidata('Q7') }
  svc.answers.wikidata['Q7|claims'] = image('Q7', ['Lenta.jpg'])
  svc.answers.commons['Lenta.jpg'] = jpeg('lenta')
  const count = svc.requests.length
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(svc.requests.length, count, 'not before its time')
  clock.now += 1500
  await waitFor(() => (app.library.customCovers.artist.has(artistIdOf('Lenta')) ? true : null), { what: 'the picture after the retry' })

  // The owner's switch off: a new artist is not asked.
  assert.equal((await owner.call('PATCH', '/api/admin/source', { body: { details: false } })).status, 200)
  await waitFor(() => (app.details.enabled ? null : true), { what: 'the switch off' })
  const off = svc.requests.length
  await upload('Altra', 'Spenta', 4)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(svc.requests.length, off, 'nothing leaves with the switch off')
  assert.equal(app.artistPhotos.health().enabled, false)
})
