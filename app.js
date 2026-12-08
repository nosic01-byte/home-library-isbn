/* Моя библиотека — PWA-каталог с распознаванием ISBN.
 *
 * Принципы (повторяют серверную часть):
 *  — никаких тихих подстановок: «источник недоступен» и «книги нет» — разные
 *    исходы, и пользователь видит, какой именно случился;
 *  — сканирование идёт серией: камера не останавливается, найденные книги
 *    сохраняются сами, ненайденные — в «допишу потом» (только ISBN);
 *  — у каждой книги есть uid (UUID), поэтому повторный импорт на ПК не плодит дубли;
 *  — все данные лежат в IndexedDB на телефоне и никуда сами не уходят.
 */
'use strict';
import * as OCR from './ocr.js?v=11';
/* Номер версии. При выпуске поднять здесь (и в импорте ocr.js?v= выше), в version.json,
 * в index.html (app.js?v=) и в sw.js (CACHE). */
const APP_VERSION = 11;

/* ───────────────────────── справочники ───────────────────────── */
const GENRES = ['Художественная литература','Фантастика','История','Бизнес и саморазвитие',
  'Психология и йога','Вентиляция','Рукоделие','Английский','Немецкий','НЛП и психонетика',
  'Спорт и красота','Садоводство','Учебная литература','Медицина и оздоровление','Православие'];
const LOCATIONS = ['Шкаф, Полка 1 - 1 ряд','Шкаф, Полка 1 - 2 ряд','Шкаф, Полка 3','Шкаф, Полка 4',
  'Гостиная: Стеллаж','Кухня: Стеллаж','Коробка на антресоли','Электронная библиотека'];
const FORMATS = ['Бумажная','Электронная','Аудиокнига'];
const STATUSES = ['Не начата','Читаю','Прочитана','Отложена','Подарена','Утеряна'];

/* ───────────────────────── ISBN ───────────────────────── */
function ean13ok(d){
  let s=0; for(let i=0;i<12;i++) s += (+d[i]) * (i%2 ? 3 : 1);
  return (10 - s%10) % 10 === +d[12];
}
function isbn10ok(d){
  let s=0; for(let i=0;i<10;i++){ const c = d[i]==='X' ? 10 : +d[i]; if(Number.isNaN(c)) return false; s += (10-i)*c; }
  return s % 11 === 0;
}
function isbn10to13(d){
  const core = '978' + d.slice(0,9);
  let s=0; for(let i=0;i<12;i++) s += (+core[i]) * (i%2 ? 3 : 1);
  return core + String((10 - s%10) % 10);
}
/** Нормализует ISBN к 13 цифрам. Возвращает null, если контрольная сумма не сошлась. */
function normISBN(raw){
  if(!raw) return null;
  const d = String(raw).replace(/[^0-9Xx]/g,'').toUpperCase();
  if(d.length === 10 && isbn10ok(d)) return isbn10to13(d);
  if(d.length === 13 && /^\d{13}$/.test(d) && ean13ok(d)) return d;
  return null;
}
const isBookEAN = c => { const d=String(c||'').replace(/\D/g,''); return d.length===13 && (d.startsWith('978')||d.startsWith('979')) && ean13ok(d); };
const normText = s => (s||'').toString().toLowerCase().replace(/ё/g,'е').replace(/[^0-9a-zа-я ]+/g,' ').replace(/\s+/g,' ').trim();
const fmtISBN = i => i && i.length === 13 ? `${i.slice(0,3)}-${i.slice(3,4)}-${i.slice(4,8)}-${i.slice(8,12)}-${i.slice(12)}` : (i||'');
const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random()*16|0; return (c==='x'?r:(r&0x3|0x8)).toString(16); }));
const nowISO = () => new Date().toISOString().slice(0,19);
const deviceName = () => navigator.userAgent.includes('Android') ? 'Android'
  : (/iPhone|iPad/.test(navigator.userAgent) ? 'iOS' : 'браузер');

/* ───────────────────────── IndexedDB ───────────────────────── */
const DB_NAME = 'home-library', DB_VER = 1, STORE = 'books';
let _db = null;
function db(){
  if(_db) return Promise.resolve(_db);
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = e => {
      const d = e.target.result;
      if(!d.objectStoreNames.contains(STORE)){
        const s = d.createObjectStore(STORE, {keyPath:'uid'});
        s.createIndex('isbn13','isbn13',{unique:false});
        s.createIndex('title_norm','title_norm',{unique:false});
        s.createIndex('exported','exported',{unique:false});
      }
    };
    r.onsuccess = e => { _db = e.target.result; res(_db); };
    r.onerror  = () => rej(new Error('IndexedDB недоступна: ' + (r.error && r.error.message)));
  });
}
async function tx(mode, fn){
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(STORE, mode), s = t.objectStore(STORE);
    let out;
    try { out = fn(s); } catch(e){ rej(e); return; }
    t.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
    t.onerror = () => rej(t.error || new Error('Ошибка записи в IndexedDB'));
  });
}
const allBooks  = () => tx('readonly',  s => s.getAll());
const putBook   = b => tx('readwrite', s => s.put(b));
const delBook   = uid => tx('readwrite', s => s.delete(uid));
const getBook   = uid => tx('readonly',  s => s.get(uid));
const wipeBooks = () => tx('readwrite', s => s.clear());
async function findByISBN(isbn13){
  if(!isbn13) return null;
  return (await allBooks()).find(b => b.isbn13 === isbn13) || null;
}
async function findByTitle(title){
  const tn = normText(title); if(!tn) return null;
  return (await allBooks()).find(b => b.title_norm === tn) || null;
}
const displayTitle = b => b.title || `ISBN ${fmtISBN(b.isbn13)} — допишите данные`;

/* ───────────────────────── поиск данных по ISBN ─────────────────────────
 * Каждый источник отвечает одним из трёх: found / not_found / unavailable.
 * «Недоступен» (лимит, нет ключа, нет сети) НЕ превращается в «книги нет». */
const LOOKUP_TIMEOUT = 9000;
async function getJSON(url){
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), LOOKUP_TIMEOUT);
  try {
    const r = await fetch(url, {signal: ctl.signal});
    let body = null; try { body = await r.json(); } catch(_){}
    return {status: r.status, body};
  } catch(e){
    return {status: 0, error: e.name === 'AbortError' ? 'нет ответа (таймаут)' : 'нет связи'};
  } finally { clearTimeout(t); }
}
const yearOf = s => { const m = /(1[5-9]\d\d|20\d\d)/.exec(String(s||'')); return m ? +m[1] : null; };
const gKey = () => (localStorage.getItem('gbooks_key') || '').trim();

/* Google ищет по isbn: нестрого: если точной книги нет, отдаёт похожие. Поэтому книга
 * принимается, только если среди её идентификаторов есть отсканированный ISBN. */
function googleIds(v){
  return (v.industryIdentifiers || []).map(x => normISBN(x.identifier)).filter(Boolean);
}
async function googleQuery(q, key){
  const r = await getJSON('https://www.googleapis.com/books/v1/volumes?q=' + encodeURIComponent(q) + (key ? '&key=' + encodeURIComponent(key) : ''));
  if(r.status === 0) return {st:'unavailable', why: r.error};
  if(r.status === 429) return {st:'unavailable', why: key ? 'исчерпан суточный лимит ключа' : 'без ключа не отвечает (общий лимит)'};
  if(r.status === 400) return {st:'unavailable', why: 'ключ неверный'};
  if(r.status === 403) return {st:'unavailable', why: 'ключ отклонён: включите Books API для ключа'};
  if(r.status !== 200 || !r.body) return {st:'unavailable', why: 'ошибка ' + r.status};
  return {st:'ok', items: r.body.items || []};
}
/* Записи электронных площадок у Google часто несут чужой печатный ISBN (08.12.2026: из 4 ISBN Пелевина
 * от Эксмо у Google верна 1 — остальные «ЛитРес», «Litres», «Алисторус» с чужими книгами). */
const SUSPECT_PUB = /литрес|litres|алисторус/i;
const gData = v => ({suspect: SUSPECT_PUB.test(v.publisher || ''), title:v.title, subtitle:v.subtitle||'', authors:(v.authors||[]).join(', '),
  publisher:v.publisher||'', year:yearOf(v.publishedDate), pages:v.pageCount||null,
  cover_url:((v.imageLinks||{}).thumbnail||'').replace(/^http:/,'https:'), meta_source:'google_books', isbn_checked:2});
