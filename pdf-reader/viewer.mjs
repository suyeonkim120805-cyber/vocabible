import {pdfStorage} from './web-storage.mjs';
import {PackedPdfAssets} from './pdf-assets.mjs';
import * as pdfjs from './vendor/pdf/pdf.min.mjs';
import {clean, wordKey, makeTextModel, exportWords} from './model.mjs';

const $ = id => document.getElementById(id);
const reader = $('reader');
const pages = $('pages');
const bubble = $('bubble');
const shell = document.querySelector('.shell');
const assets = name => new URL(name, import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = assets('vendor/pdf/pdf.worker.min.mjs');
const glossary = await fetch(assets('data/glossary.json')).then(response => response.json());
const entries = new Map();
let wordspace;
try {
  if (window.parent !== window && window.parent.location.origin === window.location.origin) {
    wordspace = window.parent.wordspacePdf;
  }
} catch { /* The PDF reader stays standalone under other origins. */ }
const translationCache = new Map();
const awaiting = new Map();
const translationOptions = {sourceLanguage:'en', targetLanguage:'ko'};
const demoSentences = {
  'The committee postponed its decision because the evidence was inconclusive.': '증거가 결정적이지 않았기 때문에 위원회는 결정을 미뤘다.',
  'She revised the proposal after noticing several omissions.': '그녀는 빠진 내용이 여러 곳 있다는 것을 알아차리고 제안서를 수정했다.',
  'The investigator was reluctant to draw a conclusion too early.': '조사관은 너무 일찍 결론을 내리기를 꺼렸다.',
  'Despite their initial disagreement, the two teams reached a compromise.': '처음에는 의견이 달랐지만 두 팀은 타협에 이르렀다.',
  'An exhaustive search revealed a small but significant clue.': '철저한 수색 끝에 작지만 중요한 단서가 드러났다.',
};
Object.assign(glossary, {inconclusive:'결정적이지 않은, 결론이 나지 않는', noticing:'알아차리는', omissions:'누락된 부분들', investigator:'조사관', draw:'(결론을) 내리다, 그리다', despite:'~에도 불구하고', disagreement:'의견 차이, 불일치', reached:'도달했다', revealed:'밝혀냈다, 드러냈다', significant:'중요한, 상당한'});
let translator = null;
let translatingSetup = false;
let translatorAvailable = false;
let translatorRevision = 0;
let ocrWorker;
let ocrQueue = Promise.resolve();
let currentDoc;
let loadRevision = 0;
let renderRevision = 0;
let loadingTask;
let sheets = [];
let pageObserver;
let currentPage = 1;
let zoom = 1;
let readingMode = 'word';
let pinned = false;
let activeHit = null;
let hoverHit = null;
let bubbleMode = 'word';
let bubbleRevision = 0;
let hoverTimer, clickTimer, toastTimer;
let currentName = '';

function toast(text) {
  clearTimeout(toastTimer);
  $('toast').textContent = text;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2900);
}

function engineStatus(title, help, ready = false) {
  $('engineText').textContent = title;
  $('engineHelp').textContent = help;
  $('engineLight').classList.toggle('ready', ready);
  $('enable').hidden = ready || !translatorAvailable;
}

async function enableTranslator() {
  if (translatingSetup || !translatorAvailable) return;
  translatingSetup = true;
  $('enable').disabled = true;
  engineStatus('번역 모델 준비 중', '첫 실행에는 언어 모델을 내려받을 수 있어요.');
  try {
    translator = await globalThis.Translator.create({
      ...translationOptions,
      monitor(monitor) {
        monitor.addEventListener('downloadprogress', ({loaded}) => {
          $('engineHelp').textContent = `언어 모델 다운로드 ${Math.round(loaded * 100)}%`;
        });
      }
    });
    translatorRevision++;
    engineStatus('영어 → 한국어 사용 중', '문장과 전자사전에 없는 단어를 기기에서 번역해요.', true);
    if (activeHit) showBubble(activeHit, bubbleMode, pinned);
    for (const row of entries.values()) {
      if (!row.ko) void fillMeaning(row);
    }
  } catch {
    engineStatus('번역 모델을 열 수 없음', 'Chrome의 모델 다운로드가 허용된 환경에서 다시 시도해 주세요. 내장 뜻과 직접 입력은 사용할 수 있어요.');
  } finally {
    translatingSetup = false;
    $('enable').disabled = false;
  }
}

