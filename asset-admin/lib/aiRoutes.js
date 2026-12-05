/**
 * POST /api/ai/:task, used by the app for every AI feature except Ask AI (/api/rag/chat).
 * Tasks: transcribe, extract-visit, planner-questions, visit-question, lesson (see lib/ai.js).
 */
const express = require('express')
const rateLimit = require('express-rate-limit')
const tasks = require('./ai')

const router = express.Router()

// Every call spends Gemini quota, so limit how fast one visitor can use it.
router.use(rateLimit({ windowMs: 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false }))

router.post('/:task', async (req, res) => {
  const run = Object.hasOwn(tasks, req.params.task) && tasks[req.params.task]
  if (!run) return res.status(404).json({ error: 'Unknown AI task' })
  if (!process.env.GEMINI_API_KEY) {
    return res.status(503).json({ error: 'AI is not configured on the server.' })
  }
  try {
    res.json(await run(req.body || {}))
  } catch (err) {
    const msg = String(err.message)
    console.error(`[ai] ${req.params.task} failed:`, msg.slice(0, 300))
    if (err.status === 400) return res.status(400).json({ error: msg })
    if (/\b429\b|quota|RESOURCE_EXHAUSTED/i.test(msg)) {
      return res.status(429).json({ error: 'Daily AI limit reached. Please try again tomorrow.' })
    }
    if (/\b503\b|overloaded|UNAVAILABLE|timeout|aborted/i.test(msg)) {
      return res.status(503).json({ error: 'The AI service is busy. Please try again in a moment.' })
    }
    res.status(500).json({ error: 'The AI request failed. Please try again.' })
  }
})

module.exports = router
