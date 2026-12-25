// Verifies the configured LLM keys before you deploy:  npm run llm:check -w server
// Reads the same environment variables as the server (GROQ_API_KEY, GEMINI_API_KEY, ...).
import { LlmClient, providerSpecs } from '../ai/llm.js';
import { Moderator } from '../ai/moderation.js';
import { loadConfig } from '../config.js';

const config = loadConfig();
const specs = providerSpecs(config);
if (specs.length === 0) {
  console.log('No LLM provider configured. Set GROQ_API_KEY and/or GEMINI_API_KEY (see .env.example).');
  console.log('The app still works without one: commentary, Ask and moderation fall back to deterministic code.');
  process.exit(0);
}

let failures = 0;
for (const spec of specs) {
  const llm = new LlmClient([spec], { timeoutMs: 15_000, dailyLimit: 100 });
  const started = Date.now();
  const res = await llm.chat({
    purpose: 'ask',
    system: 'Reply with JSON only: {"ok": true, "word": "<one cricket word>"}',
    user: 'Health check',
    json: true,
    temperature: 0,
    maxTokens: 300,
  });
  const stats = llm.stats().providers[0]!;
  if (res) {
    console.log(`OK    ${spec.name.padEnd(10)} model=${res.model} ${Date.now() - started}ms -> ${res.text.slice(0, 80)}`);
    const verdict = await new Moderator(llm, true).check('the umpire is a blind clown, get lost');
    console.log(`      moderation sample blocked=${!verdict.allowed} (layer=${verdict.layer})`);
  } else {
    failures += 1;
    console.log(`FAIL  ${spec.name.padEnd(10)} model=${stats.model} error=${stats.lastError}`);
  }
}
process.exit(failures === specs.length ? 1 : 0);
