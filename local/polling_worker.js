#!/usr/bin/env node
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const argv = process.argv.slice(2);
function getArg(name, def) {
  const idx = argv.indexOf(`--${name}`);
  return idx >= 0 ? argv[idx + 1] : def;
}

const API_URL = getArg('api-url', 'http://localhost:18790');
const WORKER_ID = getArg('worker-id', os.hostname());
const WORKER_SECRET = getArg('worker-secret', '');
const POLL_INTERVAL = parseInt(getArg('poll-interval', '10'), 10) * 1000;
const TIMEOUT_SEC = parseInt(getArg('timeout', '120'), 10);

function httpRequest(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, API_URL);
    const isHttps = url.protocol === 'https:';
    const mod = isHttps ? https : http;
    const postData = body ? JSON.stringify(body) : '';
    const opts = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers: { 'Content-Type': 'application/json' },
    };
    if (WORKER_SECRET) {
      opts.headers['x-worker-secret'] = WORKER_SECRET;
    }
    if (body) {
      opts.headers['Content-Length'] = Buffer.byteLength(postData);
    }
    const req = mod.request(opts, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve(data); }
      });
    });
    req.on('error', reject);
    if (body) req.write(postData);
    req.end();
  });
}

function poll() {
  return httpRequest('GET', `/poll?worker_id=${encodeURIComponent(WORKER_ID)}`);
}

function claimJob(jobId) {
  return httpRequest('POST', '/claim', { job_id: jobId, worker_id: WORKER_ID });
}

function submitResult(body) {
  return httpRequest('POST', '/submit', body);
}

function fetchTranscriptWithCookies(videoUrl, browser = 'chrome') {return new Promise((resolve, reject) => {
    let finished = false;
    const settle = (result) => {
      if (finished) return;
      finished = true;
      resolve(result);
    };

    const tmpDir = path.join(os.tmpdir(), `yt_subtitle_${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    const outTmpl = path.join(tmpDir, '%(id)s.%(ext)s');

    const args = [
      '--no-playlist',
      '--write-auto-sub',
      '--sub-lang', 'zh-TW', '--sub-lang', 'zh-Hans', '--sub-lang', 'zh-Hant', '--sub-lang', 'en', '--sub-lang', 'en-US', '--sub-lang', 'en-GB',
      '--sub-format', 'vtt',
      '--skip-download',
      '--output', outTmpl,
      '--cookies-from-browser', browser,
      '--no-warnings',
      videoUrl,
    ];

    console.log(`[${timestamp()}] Running: yt-dlp ${args.join(' ')}`);
    const proc = spawn('yt-dlp', args, { timeout: TIMEOUT_SEC * 1000 });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', d => stdout += d.toString());
    proc.stderr.on('data', d => stderr += d.toString());

    proc.on('close', code => {
      try {
        if (code !== 0) {
          const errMsg = stderr || `yt-dlp exited with code ${code}`;
          cleanup(tmpDir);
          return settle({ ok: false, error: `ytdl_exit_${code}`, stderr: errMsg });
        }

        const videoId = new URL(videoUrl).searchParams.get('v')
          || videoUrl.split('v=')[1]?.split('&')[0]
          || path.basename(videoUrl);
        const candidates = [
          path.join(tmpDir, `${videoId}.en.vtt`),
          path.join(tmpDir, `${videoId}.vtt`),
        ];
        let vttPath = candidates.find(p => fs.existsSync(p) && fs.statSync(p).size > 0);

        if (!vttPath) {
          const files = fs.readdirSync(tmpDir).filter(f => f.endsWith('.vtt'));
          if (files.length > 0) {
            vttPath = path.join(tmpDir, files[0]);
          }
        }

        if (!vttPath || fs.statSync(vttPath).size === 0) {
          return settle({ ok: false, error: 'no_subtitle_file', stderr });
        }

        const raw = fs.readFileSync(vttPath, 'utf-8');
        const cleaned = cleanVTT(raw);
        cleanup(tmpDir);
        settle({ ok: true, transcript_text: cleaned, language: 'en', subtitle_type: 'asr' });
      } catch (err) {
        cleanup(tmpDir);
        settle({ ok: false, error: err.message });
      }
    });

    proc.on('error', err => {
      cleanup(tmpDir);
      settle({ ok: false, error: err.message });
    });

    setTimeout(() => {
      if (!finished) {
        proc.kill();
        cleanup(tmpDir);
        settle({ ok: false, error: 'timeout' });
      }
    }, TIMEOUT_SEC * 1000);
  });
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function cleanVTT(vttText) {
  const lines = vttText.split('\n');
  const result = [];
  for (const line of lines) {
    const l = line.trim();
    if (!l || l === 'WEBVTT') continue;
    if (l.startsWith('kind:') || l.startsWith('language:') || l.startsWith('NOTE')) continue;
    if (l.includes('-->')) continue;
    result.push(l);
  }
  let text = result.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return text;
}

function timestamp() {
  return new Date().toISOString().slice(11, 19);
}

async function run() {
  console.log(`[${timestamp()}] Worker started`);
  console.log(`  API URL:       ${API_URL}`);
  console.log(`  Worker ID:     ${WORKER_ID}`);
  console.log(`  Worker Secret: ${WORKER_SECRET ? '(set)' : '(not set)'}`);
  console.log(`  Poll every:    ${POLL_INTERVAL / 1000}s`);

  try {
    execSync('yt-dlp --version', { stdio: 'pipe' });
    console.log(`  yt-dlp:        OK`);
  } catch {
    console.error(`  yt-dlp not found! Please install: brew install yt-dlp`);
    process.exit(1);
  }

  while (true) {
    try {
      console.log(`[${timestamp()}] Polling...`);
      const pollResult = await poll();

      if (!pollResult.job_id) {
        console.log(`[${timestamp()}] No jobs available, waiting...`);
        await sleep(POLL_INTERVAL); continue;
      }const browser = pollResult.preferred_browser || 'chrome';
      console.log(`[${timestamp()}] Got job: ${pollResult.job_id} (${pollResult.video_id}), browser: ${browser}`);

      const claimResult = await claimJob(pollResult.job_id);
      if (!claimResult.ok) {
        console.log(`[${timestamp()}] Claim failed: ${JSON.stringify(claimResult)}, re-polling...`);
        await sleep(2000);
        continue;
      }
      console.log(`[${timestamp()}] Claimed job ${pollResult.job_id}, fetching transcript...`);

      const result = await fetchTranscriptWithCookies(pollResult.video_url, browser);

      if (result.ok) {
        console.log(`[${timestamp()}] Submitting completed (${result.transcript_text.length} chars)...`);
        await submitResult({
          job_id: pollResult.job_id,
          worker_id: WORKER_ID,
          status: 'completed',
          transcript_text: result.transcript_text,
          language: result.language,
          subtitle_type: result.subtitle_type,
          source_method: 'local_fallback',
        });
        console.log(`[${timestamp()}] Done!`);
      } else {
        console.log(`[${timestamp()}] Failed: ${result.error}`);
        await submitResult({
          job_id: pollResult.job_id,
          worker_id: WORKER_ID,
          status: 'failed',
          error_message: result.error,
        });
      }
    } catch (err) {
      console.error(`[${timestamp()}] Error: ${err.message}`);
    }

    await sleep(POLL_INTERVAL);
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

run().catch(console.error);
