/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { parse } from '@babel/parser';

const ABOVE_LATIN1 = /[^\u0000-ÿ]/;

/**
 * `comment` covers line and block comments, `string` covers string literals and the text of
 * template literals, `regexp` covers regular expression literals, and `name` covers identifiers.
 */
type RegionKind = 'comment' | 'string' | 'regexp' | 'name';
type Region = [start: number, end: number, kind: RegionKind];
type Range = [start: number, end: number];

export type JavaScriptSourceType = 'script' | 'module' | 'unambiguous';

export interface EscapeNonLatin1Result {
  /** The source with characters above U+00FF replaced. */
  code: string;
  /**
   * The number of characters above U+00FF left unchanged, because they are in a tagged template
   * or in another position where an escape sequence would change the program.
   */
  unescaped: number;
}

/** Returns true when `code` contains a UTF-16 code unit above U+00FF. */
export function hasNonLatin1(code: string) {
  return ABOVE_LATIN1.test(code);
}

/**
 * Rewrites a JavaScript source so characters above U+00FF in comments, string literals, untagged
 * template literals, regular expression literals, and identifiers are written as `\u` escape
 * sequences. Whitespace above U+00FF between tokens is replaced with a space, or with a line feed
 * for U+2028 and U+2029, and a leading byte order mark is removed.
 *
 * V8 stores a module source as a one-byte string when every character is at or below U+00FF, and
 * as a two-byte string otherwise. The source stays in memory for as long as the module is loaded.
 *
 * Returns `undefined` when the source has no character above U+00FF. Throws when `@babel/parser`
 * cannot parse the source.
 */
export function escapeNonLatin1(
  code: string,
  sourceType: JavaScriptSourceType
): EscapeNonLatin1Result | undefined {
  if (!hasNonLatin1(code)) {
    return undefined;
  }

  const ast = parse(code, {
    sourceType,
    tokens: true,
    errorRecovery: false,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    allowImportExportEverywhere: true,
    allowNewTargetOutsideFunction: true,
    allowSuperOutsideMethod: true,
    allowUndeclaredExports: true,
    // Some packages ship untranspiled sources that use decorators.
    plugins: ['decorators'],
  });

  const regions: Region[] = [];
  for (const token of ast.tokens ?? []) {
    const kind = getRegionKind(token);
    if (kind) {
      regions.push([token.start, token.end, kind]);
    }
  }
  regions.sort((a, b) => a[0] - b[0]);
  const taggedTemplates = code.includes('`') ? findTaggedTemplates(ast.program) : [];

  const parts: string[] = [];
  let copiedUpTo = 0;
  let unescaped = 0;

  for (let i = 0; i < code.length; i++) {
    const unit = code.charCodeAt(i);
    if (unit <= 0xff) {
      continue;
    }

    const width = isSurrogatePair(code, i) ? 2 : 1;
    const region = findRange(regions, i);
    let replaceFrom = i;
    let replacement: string | undefined;

    if (region === undefined) {
      replacement = replaceWhitespace(unit, i);
    } else if (findRange(taggedTemplates, i) === undefined) {
      const kind = region[2];
      if (kind === 'name') {
        replacement = `\\u{${code.codePointAt(i)!.toString(16).toUpperCase()}}`;
      } else if ((kind === 'string' || kind === 'regexp') && isEscaped(code, i, region[0])) {
        // `\X` stands for `X`, so the backslash is replaced together with the character. A
        // backslash before U+2028 or U+2029 continues a string on the next line.
        replaceFrom = i - 1;
        replacement = unit === 0x2028 || unit === 0x2029 ? '\\\n' : escapeUnits(code, i, width);
      } else {
        replacement = escapeUnits(code, i, width);
      }
    }

    if (replacement === undefined) {
      unescaped++;
    } else {
      parts.push(code.slice(copiedUpTo, replaceFrom), replacement);
      copiedUpTo = i + width;
    }
    i += width - 1;
  }

  parts.push(code.slice(copiedUpTo));
  return { code: parts.join(''), unescaped };
}

function getRegionKind(token: { type: string | { label: string } }): RegionKind | undefined {
  const label = typeof token.type === 'string' ? token.type : token.type.label;
  switch (label) {
    case 'CommentLine':
    case 'CommentBlock':
      return 'comment';
    case 'string':
    case 'template':
      return 'string';
    case 'regexp':
      return 'regexp';
    case 'name':
      return 'name';
    default:
      return undefined;
  }
}

/**
 * Returns the source ranges of the quasis of tagged templates. Escaping a character there would
 * change the raw strings that the tag function receives.
 */
function findTaggedTemplates(program: object): Range[] {
  const ranges: Range[] = [];
  // The walk uses a stack because minified code can nest expressions deeper than the call stack.
  const stack: unknown[] = [program];
  while (stack.length > 0) {
    const value = stack.pop();
    if (Array.isArray(value)) {
      stack.push(...value);
    } else if (value !== null && typeof value === 'object') {
      const node = value as Record<string, unknown>;
      if (node.type === 'TaggedTemplateExpression') {
        const quasi = node.quasi as { start: number; end: number };
        ranges.push([quasi.start, quasi.end]);
      }
      for (const key of Object.keys(node)) {
        if (key !== 'loc' && key !== 'extra' && !key.endsWith('Comments')) {
          const child = node[key];
          if (child !== null && typeof child === 'object') {
            stack.push(child);
          }
        }
      }
    }
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

/** Returns the range that contains `position`. `ranges` must be sorted and must not overlap. */
function findRange<T extends Range | Region>(ranges: T[], position: number): T | undefined {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const range = ranges[middle];
    if (position < range[0]) {
      high = middle - 1;
    } else if (position >= range[1]) {
      low = middle + 1;
    } else {
      return range;
    }
  }
  return undefined;
}

function isSurrogatePair(code: string, i: number) {
  const unit = code.charCodeAt(i);
  if (unit < 0xd800 || unit > 0xdbff || i + 1 >= code.length) {
    return false;
  }
  const next = code.charCodeAt(i + 1);
  return next >= 0xdc00 && next <= 0xdfff;
}

/** Returns true when an odd number of backslashes inside the token precedes `position`. */
function isEscaped(code: string, position: number, tokenStart: number) {
  let backslashes = 0;
  for (let i = position - 1; i >= tokenStart && code.charCodeAt(i) === 0x5c; i--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

/**
 * Writes each UTF-16 code unit as `\uXXXX`. A surrogate pair written this way stands for the same
 * code point in strings, templates, and regular expressions with or without the `u` flag.
 */
function escapeUnits(code: string, i: number, width: number) {
  let escaped = '';
  for (let j = i; j < i + width; j++) {
    escaped += `\\u${code.charCodeAt(j).toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return escaped;
}

/** Returns the replacement for whitespace above U+00FF outside tokens, or undefined. */
function replaceWhitespace(unit: number, position: number) {
  if (unit === 0xfeff && position === 0) {
    return '';
  }
  if (unit === 0x2028 || unit === 0x2029) {
    return '\n';
  }
  if (
    unit === 0xfeff ||
    unit === 0x1680 ||
    (unit >= 0x2000 && unit <= 0x200a) ||
    unit === 0x202f ||
    unit === 0x205f ||
    unit === 0x3000
  ) {
    return ' ';
  }
  return undefined;
}
