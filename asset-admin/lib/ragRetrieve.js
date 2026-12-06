const Chunk = require('../models/Chunk')
const Asset = require('../models/Asset')
const { embedText, generateText } = require('./geminiRag')

function cosineSimilarity(a, b) {
  if (!a?.length || !b?.length || a.length !== b.length) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  const m = Math.sqrt(na) * Math.sqrt(nb)
  return m === 0 ? 0 : dot / m
}

function formatSourceLabel(chunk) {
  const s = chunk.sourceTitle || chunk.sourceAssetId || 'source'
  return String(s)
    .replace(/-/g, ' ')
    .replace(/_/g, ' ')
    .trim()
}

/**
 * Keep the highest-similarity chunk per logical source:
 * - Mongo `asset` ObjectId (same PDF ingest path)
 * - `sourceAssetId` slug when two Asset rows share the same catalog id (re-upload / duplicate rows)
 * Rare chunks missing both use `_id` only.
 */
function dedupeResultsByAsset(results) {
  const seenAssetIds = new Set()
  const seenSourceSlugs = new Set()
  const seenChunkIds = new Set()
  const out = []
  for (const r of results) {
    const chunk = r.chunk
    const aid = chunk.asset ? String(chunk.asset) : ''
    const slug =
      chunk.sourceAssetId != null
        ? String(chunk.sourceAssetId).trim().toLowerCase()
        : ''

    if (aid && seenAssetIds.has(aid)) continue
    if (slug && seenSourceSlugs.has(slug)) continue
    if (!aid && !slug) {
      const cid = String(chunk._id)
      if (seenChunkIds.has(cid)) continue
      seenChunkIds.add(cid)
      out.push(r)
      continue
    }

    if (aid) seenAssetIds.add(aid)
    if (slug) seenSourceSlugs.add(slug)
    out.push(r)
  }
  return out
}

/**
 * Adaptive score-drop filter: walk the top `maxAssets` (already sorted, one per asset) and cut
 * the list at the first gap of `gapThreshold` or more between neighbouring scores.
 * Every asset scores ~0.6+ with gemini-embedding-001, so a fixed minimum can't separate
 * relevant from irrelevant; a sharp drop usually can.
 */
function adaptiveFilter(rankedResults, gapThreshold, maxAssets) {
  const candidates = rankedResults.slice(0, maxAssets)
  for (let i = 0; i < candidates.length - 1; i++) {
    if (candidates[i].similarity - candidates[i + 1].similarity >= gapThreshold) {
      return candidates.slice(0, i + 1)
    }
  }
  return candidates
}

/**
 * Rule-based check for a question that bundles several questions or topics: more than one
 * sentence ("...in PAP? Show me...") or a clause joined by a comma/"and" that starts with a
 * question word ("..., and how does...").
 */
function isComplexQuery(query) {
  const q = String(query).trim()
  if (q.split(/[?.!]+\s+(?=\S)/).length > 1) return true
  return /(,|\band\b)\s+(and\s+)?(what|how|why|when|which|who|where|does|do|is|are|can|should)\b/i.test(q)
}

/** Ask Gemini to split a complex question into self-contained subqueries; falls back to the original question. */
async function decomposeQuery(query, apiKey, maxSubqueries = 4) {
  const prompt = `Split this caregiver question into independent search queries, one per distinct topic or information need.
If it only covers one topic, return it unchanged as a single query.
Make each query self-contained (repeat the condition or term it is about). Keep a request for an illustration or picture attached to the topic it is about.
Return only a JSON array of strings, at most ${maxSubqueries}.

Question: ${query}`
  try {
    const text = await generateText(prompt, apiKey)
    const parsed = JSON.parse(text.match(/\[[\s\S]*\]/)?.[0] || '[]')
    const subqueries = parsed.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
    return subqueries.length ? subqueries.slice(0, maxSubqueries) : [query]
  } catch (err) {
    console.warn(`[RAG] Query decomposition failed, using the full question: ${err.message}`)
    return [query]
  }
}

