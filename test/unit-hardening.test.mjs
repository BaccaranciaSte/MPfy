// What a source, a member or a full disk must not be able to do: an answer of a source
// that sets a cookie or sends the page elsewhere, a body that stops arriving, a write cut
// short by a full disk, a picture that declares gigabytes of pixels, comments and people
// that could not be read written over as if they were none.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { pipeForward, safeResponseHead } from '../client-core/forward.js'
import { readJson, readBody, setBodyIdleMs } from '../server/respond.mjs'
import { receiveUpload } from '../server/upload.mjs'
import { writeAtomicSync } from '../server/util.mjs'
import { imageSize, saveCoverBytes, MAX_COVER_PIXELS } from '../server/media.mjs'
import { CommentsStore } from '../server/comments.mjs'
import { tmpDir, rmDir } from './helpers.mjs'

const B = (s) => Buffer.from(s, 'latin1')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ------------------------------------------------------------ forwarded answers

class Sock extends EventEmitter {
  constructor () {
    super()
    this.out = []
    this.ended = false
    this.destroyed = false
  }

  write (chunk) {
    this.out.push(Buffer.from(chunk))
    return true
  }

  end () {
    this.ended = true
    this.emit('finish')
  }

  pause () {}
  resume () {}
  destroy () {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('close')
  }

  text () {
    return Buffer.concat(this.out).toString('latin1')
  }
}

class Chan extends EventEmitter {
  constructor () {
    super()
    this.destroyed = false
  }

  write () { return true }
  end () {}
  pause () {}
  resume () {}
  destroy () {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('close')
  }
}

function forwarded () {
  const socket = new Sock()
  const stream = new Chan()
  pipeForward({ socket, stream, head: B('GET /api/x HTTP/1.1\r\n\r\n'), rest: B(''), req: { body: 'none' }, flow: null })
  return { socket, stream }
}

test('a source\'s answer: its cookies never reach the page, and it is marked as no document', () => {
  const { socket, stream } = forwarded()
  // The head comes in pieces, the body with its last one.
  stream.emit('data', B('HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nSet-Coo'))
  assert.equal(socket.out.length, 0, 'nothing is written before the head is whole')
  stream.emit('data', B('kie: mpfy_token=x; Path=/\r\nsEt-cOOkie: a=b\r\nRefresh: 0; url=/local/profile/export\r\nContent-Length: 5\r\n\r\nhel'))
  stream.emit('data', B('lo'))
  stream.emit('end')
  const text = socket.text()
  const [head, body] = text.split('\r\n\r\n')
  assert.equal(body, 'hello', 'the body untouched')
  assert.ok(!/set-cookie/i.test(head) && !/refresh/i.test(head), head)
  assert.match(head, /^HTTP\/1\.1 200 OK\r\nContent-Type: text\/html\r\nContent-Length: 5\r\n/)
  assert.match(head, /X-Content-Type-Options: nosniff/)
  assert.match(head, /Content-Security-Policy: sandbox; default-src 'none'/)
  assert.ok(socket.ended)
})

test('a source\'s answer: a redirect is refused (the page\'s own request, with its token, would follow it to /local/...)', () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const { socket, stream } = forwarded()
    stream.emit('data', B('HTTP/1.1 ' + status + ' Moved\r\nLocation: /local/profile/recovery\r\n\r\n'))
    assert.match(socket.text(), /^HTTP\/1\.1 502 Bad Gateway\r\n/, String(status))
    assert.ok(!/location/i.test(socket.text()))
    assert.ok(stream.destroyed, 'the source is let go')
  }
  // 304 names no place and is what a cover asked again gets.
  const ok = safeResponseHead(B('HTTP/1.1 304 Not Modified\r\nETag: "a"\r\n\r\n'))
  assert.match(Buffer.from(ok.head).toString('latin1'), /^HTTP\/1\.1 304 Not Modified\r\nETag: "a"\r\n/)
  assert.equal(safeResponseHead(B('HTTP/1.1 304 Not Modified\r\nLocation: /local/x\r\n\r\n')), null)
  assert.equal(safeResponseHead(B('HTTP/1.1 101 Switching Protocols\r\n\r\n')), null)
  assert.equal(safeResponseHead(B('<html>\r\n\r\n')), null, 'no status line')
})

