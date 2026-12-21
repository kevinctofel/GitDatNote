/**
 * GitDatNote shared front-matter module (used by both web and server code).
 *
 * Serialization — `buildFrontMatter` emits canonical `title`, `description`,
 * `date`, `tags`, and an optional `draft: true` front-matter block. Values are
 * emitted as double-quoted, YAML-escaped strings (Unicode preserved), the
 * validated ISO date is emitted unquoted, empty optionals are omitted, and the
 * output is deterministic for a given metadata object.
 *
 * Parsing — `parseFrontMatter` splits a Markdown document into its leading
 * `---` YAML front-matter block (fields) and the exact remaining body. The
 * parser is deliberately purpose-built and strict instead of a general YAML
 * library:
 *
 *  - It never evaluates YAML tags, anchors, aliases, or custom tags — any of
 *    them in a value or a key is rejected as malformed. Nothing in the input
 *    is executed; there is no dynamic code path at all.
 *  - It rejects unsafe control characters: C0 (U+0000–U+001F) except LF/CR in
 *    the front-matter block (tab included), C0 except LF/CR/tab in the body,
 *    and all C1 characters (U+0080–U+009F, including NEL), both in the source
 *    and after unescaping quoted values. BOM (U+FEFF) is tolerated in the
 *    Markdown body — real-world posts (e.g. SecondBrain articles saved through
 *    other tools) carry embedded BOM characters, and the body must round-trip
 *    byte-for-byte — but is still rejected in the front-matter block, where it
 *    is an encoding artifact that would break the YAML block.
 *  - It preserves every field's exact raw source lines, so `applyFrontMatterEdits`
 *    can re-emit fields the editor did not touch byte-for-byte — including
 *    Eleventy metadata, unquoted dates, comment lines, and block scalars.
 *  - Field values are typed conservatively: strings, booleans, string arrays
 *    (flow or block sequences of scalars), or `null` (absent/empty value,
 *    nested mappings, and complex/nested structures). `null` values are
 *    re-emitted from their raw source and never edited through the API.
 *
 * Status convention (design A-03): a boolean `draft: true` marks a draft; an
 * absent `draft` field or a boolean `false` means published; any other value
 * is invalid. `getPostStatus` implements this strictly (invalid values
 * throw); `buildFrontMatter` and `applyFrontMatterEdits` serialize it (draft
 * emits `draft: true`, published omits the field).
 *
 * Platform independence: no Node or DOM APIs, no YAML library, no network.
 */

export type PostStatus = 'draft' | 'published';

export interface FrontMatterMeta {
  title: string;
  description?: string;
  date: string;
  tags?: string[];
  status?: PostStatus;
}

/** Typed value of a parsed front-matter field. */
export type FrontMatterValue = string | boolean | string[] | null;

/** One parsed front-matter field, with its exact source lines for re-emission. */
export interface FrontMatterField {
  key: string;
  /** The field's exact source lines (key line plus any continuation lines). */
  rawLines: string[];
  /** Typed value; `null` for empty/complex values (edit only via rawLines). */
  value: FrontMatterValue;
}

/** Result of parsing a Markdown document. */
export interface ParsedPost {
  hasFrontMatter: boolean;
  /**
   * True when the document started with a BOM (U+FEFF) before the
   * front-matter delimiter. The prefix is preserved on re-serialization so a
   * metadata-only save round-trips the file byte-for-byte.
   */
  hasLeadingBom: boolean;
  fields: FrontMatterField[];
  /** The block's exact source lines in order (empty when there is no front matter). */
  blockLines: string[];
  /** The document after the closing `---` delimiter, byte-for-byte. */
  body: string;
}

/**
 * Edits applied by `applyFrontMatterEdits`. `null` clears a field
 * (description/tags: removed from the document; status: published).
 */
export interface FrontMatterEdits {
  title?: string;
  description?: string | null;
  date?: string;
  tags?: string[] | null;
  status?: PostStatus;
}

/** Internal: one known field being (re)serialized during an edit pass. */
type FrontMatterFieldEdit = {
  key: 'title' | 'description' | 'date' | 'tags' | 'draft';
  line: string | null;
};

