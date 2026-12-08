/* Моя библиотека — PWA-каталог с распознаванием ISBN.
 *
 * Принципы (повторяют серверную часть):
 *  — никаких тихих подстановок: если ISBN не найден в справочниках, книга
 *    заводится вручную и помечается needs_review;
 *  — у каждой книги есть uid (UUID), поэтому повторный импорт на ПК не плодит дубли;
 *  — все данные лежат в IndexedDB на телефоне и никуда сами не уходят.
 */
'use strict';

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
const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random()*16|0; return (c==='x'?r:(r&0x3|0x8)).toString(16); }));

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
  const all = await allBooks();
  return all.find(b => b.isbn13 === isbn13) || null;
}
async function findByTitle(title){
  const tn = normText(title); if(!tn) return null;
  const all = await allBooks();
  return all.find(b => b.title_norm === tn) || null;
}

/* ───────────────────────── поиск метаданных ───────────────────────── */
const LOOKUP_TIMEOUT = 9000;
async function getJSON(url){
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), LOOKUP_TIMEOUT);
  try {
    const r = await fetch(url, {signal: ctl.signal});
    if(!r.ok) return {__status: r.status};
    return await r.json();
  } catch(e){
    return {__error: e.name === 'AbortError' ? 'таймаут' : e.message};
  } finally { clearTimeout(t); }
}
const yearOf = s => { const m = /(1[5-9]\d\d|20\d\d)/.exec(String(s||'')); return m ? +m[1] : null; };

async function fromGoogle(isbn13){
  const key = localStorage.getItem('gbooks_key');
  const d = await getJSON('https://www.googleapis.com/books/v1/volumes?q=isbn:' + isbn13 + (key ? '&key='+encodeURIComponent(key) : ''));
  if(!d || d.__error || d.__status || !d.items || !d.items.length) return null;
  const v = d.items[0].volumeInfo || {};
  if(!v.title) return null;
  return {title:v.title, subtitle:v.subtitle||'', authors:(v.authors||[]).join(', '),
    publisher:v.publisher||'', year:yearOf(v.publishedDate), pages:v.pageCount||null,
    cover_url:(v.imageLinks||{}).thumbnail||'', meta_source:'google_books'};
}
async function fromOpenLibrary(isbn13){
  const d = await getJSON('https://openlibrary.org/api/books?format=json&jscmd=data&bibkeys=ISBN:' + isbn13);
  if(!d || d.__error || d.__status) return null;
  const v = d['ISBN:' + isbn13];
  if(!v || !v.title) return null;
  return {title:v.title, subtitle:v.subtitle||'', authors:(v.authors||[]).map(a=>a.name).join(', '),
    publisher:(v.publishers||[]).map(p=>p.name).join(', '), year:yearOf(v.publish_date),
    pages:v.number_of_pages||null, cover_url:(v.cover||{}).medium||'', meta_source:'openlibrary'};
}
/** Каскад. Возвращает данные книги или null — ничего не выдумывает. */
async function lookupISBN(isbn13){
  const cacheKey = 'isbn:' + isbn13;
  const hit = localStorage.getItem(cacheKey);
  if(hit) try { return JSON.parse(hit); } catch(_){ localStorage.removeItem(cacheKey); }
  for(const src of [fromGoogle, fromOpenLibrary]){
    const d = await src(isbn13);
    if(d){ d.isbn13 = isbn13; localStorage.setItem(cacheKey, JSON.stringify(d)); return d; }
  }
  return null;
}

/* ───────────────────────── сканер штрихкода ───────────────────────── */
const ZXING_URL = 'https://cdn.jsdelivr.net/npm/@zxing/browser@0.1.5/+esm';
let stream = null, zxingControls = null, rafId = 0;