async function prepareTranslator() {
  if (!globalThis.Translator) {
    engineStatus('내장 단어 뜻 사용 중', '이 브라우저는 기기 내 번역을 지원하지 않아요. 지원되는 데스크톱 Chrome에서 문장 번역을 켤 수 있어요.');
    return;
  }
  try {
    const status = await Translator.availability(translationOptions);
    translatorAvailable = status !== 'unavailable';
    if (!translatorAvailable) {
      engineStatus('내장 단어 뜻 사용 중', '이 Chrome 환경에서는 영어·한국어 번역 모델을 사용할 수 없어요.');
    } else if (status === 'available') {
      void enableTranslator();
    } else {
      $('enable').hidden = false;
    }
  } catch {
    engineStatus('내장 단어 뜻 사용 중', 'Chrome에서 번역 모델 상태를 확인할 수 없어요.');
  }
}

function knownMeaning(word) {
  const key = wordKey(word);
  const stored = entries.get(key)?.ko;
  if (stored) return stored;
  if (Object.hasOwn(glossary, key)) return glossary[key];
  const root = key.endsWith('ies') ? key.slice(0, -3) + 'y' : key.endsWith('s') ? key.slice(0,-1) : '';
  return Object.hasOwn(glossary, root) ? glossary[root] : '';
}

async function translate(text, mode) {
  if (mode === 'word') {
    const known = knownMeaning(text);
    if (known) return known;
  } else if (Object.hasOwn(demoSentences, text)) {
    return demoSentences[text];
  }
  if (!translator) return '';
  const key = `${translatorRevision}:${mode}:${text}`;
  if (translationCache.has(key)) return translationCache.get(key);
  if (awaiting.has(key)) return awaiting.get(key);
  const request = translator.translate(text).then(value => {
    const cleaned = clean(value);
    if (!/[가-힣]/.test(cleaned)) return '';
    if (translationCache.size >= 3000) translationCache.delete(translationCache.keys().next().value);
    translationCache.set(key, cleaned);
    return cleaned;
  }).catch(() => '').finally(() => awaiting.delete(key));
  awaiting.set(key, request);
  return request;
}

function setListOpen(open) {
  shell.classList.toggle('list-closed', !open);
  $('saved').hidden = !open;
  $('toggleList').setAttribute('aria-expanded', String(open));
  $('railReader').classList.toggle('active', !open);
  $('railList').classList.toggle('active', open);
  if (open) $('railList').setAttribute('aria-current', 'true');
  else $('railList').removeAttribute('aria-current');
  if (!open) $('railReader').setAttribute('aria-current', 'page');
  else $('railReader').removeAttribute('aria-current');
}

function renderSaved() {
  const list = $('words');
  const focused = document.activeElement?.dataset?.editKey;
  const range = focused ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  const filter = wordKey($('filter').value);
  const all = [...entries.values()].sort((a, b) => a.added - b.added);
  const ready = all.filter(entry => clean(entry.ko)).length;
  for (const id of ['railCount','topCount','savedCount']) $(id).textContent = all.length;
  $('copy').disabled = $('download').disabled = $('sendWords').disabled = ready === 0;
  $('pending').hidden = ready === all.length;
  $('pending').textContent = `뜻이 비어 있는 ${all.length - ready}개는 복사에서 제외돼요.`;
  list.replaceChildren();
  for (const row of all) {
    const key = wordKey(row.en);
    if (filter && !key.includes(filter) && !row.ko.includes(filter)) continue;
    const card = document.createElement('article');
    card.className = 'entry';
    const top = document.createElement('div');
    top.className = 'entry-top';
    const label = document.createElement('b');
    label.textContent = row.en;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `${row.en} 삭제`);
    remove.addEventListener('click', async () => {
      try {
        pdfStorage.remove(key);
        toast(`${row.en} 삭제했어요.`);
      } catch { toast('단어를 삭제하지 못했어요.'); }
    });
    top.append(label, remove);
    const input = document.createElement('input');
    input.value = row.ko;
    input.placeholder = '한국어 뜻 입력';
    input.dataset.editKey = key;
    input.setAttribute('aria-label', `${row.en}의 한국어 뜻`);
    input.addEventListener('change', () => {
      const current = entries.get(key);
      if (current) void storeRow({...current, ko: clean(input.value), edited: true});
    });
    const origin = document.createElement('small');
    origin.textContent = row.source ? `${row.source} · ${row.page}쪽` : '';
    origin.title = row.context || origin.textContent;
    card.append(top, input, origin);
    list.append(card);
    if (focused === key && range) {
      input.focus({preventScroll:true});
      input.setSelectionRange(...range);
    }
  }
  if (!list.childElementCount) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = all.length ? '일치하는 단어가 없어요.' : 'PDF에서 모르는 단어를 더블클릭하면 여기에 담겨요.';
    list.append(empty);
  }
  for (const node of pages.querySelectorAll('.hit')) {
    node.classList.toggle('collected', entries.has(node.dataset.word));
  }
}