/**
 * Build a `---`-delimited front-matter block with canonical field order
 * (title, description, date, tags, draft).
 *
 * `title`, `description`, and tag values are emitted as double-quoted
 * strings with YAML escapes; `date` is emitted unquoted after validation.
 * Empty optional fields are omitted. `status: 'draft'` appends `draft: true`;
 * `status: 'published'` (or an absent status) omits the field.
 *
 * @throws Error if `date` is not a valid ISO-8601 date string, if `title` is
 *   empty, if a tag is empty, if a string value contains a control character
 *   (C0 except tab/LF/CR, DEL, or C1) or a BOM, or if `status` is not
 *   `'draft'` / `'published'`.
 */
export function buildFrontMatter(meta: FrontMatterMeta): string {
  if (typeof meta !== 'object' || meta === null) {
    throw new Error('buildFrontMatter: expected a metadata object');
  }
  if (meta.status !== undefined && meta.status !== 'draft' && meta.status !== 'published') {
    throw new Error("buildFrontMatter: status must be 'draft' or 'published'");
  }
  assertNonEmpty(meta.title, 'title');
  assertNoUnsafeControlChars(meta.title, 'title');
  if (meta.description !== undefined) assertNoUnsafeControlChars(meta.description, 'description');
  if (meta.tags) {
    meta.tags.forEach((tag, i) => {
      if (typeof tag !== 'string' || tag.trim() === '') {
        throw new Error(`buildFrontMatter: tags[${i}] must be a non-empty string`);
      }
      assertNoUnsafeControlChars(tag, `tags[${i}]`);
    });
  }
  if (!isIsoDate(meta.date)) {
    throw new Error('buildFrontMatter: date must be an ISO 8601 date string');
  }

  const lines: string[] = [`title: ${quoteYaml(meta.title)}`];
  if (meta.description && meta.description !== '') {
    lines.push(`description: ${quoteYaml(meta.description)}`);
  }
  lines.push(`date: ${meta.date}`);
  if (meta.tags && meta.tags.length > 0) {
    lines.push(`tags: [${meta.tags.map(quoteYaml).join(', ')}]`);
  }
  if (meta.status === 'draft') {
    lines.push('draft: true');
  }
  return `---\n${lines.join('\n')}\n---\n`;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Parse a leading `---` YAML front-matter block out of a Markdown document.
 *
 * Returns the typed fields (with exact raw source lines) and the body, which
 * is the exact substring after the closing delimiter — bytes preserved, no
 * normalization. A document with no front-matter block returns
 * `hasFrontMatter: false`, empty fields, and the whole document as body.
 *
 * @throws Error on an unterminated front-matter block, malformed YAML
 *   (duplicated keys, non-mapping top level, custom tags, unsupported
 *   escapes, nested flow/mapping structures the editor cannot round-trip,
 *   bad block-scalar indentation), or unsafe control characters.
 */
export function parseFrontMatter(markdown: string): ParsedPost {
  if (typeof markdown !== 'string') {
    throw new Error('parseFrontMatter: expected a string');
  }

  // A leading BOM (U+FEFF) before the front-matter delimiter is a real-world
  // encoding artifact (a file saved by a tool that prepends a BOM). We strip
  // it for parsing and record it so re-serialization preserves the prefix —
  // otherwise a `draft: true` field would be silently lost (the document would
  // be read as a no-front-matter body and shown as Published).
  const hasLeadingBom = markdown.startsWith('\uFEFF');
  const doc = hasLeadingBom ? markdown.slice(1) : markdown;

  const firstNl = doc.indexOf('\n');
  const firstLine = (firstNl === -1 ? doc : doc.slice(0, firstNl)).replace(/\r$/, '');
  if (firstLine !== '---') {
    // No front matter: the whole document is the body. Any leading BOM stays
    // in the body (round-tripped byte-for-byte); embedded BOMs are tolerated
    // content.
    scanUnsafeChars(doc, true, 'body', true);
    return { hasFrontMatter: false, hasLeadingBom: false, fields: [], blockLines: [], body: markdown };
  }

  // Find the closing '---' line.
  let pos = firstNl === -1 ? doc.length : firstNl + 1;
  let closeIdx = -1;
  while (pos < doc.length) {
    const nl = doc.indexOf('\n', pos);
    const lineEnd = nl === -1 ? doc.length : nl;
    const line = doc.slice(pos, lineEnd).replace(/\r$/, '');
    if (line === '---') {
      closeIdx = pos;
      break;
    }
    pos = lineEnd + 1;
  }
  if (closeIdx === -1) {
    throw new Error('parseFrontMatter: unterminated front-matter block');
  }

  const closeNl = doc.indexOf('\n', closeIdx);
  const closeEnd = closeNl === -1 ? doc.length : closeNl + 1;
  const blockText = doc.slice(firstNl === -1 ? 0 : firstNl + 1, closeIdx);
  const body = doc.slice(closeEnd);

  // The front-matter block is validated strict (BOM rejected); the body is
  // scanned with BOM tolerated so embedded U+FEFF in real-world articles does
  // not prevent the list from loading. The body itself is returned
  // byte-for-byte (BOM characters are preserved, not stripped).
  scanUnsafeChars(blockText, false, 'front-matter');
  scanUnsafeChars(body, true, 'body', true);

  const lines: string[] = [];
  if (blockText !== '') {
    const parts = blockText.split('\n');
    if (parts[parts.length - 1] === '') parts.pop(); // drop artifact of trailing newline
    lines.push(...parts);
  }

  const fields = parseFields(lines);
  return { hasFrontMatter: true, hasLeadingBom, fields, blockLines: lines, body };
}

/**
 * Approved status convention (design A-03), enforced strictly: a boolean
 * `draft: true` marks a draft; an absent `draft` field or a boolean
 * `draft: false` means published. Any other value (strings, numbers, `null`,
 * block scalars, sequences, nested structures) is invalid and throws a
 * clear error — it must never silently read as published.
 */
export function getPostStatus(post: ParsedPost): PostStatus {
  const field = post.fields.find((f) => f.key === 'draft');
  if (field === undefined) return 'published';
  if (field.value === true) return 'draft';
  if (field.value === false) return 'published';
  throw new Error(
    `getPostStatus: invalid draft value ${JSON.stringify(field.value)} (must be boolean true or false)`,
  );
}

// ---------------------------------------------------------------------------
// Serialization of edits (preserving unrelated fields)
// ---------------------------------------------------------------------------

/**
 * Re-serialize a parsed post with the given known-field edits applied.
 *
 * Fields not mentioned in `edits` are re-emitted from their exact raw source
 * (unrelated Eleventy metadata, date formats, comments, block scalars — all
 * preserved). An edited field is re-emitted in canonical form in its original
 * position; a new field is appended in canonical order (title, description,
 * date, tags, draft). `description`/`tags` set to `null` (or empty) are
 * removed; `status: 'published'` removes the `draft` field (absent =
 * published); `status: 'draft'` emits `draft: true`. The body is preserved
 * byte-for-byte. Delimiter lines are emitted with LF; raw field lines keep
 * whatever line endings they had.
 *
 * @throws Error if an edited value is invalid (empty title/tag, control
 *   characters, non-ISO date).
 */
export function applyFrontMatterEdits(post: ParsedPost, edits: FrontMatterEdits): string {
  const edited: FrontMatterFieldEdit[] = [];
  if (edits.title !== undefined) {
    assertEditableString(edits.title, 'title');
    edited.push({ key: 'title', line: `title: ${quoteYaml(edits.title)}` });
  }
  if (edits.description !== undefined) {
    if (edits.description === null || edits.description === '') {
      edited.push({ key: 'description', line: null });
    } else {
      assertEditableString(edits.description, 'description');
      edited.push({ key: 'description', line: `description: ${quoteYaml(edits.description)}` });
    }
  }
  if (edits.date !== undefined) {
    if (typeof edits.date !== 'string' || !isIsoDate(edits.date)) {
      throw new Error('applyFrontMatterEdits: date must be an ISO 8601 date string');
    }
    edited.push({ key: 'date', line: `date: ${edits.date}` });
  }
  if (edits.tags !== undefined) {
    if (edits.tags === null || edits.tags.length === 0) {
      edited.push({ key: 'tags', line: null });
    } else {
      edits.tags.forEach((tag, i) => assertEditableString(tag, `tags[${i}]`));
      edited.push({ key: 'tags', line: `tags: [${edits.tags.map(quoteYaml).join(', ')}]` });
    }
  }
  if (edits.status !== undefined) {
    if (edits.status !== 'draft' && edits.status !== 'published') {
      throw new Error("applyFrontMatterEdits: status must be 'draft' or 'published'");
    }
    edited.push({ key: 'draft', line: edits.status === 'draft' ? 'draft: true' : null });
  }

  // No-op edits on a document without front matter must not mutate it.
  if (edited.length === 0 && !post.hasFrontMatter) {
    return post.body;
  }

  const byKey: Map<string, FrontMatterFieldEdit> = new Map(edited.map((e) => [e.key, e]));
  const outLines: string[] = [];
  let cursor = 0;
  for (const field of post.fields) {
    const rel = post.blockLines.slice(cursor).indexOf(field.rawLines[0]);
    if (rel === -1) {
      throw new Error('applyFrontMatterEdits: internal invariant violated (field source lines not in block order)');
    }
    // Standalone blank/comment lines before this field pass through untouched.
    outLines.push(...post.blockLines.slice(cursor, cursor + rel));
    cursor += rel;
    const edit = byKey.get(field.key);
    if (edit !== undefined) {
      byKey.delete(field.key);
      cursor += field.rawLines.length; // drop the original field source lines
      if (edit.line !== null) outLines.push(edit.line);
    } else {
      outLines.push(...field.rawLines);
      cursor += field.rawLines.length;
    }
  }
  outLines.push(...post.blockLines.slice(cursor));
  // Append newly-added fields in canonical order.
  for (const key of ['title', 'description', 'date', 'tags', 'draft']) {
    const edit = byKey.get(key);
    if (edit !== undefined) {
      byKey.delete(key);
      if (edit.line !== null) outLines.push(edit.line);
    }
  }

  const frontMatter = outLines.length > 0 ? `---\n${outLines.join('\n')}\n---\n` : '---\n---\n';
  // Preserve a leading BOM prefix (a file saved with a BOM before the YAML):
  // the prefix round-trips byte-for-byte through a metadata-only save.
  return (post.hasLeadingBom ? '\uFEFF' : '') + frontMatter + post.body;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Plain field-key line: `key` or `key: value` (space after the colon is required). */
const FIELD_KEY_RE = /^([A-Za-z0-9_.-]+):(?:[ ](.*))?$/;
/** Block-scalar indicator with optional chomping and optional comment. */
const BLOCK_SCALAR_RE = /^([|>])([+-]?)\s*(#.*)?$/;

interface SourceLine {
  /** Logical line content (trailing `\r` removed). */
  text: string;
  /** Exact source line (trailing `\r` preserved). */
  raw: string;
}

function toSourceLines(lines: string[]): SourceLine[] {
  return lines.map((raw) => ({ text: raw.replace(/\r$/, ''), raw }));
}

function parseFields(lines: string[]): FrontMatterField[] {
  const src = toSourceLines(lines);
  const fields: FrontMatterField[] = [];
  const seen = new Set<string>();
  let i = 0;

  while (i < src.length) {
    const line = src[i];
    if (line.text === '' || line.text.startsWith('#')) {
      i += 1;
      continue; // blank line or top-level comment
    }
    const m = line.text.match(FIELD_KEY_RE);
    if (m === null) {
      throw new Error(`parseFrontMatter: malformed front-matter field line ${i + 1}`);
    }
    const key = m[1];
    if (seen.has(key)) {
      throw new Error(`parseFrontMatter: duplicated front-matter key "${key}" (line ${i + 1})`);
    }
    seen.add(key);

    const valueText = m[2] === undefined ? '' : m[2];
    const trimmed = valueText.trim();
    const blockMatch = trimmed.match(BLOCK_SCALAR_RE);

    const rawLines: string[] = [line.raw];
    let value: FrontMatterValue;

    if (blockMatch !== null) {
      // Block scalar: consume the indented continuation as its content.
      const chomp: 'clip' | 'strip' | 'keep' =
        blockMatch[2] === '-' ? 'strip' : blockMatch[2] === '+' ? 'keep' : 'clip';
      const cont = consumeContinuation(src, i + 1);
      value = parseBlockScalar(blockMatch[1], chomp, cont.lines);
      for (const l of cont.lines) rawLines.push(l.raw);
      i = cont.next;
    } else if (valueText === '' || line.text.endsWith(':')) {
      // Empty value: the typed value comes from an (optional) continuation.
      const cont = consumeContinuation(src, i + 1);
      value = parseEmptyValueContinuation(cont.lines);
      for (const l of cont.lines) rawLines.push(l.raw);
      i = cont.next;
    } else {
      value = parseInlineValue(valueText);
      i += 1;
    }

    fields.push({ key, rawLines, value });
  }

  return fields;
}

/** Consume blank lines and space-indented lines starting at `from`. */
function consumeContinuation(src: SourceLine[], from: number): { lines: SourceLine[]; next: number } {
  const lines: SourceLine[] = [];
  let j = from;
  while (j < src.length) {
    const l = src[j];
    if (l.text !== '' && !l.text.startsWith(' ')) break; // next top-level line
    lines.push(l);
    j += 1;
  }
  return { lines, next: j };
}

/**
 * Typed value for a `key:` with no inline value: a block sequence of scalars,
 * or `null` (empty value / nested mapping / other complex structure).
 */
function parseEmptyValueContinuation(cont: SourceLine[]): FrontMatterValue {
  const first = cont.find((l) => l.text !== '');
  if (first === undefined) return null;
  if (/^[ ]*-/.test(first.text)) return parseBlockSequence(cont);
  return null; // nested mapping or other complex structure: preserve raw only
}

/** Parse a top-level block sequence; typed `string[]` only if every item is a scalar string. */
function parseBlockSequence(cont: SourceLine[]): string[] | null {
  let dashIndent = -1;
  const items: { string: string | null; complex: boolean }[] = [];
  let currentItem: { string: string | null; complex: boolean } | undefined;

  for (const l of cont) {
    if (l.text === '') continue;
    const m = l.text.match(/^([ ]*)-(?:[ ](.*))?$/);
    if (m !== null) {
      if (dashIndent === -1) dashIndent = m[1].length;
      else if (m[1].length !== dashIndent) {
        throw new Error('parseFrontMatter: inconsistent block-sequence indentation');
      }
      currentItem =
        m[2] !== undefined && m[2].trim() !== ''
          ? { string: parseSequenceItemScalar(m[2].trim()), complex: false }
          : { string: null, complex: m[2] !== undefined ? false : true };
      items.push(currentItem);
    } else {
      const lead = l.text.length - l.text.replace(/^ +/, '').length;
      if (lead <= dashIndent) {
        throw new Error('parseFrontMatter: malformed block-sequence continuation');
      }
      // Deeper line: the current item is complex (nested mapping/sequence).
      if (currentItem !== undefined) currentItem.complex = true;
    }
  }

  if (dashIndent === -1) throw new Error('parseFrontMatter: malformed block sequence');

  const typed: string[] = [];
  for (const item of items) {
    if (item.complex || item.string === null || typeof item.string !== 'string') return null;
    typed.push(item.string);
  }
  return typed;
}

/**
 * Scalar value inside a block-sequence item. Plain and quoted scalars are
 * returned as strings (no boolean coercion in lists); complex results are
 * rejected.
 */
function parseSequenceItemScalar(v: string): string {
  if (v[0] === '"') return parseDoubleQuoted(v).value;
  if (v[0] === "'") return parseSingleQuoted(v).value;
  if (v[0] === '[') {
    throw new Error('parseFrontMatter: nested flow sequences are not supported');
  }
  const plain = parsePlainScalar(v);
  if (plain === null) {
    throw new Error('parseFrontMatter: empty sequence item');
  }
  return plain;
}

/** Parse a single-line value following `key:` (or `- `). */
function parseInlineValue(vRaw: string): FrontMatterValue {
  const v = vRaw.trim();
  if (v === '') return null;
  if (v.startsWith('#')) return null; // comment only
  if (v[0] === '"') return parseDoubleQuoted(v).value;
  if (v[0] === "'") return parseSingleQuoted(v).value;
  if (v[0] === '[') return parseFlowSequence(v);
  const plain = stripTrailingComment(v);
  if (plain === 'true') return true;
  if (plain === 'false') return false;
  if (plain === 'null' || plain === '~') return null;
  return parsePlainScalar(v);
}

/** Strip a trailing YAML comment (` # ...` — a `#` must be preceded by a space). */
function stripTrailingComment(v: string): string {
  const ci = v.indexOf(' #');
  return (ci === -1 ? v : v.slice(0, ci)).trim();
}

/**
 * A plain (unquoted) scalar: rejects leading indicator characters (including
 * `!` custom tags, `-`, `&`, `*`, etc.), embedded `: ` and trailing `:`,
 * strips a trailing ` # comment`, and returns the string (or `null`).
 */
function parsePlainScalar(v: string): string | null {
  const first = v[0];
  if ('-?&*!|>@"\'%@`'.includes(first)) {
    throw new Error(`parseFrontMatter: unsupported or unsafe value "${v}"`);
  }
  if (/:$/.test(v) || v.includes(': ')) {
    throw new Error(`parseFrontMatter: malformed plain scalar "${v}" (embedded mapping)`);
  }
  v = stripTrailingComment(v);
  if (v === '') return null;
  return v;
}

/**
 * A single-line flow sequence `[a, b]` of scalar items, no nesting.
 *
 * Items are split with quote and escape awareness: a comma inside a
 * double-quoted item (where `\` escapes apply) or a single-quoted item
 * (where `''` is the only escape) is part of the item, never a separator.
 * Quoted items may therefore contain commas, brackets, and backslash
 * escapes. Unquoted items are plain scalars. An unquoted `[` or `]` inside
 * the sequence is rejected as nested structure, and each item is validated
 * by the same scalar parsers used for top-level values.
 */
function parseFlowSequence(s: string): string[] {
  if (s[0] !== '[') throw new Error('parseFrontMatter: malformed flow sequence');
  const close = s.lastIndexOf(']');
  if (close === -1) throw new Error('parseFrontMatter: unterminated flow sequence');
  const after = s.slice(close + 1).trim();
  if (after !== '' && !after.startsWith('#')) {
    throw new Error('parseFrontMatter: unexpected content after flow sequence');
  }
  const inner = s.slice(1, close);
  if (inner.trim() === '') return [];

  const rawItems: string[] = [];
  let buf = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote === null) {
      if (ch === ',') {
        const t = buf.trim();
        if (t === '') throw new Error('parseFrontMatter: empty item in flow sequence');
        rawItems.push(t);
        buf = '';
      } else if (ch === '"') {
        quote = '"';
        buf += ch;
      } else if (ch === "'") {
        quote = "'";
        buf += ch;
      } else if (ch === '[' || ch === ']') {
        throw new Error('parseFrontMatter: nested flow sequences are not supported');
      } else {
        buf += ch;
      }
    } else if (quote === '"') {
      if (ch === '\\') {
        const esc = inner.slice(i + 1, i + 2);
        if (esc === '') throw new Error('parseFrontMatter: unterminated escape in quoted value');
        if (esc === 'x' || esc === 'u' || esc === 'U') {
          throw new Error('parseFrontMatter: hex escapes are not supported');
        }
        const mapped = DQ_ESCAPES[esc];
        if (mapped === undefined) {
          throw new Error(`parseFrontMatter: unsupported escape "\\${esc}"`);
        }
        buf += ch + esc;
        i += 1; // consume the escaped character
      } else if (ch === '"') {
        quote = null;
        buf += ch;
      } else {
        buf += ch;
      }
    } else {
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          buf += "''";
          i += 1; // consume the doubled quote
        } else {
          quote = null;
          buf += ch;
        }
      } else {
        buf += ch;
      }
    }
  }
  if (quote !== null) {
    throw new Error('parseFrontMatter: unterminated quoted value in flow sequence');
  }
  const last = buf.trim();
  if (last !== '') rawItems.push(last);
  if (rawItems.length === 0) return [];

  return rawItems.map((t) => {
    if (t[0] === '"') return parseDoubleQuoted(t).value;
    if (t[0] === "'") return parseSingleQuoted(t).value;
    if (t[0] === '[') throw new Error('parseFrontMatter: nested flow sequences are not supported');
    return parsePlainScalar(t) ?? t;
  });
}