async function fromGoogle(isbn13, keyOverride){
  const key = keyOverride !== undefined ? keyOverride : gKey();
  let foreign = 0;
  for(const q of ['isbn:' + isbn13, isbn13]){
    const r = await googleQuery(q, key);
    if(r.st !== 'ok') return r;
    const hits = r.items.filter(it => (it.volumeInfo||{}).title && googleIds(it.volumeInfo).includes(isbn13));
    foreign += r.items.length - hits.length;
    if(hits.length){ const list = hits.map(it => gData(it.volumeInfo)); return {st:'found', data:list[0], list}; }
  }
  return {st:'not_found', why: foreign ? 'выдал другие книги с другим ISBN — отброшены' : undefined};
}
async function fromOpenLibrary(isbn13){
  const r = await getJSON('https://openlibrary.org/api/books?format=json&jscmd=data&bibkeys=ISBN:' + isbn13);
  if(r.status === 0) return {st:'unavailable', why: r.error};
  if(r.status !== 200 || !r.body) return {st:'unavailable', why: 'ошибка ' + r.status};
  const v = r.body['ISBN:' + isbn13];
  if(!v || !v.title) return {st:'not_found'};
  return {st:'found', data:{title:v.title, subtitle:v.subtitle||'', authors:(v.authors||[]).map(a=>a.name).join(', '),
    publisher:(v.publishers||[]).map(p=>p.name).join(', '), year:yearOf(v.publish_date),
    pages:v.number_of_pages||null, cover_url:(v.cover||{}).medium||'', meta_source:'openlibrary', isbn_checked:2}, get list(){ return [this.data]; }};
}
// Open Library — первой: её ответ привязан к ISBN; Google для российских книг ошибается чаще.
const SOURCES = [['Open Library', fromOpenLibrary], ['Google Books', fromGoogle]];

/* Один ISBN может принадлежать нескольким книгам: издательства переиспользуют номера, сборники
 * идут под ISBN одной из книг (Пелевин: 978-5-264-00005-8 — три разные книги в Open Library).
 * Поэтому опрашиваются все источники, и если они называют разные книги — выбирает человек. */
const CACHE_PREFIX = 'isbn4:';   // v11: новое сравнение названий — старые развилки из кэша не берём
const sameTitle = (a, b) => normText(a) === normText(b);
/* Одна книга у разных каталогов пишется по-разному: «Transhumanism Inc.» и «TRANSHUMANISM INC.
 * (Трансгуманизм Inc.)»; Open Library пишет русские названия латиницей («Siniĭ fonarʹ» = «Синий фонарь»,
 * «Zhiznʹ nasekomykh» = «Жизнь насекомых»). Поэтому сравнение идёт в общей латинской записи (OCR.skel),
 * без скобок и подзаголовка после «:»; допускается 1–2 буквы расхождения в длинных названиях и короткий хвост
 * (до 3 слов). Длинный хвост — это уже сборник («Омон Ра. Жизнь насекомых. Затворник…»), не склеиваем.
 * Замер 08.12.2026 на 40 ISBN Пелевина (Open Library + Google с ключом): сами сохранялись 13 из 40, стало 29+. */
const titleKey = s => (s || '').replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').split(/\s*:\s/)[0]
  .split(/[^0-9A-Za-zА-Яа-яЁё\u0300-\u036f\ufe20-\ufe2f]+/).map(OCR.skel).filter(Boolean).join(' ');
function sameBook(a, b){
  const x = titleKey(a), y = titleKey(b);
  if(!x || !y) return false;
  if(x === y) return true;
  if(Math.min(x.length, y.length) >= 10 && OCR.lev(x, y) <= 2) return true;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  if(s.length < 4 || !l.startsWith(s + ' ')) return false;
  return l.slice(s.length).trim().split(' ').length <= 3;
}
const hasCyr = s => /[а-яё]/i.test(s || '');
function mergeInto(x, c){
  // русское название лучше латинской записи Open Library; «(Трансгуманизм Inc.)» в скобках — не повод менять
  const main = (c.title || '').replace(/\([^)]*\)|\[[^\]]*\]/g, '');
  if(hasCyr(main) && !hasCyr(x.title)){ x.title = c.title; if(c.subtitle) x.subtitle = c.subtitle; }
  for(const f of ['subtitle','publisher','year','pages','cover_url']) if(!x[f] && c[f]) x[f] = c[f];
  if(c.authors && (!x.authors || (!hasCyr(x.authors) && hasCyr(c.authors)))) x.authors = c.authors;
  if(!c.suspect) x.suspect = false;
}
/** → {data|null, candidates:[...], tried:[{src, st, why}]} */
async function lookupISBN(isbn13){
  const cacheKey = CACHE_PREFIX + isbn13;
  const hit = localStorage.getItem(cacheKey);
  if(hit) try { const c = JSON.parse(hit); return {data:c[0], candidates:c, tried:[{src:'кэш', st:'found'}]}; }
          catch(_){ localStorage.removeItem(cacheKey); }
  const tried = [], cands = [];
  for(const [name, fn] of SOURCES){
    const r = await fn(isbn13);
    tried.push({src:name, st:r.st, why:r.why});
    if(r.st === 'found') for(const c of r.list){
      c.isbn13 = isbn13;
      const same = cands.find(x => sameBook(x.title, c.title));
      if(same) mergeInto(same, c); else cands.push(c);
    }
  }
  if(cands.some(c => !c.suspect)) for(let i = cands.length - 1; i >= 0; i--) if(cands[i].suspect) cands.splice(i, 1);
  if(cands.length && !tried.some(t => t.st === 'unavailable')) localStorage.setItem(cacheKey, JSON.stringify(cands));
  return {data:cands[0] || null, candidates:cands, tried};
}
function triedText(tried){
  return tried.map(t => `${t.src}: ${t.st === 'found' ? 'нашёл' : t.st === 'not_found' ? (t.why || 'такой книги нет') : t.why}`).join(' · ');
}
const anyUnavailable = tried => tried.some(t => t.st === 'unavailable');

/* ───────────────────────── сохранение ───────────────────────── */
const seriesLocation = () => localStorage.getItem('s_location') || '';
const seriesGenre    = () => localStorage.getItem('s_genre') || '';
const autoMode       = () => localStorage.getItem('s_auto') !== '0';   // по умолчанию — включено

function newBook(fields){
  const now = nowISO();
  const b = Object.assign({
    uid: uuid(), date_added: now.slice(0,10), device: deviceName(),
    format: 'Бумажная', status: 'Не начата', copies: 1, exported: 0,
  }, fields);
  b.title = (b.title || '').trim();
  b.title_norm = normText(b.title);
  b.pending = b.title ? 0 : 1;
  b.needs_review = (b.pending || !(b.authors||'').trim() || !b.genre) ? 1 : 0;
  b.updated_at = now;
  delete b.cover_url;
  return b;
}
async function saveFound(data){
  const b = newBook(Object.assign({}, data, {location: seriesLocation(), genre: seriesGenre()}));
  const same = data.isbn13 ? (await allBooks()).filter(x => x.isbn13 === data.isbn13) : [];
  if(same.length){
    b.notes = ((b.notes || '') + ' [тот же ISBN у: ' + same.map(x => '«' + displayTitle(x) + '»').join(', ') + ']').trim();
    b.needs_review = 1;
  }
  await putBook(b); await refreshCount(); return b;
}
async function savePending(isbn13){
  const b = newBook({isbn13, title:'', meta_source:'phone', location: seriesLocation(), genre: seriesGenre()});
  await putBook(b); await refreshCount(); return b;
}

/* ───────────────────────── камера ───────────────────────── */
const ZXING_URL = 'https://cdn.jsdelivr.net/npm/@zxing/browser@0.1.5/+esm';
let stream = null, zxingControls = null, rafId = 0, onCodeCb = null;

