/**
 * Builds the self-contained 2D dashboard.
 *   node dashboard/build.mjs   (or: npm run build)
 *
 * Compiles src/app.jsx (JSX -> classic React.createElement) and inlines React,
 * ReactDOM, and the compiled app into src/index.template.html, writing the
 * result to ../index.html (the file the CDK ships to CloudFront). Fully
 * self-contained output: zero external requests, works on any network.
 */
import { transformFileSync } from '@babel/core';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const r = (p) => readFileSync(join(here, p), 'utf8');

const app = transformFileSync(join(here, 'src/app.jsx'), {
  babelrc: false,
  configFile: false,
  presets: [['@babel/preset-react', { runtime: 'classic', development: false }]],
}).code;

const react = r('vendor/react.js');
const reactDom = r('vendor/react-dom.js');
const template = r('src/index.template.html');

const tag = (code) => '<scr' + 'ipt>\n' + code + '\n</scr' + 'ipt>';
const out = template.replace('<!--APP-INJECT-->', tag(react) + '\n  ' + tag(reactDom) + '\n  ' + tag(app));

const dest = join(here, '../index.html');
writeFileSync(dest, out);
console.log(`built ${dest} (${out.length} bytes)`);