async function storeRow(row) {
  try {
    pdfStorage.set(wordKey(row.en), row);
    return true;
  } catch {
    toast('브라우저에 단어를 저장하지 못했어요.');
    return false;
  }
}

async function fillMeaning(row) {
  const key = wordKey(row.en);
  const meaning = await translate(row.en, 'word');
  const latest = entries.get(key);
  if (!meaning || !latest || latest.ko || latest.edited || latest.added !== row.added) return;
  const dirty = document.activeElement?.dataset?.editKey === key && document.activeElement.value.trim();
  if (!dirty) await storeRow({...latest, ko:meaning});
}

async function addHit(hit) {
  const word = hit.model.word;
  const key = wordKey(word);
  setListOpen(true);
  if (entries.has(key)) {
    toast(`${word}은(는) 이미 모아둔 단어예요.`);
    return;
  }
  const row = {en:word, ko:knownMeaning(word), context:hit.model.sentence, source:currentName, page:hit.page, added:Date.now()};
  if (await storeRow(row)) {
    toast(`${word} · 모은 단어에 담았어요.`);
    if (!row.ko) void fillMeaning(row);
  }
}

pdfStorage.subscribe((key, row) => {
  if (key === null) entries.clear();
  else if (row && typeof row.ko === 'string') entries.set(key, row);
  else entries.delete(key);
  renderSaved();
});
try {
  for (const [key, row] of pdfStorage.getAll()) {
    if (row && typeof row.ko === 'string') entries.set(key, row);
  }
} catch {
  toast('이 브라우저에서 모은 단어를 불러올 수 없어요.');
}
renderSaved();

function getExport() {
  return exportWords([...entries.values()].sort((a,b) => a.added - b.added));
}

async function copyWords() {
  const data = getExport();
  if (!data) return;
  try {
    await navigator.clipboard.writeText(data);
    toast(`${data.split('\n').length}개 복사했어요. WORDSPACE에서 붙여넣으세요.`);
  } catch {
    const dialog = document.createElement('dialog');
    const label = document.createElement('p');
    label.textContent = '텍스트를 선택했어요. Ctrl+C 또는 ⌘C로 복사하세요.';
    const field = document.createElement('textarea');
    field.rows = 10;
    field.cols = 48;
    field.readOnly = true;
    field.value = data;
    const close = document.createElement('button');
    close.textContent = '닫기';
    close.onclick = () => dialog.close();
    dialog.append(label, field, close);
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
    field.select();
  }
}

