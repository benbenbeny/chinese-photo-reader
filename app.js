const $ = id => document.getElementById(id);
const MAX_ANALYSIS_REQUESTS = 2;
const OCR_LANG_DATA = 'https://tessdata.projectnaptha.com/4.0.0';
const SETTINGS_KEY = 'cn-reader-settings-v1';

let raw = '';
let photo = null;
let photoUrl = null;
let worker = null;
let workerLanguage = '';
let workerTransition = Promise.resolve();
let tesseractLoad = null;
let openIndex = -1;
let ocrBusy = false;
let pinyinApi = null;
let pinyinError = '';
let cacheWarning = '';
let activeAnalysisRequests = 0;
let analysisRun = null;
const analysisCache = new Map();
const analysisErrors = new Map();
const analysisRequests = new Map();
const analysisQueue = [];
const queuedKeys = new Set();
const pinyinErrors = new Map();

const demo = '我今天想去中国旅行。学习中文很有意思。';
const known = {
  '我今天想去中国旅行。': {
    en: 'I want to travel to China today.',
    ko: '나는 오늘 중국으로 여행을 가고 싶다.',
    words: [
      { w: '我', meaning: '나', hanja: '나 아' },
      { w: '今天', meaning: '오늘', hanja: '이제 금 · 하늘 천' },
      { w: '想', meaning: '~하고 싶다', hanja: '생각 상' },
      { w: '去', meaning: '가다', hanja: '갈 거' },
      { w: '中国', meaning: '중국', hanja: '가운데 중 · 나라 국' },
      { w: '旅行', meaning: '여행하다', hanja: '나그네 려 · 다닐 행' }
    ]
  },
  '学习中文很有意思。': {
    en: 'Learning Chinese is very interesting.',
    ko: '중국어를 배우는 것은 매우 재미있다.',
    words: [
      { w: '学习', meaning: '배우다', hanja: '배울 학 · 익힐 습' },
      { w: '中文', meaning: '중국어', hanja: '가운데 중 · 글월 문' },
      { w: '很', meaning: '매우', hanja: '어길 흔' },
      { w: '有意思', meaning: '재미있다', hanja: '있을 유 · 뜻 의 · 생각 사' }
    ]
  }
};

const knownByKey = new Map(Object.entries(known).map(([text, value]) => [normalizeSentence(text), value]));

function normalizeSentence(text) {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function status(message) {
  $('status').textContent = message;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function sentenceList(text) {
  return (text.match(/[^。！？!?\n]+[。！？!?]?/g) || []).map(value => value.trim()).filter(Boolean);
}

function splitWords(text) {
  if (pinyinApi?.segment) {
    const segments = pinyinApi.segment(text).map(part => part.origin).filter(Boolean);
    if (segments.join('') === text) return segments;
  }
  if (Intl.Segmenter) {
    return [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(text)]
      .map(part => part.segment)
      .filter(Boolean);
  }
  return [...text];
}

function getSentencePinyin(text) {
  if (!pinyinApi) return null;
  try {
    const characters = [...text];
    const values = pinyinApi.pinyin(text, { type: 'array', toneType: 'symbol' });
    if (!Array.isArray(values) || values.length !== characters.length) {
      throw new Error('拼音 결과가 원문 글자 수와 일치하지 않습니다.');
    }
    pinyinErrors.delete(normalizeSentence(text));
    return values;
  } catch (error) {
    pinyinErrors.set(normalizeSentence(text), error.message || '拼音 생성 실패');
    $('pinyinStatus').textContent = '拼音 생성 오류: ' + (error.message || '결과를 만들 수 없습니다.');
    return null;
  }
}

function loadPinyin() {
  const script = document.createElement('script');
  script.src = 'https://cdn.jsdelivr.net/npm/pinyin-pro@3.29.5/dist/index.js';
  script.async = true;
  script.onload = () => {
    const api = window.pinyinPro;
    if (typeof api?.pinyin !== 'function' || typeof api?.segment !== 'function') {
      pinyinError = '라이브러리 API를 확인할 수 없습니다.';
      $('pinyinStatus').textContent = '拼音 오류: ' + pinyinError;
      render();
      return;
    }
    pinyinApi = api;
    $('pinyinStatus').textContent = '';
    render();
  };
  script.onerror = () => {
    pinyinError = 'pinyin-pro 라이브러리를 불러오지 못했습니다. 인터넷 연결을 확인하세요.';
    $('pinyinStatus').textContent = '拼音 오류: ' + pinyinError;
    render();
  };
  document.head.append(script);
}

function loadTesseract() {
  if (window.Tesseract?.createWorker) return Promise.resolve(window.Tesseract);
  if (tesseractLoad) return tesseractLoad;
  tesseractLoad = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
    script.async = true;
    script.onload = () => {
      if (window.Tesseract?.createWorker) resolve(window.Tesseract);
      else {
        tesseractLoad = null;
        reject(new Error('Tesseract.js API를 찾을 수 없습니다.'));
      }
    };
    script.onerror = () => {
      tesseractLoad = null;
      reject(new Error('Tesseract.js 라이브러리를 불러오지 못했습니다.'));
    };
    document.head.append(script);
  });
  return tesseractLoad;
}

