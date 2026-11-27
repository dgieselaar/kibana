/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { runInNewContext } from 'vm';

import { escapeNonLatin1, hasNonLatin1 } from './escape_non_latin1';

/** Runs a CommonJS-style source in a new context and returns its exports as JSON. */
function run(code: string) {
  const sandbox = { module: { exports: {} as unknown } };
  runInNewContext(code, sandbox);
  return JSON.stringify(sandbox.module.exports);
}

function expectSameBehavior(code: string) {
  const result = escapeNonLatin1(code, 'script');
  expect(result).toBeDefined();
  expect(run(result!.code)).toBe(run(code));
  return result!;
}

describe('escapeNonLatin1', () => {
  it('returns undefined when every character is at or below U+00FF', () => {
    expect(escapeNonLatin1("module.exports = 'café © ½';", 'script')).toBeUndefined();
  });

  it('escapes comments, strings, templates, regular expressions, and identifiers', () => {
    const result = expectSameBehavior(
      [
        '// line comment — dash',
        '/** JSDoc … ellipsis */',
        'const s = \'single “quoted”\' + "double →";',
        'const t = `before … ${s.length} after ✓`;',
        "const r = [/[–—]/.test('—'), /🚀/.test('🚀'), /[🚀]/u.test('🚀'), /\\p{Emoji}/u.test('🚀')];",
        'const ключ = 1; const o = { ключ, 𐐀: 2 }; class A { #приват = 3; get() { return this.#приват; } }',
        'module.exports = { s, t, r, sum: o.ключ + o.𐐀 + new A().get() };',
      ].join('\n')
    );

    expect(result.unescaped).toBe(0);
    expect(hasNonLatin1(result.code)).toBe(false);
    expect(result.code).toMatchInlineSnapshot(`
      "// line comment \\\\u2014 dash
      /** JSDoc \\\\u2026 ellipsis */
      const s = 'single \\\\u201Cquoted\\\\u201D' + \\"double \\\\u2192\\";
      const t = \`before \\\\u2026 \${s.length} after \\\\u2713\`;
      const r = [/[\\\\u2013\\\\u2014]/.test('\\\\u2014'), /\\\\uD83D\\\\uDE80/.test('\\\\uD83D\\\\uDE80'), /[\\\\uD83D\\\\uDE80]/u.test('\\\\uD83D\\\\uDE80'), /\\\\p{Emoji}/u.test('\\\\uD83D\\\\uDE80')];
      const \\\\u{43A}\\\\u{43B}\\\\u{44E}\\\\u{447} = 1; const o = { \\\\u{43A}\\\\u{43B}\\\\u{44E}\\\\u{447}, \\\\u{10400}: 2 }; class A { #\\\\u{43F}\\\\u{440}\\\\u{438}\\\\u{432}\\\\u{430}\\\\u{442} = 3; get() { return this.#\\\\u{43F}\\\\u{440}\\\\u{438}\\\\u{432}\\\\u{430}\\\\u{442}; } }
      module.exports = { s, t, r, sum: o.\\\\u{43A}\\\\u{43B}\\\\u{44E}\\\\u{447} + o.\\\\u{10400} + new A().get() };"
    `);
  });

  it('replaces a backslash escape of a character together with the character', () => {
    const result = expectSameBehavior(
      "module.exports = ['\\—', /\\—/.test('—'), 'a\\\u2028b', `c\\\u2029d`, '\\\\—'];"
    );
    expect(hasNonLatin1(result.code)).toBe(false);
  });

  it('keeps characters in tagged templates, because the tag receives the raw strings', () => {
    const result = expectSameBehavior(
      'const tag = (strings) => strings.raw.join(); module.exports = [tag`raw ✓ ${1} →`, String.raw`→`];'
    );
    expect(result.unescaped).toBe(3);
    expect(result.code).toContain('tag`raw ✓ ${1} →`');
  });

  it('replaces whitespace between tokens and removes a leading byte order mark', () => {
    const result = expectSameBehavior(
      '\ufeffconst a\u2003=\u30001;\u2028const b = a\u00a0+ 1;\u2029module.exports = [a, b];'
    );
    expect(result.code).toBe('const a = 1;\nconst b = a\u00a0+ 1;\nmodule.exports = [a, b];');
  });

  it('parses modules', () => {
    const result = escapeNonLatin1("export const s = '—';\nimport x from 'y';", 'module');
    expect(result?.code).toBe("export const s = '\\u2014';\nimport x from 'y';");
  });

  it('parses decorators', () => {
    const result = escapeNonLatin1(
      "@decorate class A { @cache get name() { return '—'; } }",
      'module'
    );
    expect(result?.code).toBe("@decorate class A { @cache get name() { return '\\u2014'; } }");
  });

  it('throws when the source cannot be parsed', () => {
    expect(() => escapeNonLatin1("const s = '—'; const = ;", 'script')).toThrow(SyntaxError);
  });
});