function downloadWords() {
  const data = getExport();
  if (!data) return;
  const url = URL.createObjectURL(new Blob([data], {type:'text/plain;charset=utf-8'}));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'WORDSPACE_PDF_모은단어.txt';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function clearBubble() {
  clearTimeout(hoverTimer);
  bubbleRevision++;
  pinned = false;
  activeHit = null;
  bubble.hidden = true;
  for (const el of pages.querySelectorAll('.hit.current')) el.classList.remove('current');
}

function positionBubble(hit) {
  if (!hit.node.isConnected) return;
  const anchor = hit.node.getBoundingClientRect();
  const width = bubble.offsetWidth;
  const height = bubble.offsetHeight;
  const maxX = Math.max(9, innerWidth - width - 9);
  const top = anchor.top >= height + 12 ? anchor.top - height - 7 : anchor.bottom + 7;
  bubble.style.left = `${Math.min(maxX, Math.max(9,anchor.left - 4))}px`;
  bubble.style.top = `${Math.max(8, Math.min(innerHeight - height - 8, top))}px`;
}

async function showBubble(hit, mode, lock) {
  if (!hit.node.isConnected) return;
  const revision = ++bubbleRevision;
  activeHit = hit;
  pinned = lock;
  bubbleMode = mode;
  const text = mode === 'sentence' ? hit.model.sentence || hit.model.word : hit.model.word;
  for (const el of pages.querySelectorAll('.hit.current')) el.classList.remove('current');
  if (mode === 'sentence') {
    for (const el of hit.node.parentElement.querySelectorAll(`[data-sentence="${hit.model.sentenceId}"]`)) el.classList.add('current');
  } else hit.node.classList.add('current');
  $('bubbleType').textContent = (mode === 'sentence' ? '문장 해석' : '단어 뜻') + (lock ? ' · 고정됨' : '');
  $('bubbleEnglish').textContent = text;
  const known = mode === 'word' ? knownMeaning(text) : demoSentences[text];
  $('bubbleKorean').textContent = known || (translator ? '뜻을 찾는 중…' : '번역을 켜면 한국어 뜻을 볼 수 있어요.');
  $('sentenceBubble').textContent = mode === 'sentence' ? '단어 뜻 보기' : '문장 보기';
  bubble.hidden = false;
  bubble.classList.toggle('pinned', lock);
  bubble.classList.toggle('sentence', mode === 'sentence');
  positionBubble(hit);
  if (known) return;
  const result = await translate(text, mode);
  if (revision !== bubbleRevision) return;
  $('bubbleKorean').textContent = result || (translator ? '한국어 뜻을 가져오지 못했어요.' : translatorAvailable ? '왼쪽에서 번역을 켜면 볼 수 있어요.' : '이 환경에서는 내장된 뜻만 보여요.');
  positionBubble(hit);
}

function makeHit(model, number, rects, layer) {
  for (const rect of rects) {
    if (rect.width < 1 || rect.height < 1) continue;
    const node = document.createElement('span');
    node.className = 'hit';
    node.dataset.word = wordKey(model.word);
    node.dataset.sentence = model.sentenceId;
    node.classList.toggle('collected', entries.has(node.dataset.word));
    Object.assign(node.style, {
      left:`${rect.left}px`, top:`${rect.top}px`,
      width:`${rect.width}px`, height:`${rect.height}px`
    });
    const hit = {model, node, page:number};
    node.addEventListener('pointerenter', () => {
      hoverHit = hit;
      clearTimeout(hoverTimer);
      if (!pinned) hoverTimer = setTimeout(() => showBubble(hit, readingMode, false), 130);
    });
    node.addEventListener('pointerleave', () => {
      if (hoverHit === hit) hoverHit = null;
      clearTimeout(hoverTimer);
      if (!pinned && activeHit === hit) clearBubble();
    });
    node.addEventListener('click', event => {
      clearTimeout(clickTimer);
      if (event.shiftKey) {
        if (event.detail === 1) void addHit(hit);
      } else if (event.detail === 1) {
        clickTimer = setTimeout(() => {
          if (pinned && activeHit?.node === hit.node) clearBubble();
          else void showBubble(hit, readingMode, true);
        }, 250);
      }
    });
    node.addEventListener('dblclick', event => {
      if (event.shiftKey) return;
      clearTimeout(clickTimer);
      void addHit(hit);
    });
    layer.append(node);
  }
}

function pageMessage(sheet, message, retry) {
  let badge = sheet.querySelector('.page-message');
  if (!badge) {
    badge = document.createElement('div');
    badge.className = 'page-message';
    sheet.append(badge);
  }
  badge.textContent = message;
  if (retry) {
    const button = document.createElement('button');
    button.className = 'btn';
    button.textContent = '다시 인식';
    button.onclick = retry;
    badge.append(button);
  }
  return badge;
}

function attachWords(textLayer, content, page, sheet, hitLayer) {
  let previous;
  const items = content.items.filter(item => typeof item.str === 'string').map(item => {
    const start = item.transform;
    const gap = previous ? Math.abs(start[5] - previous.transform[5]) : 0;
    const size = Math.max(item.height || 0, previous?.height || 0, 8);
    const isLineStart = gap > size * 0.65;
    const breakBefore = gap > size * 1.7 || (isLineStart && /^\s*(?:\d{1,2}[.)]|[A-E][.)]|QUESTION\b)/.test(item.str));
    if (item.str.trim()) previous = item;
    return {...item, breakBefore};
  });
  const model = makeTextModel(items);
  const origin = sheet.getBoundingClientRect();
  const range = document.createRange();
  for (const word of model) {
    const span = textLayer.textDivs[word.item];
    if (!span?.firstChild || !span.isConnected) continue;
    range.setStart(span.firstChild, word.offset);
    range.setEnd(span.firstChild, word.offset + word.length);
    const rects = Array.from(range.getClientRects(), rect => ({
      left:rect.left - origin.left, top:rect.top - origin.top,
      width:rect.width, height:rect.height
    }));
    makeHit(word, page, rects, hitLayer);
  }
  return hitLayer.childElementCount;
}

