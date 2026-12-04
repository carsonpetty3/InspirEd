// Tests the automatic switch to the fallback model when the main Gemini model is busy.
const { test } = require('node:test')
const assert = require('node:assert/strict')

Object.assign(process.env, { GEMINI_MODEL: 'main-model', GEMINI_FALLBACK_MODEL: 'lite-model' })
const { callGeminiAPI } = require('../lib/geminiRag')

const ok = (text) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }))

test('a busy main model falls back to the lite model, then is skipped for a minute', async (t) => {
  const models = []
  t.mock.method(global, 'fetch', async (url) => {
    const model = String(url).match(/models\/([^:]+):/)[1]
    models.push(model)
    return model === 'main-model' ? new Response('high demand', { status: 503 }) : ok(model)
  })

  const first = await callGeminiAPI('models/main-model:generateContent', {}, 'key')
  assert.equal(first.candidates[0].content.parts[0].text, 'lite-model')
  await callGeminiAPI('models/main-model:generateContent', {}, 'key')
  assert.deepEqual(models, ['main-model', 'lite-model', 'lite-model'])
})

test('other errors and other endpoints do not fall back', async (t) => {
  t.mock.method(global, 'fetch', async () => new Response('bad request', { status: 400 }))
  await assert.rejects(callGeminiAPI('models/gemini-embedding-001:embedContent', {}, 'key'), /400/)
})