async function startCamera(onCode){
  onCodeCb = onCode;
  const video = $('#video');
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video:{facingMode:{ideal:'environment'}, width:{ideal:1280}, height:{ideal:720}}, audio:false});
  } catch(e){
    throw new Error(e.name === 'NotAllowedError'
      ? 'Доступ к камере запрещён. Разрешите камеру для этого сайта в настройках браузера.'
      : (!window.isSecureContext
         ? 'Камера работает только по https-адресу.'
         : 'Камера недоступна: ' + e.message));
  }
  video.srcObject = stream; await video.play();
  $('#camera-box').classList.remove('hidden');

  if('BarcodeDetector' in window){
    const supported = await BarcodeDetector.getSupportedFormats();
    const want = ['ean_13','ean_8'].filter(f => supported.includes(f));
    if(want.includes('ean_13')){
      const det = new BarcodeDetector({formats: want});
      const loop = async () => {
        if(!stream) return;
        try {
          const codes = await det.detect(video);
          const book = codes.map(c => c.rawValue).find(isBookEAN);
          if(book && onCodeCb) onCodeCb(book);
        } catch(_){ /* кадр не распознан — продолжаем */ }
        rafId = requestAnimationFrame(loop);
      };
      loop();
      return 'встроенный детектор';
    }
  }
  let ZX;
  try { ZX = await import(ZXING_URL); }
  catch(e){ stopCamera(); throw new Error('Не удалось загрузить распознавание штрихкода (нужен интернет при первом запуске). Введите ISBN вручную.'); }
  const reader = new ZX.BrowserMultiFormatReader();
  zxingControls = await reader.decodeFromVideoElement(video, result => {
    if(result && isBookEAN(result.getText()) && onCodeCb) onCodeCb(result.getText());
  });
  return 'ZXing';
}
function stopCamera(){
  if(rafId) cancelAnimationFrame(rafId), rafId = 0;
  if(zxingControls){ try{ zxingControls.stop(); }catch(_){} zxingControls = null; }
  if(stream){ stream.getTracks().forEach(t => t.stop()); stream = null; }
  const v = $('#video'); if(v) v.srcObject = null;
  $('#camera-box').classList.add('hidden');
}
const cameraOn = () => !!stream;

/* ───────────────────────── серия сканирования ─────────────────────────
 * series — то, что отсканировано с момента нажатия «Сканировать».
 * busy — пока обрабатывается один код, другие игнорируются.
 * lastCode/lastAt — тот же штрихкод в кадре не обрабатывается повторно 4 с. */
let series = [], busy = false, lastCode = '', lastAt = 0, waitingChoice = false;
let lastISBN = '';             // последний отсканированный ISBN — для кнопки «📷» на главном экране
const seen = () => new Set(series.filter(s => s.state !== 'skipped').map(s => s.isbn));

function flash(kind){
  const f = $('#flash'); f.className = 'flash ' + kind;
  setTimeout(() => f.className = 'flash', 350);
  if(navigator.vibrate) navigator.vibrate(kind === 'ok' ? 60 : [40,60,40]);
}

async function processCode(raw, {fromCamera, force=false}){
  const isbn = normISBN(raw);
  if(!isbn){
    showLast(`<b>Это не ISBN</b> — контрольная сумма не сходится: ${esc(raw)}`, '', []);
    return;
  }
  lastISBN = isbn;
  const now = Date.now();
  if(fromCamera){
    if(busy || waitingChoice) return;
    if(isbn === lastCode && now - lastAt < 4000) return;
    lastCode = isbn; lastAt = now;
    if(seen().has(isbn)){
      flash('dup');
      showLast(`Эта книга уже отсканирована в этой серии`, fmtISBN(isbn), []);
      return;
    }
  }
  busy = true;
  try {
    const exist = await findByISBN(isbn);
    if(exist && !force){
      flash('dup');
      const s = addSeries({isbn, uid: exist.uid, title: displayTitle(exist), state:'dup'});
      showLast(`<b>Уже в каталоге:</b> ${esc(displayTitle(exist))}`,
        'У разных книг бывает один ISBN. Если в руках другая книга — нажмите «Это другая книга».',
        [['Открыть', () => openForm(exist, {source: exist.meta_source})],
         ['Это другая книга', () => { series.splice(series.indexOf(s), 1); renderSeries(); processCode(isbn, {fromCamera:false, force:true}); }]]);
      return;
    }

    showLast(`Ищу ${fmtISBN(isbn)}…`, '', []);
    const {data, candidates, tried} = await lookupISBN(isbn);
    const why = triedText(tried);

    if(candidates.length && candidates.every(c => c.suspect)){
      flash('dup');
      waitingChoice = true;
      showSuspect(isbn, candidates[0], why);
    } else if(candidates.length > 1){
      flash('dup');
      waitingChoice = true;
      showChoice(isbn, candidates, why);
    } else if(data){
      flash('ok');
      if(autoMode()){
        const b = await saveFound(data);
        const s = addSeries({isbn, uid:b.uid, title:b.title, authors:b.authors, state:'saved'});
        showLast(`<b>✓ Сохранено:</b> ${esc(b.title)}${b.authors ? ' — ' + esc(b.authors) : ''}`,
          (!hasCyr(b.title) && isbn.startsWith('9785') ? 'Название латиницей (так его пишет Open Library). Если на обложке по-русски — «Править» или «📷 Не та». '
            : 'Не та книга? «📷 Не та» — сфотографируйте обложку или титульный лист.'),
          [['Править', () => openForm(b, {source:b.meta_source})], ['📷 Не та', () => formFromPhoto(b, {source:b.meta_source})],
           ['Отменить', () => undoSeries(s)]]);
      } else {
        waitingChoice = true;
        showLast(`<b>Нашлось:</b> ${esc(data.title)}${data.authors ? ' — ' + esc(data.authors) : ''}`, '', [
          ['Сохранить', async () => { const b = await saveFound(data);
              addSeries({isbn, uid:b.uid, title:b.title, state:'saved'}); doneChoice('✓ Сохранено: ' + b.title); }],
          ['Править', () => { waitingChoice = false; openForm(Object.assign({}, data, {location:seriesLocation(), genre:seriesGenre()}), {source:data.meta_source, isNew:true}); }],
          ['📷 Не та', () => { waitingChoice = false; formFromPhoto(blankFor(isbn), {source:'manual', isNew:true}); }],
          ['Пропустить', () => { addSeries({isbn, title:data.title, state:'skipped'}); doneChoice('Пропущено'); }],
        ]);
      }
    } else {
      flash('dup');
      const note = anyUnavailable(tried)
        ? 'Поиск был неполным — после добавления ключа нажмите в каталоге «Найти данные снова».'
        : 'Ни один каталог эту книгу не знает — данные придётся вписать.';
      if(autoMode()){
        const b = await savePending(isbn);
        const s = addSeries({isbn, uid:b.uid, title:displayTitle(b), state:'pending'});
        showLast(`<b>Не найдено — сохранено в «допишу потом»:</b> ${fmtISBN(isbn)}`, why + '. ' + note,
          [['📷 По обложке', () => formFromPhoto(b, {source:'manual'})],
           ['Вписать сейчас', () => openForm(b, {source:'manual'})], ['Отменить', () => undoSeries(s)]]);
      } else {
        waitingChoice = true;
        const blank = () => ({isbn13:isbn, location:seriesLocation(), genre:seriesGenre()});
        showLast(`<b>Не найдено:</b> ${fmtISBN(isbn)}`, why + '. ' + note, [
          ['📷 По обложке', () => { waitingChoice = false; formFromPhoto(blank(), {source:'manual', isNew:true, why}); }],
          ['Допишу потом', async () => { const b = await savePending(isbn);
              addSeries({isbn, uid:b.uid, title:displayTitle(b), state:'pending'}); doneChoice('Сохранено в «допишу потом»'); }],
          ['Вписать сейчас', () => { waitingChoice = false; openForm(blank(), {source:'manual', isNew:true, why}); }],
          ['Пропустить', () => { addSeries({isbn, title:'ISBN ' + fmtISBN(isbn), state:'skipped'}); doneChoice('Пропущено'); }],
        ]);
      }
    }
  } catch(err){
    showLast(`<b>Ошибка:</b> ${esc(err.message)}`, '', []);
  } finally {
    busy = false;
  }
}
function doneChoice(text){
  waitingChoice = false;
  showLast(esc(text), '', []);
  if(!cameraOn()) hideLastSoon();
}
let lastTimer = 0;
function showLast(html, why, actions){
  clearTimeout(lastTimer);
  const box = $('#last'); box.classList.remove('hidden');
  $('#last-text').innerHTML = html;
  $('#last-why').textContent = why || '';
  const acts = $('#last-acts'); acts.innerHTML = '';
  for(const [label, fn, cls] of actions){
    const b = document.createElement('button');
    b.className = 'btn btn-sm ' + (cls || (label === 'Отменить' || label === 'Пропустить' ? 'btn-ghost' : 'btn-primary'));
    b.textContent = label;
    b.onclick = fn;
    acts.appendChild(b);
  }
}
function hideLastSoon(){ lastTimer = setTimeout(() => $('#last').classList.add('hidden'), 6000); }

