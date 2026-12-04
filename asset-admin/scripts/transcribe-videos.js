#!/usr/bin/env node
/**
 * Transcribes every video asset that has no transcript yet, then re-indexes it for the AI assistant.
 * Run: cd asset-admin && npm run transcribe-videos
 * Needs: MONGO_URI and GEMINI_API_KEY in asset-admin/.env
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true })
const mongoose = require('mongoose')
const { connectDb } = require('../lib/db')
const { runIngestForAsset } = require('../lib/ragIngest')
const Asset = require('../models/Asset')
const Chunk = require('../models/Chunk')

async function main() {
  await connectDb()
  const videos = await Asset.find({ file_path: /\.(mp4|mov)$/i, transcript_available: { $ne: true } })
  console.log(`${videos.length} video(s) without a transcript`)

  for (const v of videos) {
    console.log(`Transcribing "${v.title}"...`)
    await runIngestForAsset(v._id)
    const after = await Asset.findById(v._id)
    const chunks = await Chunk.countDocuments({ asset: v._id })
    console.log(after.embedding_status === 'ready'
      ? `  done: ${after.transcript_file_path}, ${chunks} chunk(s)`
      : `  failed: ${after.embedding_last_error}`)
  }
}

main()
  .catch((e) => { console.error(e.message); process.exitCode = 1 })
  .finally(() => mongoose.disconnect())
