import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  applyFrontMatterEdits,
  buildFrontMatter,
  getPostStatus,
  parseFrontMatter,
} from '../../../src/shared/frontMatter.js';

const fixtureDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../fixtures/front-matter',
);
const articleSrc = readFileSync(path.join(fixtureDir, 'secondbrain-article.md'), 'utf8');
const journalSrc = readFileSync(path.join(fixtureDir, 'secondbrain-journal-entry.md'), 'utf8');

const articleBody = [
  '',
  '## Introduction',
  '',
  'Dynamic modules keep the kernel extensible.',
  '',
  '---',
  '',
  'The module loader keeps a reference count per loaded module. Unloading a module',
  'that is still referenced is refused, which is why module teardown order',
  'matters in composite drivers.',
  '',
  '```c',
  'int refcount_inc(struct module *module) {',
  '  return refcount_inc_not_zero(&module->refcnt);',
  '}',
  '```',
  '',
].join('\n');

const journalBody = [
  '',
  '## Notes',
  '',
  '- New USB-C port soldered in',
  '- Recovery image verified booting',
  '- Next: test the replacement hinge springs',
  '',
].join('\n');

describe('parseFrontMatter: SecondBrain article fixture', () => {
  it('parses typed fields in source order, including an Eleventy field', () => {
    const post = parseFrontMatter(articleSrc);
    expect(post.hasFrontMatter).toBe(true);
    expect(post.fields.map((f) => f.key)).toEqual([
      'title',
      'description',
      'date',
      'tags',
      'eleventyExcludeFromCollections',
    ]);
    const byKey = new Map(post.fields.map((f) => [f.key, f]));
    expect(byKey.get('title')?.value).toBe('Understanding the Linux Kernel Module Lifecycle');
    expect(byKey.get('description')?.value).toBe(
      'How modules are loaded, referenced, and unloaded at runtime.',
    );
    expect(byKey.get('date')?.value).toBe('2026-07-14');
    expect(byKey.get('tags')?.value).toEqual(['linux', 'kernel']);
    expect(byKey.get('eleventyExcludeFromCollections')?.value).toBe(true);
  });

  it('preserves the body exactly, including a --- horizontal rule and a code fence', () => {
    const post = parseFrontMatter(articleSrc);
    expect(post.body).toBe(articleBody);
    expect(post.body).toContain('\n---\n');
  });

  it('treats an absent draft field as published', () => {
    expect(getPostStatus(parseFrontMatter(articleSrc))).toBe('published');
  });

  it('re-emits an unedited document byte-for-byte', () => {
    const post = parseFrontMatter(articleSrc);
    expect(applyFrontMatterEdits(post, {})).toBe(articleSrc);
  });

  it('edits known fields without discarding Eleventy metadata or altering the body', () => {
    const post = parseFrontMatter(articleSrc);
    const edited = applyFrontMatterEdits(post, {
      title: 'New Title',
      tags: ['linux', 'drivers'],
      status: 'draft',
    });
    expect(edited).toBe(
      [
        '---',
        'title: "New Title"',
        'description: How modules are loaded, referenced, and unloaded at runtime.',
        'date: 2026-07-14',
        'tags: ["linux", "drivers"]',
        'eleventyExcludeFromCollections: true',
        'draft: true',
        '---',
      ].join('\n') + '\n' + articleBody,
    );

    const reparsed = parseFrontMatter(edited);
    const byKey = new Map(reparsed.fields.map((f) => [f.key, f]));
    expect(byKey.get('title')?.value).toBe('New Title');
    expect(byKey.get('tags')?.value).toEqual(['linux', 'drivers']);
    expect(getPostStatus(reparsed)).toBe('draft');
    expect(byKey.get('description')?.rawLines).toEqual([
      'description: How modules are loaded, referenced, and unloaded at runtime.',
    ]);
    expect(byKey.get('date')?.value).toBe('2026-07-14');
    expect(byKey.get('eleventyExcludeFromCollections')?.value).toBe(true);
    expect(reparsed.body).toBe(articleBody);
  });
});

