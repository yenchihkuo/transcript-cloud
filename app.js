#!/usr/bin/env node
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const crypto = require('crypto');
const db = require('./db');

(async () => {
  await db.initDb();
  console.log('Database initialized');
})();

const PORT = process.env.PORT || 18790;
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const WORKER_SHARED_SECRET = process.env.WORKER_SHARED_SECRET || '';
const TELEGRAM_SECRET_TOKEN = process.env.TELEGRAM_SECRET_TOKEN || '';
const TELEGRAM_API = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}`;

function requireWorkerSecret(req, res) {
  if (!WORKER_SHARED_SECRET) return null;
  const provided = req.headers['x-worker-secret'];
  if (provided !== WORKER_SHARED_SECRET) {
    jsonResponse(res, 401, { error: 'unauthorized' });
    return false;
  }
  return true;
}

function requireTelegramSecret(req, res) {
  if (!TELEGRAM_SECRET_TOKEN) return null;
  const provided = req.headers['x-telegram-bot-api-secret-token'];
  if (provided !== TELEGRAM_SECRET_TOKEN) {
    jsonResponse(res, 401, { error: 'unauthorized' });
    return false;
  }
  return true;
}

function jsonResponse(res, statusCode, data) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data, null, 2));
}

function sendTelegram(method, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(method, TELEGRAM_API);
    const postData = JSON.stringify(body);
    const opts = {
      hostname: url.hostname,
      path: url.pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(postData) },
    };
    const req = httpsRequest(opts, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => resolve(JSON.parse(data)));
    });
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

const https = require('https');
function httpsRequest(opts, onResponse) {
  const req = https.request(opts, onResponse);
  req.on('error', e => console.error('HTTPS error:', e));
  return req;
}

function extractVideoId(url) {
  try {
    const u = new URL(url);
    if (u.hostname.includes('youtube.com')) return u.searchParams.get('v');
    if (u.hostname === 'youtu.be') return u.pathname.slice(1);
  } catch {}
  return null;
}

function sendMessage(chatId, text) {
  return sendTelegram('sendMessage', { chat_id: chatId, text });
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', d => body += d.toString());
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

async function router(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname.replace(/\/$/, '');

  if (pathname === '/health' && req.method === 'GET') {
    return jsonResponse(res, 200, { status: 'ok', ts: new Date().toISOString() });
  }

  if (pathname === '/poll' && req.method === 'GET') {
    if (requireWorkerSecret(req, res) === false) return;
    const workerId = url.searchParams.get('worker_id');
    if (!workerId) return jsonResponse(res, 400, { error: 'worker_id required' });
    db.releaseStaleJobs();
    const job = db.pollWaitingJobs();
    if (!job) return jsonResponse(res, 200, { job_id: null, message: 'no jobs available' });
    return jsonResponse(res, 200, {
      job_id: job.id,
      video_url: job.video_url,
      video_id: job.video_id,
      status: job.status,
      attempt_count: job.attempt_count,
      requested_at: job.requested_at,
      preferred_browser: 'chrome',
    });
  }

  if (pathname === '/claim' && req.method === 'POST') {if (requireWorkerSecret(req, res) === false) return;
    let body;
    try { body = await parseBody(req); } catch { return jsonResponse(res, 400, { error: 'Invalid JSON' }); }
    const { job_id, worker_id } = body;
    if (!job_id || !worker_id) return jsonResponse(res, 400, { error: 'job_id and worker_id required' });
    const job = db.getJob(job_id);
    if (!job) return jsonResponse(res, 404, { error: 'job not found' });
    if (job.status !== 'waiting_local_fallback') {
      return jsonResponse(res, 409, { error: `job not available, status: ${job.status}` });
    }
    db.updateStatus(job_id, 'processing_local', {
      claimed_by: worker_id,
      claimed_at: new Date().toISOString(),
    });
    return jsonResponse(res, 200, { ok: true, job_id, status: 'processing_local' });
  }

  if (pathname === '/submit' && req.method === 'POST') {
    if (requireWorkerSecret(req, res) === false) return;
    let body;
    try { body = await parseBody(req); } catch { return jsonResponse(res, 400, { error: 'Invalid JSON' }); }
    const { job_id, worker_id, status, transcript_text, language, subtitle_type, source_method, error_message } = body;
    if (!job_id) return jsonResponse(res, 400, { error: 'job_id required' });
    const job = db.getJob(job_id);
    if (!job) return jsonResponse(res, 404, { error: 'job not found' });
    if (status === 'completed') {
      db.updateStatus(job_id, 'completed', {
        transcript_text,
        language: language || 'en',
        subtitle_type: subtitle_type || 'asr',
        source_method: source_method || 'local_fallback',
        worker_id,
        completed_at: new Date().toISOString(),
      });
      const preview = (transcript_text || '').slice(0, 200).replace(/\n/g, ' ');
      sendMessage(job.chat_id, `✅ 字幕已取得！\n\n"${preview}..."`);
      return jsonResponse(res, 200, { ok: true });
    } else if (status === 'failed') {
      db.updateStatus(job_id, 'failed', {
        worker_id,
        local_error: error_message || 'worker reported failure',
      });
      sendMessage(job.chat_id, `❌ 無法取得字幕，請稍後再試。`);
      return jsonResponse(res, 200, { ok: true });
    } else {
      return jsonResponse(res, 400, { error: 'status must be completed or failed' });
    }
  }

  if (pathname === '/webhook/telegram' && req.method === 'POST') {
    if (requireTelegramSecret(req, res) === false) return;
    let body;
    try { body = await parseBody(req); } catch { return jsonResponse(res, 400, { error: 'Invalid JSON' }); }
    const message = body.message;
    if (!message) return jsonResponse(res, 200, { ok: true });
    const chatId = message.chat.id;
    const text = (message.text || '').trim();
    const urlMatch = text.match(/(https?:\/\/(www\.)?(youtube\.com\/watch\?v=|youtu\.be\/)[^\s]+)/);
    if (!urlMatch) return jsonResponse(res, 200, { ok: true });
    const videoUrl = urlMatch[0];
    const videoId = extractVideoId(videoUrl);
    if (!videoId) {
      sendMessage(chatId, '⚠️ 無法解析 YouTube 連結。');
      return jsonResponse(res, 200, { ok: true });
    }
    const jobId = crypto.randomUUID();
    db.insertJob({ id: jobId, videoUrl, videoId, chatId });
    db.updateStatus(jobId, 'waiting_local_fallback', { cloud_error: 'skipped: direct to local worker' });
    sendMessage(chatId, `🎬 已收到連結，正在透過本機抓取字幕...\n⏳ 請稍候（約 10 秒內）`);
    return jsonResponse(res, 200, { ok: true, job_id: jobId });
  }

  return jsonResponse(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  try { await router(req, res); }
  catch (err) {
    console.error('Unhandled error:', err);
    jsonResponse(res, 500, { error: 'internal server error' });
  }
});

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});