function speak(text) {
  if (!('speechSynthesis' in window)) {
    status('음성 재생 미지원');
    return;
  }
  speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = 'zh-CN';
  utterance.rate = Number($('rate').value);
  const voices = speechSynthesis.getVoices();
  utterance.voice = voices.find(voice => voice.lang.toLowerCase().startsWith('zh-cn'))
    || voices.find(voice => voice.lang.toLowerCase().startsWith('zh'))
    || null;
  speechSynthesis.speak(utterance);
}

function getCachedAnalysis(key) {
  return analysisCache.get(key) || knownByKey.get(key) || null;
}

function isAnalysisPending(key) {
  return analysisRequests.has(key) || queuedKeys.has(key);
}

function renderAnalysis(sentence, detail) {
  const key = normalizeSentence(sentence);
  const result = getCachedAnalysis(key);
  if (result) {
    const translations = element('div', 'translationline');
    translations.append(
      element('div', '', 'EN · ' + result.en),
      element('div', '', 'KR · ' + result.ko)
    );
    detail.append(translations);
    const cards = element('div', 'cards');
    result.words.forEach(({ w, meaning, hanja }) => {
      const card = element('button', 'card');
      const top = element('div', 'top');
      top.append(element('strong', '', w), element('span', '', meaning));
      card.append(top, element('div', 'hanja', hanja));
      card.onclick = () => speak(w);
      cards.append(card);
    });
    detail.append(cards);
    return;
  }

  const error = analysisErrors.get(key);
  if (error) {
    const message = element('div', 'small', '분석 실패: ' + error);
    const retry = element('button', '', '다시 시도');
    retry.onclick = () => retryAnalysis(sentence);
    detail.append(message, retry);
    return;
  }
  detail.append(element('div', 'small', isAnalysisPending(key) ? '문장 분석 중…' : '문장 분석 대기 중…'));
}

