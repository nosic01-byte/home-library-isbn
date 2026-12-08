/* Распознавание текста с фото обложки или титульного листа — подсказка, а не данные.
 *
 * Движок — Tesseract.js (работает в телефоне, без облака и без денег). Первый запуск качает
 * ≈1,1 МБ ядра и ≈5,6 МБ словарей rus+eng с jsdelivr (замер 08.12.2026); дальше словари
 * лежат в IndexedDB браузера, ядро — в HTTP-кэше.
 *
 * Что отсюда выходит:
 *  — recognize(file) → {text, lines:[{text, h, y, conf}]} — строки с высотой букв (крупные = название);
 *  — matchCandidates(ocr, candidates) — сколько слов названия и автора каждого варианта есть на снимке;
 *  — guessTitleAuthor(ocr) — догадка «название / автор» для формы (человек правит и сохраняет);
 *  — searchByTitle(title, author) — поиск в Open Library (и Google Books, если есть ключ) по названию.
 * Ничего из этого не сохраняется само.
 */
'use strict';

const TESS_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.min.js';
const LANGS = ['rus', 'eng'];
const LONG_SIDE = 2000;   // по длинной стороне; замер 08.12 (два прохода, 15 снимков): 2000 px лучше 1600 px — см. STATUS v9

let workerP = null, progressCb = null;

function loadScript(url){
  return new Promise((res, rej) => {
    if(window.Tesseract) return res();
    const s = document.createElement('script');
    s.src = url; s.async = true; s.crossOrigin = 'anonymous';
    s.onload = () => res();
    s.onerror = () => rej(new Error('Не загрузился распознаватель текста (нужен интернет при первом запуске)'));
    document.head.appendChild(s);
  });
}

async function getWorker(){
  if(!workerP) workerP = (async () => {
    await loadScript(TESS_URL);
    // PSM 11 — «разреженный текст»: на обложках надписи разбросаны по картинке
    const w = await window.Tesseract.createWorker(LANGS, 1, {logger: m => progressCb && progressCb(m)});
    await w.setParameters({tessedit_pageseg_mode: '11'});
    return w;
  })().catch(e => { workerP = null; throw e; });
  return workerP;
}

/** Снимок → canvas нужного размера (большие фото уменьшаются, маленькие картинки увеличиваются). */
async function toCanvas(file){
  const bmp = await createImageBitmap(file, {imageOrientation: 'from-image'});
  const k = LONG_SIDE / Math.max(bmp.width, bmp.height);
  const w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, w, h);
  bmp.close && bmp.close();
  return c;
}

const letters = s => (s.match(/[A-Za-zА-Яа-яЁё]/g) || []).length;
const INITIALS = /^([А-ЯЁA-Z]\.){1,3},?$/;          // «Г.Я.» — инициалы автора

/** Серая контрастная копия, вывернутая в негатив: светлые буквы на тёмной обложке становятся тёмными на светлом. */
function invertedCopy(src){
  const c = document.createElement('canvas'); c.width = src.width; c.height = src.height;
  const g = c.getContext('2d'); g.drawImage(src, 0, 0);
  const im = g.getImageData(0, 0, c.width, c.height), d = im.data, n = d.length / 4;
  const L = new Uint8Array(n), hist = new Uint32Array(256);
  for(let i = 0; i < n; i++){ const v = (d[4*i] * 0.299 + d[4*i+1] * 0.587 + d[4*i+2] * 0.114) | 0; L[i] = v; hist[v]++; }
  let lo = 0, hi = 255, acc = 0;                       // растяжка по 1 % / 99 % яркости
  for(let v = 0; v < 256; v++){ acc += hist[v]; if(acc > n * 0.01){ lo = v; break; } }
  acc = 0; for(let v = 255; v >= 0; v--){ acc += hist[v]; if(acc > n * 0.01){ hi = v; break; } }
  const k = 255 / Math.max(1, hi - lo);
  for(let i = 0; i < n; i++){ const v = 255 - Math.max(0, Math.min(255, (L[i] - lo) * k)); d[4*i] = d[4*i+1] = d[4*i+2] = v; }
  g.putImageData(im, 0, 0);
  return c;
}

