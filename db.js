const initSqlJs = require('sql.js');
const path = require('path');
const fs = require('fs');

const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'jobs.db');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

let db = null;

async function initDb() {
  const SQL = await initSqlJs();
  
  if (fs.existsSync(DB_PATH)) {
    const buffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(buffer);
  } else {
    db = new SQL.Database();
  }
  
  db.run(`
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    video_url TEXT NOT NULL,
    video_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempt_count INTEGER DEFAULT 0,
    requested_at TEXT NOT NULL,
    claimed_by TEXT,
    claimed_at TEXT,
    completed_at TEXT,
    cloud_error TEXT,
    worker_id TEXT,
    transcript_text TEXT,
    language TEXT,
    subtitle_type TEXT,
    source_method TEXT,
    local_error TEXT,
    chat_id TEXT
  )
  `);
  
  saveDb();
  return db;
}

function saveDb() {
  if (db) {
    const data = db.export();
    const buffer = Buffer.from(data);
    fs.writeFileSync(DB_PATH, buffer);
  }
}

function insertJob({ id, videoUrl, videoId, chatId = null }) {
  db.run(`
    INSERT INTO jobs (id, video_url, video_id, status, attempt_count, requested_at, chat_id)
    VALUES (?, ?, ?, 'pending', 0, ?, ?)
  `, [id, videoUrl, videoId, new Date().toISOString(), chatId]);
  saveDb();
  return getJob(id);
}

function getJob(id) {
  const stmt = db.prepare('SELECT * FROM jobs WHERE id = ?');
  stmt.bind([id]);
  if (stmt.step()) {
    const row = stmt.getAsObject();
    stmt.free();
    return row;
  }
  stmt.free();
  return null;
}

function updateStatus(id, status, extra = {}) {
  const fields = ['status = ?'];
  const vals = [status];
  if (extra.cloud_error !== undefined) { fields.push('cloud_error = ?'); vals.push(extra.cloud_error); }
  if (extra.claimed_by !== undefined) { fields.push('claimed_by = ?'); vals.push(extra.claimed_by); }
  if (extra.claimed_at !== undefined) { fields.push('claimed_at = ?'); vals.push(extra.claimed_at); }
  if (extra.completed_at !== undefined) { fields.push('completed_at = ?'); vals.push(extra.completed_at); }
  if (extra.worker_id !== undefined) { fields.push('worker_id = ?'); vals.push(extra.worker_id); }
  if (extra.transcript_text !== undefined) { fields.push('transcript_text = ?'); vals.push(extra.transcript_text); }
  if (extra.language !== undefined) { fields.push('language = ?'); vals.push(extra.language); }
  if (extra.subtitle_type !== undefined) { fields.push('subtitle_type = ?'); vals.push(extra.subtitle_type); }
  if (extra.source_method !== undefined) { fields.push('source_method = ?'); vals.push(extra.source_method); }
  if (extra.local_error !== undefined) { fields.push('local_error = ?'); vals.push(extra.local_error); }
  if (extra.attempt_count !== undefined) { fields.push('attempt_count = ?'); vals.push(extra.attempt_count); }
  if (extra.chat_id !== undefined) { fields.push('chat_id = ?'); vals.push(extra.chat_id); }
  vals.push(id);
  db.run(`UPDATE jobs SET ${fields.join(', ')} WHERE id = ?`, vals);
  saveDb();
  return getJob(id);
}

function incrementAttempt(id) {
  db.run('UPDATE jobs SET attempt_count = attempt_count + 1 WHERE id = ?', [id]);
  saveDb();
}

function pollWaitingJobs() {
  const stmt = db.prepare(`
    SELECT id, video_url, video_id, status, attempt_count, requested_at
    FROM jobs
    WHERE status = 'waiting_local_fallback'
    AND claimed_by IS NULL
    ORDER BY requested_at ASC
    LIMIT 1
  `);
  if (stmt.step()) {
    const row = stmt.getAsObject();
    stmt.free();
    return row;
  }
  stmt.free();
  return null;
}

function releaseStaleJobs(STALE_MS = 5 * 60 * 1000) {
  const cutoff = new Date(Date.now() - STALE_MS).toISOString();db.run(`
    UPDATE jobs
    SET status = 'waiting_local_fallback', claimed_by = NULL, claimed_at = NULL
    WHERE status = 'processing_local'
    AND claimed_at < ?
  `, [cutoff]);
  saveDb();
  return 1;
}

function getCompletedJob(id) {
  const stmt = db.prepare('SELECT * FROM jobs WHERE id = ? AND status = ?');
  stmt.bind([id, 'completed']);
  if (stmt.step()) {
    const row = stmt.getAsObject();
    stmt.free();
    return row;
  }
  stmt.free();
  return null;
}

module.exports = {
  initDb,
  insertJob,
  getJob,
  updateStatus,
  incrementAttempt,
  pollWaitingJobs,
  releaseStaleJobs,
  getCompletedJob,
};
