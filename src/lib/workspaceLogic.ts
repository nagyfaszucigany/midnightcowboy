import type {
  AgentFileEdit,
  SecretEntry,
  WorkspaceFile,
} from '../types/workspace.ts';

export const MAX_AGENT_FILES = 30;

export const PREVIEW_ASSET_FILES = new Set([
  'index.html',
  'styles.css',
  'style.css',
  'script.js',
]);

const utf8Encoder = new TextEncoder();

const FILE_LANGUAGES = new Map<string, string>([
  ['html', 'HTML'],
  ['htm', 'HTML'],
  ['css', 'CSS'],
  ['js', 'JavaScript'],
  ['mjs', 'JavaScript'],
  ['cjs', 'JavaScript'],
  ['ts', 'TypeScript'],
  ['tsx', 'TypeScript'],
  ['jsx', 'JavaScript'],
  ['py', 'Python'],
  ['nim', 'Nim'],
  ['go', 'Go'],
  ['rs', 'Rust'],
  ['sh', 'Shell'],
  ['bash', 'Shell'],
  ['sql', 'SQL'],
  ['yml', 'YAML'],
  ['yaml', 'YAML'],
  ['md', 'Markdown'],
  ['markdown', 'Markdown'],
  ['toml', 'TOML'],
  ['json', 'JSON'],
  ['c', 'C'],
  ['h', 'C'],
  ['cc', 'C++'],
  ['cpp', 'C++'],
  ['cxx', 'C++'],
  ['hpp', 'C++'],
  ['java', 'Java'],
  ['rb', 'Ruby'],
  ['php', 'PHP'],
  ['swift', 'Swift'],
  ['kt', 'Kotlin'],
  ['kts', 'Kotlin'],
  ['dart', 'Dart'],
  ['lua', 'Lua'],
  ['nix', 'Nix'],
  ['zig', 'Zig'],
  ['fut', 'Futhark'],
  ['csv', 'CSV'],
  ['graphql', 'GraphQL'],
  ['gql', 'GraphQL'],
  ['proto', 'Protobuf'],
  ['wasm', 'WebAssembly'],
  ['pyi', 'Python'],
  ['xml', 'XML'],
  ['svg', 'XML'],
  ['txt', 'Text'],
  ['lock', 'Text'],
]);

export function hasOwnFile(
  files: Record<string, WorkspaceFile> | null | undefined,
  name: string,
): boolean {
  return Boolean(files && Object.prototype.hasOwnProperty.call(files, name));
}

export function getOwnFile(
  files: Record<string, WorkspaceFile> | null | undefined,
  name: string,
): WorkspaceFile | undefined {
  return hasOwnFile(files, name) ? files![name] : undefined;
}

const PACKAGER_FILES = new Set([
  'pyproject.toml',
  'uv.lock',
  'requirements.txt',
  'package.json',
  'package-lock.json',
  'Cargo.toml',
  'Cargo.lock',
  'go.mod',
  'go.sum',
]);

export function getFileCategory(fileName: string): 'root' | 'packager' {
  const base = fileName.replace(/\\/g, '/').split('/').pop() ?? fileName;
  return PACKAGER_FILES.has(base) ? 'packager' : 'root';
}

export function isPreviewAssetFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    PREVIEW_ASSET_FILES.has(lower) ||
    lower.endsWith('.html') ||
    lower.endsWith('.htm') ||
    lower.endsWith('.css') ||
    lower.endsWith('.js') ||
    lower.endsWith('.mjs') ||
    lower.endsWith('.cjs') ||
    lower.endsWith('.json') ||
    lower.endsWith('.svg') ||
    lower.endsWith('.png') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.gif') ||
    lower.endsWith('.webp') ||
    lower.endsWith('.ico')
  );
}

type FileNameValidation =
  | { ok: true; fileName: string }
  | { ok: false; error: string };

function validateFileNameSyntax(rawName: string): FileNameValidation {
  if (rawName.includes('\0')) {
    return {
      ok: false,
      error: 'A fájlnév nem tartalmazhat vezérlőkaraktereket.',
    };
  }

  const trimmedRaw = rawName.trim();
  if (trimmedRaw.endsWith('/')) {
    return { ok: false, error: 'A fájlnév nem végződhet "/" jellel.' };
  }

  const fileName = trimmedRaw
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');

  if (!fileName) {
    return { ok: false, error: 'Adj meg egy érvényes fájlnevet.' };
  }

  if (/[\0-\x1f\x7f]/.test(fileName)) {
    return {
      ok: false,
      error: 'A fájlnév nem tartalmazhat vezérlőkaraktereket.',
    };
  }

  if (fileName.includes('\\')) {
    return {
      ok: false,
      error: 'Az alkönyvtárakhoz használj perjelet (/).',
    };
  }

  const segments = fileName.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      return {
        ok: false,
        error: 'Az elérési út nem tartalmazhat üres elemet, "." vagy ".." részt.',
      };
    }
    if (segment.endsWith('.')) {
      return { ok: false, error: 'A fájl- vagy mappanév nem végződhet ponttal.' };
    }
  }

  return { ok: true, fileName: segments.join('/') };
}

export function validateNewFileName(
  rawName: string,
  existingFiles: Record<string, WorkspaceFile>,
): FileNameValidation {
  const result = validateFileNameSyntax(rawName);
  if (!result.ok) return result;

  const target = result.fileName;

  for (const existing of Object.keys(existingFiles)) {
    if (existing === target) {
      return { ok: false, error: `A(z) „${existing}” már létezik.` };
    }
    if (
      existing.startsWith(`${target}/`) ||
      target.startsWith(`${existing}/`)
    ) {
      return {
        ok: false,
        error: `A(z) „${result.fileName}” ütközik egy meglévő útvonallal: „${existing}”.`,
      };
    }
  }

  return result;
}

export function prioritizeWorkspaceFilesForAgent(
  files: Record<string, WorkspaceFile>,
  activeFileName: string,
  openFileNames: string[],
  limit = MAX_AGENT_FILES,
): { name: string; language: string; content: string }[] {
  const count = Number.isFinite(limit)
    ? Math.max(0, Math.floor(limit))
    : limit === Infinity
      ? Number.MAX_SAFE_INTEGER
      : 0;

  if (count === 0) return [];

  const names: string[] = [];
  const seen = new Set<string>();

  const add = (name: string): void => {
    if (
      names.length < count &&
      name &&
      !seen.has(name) &&
      hasOwnFile(files, name)
    ) {
      seen.add(name);
      names.push(name);
    }
  };

  add(activeFileName);

  for (const name of openFileNames) {
    if (names.length >= count) break;
    add(name);
  }

  for (const name of [
    'index.html',
    'styles.css',
    'style.css',
    'script.js',
    'README.md',
  ]) {
    if (names.length >= count) break;
    add(name);
  }

  if (names.length < count) {
    const remaining = Object.keys(files)
      .filter((name) => !seen.has(name))
      .sort((a, b) => a.localeCompare(b));

    for (const name of remaining) {
      if (names.length >= count) break;
      add(name);
    }
  }

  return names.map((name) => {
    const file = files[name]!;
    return {
      name,
      language: file.language,
      content: file.content,
    };
  });
}

export function getLanguageForFile(fileName: string): string {
  const normalized = fileName.replace(/\\/g, '/').trim();
  const baseName = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();

  if (baseName === 'dockerfile' || baseName.startsWith('dockerfile.')) return 'Dockerfile';
  if (baseName === '.replit') return 'TOML';
  if (baseName === '.env' || baseName.startsWith('.env.')) return 'Env';
  if (baseName === '.gitignore' || baseName === '.prettierignore') {
    return 'Ignore';
  }

  const lastDot = baseName.lastIndexOf('.');
  if (lastDot <= 0) return 'Text';

  return FILE_LANGUAGES.get(baseName.slice(lastDot + 1)) ?? 'Text';
}

export function computeCursorPosition(
  content: string,
  selectionStart: number,
): { line: number; col: number } {
  const position = Number.isNaN(selectionStart)
    ? 0
    : Math.max(0, Math.min(Math.trunc(selectionStart), content.length));

  let line = 1;
  let lineStart = 0;

  for (let index = 0; index < position; index += 1) {
    const code = content.charCodeAt(index);
    if (code === 13) {
      if (index + 1 < position && content.charCodeAt(index + 1) === 10) {
        index += 1;
      }
      line += 1;
      lineStart = index + 1;
    } else if (code === 10) {
      line += 1;
      lineStart = index + 1;
    }
  }

  let col = 1;
  let cursor = lineStart;
  while (cursor < position) {
    const cp = content.codePointAt(cursor);
    if (cp === undefined) break;
    cursor += cp > 0xffff ? 2 : 1;
    col += 1;
  }

  return { line, col };
}

const PREVIEW_ORIGIN = 'https://workspace-preview.invalid';
const PREVIEW_BASE_URL = `${PREVIEW_ORIGIN}/`;

interface PreviewAssetReference {
  name: string;
  url: URL;
}