const STOPWORDS = new Set(
  ('a about an and are as at be been but by can cause causes could did do does for from had has have how ' +
    'i if in into is it its me my of on or our show should so tell than that the their them then there ' +
    'these they this those to was we were what when where which while who why will with would you your')
    .split(' ')
)

function tokenize(text) {
  return (String(text).toLowerCase().match(/[a-z0-9]+/g) || []).filter((t) => t.length > 1 && !STOPWORDS.has(t))
}

/** Term frequencies, document frequencies and average length over the chunks, for BM25. */
function buildBm25Index(chunks) {
  const docs = chunks.map((c) => {
    const tf = new Map()
    const tokens = tokenize(c.text)
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1)
    return { tf, length: tokens.length }
  })
  const df = new Map()
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) || 0) + 1)
  const avgLength = docs.reduce((n, d) => n + d.length, 0) / (docs.length || 1)
  return { docs, df, avgLength, n: docs.length }
}

function bm25(index, docIndex, terms, k1 = 1.2, b = 0.75) {
  const doc = index.docs[docIndex]
  let score = 0
  for (const t of terms) {
    const tf = doc.tf.get(t)
    if (!tf) continue
    const df = index.df.get(t)
    const idf = Math.log(1 + (index.n - df + 0.5) / (df + 0.5))
    score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / (index.avgLength || 1)))
  }
  return score
}

/**
 * V0 pipeline for one query (embed, score every chunk, rank, best chunk per asset, score-drop filter),
 * plus the V2 hybrid relevance of each candidate for this query. Both scores are normalised over the
 * whole library for this query: semantic is min-max scaled, BM25 is divided by its maximum, so both
 * run 0..1 before being combined.
 */
async function rankAssets(query, chunks, bm25Index, { apiKey, topK, minSimilarity, gapThreshold, semanticWeight }) {
  const queryEmbedding = await embedText(query, apiKey)
  if (!queryEmbedding.length) return []

  const terms = [...new Set(tokenize(query))]
  const similarities = chunks.map((c) => cosineSimilarity(queryEmbedding, c.embedding))
  const lexical = chunks.map((_, i) => bm25(bm25Index, i, terms))
  const minSim = Math.min(...similarities)
  const simRange = Math.max(...similarities) - minSim || 1
  const maxLexical = Math.max(...lexical) || 1

  const results = []
  chunks.forEach((chunk, i) => {
    const similarity = similarities[i]
    if (similarity < minSimilarity) return
    const relevance =
      semanticWeight * ((similarity - minSim) / simRange) + (1 - semanticWeight) * (lexical[i] / maxLexical)
    results.push({ chunk, similarity, relevance })
  })

  results.sort((a, b) => b.similarity - a.similarity)
  return adaptiveFilter(dedupeResultsByAsset(results), gapThreshold, topK)
}

/** Interleave ranked lists (1st of each, then 2nd of each, ...) so every subquery is represented first. */
function roundRobin(lists) {
  const out = []
  for (let rank = 0; rank < Math.max(...lists.map((l) => l.length)); rank++) {
    for (const list of lists) if (list[rank]) out.push(list[rank])
  }
  return out
}

/**
 * Brute-force retrieval over stored embeddings (prototype scale).
 * Replace with Atlas $vectorSearch at larger corpus sizes.
 *
 * Complex questions are decomposed into subqueries that are retrieved concurrently and merged;
 * each subquery keeps up to `topK` assets and the merged list up to `maxMergedAssets`.
 * Merged assets whose hybrid (semantic + BM25) relevance is below `relevanceThreshold` are dropped;
 * the top asset is always kept.
 *
 * @returns {Promise<{ results: { chunk: object, similarity: number, relevance: number }[], subqueries: string[] }>}
 */
