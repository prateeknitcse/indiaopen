// Real-browser smoke test of the deployed (or local) app: home, match centre, sign-up,
// prediction, chat (including a moderated message), Ask, scorecard, desktop layout and the
// offline scorecard. Saves screenshots and fails on any page error.
//
//   BASE_URL=http://localhost:3000 node scripts/e2e-smoke.mjs
//   (uses the installed Microsoft Edge by default; set BROWSER_CHANNEL=chrome to use Chrome)
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';

const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const OUT = process.env.SCREENSHOTS ?? 'e2e-screenshots';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'msedge', headless: true });
const errors = [];
const results = [];
const step = async (name, fn) => {
  const started = Date.now();
  try {
    await fn();
    results.push(`ok   ${name} (${Date.now() - started}ms)`);
  } catch (err) {
    results.push(`FAIL ${name}: ${err.message.split('\n')[0]}`);
  }
};
const watch = (page) => {
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource|ERR_INTERNET_DISCONNECTED|status of 4\d\d/.test(m.text())) errors.push(`console: ${m.text()}`);
  });
};

const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const page = await mobile.newPage();
watch(page);

await step('home lists the live demo match', async () => {
  await page.goto(`${BASE}/`);
  await page.waitForSelector('.match-card', { timeout: 15000 });
  await page.screenshot({ path: `${OUT}/01-home-mobile.png` });
});

await step('match centre shows a live, updating scoreboard and feed', async () => {
  await page.click('.match-card');
  await page.waitForSelector('.sb-runs, .sb-title', { timeout: 15000 });
  await page.waitForSelector('.conn-live', { timeout: 15000 });
  const first = await page.locator('.feed-item').first().textContent();
  await page.waitForFunction((t) => document.querySelector('.feed-item')?.textContent !== t, first, { timeout: 8000 });
  await page.screenshot({ path: `${OUT}/02-match-mobile.png` });
});

await step('sign up through the form', async () => {
  await page.goto(`${BASE}/signup?next=/match/demo`);
  await page.fill('#name', 'E2E Fan');
  await page.fill('#email', `e2e${Date.now()}@example.com`);
  await page.fill('#password', 'e2e-password-1');
  await page.click('form button[type=submit]');
  await page.waitForURL('**/match/demo', { timeout: 15000 });
  await page.getByRole('button', { name: 'Sign out' }).waitFor({ timeout: 10000 });
});

await step('predict the next over', async () => {
  await page.getByRole('tab', { name: 'Predict' }).click();
  await page.locator('.bucket-btn').nth(1).click();
  await page.waitForSelector('.form-msg.is-ok:not(:empty), .form-msg.is-error:not(:empty)', { timeout: 8000 });
  await page.screenshot({ path: `${OUT}/03-predict-mobile.png` });
});

await step('chat: send a message and get a moderated one blocked', async () => {
  await page.getByRole('tab', { name: /Chat/ }).click();
  const text = `What a game! ${Date.now() % 1000}`;
  await page.fill('#chat-input', text);
  await page.press('#chat-input', 'Enter');
  await page.waitForSelector(`.chat-msg:has-text("${text}")`, { timeout: 8000 });
  await page.fill('#chat-input', 'you are an idiot');
  await page.press('#chat-input', 'Enter');
  await page.waitForSelector('.form-msg.is-error', { timeout: 8000 });
  await page.screenshot({ path: `${OUT}/04-chat-mobile.png` });
});

await step('ask the match', async () => {
  await page.getByRole('tab', { name: 'Ask' }).click();
  await page.getByRole('button', { name: 'Who is the top scorer?' }).click();
  await page.waitForSelector('.answer', { timeout: 15000 });
  await page.fill('#ask-input', 'What is the capital of France?');
  await page.press('#ask-input', 'Enter');
  await page.waitForSelector('.answer.is-refused', { timeout: 15000 });
  await page.screenshot({ path: `${OUT}/05-ask-mobile.png` });
});

await step('scorecard and leaderboard tabs render', async () => {
  await page.getByRole('tab', { name: 'Scorecard' }).click();
  await page.waitForSelector('.scorecard table', { timeout: 8000 });
  await page.screenshot({ path: `${OUT}/06-scorecard-mobile.png`, fullPage: true });
  await page.getByRole('tab', { name: 'Leaders' }).click();
  await page.waitForSelector('.board, .state-empty', { timeout: 8000 });
});

await step('keyboard: arrow keys move between tabs', async () => {
  await page.getByRole('tab', { name: 'Live' }).focus();
  await page.keyboard.press('ArrowRight');
  const selected = await page.locator('[role=tab][aria-selected=true]').first().textContent();
  if (!selected?.startsWith('Predict')) throw new Error(`expected Predict, got ${selected}`);
});

const desktop = await browser.newContext({ viewport: { width: 1366, height: 900 } });
const wide = await desktop.newPage();
watch(wide);
await step('desktop two-column layout', async () => {
  await wide.goto(`${BASE}/match/demo`);
  await wide.waitForSelector('.match-side', { timeout: 15000 });
  await wide.waitForSelector('.feed-item', { timeout: 15000 });
  await wide.screenshot({ path: `${OUT}/07-match-desktop.png` });
});

await step('offline: the last scorecard still shows', async () => {
  await wide.reload();
  await wide.waitForSelector('.feed-item', { timeout: 15000 });
  await wide.waitForFunction(() => navigator.serviceWorker?.controller !== null, null, { timeout: 15000 });
  await wide.waitForTimeout(5000); // let the app save its offline copy
  await desktop.setOffline(true);
  await wide.reload();
  await wide.waitForSelector('.banner-offline, .conn-off', { timeout: 15000 });
  await wide.waitForSelector('.sb-runs', { timeout: 5000 });
  await wide.screenshot({ path: `${OUT}/08-offline-desktop.png` });
  await desktop.setOffline(false);
  await wide.waitForSelector('.conn-live', { timeout: 20000 });
});

await browser.close();
console.log(results.join('\n'));
if (errors.length) console.log(`\npage errors:\n${[...new Set(errors)].join('\n')}`);
const failed = results.some((r) => r.startsWith('FAIL')) || errors.length > 0;
process.exit(failed ? 1 : 0);