function render() {
  const host = $('sentences');
  host.replaceChildren();
  sentenceList(raw).forEach((sentence, index) => {
    const article = element('article', 'sentence');
    const header = element('div', 'row');
    const toggle = element('button', '', '문장 ' + (index + 1) + ' · ' + (openIndex === index ? '접기' : '해석 펼치기'));
    const play = element('button', '', '▶ 문장 듣기');
    toggle.onclick = () => {
      openIndex = openIndex === index ? -1 : index;
      render();
    };
    play.onclick = () => speak(sentence);
    header.append(toggle, play);
    article.append(header);

    const pinyin = getSentencePinyin(sentence);
    const sentenceError = pinyinErrors.get(normalizeSentence(sentence));
    const wordRow = element('div', 'words');
    let characterIndex = 0;
    splitWords(sentence).forEach(word => {
      if (/^[\p{P}\p{S}\s]+$/u.test(word)) {
        wordRow.append(element('span', 'punct', word));
        characterIndex += [...word].length;
        return;
      }
      const button = element('button', 'word');
      const han = element('span', 'han');
      [...word].forEach(character => {
        const characterColumn = element('span', 'char');
        const pronunciation = pinyin
          ? pinyin[characterIndex] || ''
          : pinyinError || sentenceError ? '错误' : '…';
        const pinyinClass = pinyin || (!pinyinError && !sentenceError) ? 'py' : 'py error';
        characterColumn.append(element('span', '', character), element('span', pinyinClass, pronunciation));
        han.append(characterColumn);
        characterIndex += 1;
      });
      button.append(han);
      button.onclick = () => speak(word);
      wordRow.append(button);
    });
    article.append(wordRow);

    if (openIndex === index) {
      const detail = element('div', 'detail');
      renderAnalysis(sentence, detail);
      article.append(detail);
    }
    host.append(article);
  });
}

function updateAnalysisStatus() {
  const node = $('analysisStatus');
  if (!analysisRun?.keys.length) {
    node.textContent = '분석할 문장이 없습니다.';
    return;
  }
  const run = analysisRun;
  const completed = run.completed.size;
  const failed = run.failed.size;
  const elapsed = (time) => ((time - run.startedAt) / 1000).toFixed(1) + '초';
  let message;
  if (completed === run.keys.length) {
    const first = run.firstReadyAt === null ? '' : ' · 첫 문장 ' + elapsed(run.firstReadyAt);
    message = '분석 완료' + first + ' · 전체 ' + elapsed(run.finishedAt || performance.now());
    if (failed) message += ' · 실패 ' + failed;
  } else if (run.firstReadyAt !== null) {
    message = '첫 문장 분석 완료 · ' + elapsed(run.firstReadyAt) + ' · 나머지 ' + (run.keys.length - completed) + '개 분석 중';
  } else {
    message = '문장 분석 중 · 첫 문장 우선 · ' + completed + '/' + run.keys.length;
  }
  if (cacheWarning) message += ' · 로컬 캐시 사용 불가';
  node.textContent = message;
}

function markAnalysisSettled(key, failed = false) {
  if (!analysisRun || !analysisRun.keys.includes(key) || analysisRun.completed.has(key)) return;
  analysisRun.completed.add(key);
  if (failed) analysisRun.failed.add(key);
  if (key === analysisRun.firstKey) analysisRun.firstReadyAt = performance.now();
  if (analysisRun.completed.size === analysisRun.keys.length) analysisRun.finishedAt = performance.now();
  updateAnalysisStatus();
  const openedSentence = sentenceList(raw)[openIndex];
  if (openedSentence && normalizeSentence(openedSentence) === key) render();
}

function enqueueAnalysis(sentence) {
  const key = normalizeSentence(sentence);
  if (!key || getCachedAnalysis(key) || analysisErrors.has(key)) {
    markAnalysisSettled(key, analysisErrors.has(key));
    return;
  }
  if (analysisRequests.has(key) || queuedKeys.has(key)) return;
  let resolveRequest;
  const promise = new Promise(resolve => { resolveRequest = resolve; });
  analysisRequests.set(key, promise);
  queuedKeys.add(key);
  analysisQueue.push({ key, sentence, resolve: resolveRequest });
  pumpAnalysisQueue();
}

function pumpAnalysisQueue() {
  while (activeAnalysisRequests < MAX_ANALYSIS_REQUESTS && analysisQueue.length) {
    const task = analysisQueue.shift();
    queuedKeys.delete(task.key);
    activeAnalysisRequests += 1;
    processAnalysis(task);
  }
}

