#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createServer } = require('../apps/web/server');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'assets');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function removeProfile(profile) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      fs.rmSync(profile, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'EBUSY') throw error;
      await delay(250);
    }
  }
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
}

async function main() {
  if (!fs.existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}; set CHROME_PATH`);
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'oracle-firewall-capture-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--hide-scrollbars', '--force-device-scale-factor=1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--window-size=1440,1000', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let ws;
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await delay(100);
    if (!fs.existsSync(portFile)) throw new Error('Chrome DevTools did not start');
    const debugPort = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
    const targets = await fetch(`http://127.0.0.1:${debugPort}/json`).then((r) => r.json());
    const target = targets.find((x) => x.type === 'page');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let nextId = 0;
    const pending = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (!msg.id || !pending.has(msg.id)) return;
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result || {});
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'Page evaluation failed');
      return result.result.value;
    };
    const capture = async (file) => {
      const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false,
    });
    await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    for (let i = 0; i < 150; i++) {
      await delay(200);
      const ready = await evaluate("document.readyState === 'complete' && !!document.querySelector('#hero-stats .stat')");
      if (ready) break;
      if (i === 149) throw new Error('Dashboard did not finish rendering');
    }
    await delay(1200);

    const shots = path.join(OUT, 'screenshots');
    fs.mkdirSync(shots, { recursive: true });
    const sections = [
      ['01-dashboard-hero.png', 'window.scrollTo(0, 0)'],
      ['02-incident-lab-protected.png', "document.querySelector('#lab').scrollIntoView(); document.querySelector('[data-path=protected]')?.click()"],
      ['03-evidence-live-read.png', "document.querySelector('#evidence').scrollIntoView()"],
      ['04-measured-results.png', "document.querySelector('#metrics').scrollIntoView()"],
    ];
    for (const [name, expression] of sections) {
      await evaluate(expression);
      await delay(700);
      await capture(path.join(shots, name));
    }

    await evaluate("document.querySelector('#lab').scrollIntoView(); document.querySelector('[data-path=protected]')?.click() ");
    await delay(300);
    const frames = [];
    for (let i = 0; i < 5; i++) {
      await evaluate(`document.querySelector('[data-step="${i}"]')?.click()`);
      await delay(350);
      const frame = path.join(profile, `frame-${String(i).padStart(2, '0')}.png`);
      await capture(frame);
      frames.push(frame);
    }
    const output = path.join(OUT, 'incident-lab.gif');
    const ff = spawnSync(FFMPEG, [
      '-y', '-hide_banner', '-loglevel', 'error', '-framerate', '1.25',
      '-i', path.join(profile, 'frame-%02d.png'), '-vf', 'fps=5,scale=1080:-1:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=sierra2_4a',
      '-loop', '0', output,
    ], { encoding: 'utf8' });
    if (ff.status !== 0) throw new Error(`ffmpeg failed: ${ff.stderr || ff.error}`);
    console.log(`Captured 4 dashboard PNGs and 5 incident-lab frames -> ${path.relative(ROOT, output)}`);
  } finally {
    if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    if (chrome.exitCode === null) {
      chrome.kill();
      await new Promise((resolve) => chrome.once('exit', resolve));
    }
    server.close();
    await removeProfile(profile);
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