/** → {text, lines:[{text, h, y, conf}], ms}
 *  Два прохода: снимок как есть и негатив. Замер на 15 тестовых изображениях 08.12.2026 (tests\ocr_covers):
 *  один проход — найдено 17 из 38 слов названий, с негативом — 19 из 38, авторы 19 → 21 из 28. */
export async function recognize(file, onProgress){
  const t0 = performance.now();
  const w = await getWorker();
  const canvas = await toCanvas(file);
  const passes = [canvas, invertedCopy(canvas)];
  const raw = [];
  for(let i = 0; i < passes.length; i++){
    progressCb = m => onProgress && onProgress(Object.assign({}, m, {pass: i + 1, passes: passes.length}));
    const {data} = await w.recognize(passes[i], {}, {text: true, blocks: true});
    // слова с низкой уверенностью на обложке — почти всегда узор, а не буквы
    for(const b of data.blocks || []) for(const p of b.paragraphs || []) for(const l of p.lines || [])
      raw.push({l, words: (l.words || []).filter(x => x.confidence >= 50 &&
        (letters(x.text) >= Math.max(1, x.text.length * 0.6) || INITIALS.test(x.text)))});
  }
  progressCb = null;
  // на русской обложке короткие латинские «слова» — это узор картинки («foe», «IN», «aH»)
  const all = raw.flatMap(r => r.words.map(x => x.text)).join(' ');
  const cyrText = (all.match(/[А-Яа-яЁё]/g) || []).length > (all.match(/[A-Za-z]/g) || []).length;
  const lines = [];
  for(const {l, words} of raw){
    const ws = cyrText ? words.filter(x => !/^[^А-Яа-яЁё]*$/.test(x.text) || letters(x.text) > 3 || /\d/.test(x.text)) : words;
    const text = ws.map(x => x.text).join(' ').replace(/\s+/g, ' ').trim();
    if(letters(text) < 2) continue;
    const dup = lines.find(x => skel(x.text) === skel(text));     // одна строка из обоих проходов
    if(dup) continue;
    lines.push({text, h: l.bbox.y1 - l.bbox.y0, y: l.bbox.y0, x: l.bbox.x0,
      conf: Math.round(ws.reduce((s, x) => s + x.confidence, 0) / ws.length)});
  }
  return {text: lines.map(l => l.text).join('\n'), lines, ms: Math.round(performance.now() - t0)};
}

/* ───────────── сравнение слов: кириллица и латиница сводятся к одной латинской записи ───────────── */
const TR = {а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'e',ж:'zh',з:'z',и:'i',й:'i',к:'k',л:'l',м:'m',н:'n',о:'o',
  п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'h',ц:'ts',ч:'ch',ш:'sh',щ:'sh',ъ:'',ы:'y',ь:'',э:'e',ю:'iu',я:'ia'};
export function skel(word){
  return word.toLowerCase().normalize('NFD').replace(/[̀-ͯ︠-︯]/g, '')
    .replace(/[а-яё]/g, c => TR[c]).replace(/[^a-z0-9]/g, '')
    .replace(/kh/g, 'h').replace(/y/g, 'i').replace(/j/g, 'i').replace(/ii/g, 'i');
}
const STOP = new Set(['and','the','of','или','для','под','про','роман','повесть','рассказы','novel','stories',
  'сборник','книга','том','izd','серия'].map(skel));
