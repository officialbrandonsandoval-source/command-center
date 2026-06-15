#!/usr/bin/env node
'use strict';

const http = require('http');
const { execFile, exec } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.COMMAND_CENTER_PORT || 8787);
const HOST = '127.0.0.1';
const ROOT = __dirname;

function run(command, args = [], opts = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const timeout = opts.timeout || 8000;
    const child = execFile(command, args, { timeout, maxBuffer: opts.maxBuffer || 1024 * 1024, cwd: opts.cwd || os.homedir() }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error && typeof error.code !== 'undefined' ? error.code : 0,
        ms: Date.now() - started,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: error ? String(error.message || error) : null,
      });
    });
    child.on('error', (error) => resolve({ ok: false, code: -1, ms: Date.now() - started, stdout: '', stderr: '', error: String(error.message || error) }));
  });
}

function shell(cmd, opts = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    exec(cmd, { timeout: opts.timeout || 8000, maxBuffer: opts.maxBuffer || 1024 * 1024, cwd: opts.cwd || os.homedir(), shell: '/bin/zsh' }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error && typeof error.code !== 'undefined' ? error.code : 0,
        ms: Date.now() - started,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: error ? String(error.message || error) : null,
      });
    });
  });
}

function statusFromBool(ok) { return ok ? 'online' : 'offline'; }
function clamp(s, n = 3000) { return String(s || '').slice(0, n); }

function parseLaunchctl(raw) {
  const rows = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!/hermes|gateway|maximus|jarvis|voice|redis|postgres/i.test(trimmed)) continue;
    const parts = trimmed.split(/\s+/);
    rows.push({ pid: parts[0], exit: parts[1], label: parts.slice(2).join(' '), status: parts[0] !== '-' ? 'online' : 'offline' });
  }
  return rows;
}

function parsePorts(raw) {
  const rows = [];
  for (const line of raw.split('\n').slice(1)) {
    if (!line.trim()) continue;
    const m = line.match(/^(\S+)\s+(\d+).*TCP\s+([^\s]+)\s+\(LISTEN\)/);
    if (m) rows.push({ command: m[1], pid: m[2], address: m[3] });
  }
  return rows;
}

function parseCron(raw) {
  const jobs = [];
  let current = null;
  for (const line of raw.split('\n')) {
    const id = line.match(/^\s{2}([a-f0-9]{12})\s+\[(active|paused)\]/i);
    if (id) {
      if (current) jobs.push(current);
      current = { id: id[1], state: id[2], name: '', nextRun: '', lastRun: '', lastStatus: '' };
      continue;
    }
    if (!current) continue;
    const name = line.match(/^\s+Name:\s+(.*)$/);
    const next = line.match(/^\s+Next run:\s+(.*)$/);
    const last = line.match(/^\s+Last run:\s+(.*?)\s{2,}(\S+)\s*$/);
    if (name) current.name = name[1].trim();
    if (next) current.nextRun = next[1].trim();
    if (last) { current.lastRun = last[1].trim(); current.lastStatus = last[2].trim(); }
  }
  if (current) jobs.push(current);
  const active = jobs.filter(j => j.state === 'active').length;
  const paused = jobs.filter(j => j.state === 'paused').length;
  const failed = jobs.filter(j => j.lastStatus && j.lastStatus !== 'ok').length;
  return { jobs, active, paused, failed, total: jobs.length };
}

function parseHermes(raw) {
  const provider = (raw.match(/Provider:\s+([^\n]+)/) || [])[1]?.trim() || 'unknown';
  const model = (raw.match(/Model:\s+([^\n]+)/) || [])[1]?.trim() || 'unknown';
  const gateway = /Gateway Service[\s\S]*?Status:\s+✓\s+running/.test(raw);
  const scheduled = (raw.match(/Jobs:\s+([^\n]+)/) || [])[1]?.trim() || 'unknown';
  const sessions = (raw.match(/Active:\s+([^\n]+)/) || [])[1]?.trim() || 'unknown';
  const telegram = /Telegram\s+✓\s+configured/.test(raw);
  return { provider, model, gateway, scheduled, sessions, telegram, status: gateway ? 'online' : 'watch' };
}