function getWorker() {
  if (!ocrWorker) {
    ocrWorker = globalThis.Tesseract.createWorker('eng', 1, {
      workerPath:assets('vendor/ocr/worker.min.js'),
      corePath:assets('vendor/ocr/tesseract-core-lstm.js'),
      langPath:assets('vendor/ocr').replace(/\/$/, ''),
      workerBlobURL:false, cacheMethod:'none', gzip:true
    }).catch(error => { ocrWorker = undefined; throw error; });
  }
  return ocrWorker;
}

async function scanPage(sheet, page, hitLayer, rotation, revision) {
  const number = Number(sheet.dataset.number);
  if (sheet.dataset.scanning) return;
  sheet.dataset.scanning = 'true';
  pageMessage(sheet, '이미지에서 영어를 찾는 중…');
  const recognize = async () => {
    if (revision !== renderRevision || !sheet.contains(hitLayer)) return;
    const unscaled = page.getViewport({scale:1, rotation});
    const viewport = page.getViewport({scale:Math.min(2.5, 3600/Math.max(unscaled.width,unscaled.height)), rotation});
    const image = document.createElement('canvas');
    image.width = Math.ceil(viewport.width);
    image.height = Math.ceil(viewport.height);
    await page.render({canvas:image, viewport}).promise;
    try {
      const worker = await getWorker();
      const {data} = await worker.recognize(image, {}, {text:true, blocks:true});
      if (revision !== renderRevision || !sheet.contains(hitLayer)) return;
      const fragments = [];
      for (const block of data.blocks || []) {
        for (const paragraph of block.paragraphs || []) {
          for (const line of paragraph.lines || []) {
            (line.words || []).forEach((word, index) => {
              fragments.push({str:word.text, box:word.bbox, breakBefore:!!(index === 0 && line === paragraph.lines[0] && fragments.length)});
            });
          }
        }
      }
      const sx = sheet.clientWidth / image.width;
      const sy = sheet.clientHeight / image.height;
      hitLayer.replaceChildren();
      for (const word of makeTextModel(fragments)) {
        const {x0,x1,y0,y1} = fragments[word.item].box;
        makeHit(word, number, [{left:x0*sx,top:y0*sy,width:(x1-x0)*sx,height:(y1-y0)*sy}], hitLayer);
      }
      const badge = sheet.querySelector('.page-message');
      if (hitLayer.childElementCount) badge?.remove();
      else pageMessage(sheet, '이 페이지에서 영어를 찾지 못했어요.', retry);
    } finally {
      image.width = image.height = 0;
    }
  };
  const retry = () => void scanPage(sheet, page, hitLayer, rotation, revision);
  const queued = ocrQueue.then(recognize);
  ocrQueue = queued.catch(() => {});
  try { await queued; }
  catch {
    if (revision === renderRevision && sheet.contains(hitLayer)) pageMessage(sheet, '이미지 인식에 실패했어요.', retry);
  } finally {
    delete sheet.dataset.scanning;
  }
}