function getPreviewAssetReference(
  reference: string,
  baseUrl: string,
  files: Record<string, WorkspaceFile>,
): PreviewAssetReference | undefined {
  let url: URL;

  try {
    url = new URL(reference, baseUrl);
  } catch {
    return undefined;
  }

  if (url.origin !== PREVIEW_ORIGIN) return undefined;

  let name: string;

  try {
    name = decodeURIComponent(url.pathname.replace(/^\//, ''));
  } catch {
    return undefined;
  }

  if (!hasOwnFile(files, name)) return undefined;

  return { name, url };
}

function getWorkspaceFileUrl(name: string): string {
  const encodedPath = name
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return new URL(encodedPath, PREVIEW_BASE_URL).href;
}

function getMimeType(name: string): string {
  const extension = name.toLowerCase().split('.').pop() ?? '';

  switch (extension) {
    case 'html':
    case 'htm':
      return 'text/html';
    case 'css':
      return 'text/css';
    case 'js':
    case 'mjs':
    case 'cjs':
      return 'text/javascript';
    case 'json':
      return 'application/json';
    case 'svg':
      return 'image/svg+xml';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'ico':
      return 'image/x-icon';
    case 'bmp':
      return 'image/bmp';
    case 'avif':
      return 'image/avif';
    case 'woff':
      return 'font/woff';
    case 'woff2':
      return 'font/woff2';
    case 'ttf':
      return 'font/ttf';
    case 'otf':
      return 'font/otf';
    case 'pdf':
      return 'application/pdf';
    case 'wasm':
      return 'application/wasm';
    case 'mp3':
      return 'audio/mpeg';
    case 'wav':
      return 'audio/wav';
    case 'ogg':
      return 'audio/ogg';
    case 'mp4':
      return 'video/mp4';
    case 'webm':
      return 'video/webm';
    case 'xml':
      return 'application/xml';
    case 'vtt':
      return 'text/vtt';
    case 'csv':
      return 'text/csv';
    case 'txt':
    case 'md':
      return 'text/plain';
    default:
      return 'application/octet-stream';
  }
}

function textDataUrl(content: string, mimeType: string): string {
  return `data:${mimeType};charset=utf-8;base64,${uint8ToBase64(
    utf8Encoder.encode(content),
  )}`;
}

interface JavaScriptToken {
  kind: 'identifier' | 'string' | 'punctuation' | 'number' | 'literal';
  value: string;
  start: number;
  end: number;
}

function readJavaScriptString(
  source: string,
  start: number,
): { end: number; value: string } {
  const quote = source[start]!;
  let index = start + 1;
  let value = '';

  while (index < source.length) {
    const character = source[index++]!;

    if (character === quote) return { end: index, value };

    if (character !== '\\') {
      value += character;
      continue;
    }

    if (index >= source.length) {
      value += '\\';
      break;
    }

    const escaped = source[index++]!;

    if (escaped === '\n') continue;

    if (escaped === '\r') {
      if (source[index] === '\n') index += 1;
      continue;
    }

    const simpleEscapes: Record<string, string> = {
      n: '\n',
      r: '\r',
      t: '\t',
      b: '\b',
      f: '\f',
      v: '\v',
      '0': '\0',
    };

    if (Object.prototype.hasOwnProperty.call(simpleEscapes, escaped)) {
      value += simpleEscapes[escaped]!;
      continue;
    }

    if (escaped === 'x') {
      const digits = source.slice(index, index + 2);
      if (/^[0-9a-f]{2}$/i.test(digits)) {
        value += String.fromCharCode(Number.parseInt(digits, 16));
        index += 2;
        continue;
      }
    }

    if (escaped === 'u') {
      if (source[index] === '{') {
        const close = source.indexOf('}', index + 1);
        if (close !== -1) {
          const digits = source.slice(index + 1, close);
          const point = Number.parseInt(digits, 16);
          if (/^[0-9a-f]+$/i.test(digits) && point <= 0x10ffff) {
            value += String.fromCodePoint(point);
            index = close + 1;
            continue;
          }
        }
      } else {
        const digits = source.slice(index, index + 4);
        if (/^[0-9a-f]{4}$/i.test(digits)) {
          value += String.fromCharCode(Number.parseInt(digits, 16));
          index += 4;
          continue;
        }
      }
    }

    value += escaped;
  }

  return { end: index, value };
}

function tokenizeJavaScript(source: string): JavaScriptToken[] {
  const tokens: JavaScriptToken[] = [];
  let index = 0;
  let expressionExpected = true;
  let pendingControlParenthesis = false;
  const controlParentheses: boolean[] = [];

  const expressionKeywords = new Set([
    'return',
    'throw',
    'case',
    'delete',
    'void',
    'typeof',
    'instanceof',
    'in',
    'of',
    'new',
    'yield',
    'await',
    'else',
    'do',
  ]);

  const controlKeywords = new Set([
    'if',
    'while',
    'for',
    'with',
    'switch',
    'catch',
  ]);

  const scanTemplate = (): void => {
    index += 1;

    while (index < source.length) {
      const character = source[index]!;

      if (character === '\\') {
        index = Math.min(index + 2, source.length);
      } else if (character === '`') {
        index += 1;
        return;
      } else if (character === '$' && source[index + 1] === '{') {
        index += 2;
        scanCode(true);
      } else {
        index += 1;
      }
    }
  };

  const scanCode = (templateExpression: boolean): void => {
    let braceDepth = 0;
    expressionExpected = true;

    while (index < source.length) {
      const character = source[index]!;

      if (/\s/.test(character)) {
        index += 1;
        continue;
      }

      if (
        character === '#' &&
        source[index + 1] === '!' &&
        index === 0
      ) {
        const newline = source.indexOf('\n', index + 2);
        index = newline === -1 ? source.length : newline;
        continue;
      }

      if (character === '/' && source[index + 1] === '/') {
        index += 2;
        while (
          index < source.length &&
          source[index] !== '\n' &&
          source[index] !== '\r' &&
          source[index] !== '\u2028' &&
          source[index] !== '\u2029'
        ) {
          index += 1;
        }
        continue;
      }

      if (character === '/' && source[index + 1] === '*') {
        const close = source.indexOf('*/', index + 2);
        index = close === -1 ? source.length : close + 2;
        continue;
      }

      if (character === '"' || character === "'") {
        const start = index;
        const string = readJavaScriptString(source, index);
        index = string.end;
        tokens.push({
          kind: 'string',
          value: string.value,
          start,
          end: index,
        });
        expressionExpected = false;
        continue;
      }

      if (character === '`') {
        const start = index;
        const rawStart = index + 1;
        scanTemplate();
        const rawBody = source.slice(rawStart, index - 1);
        const isPlainTemplate = !/(?<!\\)\$\{/.test(rawBody);
        tokens.push({
          kind: isPlainTemplate ? 'string' : 'literal',
          value: isPlainTemplate ? rawBody : '',
          start,
          end: index,
        });
        expressionExpected = false;
        continue;
      }

      if (character === '/' && expressionExpected) {
        const start = index++;
        let inClass = false;

        while (index < source.length) {
          const next = source[index++]!;

          if (next === '\\') {
            index = Math.min(index + 1, source.length);
          } else if (next === '[') {
            inClass = true;
          } else if (next === ']') {
            inClass = false;
          } else if (next === '/' && !inClass) {
            while (index < source.length && /[a-z]/i.test(source[index]!)) {
              index += 1;
            }
            break;
          } else if (next === '\n' || next === '\r') {
            break;
          }
        }

        tokens.push({
          kind: 'literal',
          value: '',
          start,
          end: index,
        });
        expressionExpected = false;
        continue;
      }

      if (/[A-Za-z_$]/.test(character) || character.charCodeAt(0) > 0x7f) {
        const start = index++;

        while (
          index < source.length &&
          (/[A-Za-z0-9_$]/.test(source[index]!) ||
            source.charCodeAt(index) > 0x7f)
        ) {
          index += 1;
        }

        const value = source.slice(start, index);

        tokens.push({
          kind: 'identifier',
          value,
          start,
          end: index,
        });

        pendingControlParenthesis = controlKeywords.has(value);
        expressionExpected =
          pendingControlParenthesis || expressionKeywords.has(value);
        continue;
      }

      if (/[0-9]/.test(character)) {
        const start = index++;

        while (index < source.length && /[A-Za-z0-9_.]/.test(source[index]!)) {
          index += 1;
        }

        tokens.push({
          kind: 'number',
          value: source.slice(start, index),
          start,
          end: index,
        });

        expressionExpected = false;
        continue;
      }

      if (character === '}' && templateExpression && braceDepth === 0) {
        index += 1;
        return;
      }

      const start = index;
      let value = character;

      if (
        (character === '+' && source[index + 1] === '+') ||
        (character === '-' && source[index + 1] === '-') ||
        (character === '?' && source[index + 1] === '.')
      ) {
        value = source.slice(index, index + 2);
        index += 2;
      } else {
        index += 1;
      }

      tokens.push({
        kind: 'punctuation',
        value,
        start,
        end: index,
      });

      if (value === '(') {
        controlParentheses.push(pendingControlParenthesis);
        pendingControlParenthesis = false;
        expressionExpected = true;
      } else if (value === ')') {
        expressionExpected = controlParentheses.pop() ?? false;
      } else if (value === '{') {
        braceDepth += 1;
        expressionExpected = true;
      } else if (value === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        expressionExpected = true;
      } else if (
        value === ']' ||
        value === '.' ||
        value === '?.' ||
        value === '++' ||
        value === '--'
      ) {
        expressionExpected = false;
      } else {
        expressionExpected = true;
      }
    }
  };

  scanCode(false);
  return tokens.sort((a, b) => a.start - b.start || a.end - b.end);
}

interface SourceReplacement {
  start: number;
  end: number;
  value: string;
}

function rewriteJavaScriptReferences(
  source: string,
  sourceUrl: string,
  files: Record<string, WorkspaceFile>,
  registerModuleReference: (reference: PreviewAssetReference) => void,
): string {
  const tokens = tokenizeJavaScript(source);
  const replacements = new Map<number, SourceReplacement>();

  const rewriteSpecifier = (token: JavaScriptToken | undefined): void => {
    if (!token || token.kind !== 'string') return;

    const specifier = token.value;

    if (
      !specifier.startsWith('.') &&
      !specifier.startsWith('/') &&
      !/^[a-z][a-z0-9+.-]*:/i.test(specifier)
    ) {
      return;
    }

    const reference = getPreviewAssetReference(specifier, sourceUrl, files);
    if (!reference) return;

    registerModuleReference(reference);
    replacements.set(token.start, {
      start: token.start,
      end: token.end,
      value: JSON.stringify(reference.url.href),
    });
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const previous = tokens[index - 1];

    if (
      token.kind !== 'identifier' ||
      previous?.value === '.' ||
      previous?.value === '?.' ||
      previous?.value === '#'
    ) {
      continue;
    }

    if (token.value === 'import') {
      const next = tokens[index + 1];

      if (
        next?.value === '.' &&
        tokens[index + 2]?.value === 'meta' &&
        tokens[index + 3]?.value === '.' &&
        tokens[index + 4]?.value === 'url'
      ) {
        replacements.set(token.start, {
          start: token.start,
          end: tokens[index + 4]!.end,
          value: JSON.stringify(sourceUrl),
        });
        index += 4;
        continue;
      }

      if (next?.value === '(') {
        rewriteSpecifier(tokens[index + 2]);
        continue;
      }

      if (next?.kind === 'string') {
        rewriteSpecifier(next);
        continue;
      }

      for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
        const candidate = tokens[cursor]!;
        if (
          candidate.value === ';' ||
          candidate.value === '=' ||
          candidate.value === ':'
        ) {
          break;
        }

        if (
          candidate.kind === 'identifier' &&
          candidate.value === 'from' &&
          tokens[cursor + 1]?.kind === 'string'
        ) {
          rewriteSpecifier(tokens[cursor + 1]);
          break;
        }
      }
    } else if (token.value === 'export') {
      const next = tokens[index + 1];
      if (next?.value !== '*' && next?.value !== '{') continue;

      let depth = 0;

      for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
        const candidate = tokens[cursor]!;

        if (candidate.value === '{') depth += 1;
        if (candidate.value === '}') depth -= 1;
        if (
          depth === 0 &&
          (candidate.value === ';' ||
            candidate.value === '=' ||
            candidate.value === ':')
        ) {
          break;
        }

        if (
          depth === 0 &&
          candidate.kind === 'identifier' &&
          candidate.value === 'from' &&
          tokens[cursor + 1]?.kind === 'string'
        ) {
          rewriteSpecifier(tokens[cursor + 1]);
          break;
        }
      }
    }
  }

  let rewritten = source;

  for (const replacement of [...replacements.values()].sort(
    (a, b) => b.start - a.start,
  )) {
    rewritten =
      rewritten.slice(0, replacement.start) +
      replacement.value +
      rewritten.slice(replacement.end);
  }

  return rewritten;
}

function readCssString(
  source: string,
  start: number,
): { end: number; value: string } {
  const quote = source[start]!;
  let index = start + 1;
  let value = '';

  while (index < source.length) {
    const character = source[index++]!;

    if (character === quote) break;

    if (character !== '\\') {
      value += character;
      continue;
    }

    if (index >= source.length) {
      value += '\ufffd';
      break;
    }

    const escaped = source[index]!;

    if (escaped === '\n' || escaped === '\f') {
      index += 1;
      continue;
    }

    if (escaped === '\r') {
      index += source[index + 1] === '\n' ? 2 : 1;
      continue;
    }

    const hexadecimal = source.slice(index).match(/^[0-9a-f]{1,6}/i);

    if (hexadecimal) {
      const digits = hexadecimal[0];
      const point = Number.parseInt(digits, 16);

      value +=
        point === 0 ||
        point > 0x10ffff ||
        (point >= 0xd800 && point <= 0xdfff)
          ? '\ufffd'
          : String.fromCodePoint(point);

      index += digits.length;

      if (/\s/.test(source[index] ?? '')) {
        if (source[index] === '\r' && source[index + 1] === '\n') {
          index += 2;
        } else {
          index += 1;
        }
      }
    } else {
      value += source[index++]!;
    }
  }

  return { end: index, value };
}

function decodeCssEscapes(raw: string): string {
  let result = '';
  let index = 0;

  while (index < raw.length) {
    const character = raw[index]!;

    if (character !== '\\') {
      result += character;
      index += 1;
      continue;
    }

    index += 1;

    if (index >= raw.length) {
      result += '\ufffd';
      break;
    }

    const escaped = raw[index]!;

    if (escaped === '\n' || escaped === '\f') {
      index += 1;
      continue;
    }

    if (escaped === '\r') {
      index += raw[index + 1] === '\n' ? 2 : 1;
      continue;
    }

    const hexadecimal = raw.slice(index).match(/^[0-9a-f]{1,6}/i);

    if (hexadecimal) {
      const digits = hexadecimal[0];
      const point = Number.parseInt(digits, 16);

      result +=
        point === 0 ||
        point > 0x10ffff ||
        (point >= 0xd800 && point <= 0xdfff)
          ? '\ufffd'
          : String.fromCodePoint(point);

      index += digits.length;

      if (/\s/.test(raw[index] ?? '')) {
        if (raw[index] === '\r' && raw[index + 1] === '\n') {
          index += 2;
        } else {
          index += 1;
        }
      }
    } else {
      result += raw[index++]!;
    }
  }

  return result;
}

function quoteCssString(value: string): string {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\d ')
    .replace(/\n/g, '\\a ')
    .replace(/\f/g, '\\c ')}"`;
}