function validAnalysis(value) {
  return value && typeof value.en === 'string' && typeof value.ko === 'string'
    && Array.isArray(value.words)
    && value.words.every(word => word && typeof word.w === 'string'
      && typeof word.meaning === 'string' && typeof word.hanja === 'string');
}

async function processAnalysis(task) {
  let result = null;
  let error = '';
  try {
    let saved = null;
    try {
      saved = await getSavedAnalysis(task.key, task.sentence);
    } catch (cacheError) {
      cacheWarning = cacheError.message || 'IndexedDB를 사용할 수 없습니다.';
    }
    if (saved && validAnalysis(saved)) {
      result = saved;
      analysisCache.set(task.key, result);
      try {
        await saveAnalysis(task.key, result);
      } catch (cacheError) {
        cacheWarning = cacheError.message || '로컬 캐시에 저장할 수 없습니다.';
        updateAnalysisStatus();
      }
    } else {
      const response = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: task.sentence })
      });
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error('번역 서비스에서 올바른 응답을 받지 못했습니다.');
      }
      if (!response.ok) throw new Error(payload.error || '번역 서비스 오류 (' + response.status + ')');
      if (!validAnalysis(payload)) throw new Error('번역 결과 형식이 올바르지 않습니다.');
      result = payload;
      analysisCache.set(task.key, result);
      try {
        await saveAnalysis(task.key, result);
      } catch (cacheError) {
        cacheWarning = cacheError.message || '로컬 캐시에 저장할 수 없습니다.';
        updateAnalysisStatus();
      }
    }
  } catch (requestError) {
    error = requestError.message || '문장 분석 실패';
    analysisErrors.set(task.key, error);
  } finally {
    if (result) analysisErrors.delete(task.key);
    activeAnalysisRequests -= 1;
    analysisRequests.delete(task.key);
    task.resolve(result);
    markAnalysisSettled(task.key, Boolean(error));
    pumpAnalysisQueue();
  }
}

function retryAnalysis(sentence) {
  const key = normalizeSentence(sentence);
  if (analysisCache.has(key) || analysisRequests.has(key) || queuedKeys.has(key)) return;
  analysisErrors.delete(key);
  if (analysisRun?.keys.includes(key)) {
    analysisRun.completed.delete(key);
    analysisRun.failed.delete(key);
    analysisRun.finishedAt = null;
  }
  enqueueAnalysis(sentence);
  updateAnalysisStatus();
  render();
}

function startAnalysis(text) {
  const sentences = sentenceList(text);
  const keys = [...new Set(sentences.map(normalizeSentence).filter(Boolean))];
  const requiredKeys = new Set(keys);
  const waiting = analysisQueue.filter(task => requiredKeys.has(task.key));
  analysisQueue.forEach(task => {
    if (!requiredKeys.has(task.key)) {
      queuedKeys.delete(task.key);
      analysisRequests.delete(task.key);
      task.resolve(null);
    }
  });
  analysisQueue.splice(0, analysisQueue.length, ...waiting);
  analysisRun = {
    keys,
    firstKey: keys[0] || '',
    startedAt: performance.now(),
    firstReadyAt: null,
    finishedAt: null,
    completed: new Set(),
    failed: new Set()
  };
  keys.forEach(key => {
    if (getCachedAnalysis(key)) {
      analysisRun.completed.add(key);
      if (key === analysisRun.firstKey && analysisRun.firstReadyAt === null) {
        analysisRun.firstReadyAt = performance.now();
      }
    } else if (analysisErrors.has(key)) {
      analysisRun.completed.add(key);
      analysisRun.failed.add(key);
      if (key === analysisRun.firstKey) analysisRun.firstReadyAt = performance.now();
    } else {
      enqueueAnalysis(sentences.find(sentence => normalizeSentence(sentence) === key));
    }
  });
  if (analysisRun.completed.size === keys.length) analysisRun.finishedAt = performance.now();
  updateAnalysisStatus();
}