async function renderPage(sheet, revision) {
  if (!currentDoc || revision !== renderRevision || sheet.dataset.status) return;
  const doc = currentDoc;
  const number = Number(sheet.dataset.number);
  sheet.dataset.status = 'busy';
  try {
    const page = await doc.getPage(number);
    if (revision !== renderRevision) return;
    const original = page.getViewport({scale:1});
    const scale = Number(sheet.dataset.target) / original.width;
    const viewport = page.getViewport({scale});
    sheet.style.width = `${viewport.width}px`;
    sheet.style.height = `${viewport.height}px`;
    sheet.style.setProperty('--scale-factor', scale);
    sheet.style.setProperty('--user-unit', page.userUnit || 1);
    sheet.style.setProperty('--total-scale-factor', 'calc(var(--scale-factor) * var(--user-unit))');
    sheet.style.setProperty('--scale-round-x', '1px');
    sheet.style.setProperty('--scale-round-y', '1px');
    const canvas = document.createElement('canvas');
    const pixelRatio = Math.min(devicePixelRatio || 1, 2, 5500/Math.max(viewport.width,viewport.height));
    canvas.width = Math.ceil(viewport.width * pixelRatio);
    canvas.height = Math.ceil(viewport.height * pixelRatio);
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    canvas.setAttribute('aria-label', `PDF ${number}쪽`);
    const textContainer = document.createElement('div');
    textContainer.className = 'textLayer';
    textContainer.setAttribute('aria-hidden', 'true');
    const hitLayer = document.createElement('div');
    hitLayer.className = 'hit-layer';
    sheet.replaceChildren(canvas, textContainer, hitLayer);
    const [content] = await Promise.all([
      page.getTextContent(),
      page.render({canvas, viewport, transform:[pixelRatio,0,0,pixelRatio,0,0]}).promise,
    ]);
    if (revision !== renderRevision) return;
    const textLayer = new pdfjs.TextLayer({textContentSource: content, container: textContainer, viewport});
    await textLayer.render();
    if (revision !== renderRevision) return;
    sheet.dataset.status = 'ready';
    const hits = attachWords(textLayer, content, number, sheet, hitLayer);
    if (!hits) void scanPage(sheet, page, hitLayer, page.rotate, revision);
  } catch {
    if (revision !== renderRevision) return;
    const retry = () => {
      delete sheet.dataset.status;
      void renderPage(sheet, revision);
    };
    pageMessage(sheet, '이 페이지를 불러오지 못했어요.', retry);
  }
}

function updatePage(number) {
  currentPage = number;
  $('pageInput').value = number;
  $('prev').disabled = number <= 1;
  $('next').disabled = !currentDoc || number >= currentDoc.numPages;
}

function goToPage(number) {
  if (!currentDoc) return;
  const target = Math.max(1, Math.min(currentDoc.numPages, Math.trunc(number) || 1));
  const sheet = sheets[target - 1];
  if (!sheet) return;
  clearBubble();
  reader.scrollTop += sheet.getBoundingClientRect().top - reader.getBoundingClientRect().top - 12;
  updatePage(target);
  void renderPage(sheet, renderRevision);
}

function updateVisiblePage() {
  if (!sheets.length) return;
  if (activeHit) {
    const hitBox = activeHit.node.getBoundingClientRect();
    const readerBox = reader.getBoundingClientRect();
    const inView = hitBox.bottom > readerBox.top && hitBox.top < readerBox.bottom;
    if (!inView || !pinned) clearBubble();
    else positionBubble(activeHit);
  }
  const bounds = reader.getBoundingClientRect();
  const anchor = bounds.top + Math.min(reader.clientHeight * 0.38, 270);
  let low = 0, high = sheets.length - 1;
  while (low < high) {
    const index = (low + high) >> 1;
    if (sheets[index].getBoundingClientRect().bottom >= anchor) high = index;
    else low = index + 1;
  }
  updatePage(low + 1);
  for (let index = 0; index < sheets.length; index++) {
    const item = sheets[index];
    if (Math.abs(index - low) < 7 || item.dataset.status !== 'ready' || item.dataset.scanning) continue;
    item.replaceChildren();
    delete item.dataset.status;
  }
}