async function startScan(onCode, onStatus){
  const video = $('#video');
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video:{facingMode:{ideal:'environment'}, width:{ideal:1280}, height:{ideal:720}}, audio:false});
  } catch(e){
    throw new Error(e.name === 'NotAllowedError'
      ? 'Доступ к камере запрещён. Разрешите камеру в настройках сайта.'
      : (location.protocol !== 'https:' && location.hostname !== 'localhost'
         ? 'Камера работает только по HTTPS. Откройте приложение по https-адресу.'
         : 'Камера недоступна: ' + e.message));
  }
  video.srcObject = stream; await video.play();
  $('#camera-box').classList.remove('hidden'); $('#btn-scan').classList.add('hidden');

  if('BarcodeDetector' in window){
    const supported = await BarcodeDetector.getSupportedFormats();
    const want = ['ean_13','ean_8'].filter(f => supported.includes(f));
    if(want.includes('ean_13')){
      onStatus('Сканирую (встроенный детектор)…');
      const det = new BarcodeDetector({formats: want});
      const loop = async () => {
        if(!stream) return;
        try {
          const codes = await det.detect(video);
          const book = codes.map(c => c.rawValue).find(isBookEAN);
          if(book){ onCode(book); return; }
        } catch(_){ /* кадр не распознан — продолжаем */ }
        rafId = requestAnimationFrame(loop);
      };
      loop();
      return;
    }
  }
  onStatus('Загружаю библиотеку распознавания…');
  let ZX;
  try { ZX = await import(ZXING_URL); }
  catch(e){ stopScan(); throw new Error('Встроенного детектора нет, а библиотеку распознавания не удалось загрузить (нужен интернет при первом запуске). Введите ISBN вручную.'); }
  onStatus('Сканирую (ZXing)…');
  const reader = new ZX.BrowserMultiFormatReader();
  zxingControls = await reader.decodeFromVideoElement(video, (result, err) => {
    if(result && isBookEAN(result.getText())) onCode(result.getText());
  });
}
function stopScan(){
  if(rafId) cancelAnimationFrame(rafId), rafId = 0;
  if(zxingControls){ try{ zxingControls.stop(); }catch(_){} zxingControls = null; }
  if(stream){ stream.getTracks().forEach(t => t.stop()); stream = null; }
  $('#video').srcObject = null;
  $('#camera-box').classList.add('hidden'); $('#btn-scan').classList.remove('hidden');
}

/* ───────────────────────── UI ───────────────────────── */
const $  = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
let toastTimer = 0;
function toast(msg, ms=2600){
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}
function fillSelect(sel, values, blank){
  sel.innerHTML = (blank ? `<option value="">${blank}</option>` : '') +
    values.map(v => `<option>${v}</option>`).join('');
}
function initSelects(){
  fillSelect($('[name=genre]'), GENRES, '— не выбран —');
  fillSelect($('[name=location]'), LOCATIONS, '— не выбрано —');
  fillSelect($('[name=format]'), FORMATS);
  fillSelect($('[name=status]'), STATUSES);
  fillSelect($('#f-genre'), GENRES, 'все жанры');
  fillSelect($('#f-status'), STATUSES, 'любой статус');
}

function showView(name){
  $$('.view').forEach(v => v.classList.add('hidden'));
  $('#view-' + name).classList.remove('hidden');
  $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === name));
  if(name !== 'scan') stopScan();
  if(name === 'list') renderList();
  if(name === 'export') renderSyncInfo();
}

/* карточка книги */
let editingUid = null;
function fillForm(data, {source, dup}={}){
  const f = $('#form-book');
  f.classList.remove('hidden');
  f.reset();
  for(const [k, v] of Object.entries(data||{})){
    const el = f.elements[k];
    if(el && v !== null && v !== undefined) el.value = v;
  }
  if(!f.elements.format.value) f.elements.format.value = 'Бумажная';
  if(!f.elements.status.value) f.elements.status.value = 'Не начата';
  if(!f.elements.copies.value) f.elements.copies.value = 1;

  const badge = $('#src-badge');
  const labels = {google_books:'данные: Google Books', openlibrary:'данные: Open Library',
                  manual:'ввод вручную', phone:'ввод вручную'};
  badge.textContent = labels[source] || labels.manual;
  badge.className = 'badge ' + (source && source !== 'manual' ? 'auto' : 'manual');

  const cov = $('#cover');
  if(data && data.cover_url){ cov.src = data.cover_url; cov.classList.remove('hidden'); }
  else cov.classList.add('hidden');

  const w = $('#dup-warn');
  if(dup){ w.textContent = `Такая книга уже есть в каталоге (${dup}). Сохранение обновит существующую запись.`;
           w.classList.remove('hidden'); }
  else w.classList.add('hidden');

  f.scrollIntoView({behavior:'smooth', block:'start'});
  if(!f.elements.title.value) f.elements.title.focus();
}
function hideForm(){ $('#form-book').classList.add('hidden'); editingUid = null; }