/* ───────────────────────── снимок обложки ─────────────────────────
 * Распознанный текст — только подсказка: подсвечивает вариант или заполняет поля формы,
 * а выбирает и сохраняет человек. Ничего не сохраняется по снимку само. */
let photoProvider = null;     // автотест подставляет сюда снимок вместо камеры

/** Камера телефона (обычная, с автофокусом и полным разрешением) → Promise<File|null>.
 *  Вызывать синхронно из нажатия кнопки: иначе браузер не откроет камеру. */
function takePhoto(){
  if(photoProvider) return Promise.resolve(photoProvider());
  return new Promise(res => {
    const inp = $('#photo-input'); inp.value = '';
    let settled = false;
    const done = f => { if(settled) return; settled = true;
      inp.onchange = inp.oncancel = null; window.removeEventListener('focus', onFocus); res(f); };
    // запасной путь для браузеров без события cancel: вернулись без снимка
    const onFocus = () => setTimeout(() => { if(!inp.files.length) done(null); }, 2500);
    inp.onchange = () => done(inp.files[0] || null);
    inp.oncancel = () => done(null);
    window.addEventListener('focus', onFocus);
    inp.click();
  });
}
/** Снять и распознать; ход — в status(text). → ocr | null. Камеру сканера на время снимка выключает. */
async function photoOCR(status, {resume}){
  const wasOn = cameraOn();
  if(wasOn) stopCamera();               // камера телефона одна: сканер её отпускает
  const file = await takePhoto();
  try {
    if(!file){ status('Снимок не сделан.'); return null; }
    status('Распознаю текст…');
    return await OCR.recognize(file, m => {
      const p = Math.round((m.progress || 0) * 100);
      if(m.status === 'recognizing text') status(`Распознаю текст (проход ${m.pass} из ${m.passes})… ${p}%`);
      else if(/load|init/i.test(m.status || '')) status('Загружаю распознаватель (первый раз ≈7 МБ, потом из памяти)… ' + p + '%');
    });
  } catch(e){
    status('Не распознано: ' + e.message);
    return null;
  } finally {
    if(wasOn && resume && currentView === 'scan' && $('#form-book').classList.contains('hidden')) await startSeries();
  }
}
const ocrSnippet = ocr => ocr.text.replace(/\n/g, ' / ').slice(0, 140);
function checkByPhoto(redraw){
  photoOCR(t => { $('#last-why').textContent = t; }, {resume:true}).then(ocr => { if(ocr) redraw(ocr); });
}
const blankFor = isbn => ({isbn13:isbn, location:seriesLocation(), genre:seriesGenre()});

/** «Нашлось только у Google … Это она?» — со сверкой по снимку. */
function showSuspect(isbn, c, why, ocr=null){
  const m = ocr ? OCR.matchCandidates(ocr, [c]) : null, sc = m && m.scores[0];
  const yes = m && m.best === 0;
  let note = `Запись электронной площадки (${c.publisher}) — там часто чужие книги с тем же ISBN. ` + why;
  if(m) note = !ocr.lines.length ? 'На снимке не прочитался текст — снимите ближе, ровно, при хорошем свете.'
    : yes ? `Название на снимке есть (${sc.t} из ${sc.tn} слов) — похоже, это она. Проверьте и нажмите «Да, это она».`
    : `Слов названия на снимке почти нет (${sc.t} из ${sc.tn}) — вероятно, это чужая книга. «Вписать сейчас» заполнит форму по снимку. Распознано: «${ocrSnippet(ocr)}»`;
  showLast(`<b>Нашлось только у Google:</b> ${esc(c.title)}${c.authors ? ' — ' + esc(c.authors) : ''}. Это она?`, note, [
    [(yes ? '★ ' : '') + 'Да, это она', async () => { const b = await saveFound(Object.assign({}, c, {picked: 1}));
        addSeries({isbn, uid:b.uid, title:b.title, state:'saved'}); doneChoice('✓ Сохранено: ' + b.title); },
      m && !yes ? 'btn-ghost' : (yes ? 'btn-primary btn-match' : undefined)],
    ['📷 ' + (ocr ? 'Переснять' : 'Сверить с обложкой'), () => checkByPhoto(o => showSuspect(isbn, c, why, o)), 'btn-ghost'],
    ['Допишу потом', async () => { const b = await savePending(isbn);
        addSeries({isbn, uid:b.uid, title:displayTitle(b), state:'pending'}); doneChoice('Сохранено в «допишу потом»'); }, m ? 'btn-ghost' : undefined],
    ['Вписать сейчас', () => { waitingChoice = false; openForm(blankFor(isbn), {source:'manual', isNew:true, why, ocr}); }],
    ['Пропустить', () => { addSeries({isbn, title:'ISBN ' + fmtISBN(isbn), state:'skipped'}); doneChoice('Пропущено'); }],
  ]);
}

/** «Под ISBN … разные книги — нажмите ту, что в руках» — со сверкой по снимку. */
function showChoice(isbn, candidates, why, ocr=null){
  const m = ocr ? OCR.matchCandidates(ocr, candidates) : null;
  let idx = candidates.map((_, i) => i);
  if(m) idx.sort((i, j) => m.scores[j].score - m.scores[i].score);
  idx = idx.slice(0, 4);
  const label = i => { const c = candidates[i];
    return (m && m.best === i ? '★ ' : '') + c.title.slice(0, 48) + (c.year ? ', ' + c.year : '')
      + (m ? ` · на снимке ${m.scores[i].t} из ${m.scores[i].tn}` : ''); };
  const pick = c => async () => {
    const others = candidates.filter(x => x !== c).map(x => '«' + x.title + '»').join(', ');
    const b = await saveFound(Object.assign({}, c, {picked: 1, notes: '[под этим ISBN в каталогах также: ' + others + ']'}));
    addSeries({isbn, uid:b.uid, title:b.title, state:'saved'}); doneChoice('✓ Сохранено: ' + b.title); };
  let note = 'Издательства иногда дают один номер разным книгам и сборникам. ' + why;
  if(m) note = !ocr.lines.length ? 'На снимке не прочитался текст — снимите ближе, ровно, при хорошем свете.'
    : m.best >= 0 ? `На снимке нашлось название «${candidates[m.best].title}» (★) — проверьте и нажмите его.`
    : idx.every(i => !m.scores[i].t) ? `На снимке нет слов ни одного из названий — возможно, в руках другая книга или сборник. «Вписать сейчас» заполнит форму по снимку. Распознано: «${ocrSnippet(ocr)}»`
    : `Однозначно выбрать по снимку не получилось — совпадения у нескольких вариантов. Распознано: «${ocrSnippet(ocr)}»`;
  showLast(`<b>Под ISBN ${fmtISBN(isbn)} в каталогах разные книги</b> — нажмите ту, что в руках:`, note, [
    ...idx.map(i => [label(i), pick(candidates[i]), m ? (m.best === i ? 'btn-primary btn-match' : 'btn-ghost') : undefined]),
    ['📷 ' + (ocr ? 'Переснять' : 'Сверить с обложкой'), () => checkByPhoto(o => showChoice(isbn, candidates, why, o)), 'btn-ghost'],
    ['Вписать сейчас', () => { waitingChoice = false; openForm(blankFor(isbn), {source:'manual', isNew:true, why, ocr}); }, m && m.best >= 0 ? 'btn-ghost' : undefined],
    ['Пропустить', () => { addSeries({isbn, title:'ISBN ' + fmtISBN(isbn), state:'skipped'}); doneChoice('Пропущено'); }],
  ]);
}