let firstPageAspect = 1.414;
let lastLayoutWidth;
function buildPages(targetPage = 1) {
  if (!currentDoc) return;
  clearTimeout(clickTimer);
  clearBubble();
  const revision = ++renderRevision;
  pageObserver?.disconnect();
  const baseWidth = Math.max(272, Math.min(950, reader.clientWidth - 34));
  const width = baseWidth * zoom;
  lastLayoutWidth = reader.clientWidth;
  const fragment = document.createDocumentFragment();
  sheets = Array.from({length:currentDoc.numPages}, (_,index) => {
    const sheet = document.createElement('section');
    sheet.className = 'sheet';
    sheet.dataset.number = index + 1;
    sheet.dataset.target = width;
    sheet.style.width = `${width}px`;
    sheet.style.height = `${width * firstPageAspect}px`;
    fragment.append(sheet);
    return sheet;
  });
  pages.replaceChildren(fragment);
  pageObserver = new IntersectionObserver(events => {
    for (const {target, isIntersecting} of events) {
      if (isIntersecting) void renderPage(target, revision);
    }
  }, {root:reader, rootMargin:'140px 0px'});
  for (const sheet of sheets) pageObserver.observe(sheet);
  goToPage(targetPage);
}

async function openDocument(file) {
  if (!file) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
    toast('PDF 파일을 선택해 주세요.');
    return;
  }
  const revision = ++loadRevision;
  $('filename').textContent = 'PDF 불러오는 중…';
  try {
    const data = new Uint8Array(await file.arrayBuffer());
    if (revision !== loadRevision) return;
    const task = pdfjs.getDocument({
      data,
      cMapPacked:true, useWorkerFetch:false, BinaryDataFactory:PackedPdfAssets,
      standardFontDataUrl:assets('vendor/pdf/standard_fonts/'),
      wasmUrl:assets('vendor/pdf/wasm/'), iccUrl:assets('vendor/pdf/iccs/'),
      isEvalSupported:false, enableXfa:false
    });
    const previousTask = loadingTask;
    loadingTask = task;
    if (previousTask && !currentDoc) previousTask.destroy().catch(() => {});
    task.onPassword = updatePassword => {
      if (revision !== loadRevision) { void task.destroy(); return; }
      const password = window.prompt('이 PDF의 비밀번호를 입력하세요.');
      if (password === null) void task.destroy();
      else updatePassword(password);
    };
    let doc;
    let first;
    try {
      doc = await task.promise;
      first = await doc.getPage(1);
    } catch (error) {
      await task.destroy().catch(() => {});
      throw error;
    }
    if (revision !== loadRevision) { await doc.destroy(); return; }
    const old = currentDoc;
    currentDoc = doc;
    renderingComplete(doc, first, file.name);
    if (old) void old.destroy();
  } catch (error) {
    if (revision !== loadRevision) return;
    $('filename').textContent = currentName || 'PDF 읽기';
    toast(error.name === 'InvalidPDFException' ? '손상됐거나 읽을 수 없는 PDF예요.' : 'PDF를 열지 못했어요. 파일을 다시 선택해 주세요.');
  }
}

function renderingComplete(doc, first, name) {
  const firstView = first.getViewport({scale:1});
  firstPageAspect = firstView.height / firstView.width;
  currentName = name;
  $('filename').textContent = name;
  $('filename').title = name;
  $('total').textContent = `/ ${doc.numPages}`;
  $('pageInput').max = doc.numPages;
  $('welcome').hidden = true;
  $('readerTools').hidden = false;
  readingMode = 'word';
  setMode('word');
  zoom = 1;
  buildPages();
}

function setMode(mode) {
  readingMode = mode;
  for (const [id, kind] of [['wordMode','word'],['sentenceMode','sentence']]) {
    $(id).classList.toggle('active', mode === kind);
    $(id).setAttribute('aria-pressed', String(mode === kind));
  }
  if (activeHit) void showBubble(activeHit, mode, pinned);
  else if (hoverHit?.node.isConnected) void showBubble(hoverHit, mode, false);
}

