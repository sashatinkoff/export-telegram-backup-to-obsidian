'use strict';
// Конвейер импорта: файлы архива -> заметки -> ссылки Back/Next -> сравнение заметок с одинаковыми именами.
const { fsx, path } = require('./platform');
const { TelegramConverter, normalizeCustomAttrs, attrLines, effectiveAttrs } = require('./converter');
const { splitNote } = require('./text');
const { addAttrsToText, skipReason } = require('./addattrs');
const { parseDate } = require('./util');
const { copyArchive } = require('./media');
const { planMedia } = require('./mediaplan');
const { DEFAULT_SETTINGS } = require('./constants');
const { convertOptions } = require('./imageconv');
const { recalcLinks, getLinkNames, collectMarkdownFiles } = require('./links');
const { NoteSync } = require('./sync');
const { countContent, chatInfo } = require('./scan');
const zip = require('./zip');
const { getGate } = require('./util');
const { mapPool, tick, resolveInVault, toKey, sha, recalcRel } = require('./util');

const NOTE_CONCURRENCY = 16;

const emptyStats = () => ({
  notes: { total: 0, written: 0, unchanged: 0, kept: 0, merged: 0, review: 0, attrs: 0 },
  files: { copied: 0, skipped: 0, errors: 0, bytes: 0 },
  links: { changed: 0, total: 0 },
});

// Значения frontmatter могут быть записаны как обычные YAML-скаляры или в кавычках.
// Для сопоставления не используем имя/путь файла: первичная идентичность — Источник + Дата.
const TELEGRAM_ID_ATTR = 'Telegram ID';

