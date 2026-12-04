/**
 * Server-side Gemini features for the app, moved from utils/gemini.ts so the API key
 * stays on the server and never ships in the website. Prompts match the app versions.
 * (Ask AI uses /api/rag/chat, which already runs on the server.)
 */
const { callGeminiAPI } = require('./geminiRag')
const { retrieveChunks, buildContextAndCitations } = require('./ragRetrieve')

const MODEL = `models/${process.env.GEMINI_MODEL || 'gemini-3.8-flash'}:generateContent`

async function generate(parts, tries = 3) {
  try {
    const data = await callGeminiAPI(MODEL, { contents: [{ parts }] })
    return (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim()
  } catch (err) {
    if (tries > 1 && /\b503\b|overloaded|UNAVAILABLE/.test(err.message)) {
      await new Promise((r) => setTimeout(r, (4 - tries) * 2000))
      return generate(parts, tries - 1)
    }
    throw err
  }
}

const ask = (prompt) => generate([{ text: prompt }])

function parseJson(text, pattern, fallback) {
  const match = String(text).match(pattern)
  try {
    return match ? JSON.parse(match[0]) : fallback
  } catch {
    return fallback
  }
}

const levelText = (level) => `${Number(level) || 8}th grade`

async function transcribeAndSummarize({ audioBase64, mimeType = 'audio/webm', readingLevel }) {
  if (!audioBase64) throw Object.assign(new Error('audioBase64 is required'), { status: 400 })
  const transcription = await generate([
    { inlineData: { data: audioBase64, mimeType: String(mimeType).split(';')[0] } },
    {
      text: `Transcribe this audio file from a medical visit. Provide a complete, accurate transcription of everything that was said.
Do not add any commentary or additional text - just the transcription.`
    }
  ])
  if (!transcription) throw new Error('No transcription generated')

  const guidance = readingLevel
    ? `Adapt the summary to a ${levelText(readingLevel)} reading level using clear, simple language appropriate for that level.`
    : 'Use clear, accessible language appropriate for general audiences.'

  const summary = await ask(`This is a transcription from a medical visit for a child with a chronic pulmonary condition. Analyze this transcription and provide a concise, helpful summary that includes:

- Main topics discussed during the visit
- Key medical findings or observations
- Diagnosis or condition updates (if mentioned)
- Medications prescribed or changed (if any)
- Action items for the parent/caregiver
- Follow-up instructions or next steps
- Important questions to ask at the next visit (if applicable)

${guidance}

Format the summary in a clear, readable way with proper paragraphs and bullet points where appropriate. Remember this is for a parent managing their child's care, so be empathetic and clear.

TRANSCRIPTION:
${transcription}`)

  return { transcription, summary }
}

async function extractVisitDetails({ transcription = '', readingLevel = 8 }) {
  const level = levelText(readingLevel)
  const text = await ask(`Analyze this medical visit transcription and extract structured information. Return ONLY valid JSON with no additional text.

TRANSCRIPTION:
${transcription}

Extract the following and return as JSON:
{
  "keyPoints": ["array of 3-5 key points from the visit"],
  "diagnoses": ["array of any diagnoses or conditions mentioned"],
  "actions": ["array of action items for the parent/caregiver"],
  "medicalTerms": [{"term": "medical term", "explanation": "simple explanation at ${level} level"}]
}

Guidelines:
- keyPoints: Most important takeaways a parent should remember
- diagnoses: Any medical conditions, diagnoses, or health status updates mentioned
- actions: Things the parent needs to do (medications, follow-ups, monitoring, etc.)
- medicalTerms: Any medical jargon with simple explanations appropriate for a ${level} reading level

If a category has no relevant information, return an empty array for that field.`)

  const parsed = parseJson(text, /\{[\s\S]*\}/, {})
  return {
    keyPoints: parsed.keyPoints || [],
    diagnoses: parsed.diagnoses || [],
    actions: parsed.actions || [],
    medicalTerms: parsed.medicalTerms || []
  }
}

async function suggestPlannerQuestions({ visits = [] }) {
  const visitContext = visits
    .slice(0, 3)
    .map((v, i) => {
      const parts = [`Visit ${i + 1}:`]
      if (v.summary) parts.push(`Summary: ${v.summary}`)
      if (v.diagnoses?.length) parts.push(`Diagnoses: ${v.diagnoses.join(', ')}`)
      if (v.actions?.length) parts.push(`Actions: ${v.actions.join(', ')}`)
      return parts.join('\n')
    })
    .join('\n\n')

  const text = await ask(`Based on these recent medical visits for a child with a chronic pulmonary condition, suggest 4-6 thoughtful questions the parent should ask at their next doctor visit.

${visitContext || 'No previous visit data available.'}

Return ONLY a JSON array of question strings, no other text. Example format:
["Question 1?", "Question 2?"]

Focus on:
- Following up on previous findings or concerns
- Understanding treatment progress
- Clarifying care instructions
- Planning for the future`)

  return { questions: parseJson(text, /\[[\s\S]*\]/, []) }
}

async function askVisitQuestion({ question = '', visitContext: v = {}, readingLevel = 8 }) {
  const list = (items, fmt = (x) => x) => items.map((x) => `- ${fmt(x)}`).join('\n')
  const context = [
    v.summary && `VISIT SUMMARY:\n${v.summary}`,
    v.transcription && `FULL TRANSCRIPTION:\n${v.transcription}`,
    v.keyPoints?.length && `KEY POINTS:\n${list(v.keyPoints)}`,
    v.diagnoses?.length && `DIAGNOSES:\n${list(v.diagnoses)}`,
    v.actions?.length && `ACTION ITEMS:\n${list(v.actions)}`,
    v.medicalTerms?.length &&
      `MEDICAL TERMS EXPLAINED:\n${list(v.medicalTerms, (t) => `${t.term}: ${t.explanation}`)}`
  ]
    .filter(Boolean)
    .join('\n\n')

  if (!context) {
    return {
      answer:
        "I don't have enough information about this visit to answer your question. Please make sure the visit has been transcribed and summarized first."
    }
  }

  const answer = await ask(`You are a helpful medical information assistant for parents of children with chronic pulmonary conditions. A parent has asked a question about a recent doctor visit.

IMPORTANT GUIDELINES:
1. Answer based ONLY on the visit information provided below
2. Use clear, simple language appropriate for a ${levelText(readingLevel)} reading level
3. Be empathetic and supportive - these parents are managing a child's chronic condition
4. If the answer isn't in the visit notes, say so honestly and suggest they ask their doctor
5. Never give specific medical advice - always encourage discussing important decisions with their healthcare provider
6. Explain any medical terms in simple language
7. Keep your response concise but complete

VISIT INFORMATION:
${context}

PARENT'S QUESTION:
${question}

Please provide a helpful, accurate response:`)

  return {
    answer: answer || "I'm sorry, I couldn't generate a response. Please try asking your question again."
  }
}

async function generateModuleLesson({ moduleTitle = '', moduleDescription = '', topics = [], difficulty = '', readingLevel = 8 }) {
  let sources = ''
  try {
    const { results } = await retrieveChunks(`${moduleTitle} ${topics.join(' ')} pulmonary children`, {
      apiKey: process.env.GEMINI_API_KEY,
      topK: 3
    })
    if (results.length) {
      const { context } = await buildContextAndCitations(results)
      sources = `\n\nUse the following trusted medical sources to inform your content. Base your educational material on this verified information:\n\n${context}\n\n`
    }
  } catch (err) {
    console.warn('[ai] lesson retrieval failed:', err.message)
  }

  const text = await ask(`You are creating educational content for parents of children with chronic pulmonary conditions. Generate a comprehensive lesson for the following learning module:

MODULE: ${moduleTitle}
DESCRIPTION: ${moduleDescription}
TOPICS TO COVER: ${topics.join(', ')}
DIFFICULTY LEVEL: ${difficulty}
${sources}
IMPORTANT GUIDELINES:
1. Use clear, simple language appropriate for a ${levelText(readingLevel)} reading level
2. Be empathetic - these parents are managing their child's chronic condition
3. Focus on practical, actionable information parents can use
4. Explain medical terms in simple, everyday language
5. NEVER provide specific medical advice - always encourage consulting with their healthcare provider
6. Make the content encouraging and supportive
7. Include real-world examples parents can relate to
8. Ground your content in the trusted medical sources provided above when available

Generate the lesson in the following JSON format (respond with ONLY valid JSON, no markdown):
{
  "introduction": "A welcoming 2-3 sentence introduction to the topic",
  "sections": [
    {
      "title": "Section title",
      "content": "2-4 paragraphs of educational content for this section",
      "keyTakeaway": "One sentence summarizing the key point"
    }
  ],
  "summary": "A brief summary of what was covered",
  "practicalTips": ["Tip 1", "Tip 2", "Tip 3"]
}

Create 3-4 sections covering the main topics. Each section should be informative but concise.`)

  const lesson = parseJson(text, /\{[\s\S]*\}/, null)
  if (!lesson?.sections) throw new Error('No valid lesson JSON in response')
  return lesson
}

module.exports = {
  transcribe: transcribeAndSummarize,
  'extract-visit': extractVisitDetails,
  'planner-questions': suggestPlannerQuestions,
  'visit-question': askVisitQuestion,
  lesson: generateModuleLesson
}