function setRawText(text, openFirst = false) {
  raw = text.trim();
  $('text').value = raw;
  openIndex = openFirst && sentenceList(raw).length ? 0 : -1;
  render();
  startAnalysis(raw);
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('이 브라우저에서 로컬 캐시를 사용할 수 없습니다.'));
      return;
    }
    const request = indexedDB.open('cn-photo-reader', 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('analysis')) request.result.createObjectStore('analysis');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('로컬 캐시를 열 수 없습니다.'));
  });
}

async function getSavedAnalysis(key, originalSentence) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('analysis', 'readonly');
    const store = transaction.objectStore('analysis');
    const request = store.get(key);
    request.onsuccess = () => {
      if (request.result) {
        resolve(request.result);
        return;
      }
      if (originalSentence === key) {
        resolve(null);
        return;
      }
      const legacy = store.get(originalSentence);
      legacy.onsuccess = () => resolve(legacy.result || null);
      legacy.onerror = () => reject(legacy.error || new Error('로컬 캐시를 읽을 수 없습니다.'));
    };
    request.onerror = () => reject(request.error || new Error('로컬 캐시를 읽을 수 없습니다.'));
    transaction.oncomplete = () => database.close();
    transaction.onerror = () => {
      database.close();
      reject(transaction.error || new Error('로컬 캐시를 읽을 수 없습니다.'));
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error || new Error('로컬 캐시를 읽을 수 없습니다.'));
    };
  });
}

async function saveAnalysis(key, value) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('analysis', 'readwrite');
    transaction.objectStore('analysis').put(value, key);
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onerror = () => {
      database.close();
      reject(transaction.error || new Error('로컬 캐시에 저장할 수 없습니다.'));
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error || new Error('로컬 캐시에 저장할 수 없습니다.'));
    };
  });
}

function restoreSettings() {
  try {
    const settings = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    if (['chi_sim', 'chi_tra', 'chi_sim+chi_tra'].includes(settings.ocrLang)) $('ocrLang').value = settings.ocrLang;
    if (['0.75', '0.9', '1', '1.2'].includes(settings.rate)) $('rate').value = settings.rate;
    $('autoOpen').checked = settings.autoOpen === true;
  } catch (error) {
    console.warn('설정을 복원하지 못했습니다.', error);
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      ocrLang: $('ocrLang').value,
      rate: $('rate').value,
      autoOpen: $('autoOpen').checked
    }));
  } catch (error) {
    console.warn('설정을 저장하지 못했습니다.', error);
  }
}

async function selectOcrLanguage() {
  saveSettings();
  if (!worker) return;
  const oldWorker = worker;
  worker = null;
  workerLanguage = '';
  workerTransition = oldWorker.terminate()
    .then(() => status('인식 언어가 변경되었습니다. 새 사진을 선택하거나 재인식하세요.'))
    .catch(error => status('기존 OCR 작업 종료 실패: ' + (error.message || '다시 시도하세요.')));
  await workerTransition;
}

function loadImage(file) {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(file).then(bitmap => ({
      image: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      release: () => bitmap.close()
    }));
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => resolve({
      image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      release: () => URL.revokeObjectURL(url)
    });
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('사진 파일을 열 수 없습니다.'));
    };
    image.src = url;
  });
}

async function preprocessImage(file) {
  const source = await loadImage(file);
  try {
    const longest = Math.max(source.width, source.height);
    const shortest = Math.min(source.width, source.height);
    const scale = Math.min(2, 2400 / longest, Math.max(1, 1200 / shortest));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(source.width * scale));
    canvas.height = Math.max(1, Math.round(source.height * scale));
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('이미지 전처리용 캔버스를 만들 수 없습니다.');
    context.drawImage(source.image, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    for (let index = 0; index < pixels.data.length; index += 4) {
      const gray = 0.299 * pixels.data[index] + 0.587 * pixels.data[index + 1] + 0.114 * pixels.data[index + 2];
      const contrast = Math.max(0, Math.min(255, Math.round((gray - 128) * 1.2 + 128)));
      pixels.data[index] = contrast;
      pixels.data[index + 1] = contrast;
      pixels.data[index + 2] = contrast;
    }
    context.putImageData(pixels, 0, 0);
    return canvas;
  } finally {
    source.release();
  }
}

