'use strict';
// Сравнение текста заметок: «содержимое» — это всё после шапки, атрибуты не учитываются.
const { path } = require('./platform');
const { EXT_FAMILY, getFormatMatching, dateKey, getMediaByDate } = require('./media');
const { parseAttributes, renderHeader, HEADER_REPLACE_RE } = require('./links');

// Имя медиафайла в ссылке. В новой нормализации учитываются папка и семейство медиа:
// голосовое .ogg и фотография .jpg с одинаковой датой — разные вложения. Формат внутри семейства
// (например, jpg -> webp) не важен. Путь важен, чтобы импорт мог исправить старые ссылки без папок.
function canonMediaName(raw) {
  let name = raw.trim().replace(/^<|>$/g, '');
  try { name = decodeURIComponent(name); } catch (e) { /* имя не было закодировано */ }
  name = name.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = name.split('/').filter(Boolean);
  const base = parts.pop() || '';
  const folder = parts.join('/').toLocaleLowerCase();
  const ext = path.extname(base);
  const family = EXT_FAMILY.get(ext.slice(1).toLowerCase());
  const dk = getMediaByDate() && family ? dateKey(base) : null;
  if (dk) return `${family}:${folder}:${dk}`;
  let stem = base;
  const mode = getFormatMatching();
  if ((mode === 'kind' && family) || (mode === 'any' && /^\.[a-z0-9]{1,8}$/i.test(ext))) {
    stem = stem.slice(0, -ext.length);
  }
  stem = stem.replace(/_\d+@/, '@').toLocaleLowerCase();
  return folder ? `${folder}/${stem}` : stem;
}

// Старая нормализация нужна только для однократной миграции: импорт должен узнать, что старую заметку
// не редактировали, даже если в ней пока лежит короткая/неверная ссылка на медиа. Новые сравнения
// используют canonMediaName выше.
function canonMediaNameLegacy(raw) {
  let name = raw.trim().replace(/^<|>$/g, '');
  try { name = decodeURIComponent(name); } catch (e) { /* имя не было закодировано */ }
  name = name.split('/').pop();
  const dk = getMediaByDate() ? dateKey(name) : null;
  if (dk) return dk;
  const ext = path.extname(name);
  const mode = getFormatMatching();
  if ((mode === 'kind' && EXT_FAMILY.has(ext.slice(1).toLowerCase())) || (mode === 'any' && /^\.[a-z0-9]{1,8}$/i.test(ext))) name = name.slice(0, -ext.length);
  return name.replace(/_\d+@/, '@').toLowerCase();
}

function canonMediaRefsWith(text, canonName) {
  const token = (name) => `⟦медиа:${canonName(name)}⟧`;
  return text
    .replace(/!\[[^\]\n]*\]\(([^)\n]+)\)/g, (m, target) => (/^https?:/i.test(target.trim()) ? m : token(target)))
    .replace(/!\[\[([^\]\n|]+)(?:\|[^\]\n]*)?\]\]/g, (m, name) => token(name));
}

function canonMediaRefs(text) {
  return canonMediaRefsWith(text, canonMediaName);
}

function canonMediaRefsLegacy(text) {
  return canonMediaRefsWith(text, canonMediaNameLegacy);
}

const SPACE_RE = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g;
const ZERO_WIDTH_RE = /[\u200b-\u200d\u2060\ufeff]/g;

// Одна строка без «невидимых» отличий: ссылки на медиа, форма Юникода, особые пробелы, пробелы в конце
function canonLineWith(line, canonRefs) {
  const k = canonRefs(line).normalize('NFC').replace(SPACE_RE, ' ').replace(ZERO_WIDTH_RE, '').replace(/[ \t]+$/, '');
  return k;
}

function canonLine(line) {
  return canonLineWith(line, canonMediaRefs);
}

// Ключ строки для diff и трёхстороннего слияния.
function lineKey(line) {
  const k = canonLine(line);
  return k === '>' ? '' : k;
}

function contentKeyWith(body, canonRefs) {
  const keys = [];
  for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
    const k = canonLineWith(line, canonRefs);
    if (k !== '>') keys.push(k);
  }
  return keys.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function contentKey(body) {
  return contentKeyWith(body, canonMediaRefs);
}

function legacyContentKey(body) {
  return contentKeyWith(body, canonMediaRefsLegacy);
}

const countNewlines = (s) => {
  let n = 0;
  for (let i = s.indexOf('\n'); i !== -1; i = s.indexOf('\n', i + 1)) n++;
  return n;
};

// Разбирает заметку на атрибуты и текст.
//   header — шапка как в файле (или null), offset — сколько строк файла идёт до первой строки текста
function splitNote(text) {
  text = text.replace(/\r\n/g, '\n');
  const attrs = parseAttributes(text);
  const m = HEADER_REPLACE_RE.exec(text);
  const headerLen = m ? m[0].length : 0;
  const rest = text.slice(headerLen);
  const lead = /^(?:[ \t]*\n)+/.exec(rest);
  const leadLen = lead ? lead[0].length : 0;
  const body = rest.slice(leadLen).trimEnd();
  return {
    attrs,
    header: m ? m[0] : null,
    body,
    key: contentKey(body),
    legacyKey: legacyContentKey(body),
    offset: countNewlines(text.slice(0, headerLen + leadLen)),
  };
}

function renderNote(attrs, body) {
  const header = renderHeader(attrs);
  return body ? `${header}\n\n${body}` : header;
}

module.exports = { canonMediaName, canonMediaRefs, canonLine, lineKey, contentKey, legacyContentKey, splitNote, renderNote };