function rewriteCssReferences(
  source: string,
  sourceUrl: string,
  resolve: (reference: string, baseUrl: string) => string | undefined,
): string {
  let result = '';
  let index = 0;
  let expectImportString = false;

  while (index < source.length) {
    if (source[index] === '/' && source[index + 1] === '*') {
      const close = source.indexOf('*/', index + 2);
      const end = close === -1 ? source.length : close + 2;
      result += source.slice(index, end);
      index = end;
      continue;
    }

    const character = source[index]!;

    if (/\s/.test(character)) {
      result += character;
      index += 1;
      continue;
    }

    if (character === '"' || character === "'") {
      const string = readCssString(source, index);
      const replacement = expectImportString
        ? resolve(string.value, sourceUrl)
        : undefined;

      result += replacement
        ? quoteCssString(replacement)
        : source.slice(index, string.end);

      index = string.end;
      expectImportString = false;
      continue;
    }

    const importMatch = source.slice(index).match(/^@import\b/i);

    if (importMatch) {
      result += importMatch[0];
      index += importMatch[0].length;
      expectImportString = true;
      continue;
    }

    const previousChar = source[index - 1] ?? '';
    const isIdentifierBoundary =
      !/[A-Za-z0-9_-]/.test(previousChar) &&
      (previousChar === '' || previousChar.charCodeAt(0) <= 0x7f);
    const urlMatch = isIdentifierBoundary
      ? source.slice(index).match(/^url\(/i)
      : null;

    if (urlMatch) {
      const start = index;
      index += urlMatch[0].length;

      while (/\s/.test(source[index] ?? '')) index += 1;

      let reference = '';

      if (source[index] === '"' || source[index] === "'") {
        const string = readCssString(source, index);
        reference = string.value;
        index = string.end;
        while (/\s/.test(source[index] ?? '')) index += 1;
      } else {
        const valueStart = index;

        while (index < source.length && source[index] !== ')') {
          if (source[index] === '\\' && index + 1 < source.length) {
            index += 2;
          } else {
            index += 1;
          }
        }

        const raw = source.slice(valueStart, index).trim();
        reference = decodeCssEscapes(raw);
      }

      if (source[index] === ')') {
        index += 1;
        const replacement = resolve(reference, sourceUrl);

        result += replacement
          ? `url(${quoteCssString(replacement)})`
          : source.slice(start, index);
      } else {
        result += source.slice(start, index);
      }

      expectImportString = false;
      continue;
    }

    expectImportString = false;
    result += character;
    index += 1;
  }

  return result;
}

function rewriteSrcset(
  value: string,
  resolve: (reference: string) => string | undefined,
): string {
  const candidates: string[] = [];
  let index = 0;

  while (index < value.length) {
    while (index < value.length && /[\s,]/.test(value[index]!)) index += 1;
    if (index >= value.length) break;

    const start = index;
    while (index < value.length && !/\s/.test(value[index]!)) index += 1;

    let url = value.slice(start, index);
    let endedWithComma = false;

    while (url.endsWith(',')) {
      url = url.slice(0, -1);
      endedWithComma = true;
    }

    const descriptors: string[] = [];

    if (!endedWithComma) {
      let descriptor = '';
      let parenthesisDepth = 0;

      while (index < value.length) {
        const character = value[index++]!;

        if (character === '(') parenthesisDepth += 1;
        if (character === ')') {
          parenthesisDepth = Math.max(0, parenthesisDepth - 1);
        }

        if (character === ',' && parenthesisDepth === 0) {
          if (descriptor.trim()) descriptors.push(descriptor.trim());
          descriptor = '';
          break;
        }

        if (/\s/.test(character) && parenthesisDepth === 0) {
          if (descriptor.trim()) descriptors.push(descriptor.trim());
          descriptor = '';
        } else {
          descriptor += character;
        }
      }

      if (descriptor.trim()) descriptors.push(descriptor.trim());
    }

    if (url) {
      candidates.push([resolve(url) ?? url, ...descriptors].join(' '));
    }
  }

  return candidates.join(', ');
}

function makeConsoleBridgeScript(
  assetUrls: Record<string, string>,
  baseUrl: string,
): string {
  const serializedAssets = JSON.stringify(assetUrls).replace(/</g, '\\u003c');
  const serializedBase = JSON.stringify(baseUrl).replace(/</g, '\\u003c');

  return `(function () {
  var assets = ${serializedAssets};
  var baseUrl = ${serializedBase};
  var own = function (object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
  };
  var inspect = function (value, seen, depth) {
    var currentDepth = depth || 0;
    try {
      if (value === undefined) return 'undefined';
      if (value === null) return 'null';
      if (typeof value === 'string') return value;
      if (typeof value === 'number') {
        if (Object.is(value, -0)) return '-0';
        return String(value);
      }
      if (typeof value === 'bigint') return String(value) + 'n';
      if (typeof value === 'boolean' || typeof value === 'symbol') return String(value);
      if (typeof value === 'function') {
        return '[Function' + (value.name ? ': ' + value.name : '') + ']';
      }
      var tag = Object.prototype.toString.call(value);
      if (
        value instanceof Error ||
        tag === '[object Error]' ||
        tag === '[object DOMException]' ||
        (typeof Error.isError === 'function' && Error.isError(value))
      ) {
        return String(value.name || 'Error') + ': ' + String(value.message || '');
      }
      if (tag === '[object RegExp]') return String(value);
      if (tag === '[object Date]') {
        return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
      }
      if (currentDepth >= 4) return Array.isArray(value) ? '[Array]' : '[Object]';
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          var slice = value.slice(0, 50);
          var arrOut = slice.map(function (entry) {
            return inspect(entry, seen, currentDepth + 1);
          }).join(', ');
          if (value.length > 50) arrOut += ', ... (' + (value.length - 50) + ' more)';
          return '[' + arrOut + ']';
        }
        var keys = Object.keys(value);
        var shownKeys = keys.slice(0, 50);
        var objOut = shownKeys.map(function (key) {
          var entry;
          try {
            entry = inspect(value[key], seen, currentDepth + 1);
          } catch (_) {
            entry = '[Uninspectable]';
          }
          return JSON.stringify(key) + ': ' + entry;
        }).join(', ');
        if (keys.length > 50) objOut += ', ... (' + (keys.length - 50) + ' more)';
        return '{' + objOut + '}';
      } finally {
        seen.delete(value);
      }
    } catch (_) {
      return '[Uninspectable]';
    }
  };
  var format = function (args) {
    var values = Array.prototype.slice.call(args);
    if (!values.length) return '';
    if (typeof values[0] !== 'string') {
      return values.map(function (value) {
        return inspect(value, new Set(), 0);
      }).join(' ');
    }
    var next = 1;
    var text = values[0].replace(/%[%sdifoOc]/g, function (specifier) {
      if (specifier === '%%') return '%';
      if (next >= values.length) return specifier;
      var value = values[next++];
      try {
        if (specifier === '%c') return '';
        if (specifier === '%s') return String(value);
        if (specifier === '%d' || specifier === '%f') {
          return typeof value === 'bigint' ? String(value) + 'n' : String(Number(value));
        }
        if (specifier === '%i') {
          return typeof value === 'bigint' ? String(value) + 'n' : String(parseInt(String(value), 10));
        }
        return inspect(value, new Set(), 0);
      } catch (_) {
        return '[Uninspectable]';
      }
    });
    while (next < values.length) {
      text += ' ' + inspect(values[next++], new Set(), 0);
    }
    return text;
  };
  var send = function (level, args) {
    try {
      window.parent.postMessage({
        source: 'workspace-preview',
        level: level,
        text: format(args)
      }, '*');
    } catch (_) {}
  };
  ['log', 'info', 'debug', 'warn', 'error', 'table'].forEach(function (level) {
    var original = console[level];
    if (typeof original !== 'function') return;
    console[level] = function () {
      send(level === 'table' ? 'log' : level, arguments);
      return Reflect.apply(original, console, arguments);
    };
  });
  window.addEventListener('error', function (event) {
    send('error', [event.message || event.error || 'Runtime error']);
  });
  window.addEventListener('unhandledrejection', function (event) {
    send('error', ['Unhandled promise rejection:', event.reason]);
  });
  var resolveAsset = function (value) {
    try {
      var url = new URL(String(value), baseUrl);
      if (own(assets, url.href)) return assets[url.href];
      var withoutHash = new URL(url.href);
      withoutHash.hash = '';
      if (own(assets, withoutHash.href)) {
        return assets[withoutHash.href] + url.hash;
      }
      var plain = new URL(url.href);
      plain.search = '';
      plain.hash = '';
      if (own(assets, plain.href)) return assets[plain.href] + url.hash;
    } catch (_) {}
    return value;
  };
  var workerBlobCache = Object.create(null);
  var toWorkerUrl = function (value) {
    var resolved = resolveAsset(value);
    if (
      typeof resolved === 'string' &&
      resolved.indexOf('data:') === 0 &&
      typeof Blob === 'function' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      if (own(workerBlobCache, resolved)) return workerBlobCache[resolved];
      var comma = resolved.indexOf(',');
      if (comma !== -1) {
        var meta = resolved.slice(5, comma);
        var rawPayload = resolved.slice(comma + 1);
        var hashIndex = rawPayload.indexOf('#');
        var payload = hashIndex === -1 ? rawPayload : rawPayload.slice(0, hashIndex);
        var mime = meta.split(';')[0] || 'text/javascript';
        var objectUrl;
        if (/;base64(?:;|$)/i.test(meta)) {
          var binary = atob(payload);
          var bytes = new Uint8Array(binary.length);
          for (var i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
          }
          objectUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
        } else {
          objectUrl = URL.createObjectURL(new Blob([decodeURIComponent(payload)], { type: mime }));
        }
        workerBlobCache[resolved] = objectUrl;
        return objectUrl;
      }
    }
    return resolved;
  };
  if (typeof window.fetch === 'function') {
    var originalFetch = window.fetch;
    window.fetch = function (input, init) {
      if (typeof Request !== 'undefined' && input instanceof Request) {
        var replacement = resolveAsset(input.url);
        if (replacement !== input.url) {
          return Reflect.apply(originalFetch, window, [new Request(replacement, input), init]);
        }
      } else {
        input = resolveAsset(input);
      }
      return Reflect.apply(originalFetch, window, [input, init]);
    };
  }
  if (typeof XMLHttpRequest !== 'undefined') {
    var originalOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function () {
      var args = Array.prototype.slice.call(arguments);
      if (args.length > 1) args[1] = resolveAsset(args[1]);
      return Reflect.apply(originalOpen, this, args);
    };
  }
  ['Worker', 'SharedWorker'].forEach(function (name) {
    var Original = window[name];
    if (typeof Original !== 'function') return;
    window[name] = new Proxy(Original, {
      construct: function (target, args, newTarget) {
        var nextArgs = args.slice();
        if (nextArgs.length) nextArgs[0] = toWorkerUrl(nextArgs[0]);
        return Reflect.construct(target, nextArgs, newTarget);
      }
    });
  });
  if (typeof HTMLScriptElement !== 'undefined' && HTMLScriptElement.prototype) {
    var srcDescriptor = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'src');
    if (srcDescriptor && srcDescriptor.configurable) {
      Object.defineProperty(HTMLScriptElement.prototype, 'src', {
        configurable: true,
        enumerable: true,
        get: function () {
          var workspaceSource = this.getAttribute('data-workspace-source');
          if (workspaceSource) return workspaceSource;
          return srcDescriptor.get ? srcDescriptor.get.call(this) : '';
        },
        set: function (value) {
          var resolved = resolveAsset(value);
          if (resolved !== value) {
            try {
              this.setAttribute('data-workspace-source', new URL(String(value), baseUrl).href);
            } catch (_) {
              this.removeAttribute('data-workspace-source');
            }
          } else {
            this.removeAttribute('data-workspace-source');
          }
          if (srcDescriptor.set) {
            srcDescriptor.set.call(this, resolved);
          } else {
            this.setAttribute('src', String(resolved));
          }
        }
      });
    }
  }
})();`;
}

const HTML_C1_REPLACEMENTS = new Map<number, string>([
  [0x80, '\u20ac'],
  [0x82, '\u201a'],
  [0x83, '\u0192'],
  [0x84, '\u201e'],
  [0x85, '\u2026'],
  [0x86, '\u2020'],
  [0x87, '\u2021'],
  [0x88, '\u02c6'],
  [0x89, '\u2030'],
  [0x8a, '\u0160'],
  [0x8b, '\u2039'],
  [0x8c, '\u0152'],
  [0x8e, '\u017d'],
  [0x91, '\u2018'],
  [0x92, '\u2019'],
  [0x93, '\u201c'],
  [0x94, '\u201d'],
  [0x95, '\u2022'],
  [0x96, '\u2013'],
  [0x97, '\u2014'],
  [0x98, '\u02dc'],
  [0x99, '\u2122'],
  [0x9a, '\u0161'],
  [0x9b, '\u203a'],
  [0x9c, '\u0153'],
  [0x9e, '\u017e'],
  [0x9f, '\u0178'],
]);

const HTML_NAMED_ENTITIES = new Map<string, string>([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', '\u00a0'],
  ['period', '.'],
  ['sol', '/'],
  ['bsol', '\\'],
  ['colon', ':'],
  ['semi', ';'],
  ['comma', ','],
  ['num', '#'],
  ['quest', '?'],
  ['equals', '='],
  ['plus', '+'],
  ['hyphen', '-'],
  ['dash', '-'],
  ['lowbar', '_'],
  ['commat', '@'],
  ['excl', '!'],
  ['dollar', '$'],
  ['percnt', '%'],
  ['ast', '*'],
  ['tilde', '~'],
  ['lpar', '('],
  ['rpar', ')'],
  ['lsqb', '['],
  ['rsqb', ']'],
  ['lcub', '{'],
  ['rcub', '}'],
  ['verbar', '|'],
  ['lsquo', '\u2018'],
  ['rsquo', '\u2019'],
  ['ldquo', '\u201c'],
  ['rdquo', '\u201d'],
  ['ndash', '\u2013'],
  ['mdash', '\u2014'],
  ['hellip', '\u2026'],
  ['copy', '\u00a9'],
  ['reg', '\u00ae'],
  ['trade', '\u2122'],
]);

function decodeNumericCodePoint(point: number): string {
  const mapped = HTML_C1_REPLACEMENTS.get(point);
  if (mapped !== undefined) return mapped;

  if (
    point === 0 ||
    point > 0x10ffff ||
    (point >= 0xd800 && point <= 0xdfff)
  ) {
    return '\ufffd';
  }

  return String.fromCodePoint(point);
}

function decodeHtmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;

  return raw.replace(
    /&(?:#x([0-9a-f]+);?|#([0-9]+);?|([a-z][a-z0-9]*);)/gi,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        return decodeNumericCodePoint(Number.parseInt(hex, 16));
      }
      if (dec !== undefined) {
        return decodeNumericCodePoint(Number.parseInt(dec, 10));
      }
      if (named !== undefined) {
        const value =
          HTML_NAMED_ENTITIES.get(named) ??
          (named === named.toUpperCase()
            ? HTML_NAMED_ENTITIES.get(named.toLowerCase())
            : undefined);
        if (value !== undefined) return value;
      }
      return match;
    },
  );
}

function escapeHtmlAttrValue(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

interface HtmlAttribute {
  name: string;
  rawName: string;
  value: string;
  hasValue: boolean;
}

interface HtmlStartTagToken {
  kind: 'startTag';
  tagName: string;
  rawName: string;
  attributes: HtmlAttribute[];
  selfClosing: boolean;
  start: number;
  end: number;
  inTemplate: boolean;
  inForeign: boolean;
  modified: boolean;
}

interface HtmlEndTagToken {
  kind: 'endTag';
  tagName: string;
  start: number;
  end: number;
  inTemplate: boolean;
}

interface HtmlRawTextToken {
  kind: 'rawtext';
  tagName: string;
  startTag: HtmlStartTagToken;
  contentStart: number;
  contentEnd: number;
  end: number;
  inTemplate: boolean;
}

interface HtmlDoctypeToken {
  kind: 'doctype';
  start: number;
  end: number;
}

type HtmlToken =
  | HtmlStartTagToken
  | HtmlEndTagToken
  | HtmlRawTextToken
  | HtmlDoctypeToken;

function isAsciiWhitespace(ch: string | undefined): boolean {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '\f'
  );
}

function isTagBoundary(ch: string | undefined): boolean {
  return ch === undefined || isAsciiWhitespace(ch) || ch === '/' || ch === '>';
}

function parseStartTag(
  html: string,
  start: number,
  inTemplate: boolean,
  inForeign: boolean,
): HtmlStartTagToken {
  let pos = start + 1;
  const nameStart = pos;

  while (pos < html.length && !isTagBoundary(html[pos])) {
    pos += 1;
  }

  const rawName = html.slice(nameStart, pos);
  const tagName = rawName.toLowerCase();
  const attributes: HtmlAttribute[] = [];
  let selfClosing = false;

  while (pos < html.length) {
    while (pos < html.length && isAsciiWhitespace(html[pos])) {
      pos += 1;
    }

    if (pos >= html.length) break;

    if (html[pos] === '>') {
      pos += 1;
      break;
    }

    if (html[pos] === '/') {
      if (html[pos + 1] === '>') {
        selfClosing = true;
        pos += 2;
        break;
      }
      pos += 1;
      continue;
    }

    const attrNameStart = pos;
    while (
      pos < html.length &&
      !isAsciiWhitespace(html[pos]) &&
      html[pos] !== '=' &&
      html[pos] !== '/' &&
      html[pos] !== '>'
    ) {
      pos += 1;
    }

    const rawAttrName = html.slice(attrNameStart, pos);
    const attrName = rawAttrName.toLowerCase();

    while (pos < html.length && isAsciiWhitespace(html[pos])) {
      pos += 1;
    }

    let value = '';
    let hasValue = false;

    if (html[pos] === '=') {
      pos += 1;
      hasValue = true;

      while (pos < html.length && isAsciiWhitespace(html[pos])) {
        pos += 1;
      }

      const quote = html[pos];
      if (quote === '"' || quote === "'") {
        pos += 1;
        const valStart = pos;
        while (pos < html.length && html[pos] !== quote) {
          pos += 1;
        }
        value = decodeHtmlEntities(html.slice(valStart, pos));
        if (html[pos] === quote) pos += 1;
      } else {
        const valStart = pos;
        while (
          pos < html.length &&
          !isAsciiWhitespace(html[pos]) &&
          html[pos] !== '>'
        ) {
          pos += 1;
        }
        value = decodeHtmlEntities(html.slice(valStart, pos));
      }
    }

    if (rawAttrName) {
      attributes.push({
        name: attrName,
        rawName: rawAttrName,
        value,
        hasValue,
      });
    }
  }

  return {
    kind: 'startTag',
    tagName,
    rawName,
    attributes,
    selfClosing,
    start,
    end: pos,
    inTemplate,
    inForeign,
    modified: false,
  };
}

function findRawTextClose(
  html: string,
  from: number,
  tagName: string,
): { contentEnd: number; end: number } {
  const target = `</${tagName}`;
  const lowerHtml = html.toLowerCase();

  if (tagName === 'script') {
    let mode: 'normal' | 'escaped' | 'doubleEscaped' = 'normal';
    let pos = from;

    while (pos < html.length) {
      if (mode !== 'normal' && html.startsWith('-->', pos)) {
        mode = 'normal';
        pos += 3;
        continue;
      }

      if (mode === 'normal' && html.startsWith('<!--', pos)) {
        mode = 'escaped';
        pos += 4;
        continue;
      }

      if (
        mode === 'escaped' &&
        lowerHtml.startsWith('<script', pos) &&
        isTagBoundary(html[pos + 7])
      ) {
        mode = 'doubleEscaped';
        pos += 7;
        continue;
      }

      if (
        lowerHtml.startsWith('</script', pos) &&
        isTagBoundary(html[pos + 8])
      ) {
        if (mode === 'doubleEscaped') {
          mode = 'escaped';
          pos += 8;
          continue;
        }
        const closeGt = html.indexOf('>', pos + 8);
        return {
          contentEnd: pos,
          end: closeGt === -1 ? html.length : closeGt + 1,
        };
      }

      pos += 1;
    }

    return { contentEnd: html.length, end: html.length };
  }

  let pos = from;

  while (pos < html.length) {
    const found = lowerHtml.indexOf(target, pos);
    if (found === -1) break;

    if (isTagBoundary(html[found + target.length])) {
      const closeGt = html.indexOf('>', found + target.length);
      return {
        contentEnd: found,
        end: closeGt === -1 ? html.length : closeGt + 1,
      };
    }

    pos = found + target.length;
  }

  return { contentEnd: html.length, end: html.length };
}

const RAWTEXT_TAGS = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'noscript',
]);

const HEAD_METADATA_TAGS = new Set([
  'base',
  'basefont',
  'bgsound',
  'link',
  'meta',
  'noframes',
  'noscript',
  'script',
  'style',
  'template',
  'title',
]);

const FOREIGN_HTML_INTEGRATION_POINTS = new Set([
  'foreignobject',
  'desc',
  'title',
  'annotation-xml',
  'mi',
  'mo',
  'mn',
  'ms',
  'mtext',
]);