async function handleISBN(raw){
  const msg = $('#isbn-msg');
  const isbn13 = normISBN(raw);
  if(!isbn13){
    msg.className = 'msg err';
    msg.textContent = 'Это не похоже на ISBN: контрольная сумма не сходится. Проверьте цифры.';
    return;
  }
  const exist = await findByISBN(isbn13);
  if(exist){
    msg.className = 'msg ok'; msg.textContent = 'Книга уже в каталоге — открыл для правки.';
    editingUid = exist.uid;
    fillForm(exist, {source: exist.meta_source, dup: 'добавлена ' + (exist.date_added||'')});
    return;
  }
  msg.className = 'msg'; msg.textContent = 'Ищу по ISBN…';
  const data = await lookupISBN(isbn13);
  editingUid = null;
  if(data){
    msg.className = 'msg ok'; msg.textContent = 'Нашлось: ' + (data.meta_source === 'google_books' ? 'Google Books' : 'Open Library') + '. Проверьте поля и сохраните.';
    fillForm(data, {source: data.meta_source});
  } else {
    msg.className = 'msg err';
    msg.textContent = 'Ни Google Books, ни Open Library этот ISBN не знают. Заполните поля вручную — запись будет помечена «проверить».';
    fillForm({isbn13, needs_review:1}, {source:'manual'});
  }
}

async function saveForm(e){
  e.preventDefault();
  const f = e.target, fd = Object.fromEntries(new FormData(f).entries());
  const title = (fd.title||'').trim();
  if(!title){ toast('Название обязательно'); return; }

  const isbn13 = normISBN(fd.isbn13);
  if(fd.isbn13 && fd.isbn13.trim() && !isbn13){
    $('#isbn-msg').className = 'msg err';
    $('#isbn-msg').textContent = 'ISBN в карточке некорректен — исправьте или очистите поле.';
    return;
  }
  let rec = editingUid ? await getBook(editingUid) : null;
  if(!rec && isbn13) rec = await findByISBN(isbn13);
  if(!rec) rec = await findByTitle(title);

  const now = new Date().toISOString().slice(0,19);
  const book = Object.assign({
    uid: uuid(), date_added: now.slice(0,10), meta_source: 'manual',
    device: navigator.userAgent.includes('Android') ? 'Android' : (/iPhone|iPad/.test(navigator.userAgent) ? 'iOS' : 'браузер'),
  }, rec || {}, {
    isbn13: isbn13 || null,
    title, title_norm: normText(title),
    authors: (fd.authors||'').trim(),
    subtitle: (fd.subtitle||'').trim(),
    publisher: (fd.publisher||'').trim(),
    year: fd.year ? +fd.year : null,
    pages: fd.pages ? +fd.pages : null,
    genre: fd.genre || '', location: fd.location || '',
    format: fd.format || 'Бумажная', status: fd.status || 'Не начата',
    copies: fd.copies ? +fd.copies : 1,
    rating: fd.rating ? +fd.rating : null,
    notes: (fd.notes||'').trim(),
    needs_review: (!(fd.authors||'').trim() || !fd.genre) ? 1 : 0,
    updated_at: now, exported: 0,
  });
  if($('#src-badge').classList.contains('auto') && !rec) book.meta_source = $('#src-badge').textContent.includes('Google') ? 'google_books' : 'openlibrary';

  await putBook(book);
  hideForm();
  $('#isbn-input').value = '';
  $('#isbn-msg').className = 'msg ok';
  $('#isbn-msg').textContent = (rec ? 'Обновлено: ' : 'Добавлено: ') + book.title;
  toast(rec ? 'Запись обновлена' : 'Книга добавлена в каталог');
  await refreshCount();
}

