#!/usr/bin/env node
/**
 * Multimodal retrieval eval: does Ask AI's retrieval return the expected document and image
 * assets for each query in dataset.csv?
 *
 * Sends each query to POST /api/rag/retrieve as-is (the server's retrieval settings decide what
 * comes back), sorts the returned assets into documents and images, compares them with the
 * labeled asset_ids, prints the scores and saves results.json + plot.svg to results/<name>/.
 *
 *   npm run eval:retrieval                          # from the repo root; folder named by date/time
 *   npm run eval:retrieval -- --name baseline       # results/baseline/, plot titled "baseline"
 *   npm run eval:retrieval -- --base https://...    # a deployed site
 *
 * Needs the asset-admin server running (cd asset-admin && npm start).
 */
const fs = require('fs')
const path = require('path')
const { parseCsv, withRetry } = require('../run')

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > -1 ? process.argv[i + 1] : fallback
}
const BASE = arg('base', 'http://localhost:3000').replace(/\/$/, '')

const ids = (cell) => cell.split(';').map((s) => s.trim()).filter(Boolean)

async function getJson(url, body) {
  const res = await fetch(url, body && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `${url} returned ${res.status}`)
  return data
}

/** Asset _id → { assetId, title } for every asset in the library. */
async function loadLibrary() {
  const assets = await getJson(`${BASE}/assets`)
  return new Map(assets.map((a) => [String(a._id), { assetId: a.asset_id, title: a.title }]))
}

/** The retriever marks image sources with mediaType 'image' (what the chat uses to show a picture). */
async function retrieve(query, library) {
  const { citations = [], subqueries = [query] } = await withRetry(() => getJson(`${BASE}/api/rag/retrieve`, { query }))
  const assets = citations
    .filter((c) => library.has(String(c.assetMongoId)))
    .map((c) => ({ ...library.get(String(c.assetMongoId)), modality: c.mediaType === 'image' ? 'image' : 'document' }))
  return { assets, subqueries }
}

/** Counts plus the asset_ids behind each count. */
function score(expectedIds, retrievedIds) {
  const correctIds = retrievedIds.filter((id) => expectedIds.includes(id))
  const missedIds = expectedIds.filter((id) => !retrievedIds.includes(id))
  const incorrectIds = retrievedIds.filter((id) => !expectedIds.includes(id))
  return {
    expected: expectedIds.length,
    correct: correctIds.length,
    missed: missedIds.length,
    incorrect: incorrectIds.length,
    retrieved: retrievedIds.length,
    expected_ids: expectedIds,
    correct_ids: correctIds,
    missed_ids: missedIds,
    incorrect_ids: incorrectIds,
  }
}

const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : 'n/a')

function printQuery(r, n) {
  const list = (a) => (a.length ? a.join(', ') : '-')
  console.log(`\n${'='.repeat(20)} QUESTION ${n} (${r.id}, ${r.type}) ${'='.repeat(20)}`)
  console.log(r.query)
  if (r.subqueries.length > 1) r.subqueries.forEach((s, i) => console.log(`  subquery ${i + 1}: ${s}`))
  console.log(`retrieved: ${list(r.retrieved)}\n`)
  console.log(`             expected  retrieved  correct  missed  incorrect`)
  for (const [label, s] of [['total', r.total], ['documents', r.document], ['images', r.image]]) {
    console.log(
      `  ${label.padEnd(11)}${String(s.expected).padStart(8)}${String(s.retrieved).padStart(11)}` +
        `${`${s.correct}/${s.expected}`.padStart(9)}` +
        `${String(s.missed).padStart(8)}${String(s.incorrect).padStart(11)}`
    )
  }
  console.log(`\n  correct:   ${list(r.total.correct_ids)}`)
  console.log(`  missed:    ${list(r.total.missed_ids)}`)
  console.log(`  incorrect: ${list(r.total.incorrect_ids)}`)
}

function summarize(results) {
  const rows = []
  for (const type of ['simple', 'complex', 'all']) {
    const group = results.filter((r) => type === 'all' || r.type === type)
    for (const modality of ['document', 'image']) {
      const s = group.map((r) => r[modality])
      const sum = (key) => s.reduce((n, x) => n + x[key], 0)
      rows.push({
        type, modality,
        expected: sum('expected'), correct: sum('correct'), missed: sum('missed'),
        incorrect: sum('incorrect'), retrieved: sum('retrieved'),
      })
    }
  }
  console.log(`\n${'='.repeat(20)} SUMMARY ${'='.repeat(20)}`)
  console.log('recall = correct / expected, precision = correct / retrieved')
  for (const r of rows) {
    console.log(
      `  ${r.type.padEnd(8)}${r.modality.padEnd(10)}${`${r.correct}/${r.expected}`.padStart(6)} correct` +
        `  recall ${pct(r.correct, r.expected).padStart(4)}` +
        `  precision ${pct(r.correct, r.retrieved).padStart(4)}  (${r.missed} missed, ${r.incorrect} incorrect)`
    )
  }
  return rows
}

