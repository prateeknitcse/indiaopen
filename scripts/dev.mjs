// npm run dev: API + WebSocket server on :3000 (auto-restart) and the Vite client on :5173
// (proxies /api and /ws to the server). Open http://localhost:5173
import { spawn } from 'node:child_process';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const children = [];

for (const [name, color] of [
  ['server', '\x1b[36m'],
  ['web', '\x1b[35m'],
]) {
  const child = spawn(npm, ['run', 'dev', '-w', name], { stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
  const write = (stream) => (chunk) => {
    for (const line of chunk.toString().split(/\r?\n/)) if (line.trim()) stream.write(`${color}[${name}]\x1b[0m ${line}\n`);
  };
  child.stdout.on('data', write(process.stdout));
  child.stderr.on('data', write(process.stderr));
  child.on('exit', (code) => {
    console.log(`[${name}] exited with ${code}`);
    for (const c of children) c.kill();
    process.exit(code ?? 0);
  });
  children.push(child);
}

process.on('SIGINT', () => {
  for (const c of children) c.kill();
  process.exit(0);
});