/** Parse a double-quoted scalar beginning at `v[0]`; the rest after the closing quote must be blank/comment. */
function parseDoubleQuoted(v: string): { value: string; end: number } {
  if (v[0] !== '"') throw new Error('parseFrontMatter: malformed quoted value');
  const out: string[] = [];
  let i = 1;
  let closed = false;
  while (i < v.length) {
    const ch = v[i];
    if (ch === '\\') {
      if (i + 1 >= v.length) throw new Error('parseFrontMatter: unterminated escape in quoted value');
      const esc = v[i + 1];
      if (esc === 'x' || esc === 'u' || esc === 'U') {
        throw new Error('parseFrontMatter: hex escapes are not supported');
      }
      const mapped = DQ_ESCAPES[esc];
      if (mapped === undefined) throw new Error(`parseFrontMatter: unsupported escape "\\${esc}"`);
      out.push(mapped);
      i += 2;
    } else if (ch === '"') {
      closed = true;
      i += 1;
      break;
    } else {
      out.push(ch);
      i += 1;
    }
  }
  if (!closed) throw new Error('parseFrontMatter: unterminated double-quoted value');
  assertTrailingBlankOrComment(v.slice(i));
  const value = out.join('');
  validateUnescapedValue(value);
  return { value, end: i };
}