function parseDf(raw) {
  const line = raw.split('\n').find(l => /\/$/.test(l.trim())) || raw.split('\n')[1] || '';
  const parts = line.trim().split(/\s+/);
  if (parts.length >= 5) return { filesystem: parts[0], size: parts[1], used: parts[2], available: parts[3], capacity: parts[4] };
  return { raw: raw.trim() };
}

function collectDriftGuard() {
  try {
    const fs = require('fs');
    const home = os.homedir();
    const dgPath = path.join(home, '.hermes/driftguard');
    const jsonPath = path.join(dgPath, 'drift_scan_latest.json');
    if (!fs.existsSync(jsonPath)) return null;
    return JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  } catch { return null; }
}

async function curlHead(url) {
  const r = await run('/usr/bin/curl', ['-I', '-L', '--max-time', '8', url], { timeout: 10000, maxBuffer: 256 * 1024 });
  const code = (r.stdout.match(/HTTP\/\S+\s+(\d+)/g) || []).pop()?.match(/(\d{3})/)?.[1] || null;
  return { name: url.replace(/^https?:\/\//, ''), url, statusCode: code, status: code && Number(code) < 400 ? 'online' : 'watch', ms: r.ms, ok: r.ok, error: r.error || null };
}

async function collectStatus() {
  const started = Date.now();
  const [launch, proc, ports, hermesStatus, cronList, df, ollama, gitWisco, gitBlast, gitAiSales] = await Promise.all([
    run('/bin/launchctl', ['list'], { timeout: 6000 }),
    shell("ps aux | egrep -i 'hermes|gateway|vapi|voice|jarvis|node|python|railway|next|fastapi|uvicorn|cron|ngrok|cloudflared|ollama|redis|postgres' | egrep -v 'egrep|grep' | head -120", { timeout: 6000 }),
    shell('lsof -nP -iTCP -sTCP:LISTEN | head -120', { timeout: 6000 }),
    shell('hermes status --all 2>&1', { timeout: 12000, maxBuffer: 512 * 1024 }),
    shell('hermes cron list --all 2>&1', { timeout: 12000, maxBuffer: 512 * 1024 }),
    run('/bin/df', ['-h', '/'], { timeout: 4000 }),
    run('/usr/bin/curl', ['-sS', '--max-time', '4', 'http://127.0.0.1:11434/api/tags'], { timeout: 5000, maxBuffer: 512 * 1024 }),
    shell('git status --short 2>/dev/null | wc -l | tr -d " "', { cwd: path.join(os.homedir(), 'Projects/wisconsin-uncovered'), timeout: 5000 }),
    shell('git status --short 2>/dev/null | wc -l | tr -d " "', { cwd: path.join(os.homedir(), 'Projects/blastbud-crm'), timeout: 5000 }),
    shell('git status --short 2>/dev/null | wc -l | tr -d " "', { cwd: path.join(os.homedir(), 'Projects/ai-sales-os'), timeout: 5000 }),
  ]);

  const urls = await Promise.all([
    curlHead('https://blastbud-crm-source.vercel.app'),
    curlHead('https://www.pons.solutions'),
  ]);

  const launchRows = parseLaunchctl(launch.stdout);
  const portRows = parsePorts(ports.stdout);
  const cron = parseCron(cronList.stdout);
  const hermes = parseHermes(hermesStatus.stdout);
  const disk = parseDf(df.stdout);

  const watchedPorts = [
    { name: 'Command Center', port: '8787', match: ':8787', expected: true },
    { name: 'Ollama', port: '11434', match: ':11434', expected: true },
    { name: 'Redis', port: '6379', match: ':6379', expected: true },
    { name: 'Postgres', port: '5432', match: ':5432', expected: true },
    { name: 'Local Control Center', port: '7000', match: ':7000', expected: false },
    { name: 'Five9 Softphone', port: '8083', match: ':8083', expected: false },
  ].map(p => ({ ...p, status: portRows.some(r => r.address.includes(p.match)) ? 'online' : (p.expected ? 'offline' : 'watch') }));

  const projects = [
    { name: 'Wisco Dissent', path: '~/Projects/wisconsin-uncovered', dirtyFiles: Number(gitWisco.stdout.trim() || 0), status: gitWisco.ok ? 'online' : 'watch' },
    { name: 'BlastBud CRM', path: '~/Projects/blastbud-crm', dirtyFiles: Number(gitBlast.stdout.trim() || 0), status: gitBlast.ok ? 'online' : 'watch' },
    { name: 'AI Sales OS', path: '~/Projects/ai-sales-os', dirtyFiles: Number(gitAiSales.stdout.trim() || 0), status: gitAiSales.ok ? 'online' : 'watch' },
  ];

  const services = [
    { name: 'Hermes Gateway', detail: 'Main Telegram/Home gateway', status: launchRows.some(r => r.label === 'ai.hermes.gateway' && r.status === 'online') ? 'online' : 'offline' },
    { name: 'JR Gateway', detail: 'JR client-facing profile gateway', status: launchRows.some(r => r.label === 'ai.hermes.gateway-jr' && r.status === 'online') ? 'online' : 'offline' },
    { name: 'Maximus Keepawake', detail: 'Keepawake/background guard', status: launchRows.some(r => r.label === 'ai.maximus.keepawake' && r.status === 'online') ? 'online' : 'offline' },
    { name: 'Ollama Local Models', detail: 'Local LLM endpoint 127.0.0.1:11434', status: ollama.ok ? 'online' : 'offline' },
    { name: 'Redis', detail: 'Local queue/cache port 6379', status: watchedPorts.find(p => p.port === '6379').status },
    { name: 'Postgres', detail: 'Local database port 5432', status: watchedPorts.find(p => p.port === '5432').status },
  ];

  const criticalOffline = services.filter(s => s.status === 'offline').length + urls.filter(u => u.status === 'offline').length;
  const watchCount = services.filter(s => s.status === 'watch').length + urls.filter(u => u.status === 'watch').length + cron.failed;

  const dg = collectDriftGuard();
  let dgData = null;
  if (dg) {
    dgData = {
      score: dg.drift_score || 0,
      status: dg.overall_status || 'N/A',
      lastScan: dg.timestamp || '',
      categoryScores: dg.category_scores || {},
      individualStatuses: dg.individual_statuses || {},
      activeIncidents: dg.active_incidents || [],
      testsPassed: (dg.tests_passed || []).length,
      testsFailed: (dg.tests_failed || []).length,
      suggestedAction: dg.drift_score >= 4 ? 'URGENT review' : dg.drift_score >= 2 ? 'Investigate' : dg.drift_score >= 1 ? 'Watch' : 'Clean - no action needed',
      systemState: dg.system_state || {},
    };
  }

  return {
    meta: {
      title: 'Maximus Command Center',
      generatedAt: new Date().toISOString(),
      generatedLocal: new Date().toLocaleString(),
      host: os.hostname(),
      uptimeSeconds: Math.round(os.uptime()),
      collectMs: Date.now() - started,
      node: process.version,
    },
    summary: {
      posture: criticalOffline > 0 ? 'attention' : watchCount > 0 ? 'watch' : 'clean',
      criticalOffline,
      watchCount,
      activeCronJobs: cron.active,
      pausedCronJobs: cron.paused,
      totalCronJobs: cron.total,
      model: hermes.model,
      provider: hermes.provider,
      diskCapacity: disk.capacity || 'unknown',
    },
    hermes,
    disk,
    services,
    urls,
    ports: watchedPorts,
    projects,
    cron,
    driftguard: dgData,
    raw: {
      hermesStatus: clamp(hermesStatus.stdout, 6000),
      launchctl: clamp(launch.stdout, 6000),
      processes: clamp(proc.stdout, 6000),
      ports: clamp(ports.stdout, 6000),
    },
  };
}

const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (url.pathname === '/api/status') {
      const data = await collectStatus();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(data, null, 2));
    }
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, at: new Date().toISOString() }));
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: String(error.message || error) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Maximus Command Center online: http://${HOST}:${PORT}`);
});