function tokenizeHtml(html: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  const namespaceStack: ('html' | 'svg' | 'math')[] = [];
  let templateDepth = 0;
  let index = 0;

  while (index < html.length) {
    const lt = html.indexOf('<', index);
    if (lt === -1) break;
    index = lt;

    if (html.startsWith('<!--', index)) {
      if (html[index + 4] === '>') {
        index += 5;
        continue;
      }
      if (html[index + 4] === '-' && html[index + 5] === '>') {
        index += 6;
        continue;
      }
      let cursor = index + 4;
      while (cursor < html.length) {
        if (html.startsWith('-->', cursor)) {
          cursor += 3;
          break;
        }
        if (html.startsWith('--!>', cursor)) {
          cursor += 4;
          break;
        }
        cursor += 1;
      }
      index = cursor;
      continue;
    }

    if (/^<!doctype(?:\s|>|$)/i.test(html.slice(index, index + 11))) {
      const gt = html.indexOf('>', index + 9);
      const end = gt === -1 ? html.length : gt + 1;
      tokens.push({ kind: 'doctype', start: index, end });
      index = end;
      continue;
    }

    if (html[index + 1] === '!' || html[index + 1] === '?') {
      const gt = html.indexOf('>', index + 2);
      index = gt === -1 ? html.length : gt + 1;
      continue;
    }

    if (html[index + 1] === '/') {
      const nameChar = html[index + 2];
      if (nameChar && /[A-Za-z]/.test(nameChar)) {
        let nameEnd = index + 3;
        while (nameEnd < html.length && !isTagBoundary(html[nameEnd])) {
          nameEnd += 1;
        }
        const tagName = html.slice(index + 2, nameEnd).toLowerCase();
        const gt = html.indexOf('>', nameEnd);
        const end = gt === -1 ? html.length : gt + 1;
        const inTemplate = templateDepth > 0;

        tokens.push({
          kind: 'endTag',
          tagName,
          start: index,
          end,
          inTemplate,
        });

        if (tagName === 'template' && templateDepth > 0) {
          templateDepth -= 1;
        }

        if (
          (tagName === 'svg' || tagName === 'math') &&
          namespaceStack[namespaceStack.length - 1] === tagName
        ) {
          namespaceStack.pop();
        } else if (
          FOREIGN_HTML_INTEGRATION_POINTS.has(tagName) &&
          namespaceStack[namespaceStack.length - 1] === 'html'
        ) {
          namespaceStack.pop();
        }

        index = end;
        continue;
      }

      const gt = html.indexOf('>', index + 2);
      index = gt === -1 ? html.length : gt + 1;
      continue;
    }

    const nextChar = html[index + 1];
    if (!nextChar || !/[A-Za-z]/.test(nextChar)) {
      index += 1;
      continue;
    }

    const currentNs = namespaceStack[namespaceStack.length - 1] ?? 'html';
    const inForeign = currentNs === 'svg' || currentNs === 'math';
    const inTemplate = templateDepth > 0;
    const tag = parseStartTag(html, index, inTemplate, inForeign);
    index = tag.end;

    if (tag.tagName === 'plaintext') {
      tokens.push({
        kind: 'rawtext',
        tagName: tag.tagName,
        startTag: tag,
        contentStart: tag.end,
        contentEnd: html.length,
        end: html.length,
        inTemplate,
      });
      break;
    }

    if (RAWTEXT_TAGS.has(tag.tagName) && !(inForeign && tag.selfClosing)) {
      const closed = findRawTextClose(html, tag.end, tag.tagName);
      tokens.push({
        kind: 'rawtext',
        tagName: tag.tagName,
        startTag: tag,
        contentStart: tag.end,
        contentEnd: closed.contentEnd,
        end: closed.end,
        inTemplate,
      });
      index = closed.end;
      continue;
    }

    tokens.push(tag);

    if (tag.tagName === 'template' && !(inForeign && tag.selfClosing)) {
      templateDepth += 1;
    }

    if ((tag.tagName === 'svg' || tag.tagName === 'math') && !tag.selfClosing) {
      namespaceStack.push(tag.tagName);
    } else if (
      inForeign &&
      !tag.selfClosing &&
      FOREIGN_HTML_INTEGRATION_POINTS.has(tag.tagName)
    ) {
      namespaceStack.push('html');
    }
  }

  return tokens;
}

function getTagAttribute(
  tag: HtmlStartTagToken,
  name: string,
): HtmlAttribute | undefined {
  for (const attr of tag.attributes) {
    if (attr.name === name) return attr;
  }
  return undefined;
}

function setTagAttribute(
  tag: HtmlStartTagToken,
  name: string,
  value: string,
): void {
  tag.modified = true;
  let updated = false;
  const nextAttributes: HtmlAttribute[] = [];

  for (const attr of tag.attributes) {
    if (attr.name === name) {
      if (!updated) {
        nextAttributes.push({
          name,
          rawName: attr.rawName,
          value,
          hasValue: true,
        });
        updated = true;
      }
    } else {
      nextAttributes.push(attr);
    }
  }

  if (!updated) {
    nextAttributes.push({
      name,
      rawName: name,
      value,
      hasValue: true,
    });
  }

  tag.attributes = nextAttributes;
}

function serializeStartTag(tag: HtmlStartTagToken): string {
  const seen = new Set<string>();
  let out = `<${tag.rawName}`;

  for (const attr of tag.attributes) {
    if (seen.has(attr.name)) continue;
    seen.add(attr.name);

    if (attr.hasValue) {
      out += ` ${attr.rawName}="${escapeHtmlAttrValue(attr.value)}"`;
    } else {
      out += ` ${attr.rawName}`;
    }
  }

  return `${out}${tag.selfClosing ? ' />' : '>'}`;
}

export function bundleWebPreviewHtml(
  files: Record<string, WorkspaceFile>,
): string {
  const htmlFile = getOwnFile(files, 'index.html');
  const rawHtml =
    htmlFile?.content ??
    '<!DOCTYPE html><html><head><title>Preview</title></head><body><h1>No index.html found</h1></body></html>';

  const tokens = tokenizeHtml(rawHtml);

  let documentBase = PREVIEW_BASE_URL;
  let firstDoctypeEnd: number | undefined;
  let firstHtmlStartEnd: number | undefined;
  let firstHeadStartEnd: number | undefined;
  let firstHeadEndStart: number | undefined;
  let firstBodyStartStart: number | undefined;
  let firstBodyEndStart: number | undefined;
  let lastHtmlEndStart: number | undefined;
  let implicitHeadEndStart: number | undefined;
  let foundBase = false;

  for (const token of tokens) {
    if (token.kind === 'doctype') {
      if (firstDoctypeEnd === undefined) {
        firstDoctypeEnd = token.end;
      }
      continue;
    }

    if (token.inTemplate) continue;

    if (token.kind === 'startTag') {
      if (token.tagName === 'html' && firstHtmlStartEnd === undefined) {
        firstHtmlStartEnd = token.end;
      } else if (token.tagName === 'head' && firstHeadStartEnd === undefined) {
        firstHeadStartEnd = token.end;
      } else if (token.tagName === 'body' && firstBodyStartStart === undefined) {
        firstBodyStartStart = token.start;
      } else if (token.tagName === 'base' && !foundBase) {
        const hrefAttr = getTagAttribute(token, 'href');
        if (hrefAttr && hrefAttr.hasValue) {
          foundBase = true;
          try {
            documentBase = new URL(hrefAttr.value, PREVIEW_BASE_URL).href;
          } catch {
            documentBase = PREVIEW_BASE_URL;
          }
        }
      }

      if (
        firstHeadStartEnd !== undefined &&
        token.start >= firstHeadStartEnd &&
        firstHeadEndStart === undefined &&
        implicitHeadEndStart === undefined &&
        !HEAD_METADATA_TAGS.has(token.tagName) &&
        token.tagName !== 'html' &&
        token.tagName !== 'head'
      ) {
        implicitHeadEndStart = token.start;
      }
    } else if (token.kind === 'rawtext') {
      if (token.tagName === 'base' && !foundBase) {
        const hrefAttr = getTagAttribute(token.startTag, 'href');
        if (hrefAttr && hrefAttr.hasValue) {
          foundBase = true;
          try {
            documentBase = new URL(hrefAttr.value, PREVIEW_BASE_URL).href;
          } catch {
            documentBase = PREVIEW_BASE_URL;
          }
        }
      }
    } else if (token.kind === 'endTag') {
      if (token.tagName === 'head' && firstHeadEndStart === undefined) {
        firstHeadEndStart = token.start;
      } else if (token.tagName === 'body' && firstBodyEndStart === undefined) {
        firstBodyEndStart = token.start;
      } else if (token.tagName === 'html') {
        lastHtmlEndStart = token.start;
      }
    }
  }

  const assetUrls: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  const moduleImports: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  const moduleReferences = new Map<string, PreviewAssetReference>();
  const transformedScripts = new Map<string, string>();
  const transformedCss = new Map<string, string>();
  const cssInProgress = new Set<string>();
  const linkedCss = new Set<string>();
  const linkedScripts = new Set<string>();

  const registerModuleReference = (reference: PreviewAssetReference): void => {
    moduleReferences.set(reference.url.href, reference);
  };

  const buildScript = (name: string): string => {
    const existing = transformedScripts.get(name);
    if (existing !== undefined) return existing;

    const file = getOwnFile(files, name);
    if (!file) throw new Error(`Workspace script "${name}" does not exist.`);

    const transformed = rewriteJavaScriptReferences(
      file.content,
      getWorkspaceFileUrl(name),
      files,
      registerModuleReference,
    );

    const url = textDataUrl(transformed, 'text/javascript');
    transformedScripts.set(name, url);
    return url;
  };

  const resolveAsset = (
    reference: string,
    baseUrl: string,
  ): string | undefined => {
    if (!reference || reference.startsWith('#')) return undefined;

    const target = getPreviewAssetReference(reference, baseUrl, files);
    if (!target) return undefined;

    const file = getOwnFile(files, target.name)!;
    let url: string;

    if (target.name.toLowerCase().endsWith('.css')) {
      if (cssInProgress.has(target.name) || cssInProgress.size >= 20) {
        url = textDataUrl('', 'text/css');
      } else {
        const existing = transformedCss.get(target.name);

        if (existing !== undefined) {
          url = existing;
        } else {
          cssInProgress.add(target.name);

          try {
            const transformed = rewriteCssReferences(
              file.content,
              getWorkspaceFileUrl(target.name),
              resolveAsset,
            );

            url = textDataUrl(transformed, 'text/css');
            transformedCss.set(target.name, url);
          } finally {
            cssInProgress.delete(target.name);
          }
        }
      }
    } else if (/\.(?:m?js|cjs)$/i.test(target.name)) {
      url = buildScript(target.name);
    } else {
      url = textDataUrl(file.content, getMimeType(target.name));
    }

    const withoutHash = new URL(target.url.href);
    withoutHash.hash = '';
    assetUrls[withoutHash.href] = url;
    if (!Object.prototype.hasOwnProperty.call(assetUrls, getWorkspaceFileUrl(target.name))) {
      assetUrls[getWorkspaceFileUrl(target.name)] = url;
    }

    return target.url.hash ? `${url}${target.url.hash}` : url;
  };

  const sourceAttributes = new Map<string, string[]>([
    ['img', ['src']],
    ['audio', ['src']],
    ['video', ['src', 'poster']],
    ['source', ['src']],
    ['track', ['src']],
    ['embed', ['src']],
    ['object', ['data']],
    ['input', ['src']],
    ['image', ['href', 'xlink:href']],
    ['use', ['href', 'xlink:href']],
  ]);

  interface HtmlPatch {
    start: number;
    end: number;
    order: number;
    text: string;
  }

  const patches: HtmlPatch[] = [];

  const rewriteCommonAttributes = (tag: HtmlStartTagToken): void => {
    const styleAttr = getTagAttribute(tag, 'style');
    if (styleAttr && styleAttr.hasValue) {
      const rewrittenStyle = rewriteCssReferences(
        styleAttr.value,
        documentBase,
        resolveAsset,
      );
      if (rewrittenStyle !== styleAttr.value) {
        setTagAttribute(tag, 'style', rewrittenStyle);
      }
    }

    const srcsetAttr = getTagAttribute(tag, 'srcset');
    if (srcsetAttr && srcsetAttr.hasValue) {
      const rewrittenSrcset = rewriteSrcset(
        srcsetAttr.value,
        (reference) => resolveAsset(reference, documentBase),
      );
      if (rewrittenSrcset !== srcsetAttr.value) {
        setTagAttribute(tag, 'srcset', rewrittenSrcset);
      }
    }

    const tagSourceAttrs = sourceAttributes.get(tag.tagName);
    if (tagSourceAttrs) {
      for (const attrName of tagSourceAttrs) {
        const attr = getTagAttribute(tag, attrName);
        if (!attr || !attr.hasValue) continue;
        const replacement = resolveAsset(attr.value, documentBase);
        if (replacement) setTagAttribute(tag, attrName, replacement);
      }
    }
  };

  for (const token of tokens) {
    if (token.kind === 'doctype' || token.kind === 'endTag') continue;
    if (token.inTemplate) continue;

    if (token.kind === 'startTag') {
      if (token.tagName === 'link') {
        const hrefAttr = getTagAttribute(token, 'href');
        if (hrefAttr && hrefAttr.hasValue) {
          const reference = getPreviewAssetReference(
            hrefAttr.value,
            documentBase,
            files,
          );
          if (reference) {
            const relAttr = getTagAttribute(token, 'rel');
            const relations = (relAttr?.value ?? '')
              .toLowerCase()
              .split(/\s+/)
              .filter(Boolean);
            if (relations.includes('stylesheet')) {
              linkedCss.add(reference.name);
            }
            const replacement = resolveAsset(hrefAttr.value, documentBase);
            if (replacement) setTagAttribute(token, 'href', replacement);
          }
        }
      }

      rewriteCommonAttributes(token);

      if (token.modified) {
        patches.push({
          start: token.start,
          end: token.end,
          order: 0,
          text: serializeStartTag(token),
        });
      }
      continue;
    }

    if (token.kind === 'rawtext') {
      if (token.tagName === 'noscript') continue;

      rewriteCommonAttributes(token.startTag);

      if (token.tagName === 'style') {
        const rawCss = rawHtml.slice(token.contentStart, token.contentEnd);
        const rewrittenCss = rewriteCssReferences(
          rawCss,
          documentBase,
          resolveAsset,
        ).replace(/<\/style/gi, '\\3c /style');

        if (rewrittenCss !== rawCss) {
          patches.push({
            start: token.contentStart,
            end: token.contentEnd,
            order: 0,
            text: rewrittenCss,
          });
        }
      } else if (token.tagName === 'script') {
        const typeAttr = getTagAttribute(token.startTag, 'type');
        const type = (typeAttr?.value ?? '').trim().toLowerCase();
        const isJsScript =
          !type ||
          type === 'module' ||
          type === 'text/javascript' ||
          type === 'application/javascript' ||
          type === 'text/ecmascript' ||
          type === 'application/ecmascript';

        if (isJsScript) {
          const srcAttr = getTagAttribute(token.startTag, 'src');

          if (srcAttr && srcAttr.hasValue) {
            const reference = getPreviewAssetReference(
              srcAttr.value,
              documentBase,
              files,
            );
            if (reference) {
              linkedScripts.add(reference.name);
              const url = buildScript(reference.name);
              assetUrls[reference.url.href] = url;
              assetUrls[getWorkspaceFileUrl(reference.name)] = url;

              setTagAttribute(
                token.startTag,
                'data-workspace-source',
                reference.url.href,
              );
              setTagAttribute(token.startTag, 'src', url);

              if (token.contentEnd > token.contentStart) {
                patches.push({
                  start: token.contentStart,
                  end: token.contentEnd,
                  order: 0,
                  text: '',
                });
              }
            }
          } else {
            const innerCode = rawHtml.slice(
              token.contentStart,
              token.contentEnd,
            );
            const transformed = rewriteJavaScriptReferences(
              innerCode,
              documentBase,
              files,
              registerModuleReference,
            ).replace(/<\/script/gi, '<\\/script');
            if (transformed !== innerCode) {
              patches.push({
                start: token.contentStart,
                end: token.contentEnd,
                order: 0,
                text: transformed,
              });
            }
          }
        }
      }

      if (token.startTag.modified) {
        patches.push({
          start: token.startTag.start,
          end: token.startTag.end,
          order: 0,
          text: serializeStartTag(token.startTag),
        });
      }
    }
  }

  const fallbackCssName = hasOwnFile(files, 'styles.css')
    ? 'styles.css'
    : hasOwnFile(files, 'style.css')
      ? 'style.css'
      : undefined;

  let fallbackCssTag = '';
  if (fallbackCssName && !linkedCss.has(fallbackCssName)) {
    const cssUrl = resolveAsset(
      getWorkspaceFileUrl(fallbackCssName),
      PREVIEW_BASE_URL,
    )!;
    fallbackCssTag = `<link rel="stylesheet" href="${escapeHtmlAttrValue(cssUrl)}">`;
  }

  let fallbackJsTag = '';
  if (hasOwnFile(files, 'script.js') && !linkedScripts.has('script.js')) {
    const jsUrl = buildScript('script.js');
    const sourceUrl = getWorkspaceFileUrl('script.js');
    assetUrls[sourceUrl] = jsUrl;
    fallbackJsTag = `<script src="${escapeHtmlAttrValue(
      jsUrl,
    )}" data-workspace-source="${escapeHtmlAttrValue(sourceUrl)}"></script>`;
  }

  for (const name of Object.keys(files)) {
    resolveAsset(getWorkspaceFileUrl(name), PREVIEW_BASE_URL);
  }

  const processedReferences = new Set<string>();

  while (processedReferences.size < moduleReferences.size) {
    for (const [url, reference] of [...moduleReferences]) {
      if (processedReferences.has(url)) continue;
      processedReferences.add(url);

      if (reference.name.toLowerCase().endsWith('.css')) {
        const cssDataUrl = resolveAsset(
          getWorkspaceFileUrl(reference.name),
          PREVIEW_BASE_URL,
        );
        if (cssDataUrl) {
          const cssLoaderCode =
            `const l=document.createElement('link');l.rel='stylesheet';l.href=${JSON.stringify(cssDataUrl)};document.head.appendChild(l);export default l;`;
          moduleImports[url] = textDataUrl(cssLoaderCode, 'text/javascript');
        }
      } else if (reference.name.toLowerCase().endsWith('.json')) {
        const file = getOwnFile(files, reference.name)!;
        moduleImports[url] = textDataUrl(file.content, 'application/json');
      } else {
        moduleImports[url] = buildScript(reference.name);
      }
    }
  }

  for (const name of Object.keys(files)) {
    if (/\.(?:m?js|cjs)$/i.test(name)) {
      moduleImports[getWorkspaceFileUrl(name)] = buildScript(name);
    }
  }

  const bridgeTag = `<script>${makeConsoleBridgeScript(
    assetUrls,
    documentBase,
  ).replace(/<\/script/gi, '<\\/script')}</script>`;

  const importMapTag =
    Object.keys(moduleImports).length > 0
      ? `<script type="importmap">${JSON.stringify({
          imports: moduleImports,
        }).replace(/</g, '\\u003c')}</script>`
      : '';

  const headTopInjection = importMapTag
    ? `\n${bridgeTag}\n${importMapTag}\n`
    : `\n${bridgeTag}\n`;

  if (firstHeadStartEnd !== undefined) {
    patches.push({
      start: firstHeadStartEnd,
      end: firstHeadStartEnd,
      order: 1,
      text: headTopInjection,
    });

    if (fallbackCssTag) {
      const cssPos =
        firstHeadEndStart ??
        firstBodyStartStart ??
        implicitHeadEndStart ??
        firstHeadStartEnd;
      patches.push({
        start: cssPos,
        end: cssPos,
        order: 2,
        text: `${fallbackCssTag}\n`,
      });
    }
  } else {
    const headInsertPos = firstHtmlStartEnd ?? firstDoctypeEnd ?? 0;
    const synthesizedHead = `<head>${headTopInjection}${
      fallbackCssTag ? `${fallbackCssTag}\n` : ''
    }</head>`;
    patches.push({
      start: headInsertPos,
      end: headInsertPos,
      order: 1,
      text: synthesizedHead,
    });
  }

  if (fallbackJsTag) {
    const jsPos = firstBodyEndStart ?? lastHtmlEndStart ?? rawHtml.length;
    patches.push({
      start: jsPos,
      end: jsPos,
      order: 3,
      text: `${fallbackJsTag}\n`,
    });
  }

  patches.sort(
    (a, b) => a.start - b.start || a.end - b.end || a.order - b.order,
  );

  let output = '';
  let cursor = 0;

  for (const patch of patches) {
    output += rawHtml.slice(cursor, patch.start);
    output += patch.text;
    cursor = patch.end;
  }

  output += rawHtml.slice(cursor);
  return output;
}

