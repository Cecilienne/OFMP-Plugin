import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const sourceDir = path.join(here, 'image-trace-plugin');
const engineDir = path.join(here, 'image-trace-engine');
const pluginDir = path.join(repoRoot, 'plugins', 'ofmp.image.trace');
const MAX_MAIN_BYTES = 1024 * 1024;

function fail(message) {
  console.error('[build-image-trace-plugin] ' + message);
  process.exit(1);
}

const workerPath = path.join(engineDir, 'worker.js');
if (!fs.existsSync(workerPath)) fail('missing engine file: ' + workerPath);

const workerSource = fs.readFileSync(workerPath, 'utf8');
if (/^\s*(import|export)\b/m.test(workerSource)) fail('worker.js contains ESM statements and cannot run as a classic worker');

const engineLiteral = 'var TRACE_ENGINE = ' + JSON.stringify({ workerSource }) + ';';
const sourcePath = path.join(sourceDir, 'index.js');
let code = fs.readFileSync(sourcePath, 'utf8');
const marker = 'var TRACE_ENGINE = null; /* __OFMP_TRACE_ENGINE__ */';
if (!code.includes(marker)) fail('index.js is missing the TRACE_ENGINE marker');
code = code.split(marker).join(engineLiteral);
if (code.includes('__OFMP_TRACE_ENGINE__')) fail('index.js still contains the TRACE_ENGINE marker');
const codeBytes = Buffer.byteLength(code, 'utf8');
if (codeBytes > MAX_MAIN_BYTES) fail('plugin entry is too large: ' + codeBytes + ' bytes');

const manifest = JSON.parse(fs.readFileSync(path.join(sourceDir, 'plugin.json'), 'utf8'));
const style = fs.readFileSync(path.join(sourceDir, 'style.css'), 'utf8');
const licenses = [
  'OFMP Image Trace plugin (ofmp.image.trace) contains only OFMP-authored code.',
  'It does not bundle third-party runtime libraries or WebAssembly modules.',
  ''
].join('\n');

function writeTarget(targetDir) {
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'index.js'), code, 'utf8');
  fs.writeFileSync(path.join(targetDir, 'style.css'), style, 'utf8');
  fs.writeFileSync(path.join(targetDir, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(targetDir, 'THIRD_PARTY_LICENSES.txt'), licenses, 'utf8');
}

writeTarget(pluginDir);
console.log('[build-image-trace-plugin] built ' + manifest.id + ' ' + manifest.version + ' (' + codeBytes + ' bytes entry)');
console.log('[build-image-trace-plugin] wrote ' + path.relative(repoRoot, pluginDir));