function normalizeIdentityValue(value) {
  if (Array.isArray(value)) value = value.join(' ');
  if (value === null || value === undefined) return '';
  let text = String(value).trim();
  if (text.length >= 2 && text[0] === '"' && text[text.length - 1] === '"') {
    try { text = JSON.parse(text); } catch (e) { text = text.slice(1, -1).replace(/\\"/g, '"'); }
  } else if (text.length >= 2 && text[0] === "'" && text[text.length - 1] === "'") {
    text = text.slice(1, -1).replace(/''/g, "'");
  }
  return text.normalize('NFC').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

function findAttribute(attrs, name, aliases = []) {
  const wanted = new Set([name, ...aliases].map((x) => String(x || '').trim().toLocaleLowerCase()).filter(Boolean));
  for (const [key, value] of attrs) if (wanted.has(String(key).trim().toLocaleLowerCase())) return value;
  return undefined;
}

const RU_MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const EN_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const pad2 = (n) => String(n).padStart(2, '0');

// Приводим известные варианты даты в frontmatter к одному виду с точностью до минуты.
// Значение Date по умолчанию не содержит секунд, поэтому секунды сообщения здесь намеренно не учитываем.
function normalizeDateIdentity(value, dateFormat = '') {
  const text = normalizeIdentityValue(value).replace(/[，]/g, ',').trim();
  if (!text) return '';

  // Сначала разбираем точный пользовательский формат даты, если он задан в настройках.
  if (dateFormat) {
    const fields = [];
    const tokenPatterns = {
      Y: '(\\d{4})', y: '(\\d{2})', m: '(\\d{1,2})', d: '(\\d{1,2})',
      H: '(\\d{1,2})', M: '(\\d{2})', S: '(\\d{2})',
      B: `(${EN_MONTHS.join('|')})`, b: `(${EN_MONTHS.map((x) => x.slice(0, 3)).join('|')})`,
    };
    let pattern = '^';
    for (let i = 0; i < dateFormat.length; i++) {
      if (dateFormat[i] === '%' && i + 1 < dateFormat.length && tokenPatterns[dateFormat[i + 1]]) {
        const token = dateFormat[++i];
        pattern += tokenPatterns[token];
        fields.push(token);
      } else pattern += dateFormat[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    const formatted = new RegExp(`${pattern}$`, 'i').exec(text);
    if (formatted) {
      const parts = {};
      fields.forEach((field, i) => { parts[field] = formatted[i + 1]; });
      let year = Number(parts.Y || parts.y || 0);
      if (parts.y) year += year >= 70 ? 1900 : 2000;
      let month = Number(parts.m || 0);
      if (parts.B || parts.b) month = EN_MONTHS.findIndex((name) => name.startsWith(String(parts.B || parts.b).toLowerCase())) + 1;
      if (year && month && parts.d) {
        return `${year}-${pad2(month)}-${pad2(parts.d)}T${pad2(parts.H || 0)}:${pad2(parts.M || 0)}`;
      }
    }
  }

  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[t ](\d{1,2}):(\d{2})(?::\d{2})?)?$/.exec(text);
  if (m) return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}T${pad2(m[4] || 0)}:${pad2(m[5] || 0)}`;

  m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})[, ]+?(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text);
  if (m) return `${m[3]}-${pad2(m[2])}-${pad2(m[1])}T${pad2(m[4])}:${pad2(m[5])}`;

  const monthPattern = [...RU_MONTHS, ...EN_MONTHS].join('|');
  m = new RegExp(`^(\\d{1,2})\\s+(${monthPattern})\\s+(\\d{4})[,]?\\s+(\\d{1,2}):(\\d{2})(?::\\d{2})?$`, 'i').exec(text);
  if (m) {
    const month = [...RU_MONTHS, ...EN_MONTHS].indexOf(m[2].toLocaleLowerCase()) % 12 + 1;
    return `${m[3]}-${pad2(month)}-${pad2(m[1])}T${pad2(m[4])}:${pad2(m[5])}`;
  }

  // Английский формат, который может получиться из пользовательского strftime: September 7, 2026, 09:41.
  m = new RegExp(`^(${EN_MONTHS.join('|')})\\s+(\\d{1,2}),?\\s+(\\d{4})[,]?\\s+(\\d{1,2}):(\\d{2})(?::\\d{2})?$`, 'i').exec(text);
  if (m) {
    const month = EN_MONTHS.indexOf(m[1].toLocaleLowerCase()) + 1;
    return `${m[3]}-${pad2(month)}-${pad2(m[2])}T${pad2(m[4])}:${pad2(m[5])}`;
  }
  return text;
}

function noteIdentity(attrs, settings) {
  const sourceName = String(settings.sourceAttrName || 'Источник').trim().replace(/[:\n\r\s]+/g, '_') || 'Источник';
  const dateName = getLinkNames().date || 'Date';
  const source = normalizeIdentityValue(findAttribute(attrs, sourceName));
  const configuredSource = String(settings.sourceAttrValue === undefined ? 'Telegram' : settings.sourceAttrValue).trim() || 'Telegram';
  const expectedSource = normalizeIdentityValue(configuredSource);
  const date = normalizeDateIdentity(findAttribute(attrs, dateName, ['Date', 'Дата']), settings.dateFormat || '');
  const telegramId = normalizeIdentityValue(findAttribute(attrs, TELEGRAM_ID_ATTR, ['Telegram_Message_ID']));
  // В целевой папке могут лежать заметки из других источников — их не считаем Telegram.
  if (!source || source !== expectedSource || !date) return null;
  return { source, date, telegramId, key: JSON.stringify([source, date]) };
}

function noteIdentityKey(attrs, settings) {
  const identity = noteIdentity(attrs, settings);
  return identity ? identity.key : null;
}

// Индексируем существующие заметки строго по YAML-паре «Источник: Telegram» + дата.
// Дополнительно читаем Telegram ID: он снимает неоднозначность у нескольких сообщений в одну минуту.
async function indexExistingTelegramNotes(target, vaultBase, settings, log, isCancelled) {
  const index = new Map();
  if (!(await fsx.exists(target))) return index;

  const conflictFolder = resolveInVault(vaultBase, settings.conflictsFolder || 'merge_conflicts', 'Папка конфликтов');
  const files = await collectMarkdownFiles(target, [conflictFolder]);
  let done = 0;
  await mapPool(files, 16, async (file) => {
    const text = await fsx.readFile(file, 'utf8');
    const note = splitNote(text);
    const identity = noteIdentity(note.attrs, settings);
    if (identity) {
      if (!index.has(identity.key)) index.set(identity.key, []);
      index.get(identity.key).push({ file, bodyKey: note.key, telegramId: identity.telegramId });
    }
    done++;
  }, isCancelled);
  if (log) log(`Проверены YAML-атрибуты существующих заметок: ${done}; найдено Telegram-групп «Источник + Дата»: ${index.size}`);
  return index;
}

function safeFilePart(value, fallback) {
  const cleaned = String(value === null || value === undefined || value === '' ? fallback : value)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').trim();
  return cleaned || String(fallback);
}

async function allocateNewNotePath(target, post, index, converter, reserved) {
  const intended = path.join(target, converter.getRelativePath(post));
  const intendedKey = path.resolve(intended);
  if (!reserved.has(intendedKey) && !(await fsx.exists(intended))) return intended;

  const ext = path.extname(intended) || '.md';
  let stem = path.basename(intended, ext);
  const suffix = converter.fileNameSuffix || '';
  if (suffix && stem.endsWith(suffix)) stem = stem.slice(0, -suffix.length);
  const id = safeFilePart(post.id, index + 1);
  if (!stem.endsWith(`_${id}`)) stem += `_${id}`;

  let n = 1;
  for (;;) {
    const extra = n > 1 ? `_${n}` : '';
    const candidate = path.join(path.dirname(intended), `${stem}${extra}${suffix}${ext}`);
    const key = path.resolve(candidate);
    if (!reserved.has(key) && !(await fsx.exists(candidate))) return candidate;
    n++;
  }
}

// Для старых заметок без Telegram ID используем последовательность безопасных сопоставлений:
// ID -> точное содержимое -> отпечаток прошлого импорта -> единственная оставшаяся пара.
// Не выбираем произвольный файл при неоднозначности: это приводило к перезаписи не той заметки.
async function resolvePostTargets(target, vaultBase, posts, converter, settings, log, isCancelled, index, attrSig) {
  const existing = await indexExistingTelegramNotes(target, vaultBase, settings, log, isCancelled);
  const prepared = posts.map((post) => {
    const note = splitNote(converter.buildNote(post));
    const identity = noteIdentity(note.attrs, settings);
    const legacyPost = { ...post };
    delete legacyPost.telegramId; // v0.9.25 ещё не включал Telegram ID в объект поста и rawHash
    return {
      post,
      bodyKey: note.key,
      identity: identity && identity.key,
      telegramId: identity && identity.telegramId,
      rawHash: sha(JSON.stringify(post) + attrSig),
      legacyRawHash: sha(JSON.stringify(legacyPost) + attrSig.replace('attrs-v2', 'attrs-v1')),
    };
  });
  const assigned = new Array(posts.length).fill(null);
  const used = new Set();
  const postBuckets = new Map();
  for (let i = 0; i < prepared.length; i++) {
    const key = prepared[i].identity;
    if (!key) continue;
    if (!postBuckets.has(key)) postBuckets.set(key, []);
    postBuckets.get(key).push(i);
  }

  const takeUnique = (candidates, predicate, usedFiles) => {
    const hits = candidates.filter((candidate) => !usedFiles.has(path.resolve(candidate.file)) && predicate(candidate));
    return hits.length === 1 ? hits[0] : null;
  };

  for (const [identityKey, postIndexes] of postBuckets) {
    const candidates = existing.get(identityKey) || [];
    const bucketUsed = new Set();

    const assign = (postIndex, candidate) => {
      if (!candidate) return false;
      const fileKey = path.resolve(candidate.file);
      if (bucketUsed.has(fileKey)) return false;
      assigned[postIndex] = candidate.file;
      bucketUsed.add(fileKey);
      used.add(fileKey);
      return true;
    };

    // 1. Устойчивый Telegram ID (добавляется в новые версии заметок).
    for (const postIndex of postIndexes) {
      const item = prepared[postIndex];
      if (!item.telegramId) continue;
      const match = takeUnique(candidates, (c) => c.telegramId && c.telegramId === item.telegramId, bucketUsed);
      if (match) assign(postIndex, match);
    }

    // 2. Совпадающее содержимое — для заметок, созданных до появления Telegram ID.
    for (const postIndex of postIndexes) {
      if (assigned[postIndex]) continue;
      const item = prepared[postIndex];
      const match = takeUnique(candidates, (c) => (!c.telegramId || c.telegramId === item.telegramId) && c.bodyKey === item.bodyKey, bucketUsed);
      if (match) assign(postIndex, match);
    }

    // 3. Сверяемся с отпечатком исходной версии из предыдущего импорта. Это сохраняет связь даже
    // если пользователь редактировал тело заметки, а файл уже не совпадает с текущим текстом Telegram.
    for (const postIndex of postIndexes) {
      if (assigned[postIndex] || !index || typeof index.entry !== 'function') continue;
      const item = prepared[postIndex];
      const match = takeUnique(candidates, (c) => {
        const entry = index.entry(toKey(vaultBase, c.file));
        return (!c.telegramId || c.telegramId === item.telegramId) && !!entry && (entry.r === item.rawHash || entry.r === item.legacyRawHash);
      }, bucketUsed);
      if (match) assign(postIndex, match);
    }

    const remainingPosts = postIndexes.filter((i) => !assigned[i]);
    const remainingCandidates = candidates.filter((c) => !bucketUsed.has(path.resolve(c.file)));
    // Кандидат с непустым ID, которого нет среди оставшихся сообщений, заведомо относится к другой записи
    // (либо является старым дублем уже сопоставленного сообщения) и не должен участвовать в подборе.
    const unresolvedCandidates = remainingCandidates.filter((candidate) =>
      !candidate.telegramId || remainingPosts.some((i) => prepared[i].telegramId && prepared[i].telegramId === candidate.telegramId),
    );

    // 4. Единственная оставшаяся legacy-заметка без ID и единственное сообщение образуют однозначную пару.
    if (remainingPosts.length === 1 && unresolvedCandidates.length === 1 && !unresolvedCandidates[0].telegramId) {
      assign(remainingPosts[0], unresolvedCandidates[0]);
    } else if (remainingPosts.length && unresolvedCandidates.length) {
      const dateLabel = prepared[remainingPosts[0]].identity;
      const sampleFiles = unresolvedCandidates.slice(0, 4).map((c) => path.relative(vaultBase, c.file)).join(', ');
      throw new Error(
        `Неоднозначное сопоставление Telegram для «Источник + Дата» (${dateLabel}). ` +
        `Осталось сообщений: ${remainingPosts.length}, существующих заметок: ${unresolvedCandidates.length}. ` +
        `Чтобы не перезаписать чужой текст и не создать дубли, импорт остановлен. ` +
        `Добавьте/сохраните атрибут «Telegram ID» в старых заметках или проверьте: ${sampleFiles}`,
      );
    }
  }

  // Заметки без корректных атрибутов Source + Date считаются новыми; путь используется только для размещения,
  // но никогда не является критерием, что это уже импортированная Telegram-запись.
  const reserved = new Set(used);
  let matched = 0;
  for (let i = 0; i < prepared.length; i++) {
    if (!assigned[i]) assigned[i] = await allocateNewNotePath(target, prepared[i].post, i, converter, reserved);
    else matched++;
    reserved.add(path.resolve(assigned[i]));
  }

  const targets = assigned.map((file) => ({ file, fileName: path.basename(file) }));
  if (log) log(`Сопоставление по «${settings.sourceAttrName || 'Источник'}: ${settings.sourceAttrValue === undefined ? 'Telegram' : settings.sourceAttrValue}» + «${getLinkNames().date || 'Date'}»: найдено ${matched}, новых заметок ${posts.length - matched}`);
  return targets;
}

// Папка для пересчёта ссылок должна существовать
async function resolveRecalcDir(vaultBase, settings) {
  const dir = resolveInVault(vaultBase, recalcRel(settings), 'Папка для пересчёта ссылок');
  if (!(await fsx.exists(dir))) throw new Error(`Нет папки для пересчёта ссылок: ${dir}`);
  return dir;
}

// env: { vaultBase, settings, source: { kind: 'folder'|'zip', path }, prescan, index, originals, review, hooks, isCancelled }
// hooks: stage(name, patch), log(message, level), stats(stats)
// ZIP сначала распаковывается во временную папку (она удаляется после импорта)
async function runImport(env) {
  const { source, prescan } = env;
  if (!source || !source.path) throw new Error('Укажите папку или ZIP-архив с экспортом Telegram');
  if (source.kind !== 'zip') return runImportFrom({ ...env, archiveFolder: source.path, json: prescan && prescan.json });

  const hooks = env.hooks || {};
  const stage = (name, patch) => { if (hooks.stage) hooks.stage(name, patch); };
  stage('unpack', { state: 'running', done: 0, total: 0, label: 'чтение каталога ZIP…' });
  const entries = (prescan && prescan.zipInfo && prescan.zipInfo.entries) || await zip.listZip(source);
  const found = zip.findResult(entries);
  if (!found) throw new Error('В ZIP-архиве нет result.json');
  const tmp = await fsx.makeTemp('telegram-import-');
  try {
    if (hooks.log) hooks.log(`ZIP распаковывается во временную папку ${tmp}`);
    await zip.extractZip(source, entries, found.prefix, tmp, {
      onProgress: (done, total, label) => stage('unpack', { done, total, label }),
      isCancelled: env.isCancelled,
      gate: getGate(),
    });
    if (env.isCancelled && env.isCancelled()) {
      stage('unpack', { state: 'cancelled' });
      return { status: 'cancelled', stats: emptyStats(), pending: env.review.count, meta: null };
    }
    stage('unpack', { state: 'done', label: '' });
    return await runImportFrom({ ...env, archiveFolder: tmp, json: prescan && prescan.json });
  } finally {
    await fsx.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

async function runImportFrom(env) {
  const { vaultBase, settings, archiveFolder, index, originals, review } = env;
  const hooks = env.hooks || {};
  const isCancelled = env.isCancelled || (() => false);
  const stage = (name, patch) => { if (hooks.stage) hooks.stage(name, patch); };
  const log = (message, level = 'info') => { if (hooks.log) hooks.log(message, level); };
  const stats = emptyStats();
  const pushStats = () => { if (hooks.stats) hooks.stats(stats); };
  let meta = null;
  const result = (status) => ({ status, stats, pending: review.count, meta });

  if (!archiveFolder) throw new Error('Укажите папку с архивом Telegram');
  const jsonPath = path.join(archiveFolder, 'result.json');
  if (!(await fsx.exists(jsonPath))) throw new Error(`В папке архива нет result.json: ${archiveFolder}`);
  const target = resolveInVault(vaultBase, settings.targetFolder, 'Папка назначения');
  resolveInVault(vaultBase, settings.conflictsFolder || 'merge_conflicts', 'Папка конфликтов');

  // ---- 0. result.json читаем сразу: от него зависит раскладка медиа
  let json = env.json;
  if (!json) {
    const raw = await fsx.readFile(jsonPath, 'utf8');
    json = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  }
  const converter = new TelegramConverter({
    yandexApiKey: settings.yandexApiKey,
    dateFormat: settings.dateFormat,
    threshold: Math.max(0, Number(settings.mergeThreshold) || 0),
    fileNameSuffix: settings.fileNameSuffix || '',
    convertTags: settings.convertTags !== false,
    customAttrs: effectiveAttrs(settings),
  });
  // Медиа в заметках ссылаются от корня хранилища, а не относительно вложенной папки заметки.
  converter.setMediaRoot(path.relative(vaultBase, target).split(path.sep).join('/'));
  // Выгрузка из API обрезана по краям периода: первая (и последняя при заданном конце) группа сообщений может быть неполной
  const loadPosts = () => {
    let list = converter.getPosts(json);
    if (env.dropFirst) list = list.slice(1);
    if (env.dropLast) list = list.slice(0, -1);
    return list;
  };
  let posts = loadPosts();
  const convert = convertOptions(settings);
  const layout = settings.mediaLayout || 'keep';
  log(`Раскладка медиа: ${{ keep: 'как в архиве', year: 'по годам', 'year-rename': 'по годам с именем заметки' }[layout] || layout}`);
  log(convert ? `Конвертация изображений: ${convert.format}, качество ${convert.quality}${convert.maxSide ? `, до ${convert.maxSide} px` : ''}` : 'Конвертация изображений: выключена');
  const reshape = layout !== 'keep' || !!convert;

  // ---- 1. файлы архива -> хранилище
  if (settings.copyMedia === false) {
    stage('copy', { state: 'skipped', label: '' });
    log('Копирование медиафайлов отключено в настройках');
  } else {
    stage('copy', { state: 'running', done: 0, total: 0, label: 'просмотр папок…' });
    log(`Архив: ${env.source ? env.source.path : archiveFolder}`);
    const plan = reshape ? planMedia(posts, { layout, root: settings.mediaRoot, convert, folders: Object.assign({}, DEFAULT_SETTINGS.mediaFolders, settings.mediaFolders) }) : null;
    stats.files = await copyArchive(archiveFolder, target, {
      onProgress: (done, total, label) => { stage('copy', { done, total, label }); stats.files = { ...stats.files }; },
      isCancelled,
      plan,
      convert,
    });
    pushStats();
    if (isCancelled()) { stage('copy', { state: 'cancelled' }); log('Остановлено на этапе копирования файлов', 'warn'); return result('cancelled'); }
    stage('copy', { state: 'done', label: '' });
    const resolved = stats.files.resolved;
    delete stats.files.resolved; // Map не нужен в статистике и истории
    if (resolved) {
      // Используем карту и при раскладке «как в архиве»: в ней лежат полные пути,
      // включая подпапки и фактическое имя файла после конвертации/дедупликации.
      converter.setMediaNames(resolved);
      posts = loadPosts();
    }
  }
  if (stats.files.skipped && reshape) log('«Без изменений» — это файлы, которые уже есть в хранилище (по имени, по дате в имени или с тем же содержимым): они не перезаписываются, не переименовываются и не конвертируются', 'info');
  log(`Файлы: скопировано ${stats.files.copied}, без изменений ${stats.files.skipped}${stats.files.errors ? `, ошибок ${stats.files.errors}` : ''}`);
  if (stats.files.converted) log(`Конвертировано изображений: ${stats.files.converted}, сэкономлено ${(stats.files.saved / 1048576).toFixed(1)} МБ`);
  if (stats.files.errors) log(`Ошибок копирования: ${stats.files.errors} (подробности в консоли разработчика)`, 'error');

  // ---- 2. result.json -> заметки
  stage('notes', { state: 'running', done: 0, total: 0, label: 'подготовка заметок…' });
  meta = { chat: chatInfo(json), content: countContent(json).counts, messages: (json.messages || []).length };
  await tick();

  // Всё, что влияет на шапку: при смене этих настроек заметки перепроверяются, а не пропускаются по отпечатку.
  // attrs-v2 учитывает постоянный Telegram ID в YAML.
  const attrSig = JSON.stringify([converter.customAttrs, (settings.ignoreAttrs || []).map((k) => String(k).toLowerCase()).sort(), settings.convertTags !== false, getLinkNames().date, 'attrs-v2']);
  stage('notes', { total: posts.length, label: 'поиск ранее импортированных заметок…' });
  const noteTargets = await resolvePostTargets(target, vaultBase, posts, converter, settings, log, isCancelled, index, attrSig);
  if (isCancelled()) { stage('notes', { state: 'cancelled' }); log('Остановлено при сопоставлении существующих заметок', 'warn'); return result('cancelled'); }
  stats.notes.total = posts.length;
  stage('notes', { total: posts.length, label: '' });
  const sync = new NoteSync({ index, originals, review, preserve: settings.preserveEdits, fullScan: !!settings.verifyAll, ignoreAttrs: settings.ignoreAttrs, reviewEdits: settings.reviewLocalEdits !== false });
  let done = 0;
  try {
    await mapPool(posts, NOTE_CONCURRENCY, async (post, i) => {
      const prev = i > 0 ? noteTargets[i - 1].fileName : null;
      const next = i < noteTargets.length - 1 ? noteTargets[i + 1].fileName : null;
      const file = noteTargets[i].file;
      const status = await sync.sync({
        file,
        key: toKey(vaultBase, file),
        links: { prev, next },
        rawHash: sha(JSON.stringify(post) + attrSig),
        build: () => converter.buildNote(post, prev, next),
      });
      stats.notes[status]++;
      done++;
      if (done % 25 === 0 || done === posts.length) { stage('notes', { done, label: path.basename(file) }); pushStats(); }
    }, isCancelled);
  } finally {
    if (settings.preserveEdits) await index.save(); // сохраняем и при сбое: прогресс не теряется
    await review.store.save();
  }
  if (isCancelled()) { stage('notes', { state: 'cancelled' }); log('Остановлено на этапе заметок', 'warn'); return result('cancelled'); }
  stage('notes', { state: 'done', done: posts.length, label: '' });
  const n = stats.notes;
  n.attrs = sync.attrsAdded;
  log(`Заметки: записано ${n.written}, без изменений ${n.unchanged}, ваши правки сохранены ${n.kept}, объединено ${n.merged}, на сравнение ${n.review}${n.attrs ? `; атрибуты дополнены у ${n.attrs}` : ''}`);

  // ---- 3. ссылки Back/Next
  stage('links', { state: 'running', done: 0, total: 0, label: '' });
  const recalcDir = await resolveRecalcDir(vaultBase, settings);
  const rs = await recalcLinks(recalcDir, {
    force: settings.recalcForce,
    cache: linkCache(env),
    exclude: [resolveInVault(vaultBase, settings.conflictsFolder || 'merge_conflicts', 'Папка конфликтов')],
    onProgress: (d, t, label) => stage('links', { done: d, total: t, label }),
    isCancelled,
  });
  if (settings.preserveEdits) await index.save();
  stats.links = { changed: rs.changed, total: rs.total };
  pushStats();
  if (isCancelled()) { stage('links', { state: 'cancelled' }); log('Остановлено на этапе пересчёта ссылок', 'warn'); return result('cancelled'); }
  stage('links', { state: 'done', done: rs.total, total: rs.total, label: '' });
  log(`Ссылки Back/Next: обновлено ${rs.changed} из ${rs.total}`);

  // ---- 4. заметки с одинаковыми именами и разным текстом
  await finishReview(env, stage, log);
  return result('ok');
}

// Кэш состояния файлов для пересчёта ссылок (только при включённом сбережении правок и без полной проверки)
function linkCache(env) {
  const { index, settings, vaultBase } = env;
  if (!index || !settings.preserveEdits || settings.verifyAll) return null;
  return {
    lookup: (file) => index.linkInfo(toKey(vaultBase, file)),
    store: (file, st, sig) => index.setLinkInfo(toKey(vaultBase, file), st, sig),
  };
}

// Сверяет очередь разбора: убирает согласованные заметки и обновляет отчёт в папке конфликтов
async function finishReview(env, stage, log) {
  const { review } = env;
  stage('review', { state: 'running', done: 0, total: review.count, label: '' });
  const settled = await review.reconcile((done, total) => stage('review', { done, total }));
  await review.writeReport((done, total) => stage('review', { done, total }));
  await review.store.save();
  stage('review', { state: 'done', done: review.count, total: review.count, label: '' });
  if (settled) log(`Автоматически согласовано заметок: ${settled}`);
  log(review.count ? `На сравнении заметок: ${review.count}` : 'Конфликтов нет: все заметки с одинаковыми именами совпадают по содержимому');
}

// Только пересчёт ссылок Back/Next
async function runRecalc(env) {
  const { vaultBase, settings, review } = env;
  const hooks = env.hooks || {};
  const stage = (name, patch) => { if (hooks.stage) hooks.stage(name, patch); };
  const log = (message, level = 'info') => { if (hooks.log) hooks.log(message, level); };
  const stats = emptyStats();

  stage('links', { state: 'running', done: 0, total: 0, label: '' });
  const recalcDir = await resolveRecalcDir(vaultBase, settings);
  const rs = await recalcLinks(recalcDir, {
    force: settings.recalcForce,
    cache: linkCache(env),
    exclude: [resolveInVault(vaultBase, settings.conflictsFolder || 'merge_conflicts', 'Папка конфликтов')],
    onProgress: (d, t, label) => stage('links', { done: d, total: t, label }),
    isCancelled: env.isCancelled,
  });
  if (settings.preserveEdits && env.index) await env.index.save();
  stats.links = { changed: rs.changed, total: rs.total };
  if (hooks.stats) hooks.stats(stats);
  const cancelled = env.isCancelled && env.isCancelled();
  stage('links', { state: cancelled ? 'cancelled' : 'done', done: rs.total, total: rs.total, label: '' });
  log(`Ссылки Back/Next: обновлено ${rs.changed} из ${rs.total}`);
  return { status: cancelled ? 'cancelled' : 'ok', stats, pending: review.count };
}

// Только добавить свои атрибуты (настройка «Свои атрибуты в заметках») в уже существующие заметки.
// Ничего не создаёт, не копирует и не меняет в тексте. mode: 'json' — заметки, чьи даты есть в result.json
// (по каждому сообщению, поэтому неполный JSON не мешает), 'all' — все заметки папки назначения
async function runAddAttrs(env) {
  const { vaultBase, settings, json, mode } = env;
  const hooks = env.hooks || {};
  const stage = (name, patch) => { if (hooks.stage) hooks.stage(name, patch); };
  const log = (message, level = 'info') => { if (hooks.log) hooks.log(message, level); };
  const stats = emptyStats();
  const items = attrLines(normalizeCustomAttrs(effectiveAttrs(settings)));
  const target = resolveInVault(vaultBase, settings.targetFolder, 'Папка назначения');
  if (!(await fsx.exists(target))) throw new Error(`Нет папки назначения: ${target}`);
  const ignore = new Set((settings.ignoreAttrs || []).map((k) => String(k).trim().toLowerCase()).filter(Boolean));

  stage('links', { state: 'running', done: 0, total: 0, label: 'поиск заметок…' });
  let files = await collectMarkdownFiles(target, [resolveInVault(vaultBase, settings.conflictsFolder || 'merge_conflicts', 'Папка конфликтов')]);
  const total = files.length;
  if (mode !== 'all') {
    if (!json) throw new Error('Нет result.json: выберите экспорт Telegram');
    // Заметка узнаётся по дате и времени в имени файла (допускаются суффиксы, «_» или «T» вместо пробела, «:» и «.» вместо «-»)
    const p2 = (n) => String(n).padStart(2, '0');
    const keys = new Set();
    for (const m of json.messages || []) {
      if (!m.date) continue;
      const dt = parseDate(m.date);
      keys.add(`${dt.y}-${p2(dt.mo)}-${p2(dt.d)}_${p2(dt.H)}-${p2(dt.M)}-${p2(dt.S)}`);
    }
    const nameKey = (name) => {
      const m = /(\d{4})-(\d{2})-(\d{2})[ _T](\d{2})[-:.](\d{2})[-:.](\d{2})/.exec(name);
      return m ? `${m[1]}-${m[2]}-${m[3]}_${m[4]}-${m[5]}-${m[6]}` : null;
    };
    const matched = files.filter((f) => keys.has(nameKey(path.basename(f))));
    log(`В JSON сообщений с датой: ${keys.size}; заметок в «${path.relative(vaultBase, target) || '/'}»: ${total}; совпало по дате: ${matched.length}`);
    if (!matched.length) {
      const sample = [...keys].slice(0, 2).join(', ');
      const have = files.slice(0, 3).map((f) => path.basename(f)).join(', ');
      log(`Совпадений нет. Ожидаются имена вида «${sample.replace(/_/, ' ')}» (ГГГГ-ММ-ДД ЧЧ-ММ-СС.md). В папке, например: ${have || 'пусто'}. Проверьте «Папку назначения» в настройках.`, 'warn');
    }
    files = matched;
  } else log(`Заметок в папке назначения: ${total}`);

  let done = 0;
  let changed = 0;
  const skipped = { exists: 0, ignored: 0, reserved: 0 };
  const example = {};
  await mapPool(files, 16, async (file) => {
    const text = await fsx.readFile(file, 'utf8');
    const out = addAttrsToText(text, items, ignore);
    if (out !== null) { await fsx.writeFile(file, out, 'utf8'); changed++; } else {
      const why = skipReason(text, items, ignore);
      if (why) {
        skipped[why.reason]++;
        if (!example[why.reason]) example[why.reason] = `${path.basename(file)}${why.line ? `: «${why.line.trim()}»` : ''}`;
      }
    }
    done++;
    if (done % 50 === 0 || done === files.length) stage('links', { done, total: files.length, label: path.basename(file) });
  }, env.isCancelled);
  stats.links = { changed, total: files.length };
  if (hooks.stats) hooks.stats(stats);
  const cancelled = env.isCancelled && env.isCancelled();
  stage('links', { state: cancelled ? 'cancelled' : 'done', done, total: files.length, label: '' });
  if (skipped.exists) log(`Атрибут уже есть в ${skipped.exists} заметках, например ${example.exists}`, 'warn');
  if (skipped.ignored) log(`Пропущено ${skipped.ignored} заметок: атрибут «${items.map((i) => i.name).join(', ')}» в списке «Игнорировать атрибуты»`, 'warn');
  if (skipped.reserved) log(`Пропущено ${skipped.reserved} заметок: имя атрибута совпадает с датой, Back или Next`, 'warn');
  log(`Атрибуты добавлены в ${changed} из ${files.length} найденных заметок${changed === 0 && files.length ? ' (в них уже есть эти атрибуты или они в списке игнорируемых)' : ''}`);
  return { status: cancelled ? 'cancelled' : 'ok', stats, pending: env.review.count };
}

module.exports = { runAddAttrs, runImport, runRecalc, finishReview, emptyStats, normalizeIdentityValue, normalizeDateIdentity, noteIdentityKey, noteIdentity, indexExistingTelegramNotes, resolvePostTargets, TELEGRAM_ID_ATTR };
