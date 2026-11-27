/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import Path from 'path';
import Fsp from 'fs/promises';
import { availableParallelism } from 'os';

import { globby } from 'globby';
import { asyncForEachWithLimit } from '@kbn/std';
import type { ToolingLog } from '@kbn/tooling-log';

import type { JavaScriptSourceType, Task } from '../lib';
import { escapeNonLatin1, hasNonLatin1 } from '../lib';

const MAX_LISTED_FILES = 20;

export interface EscapeNonLatin1Summary {
  /** The number of JavaScript files read. */
  scanned: number;
  /** Paths, relative to the root, of the files that were rewritten. */
  rewritten: string[];
  /** Paths of files that still contain characters above U+00FF, in tagged templates. */
  partial: string[];
  /** Paths of files left unchanged because they could not be parsed. */
  failed: string[];
}

function getSourceType(path: string): JavaScriptSourceType {
  switch (Path.extname(path)) {
    case '.mjs':
      return 'module';
    case '.cjs':
      return 'script';
    default:
      return 'unambiguous';
  }
}

/**
 * Rewrites the server-side JavaScript files under `root`, including `node_modules`, so V8 stores
 * their sources as one-byte strings (see `escapeNonLatin1`). Files under `target/public` and files
 * with a precompressed `.br` or `.gz` copy are browser assets and are left unchanged.
 */
export async function escapeNonLatin1InServerSources(
  root: string
): Promise<EscapeNonLatin1Summary> {
  const globOptions = {
    cwd: root,
    absolute: true,
    dot: true,
    onlyFiles: true,
    followSymbolicLinks: false,
    ignore: ['**/target/public/**'],
  };
  const [files, precompressed] = await Promise.all([
    globby(['**/*.{js,cjs,mjs}'], globOptions),
    globby(['**/*.{js,cjs,mjs}.{br,gz}'], globOptions),
  ]);
  const browserAssets = new Set(
    precompressed.map((path) => path.slice(0, -Path.extname(path).length))
  );

  const summary: EscapeNonLatin1Summary = { scanned: 0, rewritten: [], partial: [], failed: [] };
  await asyncForEachWithLimit(files, availableParallelism(), async (path) => {
    if (browserAssets.has(path)) {
      return;
    }

    summary.scanned++;
    const code = await Fsp.readFile(path, 'utf8');
    if (!hasNonLatin1(code)) {
      return;
    }

    const relative = Path.relative(root, path);
    let result;
    try {
      result = escapeNonLatin1(code, getSourceType(path));
    } catch {
      summary.failed.push(relative);
      return;
    }
    if (result === undefined) {
      return;
    }
    if (result.unescaped > 0) {
      summary.partial.push(relative);
    }
    if (result.code === code) {
      return;
    }

    // Files installed by pnpm are hard links into its store, so the rewritten source is written to
    // a new file that replaces the link instead of being written through it.
    const { mode } = await Fsp.stat(path);
    const temporary = `${path}.escape-non-latin1.tmp`;
    await Fsp.writeFile(temporary, result.code);
    await Fsp.chmod(temporary, mode);
    await Fsp.rename(temporary, path);

    summary.rewritten.push(relative);
  });

  summary.rewritten.sort();
  summary.partial.sort();
  summary.failed.sort();
  return summary;
}

function logPaths(log: ToolingLog, paths: string[]) {
  for (const path of paths.slice(0, MAX_LISTED_FILES)) {
    log.write(`  - ${path}`);
  }
  if (paths.length > MAX_LISTED_FILES) {
    log.write(`  ... and ${paths.length - MAX_LISTED_FILES} more`);
  }
}

export const EscapeNonLatin1InServerSources: Task = {
  description: 'Escaping characters above U+00FF in server JavaScript',

  async run(config, log, build) {
    const summary = await escapeNonLatin1InServerSources(build.resolvePath());
    log.info(
      `Rewrote ${summary.rewritten.length} JavaScript files with characters above U+00FF (${summary.scanned} files scanned)`
    );
    if (summary.partial.length > 0) {
      log.info(
        `${summary.partial.length} files keep characters above U+00FF in tagged templates and are still stored as two-byte strings:`
      );
      logPaths(log, summary.partial);
    }
    if (summary.failed.length > 0) {
      log.warning(
        `${summary.failed.length} files contain characters above U+00FF but could not be parsed, so they were left unchanged:`
      );
      logPaths(log, summary.failed);
    }
  },
};