export function words(s){
  return (s || '').split(/[^0-9A-Za-zА-Яа-яЁё̀-ͯ︠-︯]+/).map(skel)
    .filter(w => w.length >= 2 && !STOP.has(w));
}
export function lev(a, b){
  if(Math.abs(a.length - b.length) > 2) return 9;
  let prev = Array.from({length: b.length + 1}, (_, i) => i);
  for(let i = 1; i <= a.length; i++){
    const cur = [i];
    for(let j = 1; j <= b.length; j++)
      cur[j] = Math.min(prev[j] + 1, cur[j-1] + 1, prev[j-1] + (a[i-1] === b[j-1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
/* Слово с обложки считается найденным: точное совпадение; 1–2 ошибки распознавания у длинных слов;
 * общее начало (русские окончания: «Пелевина» — «Пелевин»); или кусок склеенного распознавателем текста. */
function found(w, ocrWords, ocrGlued){
  if(ocrWords.has(w)) return true;
  if(w.length < 4) return false;
  const tol = w.length >= 8 ? 2 : 1;
  for(const o of ocrWords){
    if(o.length >= 4 && lev(w, o) <= tol) return true;
    const p = Math.max(4, w.length - 2);
    if(o.length >= p && w.length >= p && o.slice(0, p) === w.slice(0, p)) return true;
  }
  return w.length >= 5 && ocrGlued.includes(w);
}

/** Для каждого варианта: сколько слов названия и автора нашлось на снимке.
 *  → {scores:[{t, tn, a, an, score}], best: индекс | -1} — best только если он один явно впереди. */
export function matchCandidates(ocr, cands){
  const ow = new Set(words(ocr.text)), glued = words(ocr.text).join('');
  const scores = cands.map(c => {
    const tw = [...new Set(words(c.title))], aw = [...new Set(words(c.authors))];
    const t = tw.filter(w => found(w, ow, glued)).length, a = aw.filter(w => found(w, ow, glued)).length;
    // название решает; автор — только добавка (у вариантов одного ISBN автор часто один и тот же)
    const score = (tw.length ? t / tw.length : 0) + (aw.length ? 0.2 * a / aw.length : 0);
    return {t, tn: tw.length, a, an: aw.length, score};
  });
  const order = scores.map((s, i) => i).sort((i, j) => scores[j].score - scores[i].score);
  const b = order[0], s2 = order.length > 1 ? scores[order[1]].score : 0;
  const ok = b !== undefined && scores[b].tn && scores[b].t / scores[b].tn >= 0.5 && scores[b].score - s2 >= 0.25;
  return {scores, best: ok ? b : -1};
}

/* ───────────── догадка «название / автор» по строкам снимка ───────────── */
// Частые имена — чтобы узнать строку автора («Виктор Пелевин», «СЕРГЕЙ ЛУКЬЯНЕНКО»). Это словарь имён, не данные о книге.
const NAMES = new Set(('александр алексей анатолий андрей антон аркадий борис вадим валентин валерий василий '+
  'виктор виталий владимир владислав всеволод вячеслав геннадий георгий глеб григорий даниил денис дмитрий '+
  'евгений егор иван игорь илья кирилл константин лев леонид максим марк михаил никита николай олег павел '+
  'пётр петр роман руслан святослав сергей станислав степан тимур фёдор федор эдуард юрий ярослав '+
  'александра алла анастасия анна валентина вера виктория галина дарья диана евгения екатерина елена '+
  'елизавета жанна зинаида ирина кира ксения лариса лидия любовь людмила маргарита марина мария надежда '+
  'наталья наталия нина ольга полина раиса светлана софия татьяна юлия яна '+
  'boris viktor victor sergei sergey ludmila lyudmila arkady mikhail fyodor leo anton dmitry').split(' ').map(skel));
const NOISE = /издательств|москва|санкт|петербург|эксмо|^аст$|азбука|махаон|росмэн|серия|лауреат|премии|бестселлер|роман$|повесть|^\d+\+$/i;

function isAuthorLine(t){
  const ws = t.split(/\s+/).filter(Boolean);
  if(ws.length > 9 || letters(t) > 60) return false;
  // «Б. О. Унбегаун», «Г. Я. Мякишев, Б. Б. Буховцев» — инициалы перед фамилией (и прописью, и капителью)
  if(/(^|\s)[А-ЯЁA-Z]\.\s?([А-ЯЁA-Z]\.)?\s?[А-ЯЁA-Z][А-ЯЁA-Zа-яёa-z]{2,}/.test(t)) return true;
  if(ws.length > 5 || letters(t) > 40) return false;
  if(ws.some(w => NAMES.has(skel(w)))) return true;
  // «Мякишев Буховцев Сотский»: все слова с заглавной и хоть одно — с окончанием русской фамилии
  return ws.length <= 4 && ws.every(w => /^[А-ЯЁ][а-яёА-ЯЁ-]+,?$/.test(w)) &&
    ws.some(w => /(ов|ев|ёв|ин|ын|ский|цкий|ская|цкая|ова|ева|ина|ына|енко|ук|юк|вич)[,]?$/i.test(w));
}
const fixCase = s => s === s.toUpperCase() && letters(s) > 3
  ? s.charAt(0) + s.slice(1).toLowerCase() : s;
const nameCase = s => s.split(/\s+/).map(w => w === w.toUpperCase() && letters(w) > 2 && !w.includes('.') ? w[0] + w.slice(1).toLowerCase() : w).join(' ');

/** → {title, author} — догадка; пустая строка, если угадать нечего. */
export function guessTitleAuthor(ocr){
  const ls = ocr.lines.filter(l => !NOISE.test(l.text));
  const authorL = ls.filter(l => isAuthorLine(l.text)).sort((a, b) => b.h - a.h)[0];
  const used = new Set(authorL ? [authorL] : []);
  let author = authorL ? authorL.text : '';
  // распознаватель часто режет «ВИКТОР / ПЕЛЕВИН» на две строки: к одному имени добавляем ближайшую строку того же кегля
  if(authorL && authorL.text.split(/\s+/).length === 1){
    const near = ls.filter(l => l !== authorL && letters(l.text) >= 3 && l.text.split(/\s+/).length <= 2 &&
        l.h >= 0.7 * authorL.h && l.h <= 1.4 * authorL.h && Math.abs(l.y - authorL.y) <= 2.5 * authorL.h)
      .sort((a, b) => Math.abs(a.y - authorL.y) - Math.abs(b.y - authorL.y))[0];
    if(near){ author = authorL.text + ' ' + near.text; used.add(near); }
  }
  const rest = ls.filter(l => !used.has(l) && !(authorL && skel(l.text) === skel(authorL.text)) && letters(l.text) >= 3);
  if(!rest.length) return {title: '', author: nameCase(author)};
  const maxH = Math.max(...rest.map(l => l.h));
  const big = rest.filter(l => l.h >= 0.55 * maxH).sort((a, b) => a.y - b.y || a.x - b.x);
  // одно слово, прочитанное дважды («ВИД» и «ВИДЫ» из двух проходов), — один раз
  const tw = big.map(l => l.text).join(' ').split(/\s+/).filter(Boolean);
  const title = tw.filter((w, i) => !tw.some((o, j) => j !== i && o.length > w.length && skel(o).startsWith(skel(w))) &&
    tw.findIndex(o => skel(o) === skel(w)) === i).join(' ');
  return {title: fixCase(title), author: nameCase(author)};
}

/* ───────────── поиск по названию и автору ───────────── */
const hasCyr = s => /[а-яё]/i.test(s || '');
async function getJSON(url){
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 9000);
  try { const r = await fetch(url, {signal: ctl.signal}); return {status: r.status, body: await r.json().catch(() => null)}; }
  catch(e){ return {status: 0}; } finally { clearTimeout(t); }
}
/** Поиск книги по тексту обложки. → {results:[{title, authors, src, rel}], tried:[{src, st}]}
 *  Запросы: «название + автор» и (если автор с фамилией) все книги автора. Каталоги на свободный запрос
 *  отвечают и посторонним, поэтому остаются только книги, у которых не меньше половины слов названия
 *  есть на снимке или в поле «Название». Издательство и год не берём: поиск идёт по произведению,
 *  не по изданию — у Open Library они там от разных изданий. */
export async function searchBook({title = '', author = '', ocr = null, gKey = ''}){
  const ref = title + '\n' + (ocr ? ocr.text : ''), refW = new Set(words(ref)), refG = words(ref).join('');
  const rel = t => { const tw = [...new Set(words(t))]; return tw.length ? tw.filter(w => found(w, refW, refG)).length / tw.length : 0; };
  const surname = author.split(/\s+/).filter(w => letters(w) >= 4 && !NAMES.has(skel(w))).pop() || '';
  const raw = [], tried = [];
  const ol = async (params, what) => {
    const r = await getJSON('https://openlibrary.org/search.json?fields=title,author_name&' + params);
    if(r.status !== 200 || !r.body){ tried.push({src: 'Open Library', what, st: 'unavailable'}); return; }
    tried.push({src: 'Open Library', what, st: r.body.docs.length ? 'found' : 'not_found'});
    for(const d of r.body.docs) raw.push({title: d.title, src: 'ocr_openlibrary',
      authors: (d.author_name || []).find(hasCyr) || (d.author_name || [])[0] || ''});
  };
  const gb = async (q, what) => {
    const r = await getJSON('https://www.googleapis.com/books/v1/volumes?maxResults=40&q=' + encodeURIComponent(q) + '&key=' + encodeURIComponent(gKey));
    if(r.status !== 200 || !r.body){ tried.push({src: 'Google Books', what, st: 'unavailable'}); return; }
    const items = (r.body.items || []).map(i => i.volumeInfo || {}).filter(v => v.title);
    tried.push({src: 'Google Books', what, st: items.length ? 'found' : 'not_found'});
    for(const v of items) raw.push({title: v.title, authors: (v.authors || []).join(', '), src: 'ocr_google'});
  };
  const jobs = [];
  if(letters(title) >= 4) jobs.push(ol('limit=20&q=' + encodeURIComponent((title + ' ' + surname).trim()), 'название'));
  // запасной путь: крупные строки снимка по одной — догадка о названии могла склеить лишнее («Новый детектив, любовник смерти»)
  if(ocr) for(const l of [...ocr.lines].filter(l => letters(l.text) >= 5 && skel(l.text) !== skel(title))
      .sort((a, b) => b.h - a.h).slice(0, 2))
    jobs.push(ol('limit=10&q=' + encodeURIComponent(l.text), 'название'));
  if(surname) jobs.push(ol('limit=100&author=' + encodeURIComponent(author), 'автор'));
  if(gKey && letters(title) >= 4) jobs.push(gb('intitle:' + title + (surname ? ' inauthor:' + surname : ''), 'название'));
  if(gKey && surname) jobs.push(gb('inauthor:' + surname, 'автор'));
  await Promise.all(jobs);
  const seen = new Set(), out = [];
  // половины слов мало, если автор не совпал: «Новый завет» по снимку «Новый детектив, любовник смерти» — мимо
  // автор совпал — значит совпала фамилия: имя «Сергей» есть у тысяч авторов
  const arel = a => rel(a.split(/[\s,]+/).filter(w => !NAMES.has(skel(w))).join(' '));
  const kept = raw.map(r => Object.assign(r, {rel: rel(r.title), arel: arel(r.authors)}))
    .filter(r => words(r.title).length >= 2 ? (r.rel >= 0.66 || (r.rel >= 0.5 && r.arel > 0))
      // название из одного слова («Русские») совпадает с чем угодно — нужен ещё автор или полное совпадение с полем
      : r.rel === 1 && (r.arel > 0 || skel(r.title) === skel(title))).sort((a, b) => (b.rel + 0.5 * b.arel) - (a.rel + 0.5 * a.arel));
  for(const r of kept){
    const k = skel(r.title) + '|' + skel(r.authors);
    if(!seen.has(k)){ seen.add(k); out.push(r); }
  }
  return {results: out.slice(0, 6), tried};
}