/** Parse a single-quoted scalar; `''` is the only escape (a literal quote). */
function parseSingleQuoted(v: string): { value: string; end: number } {
  if (v[0] !== "'") throw new Error('parseFrontMatter: malformed quoted value');
  const out: string[] = [];
  let i = 1;
  let closed = false;
  while (i < v.length) {
    const ch = v[i];
    if (ch === "'") {
      if (v[i + 1] === "'") {
        out.push("'");
        i += 2;
      } else {
        closed = true;
        i += 1;
        break;
      }
    } else {
      out.push(ch);
      i += 1;
    }
  }
  if (!closed) throw new Error('parseFrontMatter: unterminated single-quoted value');
  assertTrailingBlankOrComment(v.slice(i));
  const value = out.join('');
  validateUnescapedValue(value);
  return { value, end: i };
}

function assertTrailingBlankOrComment(rest: string): void {
  const t = rest.trim();
  if (t !== '' && !t.startsWith('#')) {
    throw new Error('parseFrontMatter: unexpected content after quoted value');
  }
}

const DQ_ESCAPES: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  n: '\n',
  t: '\t',
  r: '\r',
  b: '\b',
  f: '\f',
  v: '\v',
  '0': '\0',
};

/** A parsed (unescaped) value must not carry unsafe control characters. */
function validateUnescapedValue(value: string): void {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if ((c < 0x20 && c !== 0x0a && c !== 0x0d && c !== 0x09) || (c >= 0x7f && c <= 0x9f) || c === 0xfeff) {
      throw new Error('parseFrontMatter: unsafe control character in quoted value');
    }
  }
}

