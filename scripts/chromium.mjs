// A fresh, loopback-only Chromium target, driven with Node's built-in WebSocket.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function executable() {
  const path = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].find(item => item && existsSync(item));
  if (!path) throw Error('Set CHROME_PATH to the installed Chromium executable');
  return path;
}

export async function chromium() {
  const parent = resolve('.qa');
  await mkdir(parent, { recursive: true });
  const profile = await mkdtemp(join(parent, 'browser-'));
  const env = { ...process.env, CUDA_VISIBLE_DEVICES: '', NVIDIA_VISIBLE_DEVICES: 'none', TMP: profile,
    TEMP: profile, TMPDIR: profile, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile };
  for (const key of Object.keys(env)) if (/TOKEN|SECRET|^MEKO_|API_KEY/i.test(key)) delete env[key];
  const flags = ['--headless=new', '--disable-gpu', '--disable-gpu-compositing', '--disable-accelerated-2d-canvas',
    '--disable-accelerated-video-decode', '--disable-webgl', '--disable-webgpu', '--disable-software-rasterizer',
    '--disable-background-networking', '--disable-component-update', '--disable-default-apps', '--disable-sync',
    '--disable-extensions', '--disable-dev-shm-usage', '--disable-lcd-text', '--no-first-run', '--no-default-browser-check',
    '--disable-features=Translate,OptimizationHints', '--hide-scrollbars', '--force-color-profile=srgb',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'];
  const child = spawn(executable(), flags, { env, windowsHide: true, stdio: ['ignore','ignore','pipe'] });
  const done = once(child,'exit');
  let socket;
  const errors = [], requests = [], pending = new Map();
  let seq = 0;
  async function cleanup() {
    if (socket?.readyState === 1) {
      socket.send(JSON.stringify({ id: ++seq, method: 'Browser.close' }));
      socket.close();
    }
    const end = Date.now() + 3000;
    while (child.exitCode === null && child.signalCode === null && Date.now() < end) await delay(50);
    if (child.exitCode === null && !child.signalCode) child.kill();
    await done;
    if (resolve(profile).startsWith(join(parent, 'browser-'))) {
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }
  try {
    let stderr = '';
    child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-12000); });
    let port;
    const until = Date.now() + 20000;
    do {
      await delay(35);
      if (child.exitCode !== null || Date.now() > until) throw Error('Chromium launch failed. ' + stderr.slice(-1200));
      port = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
    } while (!port);
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    socket = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    socket.onmessage = ({ data }) => {
      const { id, method, result, error, params } = JSON.parse(data);
      if (pending.has(id)) {
        const task = pending.get(id);
        pending.delete(id);
        clearTimeout(task.timer);
        if (error) task.reject(Error(error.message));
        else task.resolve(result);
      }
      if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') errors.push(params.args.map(a => a.value).join(' '));
      if (method === 'Log.entryAdded' && params.entry.level === 'error') errors.push(params.entry.text + ' ' + params.entry.url);
      if (method === 'Network.requestWillBeSent') requests.push(params.request.url);
      if (method === 'Network.responseReceived' && params.response.status >= 400) errors.push(params.response.url + ' ' + params.response.status);
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(Error('Timed out ' + method)); }, 20000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      const answer = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
      if (answer.exceptionDetails) throw Error(answer.exceptionDetails.exception?.description || answer.exceptionDetails.text);
      return answer.result.value;
    };
    const waitFor = async (expr, ms = 10000) => {
      const end = Date.now() + ms;
      while (!await evaluate(expr)) {
        if (Date.now() >= end) throw Error('Browser did not reach ' + expr + '\n' + errors.join('\n') + '\n' +
          (await evaluate('document.body?.innerText.slice(0,800)')));
        await delay(35);
      }
    };
    const settle = () => evaluate('document.fonts.ready.then(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok(true)))))');
    const viewport = async (width, height) => {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width <= 640 });
      await settle();
    };
    const navigate = async url => {
      const loaded = new Promise(resolve => socket.addEventListener('message', function listener(e) {
        if (JSON.parse(e.data).method === 'Page.loadEventFired') {
          socket.removeEventListener('message',listener);
          resolve();
        }
      }));
      const result = await send('Page.navigate', { url });
      if (result.errorText) throw Error(result.errorText);
      await Promise.race([loaded, delay(15000,null,{ ref:false }).then(() => { throw Error('Navigation timeout'); })]);
      await waitFor("document.querySelector('nav a[aria-current]') !== null");
      await settle();
    };
    const click = async selector => {
      const point = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.disabled) return null;
        el.scrollIntoView({block:'nearest',inline:'nearest'});
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        return { x: r.x + r.width/2, y: r.y + r.height/2 };
      })()`);
      if (!point) throw Error('Not clickable: ' + selector);
      for (const type of ['mousePressed','mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...point, button:'left', clickCount:1 });
      await settle();
    };
    const screenshot = async path => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
      await settle();
      const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
      const bytes = Buffer.from(data, 'base64');
      await writeFile(path, bytes);
      return [bytes.readUInt32BE(16),bytes.readUInt32BE(20)];
    };
    for (const domain of ['Page','Runtime','Log','Network']) await send(domain + '.enable');
    await send('Emulation.setEmulatedMedia', { features: [{ name:'prefers-reduced-motion',value:'reduce' }] });
    return { send, evaluate, waitFor, viewport, navigate, click, screenshot, settle, errors, requests, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