/* каталог */
async function renderList(){
  const q = normText($('#search').value);
  const g = $('#f-genre').value, st = $('#f-status').value, sync = $('#f-sync').value;
  let books = await allBooks();
  books = books.filter(b => {
    if(g && b.genre !== g) return false;
    if(st && b.status !== st) return false;
    if(sync === 'new' && b.exported) return false;
    if(sync === 'review' && !b.needs_review) return false;
    if(q){
      const hay = normText([b.title,b.subtitle,b.authors,b.publisher,b.notes,b.isbn13].join(' '));
      if(!hay.includes(q)) return false;
    }
    return true;
  }).sort((a,b) => (b.updated_at||'').localeCompare(a.updated_at||''));

  $('#list-count').textContent = `показано ${books.length} из ${(await allBooks()).length}`;
  $('#list').innerHTML = books.map(b => `
    <li data-uid="${b.uid}">
      <div class="t">${b.exported ? '' : '<span class="dot-new" title="ещё не выгружено на ПК"></span>'}${esc(b.title)}</div>
      <div class="a">${esc(b.authors || '— автор не указан —')}</div>
      <div class="m">
        ${b.year ? `<span>${b.year}</span>` : ''}
        ${b.genre ? `<span>${esc(b.genre)}</span>` : ''}
        ${b.location ? `<span>${esc(b.location)}</span>` : ''}
        ${b.isbn13 ? `<span>ISBN ${b.isbn13}</span>` : '<span>без ISBN</span>'}
        ${b.needs_review ? '<span style="background:#fee;color:#b42318">проверить</span>' : ''}
      </div>
      <div class="acts">
        <button class="edit">Править</button>
        <button class="del">Удалить</button>
      </div>
    </li>`).join('') || '<li class="hint">Ничего не найдено.</li>';
}
const esc = s => String(s==null?'':s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

async function refreshCount(){
  const all = await allBooks();
  const neu = all.filter(b => !b.exported).length;
  $('#count').textContent = all.length + (neu ? ` (+${neu})` : '');
}

/* выгрузка */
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
  const body = JSON.stringify({
    schema:'home-library/v2', exported_at:new Date().toISOString().slice(0,19),
    device: books[0].device || 'телефон', count: books.length, books}, null, 1);
  return {name:`library-${stamp}.json`, type:'application/json', body, books};
}
function download(name, type, body){
  const url = URL.createObjectURL(new Blob([body], {type}));
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
async function markExported(books){
  const now = new Date().toISOString().slice(0,19);
  for(const b of books){ b.exported = 1; b.exported_at = now; await putBook(b); }
  await refreshCount(); renderSyncInfo();
}
async function renderSyncInfo(){
  const all = await allBooks();
  const neu = all.filter(b => !b.exported);
  $('#sync-info').textContent = `Всего на телефоне: ${all.length}. Не выгружено на ПК: ${neu.length}.`;
  $('#sync-url').value = localStorage.getItem('sync_url') || '';
}

async function pushToPC(e){
  e.preventDefault();
  const url = $('#sync-url').value.trim().replace(/\/$/,'');
  const msg = $('#sync-msg');
  if(!/^https?:\/\/.+/.test(url)){ msg.className='msg err'; msg.textContent='Укажите адрес вида http://192.168.1.50:8765'; return; }
  localStorage.setItem('sync_url', url);
  const p = await exportPayload('json'); if(!p) return;
  msg.className = 'msg'; msg.textContent = 'Отправляю…';
  try {
    const r = await fetch(url + '/sync', {method:'POST', headers:{'Content-Type':'application/json'}, body:p.body});
    if(!r.ok) throw new Error('ПК ответил ' + r.status);
    const res = await r.json().catch(() => ({}));
    msg.className = 'msg ok';
    msg.textContent = `Принято на ПК: добавлено ${res.added ?? '?'}, обновлено ${res.updated ?? '?'}.`;
    await markExported(p.books);
  } catch(err){
    msg.className = 'msg err';
    msg.textContent = 'Не отправилось: ' + err.message + '. Проверьте, что на ПК запущен sync_server.py и телефон в той же сети Wi-Fi.';
  }
}

/* ───────────────────────── запуск ───────────────────────── */
function wire(){
  initSelects();
  $$('.tab').forEach(t => t.onclick = () => showView(t.dataset.view));

  $('#btn-scan').onclick = async () => {
    $('#scan-hint').textContent = '';
    try {
      await startScan(code => {
        stopScan();
        if(navigator.vibrate) navigator.vibrate(60);
        $('#isbn-input').value = code;
        $('#scan-hint').textContent = 'Распознано: ' + code;
        handleISBN(code);
      }, s => $('#scan-hint').textContent = s);
    } catch(err){
      $('#scan-hint').textContent = err.message;
    }
  };
  $('#btn-stop').onclick = () => { stopScan(); $('#scan-hint').textContent = ''; };

  $('#form-isbn').onsubmit = e => { e.preventDefault(); handleISBN($('#isbn-input').value); };
  $('#form-book').onsubmit = saveForm;
  $('#btn-cancel').onclick = () => { hideForm(); $('#isbn-msg').textContent = ''; };
  $('#btn-blank').onclick = () => { editingUid = null; $('#isbn-msg').textContent=''; fillForm({needs_review:1},{source:'manual'}); };

  $('#search').oninput = renderList;
  ['#f-genre','#f-status','#f-sync'].forEach(s => $(s).onchange = renderList);
  $('#list').onclick = async e => {
    const li = e.target.closest('li[data-uid]'); if(!li) return;
    const uid = li.dataset.uid;
    if(e.target.classList.contains('del')){
      const b = await getBook(uid);
      if(confirm(`Удалить «${b.title}» с телефона? На ПК запись останется, если уже выгружена.`)){
        await delBook(uid); await renderList(); await refreshCount(); toast('Удалено');
      }
    } else if(e.target.classList.contains('edit')){
      const b = await getBook(uid);
      editingUid = uid; showView('scan');
      fillForm(b, {source:b.meta_source});
    }
  };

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
  if('serviceWorker' in navigator && location.protocol === 'https:')
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW не зарегистрирован:', e.message));
}
document.addEventListener('DOMContentLoaded', wire);
