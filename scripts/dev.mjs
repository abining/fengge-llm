import { spawn } from 'node:child_process';
const children = [
  spawn(process.execPath, ['--watch', '--use-env-proxy', '--env-file-if-exists=.env', 'server/index.js'], { stdio: 'inherit' }),
  spawn(process.execPath, ['node_modules/vite/bin/vite.js'], { stdio: 'inherit' }),
];
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill('SIGTERM');
  setTimeout(() => process.exit(code), 1000).unref();
}
for (const child of children) child.on('exit', code => { if (!stopping) stop(code || 0); });
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
