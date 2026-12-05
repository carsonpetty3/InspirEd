const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { transcribeVideo } = require('../lib/transcribe')

test('uploads the video, waits for processing, retries an overloaded model, returns the transcript, and deletes the upload', async (t) => {
  const video = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vid-')), 'clip.mp4')
  fs.writeFileSync(video, 'fake video bytes')

  const calls = []
  let polls = 0
  t.mock.method(global, 'fetch', async (url, init = {}) => {
    calls.push(`${init.method || 'GET'} ${url}`)
    const json = (body) => new Response(JSON.stringify(body))
    if (url.includes('/upload/v1beta/files')) {
      return new Response('{}', { headers: { 'x-goog-upload-url': 'https://upload.test/session' } })
    }
    if (url === 'https://upload.test/session') {
      return json({ file: { name: 'files/abc', uri: 'https://files.test/abc', state: 'PROCESSING' } })
    }
    if (url.endsWith('/v1beta/files/abc') && init.method === 'DELETE') return json({})
    if (url.endsWith('/v1beta/files/abc')) {
      polls++
      return json({ name: 'files/abc', uri: 'https://files.test/abc', state: 'ACTIVE' })
    }
    if (url.includes(':generateContent') && !calls.some((c) => c.includes('retried'))) {
      calls.push('retried')
      return new Response('{"error":"overloaded"}', { status: 503 })
    }
    if (url.includes(':generateContent')) {
      const part = JSON.parse(init.body).contents[0].parts[0]
      assert.deepEqual(part.fileData, { mimeType: 'video/mp4', fileUri: 'https://files.test/abc' })
      return json({ candidates: [{ content: { parts: [{ text: ' Surfactant keeps the air sacs open. ' }] } }] })
    }
    throw new Error(`unexpected ${url}`)
  })
  t.mock.method(global, 'setTimeout', (fn) => fn())

  assert.equal(await transcribeVideo(video, 'key'), 'Surfactant keeps the air sacs open.')
  assert.equal(polls, 1)
  assert.match(calls.at(-1), /^DELETE .*files\/abc$/)
})

test('rejects files that are not videos', async () => {
  await assert.rejects(transcribeVideo('/tmp/notes.pdf', 'key'), /Unsupported video type/)
})
