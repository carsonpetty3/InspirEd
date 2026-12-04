/**
 * Video transcription with Gemini, so videos can be searched by the AI assistant.
 * Videos go through the Gemini Files API (inline uploads are capped at ~20 MB).
 */

const fs = require('fs')
const path = require('path')

const API = 'https://generativelanguage.googleapis.com'
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash'
const MIME = { '.mp4': 'video/mp4', '.mov': 'video/quicktime' }

const PROMPT = `Transcribe this educational video for parents of children with lung conditions.
Write out everything the narrator says, in order, as plain paragraphs.
Where important text appears on screen that the narrator does not say, add it as [On screen: ...].
Do not add timestamps, summaries, or commentary.`

async function gemini(url, init, apiKey, tries = 3) {
  const res = await fetch(url, {
    ...init,
    headers: { 'x-goog-api-key': apiKey, ...init.headers },
    signal: AbortSignal.timeout(300000)
  })
  if (res.status === 503 && tries > 1) {
    // "Model is overloaded" is common and usually clears within seconds.
    await new Promise((r) => setTimeout(r, 15000))
    return gemini(url, init, apiKey, tries - 1)
  }
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 300)}`)
  return res
}

/**
 * @param {string} filePath absolute path to an .mp4/.mov file
 * @param {string} apiKey
 * @returns {Promise<string>} plain-text transcript
 */
async function transcribeVideo(filePath, apiKey) {
  const mimeType = MIME[path.extname(filePath).toLowerCase()]
  if (!mimeType) throw new Error(`Unsupported video type: ${path.extname(filePath)}`)
  const data = fs.readFileSync(filePath)

  const start = await gemini(`${API}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(data.length),
      'X-Goog-Upload-Header-Content-Type': mimeType
    },
    body: JSON.stringify({ file: { display_name: path.basename(filePath) } })
  }, apiKey)
  const uploadUrl = start.headers.get('x-goog-upload-url')

  let { file } = await (await gemini(uploadUrl, {
    method: 'POST',
    headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
    body: data
  }, apiKey)).json()

  try {
    while (file.state === 'PROCESSING') {
      await new Promise((r) => setTimeout(r, 5000))
      file = await (await gemini(`${API}/v1beta/${file.name}`, {}, apiKey)).json()
    }
    if (file.state !== 'ACTIVE') throw new Error(`Gemini could not process the video (${file.state})`)

    const out = await (await gemini(`${API}/v1beta/models/${MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ fileData: { mimeType, fileUri: file.uri } }, { text: PROMPT }] }]
      })
    }, apiKey)).json()

    const text = (out.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim()
    if (!text) throw new Error('Gemini returned an empty transcript')
    return text
  } finally {
    await gemini(`${API}/v1beta/${file.name}`, { method: 'DELETE' }, apiKey).catch(() => {})
  }
}

module.exports = { transcribeVideo }