export interface ShellFileMutation {
  type: 'write' | 'append' | 'delete' | 'touch';
  fileName: string;
  content?: string;
}

export interface ShellExecutionResult {
  output: string[];
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  clear?: boolean;
  isError?: boolean;
  fileMutation?: ShellFileMutation;
  fileMutations?: ShellFileMutation[];
  runPreview?: boolean;
}

interface ParsedShellToken {
  kind: 'word' | 'redirect';
  value: string;
  quoted: boolean;
  start: number;
  end: number;
}

interface ShellTokenizationResult {
  tokens: ParsedShellToken[];
  error?: string;
}

function tokenizeShellCommand(input: string): ShellTokenizationResult {
  const tokens: ParsedShellToken[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let quoted = false;
  let hasToken = false;
  let tokenStart = 0;

  const beginToken = (position: number): void => {
    if (!hasToken) {
      tokenStart = position;
      hasToken = true;
    }
  };

  const finishToken = (position: number): void => {
    if (!hasToken) return;

    tokens.push({
      kind: 'word',
      value: current,
      quoted,
      start: tokenStart,
      end: position,
    });

    current = '';
    quoted = false;
    hasToken = false;
  };

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index]!;

    if (quote === "'") {
      if (character === "'") {
        quote = null;
      } else {
        current += character;
      }
      continue;
    }

    if (quote === '"') {
      if (character === '"') {
        quote = null;
        continue;
      }

      if (character === '\\') {
        if (index + 1 >= input.length) {
          return {
            tokens: [],
            error: 'bash: incomplete escape in double-quoted string',
          };
        }

        const next = input[index + 1]!;

        if (next === '\n') {
          index += 1;
        } else if (next === '\r' && input[index + 2] === '\n') {
          index += 2;
        } else if (
          next === '"' ||
          next === '\\' ||
          next === '$' ||
          next === '`'
        ) {
          current += next;
          index += 1;
        } else {
          current += '\\';
        }

        continue;
      }

      current += character;
      continue;
    }

    if (character === '\\') {
      if (index + 1 >= input.length) {
        return { tokens: [], error: 'bash: incomplete escape at end of input' };
      }

      const next = input[index + 1]!;

      if (next === '\n') {
        index += 1;
        continue;
      }

      if (next === '\r' && input[index + 2] === '\n') {
        index += 2;
        continue;
      }

      beginToken(index);
      quoted = true;
      current += next;
      index += 1;
      continue;
    }

    if (character === '"' || character === "'") {
      beginToken(index);
      quote = character;
      quoted = true;
      continue;
    }

    if (character === '#' && !hasToken) {
      const newline = input.indexOf('\n', index);
      if (newline === -1) break;
      index = newline - 1;
      continue;
    }

    if (character === '\n') {
      finishToken(index);

      if (input.slice(index + 1).trim()) {
        return {
          tokens: [],
          error: 'bash: multiple commands are not supported',
        };
      }

      break;
    }

    if (/\s/.test(character)) {
      finishToken(index);
      continue;
    }

    if (character === '>') {
      finishToken(index);

      const append = input[index + 1] === '>';

      tokens.push({
        kind: 'redirect',
        value: append ? '>>' : '>',
        quoted: false,
        start: index,
        end: index + (append ? 2 : 1),
      });

      if (append) index += 1;
      continue;
    }

    if (';|&<()'.includes(character)) {
      return {
        tokens: [],
        error: `bash: unsupported shell operator ${JSON.stringify(character)}`,
      };
    }

    beginToken(index);
    current += character;
  }

  if (quote) {
    return {
      tokens: [],
      error: `bash: unterminated ${quote === "'" ? 'single' : 'double'} quote`,
    };
  }

  finishToken(input.length);
  return { tokens };
}

interface ShellRedirection {
  descriptor: 1 | 2;
  append: boolean;
  target: string;
}

interface ShellCoreResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  clear?: boolean;
  runPreview?: boolean;
}

function shellSuccess(
  stdout = '',
  extras: Pick<ShellCoreResult, 'clear' | 'runPreview'> = {},
): ShellCoreResult {
  return { stdout, stderr: '', exitCode: 0, ...extras };
}

function shellFailure(
  message: string,
  exitCode = 1,
  stdout = '',
): ShellCoreResult {
  return {
    stdout,
    stderr: message.endsWith('\n') ? message : `${message}\n`,
    exitCode,
  };
}

function terminalLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

interface ParsedCommandOptions {
  flags: Set<string>;
  operands: string[];
  error?: string;
}

function parseCommandOptions(
  command: string,
  args: string[],
  allowed: string,
): ParsedCommandOptions {
  const flags = new Set<string>();
  const operands: string[] = [];
  let optionsEnded = false;

  for (const argument of args) {
    if (!optionsEnded && argument === '--') {
      optionsEnded = true;
      continue;
    }

    if (!optionsEnded && argument.startsWith('-') && argument !== '-') {
      for (const flag of argument.slice(1)) {
        if (!allowed.includes(flag)) {
          return {
            flags,
            operands,
            error: `${command}: invalid option -- '${flag}'`,
          };
        }

        flags.add(flag);
      }
    } else {
      operands.push(argument);
    }
  }

  return { flags, operands };
}

function fileLines(content: string): string[] {
  if (content === '') return [];

  const lines = content.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();

  return lines;
}

function firstLines(content: string, count: number): string {
  if (count === 0 || content === '') return '';

  let lines = 0;

  for (let index = 0; index < content.length; index += 1) {
    if (content[index] === '\n') {
      lines += 1;
      if (lines === count) return content.slice(0, index + 1);
    }
  }

  return content;
}

function decodeEchoEscapes(text: string): {
  text: string;
  stop: boolean;
} {
  let result = '';

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;

    if (character !== '\\' || index + 1 >= text.length) {
      result += character;
      continue;
    }

    const escaped = text[++index]!;

    if (escaped === 'c') return { text: result, stop: true };

    const simple = new Map<string, string>([
      ['a', '\x07'],
      ['b', '\b'],
      ['e', '\x1b'],
      ['E', '\x1b'],
      ['f', '\f'],
      ['n', '\n'],
      ['r', '\r'],
      ['t', '\t'],
      ['v', '\v'],
      ['\\', '\\'],
    ]);

    const simpleValue = simple.get(escaped);

    if (simpleValue !== undefined) {
      result += simpleValue;
      continue;
    }

    const width =
      escaped === 'x'
        ? 2
        : escaped === 'u'
          ? 4
          : escaped === 'U'
            ? 8
            : escaped === '0'
              ? 3
              : 0;

    if (width > 0) {
      const pattern =
        escaped === '0'
          ? new RegExp(`^[0-7]{1,${width}}`)
          : new RegExp(`^[0-9a-f]{1,${width}}`, 'i');

      const match = text.slice(index + 1).match(pattern);

      if (match) {
        const point = Number.parseInt(match[0], escaped === '0' ? 8 : 16);

        if (point <= 0x10ffff) {
          result += String.fromCodePoint(point);
          index += match[0].length;
          continue;
        }
      } else if (escaped === '0') {
        result += '\0';
        continue;
      }
    }

    result += `\\${escaped}`;
  }

  return { text: result, stop: false };
}

function getRuntimePlatform(): string {
  if (typeof navigator !== 'undefined' && navigator.platform) {
    return navigator.platform;
  }

  const runtime = globalThis as typeof globalThis & {
    process?: { platform?: string; arch?: string };
  };

  const platform = runtime.process?.platform;
  const architecture = runtime.process?.arch;

  if (platform) return architecture ? `${platform} ${architecture}` : platform;

  return 'Platform information unavailable';
}