function parseBlockScalar(indicator: string, chomp: 'clip' | 'strip' | 'keep', cont: SourceLine[]): string {
  // Determine the block indentation from the first non-blank content line.
  let blockIndent = -1;
  for (const l of cont) {
    if (l.text !== '') {
      blockIndent = l.text.length - l.text.replace(/^ +/, '').length;
      break;
    }
  }
  if (blockIndent === -1) return ''; // no content

  const content: string[] = [];
  for (const l of cont) {
    if (l.text === '') {
      content.push('');
      continue;
    }
    const lead = l.text.length - l.text.replace(/^ +/, '').length;
    if (lead < blockIndent) {
      throw new Error('parseFrontMatter: malformed block-scalar indentation');
    }
    content.push(l.text.slice(blockIndent));
  }

  let text: string;
  if (indicator === '|') {
    text = content.join('\n');
  } else {
    // Folded: adjacent non-blank lines join with a space; blank lines join with newlines.
    let folded = '';
    let prevWasBlank = true;
    for (const line of content) {
      if (line === '') {
        folded += '\n';
        prevWasBlank = true;
      } else {
        if (folded !== '' && !prevWasBlank) folded += ' ';
        folded += line;
        prevWasBlank = false;
      }
    }
    text = folded;
  }

  // Leading blank lines are discarded (YAML block-scalar semantics).
  text = text.replace(/^\n+/, '');
  if (chomp === 'keep') return text;
  if (chomp === 'strip') return text.replace(/\n+$/, '');
  // clip: exactly one trailing newline (add one if the block has none).
  if (text === '') return '';
  return text.endsWith('\n') ? text.replace(/\n+$/, '\n') : text + '\n';
}

