#!/usr/bin/env node
// Single source of truth for diagrams (ADR-011).
//
// 1. Copies docs/diagrams/*.mmd into the marked blocks of docs/documento-tecnico.md
//    (<!-- diagram:<name>:start --> ... <!-- diagram:<name>:end -->).
// 2. Builds presentation/index.html from presentation/index.src.html:
//    inlines the diagrams and the Mermaid library, so the result is one offline file.
//
// Usage:
//   node tools/build-presentation.mjs [--mermaid <path/to/mermaid.min.js>]
//
// Mermaid library lookup order: --mermaid, $MERMAID_JS, node_modules/mermaid/dist/mermaid.min.js
// To get it once:  npm install --no-save mermaid@11

import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argPath = args.includes('--mermaid') ? args[args.indexOf('--mermaid') + 1] : null;
const mermaidPath = [argPath, process.env.MERMAID_JS, join(root, 'node_modules/mermaid/dist/mermaid.min.js')]
  .find(p => p && existsSync(p));
if (!mermaidPath) {
  console.error('Mermaid library not found. Run "npm install --no-save mermaid@11" or pass --mermaid <path>.');
  process.exit(1);
}

// 1. Diagrams
const diagramDir = join(root, 'docs', 'diagrams');
const diagrams = {};
for (const file of readdirSync(diagramDir).filter(f => f.endsWith('.mmd')).sort()) {
  diagrams[basename(file, '.mmd')] = readFileSync(join(diagramDir, file), 'utf8').replace(/\r\n/g, '\n').trimEnd();
}

// 2. Sync the technical document
const docPath = join(root, 'docs', 'documento-tecnico.md');
let doc = readFileSync(docPath, 'utf8');
for (const [name, src] of Object.entries(diagrams)) {
  const re = new RegExp(`(<!-- diagram:${name}:start -->\\r?\\n)[\\s\\S]*?(\\r?\\n<!-- diagram:${name}:end -->)`);
  if (re.test(doc)) {
    doc = doc.replace(re, (_, a, b) => `${a}\`\`\`mermaid\n${src}\n\`\`\`${b}`);
    console.log(`doc: synced ${name}`);
  } else {
    console.log(`doc: no markers for ${name} (skipped)`);
  }
}
writeFileSync(docPath, doc);

// 3. Build the presentation
const noScriptEnd = s => s.replace(/<\/script/gi, '<\\/script');
const srcPath = join(root, 'presentation', 'index.src.html');
let html = readFileSync(srcPath, 'utf8');
const lib = noScriptEnd(readFileSync(mermaidPath, 'utf8'));
if (!html.includes('<!--build:mermaid-->') || !html.includes('/*build:diagrams*/{}')) {
  console.error('Build markers not found in presentation/index.src.html');
  process.exit(1);
}
html = html
  .replace('<!-- SOURCE FILE. Edit this file, then run: node tools/build-presentation.mjs -->',
           '<!-- GENERATED FILE. Do not edit: change presentation/index.src.html and run node tools/build-presentation.mjs -->')
  .replace('<!--build:mermaid-->', () => `<script>${lib}</script>`)
  .replace('/*build:diagrams*/{}', () => noScriptEnd(JSON.stringify(diagrams, null, 1)));
const outPath = join(root, 'presentation', 'index.html');
writeFileSync(outPath, html);
console.log(`presentation: ${outPath} (${(Buffer.byteLength(html) / 1024 / 1024).toFixed(2)} MB, ${Object.keys(diagrams).length} diagrams)`);