describe('parseFrontMatter: SecondBrain journal fixture', () => {
  it('keeps the full ISO-8601 date as a plain string and the unquoted title verbatim', () => {
    const post = parseFrontMatter(journalSrc);
    const byKey = new Map(post.fields.map((f) => [f.key, f]));
    expect(byKey.get('date')?.value).toBe('2026-11-28T09:30:00.000Z');
    expect(byKey.get('title')?.rawLines).toEqual(['title: 2026-11-28 — Weekend hardware session']);
    expect(getPostStatus(post)).toBe('published');
  });

  it('editing description leaves the date format and body untouched', () => {
    const post = parseFrontMatter(journalSrc);
    const edited = applyFrontMatterEdits(post, { description: 'Updated notes.' });
    expect(edited).toBe(
      [
        '---',
        'title: 2026-11-28 — Weekend hardware session',
        'description: "Updated notes."',
        'date: 2026-11-28T09:30:00.000Z',
        'tags: [journal, hardware]',
        '---',
      ].join('\n') + '\n' + journalBody,
    );
    const reparsed = parseFrontMatter(edited);
    const byKey = new Map(reparsed.fields.map((f) => [f.key, f]));
    expect(byKey.get('date')?.value).toBe('2026-11-28T09:30:00.000Z');
    expect(byKey.get('description')?.value).toBe('Updated notes.');
    expect(reparsed.body).toBe(journalBody);
  });
});

describe('parse → build → parse round trip', () => {
  it('round-trips canonical built front matter', () => {
    const built = buildFrontMatter({
      title: 'Round Trip',
      description: 'A description.',
      date: '2026-01-15',
      tags: ['alpha', 'beta'],
    });
    const post = parseFrontMatter(built);
    const byKey = new Map(post.fields.map((f) => [f.key, f]));
    expect(byKey.get('title')?.value).toBe('Round Trip');
    expect(byKey.get('description')?.value).toBe('A description.');
    expect(byKey.get('date')?.value).toBe('2026-01-15');
    expect(byKey.get('tags')?.value).toEqual(['alpha', 'beta']);
    expect(post.body).toBe('');
    expect(getPostStatus(post)).toBe('published');
  });

  it('serializes draft status and parses it back as a draft', () => {
    const built = buildFrontMatter({ title: 'T', date: '2026-01-01', status: 'draft' });
    expect(built).toContain('draft: true');
    expect(getPostStatus(parseFrontMatter(built))).toBe('draft');
  });

  it('omits the draft field for published status', () => {
    const built = buildFrontMatter({ title: 'T', date: '2026-01-01', status: 'published' });
    expect(built).not.toContain('draft:');
    expect(getPostStatus(parseFrontMatter(built))).toBe('published');
  });

  it('rejects an invalid status on build', () => {
    expect(() =>
      buildFrontMatter({ title: 'T', date: '2026-01-01', status: 'archived' as never }),
    ).toThrow(/status must be/);
  });
});

describe('status convention', () => {
  const parseStatus = (fm: string) => getPostStatus(parseFrontMatter(`${fm}\n---\nbody`));

  it('draft: true is a draft', () => {
    expect(parseStatus('---\ndraft: true')).toBe('draft');
  });

  it('draft: false is published', () => {
    expect(parseStatus('---\ndraft: false')).toBe('published');
  });

  it('an absent draft field is published', () => {
    expect(parseStatus('---\ntitle: X')).toBe('published');
  });

  it('a non-boolean draft value (string, number) is published', () => {
    expect(parseStatus('---\ndraft: "true"')).toBe('published');
    expect(parseStatus('---\ndraft: 1')).toBe('published');
  });

  it('edits flip the status correctly in both directions', () => {
    const draft = parseFrontMatter('---\ntitle: T\ndraft: true\n---\nb');
    const published = applyFrontMatterEdits(draft, { status: 'published' });
    expect(published).toBe('---\ntitle: T\n---\nb');
    expect(getPostStatus(parseFrontMatter(published))).toBe('published');

    const back = applyFrontMatterEdits(parseFrontMatter(published), { status: 'draft' });
    expect(back).toBe('---\ntitle: T\ndraft: true\n---\nb');
    expect(getPostStatus(parseFrontMatter(back))).toBe('draft');
  });
});