/**
 * Reject C0 (except LF/CR, plus tab when allowed) and C1 (incl. NEL). BOM
 * (U+FEFF) is rejected too, unless `allowBom` is set: the Markdown body is
 * scanned with `allowBom` because real-world articles (e.g. SecondBrain posts
 * saved through other tools) carry embedded BOM characters, and the body must
 * round-trip through the editor byte-for-byte. The front-matter block is
 * always scanned strict (a BOM there is an encoding artifact that would break
 * the YAML block), so front-matter validation stays unchanged.
 */
function scanUnsafeChars(text: string, allowTab: boolean, region: string, allowBom = false): void {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 0xfeff && allowBom) continue;
    if ((c < 0x20 && c !== 0x0a && c !== 0x0d && !(allowTab && c === 0x09)) || (c >= 0x7f && c <= 0x9f) || c === 0xfeff) {
      throw new Error(`parseFrontMatter: unsafe control character (U+${c.toString(16).toUpperCase().padStart(4, '0')}) in ${region}`);
    }
  }
}

/** Reject a value with unsafe control characters (serializer-side guard). */
function assertNoUnsafeControlChars(value: string, field: string): void {
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || (c >= 0x7f && c <= 0x9f) || c === 0xfeff) {
      throw new Error(`buildFrontMatter: ${field} contains an unsafe control character (U+${c.toString(16).toUpperCase().padStart(4, '0')})`);
    }
  }
}

