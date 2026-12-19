import { describe, expect, it } from 'vitest';
import { branchName, findForbidden, globToRegExp, mentionsPath, slugify } from '../src/scope.js';

describe('findForbidden', () => {
  const patterns = ['.env', '.env.*', '**/*.pem', 'infra/secrets/**'];

  it('matches file-name patterns in any directory', () => {
    expect(findForbidden(['.env', 'api/.env', 'api/.env.production'], patterns)).toEqual([
      '.env',
      'api/.env',
      'api/.env.production',
    ]);
  });

  it('matches path patterns, including the root level for "**/"', () => {
    expect(findForbidden(['key.pem', 'certs/deep/key.pem', 'infra/secrets/a/b.json'], patterns)).toEqual([
      'key.pem',
      'certs/deep/key.pem',
      'infra/secrets/a/b.json',
    ]);
  });

  it('lets ordinary files through', () => {
    expect(findForbidden(['src/env.ts', 'docs/.envrc.md', 'infra/main.tf', 'README.md'], patterns)).toEqual([]);
  });
});

describe('findForbidden — ignoreCase', () => {
  it('catches other spellings only when asked', () => {
    expect(findForbidden(['readme.md', 'docs/License', '.ENV'], ['README*', 'LICENSE*', '.env'])).toEqual([]);
    expect(findForbidden(['readme.md', 'docs/License', '.ENV'], ['README*', 'LICENSE*', '.env'], { ignoreCase: true })).toEqual([
      'readme.md',
      'docs/License',
      '.ENV',
    ]);
  });
});

describe('mentionsPath', () => {
  it('matches a path as a whole, with the punctuation around it in prose', () => {
    for (const text of ['Removido src/a.ts.', 'removi `src/a.ts`, que', '- src/a.ts: sem uso', '(src/a.ts)']) {
      expect(mentionsPath(text, 'src/a.ts'), text).toBe(true);
    }
    for (const text of ['src/a.tsx', 'lib/src/a.ts', 'src/a.ts/b', 'src/a.ts-old']) {
      expect(mentionsPath(text, 'src/a.ts'), text).toBe(false);
    }
    expect(mentionsPath('removido data.ts', 'a.ts')).toBe(false);
    expect(mentionsPath('a+b(1).txt saiu', 'a+b(1).txt')).toBe(true);
  });

  it('takes glob and regexp characters in a path literally, and fast', () => {
    expect(mentionsPath('removido *star.ts', '*star.ts')).toBe(true);
    expect(mentionsPath('removido b.ts', 'a?b.ts')).toBe(false);
    expect(mentionsPath('removido a?b.ts', 'a?b.ts')).toBe(true);
    expect(mentionsPath('removido [x].ts', '[x].ts')).toBe(true);
    const started = Date.now();
    expect(mentionsPath('a'.repeat(5_000), `${'a*'.repeat(40)}c`)).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('accepts a leading ./ and a name in another Unicode normal form', () => {
    expect(mentionsPath('removi ./src/a.ts', 'src/a.ts')).toBe(true);
    expect(mentionsPath('removi src/exportação.mjs', 'src/exporta\u0063\u0327\u0061\u0303o.mjs')).toBe(true);
  });
});

describe('globToRegExp', () => {
  it('keeps "*" inside one segment', () => {
    expect(globToRegExp('src/*.ts').test('src/a.ts')).toBe(true);
    expect(globToRegExp('src/*.ts').test('src/deep/a.ts')).toBe(false);
  });

  it('escapes regexp characters', () => {
    expect(globToRegExp('a+b(1).txt').test('a+b(1).txt')).toBe(true);
    expect(globToRegExp('a.txt').test('abtxt')).toBe(false);
  });
});

describe('slugify / branchName', () => {
  it('removes accents and punctuation', () => {
    expect(slugify('Exportação em PDF: relatório (v2)!')).toBe('exportacao-em-pdf-relatorio-v2');
  });

  it('limits length without a trailing dash', () => {
    expect(slugify('a'.repeat(39) + ' bcd')).toBe('a'.repeat(39));
  });

  it('falls back when nothing is left', () => {
    expect(slugify('!!!')).toBe('request');
  });

  it('builds the agent branch name', () => {
    expect(branchName('agent/', 'REQ-7', 'Filtro por período')).toBe('agent/REQ-7-filtro-por-periodo');
  });
});