for (const id of ['openPdf','openTop','drop']) $(id).onclick = () => $('file').click();
$('file').onchange = event => {
  const file = event.target.files[0];
  event.target.value = '';
  void openDocument(file);
};
$('demo').onclick = async () => {
  try {
    const response = await fetch(assets('data/예시.pdf'));
    if (!response.ok) throw Error('Demo unavailable');
    await openDocument(new File([await response.blob()], 'WORDSPACE 예시.pdf',{type:'application/pdf'}));
  } catch { toast('예시 PDF를 열지 못했어요.'); }
};
$('enable').onclick = () => void enableTranslator();
$('railReader').onclick = () => setListOpen(false);
$('railList').onclick = () => setListOpen(true);
$('toggleList').onclick = () => setListOpen($('saved').hidden);
$('hideList').onclick = () => setListOpen(false);
$('filter').oninput = renderSaved;
$('sendWords').onclick = () => {
  const rows = [...entries.values()].sort((a, b) => a.added - b.added)
    .filter(row => clean(row.ko)).map(({en, ko}) => ({en, ko}));
  wordspace?.importWords(rows, window);
};
$('copy').onclick = copyWords;
$('download').onclick = downloadWords;
$('wordMode').onclick = () => setMode('word');
$('sentenceMode').onclick = () => setMode('sentence');
$('closeBubble').onclick = clearBubble;
$('saveBubble').onclick = () => { if (activeHit) void addHit(activeHit); };
$('sentenceBubble').onclick = () => {
  if (activeHit) void showBubble(activeHit, bubbleMode === 'sentence' ? 'word' : 'sentence', true);
};
$('prev').onclick = () => goToPage(currentPage - 1);
$('next').onclick = () => goToPage(currentPage + 1);
$('pageInput').onchange = event => goToPage(Number(event.target.value));
$('pageInput').onkeydown = event => { if (event.key === 'Enter') event.target.blur(); };
function changeZoom(amount) {
  const next = Math.min(2.25, Math.max(0.65, zoom + amount));
  if (next === zoom || !currentDoc) return;
  zoom = next;
  buildPages(currentPage);
}
$('zoomOut').onclick = () => changeZoom(-.15);
$('zoomIn').onclick = () => changeZoom(.15);
$('scan').onclick = async () => {
  const sheet = sheets[currentPage - 1];
  const revision = renderRevision;
  const doc = currentDoc;
  const hitLayer = sheet?.querySelector('.hit-layer');
  if (!doc || !hitLayer || sheet.dataset.status !== 'ready') {
    toast('페이지가 표시된 뒤 OCR을 눌러 주세요.');
    return;
  }
  const page = await doc.getPage(Number(sheet.dataset.number)).catch(() => null);
  if (page && revision === renderRevision && sheet.contains(hitLayer)) {
    clearBubble();
    void scanPage(sheet, page, hitLayer, page.rotate, revision);
  }
};
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') clearBubble();
});
document.addEventListener('dragover', event => {
  if (event.dataTransfer.types.includes('Files')) event.preventDefault();
});
document.addEventListener('drop', event => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  reader.classList.remove('drag-in');
  void openDocument(event.dataTransfer.files[0]);
});
reader.ondragover = event => {
  if (event.dataTransfer.types.includes('Files')) reader.classList.add('drag-in');
};
reader.ondragleave = event => {
  if (!reader.contains(event.relatedTarget)) reader.classList.remove('drag-in');
};
let resizeTimer;
new ResizeObserver(() => {
  if (!currentDoc || Math.abs(lastLayoutWidth - reader.clientWidth) < 3) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => buildPages(currentPage), 180);
}).observe(reader);
let scrollPending = false;
reader.addEventListener('scroll', () => {
  if (scrollPending) return;
  scrollPending = true;
  requestAnimationFrame(() => {
    scrollPending = false;
    updateVisiblePage();
  });
});
if (wordspace) {
  document.body.classList.add('embedded');
  const settings = document.querySelector('.settings');
  $('readerTools').before(settings);
  $('sendWords').hidden = false;
}
setListOpen(innerWidth >= (wordspace ? 810 : 980));
void prepareTranslator();
