// Launch the packaged app with empty data and verify UI/core communication: node test/smoke.mjs <program> [extra options]
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const [, , file, ...extra] = process.argv;
const app = spawn(file, [...extra, `--user-data-dir=${mkdtempSync(path.join(tmpdir(), 'alert2trade-'))}`, '--remote-debugging-port=9333'], { stdio: 'inherit' });
app.on('exit', (code) => fail(`app exited early (${code})`));
const fail = (why) => {
  console.error('SMOKE FAILED:', why);
  app.kill('SIGKILL');
  process.exit(1);
};
setTimeout(() => fail('timeout'), 60_000);

async function ask(expression) {
  const page = (await (await fetch('http://127.0.0.1:9333/json')).json()).find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, no) => ws.on('open', ok).on('error', no));
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  const answer = JSON.parse(await new Promise((r) => ws.on('message', r)));
  ws.close();
  return answer.result?.result?.value;
}
for (;;) {
  await new Promise((r) => setTimeout(r, 1000));
  const value = await ask(
    `window.alert2trade.call('getState').then((s) => ({ s, title: document.querySelector('h1')?.textContent }))`,
  ).catch(() => null);
  if (!value?.s?.ok || !value.title) continue;
  console.log('SMOKE OK', value.title, value.s.data.version, 'secureStorage:', value.s.data.secureStorage);
  // Connect with a fake code. An ngrok rejection confirms the component loaded and reached the server.
  if (process.env.SMOKE_NGROK && value.s.data.secureStorage) {
    const r = await ask(`window.alert2trade.call('connectTradingView', { token: '1a2b3c4d5e6f7g8h9i0jklmnopq_1a2b3c4d5e6f7g8h9i0jk' })`);
    console.log('SMOKE NGROK', JSON.stringify(r));
    if (!/did not accept|ngrok refused/.test(r?.error ?? '')) fail('ngrok does not work');
  }
  app.removeAllListeners('exit');
  app.kill('SIGKILL');
  process.exit(0);
}