export function executeShellCommand(
  rawCommand: string,
  ctx: {
    files: Record<string, WorkspaceFile>;
    secrets: SecretEntry[];
  },
): ShellExecutionResult {
  if (!rawCommand.trim()) {
    return {
      output: [],
      stdout: '',
      stderr: '',
      exitCode: 0,
    };
  }

  const tokenization = tokenizeShellCommand(rawCommand);

  if (tokenization.error) {
    return {
      output: [tokenization.error],
      stdout: '',
      stderr: `${tokenization.error}\n`,
      exitCode: 2,
      isError: true,
    };
  }

  const commandTokens: ParsedShellToken[] = [];
  const redirections: ShellRedirection[] = [];

  const syntaxFailure = (message: string): ShellExecutionResult => ({
    output: [message],
    stdout: '',
    stderr: `${message}\n`,
    exitCode: 2,
    isError: true,
  });

  for (let index = 0; index < tokenization.tokens.length; index += 1) {
    const token = tokenization.tokens[index]!;

    if (token.kind !== 'redirect') {
      commandTokens.push(token);
      continue;
    }

    let descriptor: 1 | 2 = 1;
    const previous = commandTokens[commandTokens.length - 1];

    if (
      previous &&
      !previous.quoted &&
      previous.end === token.start &&
      /^\d+$/.test(previous.value)
    ) {
      commandTokens.pop();

      if (previous.value !== '1' && previous.value !== '2') {
        return syntaxFailure(
          `bash: unsupported output descriptor ${previous.value}`,
        );
      }

      descriptor = previous.value === '2' ? 2 : 1;
    }

    const target = tokenization.tokens[index + 1];

    if (!target || target.kind !== 'word') {
      return syntaxFailure(
        `bash: syntax error near unexpected token ${
          target ? JSON.stringify(target.value) : '`newline\''
        }`,
      );
    }

    if (!target.value) {
      return syntaxFailure('bash: redirection target cannot be empty');
    }

    redirections.push({
      descriptor,
      append: token.value === '>>',
      target: target.value,
    });

    index += 1;
  }

  if (commandTokens.length === 0 && redirections.length === 0) {
    return {
      output: [],
      stdout: '',
      stderr: '',
      exitCode: 0,
    };
  }

  const files: Record<string, WorkspaceFile> = Object.create(null) as Record<
    string,
    WorkspaceFile
  >;

  for (const name of Object.keys(ctx.files)) {
    files[name] = { ...ctx.files[name]!, name };
  }

  const mutations: ShellFileMutation[] = [];

  const applyMutation = (mutation: ShellFileMutation): void => {
    mutations.push(mutation);

    if (mutation.type === 'delete') {
      delete files[mutation.fileName];
      return;
    }

    const existing = getOwnFile(files, mutation.fileName);

    if (mutation.type === 'touch' && existing) return;

    const content =
      mutation.type === 'append'
        ? (existing?.content ?? '') + (mutation.content ?? '')
        : mutation.type === 'touch'
          ? existing?.content ?? ''
          : mutation.content ?? '';

    files[mutation.fileName] = {
      ...existing,
      name: mutation.fileName,
      language: existing?.language ?? getLanguageForFile(mutation.fileName),
      content,
    } as WorkspaceFile;
  };

  const resolveName = (
    rawName: string,
    allowCreate: boolean,
  ): FileNameValidation => {
    const syntax = validateFileNameSyntax(rawName);
    if (!syntax.ok) return syntax;

    if (hasOwnFile(files, syntax.fileName)) return syntax;
    if (!allowCreate) return syntax;

    return validateNewFileName(syntax.fileName, files);
  };

  const destinationMutations: Partial<Record<1 | 2, ShellFileMutation>> = {};
  const openedRedirections = new Map<string, ShellFileMutation>();
  let openingError = '';

  for (const redirection of redirections) {
    const name = resolveName(redirection.target, true);

    if (!name.ok) {
      openingError = `bash: ${redirection.target}: ${name.error}\n`;
      break;
    }

    const existingRedirection = openedRedirections.get(name.fileName);

    if (existingRedirection) {
      if (!redirection.append) {
        existingRedirection.type = 'write';
        existingRedirection.content = '';
        const file = getOwnFile(files, name.fileName);
        if (file) file.content = '';
      }
      destinationMutations[redirection.descriptor] = existingRedirection;
    } else {
      const mutation: ShellFileMutation = {
        type: redirection.append ? 'append' : 'write',
        fileName: name.fileName,
        content: '',
      };
      openedRedirections.set(name.fileName, mutation);
      applyMutation(mutation);
      destinationMutations[redirection.descriptor] = mutation;
    }
  }

  const command = commandTokens[0]?.value ?? '';
  const args = commandTokens.slice(1).map((token) => token.value);

  const readFile = (
    target: string,
  ): { file?: WorkspaceFile; fileName?: string; error?: string } => {
    const validated = resolveName(target, false);

    if (!validated.ok) return { error: validated.error };

    const file = getOwnFile(files, validated.fileName);

    return file
      ? { file, fileName: validated.fileName }
      : { error: 'No such file or directory' };
  };

  const runCore = (): ShellCoreResult => {
    if (!command) return shellSuccess();

    switch (command) {
      case 'help':
        return shellSuccess(
          [
            'Elérhető parancsok:',
            '  ls [-lah] [--] [fájl...]       Munkaterület fájljainak listázása',
            '  cat [--] <fájl...>             Fájltartalom kiírása',
            '  head [-n N] [--] <fájl...>     Első N sor megjelenítése',
            '  wc [-lwcm] [--] <fájl...>      Sorok, szavak, bájtok vagy karakterek száma',
            '  touch [--] <fájl...>           Fájl létrehozása vagy frissítése',
            '  rm [-frR] [--] <fájl...>       Fájlok törlése',
            '  echo [-neE] <szöveg>           Szöveg kiírása',
            '  grep [-niFHh] [--] <minta> [fájl...]',
            '                                 Keresés JavaScript reguláris kifejezéssel',
            '  env                            Konfigurációs értékek és titkok megjelenítése',
            '  run                            Élő webes előnézet indítása',
            '  pwd | whoami | date | uname    Munkaterület és környezet adatai',
            '  clear                          Terminál kimenetének törlése',
            '  > fájl | >> fájl               Normál kimenet átirányítása',
            '  2> fájl | 2>> fájl             Hibakimenet átirányítása',
          ].join('\n') + '\n',
        );

      case 'clear':
        if (args.length) return shellFailure('clear: unexpected operand', 2);
        return shellSuccess('', { clear: true });

      case 'pwd':
        if (args.length) return shellFailure('pwd: unexpected operand', 2);
        return shellSuccess('/home/user/workspace\n');

      case 'whoami':
        if (args.length) return shellFailure('whoami: unexpected operand', 2);
        return shellSuccess('user\n');

      case 'date':
        if (args.length) return shellFailure('date: unsupported operand', 2);
        return shellSuccess(`${new Date().toUTCString()}\n`);

      case 'uname':
        if (args.some((argument) => argument !== '-a')) {
          return shellFailure('uname: only -a is supported', 2);
        }
        return shellSuccess(`${getRuntimePlatform()}\n`);

      case 'ls': {
        const parsed = parseCommandOptions('ls', args, 'lah');
        if (parsed.error) return shellFailure(parsed.error, 2);

        const names: string[] = [];
        const errors: string[] = [];

        if (parsed.operands.length) {
          for (const target of parsed.operands) {
            const cleanTarget = target.trim().replace(/^\.\/+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
            const trimmedTarget = cleanTarget === '.' ? '' : cleanTarget;
            const result = readFile(target);

            if (result.file && result.fileName) {
              names.push(result.fileName);
            } else if (trimmedTarget) {
              const prefix = `${trimmedTarget}/`;
              const dirMatches = Object.keys(files)
                .filter((name) => name.startsWith(prefix))
                .filter((name) => parsed.flags.has('a') || !name.slice(prefix.length).startsWith('.'))
                .sort((a, b) => a.localeCompare(b));
              if (dirMatches.length > 0) {
                names.push(...dirMatches);
              } else {
                errors.push(`ls: cannot access '${target}': ${result.error || 'No such file or directory'}`);
              }
            } else {
              names.push(
                ...Object.keys(files)
                  .filter((name) => parsed.flags.has('a') || !name.startsWith('.'))
                  .sort((a, b) => a.localeCompare(b)),
              );
            }
          }
        } else {
          names.push(
            ...Object.keys(files)
              .filter((name) => parsed.flags.has('a') || !name.startsWith('.'))
              .sort((a, b) => a.localeCompare(b)),
          );
        }

        const formatSize = (bytes: number): string => {
          if (!parsed.flags.has('h')) return String(bytes);

          const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
          let size = bytes;
          let unit = 0;

          while (size >= 1024 && unit < units.length - 1) {
            size /= 1024;
            unit += 1;
          }

          return `${unit === 0 ? size : size.toFixed(1)} ${units[unit]}`;
        };

        const stdout = parsed.flags.has('l')
          ? names
              .map((name) => {
                const file = files[name]!;
                const size = formatSize(
                  utf8Encoder.encode(file.content).length,
                ).padStart(10, ' ');

                return `${size}  ${file.language.padEnd(11, ' ')} ${name}\n`;
              })
              .join('')
          : names.length
            ? `${names.join('  ')}\n`
            : '';

        return {
          stdout,
          stderr: errors.length ? `${errors.join('\n')}\n` : '',
          exitCode: errors.length ? 1 : 0,
        };
      }

      case 'cat': {
        const parsed = parseCommandOptions('cat', args, '');
        if (parsed.error) return shellFailure(parsed.error, 2);

        if (!parsed.operands.length) {
          return shellFailure('cat: missing file operand');
        }

        let stdout = '';
        const errors: string[] = [];

        for (const target of parsed.operands) {
          const result = readFile(target);

          if (!result.file) {
            errors.push(`cat: ${target}: ${result.error}`);
          } else {
            stdout += result.file.content;
          }
        }

        return {
          stdout,
          stderr: errors.length ? `${errors.join('\n')}\n` : '',
          exitCode: errors.length ? 1 : 0,
        };
      }

      case 'head': {
        let count = 10;
        let optionsEnded = false;
        const targets: string[] = [];

        for (let index = 0; index < args.length; index += 1) {
          const argument = args[index]!;

          if (!optionsEnded && argument === '--') {
            optionsEnded = true;
            continue;
          }

          let countText: string | undefined;

          if (!optionsEnded && argument === '-n') {
            countText = args[++index];

            if (countText === undefined) {
              return shellFailure(
                "head: option requires an argument -- 'n'",
                2,
              );
            }
          } else if (!optionsEnded && /^-\d+$/.test(argument)) {
            countText = argument.slice(1);
          } else if (!optionsEnded && /^-n.+/.test(argument)) {
            countText = argument.slice(2);
          } else if (
            !optionsEnded &&
            argument.startsWith('-') &&
            argument !== '-'
          ) {
            return shellFailure(
              `head: invalid option ${JSON.stringify(argument)}`,
              2,
            );
          } else {
            targets.push(argument);
          }

          if (countText !== undefined) {
            const parsed = Number(countText);

            if (!/^\d+$/.test(countText) || !Number.isSafeInteger(parsed)) {
              return shellFailure(
                `head: invalid number of lines: ${JSON.stringify(countText)}`,
                2,
              );
            }

            count = parsed;
          }
        }

        if (!targets.length) {
          return shellFailure('head: missing file operand');
        }

        let stdout = '';
        let successfulFiles = 0;
        const errors: string[] = [];

        for (const target of targets) {
          const result = readFile(target);

          if (!result.file) {
            errors.push(`head: ${target}: ${result.error}`);
            continue;
          }

          if (targets.length > 1) {
            if (successfulFiles > 0) stdout += '\n';
            stdout += `==> ${target} <==\n`;
          }

          stdout += firstLines(result.file.content, count);
          successfulFiles += 1;
        }

        return {
          stdout,
          stderr: errors.length ? `${errors.join('\n')}\n` : '',
          exitCode: errors.length ? 1 : 0,
        };
      }

      case 'wc': {
        const parsed = parseCommandOptions('wc', args, 'lwcm');
        if (parsed.error) return shellFailure(parsed.error, 2);

        if (!parsed.operands.length) {
          return shellFailure('wc: missing file operand');
        }

        const selected = parsed.flags.size
          ? ['l', 'w', 'm', 'c'].filter((flag) => parsed.flags.has(flag))
          : ['l', 'w', 'c'];

        const totals = { l: 0, w: 0, m: 0, c: 0 };
        const output: string[] = [];
        const errors: string[] = [];
        let successCount = 0;

        for (const target of parsed.operands) {
          const result = readFile(target);

          if (!result.file) {
            errors.push(`wc: ${target}: ${result.error}`);
            continue;
          }

          const content = result.file.content;
          let lines = 0;
          let characters = 0;

          for (const character of content) {
            characters += 1;
            if (character === '\n') lines += 1;
          }

          const counts = {
            l: lines,
            w: content.trim() ? content.trim().split(/\s+/u).length : 0,
            m: characters,
            c: utf8Encoder.encode(content).length,
          };

          totals.l += counts.l;
          totals.w += counts.w;
          totals.m += counts.m;
          totals.c += counts.c;

          output.push(
            `${selected
              .map((flag) => String(counts[flag as keyof typeof counts]))
              .join(' ')} ${target}`,
          );

          successCount += 1;
        }

        if (parsed.operands.length > 1 && successCount > 0) {
          output.push(
            `${selected
              .map((flag) => String(totals[flag as keyof typeof totals]))
              .join(' ')} total`,
          );
        }

        return {
          stdout: output.length ? `${output.join('\n')}\n` : '',
          stderr: errors.length ? `${errors.join('\n')}\n` : '',
          exitCode: errors.length ? 1 : 0,
        };
      }

      case 'touch': {
        const parsed = parseCommandOptions('touch', args, '');
        if (parsed.error) return shellFailure(parsed.error, 2);

        if (!parsed.operands.length) {
          return shellFailure('touch: missing file operand');
        }

        const errors: string[] = [];

        for (const target of parsed.operands) {
          const validated = resolveName(target, true);

          if (!validated.ok) {
            errors.push(`touch: ${target}: ${validated.error}`);
            continue;
          }

          if (hasOwnFile(files, validated.fileName)) {
            applyMutation({
              type: 'touch',
              fileName: validated.fileName,
            });
          } else {
            applyMutation({
              type: 'write',
              fileName: validated.fileName,
              content: '',
            });
          }
        }

        return {
          stdout: '',
          stderr: errors.length ? `${errors.join('\n')}\n` : '',
          exitCode: errors.length ? 1 : 0,
        };
      }

      case 'rm': {
        const parsed = parseCommandOptions('rm', args, 'frR');
        if (parsed.error) return shellFailure(parsed.error, 2);

        const force = parsed.flags.has('f');
        const recursive = parsed.flags.has('r') || parsed.flags.has('R');

        if (!parsed.operands.length) {
          return force ? shellSuccess() : shellFailure('rm: missing operand');
        }

        const errors: string[] = [];

        for (const target of parsed.operands) {
          const dirPrefixTarget = target.trim().replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
          if (recursive && dirPrefixTarget && !dirPrefixTarget.includes('..') && !hasOwnFile(files, dirPrefixTarget)) {
            const prefix = `${dirPrefixTarget}/`;
            const nested = Object.keys(files).filter((name) => name.startsWith(prefix));
            if (nested.length > 0) {
              for (const nestedName of nested) {
                applyMutation({ type: 'delete', fileName: nestedName });
              }
              continue;
            }
          }

          const validated = resolveName(target, false);

          if (!validated.ok) {
            errors.push(`rm: cannot remove '${target}': ${validated.error}`);
            continue;
          }

          if (!hasOwnFile(files, validated.fileName)) {
            if (!force) {
              errors.push(
                `rm: cannot remove '${target}': No such file or directory`,
              );
            }
            continue;
          }

          applyMutation({
            type: 'delete',
            fileName: validated.fileName,
          });
        }

        return {
          stdout: '',
          stderr: errors.length ? `${errors.join('\n')}\n` : '',
          exitCode: errors.length ? 1 : 0,
        };
      }

      case 'echo': {
        let newline = true;
        let escapes = false;
        let index = 0;

        while (index < args.length && /^-[neE]+$/.test(args[index]!)) {
          for (const flag of args[index]!.slice(1)) {
            if (flag === 'n') newline = false;
            if (flag === 'e') escapes = true;
            if (flag === 'E') escapes = false;
          }
          index += 1;
        }

        const text = args.slice(index).join(' ');
        const decoded = escapes
          ? decodeEchoEscapes(text)
          : { text, stop: false };

        return shellSuccess(
          decoded.text + (newline && !decoded.stop ? '\n' : ''),
        );
      }

      case 'grep': {
        const parsed = parseCommandOptions('grep', args, 'niFHh');
        if (parsed.error) return shellFailure(parsed.error, 2);

        if (!parsed.operands.length) {
          return shellFailure('grep: missing search pattern', 2);
        }

        const pattern = parsed.operands[0]!;
        const targets =
          parsed.operands.length > 1
            ? parsed.operands.slice(1)
            : Object.keys(files).sort((a, b) => a.localeCompare(b));

        const ignoreCase = parsed.flags.has('i');
        const fixed = parsed.flags.has('F');
        let expression: RegExp | undefined;

        if (!fixed) {
          try {
            expression = new RegExp(pattern, ignoreCase ? 'i' : '');
          } catch (error) {
            return shellFailure(
              `grep: invalid regular expression: ${
                error instanceof Error ? error.message : String(error)
              }`,
              2,
            );
          }
        }

        const needle = ignoreCase ? pattern.toLowerCase() : pattern;
        const showNames =
          !parsed.flags.has('h') &&
          (parsed.flags.has('H') ||
            parsed.operands.length === 1 ||
            targets.length > 1);

        const output: string[] = [];
        const errors: string[] = [];

        for (const target of targets) {
          const result = readFile(target);

          if (!result.file) {
            errors.push(`grep: ${target}: ${result.error}`);
            continue;
          }

          const lines = fileLines(result.file.content);

          for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index]!;
            const matches = fixed
              ? (ignoreCase ? line.toLowerCase() : line).includes(needle)
              : expression!.test(line);

            if (!matches) continue;

            let prefix = '';
            if (showNames) prefix += `${target}:`;
            if (parsed.flags.has('n')) prefix += `${index + 1}:`;

            output.push(`${prefix}${line}\n`);
          }
        }

        return {
          stdout: output.join(''),
          stderr: errors.length ? `${errors.join('\n')}\n` : '',
          exitCode: errors.length ? 2 : output.length ? 0 : 1,
        };
      }

      case 'env': {
        if (args.length) return shellFailure('env: unsupported operand', 2);
        const byKey = new Map<string, { value: string; isConfig: boolean }>();
        for (const pair of parseDotenvEntries(files['.env']?.content ?? '')) {
          byKey.set(pair.key, { value: pair.value, isConfig: true });
        }
        for (const secret of ctx.secrets) {
          byKey.set(secret.key, { value: secret.value, isConfig: Boolean(secret.isConfig) });
        }
        return shellSuccess(
          Array.from(byKey.entries())
            .map(([k, v]) => (v.isConfig ? `${k}=${v.value}\n` : `${k}=[REDACTED_SECRET]\n`))
            .join(''),
        );
      }

      case 'run':
        if (args.length) return shellFailure('run: váratlan paraméter', 2);

        return shellSuccess('Élő webes előnézet indítása az index.html fájlból...\n', {
          runPreview: true,
        });

      default:
        return shellFailure(
          `bash: ${command}: a parancs nem található. Írd be a „help” parancsot az elérhető parancsokhoz.`,
          127,
        );
    }
  };

  const result = openingError ? shellFailure(openingError) : runCore();

  let stdout = result.stdout;
  let stderr = result.stderr;

  const stdoutMutation = destinationMutations[1];
  const stderrMutation = destinationMutations[2];

  if (stdoutMutation !== undefined) {
    if (stdout && hasOwnFile(files, stdoutMutation.fileName)) {
      stdoutMutation.content = (stdoutMutation.content ?? '') + stdout;
      files[stdoutMutation.fileName]!.content += stdout;
    }
    stdout = '';
  }

  if (stderrMutation !== undefined) {
    if (stderr && hasOwnFile(files, stderrMutation.fileName)) {
      stderrMutation.content = (stderrMutation.content ?? '') + stderr;
      files[stderrMutation.fileName]!.content += stderr;
    }
    stderr = '';
  }

  const execution: ShellExecutionResult = {
    output: [...terminalLines(stdout), ...terminalLines(stderr)],
    stdout,
    stderr,
    exitCode: result.exitCode,
    isError:
      Boolean(result.stderr) || (command !== 'grep' && result.exitCode !== 0),
  };

  if (result.clear) execution.clear = true;
  if (result.runPreview) execution.runPreview = true;

  if (mutations.length) {
    execution.fileMutation = mutations[0];
    execution.fileMutations = mutations;
  }

  return execution;
}

export function filterCommandItems<
  T extends { label: string; description: string },
>(items: T[], query: string): T[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return items;

  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(normalizedQuery) ||
      item.description.toLowerCase().includes(normalizedQuery),
  );
}

function sanitizeAgentFileName(raw: string): string | null {
  const validated = validateFileNameSyntax(raw);
  return validated.ok ? validated.fileName : null;
}

interface AgentFence {
  marker: '`' | '~';
  length: number;
}

function getOpeningFence(line: string): AgentFence | undefined {
  const match = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) return undefined;

  const markerText = match[1]!;
  const marker = markerText[0] as '`' | '~';

  if (marker === '`' && match[2]!.includes('`')) return undefined;

  return { marker, length: markerText.length };
}

function isClosingFence(line: string, fence: AgentFence): boolean {
  const match = line.match(/^[ \t]{0,3}(`+|~+)[ \t]*$/);
  if (!match) return false;

  const markerText = match[1]!;
  return markerText[0] === fence.marker && markerText.length >= fence.length;
}

function stripOptionalFences(raw: string, partial = false): string {
  const normalized = raw.replace(/\r\n/g, '\n');
  const firstNewline = normalized.indexOf('\n');

  if (firstNewline === -1) {
    const fence = getOpeningFence(normalized);
    return partial && fence ? '' : normalized;
  }

  const firstLine = normalized.slice(0, firstNewline);
  const fence = getOpeningFence(firstLine);

  if (!fence) {
    return normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  }

  const body = normalized.slice(firstNewline + 1);
  const lines = body.split('\n');

  let lastIndex = lines.length - 1;

  while (lastIndex >= 0 && /^[ \t]*$/.test(lines[lastIndex]!)) {
    lastIndex -= 1;
  }

  if (lastIndex >= 0 && isClosingFence(lines[lastIndex]!, fence)) {
    let closedEarlier = false;
    for (let index = 0; index < lastIndex; index += 1) {
      if (isClosingFence(lines[index]!, fence)) {
        closedEarlier = true;
        break;
      }
    }
    if (!closedEarlier) {
      return lines.slice(0, lastIndex).join('\n');
    }
    return normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  }

  if (partial) {
    let closedEarlier = false;
    for (let index = 0; index < lines.length; index += 1) {
      if (isClosingFence(lines[index]!, fence)) {
        closedEarlier = true;
        break;
      }
    }
    if (!closedEarlier) {
      return body;
    }
  }

  return normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
}

interface AgentResponseLine {
  text: string;
  start: number;
  end: number;
}

function splitResponseLines(text: string): AgentResponseLine[] {
  const lines: AgentResponseLine[] = [];
  let start = 0;

  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline + 1;

    lines.push({
      text: text.slice(start, newline === -1 ? text.length : newline),
      start,
      end,
    });

    start = end;
  }

  return lines;
}

function parseAgentHeader(line: string): string | undefined {
  const match = line.match(/^<<<FILE:(.+)>>>[ \t]*$/);
  return match?.[1];
}

function splitPackageListSpecifiers(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let bracketDepth = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;

    if (bracketDepth === 0 && /[\s,]/.test(ch)) {
      if (current.trim()) tokens.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) tokens.push(current.trim());
  return tokens;
}

function parseAgentActionLine(
  line: string,
  index: number,
): import('../types/workspace').AgentActionItem | undefined {
  const pyMatch = line.match(/^<<<INSTALL_PYTHON:([^\n]+?)>>>[ \t]*$/);
  if (pyMatch?.[1]) {
    const pythonVersion = pyMatch[1].trim();
    if (!pythonVersion) return undefined;
    return {
      id: `act-py-${index}-${pythonVersion}`,
      kind: 'installPythonVersion',
      label: `Python ${pythonVersion} telepítése (uv)`,
      pythonVersion,
    };
  }

  const nixMatch = line.match(/^<<<INSTALL_NIX:([^\n]+?)>>>[ \t]*$/);
  if (nixMatch?.[1]) {
    const packages = splitPackageListSpecifiers(nixMatch[1]);
    if (packages.length === 0) return undefined;
    return {
      id: `act-nix-${index}`,
      kind: 'installNix',
      label: `Nix telepítés: ${packages.join(', ')}`,
      packages,
    };
  }

  const runtimeMatch = line.match(/^<<<INSTALL_RUNTIME:([^\n]+?)>>>[ \t]*$/);
  if (runtimeMatch?.[1]) {
    const runtime = runtimeMatch[1].trim();
    if (!runtime) return undefined;
    return {
      id: `act-rt-${index}-${runtime}`,
      kind: 'installRuntime',
      label: `Futtatókörnyezet telepítése: ${runtime}`,
      runtime,
    };
  }

  const pkgMatch = line.match(/^<<<INSTALL_PACKAGES:([^:\n]+):([^\n]+?)>>>[ \t]*$/);
  if (pkgMatch?.[1] && pkgMatch?.[2]) {
    const rawMgr = pkgMatch[1].trim().toLowerCase();
    const manager =
      rawMgr === 'pip' ||
      rawMgr === 'uv' ||
      rawMgr === 'npm' ||
      rawMgr === 'cargo' ||
      rawMgr === 'go' ||
      rawMgr === 'nix'
        ? rawMgr
        : undefined;
    const packages = splitPackageListSpecifiers(pkgMatch[2]);
    if (!manager || packages.length === 0) return undefined;
    return {
      id: `act-pkg-${index}-${manager}`,
      kind: 'installPackages',
      label: `${manager} telepítés: ${packages.join(', ')}`,
      manager,
      packages,
    };
  }

  const cmdMatch = line.match(/^<<<RUN_COMMAND:([^\n]+?)>>>[ \t]*$/);
  if (cmdMatch?.[1]) {
    const command = cmdMatch[1].trim();
    if (!command) return undefined;
    return {
      id: `act-cmd-${index}`,
      kind: 'runCommand',
      label: `Futtatás: ${command}`,
      command,
    };
  }

  return undefined;
}

export function detectProjectRunCommand(
  files: Record<string, WorkspaceFile>,
): string {
  const pkgFile = getOwnFile(files, 'package.json');
  if (pkgFile) {
    try {
      const parsed = JSON.parse(pkgFile.content) as {
        scripts?: Record<string, unknown>;
        main?: unknown;
      };
      if (parsed && typeof parsed === 'object') {
        if (parsed.scripts && typeof parsed.scripts.dev === 'string' && parsed.scripts.dev.trim()) {
          return 'npm run dev';
        }
        if (parsed.scripts && typeof parsed.scripts.start === 'string' && parsed.scripts.start.trim()) {
          return 'npm start';
        }
        if (typeof parsed.main === 'string' && parsed.main.trim()) {
          return `node "${parsed.main.trim()}"`;
        }
      }
    } catch {
    }
  }

  if (hasOwnFile(files, 'main.py')) return 'python3 -u main.py';
  if (hasOwnFile(files, 'app.py')) return 'python3 -u app.py';
  if (hasOwnFile(files, 'go.mod') || hasOwnFile(files, 'main.go')) return 'go run .';
  if (hasOwnFile(files, 'Cargo.toml')) return 'cargo run';
  if (hasOwnFile(files, 'build.zig')) return 'zig build run';

  const names = Object.keys(files).sort((a, b) => a.localeCompare(b));
  const firstPy = names.find((n) => n.endsWith('.py'));
  if (firstPy) return `python3 -u "${firstPy}"`;

  const firstJs = names.find((n) => /\.(?:mjs|cjs|js)$/i.test(n));
  if (firstJs) return `node "${firstJs}"`;

  const firstTs = names.find((n) => /\.tsx?$/i.test(n));
  if (firstTs) return `npx tsx "${firstTs}"`;

  const firstGo = names.find((n) => n.endsWith('.go'));
  if (firstGo) return `go run "${firstGo}"`;

  const firstZig = names.find((n) => n.endsWith('.zig'));
  if (firstZig) return `zig run "${firstZig}"`;

  if (hasOwnFile(files, 'index.html')) return 'python3 -m http.server 3000';

  return 'python3 -u main.py';
}

const PYTHON_WEB_IMPORT_RE =
  /(?:^|\n)\s*(?:from|import)\s+(flask|fastapi|uvicorn|gunicorn|streamlit|gradio|django|http\.server|socketserver|bottle|tornado|aiohttp|nicegui|dash|quart|starlette|sanic|panel|bokeh|waitress|hypercorn|falcon|cherrypy|reflex|flet|pywebio|shiny|webapp2)\b/;

const JS_WEB_SERVER_RE =
  /(?:\b(?:require\s*\(\s*['"](?:express|fastify|koa|hono|http|https)['"]\s*\)|from\s+['"](?:express|fastify|koa|hono|node:http|node:https|http|https)['"])|createServer\s*\()/;

const WEB_RUN_COMMAND_RE =
  /\b(http\.server|uvicorn|gunicorn|flask|streamlit|gradio|fastapi|django|nicegui|dash|panel|bokeh|npm\s+run\s+dev|npm\s+start|vite|next\s+dev|npx\s+serve)\b/i;

const PKG_WEB_SCRIPT_RE =
  /\b(vite|next|nuxt|astro|remix|webpack|parcel|serve|http-server|live-server|express|fastify|uvicorn|gunicorn|flask|streamlit|gradio|nodemon|tsx\s+watch|node\s+server)\b/i;

export function isLikelyWebProject(
  files: Record<string, WorkspaceFile>,
  runCommand = '',
): boolean {
  if (runCommand && WEB_RUN_COMMAND_RE.test(runCommand)) {
    return true;
  }

  if (hasOwnFile(files, 'index.html')) {
    return true;
  }

  const pkgFile = getOwnFile(files, 'package.json');
  if (pkgFile) {
    try {
      const parsed = JSON.parse(pkgFile.content) as {
        scripts?: Record<string, unknown>;
      };
      const devScript = typeof parsed?.scripts?.dev === 'string' ? parsed.scripts.dev : '';
      const startScript = typeof parsed?.scripts?.start === 'string' ? parsed.scripts.start : '';
      if (PKG_WEB_SCRIPT_RE.test(devScript) || PKG_WEB_SCRIPT_RE.test(startScript)) {
        return true;
      }
    } catch {
    }
  }

  for (const [rawName, file] of Object.entries(files)) {
    const name = rawName.replace(/^\/+/, '');
    if (name.includes('node_modules/') || name.startsWith('.')) continue;
    const content = typeof file?.content === 'string' ? file.content : '';
    if (!content) continue;
    if (name.endsWith('.py') && PYTHON_WEB_IMPORT_RE.test(content)) {
      return true;
    }
    if (
      (name.endsWith('.js') ||
        name.endsWith('.ts') ||
        name.endsWith('.mjs') ||
        name.endsWith('.cjs')) &&
      JS_WEB_SERVER_RE.test(content)
    ) {
      return true;
    }
    if (
      name.endsWith('.go') &&
      /("net\/http"|github\.com\/(?:gin-gonic\/gin|gofiber\/fiber|labstack\/echo))/.test(content)
    ) {
      return true;
    }
    if (
      name.endsWith('.rs') &&
      /\b(actix_web|axum|rocket|warp|tide)\b/.test(content)
    ) {
      return true;
    }
  }

  return false;
}

export function parseAgentFileEdits(responseText: string): {
  cleanText: string;
  edits: AgentFileEdit[];
  actions: import('../types/workspace').AgentActionItem[];
} {
  const normalizedInput = responseText.replace(/\r\n/g, '\n');
  const lines = splitResponseLines(normalizedInput);
  const edits = new Map<string, AgentFileEdit>();
  const actions: import('../types/workspace').AgentActionItem[] = [];
  const ranges: { start: number; end: number }[] = [];
  let proseFence: AgentFence | undefined;

  const addEdit = (
    fileName: string,
    body: string,
    partial: boolean,
  ): void => {
    const edit: AgentFileEdit = {
      fileName,
      content: stripOptionalFences(body, partial).replace(
        /^\\(<<<(?:END_FILE|FILE:[^\n]*)>>>[ \t]*)$/gm,
        '$1',
      ),
    };

    if (partial) edit.partial = true;
    edits.set(fileName, edit);
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;

    if (proseFence) {
      if (isClosingFence(line.text, proseFence)) proseFence = undefined;
      continue;
    }

    const action = parseAgentActionLine(line.text, index);
    if (action) {
      actions.push({ ...action, status: 'idle' });
      ranges.push({ start: line.start, end: line.end });
      continue;
    }

    const rawName = parseAgentHeader(line.text);

    if (rawName === undefined) {
      proseFence = getOpeningFence(line.text);
      continue;
    }

    const fileName = sanitizeAgentFileName(rawName);
    const bodyStart = line.end;
    let bodyFence: AgentFence | undefined;
    let endIndex = -1;
    let nextHeaderIndex = -1;

    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const candidate = lines[cursor]!;

      if (bodyFence) {
        if (isClosingFence(candidate.text, bodyFence)) {
          bodyFence = undefined;
        }
        continue;
      }

      if (/^<<<END_FILE>>>[ \t]*$/.test(candidate.text)) {
        endIndex = cursor;
        break;
      }

      if (parseAgentHeader(candidate.text) !== undefined) {
        nextHeaderIndex = cursor;
        break;
      }

      bodyFence = getOpeningFence(candidate.text);
    }

    if (endIndex !== -1) {
      const ending = lines[endIndex]!;

      if (fileName) {
        addEdit(
          fileName,
          normalizedInput.slice(bodyStart, ending.start),
          false,
        );
      }

      ranges.push({ start: line.start, end: ending.end });
      index = endIndex;
      continue;
    }

    const end =
      nextHeaderIndex === -1
        ? normalizedInput.length
        : lines[nextHeaderIndex]!.start;

    if (fileName) {
      addEdit(fileName, normalizedInput.slice(bodyStart, end), true);
    }

    ranges.push({ start: line.start, end });

    if (nextHeaderIndex !== -1) {
      index = nextHeaderIndex - 1;
    } else {
      break;
    }
  }

  let cleanText = '';
  let position = 0;

  for (const range of ranges) {
    cleanText += normalizedInput.slice(position, range.start);
    position = range.end;
  }

  cleanText += normalizedInput.slice(position);

  return {
    cleanText: cleanText.trim(),
    edits: Array.from(edits.values()),
    actions,
  };
}

export function validateEnvVarKey(
  raw: string,
): { ok: true; key: string } | { ok: false; error: string } {
  if (raw.includes('\0')) {
    return {
      ok: false,
      error: 'A változó kulcsa nem tartalmazhat NUL karaktert.',
    };
  }

  const trimmed = raw.trim();

  if (!trimmed) {
    return { ok: false, error: 'Add meg a változó kulcsnevét.' };
  }

  if (trimmed.includes('=')) {
    return {
      ok: false,
      error: 'A változó kulcsa nem tartalmazhat "=" jelet. Az értéket az érték mezőbe írd.',
    };
  }

  if (/[\x01-\x08\x0e-\x1f\x7f]/.test(raw)) {
    return {
      ok: false,
      error: 'A változó kulcsa nem tartalmazhat vezérlőkaraktereket.',
    };
  }

  const key = trimmed.replace(/\s+/g, '_');

  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    return {
      ok: false,
      error:
        'Csak betűket, számokat és aláhúzást használj, és betűvel vagy „_” jellel kezdődjön.',
    };
  }

  if (key.length > 128) {
    return {
      ok: false,
      error: 'A változó kulcsa legfeljebb 128 karakter lehet.',
    };
  }

  return { ok: true, key };
}

export function normalizeAndValidatePublishDomain(
  raw: string,
): { ok: true; url: string; host: string } | { ok: false; error: string } {
  if (/[\0-\x1f\x7f]/.test(raw)) {
    return {
      ok: false,
      error: 'Az elsődleges domain nem tartalmazhat vezérlőkaraktereket.',
    };
  }

  const trimmed = raw.trim();

  if (!trimmed) {
    return { ok: false, error: 'Adj meg egy app azonosítót vagy domaint.' };
  }

  if (/\s/.test(trimmed)) {
    return { ok: false, error: 'Az elsődleges domain nem tartalmazhat szóközt.' };
  }

  if (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) &&
    !/^https?:\/\//i.test(trimmed)
  ) {
    return {
      ok: false,
      error: 'Csak a http:// és https:// előtagok támogatottak.',
    };
  }

  const withoutScheme = trimmed
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');

  if (!withoutScheme || /[\/\\?#@]/.test(withoutScheme)) {
    return {
      ok: false,
      error:
        'Adj meg érvényes hostnevet útvonal, lekérdezési karakterlánc és hitelesítő adatok nélkül.',
    };
  }

  if (withoutScheme.includes('%')) {
    return {
      ok: false,
      error: 'URL-kódolt karakterek nélkül add meg a domainnevet.',
    };
  }

  let parsed: URL;

  try {
    parsed = new URL(`https://${withoutScheme}`);
  } catch {
    return {
      ok: false,
      error: 'Adj meg egy érvényes domainnevet (pl. my-app.example.com).',
    };
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    return {
      ok: false,
      error:
        'Adj meg érvényes hostnevet útvonal, lekérdezési karakterlánc és hitelesítő adatok nélkül.',
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  const slugExpression = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/;
  const domainExpression =
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

  if (
    hostname.length > 253 ||
    /^\d+$/.test(hostname) ||
    /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ||
    /\.\d+$/.test(hostname) ||
    (hostname !== 'localhost' &&
      !slugExpression.test(hostname) &&
      !domainExpression.test(hostname))
  ) {
    return {
      ok: false,
      error: 'Adj meg egy app azonosítót (pl. sajat-app) vagy domainnevet (pl. sajat-app.example.com).',
    };
  }

  if (withoutScheme.endsWith(':')) {
    return {
      ok: false,
      error: 'Adj meg érvényes portszámot a kettőspont után.',
    };
  }

  const portMatch = withoutScheme.match(/:(\d+)$/);
  if (portMatch) {
    const portNum = Number(portMatch[1]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return {
        ok: false,
        error: 'A portszámnak 1 és 65535 közé kell esnie.',
      };
    }
  }

  const host = parsed.port ? `${hostname}:${parsed.port}` : hostname;

  return {
    ok: true,
    host,
    url: `https://${host}`,
  };
}

export interface WorkspaceMetrics {
  fileCount: number;
  totalLines: number;
  totalBytes: number;
  formattedSize: string;
}

export function computeWorkspaceMetrics(
  files: Record<string, WorkspaceFile>,
): WorkspaceMetrics {
  const names = Object.keys(files);
  let totalBytes = 0;
  let totalLines = 0;

  for (const name of names) {
    const file = files[name]!;
    totalBytes += utf8Encoder.encode(file.content).length;

    let lines = 1;

    for (let index = 0; index < file.content.length; index += 1) {
      if (file.content.charCodeAt(index) === 10) lines += 1;
    }

    totalLines += lines;
  }

  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let size = totalBytes;
  let unit = 0;

  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }

  return {
    fileCount: names.length,
    totalLines,
    totalBytes,
    formattedSize: `${unit === 0 ? size : size.toFixed(1)} ${units[unit]}`,
  };
}

const STANDARD_CONFIG_FILES = new Set([
  'flake.nix',
  'flake.lock',
  'shell.nix',
  'default.nix',
  'replit.nix',
  '.replit',
  'Dockerfile',
  'pyproject.toml',
  'uv.lock',
]);

export function getNixConfigFileNames(
  files: Record<string, WorkspaceFile>,
): string[] {
  return Object.keys(files)
    .filter(
      (name) =>
        STANDARD_CONFIG_FILES.has(name) ||
        name.toLowerCase().endsWith('.nix'),
    )
    .sort((a, b) => a.localeCompare(b));
}

function uint8ToBase64(bytes: Uint8Array): string {
  const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const chunks: string[] = [];
  const length = bytes.length;
  let index = 0;

  while (index + 2 < length) {
    const triplet =
      ((bytes[index] ?? 0) << 16) |
      ((bytes[index + 1] ?? 0) << 8) |
      (bytes[index + 2] ?? 0);

    chunks.push(
      alphabet[(triplet >> 18) & 63]! +
        alphabet[(triplet >> 12) & 63]! +
        alphabet[(triplet >> 6) & 63]! +
        alphabet[triplet & 63]!,
    );
    index += 3;
  }

  const remaining = length - index;

  if (remaining === 1) {
    const value = bytes[index] ?? 0;
    chunks.push(
      alphabet[(value >> 2) & 63]! + alphabet[(value & 3) << 4]! + '==',
    );
  } else if (remaining === 2) {
    const value = ((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0);
    chunks.push(
      alphabet[(value >> 10) & 63]! +
        alphabet[(value >> 4) & 63]! +
        alphabet[(value & 15) << 2]! +
        '=',
    );
  }

  return chunks.join('');
}

export function encodeOpenSshEd25519PublicKey(
  rawPublicKey: Uint8Array,
  comment = '',
): string {
  if (rawPublicKey.length !== 32) {
    throw new Error('Ed25519 raw public key must be exactly 32 bytes.');
  }

  const keyType = utf8Encoder.encode('ssh-ed25519');
  const wire = new Uint8Array(4 + keyType.length + 4 + rawPublicKey.length);
  const view = new DataView(wire.buffer);
  view.setUint32(0, keyType.length, false);
  wire.set(keyType, 4);
  view.setUint32(4 + keyType.length, rawPublicKey.length, false);
  wire.set(rawPublicKey, 8 + keyType.length);

  const cleanComment = comment.trim().replace(/[\r\n]+/g, ' ');
  return cleanComment
    ? `ssh-ed25519 ${uint8ToBase64(wire)} ${cleanComment}`
    : `ssh-ed25519 ${uint8ToBase64(wire)}`;
}

export function encodePkcs8PrivateKeyPem(pkcs8: Uint8Array): string {
  const b64 = uint8ToBase64(pkcs8);
  const wrapped = b64.match(/.{1,64}/g)?.join('\n') ?? b64;
  return `-----BEGIN PRIVATE KEY-----\n${wrapped}\n-----END PRIVATE KEY-----`;
}

export type BulkSecretFormat = 'json' | 'env';

export interface ParsedBulkSecretEntry {
  key: string;
  value: string;
}

export type BulkSecretParseResult =
  | {
      ok: true;
      format: BulkSecretFormat;
      entries: ParsedBulkSecretEntry[];
      formatted: string;
    }
  | {
      ok: false;
      format: BulkSecretFormat;
      error: string;
    };

function formatEnvValue(value: string): string {
  if (value === '') return '""';
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value) && !value.includes('#')) {
    return value;
  }
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

export function formatBulkSecrets(
  entries: ParsedBulkSecretEntry[],
  format: BulkSecretFormat,
): string {
  if (format === 'json') {
    const obj: Record<string, string> = {};
    for (const entry of entries) {
      obj[entry.key] = entry.value;
    }
    return JSON.stringify(obj, null, 2);
  }
  return entries.map((entry) => `${entry.key}=${formatEnvValue(entry.value)}`).join('\n');
}

function unescapeDoubleQuotedEnv(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[i + 1]!;
    i += 1;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === '"') out += '"';
    else if (next === '\\') out += '\\';
    else out += next;
  }
  return out;
}

function stripTrailingEnvComment(raw: string): string {
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '#' && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function stringifyJsonSecretValue(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return JSON.stringify(val);
}

function detectBulkFormat(trimmed: string, preferred: 'auto' | BulkSecretFormat): BulkSecretFormat {
  if (preferred !== 'auto') return preferred;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return 'json';
  }
  return 'env';
}

export function parseBulkSecretsInput(
  raw: string,
  preferred: 'auto' | BulkSecretFormat = 'auto',
): BulkSecretParseResult {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const trimmed = normalized.trim();
  const detected = detectBulkFormat(trimmed, preferred);

  if (!trimmed) {
    return {
      ok: true,
      format: detected,
      entries: [],
      formatted: detected === 'json' ? '{}' : '',
    };
  }

  if (detected === 'json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {
        ok: false,
        format: 'json',
        error: 'Érvénytelen JSON szintaxis. Használj {"KULCS": "érték"} formátumot.',
      };
    }

    const rawPairs: Array<{ key: string; value: unknown }> = [];
    if (Array.isArray(parsed)) {
      for (let i = 0; i < parsed.length; i += 1) {
        const item = parsed[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          return {
            ok: false,
            format: 'json',
            error: `A(z) ${i + 1}. tömbelemnek objektumnak kell lennie ("key" és "value" mezőkkel).`,
          };
        }
        const record = item as Record<string, unknown>;
        const k = record.key ?? record.name;
        if (typeof k !== 'string') {
          return {
            ok: false,
            format: 'json',
            error: `A(z) ${i + 1}. elemből hiányzik a szöveges "key" mező.`,
          };
        }
        rawPairs.push({ key: k, value: record.value ?? '' });
      }
    } else if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        rawPairs.push({ key: k, value: v });
      }
    } else {
      return {
        ok: false,
        format: 'json',
        error: 'A JSON tartalomnak kulcs-érték objektumnak (pl. {"API_KEY": "..."}) kell lennie.',
      };
    }

    const byKey = new Map<string, ParsedBulkSecretEntry>();
    for (const pair of rawPairs) {
      const check = validateEnvVarKey(pair.key);
      if (!check.ok) {
        return {
          ok: false,
          format: 'json',
          error: `Érvénytelen kulcs (${pair.key}): ${check.error}`,
        };
      }
      byKey.set(check.key, {
        key: check.key,
        value: stringifyJsonSecretValue(pair.value),
      });
    }

    const entries = Array.from(byKey.values());
    return {
      ok: true,
      format: 'json',
      entries,
      formatted: formatBulkSecrets(entries, 'json'),
    };
  }

  const byKey = new Map<string, ParsedBulkSecretEntry>();
  let idx = 0;
  let lineNo = 1;
  const len = normalized.length;

  while (idx < len) {
    while (idx < len && (normalized[idx] === ' ' || normalized[idx] === '\t')) {
      idx += 1;
    }
    if (idx >= len) break;
    if (normalized[idx] === '\n') {
      idx += 1;
      lineNo += 1;
      continue;
    }
    if (normalized[idx] === '#') {
      while (idx < len && normalized[idx] !== '\n') idx += 1;
      continue;
    }

    const currentLine = lineNo;
    if (normalized.startsWith('export', idx) && /[ \t]/.test(normalized[idx + 6] ?? '')) {
      idx += 6;
      while (idx < len && (normalized[idx] === ' ' || normalized[idx] === '\t')) {
        idx += 1;
      }
    }

    const eqIdx = normalized.indexOf('=', idx);
    const nlIdx = normalized.indexOf('\n', idx);
    if (eqIdx === -1 || (nlIdx !== -1 && eqIdx > nlIdx)) {
      return {
        ok: false,
        format: 'env',
        error: `Hiányzó "=" jel a(z) ${currentLine}. sorban (.env formátum: KULCS=érték).`,
      };
    }

    const rawKey = normalized.slice(idx, eqIdx);
    const keyCheck = validateEnvVarKey(rawKey);
    if (!keyCheck.ok) {
      return {
        ok: false,
        format: 'env',
        error: `${currentLine}. sor (${rawKey.trim()}): ${keyCheck.error}`,
      };
    }

    idx = eqIdx + 1;
    while (idx < len && (normalized[idx] === ' ' || normalized[idx] === '\t')) {
      idx += 1;
    }

    let value = '';
    const quote = normalized[idx];
    if (quote === '"' || quote === "'") {
      idx += 1;
      const start = idx;
      let closed = false;
      while (idx < len) {
        const ch = normalized[idx]!;
        if (ch === '\n') lineNo += 1;
        if (quote === '"' && ch === '\\' && idx + 1 < len) {
          if (normalized[idx + 1] === '\n') lineNo += 1;
          idx += 2;
          continue;
        }
        if (ch === quote) {
          const inner = normalized.slice(start, idx);
          value = quote === '"' ? unescapeDoubleQuotedEnv(inner) : inner;
          idx += 1;
          closed = true;
          break;
        }
        idx += 1;
      }
      if (!closed) {
        return {
          ok: false,
          format: 'env',
          error: `Lezáratlan idézőjel a(z) ${currentLine}. sorban (${keyCheck.key}).`,
        };
      }
      while (idx < len && (normalized[idx] === ' ' || normalized[idx] === '\t')) {
        idx += 1;
      }
      if (idx < len && normalized[idx] === '#') {
        while (idx < len && normalized[idx] !== '\n') idx += 1;
      }
      if (idx < len && normalized[idx] !== '\n') {
        return {
          ok: false,
          format: 'env',
          error: `Váratlan karakter az idézőjel után a(z) ${currentLine}. sorban (${keyCheck.key}).`,
        };
      }
    } else {
      const endOfLine = normalized.indexOf('\n', idx);
      const rawLineVal = endOfLine === -1 ? normalized.slice(idx) : normalized.slice(idx, endOfLine);
      value = stripTrailingEnvComment(rawLineVal);
      idx = endOfLine === -1 ? len : endOfLine;
    }

    byKey.set(keyCheck.key, { key: keyCheck.key, value });
  }

  const entries = Array.from(byKey.values());
  return {
    ok: true,
    format: 'env',
    entries,
    formatted: formatBulkSecrets(entries, 'env'),
  };
}

function hashPreviewContent(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${input.length}:${(hash >>> 0).toString(36)}`;
}

export function computePreviewAssetSignature(
  files: Record<string, WorkspaceFile>,
): string {
  return Object.keys(files)
    .filter((name) => isPreviewAssetFile(name))
    .sort()
    .map((name) => `${name}:${hashPreviewContent(files[name]?.content ?? '')}`)
    .join('|');
}

export function parseDotenvEntries(raw: string): Array<{ key: string; value: string }> {
  if (!raw || !raw.trim()) return [];
  const parsed = parseBulkSecretsInput(raw);
  if (parsed.ok) {
    return parsed.entries;
  }
  const byKey = new Map<string, string>();
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const withoutExport = trimmed.startsWith('export ') || trimmed.startsWith('export\t')
      ? trimmed.slice(6).trimStart()
      : trimmed;
    const eq = withoutExport.indexOf('=');
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = withoutExport.slice(eq + 1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = unescapeDoubleQuotedEnv(val.slice(1, -1));
    } else if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1);
    } else {
      val = stripTrailingEnvComment(val);
    }
    byKey.set(key, val);
  }
  return Array.from(byKey.entries()).map(([key, value]) => ({ key, value }));
}