function assertNonEmpty(value: string, field: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`buildFrontMatter: ${field} must be a non-empty string`);
  }
}

function assertEditableString(value: string, field: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`applyFrontMatterEdits: ${field} must be a non-empty string`);
  }
  assertNoUnsafeControlChars(value, field);
}

/** Escape a string for emission inside double quotes (preserving Unicode). */
function quoteYaml(value: string): string {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
    .replace(/\r/g, '\\r')}"`;
}

/**
 * Validate an ISO-8601 date (optional time/offset), including calendar
 * validity. Accepted forms: `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM:SS`, with any
 * optional combination of `.fff` fractional seconds and a `Z` or `±HH:MM`
 * UTC offset (normalized by the legacy 11tyCMS convention).
 */
function isIsoDate(date: string): boolean {
  if (typeof date !== 'string') return false;
  const m = date.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:[Zz]|([+-])(\d{2}):(\d{2}))?)?$/,
  );
  if (m === null) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12) return false;
  const daysInMonth = [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > daysInMonth[month - 1]) return false;
  if (m[4] !== undefined) {
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = Number(m[6]);
    if (hour > 23 || minute > 59 || second > 59) return false;
  }
  if (m[8] !== undefined) {
    if (Number(m[8]) > 23 || Number(m[9]) > 59) return false;
  }
  return true;
}

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}