test('a source\'s answer: a head with no end is refused, and a 100 Continue passes before the real head', () => {
  const a = forwarded()
  a.stream.emit('data', B('HTTP/1.1 200 OK\r\nX-A: ' + 'a'.repeat(40000)))
  assert.match(a.socket.text(), /^HTTP\/1\.1 502 /)
  assert.ok(a.stream.destroyed)
  const b = forwarded()
  b.stream.emit('data', B('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nSet-Cookie: a=b\r\n\r\nok'))
  assert.match(b.socket.text(), /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 OK\r\nX-Content-Type-Options: nosniff\r\n/)
  assert.ok(b.socket.text().endsWith('\r\n\r\nok'))
})

// ------------------------------------------------------------ bodies that stop

// The deadlines are timers that do not keep the process alive (a server has its sockets): here
// something else has to, while a test waits for one.
function awake (t) {
  const keep = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keep))
}

function fakeReq (headers = {}) {
  const req = new PassThrough()
  req.headers = headers
  req.complete = false
  return req
}

test('a small body that stops arriving is let go with a 408, a slow one that keeps arriving is read', async (t) => {
  awake(t)
  const was = setBodyIdleMs(80)
  t.after(() => setBodyIdleMs(was))
  const stuck = fakeReq({ 'content-length': '1000' })
  const pending = readJson(stuck)
  stuck.write('{"a":')
  await assert.rejects(pending, (err) => err.status === 408)
  const stuck2 = fakeReq()
  await assert.rejects(readBody(stuck2, 1000), (err) => err.status === 408, 'not a byte at all')

  const slow = fakeReq()
  const read = readJson(slow)
  for (const piece of ['{"a"', ':[1,', '2,3', ']}']) {
    slow.write(piece)
    await sleep(40)
  }
  slow.end()
  assert.deepEqual(await read, { a: [1, 2, 3] })
  assert.deepEqual(await (async () => { const r = fakeReq(); r.end(); return readJson(r) })(), {}, 'an empty body is {}')
  const bad = fakeReq()
  bad.end('{nope')
  await assert.rejects(readJson(bad), (err) => err.status === 400)
})

test('an upload that stops arriving gives back the room it held, and leaves no file', async (t) => {
  awake(t)
  const dir = tmpDir()
  t.after(() => rmDir(dir))
  const holds = new Set()
  const disk = { hold: (bytes) => { const h = { bytes, release: () => holds.delete(h) }; holds.add(h); return h }, check: async () => {} }
  const req = fakeReq({ 'content-length': String(600 * 1024 * 1024) })
  const pending = receiveUpload(req, { tmpDir: dir, maxBytes: 700 * 1024 * 1024, disk, stallMs: 100 })
  req.write(Buffer.alloc(1000, 1))
  assert.equal(holds.size, 1)
  await assert.rejects(pending, (err) => err.status === 408)
  assert.equal(holds.size, 0, 'the room is free again')
  assert.deepEqual(fs.readdirSync(dir), [])
})

// ------------------------------------------------------------ a full disk

test('an atomic write cut short by a full disk never takes the place of the whole file', (t) => {
  const dir = tmpDir()
  const real = fs.writeSync
  t.after(() => {
    fs.writeSync = real
    rmDir(dir)
  })
  const file = path.join(dir, 'profiles.json')
  writeAtomicSync(file, 'the whole old file')
  // A write that takes a part each time: the file is whole in the end.
  fs.writeSync = (fd, buf, off = 0, len = buf.length - off, ...more) => real(fd, buf, off, Math.min(len, 3), ...more)
  writeAtomicSync(file, 'written three bytes at a time')
  assert.equal(fs.readFileSync(file, 'utf8'), 'written three bytes at a time')
  // The disk is full after 4 bytes.
  let left = 4
  fs.writeSync = (fd, buf, off = 0, len = buf.length - off, ...more) => {
    const n = Math.min(len, left)
    left -= n
    return n === 0 ? 0 : real(fd, buf, off, n, ...more)
  }
  assert.throws(() => writeAtomicSync(file, 'a new file that does not fit'), /short write/)
  fs.writeSync = real
  assert.equal(fs.readFileSync(file, 'utf8'), 'written three bytes at a time', 'the file as it was')
})