async function retrieveChunks(query, options = {}) {
  const {
    apiKey,
    topK = 5,
    maxMergedAssets = 10,
    minSimilarity = 0.3,
    gapThreshold = 0.04,
    semanticWeight = 0.35,
    relevanceThreshold = 0.5,
    clinicalReviewedOnly = false
  } = options

  const filter = {
    embedding: { $exists: true, $ne: null, $not: { $size: 0 } }
  }
  const [subqueries, allChunks] = await Promise.all([
    isComplexQuery(query) ? decomposeQuery(query, apiKey) : [query],
    Chunk.find(filter).lean()
  ])
  const chunks = allChunks.filter(
    (c) => c.embedding?.length && !(clinicalReviewedOnly && c.clinicallyReviewed === false)
  )

  const bm25Index = buildBm25Index(chunks)
  const lists = await Promise.all(
    subqueries.map((q) =>
      rankAssets(q, chunks, bm25Index, { apiKey, topK, minSimilarity, gapThreshold, semanticWeight })
    )
  )
  const merged =
    lists.length === 1 ? lists[0] : dedupeResultsByAsset(roundRobin(lists)).slice(0, maxMergedAssets)
  const results = merged.filter((r, i) => i === 0 || r.relevance >= relevanceThreshold)
  return { results, subqueries }
}

/**
 * Format prompt context + citation list aligned with [1]..[n] markers.
 * Loads Asset rows so citations can include PDF paths for in-app viewing.
 */
async function buildContextAndCitations(retrievalResults) {
  if (!retrievalResults.length) {
    return { context: '', citations: [] }
  }

  const uniqueAssetIds = [...new Set(retrievalResults.map((r) => r.chunk.asset).filter(Boolean))]
  let assetById = new Map()
  if (uniqueAssetIds.length > 0) {
    const assets = await Asset.find({ _id: { $in: uniqueAssetIds } })
      .select('_id file_path')
      .lean()
    assetById = new Map(assets.map((a) => [String(a._id), a]))
  }

  // MULTIMODAL-RETRIEVAL-FEATURE: a retrieved asset is displayable when the upload is a pdf or an image.
  const rows = retrievalResults.map((r) => {
    const aid = r.chunk.asset ? String(r.chunk.asset) : ''
    const asset = aid ? assetById.get(aid) : null
    const fp = asset?.file_path ? String(asset.file_path) : ''
    return {
      r,
      asset,
      filePath: /\.(pdf|png|jpe?g|gif|webp)$/i.test(fp) ? fp : '',
      isImage: /\.(png|jpe?g|gif|webp)$/i.test(fp)
    }
  })

  const contextParts = rows.map(({ r, isImage }, index) => {
    const label = formatSourceLabel(r.chunk)
    // MULTIMODAL-RETRIEVAL-FEATURE: tell the model this source is a picture, so it cites it only when the picture helps.
    const imageNote = isImage
      ? `\nThis source is a diagram image the app can display. To show it, put [[image:${index + 1}]] on its own line where the picture should appear.`
      : ''
    return `[Source ${index + 1}: ${label}]\nWhen citing this source, use the marker [${index + 1}].${imageNote}\n${r.chunk.text}`
  })

  const context = `TRUSTED MEDICAL SOURCES (cite using [1], [2], [3] markers):\n\n${contextParts.join(
    '\n\n---\n\n'
  )}`

  const citations = rows.map(({ r, asset, filePath, isImage }) => {
    const assetMongoId = asset?._id != null ? String(asset._id) : undefined

    const row = {
      id: `chunk-${r.chunk._id}`,
      sourceTitle: formatSourceLabel(r.chunk),
      excerpt:
        String(r.chunk.text || '').slice(0, 200) +
        (String(r.chunk.text || '').length > 200 ? '...' : ''),
      similarity: Math.round(r.similarity * 100)
    }
    if (filePath) row.sourceFilePath = filePath
    // MULTIMODAL-RETRIEVAL-FEATURE: chat uses this to know the citation is a picture it can show.
    if (isImage) row.mediaType = 'image'
    if (assetMongoId) row.assetMongoId = assetMongoId
    return row
  })

  return { context, citations }
}

module.exports = {
  retrieveChunks,
  isComplexQuery,
  buildContextAndCitations,
  cosineSimilarity
}