function addSeries(entry){
  series.unshift(entry);
  renderSeries();
  return entry;
}
async function undoSeries(entry){
  if(entry.uid){ await delBook(entry.uid); await refreshCount(); }
  entry.state = 'skipped';
  lastCode = '';
  renderSeries();
  showLast('Отменено — эту книгу можно отсканировать заново', '', []);
}
function renderSeries(){
  const box = $('#series-box');
  if(!series.length){ box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const n = st => series.filter(s => s.state === st).length;
  const parts = [`сохранено ${n('saved')}`];
  if(n('pending')) parts.push(`допишу потом ${n('pending')}`);
  if(n('dup')) parts.push(`уже были ${n('dup')}`);
  if(n('skipped')) parts.push(`пропущено ${n('skipped')}`);
  $('#series-count').textContent = parts.join(', ');
  const icon = {saved:'✓', pending:'…', dup:'=', skipped:'×'};
  $('#series-list').innerHTML = series.slice(0, 30).map(s =>
    `<li class="st-${s.state}" ${s.uid ? `data-uid="${s.uid}"` : ''}><span class="ic">${icon[s.state]}</span>${esc(s.title || 'ISBN ' + fmtISBN(s.isbn))}</li>`).join('');
}

async function startSeries(){
  $('#scan-hint').textContent = '';
  try {
    const how = await startCamera(code => processCode(code, {fromCamera:true}));
    $('#btn-scan').classList.add('hidden');
    $('#btn-stop').classList.remove('hidden');
    $('#scan-hint').textContent = autoMode()
      ? 'Наводите на штрихкоды по очереди — найденные сохраняются сами. (' + how + ')'
      : 'Наводите на штрихкод — после каждой книги спрошу, что делать. (' + how + ')';
    $('#series-opts').open = false;
  } catch(err){
    $('#scan-hint').textContent = err.message;
  }
}
function endSeries(){
  stopCamera();
  $('#btn-scan').classList.remove('hidden');
  $('#btn-stop').classList.add('hidden');
  $('#scan-hint').textContent = series.length ? 'Серия закончена. Новая серия — кнопка «Сканировать».' : '';
  hideLastSoon();
}

/* ───────────────────────── карточка книги ───────────────────────── */
let editingUid = null, formIsNew = false, resumeCamera = false, returnTo = 'scan';

const SRC_LABELS = {google_books:'данные: Google Books', openlibrary:'данные: Open Library',
  cover_ocr:'данные: по снимку обложки — проверьте', ocr_openlibrary:'данные: Open Library по названию с обложки',
  ocr_google:'данные: Google Books по названию с обложки'};
const OCR_SRC = /^(cover_ocr|ocr_)/;
function setBadge(source){
  const badge = $('#src-badge');
  badge.textContent = SRC_LABELS[source] || 'ввод вручную';
  badge.className = 'badge ' + (SRC_LABELS[source] ? 'auto' : 'manual');
  badge.dataset.src = SRC_LABELS[source] ? source : 'manual';
}

/* Форма + снимок: открыть форму и сразу камеру (в одном нажатии — иначе браузер камеру не откроет). */
function formFromPhoto(data, opts){ openForm(data, opts); formOCR(); }
/** Кнопка «📷» на главном экране: форма для последнего отсканированного ISBN (или пустая) + снимок.
 *  Если под этим ISBN книга уже сохранена (в т. ч. не та или «допишу потом») — сохранение её исправит. */
function photoFromMain(){
  const isbn = lastISBN;
  waitingChoice = false;
  formFromPhoto(blankFor(isbn), {source:'manual', isNew:true,
    why: isbn ? `ISBN ${fmtISBN(isbn)} — последняя отсканированная книга. Если на снимке другая книга — очистите поле ISBN.` : ''});
  if(isbn) findByISBN(isbn).then(ex => { if(!ex) return;
    const w = $('#dup-warn'); w.classList.remove('hidden');
    w.textContent = `Под этим ISBN в каталоге уже есть «${displayTitle(ex)}» — при сохранении эта запись будет исправлена.`; });
}
async function formOCR(){
  resetOCRBox(); $('#ocr-box').classList.remove('hidden');
  const ocr = await photoOCR(t => { $('#ocr-status').textContent = t; }, {resume:false});
  if(ocr) await applyOCRToForm(ocr);
}
let formOcr = null;           // снимок, распознанный для открытой формы
function resetOCRBox(){
  formOcr = null;
  $('#ocr-box').classList.add('hidden');
  $('#ocr-status').textContent = ''; $('#ocr-guess').innerHTML = ''; $('#ocr-results').innerHTML = '';
  $('#ocr-lines').innerHTML = ''; $('#ocr-lines-wrap').classList.add('hidden');
}
/** Подставляет в ПУСТЫЕ поля догадку «название / автор», показывает все строки и ищет по названию. */
async function applyOCRToForm(ocr){
  const f = $('#form-book'), st = t => { $('#ocr-status').textContent = t; };
  formOcr = ocr;
  $('#ocr-box').classList.remove('hidden');
  if(!ocr.lines.length){ st('Текст на снимке не прочитался — снимите ближе, ровно, при хорошем свете, без бликов.'); return; }
  const g = OCR.guessTitleAuthor(ocr), filled = [];
  if(g.title && !f.elements.title.value.trim()){ f.elements.title.value = g.title; filled.push('название'); }
  if(g.author && !f.elements.authors.value.trim()){ f.elements.authors.value = g.author; filled.push('автора'); }
  if(filled.length) setBadge('cover_ocr');
  st((filled.length ? 'По снимку подставлено ' + filled.join(' и ') + ' — проверьте и поправьте. '
                    : 'Поля уже заполнены — по снимку ничего не менял. ') +
     `Распознано строк: ${ocr.lines.length} за ${(ocr.ms / 1000).toFixed(1)} с.`);
  $('#ocr-guess').innerHTML = !filled.length && (g.title || g.author)
    ? `<p class="why">Похоже: «${esc(g.title)}»${g.author ? ' — ' + esc(g.author) : ''}</p>
       <button type="button" class="btn btn-ghost btn-sm" id="ocr-apply">Подставить это</button>` : '';
  const ap = $('#ocr-apply');
  if(ap) ap.onclick = () => { if(g.title) f.elements.title.value = g.title; if(g.author) f.elements.authors.value = g.author;
    setBadge('cover_ocr'); $('#ocr-guess').innerHTML = ''; searchForForm(); };
  $('#ocr-lines').innerHTML = ocr.lines.map((l, i) =>
    `<li><span>${esc(l.text)}</span><button type="button" data-i="${i}" data-to="title">в название</button>` +
    `<button type="button" data-i="${i}" data-to="authors">в автора</button></li>`).join('');
  $('#ocr-lines').onclick = e => {
    const b = e.target.closest('button[data-to]'); if(!b) return;
    f.elements[b.dataset.to].value = ocr.lines[+b.dataset.i].text;
    if(badgeSrc() === 'manual') setBadge('cover_ocr');
  };
  $('#ocr-lines-wrap').classList.remove('hidden');
  await searchForForm();
}
const badgeSrc = () => $('#src-badge').dataset.src || 'manual';
/** Поиск по названию и автору из формы. Подставляет только по нажатию. */
async function searchForForm(){
  const f = $('#form-book'), box = $('#ocr-results');
  const t = f.elements.title.value.trim(), a = f.elements.authors.value.trim();
  if(!t && !a){ box.innerHTML = ''; return; }
  box.innerHTML = '<p class="why">Ищу по названию и автору…</p>';
  const {results, tried} = await OCR.searchBook({title: t, author: a, ocr: formOcr, gKey: gKey()});
  const tr = [...new Set(tried.map(x => x.src))].map(src => { const xs = tried.filter(x => x.src === src);
    return src + ': ' + (xs.some(x => x.st !== 'unavailable') ? 'спрошен' : 'недоступен'); }).join(' · ') || 'мало данных для поиска';
  const again = '<button type="button" class="btn btn-ghost btn-sm" id="ocr-again">Искать снова по полям формы</button>';
  box.innerHTML = !results.length
    ? `<p class="why">В каталогах книги с этими словами не нашлось (${tr}). Поправьте название и автора и поищите снова — или сохраните как есть.</p>` + again
    : `<p class="why">В каталогах нашлось (${tr}). Нажмите совпадающую — подставятся название и автор. Год и издательство берите с оборота титула: поиск идёт по произведению, не по изданию.</p>` +
      results.map((r, i) => `<button type="button" class="btn btn-ghost btn-sm ocr-hit" data-i="${i}">${esc(r.title)}${r.authors ? ' — ' + esc(r.authors) : ''} <small>(${r.src === 'ocr_google' ? 'Google' : 'Open Library'})</small></button>`).join('') + again;
  box.onclick = e => {
    if(e.target.closest('#ocr-again')){ searchForForm(); return; }
    const b = e.target.closest('.ocr-hit'); if(!b) return;
    const r = results[+b.dataset.i];
    // латинская запись каталога («Chernovik») не заменяет кириллицу со снимка
    if(!(hasCyr(f.elements.title.value) && !hasCyr(r.title))) f.elements.title.value = r.title;
    if(r.authors && !(hasCyr(f.elements.authors.value) && !hasCyr(r.authors))) f.elements.authors.value = r.authors;
    setBadge(r.src);
    box.querySelectorAll('.ocr-hit').forEach(x => x.classList.toggle('btn-match', x === b));
  };
}

function openForm(data, {source, isNew=false, dup, why, ocr}={}){
  resumeCamera = cameraOn();
  if(resumeCamera) stopCamera();
  returnTo = currentView;
  if(currentView !== 'scan') showView('scan', {keepForm:true});
  editingUid = (!isNew && data && data.uid) ? data.uid : null;
  formIsNew = isNew || !editingUid;

  const f = $('#form-book');
  $('#scan-area').classList.add('hidden');
  f.classList.remove('hidden');
  f.reset();
  for(const [k, v] of Object.entries(data||{})){
    const el = f.elements[k];
    if(el && v !== null && v !== undefined && !(el instanceof RadioNodeList)) el.value = v;
  }
  if(!f.elements.format.value) f.elements.format.value = 'Бумажная';
  if(!f.elements.status.value) f.elements.status.value = 'Не начата';
  if(!f.elements.copies.value) f.elements.copies.value = 1;

  setBadge(source);
  resetOCRBox();

  const cov = $('#cover');
  if(data && data.cover_url){ cov.src = data.cover_url; cov.classList.remove('hidden'); }
  else cov.classList.add('hidden');

  const w = $('#dup-warn');
  if(dup){ w.textContent = dup; w.classList.remove('hidden'); } else w.classList.add('hidden');
  $('#form-why').textContent = why || '';

  window.scrollTo({top:0, behavior:'smooth'});
  if(ocr) applyOCRToForm(ocr);           // снимок уже сделан в карточке выбора
  else if(!f.elements.title.value) setTimeout(() => f.elements.title.focus(), 300);
}
async function closeForm(){
  $('#form-book').classList.add('hidden');
  $('#scan-area').classList.remove('hidden');
  editingUid = null;
  if(returnTo === 'list'){ showView('list'); return; }
  if(resumeCamera){ resumeCamera = false; await startSeries(); }
}

async function saveForm(e){
  e.preventDefault();
  const f = e.target, fd = Object.fromEntries(new FormData(f).entries());
  const title = (fd.title||'').trim();
  if(!title){ toast('Впишите название'); f.elements.title.focus(); return; }

  const isbn13 = normISBN(fd.isbn13);
  if(fd.isbn13 && fd.isbn13.trim() && !isbn13){
    toast('ISBN некорректен — исправьте или очистите поле'); f.elements.isbn13.focus(); return;
  }
  let rec = editingUid ? await getBook(editingUid) : null;
  if(!rec && isbn13) rec = await findByISBN(isbn13);
  if(!rec && formIsNew) {
    const same = await findByTitle(title);
    if(same && !confirm(`Книга «${same.title}» уже есть в каталоге. Сохранить ещё одну запись?`)) return;
  }
  const base = rec || newBook({meta_source: $('#src-badge').dataset.src || 'manual', isbn_checked: 2});
  const book = Object.assign(base, {
    isbn13: isbn13 || null,
    title, title_norm: normText(title),
    subtitle: (fd.subtitle||'').trim(),
    authors: (fd.authors||'').trim(),
    publisher: (fd.publisher||'').trim(),
    year: fd.year ? +fd.year : null,
    pages: fd.pages ? +fd.pages : null,
    genre: fd.genre || '', location: fd.location || '',
    format: fd.format || 'Бумажная', status: fd.status || 'Не начата',
    copies: fd.copies ? +fd.copies : 1,
    rating: fd.rating ? +fd.rating : null,
    notes: (fd.notes||'').trim(),
    pending: 0, picked: 1,                 // сохранено человеком через форму — перепроверка не трогает
    updated_at: nowISO(), exported: 0,
  });
  if(OCR_SRC.test(badgeSrc())) book.meta_source = badgeSrc();   // откуда взяты название и автор
  book.needs_review = (!book.authors || !book.genre) ? 1 : 0;
  await putBook(book);
  // обновить строку серии, если книга оттуда
  const s = series.find(x => x.uid === book.uid || (book.isbn13 && x.isbn === book.isbn13 && x.state !== 'skipped'));
  if(s){ s.uid = book.uid; s.title = book.title; s.state = s.state === 'dup' ? 'dup' : 'saved'; renderSeries(); }
  else if(currentView === 'scan' && returnTo === 'scan' && book.isbn13) addSeries({isbn:book.isbn13, uid:book.uid, title:book.title, state:'saved'});
  await refreshCount();
  toast(rec ? 'Запись обновлена' : 'Книга добавлена в каталог');
  showLast(`<b>✓ Сохранено:</b> ${esc(book.title)}`, '', []);
  await closeForm();
  if(!cameraOn()) hideLastSoon();
}

/* ───────────────────────── каталог ───────────────────────── */
async function renderList(){
  const q = normText($('#search').value);
  const g = $('#f-genre').value, st = $('#f-status').value, sync = $('#f-sync').value;
  const all = await allBooks();
  const books = all.filter(b => {
    if(g && b.genre !== g) return false;
    if(st && b.status !== st) return false;
    if(sync === 'new' && b.exported) return false;
    if(sync === 'review' && !b.needs_review) return false;
    if(sync === 'pending' && !b.pending) return false;
    if(q){
      const hay = normText([b.title,b.subtitle,b.authors,b.publisher,b.notes,b.isbn13].join(' '));
      if(!hay.includes(q)) return false;
    }
    return true;
  }).sort((a,b) => (b.updated_at||'').localeCompare(a.updated_at||''));

  const pend = all.filter(b => b.pending).length, rech = all.filter(needsRecheck).length;
  $('#pending-bar').classList.toggle('hidden', !pend && !rech);
  $('#pending-text').textContent = [pend ? `Допишу потом: ${pend}` : '', rech ? `Перепроверить по ISBN: ${rech}` : ''].filter(Boolean).join(' · ');

  $('#list-count').textContent = `показано ${books.length} из ${all.length}`;
  $('#list').innerHTML = books.map(b => `
    <li data-uid="${b.uid}" class="${b.pending ? 'is-pending' : ''}">
      <div class="t">${b.exported ? '' : '<span class="dot-new" title="ещё не выгружено на ПК"></span>'}${esc(displayTitle(b))}</div>
      <div class="a">${b.pending ? 'нажмите «Править», чтобы вписать название и автора' : esc(b.authors || '— автор не указан —')}</div>
      <div class="m">
        ${b.year ? `<span>${b.year}</span>` : ''}
        ${b.genre ? `<span>${esc(b.genre)}</span>` : ''}
        ${b.location ? `<span>${esc(b.location)}</span>` : ''}
        ${b.isbn13 ? `<span>ISBN ${b.isbn13}</span>` : '<span>без ISBN</span>'}
        ${b.needs_review ? '<span class="tag-review">проверить</span>' : ''}
      </div>
      <div class="acts">
        <button class="edit">Править</button>
        <button class="del">Удалить</button>
      </div>
    </li>`).join('') || '<li class="hint">Ничего не найдено.</li>';
}
const esc = s => String(s==null?'':s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

/* Книги, записанные v1/v2 по ответу Google без сверки ISBN: Google мог подсунуть чужую книгу. */
/* isbn_checked: нет — v1/v2 (первая книга Google); 1 — v3 (сверен ISBN, но только Google); 2 — опрошены все источники. */
const needsRecheck = b => b.meta_source === 'google_books' && (b.isbn_checked || 0) < 2 && !b.picked && b.isbn13;
const BOOK_FIELDS = ['title','subtitle','authors','publisher','year','pages'];
function wrongNote(b){
  return `[по ISBN ${b.isbn13} Google ошибочно дал: «${b.title}»${b.authors ? ' — ' + b.authors : ''}${b.year ? ', ' + b.year : ''}]`;
}
function addNote(b, note){ b.notes = ((b.notes || '') + (b.notes ? ' ' : '') + note).trim(); }
function applyData(b, data){
  Object.assign(b, {title:data.title, title_norm:normText(data.title), subtitle:data.subtitle||'',
    authors:data.authors||'', publisher:data.publisher||'', year:data.year||null, pages:data.pages||null,
    meta_source:data.meta_source, isbn_checked:2, pending:0});
}

/** «Найти данные снова»: ищет «допишу потом» и перепроверяет книги от Google по ISBN.
 *  Книгу, которую правили руками, не переписывает — только помечает «проверить».
 *  Если под ISBN несколько разных книг — сам не выбирает, ставит «проверить» с вариантами. */
async function retryPending({silent=false}={}){
  const btn = $('#btn-retry'); btn.disabled = true;
  const all = await allBooks();
  const todo = all.filter(b => (b.pending && b.isbn13) || needsRecheck(b));
  let found = 0, still = 0, ok = 0, fixed = 0, flagged = 0, unavailable = false;
  const variants = cands => cands.map(c => '«' + c.title + '»').join(', ');
  for(let i = 0; i < todo.length; i++){
    btn.textContent = `Ищу ${i+1} из ${todo.length}…`;
    const b = todo[i];
    const {candidates:cands, tried} = await lookupISBN(b.isbn13);
    const unav = anyUnavailable(tried);
    if(unav) unavailable = true;
    const doubtful = cands.length && cands.every(c => c.suspect);
    if(b.pending){
      if(doubtful){
        const note = `[по ISBN ${b.isbn13} только Google/${cands[0].publisher}: «${cands[0].title}» — часто чужая книга, сверьте]`;
        if(!(b.notes || '').includes(note)) addNote(b, note); else { still++; continue; }
        still++;
      }
      else if(cands.length === 1){ applyData(b, cands[0]); found++; }
      else if(cands.length > 1){
        const note = `[под ISBN ${b.isbn13} в каталогах разные книги: ${variants(cands)} — впишите по обложке]`;
        if(!(b.notes || '').includes(note)) addNote(b, note); else { still++; continue; }
        still++;
      }
      else { still++; continue; }
    } else {
      if(!cands.length && unav) continue;                 // источник молчит — решать не по чему
      if(cands.length === 1 && !doubtful && sameBook(cands[0].title, b.title)){
        b.isbn_checked = 2; ok++; await putBook(b); continue;
      }
      // что приложение записало само (кэш v1/v2 — 'isbn:', v3 — 'isbn2:'); не совпало с записью — правили руками
      let old = null;
      for(const k of ['isbn:', 'isbn2:']) try { old = old || JSON.parse(localStorage.getItem(k + b.isbn13) || 'null'); } catch(_){}
      const untouched = old && sameTitle(old.title, b.title);        // не правили руками
      if(untouched && cands.length <= 1 && !doubtful){
        addNote(b, wrongNote(b));
        if(cands.length){ applyData(b, cands[0]); }
        else { BOOK_FIELDS.forEach(f => b[f] = f === 'year' || f === 'pages' ? null : ''); b.pending = 1; b.isbn_checked = 2; }
        fixed++;
      } else {
        addNote(b, doubtful ? `[по ISBN ${b.isbn13} только Google/${cands[0].publisher} — часто чужая книга, сверьте с обложкой]`
                 : cands.length ? `[по ISBN ${b.isbn13} каталоги дают: ${variants(cands)} — сверьте с обложкой]`
                                : `[по ISBN ${b.isbn13} Google эту книгу не подтвердил — сверьте с обложкой]`);
        b.isbn_checked = 2; b.needs_review = 1; flagged++;
      }
    }
    b.title_norm = normText(b.title);
    if(!b.pending && !b.needs_review) b.needs_review = (!b.authors || !b.genre) ? 1 : 0;
    if(b.pending) b.needs_review = 1;
    b.updated_at = nowISO(); b.exported = 0;
    await putBook(b);
  }
  btn.disabled = false; btn.textContent = 'Найти данные снова';
  const parts = [];
  if(found || still) parts.push(`допишу потом: нашлось ${found}, нет ${still}`);
  if(ok) parts.push(`подтверждено по ISBN ${ok}`);
  if(fixed) parts.push(`исправлено чужих ${fixed}`);
  if(flagged) parts.push(`к сверке с обложкой ${flagged}`);
  if(!silent || fixed || flagged)
    toast((parts.join(' · ') || 'Нечего искать') + (unavailable ? ' (часть источников недоступна — проверьте ключ)' : ''), 6000);
  await refreshCount(); if(currentView === 'list') await renderList();
}

async function refreshCount(){
  const all = await allBooks();
  const neu = all.filter(b => !b.exported).length;
  $('#count').textContent = all.length + (neu ? ` (+${neu})` : '');
}

/* ───────────────────────── выгрузка ───────────────────────── */
const CSV_COLS = [['isbn13','ISBN'],['authors','Автор'],['title','Название'],['genre','Жанр'],
  ['publisher','Издательство'],['year','Год'],['pages','Страниц'],['format','Формат'],
  ['location','Место хранения'],['status','Статус'],['rating','Оценка'],['notes','Заметки'],['uid','uid']];

function csvOf(books){
  const q = v => { const s = v==null?'':String(v); return /[";\n]/.test(s) ? '"'+s.replace(/"/g,'""')+'"' : s; };
  return '﻿' + [CSV_COLS.map(c=>c[1]).join(';')]
    .concat(books.map(b => CSV_COLS.map(c => q(b[c[0]])).join(';'))).join('\r\n');
}
async function exportPayload(kind){
  const books = await allBooks();
  if(!books.length){ toast('Каталог пуст — выгружать нечего'); return null; }
  const stamp = new Date().toISOString().slice(0,10);
  if(kind === 'csv') return {name:`library-${stamp}.csv`, type:'text/csv;charset=utf-8', body:csvOf(books), books};
  const body = JSON.stringify({schema:'home-library/v2', exported_at:nowISO(),
    device: deviceName(), count: books.length, books}, null, 1);
  return {name:`library-${stamp}.json`, type:'application/json', body, books};
}
function download(name, type, body){
  const url = URL.createObjectURL(new Blob([body], {type}));
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
async function markExported(books){
  const now = nowISO();
  for(const b of books){ b.exported = 1; b.exported_at = now; await putBook(b); }
  await refreshCount(); renderSyncInfo();
}
async function renderSyncInfo(){
  const all = await allBooks();
  const neu = all.filter(b => !b.exported).length;
  $('#sync-info').textContent = `Всего на телефоне: ${all.length}. Не выгружено на ПК: ${neu}.`;
  $('#sync-url').value = localStorage.getItem('sync_url') || '';
  $('#gkey').value = gKey();
  if(location.protocol === 'https:' && !$('#sync-msg').textContent){
    $('#sync-msg').className = 'msg';
    $('#sync-msg').textContent = 'Отсюда (https) прямая отправка на ПК браузером запрещена — пользуйтесь «Отправить файл…».';
  }
}
async function pushToPC(e){
  e.preventDefault();
  const url = $('#sync-url').value.trim().replace(/\/$/,'');
  const msg = $('#sync-msg');
  if(!/^https?:\/\/.+/.test(url)){ msg.className='msg err'; msg.textContent='Укажите адрес вида http://192.168.1.50:8765'; return; }
  if(location.protocol === 'https:' && url.startsWith('http:')){
    msg.className = 'msg err';
    msg.textContent = 'С https-адреса браузер не отпускает данные на http-адрес ПК. Используйте «Отправить файл…».';
    return;
  }
  localStorage.setItem('sync_url', url);
  const p = await exportPayload('json'); if(!p) return;
  msg.className = 'msg'; msg.textContent = 'Отправляю…';
  try {
    const r = await fetch(url + '/sync', {method:'POST', headers:{'Content-Type':'application/json'}, body:p.body});
    if(!r.ok) throw new Error('ПК ответил ' + r.status);
    const res = await r.json().catch(() => ({}));
    msg.className = 'msg ok';
    msg.textContent = `Принято на ПК: добавлено ${res.added ?? '?'}, обновлено ${res.updated ?? '?'}` +
      (res.pending ? `, без данных ${res.pending}` : '') + '.';
    await markExported(p.books);
  } catch(err){
    msg.className = 'msg err';
    msg.textContent = 'Не отправилось: ' + err.message + '. Проверьте, что на ПК запущен сервер и телефон в той же сети Wi-Fi.';
  }
}

async function saveKey(e){
  e.preventDefault();
  const key = $('#gkey').value.trim();
  const msg = $('#key-msg');
  if(!key){ localStorage.removeItem('gbooks_key'); msg.className='msg'; msg.textContent='Ключ удалён — поиск только через Open Library.'; return; }
  msg.className = 'msg'; msg.textContent = 'Проверяю ключ…';
  const r = await fromGoogle('9785041620967', key);   // любой ISBN: важен ответ сервера, а не книга
  if(r.st === 'unavailable'){
    msg.className = 'msg err'; msg.textContent = 'Ключ не сохранён: ' + r.why + '.';
    return;
  }
  localStorage.setItem('gbooks_key', key);
  msg.className = 'msg ok';
  msg.textContent = 'Ключ работает и сохранён. Для книг из «допишу потом» нажмите в каталоге «Найти данные снова».';
}

/* ───────────────────────── UI-служебное ───────────────────────── */
const $  = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
let toastTimer = 0;
function toast(msg, ms=2600){
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}
function fillSelect(sel, values, blank){
  sel.innerHTML = (blank !== undefined ? `<option value="">${blank}</option>` : '') +
    values.map(v => `<option>${v}</option>`).join('');
}
function initSelects(){
  fillSelect($('[name=genre]'), GENRES, '— не выбран —');
  fillSelect($('[name=location]'), LOCATIONS, '— не выбрано —');
  fillSelect($('[name=format]'), FORMATS);
  fillSelect($('[name=status]'), STATUSES);
  fillSelect($('#f-genre'), GENRES, 'все жанры');
  fillSelect($('#f-status'), STATUSES, 'любой статус');
  fillSelect($('#s-location'), LOCATIONS, '— не указано —');
  fillSelect($('#s-genre'), GENRES, '— без жанра —');
  $('#s-location').value = seriesLocation();
  $('#s-genre').value = seriesGenre();
  $('#s-auto').checked = autoMode();
  renderSeriesSummary();
}
function renderSeriesSummary(){
  const parts = [seriesLocation() || 'место не указано'];
  if(seriesGenre()) parts.push(seriesGenre());
  parts.push(autoMode() ? 'сохранять сразу' : 'спрашивать');
  $('#series-summary').textContent = parts.join(' · ');
}

let currentView = 'scan';
function showView(name, {keepForm=false}={}){
  if(name !== 'scan' && cameraOn()) endSeries();
  if(!keepForm && !$('#form-book').classList.contains('hidden')){
    $('#form-book').classList.add('hidden'); $('#scan-area').classList.remove('hidden'); editingUid = null; resumeCamera = false;
  }
  currentView = name;
  $$('.view').forEach(v => v.classList.add('hidden'));
  $('#view-' + name).classList.remove('hidden');
  $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === name));
  if(name === 'list') renderList();
  if(name === 'export') renderSyncInfo();
}

/* ───────────────────────── запуск ───────────────────────── */
function wire(){
  initSelects();
  $$('.tab').forEach(t => t.onclick = () => showView(t.dataset.view));

  $('#s-location').onchange = e => { localStorage.setItem('s_location', e.target.value); renderSeriesSummary(); };
  $('#s-genre').onchange    = e => { localStorage.setItem('s_genre', e.target.value); renderSeriesSummary(); };
  $('#s-auto').onchange     = e => { localStorage.setItem('s_auto', e.target.checked ? '1' : '0'); renderSeriesSummary(); };

  $('#btn-scan').onclick = startSeries;
  $('#btn-stop').onclick = endSeries;
  $('#series-list').onclick = async e => {
    const li = e.target.closest('li[data-uid]'); if(!li) return;
    const b = await getBook(li.dataset.uid); if(b) openForm(b, {source:b.meta_source});
  };

  $('#form-isbn').onsubmit = e => {
    e.preventDefault();
    const v = $('#isbn-input').value;
    $('#isbn-input').value = '';
    processCode(v, {fromCamera:false});
  };
  $('#form-book').onsubmit = saveForm;
  $('#btn-back').onclick = closeForm;
  $('#btn-ocr').onclick = formOCR;
  $('#btn-photo').onclick = photoFromMain;
  $('#btn-cancel').onclick = closeForm;
  $('#btn-blank').onclick = () => openForm({location:seriesLocation(), genre:seriesGenre()}, {source:'manual', isNew:true});

  $('#search').oninput = renderList;
  ['#f-genre','#f-status','#f-sync'].forEach(s => $(s).onchange = renderList);
  $('#btn-retry').onclick = () => retryPending();
  $('#list').onclick = async e => {
    const li = e.target.closest('li[data-uid]'); if(!li) return;
    const uid = li.dataset.uid;
    if(e.target.classList.contains('del')){
      const b = await getBook(uid);
      if(confirm(`Удалить «${displayTitle(b)}» с телефона? На ПК запись останется, если уже выгружена.`)){
        await delBook(uid); await renderList(); await refreshCount(); toast('Удалено');
      }
    } else if(e.target.classList.contains('edit')){
      const b = await getBook(uid);
      openForm(b, {source:b.meta_source});
    }
  };

  $('#form-key').onsubmit = saveKey;
  $('#btn-export-json').onclick = async () => {
    const p = await exportPayload('json'); if(!p) return;
    download(p.name, p.type, p.body); await markExported(p.books);
    toast('Файл ' + p.name + ' сохранён в «Загрузки»');
  };
  $('#btn-export-csv').onclick = async () => {
    const p = await exportPayload('csv'); if(!p) return;
    download(p.name, p.type, p.body);
    toast('Файл ' + p.name + ' сохранён в «Загрузки»');
  };
  $('#btn-share').onclick = async () => {
    const p = await exportPayload('json'); if(!p) return;
    const file = new File([p.body], p.name, {type:p.type});
    if(navigator.canShare && navigator.canShare({files:[file]})){
      try { await navigator.share({files:[file], title:'Каталог библиотеки'}); await markExported(p.books); }
      catch(err){ if(err.name !== 'AbortError') toast('Не отправилось: ' + err.message); }
    } else {
      download(p.name, p.type, p.body); await markExported(p.books);
      toast('Отправка файлов не поддерживается — файл сохранён в «Загрузки»');
    }
  };
  $('#btn-mark').onclick = async () => {
    const all = await allBooks();
    if(confirm('Отметить все ' + all.length + ' книг как выгруженные?')) { await markExported(all); toast('Готово'); }
  };
  $('#form-sync').onsubmit = pushToPC;
  $('#btn-wipe').onclick = async () => {
    if(confirm('Удалить ВСЕ книги с телефона? Это необратимо.') &&
       confirm('Точно? Убедитесь, что выгрузка на ПК уже сделана.')){
      await wipeBooks(); await refreshCount(); await renderList(); toast('База на телефоне очищена');
    }
  };

  refreshCount();
  $('h1').insertAdjacentHTML('beforeend', ` <small class="ver">в.${APP_VERSION}</small>`);
  checkUpdate();
  // v3: книги, записанные раньше без сверки ISBN, перепроверяются сами при запуске
  allBooks().then(all => { if(navigator.onLine && all.some(needsRecheck)) setTimeout(() => retryPending({silent:true}), 1500); });
  if('serviceWorker' in navigator && location.protocol === 'https:')
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW не зарегистрирован:', e.message));
}
/* Самообновление: телефон (особенно браузер внутри Telegram) может держать старую копию.
 * Сверяемся с version.json на сайте мимо всех кэшей; новее — сносим кэш и перезагружаемся один раз. */
async function checkUpdate(){
  if(!navigator.onLine) return;
  try {
    const r = await fetch('version.json?t=' + Date.now(), {cache:'no-store'});
    const v = (await r.json()).v;
    if(!(v > APP_VERSION) || sessionStorage.getItem('upd') === String(v)) return;
    sessionStorage.setItem('upd', String(v));
    toast('Загружаю новую версию…', 3000);
    if('serviceWorker' in navigator) for(const reg of await navigator.serviceWorker.getRegistrations()) await reg.unregister();
    if(window.caches) for(const k of await caches.keys()) await caches.delete(k);
    location.replace(location.pathname + '?v=' + v);
  } catch(_){ /* нет version.json или сети — работаем на текущей */ }
}
document.addEventListener('DOMContentLoaded', wire);
// крючок для автотестов: прогнать код «как будто с камеры» без камеры
window.__libTest = {processCode, allBooks, wipeBooks, putBook, retryPending, lookupISBN, fromGoogle,
  OCR, showChoice, showSuspect, sameBook, setPhoto: fn => { photoProvider = fn; }};