// ------------------------------------------------------------ pictures

function png (width, height) {
  const b = Buffer.alloc(64)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'latin1')
  b.writeUInt32BE(width, 16)
  b.writeUInt32BE(height, 20)
  return b
}

test('a picture that declares more pixels than a cover has is not kept (ffmpeg would decode it whole)', (t) => {
  const dir = tmpDir()
  t.after(() => rmDir(dir))
  assert.deepEqual(imageSize(png(3000, 2000)), { width: 3000, height: 2000 })
  const jpg = Buffer.concat([B('\xff\xd8\xff\xe0\x00\x04ab\xff\xdb\x00\x03c\xff\xc2\x00\x11\x08'), Buffer.from([0x75, 0x30, 0x9c, 0x40]), Buffer.alloc(20)])
  assert.deepEqual(imageSize(jpg), { width: 40000, height: 30000 }, 'the frame header of a progressive JPEG, after its other segments')
  const vp8x = Buffer.alloc(40)
  vp8x.write('RIFF', 0, 'latin1'); vp8x.write('WEBP', 8, 'latin1'); vp8x.write('VP8X', 12, 'latin1')
  vp8x.writeUIntLE(29999, 24, 3); vp8x.writeUIntLE(19999, 27, 3)
  assert.deepEqual(imageSize(vp8x), { width: 30000, height: 20000 })
  assert.equal(imageSize(B('\xff\xd8\xff\xd9')), null, 'no frame: not known')

  assert.ok(30000 * 30000 > MAX_COVER_PIXELS)
  assert.equal(saveCoverBytes(png(30000, 30000), dir), null)
  assert.equal(saveCoverBytes(jpg, dir), null)
  assert.equal(saveCoverBytes(vp8x, dir), null)
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing written')
  assert.match(saveCoverBytes(png(3000, 3000), dir), /^[0-9a-f]{24}$/, 'a big cover is still a cover')
})

// ------------------------------------------------------------ comments

test('comments that could not be read are not "none": nothing is forgotten, nothing is written over; a file that is not JSON is set aside', async (t) => {
  const dir = tmpDir()
  t.after(() => rmDir(dir))
  const track = 'a'.repeat(24)
  const other = 'b'.repeat(24)
  const pid = '1'.repeat(32)
  const make = async () => {
    const store = new CommentsStore({ dataDir: dir, writeDelayMs: 1, isRemoved: () => false })
    store.load()
    await store.start(() => true)
    return store
  }
  const at = Date.now() - 1000
  let s = await make()
  s.post(pid, { id: 'c'.repeat(32), trackId: track, at, text: 'la prima' }, () => true)
  s.post(pid, { id: 'd'.repeat(32), trackId: other, at, text: 'un altra' }, () => true)
  s.flush()
  s.close()
  const file = s.fileOf(track)
  const kept = fs.readFileSync(file)

  // The file cannot be read (a folder in its place answers EISDIR, as a failing disk answers EIO).
  fs.renameSync(file, file + '.real')
  fs.mkdirSync(file)
  s = await make()
  assert.deepEqual(s.list([track], pid, () => false), [], 'nothing to show')
  assert.throws(() => s.post('2'.repeat(32), { id: 'e'.repeat(32), trackId: track, at, text: 'sopra' }, () => true), /not readable/)
  s.flush()
  s.close()
  fs.rmdirSync(file)
  fs.renameSync(file + '.real', file)
  assert.deepEqual(fs.readFileSync(file), kept)
  s = await make()
  assert.equal(s.list([track], pid, () => false).length, 1, 'read again at the next start, the comment is there')
  s.close()

  // Not JSON (a write cut short): kept aside, never silently replaced.
  fs.writeFileSync(file, '{"schema":1,"comments":[{"id"')
  s = await make()
  assert.deepEqual(s.list([track], pid, () => false), [])
  s.close()
  const names = fs.readdirSync(path.dirname(file))
  assert.ok(names.some((n) => n.startsWith(path.basename(file) + '.corrupt-')), names.join(' '))
})
