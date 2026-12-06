// Runs the API (watch mode) and the Vite dev server together.
import { spawn } from 'node:child_process';

const commands = [
  ['--env-file-if-exists=.env', '--watch', 'src/server/index.ts'],
  ['node_modules/vite/bin/vite.js'],
];
const children = commands.map((args) => spawn(process.execPath, args, { stdio: 'inherit' }));
for (const child of children) {
  child.on('exit', (code) => {
    for (const other of children) other.kill();
    process.exitCode ??= code ?? 1;
  });
}