/** Grouped bars per query: correct (solid) + incorrect (faded) for each modality; red tick = expected. */
function plotSvg(results, name) {
  const W = 1000, H = 520, left = 60, right = 20, top = 80, bottom = 70
  const plotW = W - left - right, plotH = H - top - bottom
  const maxY = Math.max(1, ...results.flatMap((r) => ['document', 'image'].flatMap((m) => [r[m].expected, r[m].retrieved])))
  const y = (v) => top + plotH - (v / maxY) * plotH
  const groupW = plotW / results.length, barW = groupW * 0.32
  const colors = { document: '#4C78C8', image: '#3BAF9A' }
  const out = []

  out.push(`<text x="${left}" y="30" font-size="20" font-weight="600">Multimodal retrieval: correct vs expected assets per query</text>`)
  out.push(`<text x="${left}" y="52" font-size="13" fill="#555">${name.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</text>`)
  for (let v = 0; v <= maxY; v++) {
    out.push(`<line x1="${left}" x2="${W - right}" y1="${y(v)}" y2="${y(v)}" stroke="#ddd"/>`)
    out.push(`<text x="${left - 10}" y="${y(v) + 4}" font-size="12" text-anchor="end">${v}</text>`)
  }
  out.push(`<text transform="translate(18 ${top + plotH / 2}) rotate(-90)" font-size="13" text-anchor="middle">Asset count</text>`)

  results.forEach((r, gi) => {
    const gx = left + gi * groupW + groupW * 0.15
    ;['document', 'image'].forEach((m, bi) => {
      const s = r[m], x = gx + bi * (barW + 4), c = s.correct
      out.push(`<rect x="${x}" y="${y(c)}" width="${barW}" height="${y(0) - y(c)}" fill="${colors[m]}"/>`)
      out.push(`<rect x="${x}" y="${y(c + s.incorrect)}" width="${barW}" height="${y(c) - y(c + s.incorrect)}" fill="${colors[m]}" fill-opacity="0.3" stroke="${colors[m]}" stroke-dasharray="3 2"/>`)
      out.push(`<line x1="${x - 3}" x2="${x + barW + 3}" y1="${y(s.expected)}" y2="${y(s.expected)}" stroke="#E0453A" stroke-width="4"/>`)
    })
    out.push(`<text x="${gx + barW + 2}" y="${H - bottom + 20}" font-size="13" text-anchor="middle">${r.id}</text>`)
    out.push(`<text x="${gx + barW + 2}" y="${H - bottom + 36}" font-size="11" fill="#777" text-anchor="middle">${r.type}</text>`)
  })

  const legend = [
    ['rect', colors.document, 1, 'Documents correct'], ['rect', colors.document, 0.3, 'Documents incorrect'],
    ['rect', colors.image, 1, 'Images correct'], ['rect', colors.image, 0.3, 'Images incorrect'],
    ['line', '#E0453A', 1, 'Expected count'],
  ]
  legend.forEach(([shape, color, opacity, label], i) => {
    const lx = left + i * 180, ly = H - 18
    out.push(shape === 'rect'
      ? `<rect x="${lx}" y="${ly - 10}" width="14" height="12" fill="${color}" fill-opacity="${opacity}"/>`
      : `<line x1="${lx}" x2="${lx + 14}" y1="${ly - 4}" y2="${ly - 4}" stroke="${color}" stroke-width="4"/>`)
    out.push(`<text x="${lx + 20}" y="${ly}" font-size="12">${label}</text>`)
  })

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Helvetica, Arial, sans-serif">
<rect width="100%" height="100%" fill="#fff"/>
${out.join('\n')}
</svg>
`
}

async function main() {
  const started = new Date().toISOString().slice(0, 19).replace('T', ' ')
  const name = arg('name', started.replace(/[: ]/g, '-'))
  if (!name || /[\\/]/.test(name) || name.startsWith('.')) throw new Error(`--name must be a plain folder name, got "${name}"`)
  const dataset = parseCsv(fs.readFileSync(path.join(__dirname, 'dataset.csv'), 'utf8'))
  const library = await loadLibrary()

  const known = new Set([...library.values()].map((a) => a.assetId))
  const unknown = dataset.flatMap((q) => [...ids(q.expected_documents), ...ids(q.expected_images)]).filter((id) => !known.has(id))
  if (unknown.length) console.warn(`Warning: dataset.csv lists asset ids not in the library: ${[...new Set(unknown)].join(', ')}`)

  console.log(`Multimodal retrieval eval: ${dataset.length} queries against ${BASE}`)
  const results = []
  for (const [n, q] of dataset.entries()) {
    const { assets: retrieved, subqueries } = await retrieve(q.query, library)
    const idsOf = (modality) => retrieved.filter((a) => a.modality === modality).map((a) => a.assetId)
    const expectedDocs = ids(q.expected_documents), expectedImages = ids(q.expected_images)
    const r = {
      id: q.id, type: q.type, query: q.query, subqueries,
      retrieved: retrieved.map((a) => a.assetId),
      total: score([...expectedDocs, ...expectedImages], retrieved.map((a) => a.assetId)),
      document: score(expectedDocs, idsOf('document')),
      image: score(expectedImages, idsOf('image')),
    }
    results.push(r)
    printQuery(r, n + 1)
  }
  const summary = summarize(results)

  const dir = path.join(__dirname, 'results', name)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ name, base: BASE, started, summary, results }, null, 2))
  fs.writeFileSync(path.join(dir, 'plot.svg'), plotSvg(results, name))
  console.log(`\nSaved ${path.relative(process.cwd(), dir)}/results.json and plot.svg`)
}

main().catch((err) => {
  console.error(err.message)
  process.exit(1)
})