async function getOcrWorker(language) {
  await workerTransition;
  if (worker && workerLanguage === language) return worker;
  if (worker) {
    const previousWorker = worker;
    worker = null;
    workerLanguage = '';
    await previousWorker.terminate();
  }
  const instance = await window.Tesseract.createWorker(language, 1, {
    langPath: OCR_LANG_DATA,
    logger(message) {
      const percent = Math.round((message.progress || 0) * 100);
      if (message.status === 'loading language traineddata') {
        status('OCR 언어 데이터 로드 중 · ' + percent + '%');
      } else if (message.status === 'recognizing text') {
        status('중국어 OCR 인식 중 · ' + percent + '%');
      } else if (message.status === 'loading tesseract core') {
        status('OCR 엔진 로드 중 · ' + percent + '%');
      }
    }
  });
  worker = instance;
  workerLanguage = language;
  return instance;
}

async function recognizePhoto() {
  if (!photo || ocrBusy) return;
  ocrBusy = true;
  $('retry').disabled = true;
  $('library').disabled = true;
  $('ocrLang').disabled = true;
  const startedAt = performance.now();
  const selectedPhoto = photo;
  const language = $('ocrLang').value;
  let ocrStage = 'library';
  try {
    status('OCR 엔진 불러오는 중…');
    await loadTesseract();
    ocrStage = 'preprocessing';
    status('사진 전처리 중…');
    const image = await preprocessImage(selectedPhoto);
    ocrStage = 'language';
    const ocrWorker = await getOcrWorker(language);
    ocrStage = 'recognizing';
    const result = await ocrWorker.recognize(image);
    setRawText(result.data.text, $('autoOpen').checked);
    status('OCR 완료 · ' + ((performance.now() - startedAt) / 1000).toFixed(1) + '초 · 인식 문자를 보존했습니다.');
  } catch (error) {
    const message = error.message || '알 수 없는 오류';
    if (ocrStage === 'library') {
      status('OCR 라이브러리 로드 실패: ' + message + ' · 연결을 확인하고 다시 시도하세요.');
    } else if (ocrStage === 'language' || /traineddata|load language/i.test(message)) {
      status('OCR 언어 데이터 로드 실패 (' + language + '): ' + message + ' · 연결을 확인하고 재시도하세요.');
    } else {
      status('OCR 오류: ' + message);
    }
  } finally {
    ocrBusy = false;
    $('retry').disabled = !photo;
    $('library').disabled = false;
    $('ocrLang').disabled = false;
  }
}

function choosePhoto(event) {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  photo = file;
  if (photoUrl) URL.revokeObjectURL(photoUrl);
  photoUrl = URL.createObjectURL(file);
  $('preview').src = photoUrl;
  $('preview').style.display = 'block';
  $('retry').disabled = false;
  recognizePhoto();
}

restoreSettings();
loadPinyin();
render();

$('rate').onchange = saveSettings;
$('autoOpen').onchange = saveSettings;
$('ocrLang').onchange = selectOcrLanguage;
$('library').onchange = choosePhoto;
$('retry').onclick = recognizePhoto;
$('demo').onclick = () => {
  setRawText(demo, $('autoOpen').checked);
  status('예문 준비 완료');
};
$('apply').onclick = () => {
  setRawText($('text').value, $('autoOpen').checked);
  status('수정 적용 완료');
};
$('all').onclick = () => raw ? speak(raw) : status('먼저 사진을 선택하세요.');
$('stop').onclick = () => {
  if ('speechSynthesis' in window) speechSynthesis.cancel();
};

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(error => console.warn('서비스 워커 등록 실패', error));
}