describe('preservation of unrelated content', () => {
  it('re-emits unedited docs byte-for-byte, keeping comments and blank lines in the block', () => {
    const doc = [
      '---',
      'title: My Post',
      'date: 2024-02-29',
      'eleventyCustom: nix.liquid',
      '# a comment',
      '',
      '---',
      'body here',
    ].join('\n');
    const post = parseFrontMatter(doc);
    expect(applyFrontMatterEdits(post, {})).toBe(doc);
  });

  it('preserves a nested Eleventy mapping verbatim when editing a known field', () => {
    const doc = [
      '---',
      'title: A',
      'eleventy:',
      '  layout: default.liquid',
      '  eleventyComputed:',
      '    layout: computed.liquid',
      '---',
      'body',
    ].join('\n');
    const post = parseFrontMatter(doc);
    expect(post.fields.find((f) => f.key === 'eleventy')?.value).toBeNull();
    const edited = applyFrontMatterEdits(post, { title: 'B' });
    expect(edited).toBe(
      [
        '---',
        'title: "B"',
        'eleventy:',
        '  layout: default.liquid',
        '  eleventyComputed:',
        '    layout: computed.liquid',
        '---',
        'body',
      ].join('\n'),
    );
  });

  it('preserves a block-scalar field verbatim until it is itself edited', () => {
    const doc = ['---', 'title: A', 'description: |', '  first', '  second', '---', 'body'].join('\n');
    const post = parseFrontMatter(doc);
    expect(post.fields.find((f) => f.key === 'description')?.value).toBe('first\nsecond\n');
    expect(applyFrontMatterEdits(post, {})).toBe(doc);
    const edited = applyFrontMatterEdits(post, { description: 'New text' });
    const reparsed = parseFrontMatter(edited);
    expect(reparsed.fields.find((f) => f.key === 'description')?.value).toBe('New text');
    expect(edited).toContain('description: "New text"');
  });

  it('parses CRLF documents, preserves the CRLF body exactly, and re-emits', () => {
    const crlf = '---\r\ntitle: X\r\ndate: 2026-01-01\r\n---\r\nline one\r\nline two';
    const post = parseFrontMatter(crlf);
    expect(post.body).toBe('line one\r\nline two');
    expect(post.fields.find((f) => f.key === 'date')?.value).toBe('2026-01-01');
    const edited = applyFrontMatterEdits(post, { title: 'Y' });
    const reparsed = parseFrontMatter(edited);
    expect(reparsed.fields.find((f) => f.key === 'title')?.value).toBe('Y');
    expect(reparsed.body).toBe('line one\r\nline two');
  });
});

describe('malformed input is rejected', () => {
  const cases: [string, string][] = [
    ['unterminated block', '---\ntitle: X\nbody'],
    ['missing space after colon', '---\ntitle:X\n---\n'],
    ['duplicated key', '---\ntitle: A\ntitle: B\n---\n'],
    ['top-level bare scalar', '---\njust text\n---\n'],
    ['top-level sequence', '---\n- item\n---\n'],
    ['custom tag value', '---\nmeta: !Custom value\n---\n'],
    ['nested flow sequence', '---\ntags: [a, [b]]\n---\n'],
    ['unterminated double quote', '---\ntitle: "abc\n---\n'],
    ['unsupported escape', '---\ntitle: "a\\q"\n---\n'],
    ['hex escape', '---\ntitle: "a\\x41"\n---\n'],
    ['plain scalar with embedded mapping', '---\ntitle: a: b\n---\n'],
    ['tab in front-matter value', '---\ntitle:\tX\n---\n'],
    ['quoted key', '---\n"title": X\n---\n'],
    ['bad block-scalar indicator', '---\ndescription: |x\n---\n'],
    ['orphan indented line after inline scalar', '---\ntitle: x\n  weird\n---\n'],
    ['inconsistent block-sequence indentation', '---\ntags:\n  - a\n   - b\n---\n'],
    ['unterminated single quote', "---\ntitle: 'abc\n---\n"],
    ['content after closing quote', '---\ntitle: "abc"def\n---\n'],
  ];

  it.each(cases)('rejects %s', (_label, doc) => {
    expect(() => parseFrontMatter(doc)).toThrow(/parseFrontMatter/);
  });
});

