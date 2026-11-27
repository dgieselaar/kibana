/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import Fs from 'fs';
import Os from 'os';
import Path from 'path';

import { escapeNonLatin1InServerSources } from './escape_non_latin1_task';

const DASH = "module.exports = '—';\n";
const ESCAPED_DASH = "module.exports = '\\u2014';\n";

let root: string;
let store: string;

function write(relative: string, content: string, mode?: number) {
  const path = Path.join(root, relative);
  Fs.mkdirSync(Path.dirname(path), { recursive: true });
  Fs.writeFileSync(path, content);
  if (mode !== undefined) {
    Fs.chmodSync(path, mode);
  }
  return path;
}

function read(relative: string) {
  return Fs.readFileSync(Path.join(root, relative), 'utf8');
}

beforeEach(() => {
  const tmp = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'escape-non-latin1-'));
  root = Path.join(tmp, 'build');
  store = Path.join(tmp, 'store');
  Fs.mkdirSync(root);
  Fs.mkdirSync(store);
});

afterEach(() => {
  Fs.rmSync(Path.dirname(root), { recursive: true, force: true });
});

it('rewrites server sources and leaves browser assets, Latin1 files, and unparsable files unchanged', async () => {
  write('src/server.js', DASH);
  write('node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/index.mjs', "export const s = '—';\n");
  write('node_modules/tool/bin/tool.js', `#!/usr/bin/env node\n${DASH}`, 0o755);
  write('node_modules/tagged/index.cjs', 'module.exports = String.raw`→`;\n');
  write('node_modules/latin1/index.js', "module.exports = 'café';\n");
  write('node_modules/broken/index.js', "module.exports = '—' +;\n");
  write('target/public/bundles/kibana.bundle.js', DASH);
  write('node_modules/@kbn/ui-shared-deps-npm/shared_built_assets/dll.js', DASH);
  write('node_modules/@kbn/ui-shared-deps-npm/shared_built_assets/dll.js.br', 'compressed');

  const summary = await escapeNonLatin1InServerSources(root);

  expect(summary).toEqual({
    scanned: 6,
    rewritten: [
      'node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/index.mjs',
      'node_modules/tool/bin/tool.js',
      'src/server.js',
    ],
    partial: ['node_modules/tagged/index.cjs'],
    failed: ['node_modules/broken/index.js'],
  });
  expect(read('src/server.js')).toBe(ESCAPED_DASH);
  expect(read('node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/index.mjs')).toBe(
    "export const s = '\\u2014';\n"
  );
  expect(read('node_modules/tool/bin/tool.js')).toBe(`#!/usr/bin/env node\n${ESCAPED_DASH}`);
  expect(Fs.statSync(Path.join(root, 'node_modules/tool/bin/tool.js')).mode % 0o1000).toBe(0o755);
  expect(read('node_modules/broken/index.js')).toBe("module.exports = '—' +;\n");
  expect(read('target/public/bundles/kibana.bundle.js')).toBe(DASH);
  expect(read('node_modules/@kbn/ui-shared-deps-npm/shared_built_assets/dll.js')).toBe(DASH);
});

it('replaces a hard link without changing the linked file', async () => {
  const stored = Path.join(store, 'index.js');
  Fs.writeFileSync(stored, DASH);
  Fs.mkdirSync(Path.join(root, 'node_modules/pkg'), { recursive: true });
  Fs.linkSync(stored, Path.join(root, 'node_modules/pkg/index.js'));

  await escapeNonLatin1InServerSources(root);

  expect(read('node_modules/pkg/index.js')).toBe(ESCAPED_DASH);
  expect(Fs.readFileSync(stored, 'utf8')).toBe(DASH);
  expect(Fs.readdirSync(Path.join(root, 'node_modules/pkg'))).toEqual(['index.js']);
});
