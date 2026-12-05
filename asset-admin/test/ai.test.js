// Tests the server-side AI routes (/api/ai/:task) with Gemini faked out: no key or outside calls.
const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')

process.env.GEMINI_API_KEY = 'test-key'
const router = require('../lib/aiRoutes')

const realFetch = global.fetch
let geminiReply // what the fake Gemini returns: text, or an Error to throw
let prompts

let server, base
before(() => new Promise((resolve) => {
  const app = express()
  app.use(express.json({ limit: '4mb' }))
  app.use('/api/ai', router)
  server = app.listen(0, () => {
    base = `http://127.0.0.1:${server.address().port}`
    resolve()
  })
  global.fetch = async (url, init) => {
    if (String(url).startsWith(base)) return realFetch(url, init)
    if (String(url).includes('embedContent')) throw new Error('no retrieval in tests')
    prompts.push(JSON.parse(init.body).contents[0].parts)
    if (geminiReply instanceof Error) {
      return new Response(geminiReply.message, { status: Number(geminiReply.message.slice(0, 3)) })
    }
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: geminiReply }] } }] }))
  }
}))
after(() => {
  global.fetch = realFetch
  server.close()
})
beforeEach(() => {
  prompts = []
  process.env.GEMINI_API_KEY = 'test-key'
})

const post = (task, body) =>
  realFetch(`${base}/api/ai/${task}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })

test('extract-visit returns the parsed details', async () => {
  geminiReply = 'Here you go: {"keyPoints":["Oxygen at night"],"diagnoses":[],"actions":["Refill meds"]}'
  const res = await post('extract-visit', { transcription: 'Doctor said...', readingLevel: 6 })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), {
    keyPoints: ['Oxygen at night'], diagnoses: [], actions: ['Refill meds'], medicalTerms: []
  })
  assert.match(prompts[0][0].text, /6th grade/)
})

test('transcribe sends the audio inline and returns transcript and summary', async () => {
  geminiReply = 'Some words'
  const res = await post('transcribe', { audioBase64: 'AAAA', mimeType: 'audio/webm;codecs=opus' })
  assert.deepEqual(await res.json(), { transcription: 'Some words', summary: 'Some words' })
  assert.deepEqual(prompts[0][0].inlineData, { data: 'AAAA', mimeType: 'audio/webm' })
})

test('transcribe without audio is a 400', async () => {
  assert.equal((await post('transcribe', {})).status, 400)
})

test('a lesson still works when retrieval fails', async () => {
  geminiReply = '{"introduction":"Hi","sections":[{"title":"A","content":"B"}],"summary":"S","practicalTips":[]}'
  const res = await post('lesson', { moduleTitle: 'Oxygen', topics: ['SpO2'] })
  assert.equal((await res.json()).introduction, 'Hi')
})

test('unknown tasks are a 404', async () => {
  assert.equal((await post('toString', {})).status, 404)
  assert.equal((await post('nope', {})).status, 404)
})

test('a missing server key is a 503, not a crash', async () => {
  process.env.GEMINI_API_KEY = ''
  assert.equal((await post('planner-questions', {})).status, 503)
})

test('a used-up Gemini quota becomes a friendly 429', async () => {
  geminiReply = new Error('429 RESOURCE_EXHAUSTED')
  const res = await post('visit-question', { question: 'q', visitContext: { summary: 's' } })
  assert.equal(res.status, 429)
  assert.match((await res.json()).error, /Daily AI limit/)
})

test('a Gemini call that times out becomes a friendly 503', async () => {
  geminiReply = new Error('timeout')
  const realReply = global.fetch
  global.fetch = async (url, init) => {
    if (String(url).startsWith(base)) return realFetch(url, init)
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  }
  try {
    const res = await post('planner-questions', { visits: [] })
    assert.equal(res.status, 503)
    assert.match((await res.json()).error, /busy/)
  } finally {
    global.fetch = realReply
  }
})