describe('unsafe control characters are rejected', () => {
  it('rejects NUL, ESC, DEL, C1, and BOM in front matter and body', () => {
    const bad = [
      `---\ntitle: a\x00b\n---\n`,
      `---\ntitle: X\n---\na\x00b`,
      `---\ntitle: X\n---\na\x1bb`,
      `---\ntitle: a\x7fb\n---\n`,
      `---\ntitle: X\n---\na\x85b`,
      `\uFEFF---\ntitle: X\n---\n`,
    ];
    for (const doc of bad) {
      expect(() => parseFrontMatter(doc)).toThrow(/unsafe control character/);
    }
  });

  it('rejects tabs in front-matter values but allows them in the body', () => {
    expect(() => parseFrontMatter('---\ntitle: a\tb\n---\n')).toThrow(/unsafe control character/);
    const ok = parseFrontMatter('---\ntitle: X\n---\n\tcode line\n');
    expect(ok.body).toBe('\tcode line\n');
  });

  it('accepts escaped \\n, \\t, and \\r inside quoted values', () => {
    const post = parseFrontMatter('---\ntitle: "a\\n\\t\\rb"\n---\n');
    expect(post.fields.find((f) => f.key === 'title')?.value).toBe('a\n\t\rb');
  });
});

describe('traversal-related values stay inert strings', () => {
  it('keeps path-like plain values verbatim and untouched through edits', () => {
    const doc = ['---', 'image: ../../etc/passwd', 'title: T', '---', 'b'].join('\n');
    const post = parseFrontMatter(doc);
    expect(post.fields.find((f) => f.key === 'image')?.value).toBe('../../etc/passwd');
    const edited = applyFrontMatterEdits(post, { title: 'U' });
    expect(edited).toContain('image: ../../etc/passwd');
    expect(parseFrontMatter(edited).fields.find((f) => f.key === 'image')?.value).toBe(
      '../../etc/passwd',
    );
  });

  it('keeps quoted and flow path-like values inert', () => {
    const quoted = parseFrontMatter('---\nimage: "../../x"\ntitle: T\n---\nb');
    expect(quoted.fields.find((f) => f.key === 'image')?.value).toBe('../../x');
    const flow = parseFrontMatter('---\ntags: [../../x, y]\ntitle: T\n---\nb');
    expect(flow.fields.find((f) => f.key === 'tags')?.value).toEqual(['../../x', 'y']);
  });

  it('does not treat --- inside a quoted value or in the body as a delimiter', () => {
    const quoted = parseFrontMatter('---\ntitle: "a --- b"\n---\nbody');
    expect(quoted.fields.find((f) => f.key === 'title')?.value).toBe('a --- b');
    expect(quoted.body).toBe('body');
    const hr = parseFrontMatter('---\ntitle: T\n---\n\n---\n\n');
    expect(hr.body).toBe('\n---\n\n');
  });
});

describe('documents without front matter and empty blocks', () => {
  it('parses plain documents as no front matter and preserves the whole body', () => {
    const doc = 'just a plain document\nwith body';
    const post = parseFrontMatter(doc);
    expect(post.hasFrontMatter).toBe(false);
    expect(post.fields).toEqual([]);
    expect(post.body).toBe(doc);
  });

  it('adds a front-matter block for edits on a plain document', () => {
    const post = parseFrontMatter('plain body\n');
    const edited = applyFrontMatterEdits(post, { title: 'T', status: 'draft' });
    expect(edited).toBe('---\ntitle: "T"\ndraft: true\n---\nplain body\n');
  });

  it('parses an empty front-matter block and accepts edits into it', () => {
    const post = parseFrontMatter('---\n---\nbody');
    expect(post.hasFrontMatter).toBe(true);
    expect(post.fields).toEqual([]);
    expect(post.body).toBe('body');
    const edited = applyFrontMatterEdits(post, { description: 'D' });
    expect(edited).toBe('---\ndescription: "D"\n---\nbody');
  });

  it('handles a document that ends exactly at the closing delimiter', () => {
    const post = parseFrontMatter('---\ntitle: X\n---');
    expect(post.body).toBe('');
  });
});

describe('value shapes', () => {
  it('types booleans and null scalars', () => {
    const post = parseFrontMatter('---\na: true\nb: false\nempty: null\nempty2: ~\n---\n');
    const byKey = new Map(post.fields.map((f) => [f.key, f]));
    expect(byKey.get('a')?.value).toBe(true);
    expect(byKey.get('b')?.value).toBe(false);
    expect(byKey.get('empty')?.value).toBeNull();
    expect(byKey.get('empty2')?.value).toBeNull();
  });

  it('parses flow sequences with quoted items and trailing comments', () => {
    const post = parseFrontMatter(`---\ntags: ["a b", 'c-d'] # see docs\n---\n`);
    expect(post.fields.find((f) => f.key === 'tags')?.value).toEqual(['a b', 'c-d']);
  });

  it('parses block sequences of scalars and treats complex items as opaque', () => {
    const simple = parseFrontMatter('---\ntags:\n  - linux\n  - kernel\n---\n');
    expect(simple.fields.find((f) => f.key === 'tags')?.value).toEqual(['linux', 'kernel']);
    const complex = parseFrontMatter('---\ntags:\n  - a\n    nested: 1\n  - b\n---\n');
    expect(complex.fields.find((f) => f.key === 'tags')?.value).toBeNull();
  });

  it('parses literal and folded block scalars with chomping', () => {
    const literal = parseFrontMatter('---\ndescription: |\n  line one\n  line two\n---\n');
    expect(literal.fields.find((f) => f.key === 'description')?.value).toBe('line one\nline two\n');
    const strip = parseFrontMatter('---\ndescription: |-\n  a\n  b\n---\n');
    expect(strip.fields.find((f) => f.key === 'description')?.value).toBe('a\nb');
    const folded = parseFrontMatter('---\ndescription: >\n  a\n  b\n---\n');
    expect(folded.fields.find((f) => f.key === 'description')?.value).toBe('a b\n');
    const foldedGap = parseFrontMatter('---\ndescription: >\n  a\n\n  b\n---\n');
    expect(foldedGap.fields.find((f) => f.key === 'description')?.value).toBe('a\nb\n');
    const deepIndent = parseFrontMatter('---\ndescription: |\n  a\n    b\n---\n');
    expect(deepIndent.fields.find((f) => f.key === 'description')?.value).toBe('a\n  b\n');
  });

  it('strips trailing comments from plain scalars and keeps # without leading space', () => {
    const commented = parseFrontMatter('---\ntitle: My Post # not a comment\n---\n');
    expect(commented.fields.find((f) => f.key === 'title')?.value).toBe('My Post');
    const hash = parseFrontMatter('---\ntitle: My#Post\n---\n');
    expect(hash.fields.find((f) => f.key === 'title')?.value).toBe('My#Post');
  });

  it('unescapes quoted values', () => {
    const single = parseFrontMatter("---\ntitle: 'it''s'\n---\n");
    expect(single.fields.find((f) => f.key === 'title')?.value).toBe("it's");
    const doubled = parseFrontMatter('---\ntitle: "a\\nb"\n---\n');
    expect(doubled.fields.find((f) => f.key === 'title')?.value).toBe('a\nb');
  });
});

describe('applyFrontMatterEdits validation and clearing', () => {
  const base = '---\ntitle: T\ndescription: D\ntags: [a]\n---\nb';

  it('rejects empty titles, empty tags, control characters, bad dates, and bad status', () => {
    const post = () => parseFrontMatter(base);
    expect(() => applyFrontMatterEdits(post(), { title: '  ' })).toThrow(/title/);
    expect(() => applyFrontMatterEdits(post(), { tags: ['ok', ''] })).toThrow(/tags\[1\]/);
    expect(() => applyFrontMatterEdits(post(), { title: 'a\x00b' })).toThrow(/control character/);
    expect(() => applyFrontMatterEdits(post(), { date: '2023-02-29' })).toThrow(/date/);
    expect(() => applyFrontMatterEdits(post(), { status: 'nope' as never })).toThrow(/status/);
  });

  it('accepts a valid leap-day date', () => {
    const edited = applyFrontMatterEdits(parseFrontMatter(base), { date: '2024-02-29' });
    expect(edited).toContain('date: 2024-02-29');
  });

  it('removes description and tags when cleared', () => {
    const edited = applyFrontMatterEdits(parseFrontMatter(base), { description: null, tags: [] });
    expect(edited).toBe('---\ntitle: T\n---\nb');
    const reparsed = parseFrontMatter(edited);
    expect(reparsed.fields.map((f) => f.key)).toEqual(['title']);
  });

  it('appends fields that were not present in the original block', () => {
    const edited = applyFrontMatterEdits(parseFrontMatter('---\ntitle: T\n---\nb'), {
      date: '2026-03-01',
      status: 'draft',
    });
    expect(edited).toBe('---\ntitle: T\ndate: 2026-03-01\ndraft: true\n---\nb');
  });
});
