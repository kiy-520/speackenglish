/* ================= shared ================= */
const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const synth = window.speechSynthesis;
let voice = null;
const IS_MAC = /Mac/i.test(navigator.platform || '');
const START_HINT = IS_MAC ? 'start-mac.command' : 'start.cmd';
const REC_HANG_HINT = IS_MAC
  ? '麦克风没有开始收音：请关闭本页，双击 start-mac.command 重新打开（会使用开启语音识别的 Edge 窗口）。'
  : '麦克风没有开始收音：请关闭本页，双击 start.cmd 重新打开。';

/* ================= tabs ================= */
let currentTab = 'today';
const tabButtons = Array.from(document.querySelectorAll('.tab'));
const pages = {
  today: document.getElementById('page-today'),
  route: document.getElementById('page-route'),
  library: document.getElementById('page-library'),
  chat: document.getElementById('page-chat'),
};

function showTab(name) {
  if (!pages[name]) return;
  if (currentTab === 'chat' && name !== 'chat') pauseChat();
  currentTab = name;
  tabButtons.forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  Object.keys(pages).forEach((k) => pages[k].classList.toggle('active', k === name));
  if (name === 'chat') resumeChat();
  if (name === 'today') renderToday();
  if (name === 'route') renderRoute();
  if (name === 'library') renderLibrary();
}

/* ================= chat ================= */
const chatEl = document.getElementById('chat');
const micBtn = document.getElementById('mic');
const micLabel = document.getElementById('mic-label');
const liveEl = document.getElementById('live');
const hintEl = document.getElementById('hint');

const SILENCE_MS = 4500;

const GREETING =
  "Hi! I'm your English speaking partner. Let's keep it simple — what did you do today?";
const DEFAULT_HINT =
  '免按键模式：直接说英语，说完停顿超过 4 秒会自动发送；AI 朗读结束后自动继续听。';

const history = [];
const ui = { busy: false, listening: false, speaking: false };

let recognition = null;
let finalText = '';
let interimText = '';
let lastError = '';
let autoMode = true;
let everStarted = false;
let restartTimer = null;
let silenceTimer = null;
let speakToken = 0;
let suppressChatSend = false;
let recognitionHangTimer = null;

const CHAT_KEY = 'esp.chat.v1';
const CHAT_MAX = 100;
let chatMessages = [];

function makeGreetingEntry() {
  return {
    role: 'assistant',
    text: GREETING,
    translation: '你好！我是你的英语口语伙伴。我们轻松聊——今天做了什么？',
  };
}

function loadChatMessages() {
  try {
    const raw = localStorage.getItem(CHAT_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim())
      .slice(-CHAT_MAX);
  } catch (err) {
    return [];
  }
}

function saveChatMessages() {
  try {
    localStorage.setItem(CHAT_KEY, JSON.stringify(chatMessages.slice(-CHAT_MAX)));
  } catch (err) {
    /* ignore quota errors */
  }
}

function renderChatEntry(entry) {
  addMessage(entry.role, entry.text, {
    translation: entry.translation || '',
    feedback: entry.feedback || '',
    suggestion: entry.suggestion || '',
  });
}

function storeChatEntry(entry) {
  chatMessages.push(entry);
  if (chatMessages.length > CHAT_MAX) chatMessages = chatMessages.slice(-CHAT_MAX);
  saveChatMessages();
  renderChatEntry(entry);
}

function replayReply(text) {
  if (ui.busy || !text || currentTab !== 'chat') return;
  if (ui.listening && recognition) {
    clearTimeout(restartTimer);
    clearTimeout(silenceTimer);
    clearTimeout(recognitionHangTimer);
    suppressChatSend = true;
    try { recognition.abort(); } catch (err) { /* ignore */ }
  }
  speak(text);
}

function sendTypedMessage() {
  const input = byId('chat-input');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  if (ui.busy) {
    toast('AI 正在回复，请稍候再发送');
    return;
  }
  if (ui.listening && recognition) {
    clearTimeout(restartTimer);
    clearTimeout(silenceTimer);
    clearTimeout(recognitionHangTimer);
    suppressChatSend = true;
    try { recognition.abort(); } catch (err) { /* ignore */ }
  }
  interruptSpeech();
  input.value = '';
  sendTurn(text);
}

function startNewChat() {
  if (ui.busy) {
    toast('AI 正在回复，请稍候再开始新对话');
    return;
  }
  if (history.length > 1 && !window.confirm('开始新对话？当前的聊天记录会被清空。')) return;
  if (ui.listening && recognition) {
    clearTimeout(restartTimer);
    clearTimeout(silenceTimer);
    clearTimeout(recognitionHangTimer);
    suppressChatSend = true;
    try { recognition.abort(); } catch (err) { /* ignore */ }
  }
  interruptSpeech();
  chatMessages = [makeGreetingEntry()];
  saveChatMessages();
  history.length = 0;
  history.push({ role: 'assistant', content: GREETING });
  chatEl.innerHTML = '';
  renderChatEntry(chatMessages[0]);
  autoMode = true;
  lastError = '';
  setState('idle');
  if (SpeechRecognition) maybeListen(300);
}

function initChat() {
  const chatForm = byId('chat-form');
  if (chatForm) {
    chatForm.addEventListener('submit', (e) => {
      e.preventDefault();
      sendTypedMessage();
    });
  }
  const newChatBtn = byId('chat-new');
  if (newChatBtn) newChatBtn.addEventListener('click', startNewChat);

  chatMessages = loadChatMessages();
  if (!chatMessages.length) {
    chatMessages = [makeGreetingEntry()];
    saveChatMessages();
  }
  chatMessages.forEach((entry) => {
    renderChatEntry(entry);
    history.push({ role: entry.role, content: entry.text });
  });

  if (synth) {
    voice = pickVoice();
    synth.addEventListener('voiceschanged', () => {
      voice = pickVoice();
    });
  }

  if (!SpeechRecognition) {
    micBtn.disabled = true;
    micLabel.textContent = '语音不可用';
    hintEl.textContent = '当前浏览器不支持语音识别，请改用 Chrome 或 Edge 打开本页。';
    return;
  }

  recognition = createRecognition();
  micBtn.addEventListener('click', onMicClick);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(restartTimer);
      clearTimeout(silenceTimer);
      if (ui.listening) recognition.stop();
      if (practiceState.echoActive) stopEcho(true);
    } else if (currentTab === 'chat') {
      maybeListen(400);
    }
  });

  setState('idle');
  hintEl.textContent = DEFAULT_HINT;
}

function pauseChat() {
  autoMode = false;
  clearTimeout(restartTimer);
  clearTimeout(silenceTimer);
  clearTimeout(recognitionHangTimer);
  if (ui.listening) {
    suppressChatSend = true;
    try {
      recognition.abort();
    } catch (err) {
      /* ignore */
    }
  }
  interruptSpeech();
  setState('idle');
}

function resumeChat() {
  if (!SpeechRecognition) return;
  autoMode = true;
  lastError = '';
  hintEl.textContent = '正在启动麦克风…首次使用需在浏览器弹窗中允许麦克风。';
  maybeListen(300);
}

function onMicClick() {
  if (ui.busy) return;
  if (ui.listening) {
    recognition.stop();
    return;
  }
  if (autoMode && everStarted && !ui.speaking) {
    autoMode = false;
    clearTimeout(restartTimer);
    setState('idle');
    hintEl.textContent = '已暂停自动对话。点「继续自动对话」可恢复。';
    return;
  }
  autoMode = true;
  interruptSpeech();
  hintEl.textContent = '正在启动麦克风…';
  startListening();
}

function createRecognition() {
  const rec = new SpeechRecognition();
  rec.lang = 'en-US';
  rec.interimResults = true;
  rec.continuous = true;
  rec.maxAlternatives = 1;

  rec.onstart = () => {
    ui.listening = true;
    everStarted = true;
    setState('listening');
  };

  rec.onaudiostart = () => {
    clearTimeout(recognitionHangTimer);
  };

  rec.onresult = (event) => {
    clearTimeout(recognitionHangTimer);
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const transcript = event.results[i][0].transcript;
      if (event.results[i].isFinal) finalText += transcript + ' ';
      else interim += transcript;
    }
    interimText = interim;
    liveEl.textContent = (finalText + interimText).trim();
    if ((finalText + interimText).trim()) armSilenceTimer();
  };

  rec.onerror = (event) => {
    clearTimeout(recognitionHangTimer);
    if (event.error === 'no-speech' || event.error === 'aborted') return;
    const messages = {
      'not-allowed': '需要麦克风权限：点下方按钮，在浏览器弹窗中选择「允许」。授权一次后即可免按键自动对话。',
      'service-not-allowed': '浏览器禁止了语音识别服务，请检查浏览器设置。',
      'audio-capture': '没有检测到麦克风设备，请检查麦克风连接。',
      network: IS_MAC
        ? '语音识别连不上服务：请确认电脑已联网；如果仍不行，请关闭本页，双击 start-mac.command 重新打开。'
        : '语音识别需要联网（Chrome 使用的是在线识别服务）。',
    };
    lastError = messages[event.error] || `语音识别出错：${event.error}`;
    autoMode = false;
    clearTimeout(restartTimer);
    clearTimeout(silenceTimer);
  };

  rec.onend = () => {
    clearTimeout(recognitionHangTimer);
    ui.listening = false;
    clearTimeout(silenceTimer);
    liveEl.textContent = '';
    const text = (finalText + ' ' + interimText).trim();
    finalText = '';
    interimText = '';
    if (suppressChatSend) {
      suppressChatSend = false;
      return;
    }
    if (text) {
      sendTurn(text);
      return;
    }
    setState('idle');
    if (lastError) {
      hintEl.textContent = lastError;
      lastError = '';
      return;
    }
    maybeListen(400);
  };

  return rec;
}

function armSilenceTimer() {
  clearTimeout(silenceTimer);
  silenceTimer = setTimeout(() => {
    if (ui.listening) recognition.stop();
  }, SILENCE_MS);
}

function maybeListen(delay) {
  clearTimeout(restartTimer);
  if (currentTab !== 'chat') return;
  if (!autoMode || ui.busy || ui.listening || ui.speaking || document.hidden) return;
  restartTimer = setTimeout(startListening, delay || 0);
}

function armRecognitionWatchdog() {
  clearTimeout(recognitionHangTimer);
  recognitionHangTimer = setTimeout(async () => {
    if (!ui.listening || currentTab !== 'chat' || ui.speaking || ui.busy) return;
    let micState = '';
    try {
      if (navigator.permissions && navigator.permissions.query) {
        micState = (await navigator.permissions.query({ name: 'microphone' })).state;
      }
    } catch (err) {
      micState = '';
    }
    if (!ui.listening || currentTab !== 'chat' || ui.speaking || ui.busy) return;
    hintEl.textContent = micState === 'prompt'
      ? '请在弹出的麦克风授权框中点「允许」；如果没有弹出，请关闭本页，双击 ' + START_HINT + ' 重新打开。'
      : REC_HANG_HINT;
  }, 6000);
}

function startListening() {
  if (currentTab !== 'chat') return;
  if (!autoMode || ui.busy || ui.listening || ui.speaking || document.hidden) return;
  finalText = '';
  interimText = '';
  lastError = '';
  liveEl.textContent = '';
  try {
    recognition.start();
    ui.listening = true;
    armRecognitionWatchdog();
  } catch (err) {
    if (err.name !== 'InvalidStateError') {
      autoMode = false;
      hintEl.textContent = '无法启动语音识别：' + err.message;
    }
  }
}

async function sendTurn(text) {
  const clean = String(text || '').trim();
  if (!clean || ui.busy) return;
  storeChatEntry({ role: 'user', text: clean });
  history.push({ role: 'user', content: clean });
  setState('busy');

  const typing = addMessage('assistant', '…');
  typing.classList.add('typing');

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: history.slice(-20) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const friendly =
        data.code === 'NO_API_KEY'
          ? '服务器还没有配置 API Key：请把 .env.example 复制为 .env，填入 OPENAI_API_KEY，然后重启 ' + START_HINT + '。'
          : data.message || `请求失败（HTTP ${res.status}）`;
      throw new Error(friendly);
    }

    typing.remove();
    const entry = {
      role: 'assistant',
      text: data.reply,
      translation: data.translation || '',
      feedback: data.feedback || '',
      suggestion: data.suggestion || '',
    };
    storeChatEntry(entry);
    history.push({ role: 'assistant', content: data.reply });
    speak(data.reply);
  } catch (err) {
    typing.remove();
    history.pop();
    addMessage('assistant', err.message, { isError: true });
    setState('idle');
    maybeListen(1200);
  }
}

function speak(text) {
  const token = ++speakToken;
  if (!synth || !text) {
    ui.speaking = false;
    setState('idle');
    maybeListen(300);
    return;
  }
  synth.cancel();
  try { synth.resume(); } catch (err) { /* ignore */ }

  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = 'en-US';
  utterance.rate = learn.rate || 1;
  if (!voice) voice = pickVoice();
  if (voice) utterance.voice = voice;

  ui.speaking = true;
  setState('speaking');

  const done = () => {
    if (token !== speakToken) return;
    ui.speaking = false;
    setState('idle');
    maybeListen(350);
  };
  let retried = false;
  utterance.onend = done;
  utterance.onerror = (event) => {
    const err = event && event.error;
    const local = !retried && isOnlineVoice(utterance.voice) && err !== 'interrupted' && err !== 'canceled'
      ? pickLocalVoice()
      : null;
    if (!local || token !== speakToken) {
      done();
      return;
    }
    retried = true;
    const retry = new SpeechSynthesisUtterance(text);
    retry.lang = 'en-US';
    retry.rate = utterance.rate;
    retry.voice = local;
    retry.onend = done;
    retry.onerror = done;
    try {
      synth.speak(retry);
    } catch (err2) {
      done();
    }
  };
  synth.speak(utterance);
}

function interruptSpeech() {
  if (!ui.speaking) return;
  speakToken += 1;
  ui.speaking = false;
  if (synth) synth.cancel();
}

function pickVoice() {
  const voices = synth ? synth.getVoices() : [];
  if (!voices.length) return null;
  const scored = voices.map((v) => {
    const lang = String(v.lang || '').toLowerCase();
    const name = String(v.name || '');
    const english = lang.startsWith('en');
    let score = english ? 0 : 100;
    if (english) {
      // Edge's online natural voices honour utterance.rate; macOS local voices barely slow down below 1x.
      if (/natural/i.test(name)) score -= 30;
      else if (/google|samantha|aria|jenny|zira/i.test(name)) score -= 10;
      if (lang.startsWith('en-us')) score -= 2;
    }
    return { v, score };
  });
  scored.sort((a, b) => a.score - b.score);
  return scored[0].score < 100 ? scored[0].v : null;
}

function isOnlineVoice(v) {
  return !!v && v.localService === false;
}

function pickLocalVoice() {
  const voices = synth ? synth.getVoices() : [];
  const scored = voices
    .filter((v) => v.localService !== false && String(v.lang || '').toLowerCase().startsWith('en'))
    .map((v) => {
      const lang = String(v.lang || '').toLowerCase();
      const name = String(v.name || '');
      let score = 0;
      if (/samantha|alex|daniel|karen|moira|tessa|victoria|fred/i.test(name)) score -= 5;
      if (lang.startsWith('en-us')) score -= 2;
      return { v, score };
    });
  if (!scored.length) return null;
  scored.sort((a, b) => a.score - b.score);
  return scored[0].v;
}

function setState(next) {
  document.body.dataset.state = next;
  if (next === 'busy') {
    ui.busy = true;
    micBtn.disabled = true;
    micLabel.textContent = 'AI 回复中…';
    hintEl.textContent = '正在获取回复，请稍候。';
  } else if (next === 'listening') {
    ui.busy = false;
    micBtn.disabled = false;
    micLabel.textContent = '说完了，发送';
    hintEl.textContent = '正在听你说…说完停顿超过 4 秒会自动发送。';
  } else if (next === 'speaking') {
    ui.busy = false;
    micBtn.disabled = false;
    micLabel.textContent = '打断并说话';
    hintEl.textContent = 'AI 正在朗读…读完会自动继续听，也可以点按钮打断。';
  } else {
    ui.busy = false;
    micBtn.disabled = false;
    micLabel.textContent = autoMode ? '暂停自动对话' : '继续自动对话';
    hintEl.textContent = DEFAULT_HINT;
  }
}

function addMessage(role, text, extras = {}) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;

  const bubble = document.createElement('div');
  bubble.className = 'bubble' + (extras.isError ? ' error' : '');
  bubble.textContent = text;
  wrap.appendChild(bubble);

  if (role === 'assistant' && !extras.isError && text && text !== '…') {
    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    const replay = document.createElement('button');
    replay.type = 'button';
    replay.className = 'msg-replay';
    replay.textContent = '重听';
    replay.title = '按当前语速重新朗读这句话';
    replay.addEventListener('click', () => replayReply(text));
    actions.appendChild(replay);
    wrap.appendChild(actions);
  }

  if (extras.translation) wrap.appendChild(chip('中文翻译', extras.translation));
  if (extras.feedback) wrap.appendChild(chip('点评', extras.feedback));
  if (extras.suggestion) wrap.appendChild(chip('更自然的说法', extras.suggestion, 'suggestion'));

  chatEl.appendChild(wrap);
  chatEl.scrollTop = chatEl.scrollHeight;
  return wrap;
}

function chip(label, text, className = '') {
  const el = document.createElement('div');
  el.className = 'chip' + (className ? ' ' + className : '');
  const b = document.createElement('b');
  b.textContent = label;
  el.appendChild(b);
  el.appendChild(document.createTextNode(text));
  return el;
}

/* ================= learn ================= */
const SRS_INTERVALS = [1, 3, 7, 14, 30];
const PASS_SCORE = 75;
const TYPE_LABELS = {
  grammar: '语法',
  collocation: '搭配',
  usage: '用法',
  register: '语体',
  listening: '听力',
  speaking: '口语',
};
const LEVEL_LABELS = { must: '必会', key: '重点', extra: '拓展' };
const LEVEL_TIPS = {
  must: '必会：最核心，必须完全掌握',
  key: '重点：重要、高频，需要熟练掌握',
  extra: '拓展：了解即可',
};
const LEVEL_RANK = { must: 0, key: 1, extra: 2 };
function knowledgeLevelRank(k) {
  return k && Object.prototype.hasOwnProperty.call(LEVEL_RANK, k.level) ? LEVEL_RANK[k.level] : 99;
}
const STORAGE_KEY = 'esp.progress.v1';
const RATE_KEY = 'esp.rate.v1';
const RATE_OPTIONS = [0.6, 0.8, 1];
const WORD_LOOKUP_SELECTOR = '#practice-en, .pi-en, .lib-en, .k-example, .bubble, .chip, .output-result';
const WORD_SITES = [
  {
    id: 'youdao',
    label: '有道词典',
    url: (word) => 'https://dict.youdao.com/result?word=' + encodeURIComponent(word) + '&lang=en',
  },
  {
    id: 'bing',
    label: '必应词典',
    url: (word) => 'https://cn.bing.com/dict/search?q=' + encodeURIComponent(word),
  },
  {
    id: 'oxford',
    label: '牛津词典',
    url: (word) => 'https://www.oxfordlearnersdictionaries.com/definition/english/' + encodeURIComponent(word),
  },
];
const WORD_SOURCE_LABELS = { youdao: '有道词典', bing: '必应词典', oxford: '牛津词典', ai: 'AI 翻译（参考）' };
const wordLookupState = { word: '', requestId: 0, cache: new Map(), controller: null };

const learn = {
  curriculum: null,
  progress: null,
  filter: 'all',
  article: '',
  articleView: 'knowledge',
  search: '',
  rate: loadSavedRate(),
  queue: [],
  qIndex: 0,
  sessionCounts: { learned: 0, reviewed: 0 },
};

let customPhrases = [];
let customCourses = [];

const importState = {
  fileName: '',
  fileText: '',
  articleTitle: '',
  sentences: [],
  selected: 0,
  busy: false,
  mode: 'ai',
};

const practiceState = {
  echoActive: false,
  echoRec: null,
  recorder: null,
  mediaStream: null,
  chunks: [],
  audioUrl: null,
  audioName: '',
  takes: new Map(),
  captureToken: 0,
  lastVolume: null,
};
const outputState = { active: false, rec: null, final: '', interim: '', item: null };
let outputSilenceTimer = null;
let outputMaxTimer = null;
let echoFinal = '';
let echoInterim = '';
let echoSilenceTimer = null;
let echoMaxTimer = null;
let echoHangTimer = null;
let echoRetryTimer = null;
let echoSession = 0;
let echoBasePrompt = '';
let echoNetworkRetries = 0;
let echoHangRestarted = false;
let echoRetryingNotice = false;
let echoFirstResultAt = 0;
let echoLastResultAt = 0;
let echoVolumeMeter = null;
let toastTimer = null;

const byId = (id) => document.getElementById(id);

async function initLearn() {
  await Promise.all([loadCurriculum(), loadCustom(), loadProgress()]);
  bindLearnEvents();
  applyRateUI();
  window.addEventListener('focus', refreshProgressIfIdle);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshProgressIfIdle();
  });
  renderToday();
  renderLibrary();
  renderRoute();
}

async function loadCustom() {
  try {
    const res = await fetch('/api/custom', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    customPhrases = Array.isArray(data.phrases) ? data.phrases : [];
    customCourses = Array.isArray(data.courses) ? data.courses.filter((c) => c && typeof c === 'object') : [];
  } catch (err) {
    customPhrases = [];
    customCourses = [];
  }
}

async function saveCustom() {
  const res = await fetch('/api/custom', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      phrases: customPhrases,
      courses: customCourses,
    }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.message || 'HTTP ' + res.status);
  }
}

async function loadCurriculum() {
  try {
    const res = await fetch('/api/curriculum');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    learn.curriculum = await res.json();
  } catch (err) {
    learn.curriculum = null;
    const empty = byId('today-empty');
    empty.hidden = false;
    empty.textContent = '课程内容加载失败(' + err.message + ')：请确认 data/curriculum.json 存在，然后重启 ' + START_HINT + '。';
  }
}

async function loadProgress() {
  let p = null;
  try {
    const res = await fetch('/api/progress', { cache: 'no-store' });
    if (res.ok) p = await res.json();
  } catch (err) {
    p = null;
  }
  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    try {
      p = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    } catch (err) {
      p = null;
    }
  }
  learn.progress = normalizeProgress(p || {});
  mirrorLocal();
}

async function refreshProgressIfIdle() {
  if (!learn.progress || !learn.curriculum) return;
  if (!byId('practice').hidden) return;
  try {
    const res = await fetch('/api/progress', { cache: 'no-store' });
    if (!res.ok) return;
    const p = await res.json();
    if (!p || typeof p !== 'object' || Array.isArray(p) || !p.phrases) return;
    const incoming = String(p.updatedAt || '');
    const local = String(learn.progress.updatedAt || '');
    if (!incoming || incoming <= local) return;
    learn.progress = normalizeProgress(p);
    mirrorLocal();
    renderToday();
    renderLibrary();
    renderRoute();
  } catch (err) {
    /* ignore */
  }
}

function normalizeProgress(p) {
  if (!p.phrases || typeof p.phrases !== 'object' || Array.isArray(p.phrases)) p.phrases = {};
  if (!p.days || typeof p.days !== 'object' || Array.isArray(p.days)) p.days = {};
  if (!p.settings || typeof p.settings !== 'object') p.settings = {};
  const dn = Number(p.settings.dailyNew);
  p.settings.dailyNew = dn > 0 && dn <= 20 ? dn : 5;
  if (!p.pron || typeof p.pron !== 'object' || Array.isArray(p.pron)) p.pron = {};
  if (!p.pron.words || typeof p.pron.words !== 'object' || Array.isArray(p.pron.words)) p.pron.words = {};
  p.version = 1;
  return p;
}

function mirrorLocal() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(learn.progress));
  } catch (err) {
    /* ignore quota errors */
  }
}

let progressSaveBusy = false;
let progressSaveQueued = false;

function saveProgress() {
  if (!learn.progress) return;
  learn.progress.updatedAt = new Date().toISOString();
  mirrorLocal();
  if (progressSaveBusy) {
    progressSaveQueued = true;
    return;
  }
  sendProgress();
}

async function sendProgress() {
  if (!learn.progress) return;
  progressSaveBusy = true;
  progressSaveQueued = false;
  try {
    await fetch('/api/progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(learn.progress),
    });
  } catch (err) {
    /* ignore: the local mirror still holds the latest state */
  }
  progressSaveBusy = false;
  if (progressSaveQueued) sendProgress();
}

/* ---------- date helpers ---------- */

function pad2(n) {
  return String(n).padStart(2, '0');
}

function dateStr(d) {
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function todayStr() {
  return dateStr(new Date());
}

function addDays(ds, n) {
  const parts = ds.split('-').map(Number);
  const d = new Date(parts[0], parts[1] - 1, parts[2]);
  d.setDate(d.getDate() + n);
  return dateStr(d);
}

function normalizeArticleTitle(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim();
}

function customArticleTitle(phrase) {
  const title = normalizeArticleTitle(phrase && phrase.articleTitle);
  if (title) return title;
  const source = normalizeArticleTitle(phrase && phrase.source);
  if (source && source !== '粘贴文本') return source;
  return '未命名文章';
}

function customArticleGroups() {
  const map = new Map();
  customPhrases.forEach((phrase) => {
    const title = customArticleTitle(phrase);
    if (!map.has(title)) map.set(title, []);
    map.get(title).push(phrase);
  });
  return Array.from(map.entries())
    .map(([title, phrases]) => ({ title, phrases }))
    .sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
}

/* ---------- curriculum helpers ---------- */

function allPhrases(opts) {
  const includeSkipped = !!(opts && opts.includeSkipped);
  const out = [];
  if (learn.curriculum) {
    (learn.curriculum.stages || []).forEach((stage) => {
      (stage.units || []).forEach((unit) => {
        (unit.phrases || []).forEach((phrase) => {
          out.push({ phrase, stage, unit });
        });
      });
    });
  }
  customPhrases.forEach((phrase) => {
    if (phrase.skipped && !includeSkipped) return;
    out.push({
      phrase,
      stage: { id: 'custom', title: '我的导入', kind: 'custom' },
      unit: { id: 'custom', title: customArticleTitle(phrase) },
    });
  });
  return out;
}

function statusOf(id) {
  const st = learn.progress && learn.progress.phrases[id];
  if (!st || !st.status || st.status === 'new') return 'new';
  return st.status;
}

function getDue() {
  const today = todayStr();
  return allPhrases().filter(({ phrase }) => {
    const st = learn.progress.phrases[phrase.id];
    return !!st && !!st.nextReview && st.nextReview <= today && (st.status === 'learning' || st.status === 'mastered');
  });
}

function todayNewCount() {
  const today = todayStr();
  let count = 0;
  Object.keys(learn.progress.phrases).forEach((id) => {
    const st = learn.progress.phrases[id];
    if (st && st.firstSeen === today) count += 1;
  });
  return count;
}

function newQuota() {
  const day = learn.progress.days[todayStr()] || {};
  return learn.progress.settings.dailyNew + (Number(day.newExtra) || 0);
}

function countUnlearnedBuiltin() {
  return allPhrases().filter(({ phrase, stage }) => stage.kind !== 'custom' && statusOf(phrase.id) === 'new').length;
}

function getFresh() {
  const remaining = newQuota() - todayNewCount();
  if (remaining <= 0) return [];
  return allPhrases()
    .filter(({ phrase, stage }) => stage.kind !== 'custom' && statusOf(phrase.id) === 'new')
    .slice(0, remaining);
}

function addMoreNew() {
  const today = todayStr();
  const day = learn.progress.days[today] || { learned: 0, reviewed: 0 };
  day.newExtra = (Number(day.newExtra) || 0) + learn.progress.settings.dailyNew;
  learn.progress.days[today] = day;
  saveProgress();
  renderToday();
}

function getMistakes() {
  return allPhrases()
    .filter(({ phrase }) => {
      const st = learn.progress.phrases[phrase.id];
      return !!st && (st.mistakes || 0) > 0;
    })
    .sort((a, b) => {
      const sa = learn.progress.phrases[a.phrase.id];
      const sb = learn.progress.phrases[b.phrase.id];
      return (sb.mistakes || 0) - (sa.mistakes || 0);
    });
}

function computeStreak() {
  if (!learn.progress) return 0;
  const has = (ds) => {
    const d = learn.progress.days[ds];
    return !!d && (
      (d.spoken || 0) + (d.learned || 0) + (d.reviewed || 0) > 0
    );
  };
  const cursor = new Date();
  if (!has(dateStr(cursor))) cursor.setDate(cursor.getDate() - 1);
  let streak = 0;
  while (has(dateStr(cursor)) && streak < 3650) {
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

/* ---------- today page ---------- */

function todaySpoken(day) {
  const d = day || {};
  return Math.max((d.spoken || 0), (d.learned || 0) + (d.reviewed || 0));
}

function renderToday() {
  if (!learn.progress || !learn.curriculum) return;
  byId('stat-streak').textContent = computeStreak();
  const day = learn.progress.days[todayStr()] || { learned: 0, reviewed: 0 };
  byId('stat-today').textContent = todaySpoken(day);

  let learning = 0;
  let mastered = 0;
  Object.keys(learn.progress.phrases).forEach((id) => {
    const s = learn.progress.phrases[id].status;
    if (s === 'learning') learning += 1;
    if (s === 'mastered') mastered += 1;
  });
  byId('stat-learning').textContent = learning;
  byId('stat-mastered').textContent = mastered;

  const due = getDue();
  const fresh = getFresh();
  const startedNew = todayNewCount();
  const quota = newQuota();
  const quotaUsed = startedNew >= quota;
  const moreNew = countUnlearnedBuiltin();
  const newEmptyText = quotaUsed && moreNew > 0
    ? '今日新学 ' + quota + ' 句已完成，想多学可以点下面的按钮'
    : '今日新学已完成或暂无';
  renderPhraseList('due-list', due, '今天没有到期复习的句子');
  renderPhraseList('new-list', fresh, newEmptyText);
  byId('due-count').textContent = due.length
    ? '(' + (due.length > 12 ? due.length + '，本次练 12' : due.length) + ')'
    : '';
  byId('new-count').textContent = fresh.length ? '(' + fresh.length + ')' : '';
  const moreBtn = byId('more-new');
  if (moreBtn) {
    moreBtn.hidden = !(quotaUsed && moreNew > 0);
    moreBtn.textContent = '再来 ' + learn.progress.settings.dailyNew + ' 句新句';
  }

  const mistakes = getMistakes();
  renderPhraseList('mistakes-list', mistakes, '暂无错句，继续保持');
  byId('mistakes-count').textContent = mistakes.length ? '(' + mistakes.length + ')' : '';
  const mistakesBtn = byId('practice-mistakes');
  mistakesBtn.hidden = mistakes.length === 0;
  mistakesBtn.textContent = '练错句本（' + Math.min(mistakes.length, 12) + ' 句）';
  renderWeakWords();

  const total = Math.min(due.length, 12) + fresh.length;
  byId('today-empty').hidden = total > 0;
  const btn = byId('start-practice');
  btn.disabled = total === 0;
  btn.textContent = total > 0 ? '开始今日练习（' + total + ' 句）' : '今天已完成';
  const oneBtn = byId('practice-one');
  oneBtn.disabled = total === 0;
  oneBtn.textContent = total > 0 ? '只练 1 句' : '今天已完成';

  const stages = learn.curriculum.stages;
  if (stages.length) {
    const idx = currentStageIndex();
    const st = stageStats(stages[idx]);
    byId('route-banner').hidden = false;
    byId('route-banner-week').textContent = stages[idx].weeks + ' · ' + stages[idx].title;
    byId('route-banner-goal').textContent =
      '目标：' + stages[idx].goal + ' · 已过关 ' + st.passed + '/' + st.total + ' 句';
  }
}

function renderPhraseList(containerId, entries, emptyText) {
  const box = byId(containerId);
  box.innerHTML = '';
  if (!entries.length) {
    const p = document.createElement('p');
    p.className = 'list-empty';
    p.textContent = emptyText;
    box.appendChild(p);
    return;
  }
  entries.forEach(({ phrase }) => {
    const item = document.createElement('div');
    item.className = 'phrase-item';
    const en = document.createElement('div');
    en.className = 'pi-en';
    en.textContent = phrase.en;
    const zh = document.createElement('div');
    zh.className = 'pi-zh';
    zh.textContent = phrase.zh;
    item.appendChild(en);
    item.appendChild(zh);
    box.appendChild(item);
  });
}

/* ---------- route page ---------- */

function stageStats(stage) {
  const today = todayStr();
  let total = 0;
  let passed = 0;
  let mastered = 0;
  let due = 0;
  stage.units.forEach((unit) => {
    unit.phrases.forEach((phrase) => {
      total += 1;
      const status = statusOf(phrase.id);
      if (status !== 'new') passed += 1;
      if (status === 'mastered') mastered += 1;
      const st = learn.progress.phrases[phrase.id];
      if (st && st.nextReview && st.nextReview <= today && (status === 'learning' || status === 'mastered')) {
        due += 1;
      }
    });
  });
  return { total, passed, mastered, due };
}

function currentStageIndex() {
  const stages = learn.curriculum.stages;
  for (let i = 0; i < stages.length; i += 1) {
    const s = stageStats(stages[i]);
    if (s.passed < s.total) return i;
  }
  return stages.length - 1;
}

function renderRoute() {
  if (!learn.progress || !learn.curriculum) return;
  const stages = learn.curriculum.stages;
  if (!stages.length) return;
  const idx = currentStageIndex();
  const stats = stages.map(stageStats);
  const all = { total: 0, passed: 0, mastered: 0 };
  stats.forEach((s) => {
    all.total += s.total;
    all.passed += s.passed;
    all.mastered += s.mastered;
  });

  const hero = byId('route-hero');
  hero.innerHTML = '';
  const title = document.createElement('div');
  title.className = 'route-hero-title';
  title.textContent = '12 周口语路线';
  const sub = document.createElement('div');
  sub.className = 'route-hero-sub';
  const allDone = stats.every((s) => s.total > 0 && s.passed >= s.total);
  sub.textContent = allDone
    ? '全部阶段已过关：用自由对话和导入内容继续巩固和扩展。'
    : '当前：' + stages[idx].weeks + ' · ' + stages[idx].title + '。建议先把本周的句子练一遍，再做一次阶段口语任务。';
  const bar = document.createElement('div');
  bar.className = 'route-bar route-bar-lg';
  const fill = document.createElement('span');
  fill.style.width = (all.total ? Math.round((all.passed / all.total) * 100) : 0) + '%';
  bar.appendChild(fill);
  const meta = document.createElement('div');
  meta.className = 'route-hero-meta';
  meta.textContent = '全路线已过关 ' + all.passed + ' / ' + all.total + ' 句 · 已掌握 ' + all.mastered + ' 句';
  hero.appendChild(title);
  hero.appendChild(sub);
  hero.appendChild(bar);
  hero.appendChild(meta);

  const list = byId('route-list');
  list.innerHTML = '';
  stages.forEach((stage, i) => {
    list.appendChild(buildRouteStage(stage, i, idx, stats[i]));
  });
}

function buildRouteStage(stage, index, currentIdx, stats) {
  const card = document.createElement('div');
  card.className = 'route-stage';
  const isDone = stats.total > 0 && stats.passed >= stats.total;
  if (index === currentIdx && !isDone) card.classList.add('current');
  if (isDone) card.classList.add('done');

  const head = document.createElement('div');
  head.className = 'route-stage-head';
  const headLeft = document.createElement('div');
  const weeks = document.createElement('div');
  weeks.className = 'route-weeks';
  weeks.textContent = stage.weeks;
  const title = document.createElement('h3');
  title.className = 'route-stage-title';
  title.textContent = stage.title;
  headLeft.appendChild(weeks);
  headLeft.appendChild(title);
  const status = document.createElement('span');
  status.className = 'route-status ' + (isDone ? 'done' : index === currentIdx ? 'current' : 'upcoming');
  status.textContent = isDone ? '已完成' : index === currentIdx ? '进行中' : '未开始';
  head.appendChild(headLeft);
  head.appendChild(status);
  card.appendChild(head);

  const goal = document.createElement('p');
  goal.className = 'route-goal';
  goal.textContent = '目标：' + stage.goal;
  card.appendChild(goal);

  const bar = document.createElement('div');
  bar.className = 'route-bar';
  const fill = document.createElement('span');
  fill.style.width = (stats.total ? Math.round((stats.passed / stats.total) * 100) : 0) + '%';
  bar.appendChild(fill);
  card.appendChild(bar);

  const meta = document.createElement('div');
  meta.className = 'route-stage-meta';
  meta.textContent =
    '已过关 ' + stats.passed + '/' + stats.total + ' 句 · 已掌握 ' + stats.mastered +
    (stats.due ? ' · 今天到期 ' + stats.due + ' 句' : '');
  card.appendChild(meta);

  const units = document.createElement('div');
  units.className = 'route-units';
  stage.units.forEach((unit) => {
    const ustat = stageStats({ units: [unit] });
    const chip = document.createElement('span');
    chip.className = 'route-unit' + (ustat.total > 0 && ustat.passed >= ustat.total ? ' done' : '');
    chip.textContent = unit.title + ' ' + ustat.passed + '/' + ustat.total;
    units.appendChild(chip);
  });
  card.appendChild(units);

  if (stage.task) {
    const task = document.createElement('p');
    task.className = 'route-task';
    task.textContent = '口语任务：' + stage.task;
    card.appendChild(task);
  }

  const actions = document.createElement('div');
  actions.className = 'route-actions';
  const practiceBtn = document.createElement('button');
  practiceBtn.type = 'button';
  practiceBtn.className = 'primary-btn small route-practice';
  practiceBtn.dataset.stage = stage.id;
  practiceBtn.textContent = '练这个阶段';
  actions.appendChild(practiceBtn);
  if (stage.chatPrompt) {
    const chatBtn = document.createElement('button');
    chatBtn.type = 'button';
    chatBtn.className = 'ghost-btn small route-chat';
    chatBtn.dataset.stage = stage.id;
    chatBtn.textContent = '开始口语任务';
    actions.appendChild(chatBtn);
  }
  card.appendChild(actions);
  return card;
}

function startStagePractice(stageId) {
  const stage = learn.curriculum.stages.find((s) => s.id === stageId);
  if (!stage) return;
  const today = todayStr();
  const due = [];
  const fresh = [];
  stage.units.forEach((unit) => {
    unit.phrases.forEach((phrase) => {
      const entry = { phrase, stage, unit };
      const status = statusOf(phrase.id);
      const st = learn.progress.phrases[phrase.id];
      if (st && st.nextReview && st.nextReview <= today && (status === 'learning' || status === 'mastered')) {
        due.push(buildQueueItem(entry, 'review'));
      } else if (status === 'new') {
        fresh.push(buildQueueItem(entry, 'learn'));
      }
    });
  });
  const queue = due.slice(0, 12).concat(fresh);
  if (!queue.length) {
    toast('这个阶段今天没有要练的句子：都过关了，等复习到期再来');
    return;
  }
  learn.queue = queue;
  openPractice();
}

function openStageChat(stageId) {
  const stage = learn.curriculum.stages.find((s) => s.id === stageId);
  if (!stage || !stage.chatPrompt) return;
  if (ui.busy) {
    toast('AI 正在回复，等这一轮结束再开始任务');
    return;
  }
  showTab('chat');
  sendTurn(stage.chatPrompt);
}

/* ---------- practice session ---------- */

function buildQueueItem(entry, kind) {
  return {
    phrase: entry.phrase,
    stage: entry.stage,
    unit: entry.unit,
    kind,
    passed: false,
  };
}

function startSession() {
  const due = getDue().slice(0, 12).map((entry) => buildQueueItem(entry, 'review'));
  const fresh = getFresh().map((entry) => buildQueueItem(entry, 'learn'));
  const queue = due.concat(fresh);
  if (!queue.length) return;
  learn.queue = queue;
  openPractice();
}

function startOnePhrase() {
  const due = getDue();
  const fresh = getFresh();
  const entry = due[0] || fresh[0];
  if (!entry) {
    toast('今天没有要练的句子，去句型库自由练一句吧');
    return;
  }
  learn.queue = [buildQueueItem(entry, due.length ? 'review' : 'learn')];
  openPractice();
}

function startMistakesPractice() {
  const queue = getMistakes().slice(0, 12).map((entry) => buildQueueItem(entry, 'review'));
  if (!queue.length) {
    toast('错句本是空的');
    return;
  }
  learn.queue = queue;
  openPractice();
}

function phrasePracticeScope(id) {
  const entries = allPhrases();
  const idx = entries.findIndex((x) => x.phrase.id === id);
  if (idx < 0) return [];
  const current = entries[idx];
  const isCustom = current.stage.kind === 'custom';
  const scopeTitle = isCustom ? customArticleTitle(current.phrase) : current.unit.title;
  return entries.filter((entry, i) => {
    if (i < idx) return false;
    return isCustom
      ? entry.stage.kind === 'custom' && customArticleTitle(entry.phrase) === scopeTitle
      : entry.stage.id === current.stage.id && entry.unit.id === current.unit.id;
  });
}

function startPhrasePractice(id) {
  const tail = phrasePracticeScope(id);
  if (!tail.length) return;
  learn.queue = tail.map((entry) => {
    const st = learn.progress.phrases[entry.phrase.id];
    return buildQueueItem(entry, st && st.attempts > 0 ? 'review' : 'learn');
  });
  openPractice();
}

function startArticlePractice(title) {
  const key = normalizeArticleTitle(title);
  const entries = customPhrases
    .filter((phrase) => customArticleTitle(phrase) === key && !phrase.skipped)
    .map((phrase) => ({
      phrase,
      stage: { id: 'custom', title: '我的导入', kind: 'custom' },
      unit: { id: 'custom', title: key },
    }));
  if (!entries.length) {
    toast('这篇文章没有可练习的句子，可先恢复已跳过的句子');
    return;
  }
  learn.queue = entries.map((entry) => {
    const st = learn.progress && learn.progress.phrases[entry.phrase.id];
    return buildQueueItem(entry, st && st.attempts > 0 ? 'review' : 'learn');
  });
  openPractice();
}

function openPractice() {
  learn.qIndex = 0;
  learn.sessionCounts = { learned: 0, reviewed: 0 };
  byId('practice').hidden = false;
  byId('practice-body').hidden = false;
  byId('practice-done').hidden = true;
  renderCurrentPhrase();
}

function renderCurrentPhrase() {
  const item = learn.queue[learn.qIndex];
  if (!item) {
    showPracticeDone();
    return;
  }
  stopEcho(true);
  resetPlayback();
  stopOutput(true);
  if (synth) synth.cancel();

  const { phrase, stage, unit } = item;
  const mode = item.mode || (item.kind === 'review' ? assignReviewMode(phrase) : 'echo');
  item.mode = mode;
  const recall = mode !== 'echo' && !item.revealed;

  byId('practice-progress').textContent =
    '第 ' + (learn.qIndex + 1) + ' / ' + learn.queue.length + ' 句 · ' + stage.title +
    (recall ? ' · 回忆复习' : '');
  byId('practice-scene').textContent = unit.title + ' · ' + phrase.scene;
  byId('practice-en').textContent = phrase.en;
  byId('practice-zh').textContent = phrase.zh;
  byId('practice-en').hidden = recall;
  byId('practice-zh').hidden = recall;
  byId('practice-scene').hidden = recall;
  byId('practice-cue').hidden = true;
  byId('practice-cue').innerHTML = '';
  if (recall) renderCue(item, mode);
  byId('practice-heard').textContent = '';
  byId('practice-diff').innerHTML = '';
  byId('practice-score').hidden = true;
  byId('practice-pron').hidden = true;
  byId('practice-pron').innerHTML = '';
  byId('practice-knowledge').hidden = true;
  byId('practice-knowledge').innerHTML = '';
  byId('practice-retry').hidden = true;
  byId('practice-skip').hidden = false;
  byId('practice-next').hidden = true;
  byId('practice-output').hidden = true;
  byId('practice-output').innerHTML = '';
  byId('practice-quiz').hidden = true;
  byId('practice-quiz').innerHTML = '';
  byId('practice-record').textContent = recall ? '说英文' : '跟读';

  if (restoreCurrentTake()) updatePlaybackUI();

  if (!recall) speakPhrase();
}

const REVIEW_CUE_LABELS = {
  zh2en: '听中文，说出英文',
  scene2en: '看场景，说出英文',
  gap2en: '关键词提示，补全整句',
};

function assignReviewMode(phrase) {
  const pool = [];
  if (phrase.zh) pool.push('zh2en');
  if (phrase.scene) pool.push('scene2en');
  pool.push('gap2en');
  return pool[Math.floor(Math.random() * pool.length)];
}

function renderCue(item, mode) {
  const phrase = item.phrase;
  const cue = byId('practice-cue');
  cue.innerHTML = '';
  const label = document.createElement('div');
  label.className = 'cue-label';
  label.textContent = REVIEW_CUE_LABELS[mode] || '回忆一下这句英文';
  const text = document.createElement('div');
  text.className = 'cue-text';
  if (mode === 'zh2en') {
    text.textContent = phrase.zh || phrase.scene || '';
  } else if (mode === 'scene2en') {
    text.textContent = phrase.scene || phrase.zh || '';
  } else {
    const words = String(phrase.en).split(/\s+/).filter(Boolean);
    const shown = words.slice(0, 2).join(' ');
    text.textContent = shown + ' …（共 ' + words.length + ' 词）';
  }
  cue.appendChild(label);
  cue.appendChild(text);
  cue.hidden = false;
}

function revealAnswer(item) {
  item.revealed = true;
  byId('practice-cue').hidden = true;
  byId('practice-en').hidden = false;
  byId('practice-zh').hidden = false;
  byId('practice-scene').hidden = false;
}

function speakPhrase() {
  const item = learn.queue[learn.qIndex];
  if (!item) return;
  const audio = byId('practice-audio');
  if (audio && !audio.paused) {
    try { audio.pause(); } catch (err) { /* ignore */ }
  }
  speakText(item.phrase.en);
}

function loadSavedRate() {
  try {
    const saved = Number(localStorage.getItem(RATE_KEY));
    if (RATE_OPTIONS.indexOf(saved) >= 0) return saved;
  } catch (err) {
    /* ignore */
  }
  return 1;
}

function applyRateUI() {
  const group = byId('practice-speed');
  if (!group) return;
  Array.from(group.querySelectorAll('[data-rate]')).forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.rate) === learn.rate);
  });
}

function setLearnRate(value) {
  const rate = Number(value);
  if (!(rate > 0)) return;
  learn.rate = rate;
  try {
    localStorage.setItem(RATE_KEY, String(rate));
  } catch (err) {
    /* ignore */
  }
  applyRateUI();
  const audio = byId('practice-audio');
  if (audio) audio.playbackRate = rate;
  if (synth && synth.speaking && !byId('practice').hidden && !byId('practice-body').hidden) {
    speakPhrase();
  }
}

let standardAudio = null;

function stopStandardAudio() {
  const audio = standardAudio;
  standardAudio = null;
  if (!audio) return;
  audio.onended = null;
  audio.onerror = null;
  try { audio.pause(); } catch (err) { /* ignore */ }
  try {
    audio.removeAttribute('src');
    audio.load();
  } catch (err) { /* ignore */ }
}

function playStandardAudio(text, opts = {}) {
  const clean = String(text || '').trim();
  if (!clean) return;
  const accent = opts.accent === 'uk' ? 'uk' : 'us';
  if (synth) synth.cancel();
  stopStandardAudio();
  let audio = null;
  try {
    audio = new Audio();
  } catch (err) {
    audio = null;
  }
  if (!audio) {
    speakText(clean, { rate: opts.fallbackRate || 0.85 });
    return;
  }
  standardAudio = audio;
  audio.preload = 'auto';
  let settled = false;
  let watchdog = null;
  const startFallback = () => {
    if (settled) return;
    settled = true;
    if (watchdog) clearTimeout(watchdog);
    if (standardAudio === audio) standardAudio = null;
    if (opts.fallback === false) return;
    speakText(clean, { rate: opts.fallbackRate || 0.85 });
  };
  const abortForFallback = () => {
    if (settled || standardAudio !== audio) return;
    audio.onerror = null;
    audio.onended = null;
    try { audio.pause(); } catch (err) { /* ignore */ }
    startFallback();
  };
  audio.onended = () => {
    if (standardAudio === audio) standardAudio = null;
  };
  audio.onerror = abortForFallback;
  audio.addEventListener('playing', () => {
    if (standardAudio !== audio) return;
    settled = true;
    if (watchdog) clearTimeout(watchdog);
  });
  audio.src = '/api/audio?text=' + encodeURIComponent(clean) + '&accent=' + accent;
  try {
    const played = audio.play();
    if (played && typeof played.catch === 'function') played.catch(abortForFallback);
  } catch (err) {
    abortForFallback();
  }
  if (!settled) {
    watchdog = setTimeout(() => {
      if (settled || standardAudio !== audio) return;
      abortForFallback();
    }, 4000);
  }
}

function speakText(text, opts = {}) {
  if (!synth || !text) {
    if (opts.onend) opts.onend();
    return;
  }
  stopStandardAudio();
  synth.cancel();
  try { synth.resume(); } catch (err) { /* ignore */ }
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en-US';
  u.rate = opts.rate || learn.rate || 1;
  const v = voice || pickVoice();
  if (v) u.voice = v;
  let retried = false;
  u.onerror = (event) => {
    const err = event && event.error;
    const local = !retried && isOnlineVoice(u.voice) && err !== 'interrupted' && err !== 'canceled'
      ? pickLocalVoice()
      : null;
    if (!local) {
      if (opts.onend) opts.onend(event);
      return;
    }
    retried = true;
    const retry = new SpeechSynthesisUtterance(text);
    retry.lang = 'en-US';
    retry.rate = u.rate;
    retry.voice = local;
    if (opts.onend) retry.onend = opts.onend;
    try {
      synth.speak(retry);
    } catch (err2) {
      if (opts.onend) opts.onend(err2);
    }
  };
  if (opts.onend) u.onend = opts.onend;
  synth.speak(u);
}

/* ---------- double-click word lookup ---------- */

function cleanLookupWord(text) {
  const match = String(text || '').match(/[A-Za-z][A-Za-z'’-]{0,47}/);
  if (!match) return '';
  return match[0]
    .replace(/[’]/g, "'")
    .replace(/^[-']+|[-']+$/g, '');
}

function makeDictNode(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function setWordLookupStatus(text) {
  const status = byId('word-pop-status');
  status.textContent = text || '';
  status.hidden = !text;
}

function setWordPhonetic(sources) {
  const host = byId('word-pop-phonetic');
  host.innerHTML = '';
  let phonetic = '';
  for (const source of sources) {
    if (source && source.phonetic) {
      phonetic = String(source.phonetic).replace(/\s+/g, ' ').trim();
      break;
    }
  }
  if (!phonetic) {
    host.hidden = true;
    return;
  }
  host.appendChild(makeDictNode('span', 'word-pop-phonetic-label', '音标'));
  host.appendChild(makeDictNode('span', 'word-pop-phonetic-text', phonetic));
  host.hidden = false;
}

function renderWordLinks(word) {
  const links = byId('word-pop-links');
  links.innerHTML = '';
  WORD_SITES.forEach((site) => {
    const a = document.createElement('a');
    a.className = 'word-link';
    a.href = site.url(word);
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = site.label;
    links.appendChild(a);
  });
}

function renderWordSource(source) {
  const site = WORD_SITES.find((item) => item.id === source.id);
  const section = makeDictNode('section', 'dict-source');
  const head = makeDictNode('div', 'dict-source-head');
  head.appendChild(makeDictNode('span', 'dict-source-name', site ? site.label : (WORD_SOURCE_LABELS[source.id] || source.id)));
  if (source.phonetic) head.appendChild(makeDictNode('span', 'dict-source-phon', source.phonetic));
  section.appendChild(head);

  const quick = Array.isArray(source.quick) ? source.quick : [];
  if (source.pos && !quick.length) {
    section.appendChild(makeDictNode('div', 'dict-source-pos', source.pos));
  }
  if (quick.length) {
    const box = makeDictNode('div', 'dict-quick');
    quick.forEach((item) => {
      if (!item || !item.text) return;
      const chip = makeDictNode('span', 'dict-quick-item');
      if (item.pos) chip.appendChild(makeDictNode('span', 'dict-quick-pos', item.pos));
      chip.appendChild(makeDictNode('span', 'dict-quick-text', item.text));
      box.appendChild(chip);
    });
    if (box.childElementCount) section.appendChild(box);
  }

  const defs = Array.isArray(source.defs) ? source.defs : [];
  if (defs.length) {
    const list = makeDictNode('ol', 'dict-defs');
    defs.forEach((def) => {
      if (!def) return;
      const li = document.createElement('li');
      if (def.zh) {
        const zhLine = makeDictNode('div', 'dict-def-zh');
        if (def.pos) zhLine.appendChild(makeDictNode('span', 'dict-def-pos', def.pos));
        zhLine.appendChild(makeDictNode('span', 'dict-def-text', def.zh));
        li.appendChild(zhLine);
      }
      if (def.en) li.appendChild(makeDictNode('div', 'dict-def-en', def.en));
      if (li.childElementCount) list.appendChild(li);
    });
    if (list.childElementCount) section.appendChild(list);
  }

  const examples = Array.isArray(source.examples) ? source.examples : [];
  if (examples.length) {
    const box = makeDictNode('div', 'dict-examples');
    examples.forEach((example) => {
      if (!example) return;
      const p = makeDictNode('p', 'dict-example');
      if (example.en) {
        const enRow = makeDictNode('div', 'dict-example-head');
        enRow.appendChild(makeDictNode('span', 'dict-example-en', example.en));
        if (example.en.length <= 200) {
          const say = makeDictNode('button', 'dict-say-btn', '听');
          say.type = 'button';
          say.dataset.text = example.en;
          say.title = '听例句的标准发音';
          say.setAttribute('aria-label', '听例句 ' + example.en);
          enRow.appendChild(say);
        }
        p.appendChild(enRow);
      }
      if (example.zh) p.appendChild(makeDictNode('span', 'dict-example-zh', example.zh));
      if (p.childElementCount) box.appendChild(p);
    });
    if (box.childElementCount) section.appendChild(box);
  }

  const phrases = Array.isArray(source.phrases) ? source.phrases : [];
  if (phrases.length) {
    const box = makeDictNode('div', 'dict-phrases');
    box.appendChild(makeDictNode('div', 'dict-subtitle', '常用短语'));
    phrases.forEach((item) => {
      if (!item || !item.phrase) return;
      const row = makeDictNode('div', 'dict-phrase');
      row.appendChild(makeDictNode('span', 'dict-phrase-en', item.phrase));
      row.appendChild(makeDictNode('span', 'dict-phrase-zh', item.zh || ''));
      const say = makeDictNode('button', 'dict-say-btn', '听');
      say.type = 'button';
      say.dataset.text = item.phrase;
      say.title = '听 ' + item.phrase + ' 的标准发音';
      say.setAttribute('aria-label', '听短语 ' + item.phrase);
      row.appendChild(say);
      box.appendChild(row);
    });
    if (box.querySelector('.dict-phrase')) section.appendChild(box);
  }

  const synonyms = Array.isArray(source.synonyms) ? source.synonyms : [];
  if (synonyms.length) {
    const box = makeDictNode('div', 'dict-synos');
    box.appendChild(makeDictNode('div', 'dict-subtitle', '近义词'));
    synonyms.forEach((group) => {
      if (!group || !Array.isArray(group.words) || !group.words.length) return;
      const row = makeDictNode('div', 'dict-syno');
      if (group.pos) row.appendChild(makeDictNode('span', 'dict-tag', group.pos));
      row.appendChild(makeDictNode('span', 'dict-syno-words', group.words.join(' / ')));
      if (group.tran) row.appendChild(makeDictNode('span', 'dict-syno-tran', group.tran));
      box.appendChild(row);
    });
    if (box.querySelector('.dict-syno')) section.appendChild(box);
  }

  const forms = Array.isArray(source.forms) ? source.forms : [];
  if (forms.length) {
    const box = makeDictNode('div', 'dict-forms');
    box.appendChild(makeDictNode('div', 'dict-subtitle', '词形变化'));
    const line = makeDictNode('div', 'dict-form-list');
    forms.forEach((form) => {
      if (!form || !form.value) return;
      const item = makeDictNode('span', 'dict-form');
      if (form.name) item.appendChild(makeDictNode('span', 'dict-form-name', form.name + '：'));
      item.appendChild(makeDictNode('span', 'dict-form-value', form.value));
      line.appendChild(item);
    });
    if (line.childElementCount) {
      box.appendChild(line);
      section.appendChild(box);
    }
  }

  const derivatives = Array.isArray(source.derivatives) ? source.derivatives : [];
  if (derivatives.length) {
    const box = makeDictNode('div', 'dict-derivs');
    box.appendChild(makeDictNode('div', 'dict-subtitle', '派生词'));
    derivatives.forEach((group) => {
      if (!group || !Array.isArray(group.words) || !group.words.length) return;
      const line = makeDictNode('div', 'dict-deriv');
      if (group.pos) line.appendChild(makeDictNode('span', 'dict-tag', group.pos));
      const text = group.words.map((w) => (w.word || '') + (w.zh ? '（' + w.zh + '）' : '')).join('；');
      line.appendChild(makeDictNode('span', 'dict-deriv-words', text));
      box.appendChild(line);
    });
    if (box.querySelector('.dict-deriv')) section.appendChild(box);
  }

  const enDefs = Array.isArray(source.en_defs) ? source.en_defs : [];
  if (enDefs.length) {
    const box = makeDictNode('div', 'dict-en-defs');
    box.appendChild(makeDictNode('div', 'dict-subtitle', '英文释义'));
    const list = makeDictNode('ol', 'dict-defs');
    enDefs.forEach((item) => {
      if (!item || !item.text) return;
      const li = document.createElement('li');
      if (item.pos) li.appendChild(makeDictNode('span', 'dict-def-pos', item.pos));
      li.appendChild(document.createTextNode(item.text));
      list.appendChild(li);
    });
    if (list.childElementCount) {
      box.appendChild(list);
      section.appendChild(box);
    }
  }

  const hasContent = section.querySelector('.dict-quick, .dict-defs, .dict-examples, .dict-phrases, .dict-synos, .dict-forms, .dict-derivs, .dict-en-defs');
  if (!source.ok) {
    section.appendChild(makeDictNode('p', 'dict-source-error', '这次没取到释义，可以点下方词典链接查看。'));
  } else if (!hasContent) {
    section.appendChild(makeDictNode('p', 'dict-source-error', '没有找到释义，可以点下方词典链接查看。'));
  }
  return section;
}

function renderWordDictionary(data) {
  const host = byId('word-pop-dict');
  host.innerHTML = '';
  const sources = data && Array.isArray(data.sources) ? data.sources : [];
  const valid = sources.filter((source) => source && typeof source === 'object');
  if (!valid.length) {
    setWordPhonetic([]);
    setWordLookupStatus('没有查到结果，可以点下方词典链接查看。');
    return;
  }
  valid.forEach((source) => host.appendChild(renderWordSource(source)));
  host.querySelectorAll('.dict-say-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const text = btn.dataset.text;
      if (text) playStandardAudio(text, { fallbackRate: 0.85 });
    });
  });
  setWordPhonetic(valid);
  const dictOk = valid.some((source) => source.ok && source.id !== 'ai');
  const aiOk = valid.some((source) => source.ok && source.id === 'ai');
  if (dictOk) {
    setWordLookupStatus('');
  } else if (aiOk) {
    setWordLookupStatus('在线词典都没查到，以下为 AI 翻译兜底（仅供参考）。');
  } else {
    setWordLookupStatus('在线词典暂时不可用，可以点下方词典链接查看。');
  }
}

async function loadWordDictionary(word, requestId) {
  const key = word.toLowerCase();
  const cached = wordLookupState.cache.get(key);
  if (cached) {
    renderWordDictionary(cached);
    return;
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  wordLookupState.controller = controller;
  setWordLookupStatus('正在查询词典…');
  try {
    const options = controller ? { signal: controller.signal } : {};
    const response = await fetch('/api/dict?word=' + encodeURIComponent(word), options);
    if (!response.ok) throw new Error('dictionary request failed');
    const data = await response.json();
    if (wordLookupState.requestId !== requestId) return;
    if (!data || !Array.isArray(data.sources)) throw new Error('invalid dictionary response');
    if (data.sources.some((source) => source && source.ok)) {
      if (wordLookupState.cache.size >= 50) {
        const firstKey = wordLookupState.cache.keys().next().value;
        wordLookupState.cache.delete(firstKey);
      }
      wordLookupState.cache.set(key, data);
    }
    renderWordDictionary(data);
  } catch (err) {
    if (wordLookupState.requestId !== requestId) return;
    if (err && err.name === 'AbortError') return;
    setWordLookupStatus('在线查询失败，可以点下方词典链接查看。');
  } finally {
    if (wordLookupState.controller === controller) wordLookupState.controller = null;
  }
}

function openWordLookup(word) {
  if (wordLookupState.controller) {
    wordLookupState.controller.abort();
    wordLookupState.controller = null;
  }
  wordLookupState.requestId += 1;
  const requestId = wordLookupState.requestId;
  wordLookupState.word = word;
  byId('word-pop-word').textContent = word;
  setWordPhonetic([]);
  byId('word-pop-dict').innerHTML = '';
  renderWordLinks(word);
  if (synth) synth.cancel();
  stopStandardAudio();
  byId('word-pop').hidden = false;
  loadWordDictionary(word, requestId);
}

function closeWordLookup() {
  wordLookupState.requestId += 1;
  if (wordLookupState.controller) {
    wordLookupState.controller.abort();
    wordLookupState.controller = null;
  }
  byId('word-pop').hidden = true;
  byId('word-pop-dict').innerHTML = '';
  setWordPhonetic([]);
  wordLookupState.word = '';
  setWordLookupStatus('');
  const selection = window.getSelection();
  if (selection) selection.removeAllRanges();
  if (synth) synth.cancel();
  stopStandardAudio();
}

function handleWordDblClick(event) {
  if (!event.target || !event.target.closest) return;
  const host = event.target.closest(WORD_LOOKUP_SELECTOR);
  if (!host) return;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return;
  if (!selection.anchorNode || !host.contains(selection.anchorNode)) return;
  const word = cleanLookupWord(selection.toString());
  if (word) openWordLookup(word);
}

/* Chromium suspends its TTS engine after ~15 s idle, making the next
   utterance take 1-3 s to start. A silent utterance every 8 s keeps it warm. */
let speechWarmTimer = null;

function warmSpeechEngine() {
  if (!synth || speechWarmTimer === null) return;
  if (document.visibilityState === 'hidden') return;
  if (synth.speaking || synth.pending) return;
  if (ui.listening || practiceState.echoActive || outputState.active) return;
  const u = new SpeechSynthesisUtterance('a');
  u.lang = 'en-US';
  u.volume = 0;
  u.rate = 1;
  const v = voice || pickVoice();
  // Online voices keep the TTS service warm on their own; re-speaking every 8 s would only add network calls.
  if (isOnlineVoice(v)) return;
  if (v) u.voice = v;
  try {
    synth.speak(u);
  } catch (err) {
    /* ignore */
  }
}

function initSpeechKeepAlive() {
  if (!synth) return;
  speechWarmTimer = setInterval(warmSpeechEngine, 8000);
  warmSpeechEngine();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') warmSpeechEngine();
  });
  const kick = () => {
    document.removeEventListener('pointerdown', kick, true);
    document.removeEventListener('keydown', kick, true);
    warmSpeechEngine();
  };
  document.addEventListener('pointerdown', kick, true);
  document.addEventListener('keydown', kick, true);
}

/* ---------- echo recording playback ---------- */

function updatePlaybackUI() {
  const box = byId('practice-playback');
  const audio = byId('practice-audio');
  if (!box || !audio) return;
  if (!practiceState.audioUrl) {
    box.hidden = true;
    return;
  }
  if (audio.getAttribute('src') !== practiceState.audioUrl) {
    audio.src = practiceState.audioUrl;
  }
  audio.playbackRate = learn.rate;
  const link = byId('practice-download');
  if (link) {
    link.href = practiceState.audioUrl;
    link.download = practiceState.audioName || 'my-recording.webm';
    link.hidden = false;
  }
  box.hidden = false;
}

function audioExtForMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.indexOf('mp4') >= 0) return '.m4a';
  if (m.indexOf('ogg') >= 0) return '.ogg';
  return '.webm';
}

function storeTake(phraseId, blob, mime) {
  const prev = practiceState.takes.get(phraseId);
  if (prev) {
    practiceState.takes.delete(phraseId);
    URL.revokeObjectURL(prev.url);
  }
  const url = URL.createObjectURL(blob);
  const name = 'speak-' + phraseId + '-' + todayStr() + audioExtForMime(mime);
  practiceState.takes.set(phraseId, { url, name, at: Date.now() });
  while (practiceState.takes.size > 12) {
    const oldestKey = practiceState.takes.keys().next().value;
    const oldest = practiceState.takes.get(oldestKey);
    practiceState.takes.delete(oldestKey);
    if (oldest) URL.revokeObjectURL(oldest.url);
  }
}

function restoreCurrentTake() {
  const item = learn.queue[learn.qIndex];
  if (!item) return false;
  const take = practiceState.takes.get(item.phrase.id);
  if (!take) return false;
  practiceState.audioUrl = take.url;
  practiceState.audioName = take.name;
  return true;
}

function resetPlayback() {
  practiceState.captureToken += 1;
  stopEchoCapture();
  practiceState.audioUrl = null;
  practiceState.audioName = '';
  const audio = byId('practice-audio');
  if (audio) {
    try { audio.pause(); } catch (err) { /* ignore */ }
    audio.removeAttribute('src');
    try { audio.load(); } catch (err) { /* ignore */ }
  }
  const link = byId('practice-download');
  if (link) link.hidden = true;
  const box = byId('practice-playback');
  if (box) box.hidden = true;
}

function stopEchoCapture() {
  const volume = stopEchoVolumeMeter();
  if (volume) practiceState.lastVolume = volume;
  const recorder = practiceState.recorder;
  let stopped = false;
  if (recorder && recorder.state !== 'inactive') {
    try {
      recorder.stop();
      stopped = true;
    } catch (err) {
      /* ignore */
    }
  }
  if (!stopped && practiceState.mediaStream) {
    practiceState.mediaStream.getTracks().forEach((track) => {
      try { track.stop(); } catch (err) { /* ignore */ }
    });
    practiceState.mediaStream = null;
  }
}

function startEchoVolumeMeter(stream) {
  stopEchoVolumeMeter();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  try {
    const ctx = new Ctx();
    if (ctx.state === 'suspended') {
      try { ctx.resume(); } catch (err) { /* ignore */ }
    }
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    const meter = { ctx, source, analyser, buf, sum: 0, count: 0, peak: 0, timer: null };
    meter.timer = setInterval(() => {
      try {
        if (typeof analyser.getFloatTimeDomainData === 'function') {
          analyser.getFloatTimeDomainData(buf);
          let sum = 0;
          let peak = 0;
          for (let i = 0; i < buf.length; i += 1) {
            const v = buf[i];
            sum += v * v;
            if (Math.abs(v) > peak) peak = Math.abs(v);
          }
          const rms = Math.sqrt(sum / buf.length);
          meter.sum += rms;
          meter.count += 1;
          if (rms > meter.peak) meter.peak = rms;
        }
      } catch (err) {
        /* ignore */
      }
    }, 80);
    echoVolumeMeter = meter;
  } catch (err) {
    echoVolumeMeter = null;
  }
}

function stopEchoVolumeMeter() {
  const meter = echoVolumeMeter;
  echoVolumeMeter = null;
  if (!meter) return null;
  clearInterval(meter.timer);
  const stats = meter.count ? { avgRms: meter.sum / meter.count, peakRms: meter.peak, samples: meter.count } : null;
  try { meter.source.disconnect(); } catch (err) { /* ignore */ }
  try { meter.ctx.close(); } catch (err) { /* ignore */ }
  if (!stats || !(stats.avgRms > 0)) return null;
  return stats;
}

function startEchoCapture() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
    return;
  }
  const token = ++practiceState.captureToken;
  const item = learn.queue[learn.qIndex];
  const phraseId = item ? item.phrase.id : '';
  practiceState.chunks = [];
  practiceState.lastVolume = null;
  navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
    if (token !== practiceState.captureToken || !practiceState.echoActive) {
      stream.getTracks().forEach((track) => {
        try { track.stop(); } catch (err) { /* ignore */ }
      });
      return;
    }
    practiceState.mediaStream = stream;
    let mime = '';
    try {
      if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) mime = 'audio/webm;codecs=opus';
      else if (MediaRecorder.isTypeSupported('audio/webm')) mime = 'audio/webm';
    } catch (err) {
      mime = '';
    }
    let recorder;
    try {
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch (err) {
      stream.getTracks().forEach((track) => {
        try { track.stop(); } catch (e) { /* ignore */ }
      });
      practiceState.mediaStream = null;
      return;
    }
    practiceState.recorder = recorder;
    startEchoVolumeMeter(stream);
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size) practiceState.chunks.push(event.data);
    };
    recorder.onstop = () => {
      const leftoverVolume = stopEchoVolumeMeter();
      if (leftoverVolume && !practiceState.lastVolume) practiceState.lastVolume = leftoverVolume;
      if (practiceState.mediaStream) {
        practiceState.mediaStream.getTracks().forEach((track) => {
          try { track.stop(); } catch (err) { /* ignore */ }
        });
      }
      practiceState.mediaStream = null;
      practiceState.recorder = null;
      const mime = recorder.mimeType || '';
      const blob = new Blob(practiceState.chunks, { type: mime || 'audio/webm' });
      practiceState.chunks = [];
      if (token !== practiceState.captureToken || blob.size < 800) return;
      if (phraseId) {
        storeTake(phraseId, blob, mime || blob.type);
        const take = practiceState.takes.get(phraseId);
        practiceState.audioUrl = take.url;
        practiceState.audioName = take.name;
      } else {
        practiceState.audioUrl = URL.createObjectURL(blob);
        practiceState.audioName = 'speak-' + todayStr() + audioExtForMime(mime || blob.type);
      }
      updatePlaybackUI();
    };
    try {
      recorder.start();
    } catch (err) {
      stopEchoVolumeMeter();
      stream.getTracks().forEach((track) => {
        try { track.stop(); } catch (e) { /* ignore */ }
      });
      practiceState.mediaStream = null;
      practiceState.recorder = null;
    }
  }).catch(() => {
    /* mic unavailable or permission denied: keep echo practice working */
  });
}

/* ---------- echo reading ---------- */

const ECHO_SILENCE_MS = 3000;
const ECHO_MIN_MS = 20000;
const ECHO_MAX_MS = 60000;
const ECHO_HANG_MS = 6000;
const ECHO_NETWORK_RETRIES = 2;
const ECHO_NETWORK_RETRY_MS = 450;
const ECHO_RESTART_MS = 120;

function echoMaxDurationMs(text) {
  const words = tokenize(text).length;
  return Math.min(ECHO_MAX_MS, Math.max(ECHO_MIN_MS, words * 750 + 15000));
}

function echoFailText(kind) {
  if (kind === 'network') {
    if (navigator.onLine === false) return '网络已断开，语音识别连不上服务。连上网络后再点「跟读」试试。';
    return '语音识别连接失败，已自动重试还是不行。请检查网络后再点「跟读」；如果一直失败，请关闭本页，双击 ' + START_HINT + ' 重新打开。';
  }
  if (kind === 'not-allowed' || kind === 'service-not-allowed') {
    return '麦克风权限没有打开：请点地址栏里的麦克风图标，选择「允许」后再点「跟读」。';
  }
  if (kind === 'denied') {
    return '麦克风权限被禁止了：请点地址栏左侧的锁/麦克风图标，把麦克风改成「允许」，然后再点「跟读」。';
  }
  if (kind === 'audio-capture') return '没有检测到麦克风，请检查麦克风是否可用后再点「跟读」。';
  if (kind === 'language-not-supported') return '当前浏览器不支持英语语音识别，请用 ' + START_HINT + ' 打开的 Edge 窗口。';
  if (kind === 'hang') return '语音识别没有反应（已自动重试一次）。请确认电脑已联网、麦克风没有被其他程序占用，然后点「跟读」重新试。';
  return '语音识别没能启动，请再点一次「跟读」重试。';
}

function clearEchoTimers() {
  clearTimeout(echoHangTimer);
  clearTimeout(echoSilenceTimer);
  clearTimeout(echoMaxTimer);
  clearTimeout(echoRetryTimer);
}

function finishEchoSession(session) {
  if (session !== echoSession || !practiceState.echoActive) return;
  clearEchoTimers();
  practiceState.echoActive = false;
  if (practiceState.echoRec) {
    const rec = practiceState.echoRec;
    practiceState.echoRec = null;
    try {
      rec.abort();
    } catch (err) {
      /* ignore */
    }
  }
  stopEchoCapture();
  byId('practice-record').textContent = '跟读';
  const spoken = (echoFinal + ' ' + echoInterim).trim();
  let durationMs = 0;
  if (echoFirstResultAt && echoLastResultAt) {
    const span = echoLastResultAt - echoFirstResultAt;
    if (span >= 300) durationMs = span;
  }
  evaluateEcho(spoken, { durationMs });
}

function failEchoSession(session, kind) {
  if (session !== echoSession) return;
  clearEchoTimers();
  if (practiceState.echoRec) {
    const rec = practiceState.echoRec;
    practiceState.echoRec = null;
    try {
      rec.abort();
    } catch (err) {
      /* ignore */
    }
  }
  practiceState.echoActive = false;
  stopEchoCapture();
  byId('practice-record').textContent = practiceRecordLabel();
  byId('practice-heard').textContent = echoFailText(kind);
}

function scheduleEchoRestart(session, delay) {
  if (session !== echoSession || !practiceState.echoActive) return;
  clearTimeout(echoRetryTimer);
  echoRetryTimer = setTimeout(() => {
    if (session !== echoSession || !practiceState.echoActive) return;
    beginEchoRecognition(session);
  }, delay);
}

function armEchoSilence() {
  clearTimeout(echoSilenceTimer);
  const session = echoSession;
  echoSilenceTimer = setTimeout(() => {
    if (session !== echoSession || !practiceState.echoActive) return;
    const rec = practiceState.echoRec;
    if (!rec) {
      finishEchoSession(session);
      return;
    }
    try {
      rec.stop();
    } catch (err) {
      finishEchoSession(session);
    }
  }, ECHO_SILENCE_MS);
}

function armEchoHangWatchdog(session, rec) {
  clearTimeout(echoHangTimer);
  echoHangTimer = setTimeout(async () => {
    if (session !== echoSession || !practiceState.echoActive || practiceState.echoRec !== rec) return;
    let micState = '';
    try {
      if (navigator.permissions && navigator.permissions.query) {
        micState = (await navigator.permissions.query({ name: 'microphone' })).state;
      }
    } catch (err) {
      micState = '';
    }
    if (session !== echoSession || !practiceState.echoActive || practiceState.echoRec !== rec) return;
    if (micState === 'prompt') {
      echoRetryingNotice = true;
      byId('practice-heard').textContent = '请在弹出的麦克风授权框里点「允许」，允许后会自动继续听。';
      return;
    }
    if (micState === 'denied') {
      practiceState.echoRec = null;
      failEchoSession(session, 'denied');
      return;
    }
    if (!echoHangRestarted) {
      echoHangRestarted = true;
      echoRetryingNotice = true;
      if (!(echoFinal + echoInterim).trim()) byId('practice-heard').textContent = '语音识别启动有点慢，正在重试…';
      practiceState.echoRec = null;
      try {
        rec.abort();
      } catch (err) {
        /* ignore */
      }
      scheduleEchoRestart(session, 80);
      return;
    }
    practiceState.echoRec = null;
    failEchoSession(session, 'hang');
  }, ECHO_HANG_MS);
}

function beginEchoRecognition(session) {
  if (session !== echoSession || !practiceState.echoActive) return;
  let rec;
  try {
    rec = new SpeechRecognition();
  } catch (err) {
    failEchoSession(session, 'start');
    return;
  }
  practiceState.echoRec = rec;
  rec.lang = 'en-US';
  rec.interimResults = true;
  rec.continuous = true;
  rec.maxAlternatives = 1;

  const isCurrent = () => session === echoSession && practiceState.echoActive && practiceState.echoRec === rec;

  rec.onresult = (event) => {
    if (!isCurrent()) return;
    clearTimeout(echoHangTimer);
    const now = Date.now();
    if (!echoFirstResultAt) echoFirstResultAt = now;
    echoLastResultAt = now;
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const t = event.results[i][0].transcript;
      if (event.results[i].isFinal) echoFinal += t + ' ';
      else interim += t;
    }
    echoInterim = interim;
    const text = (echoFinal + echoInterim).trim();
    echoRetryingNotice = false;
    byId('practice-heard').textContent = text || echoBasePrompt;
    if (text) armEchoSilence();
  };

  rec.onaudiostart = () => {
    if (!isCurrent()) return;
    clearTimeout(echoHangTimer);
    if (echoRetryingNotice) {
      echoRetryingNotice = false;
      if (!(echoFinal + echoInterim).trim()) byId('practice-heard').textContent = echoBasePrompt;
    }
  };

  rec.onerror = (event) => {
    if (!isCurrent()) return;
    const err = event.error;
    if (err === 'aborted') return;
    clearTimeout(echoHangTimer);
    if (err === 'no-speech') {
      practiceState.echoRec = null;
      scheduleEchoRestart(session, ECHO_RESTART_MS);
      return;
    }
    if (err === 'network' && echoNetworkRetries < ECHO_NETWORK_RETRIES) {
      echoNetworkRetries += 1;
      practiceState.echoRec = null;
      if (!(echoFinal + echoInterim).trim()) {
        echoRetryingNotice = true;
        byId('practice-heard').textContent = '语音识别连接中断，正在重连…';
      }
      scheduleEchoRestart(session, ECHO_NETWORK_RETRY_MS * echoNetworkRetries);
      return;
    }
    practiceState.echoRec = null;
    failEchoSession(session, err);
  };

  rec.onend = () => {
    if (session !== echoSession || practiceState.echoRec !== rec) return;
    if (!practiceState.echoActive) return;
    clearTimeout(echoHangTimer);
    clearTimeout(echoSilenceTimer);
    practiceState.echoRec = null;
    finishEchoSession(session);
  };

  try {
    rec.start();
  } catch (err) {
    if (practiceState.echoRec === rec) practiceState.echoRec = null;
    failEchoSession(session, err && err.name === 'InvalidStateError' ? 'busy' : 'start');
    return;
  }
  armEchoHangWatchdog(session, rec);
}

function startEcho() {
  if (!SpeechRecognition) {
    toast('当前浏览器不支持语音识别，请用 Chrome 或 Edge');
    return;
  }
  const item = learn.queue[learn.qIndex];
  if (!item) return;
  const maxMs = echoMaxDurationMs(item.phrase.en);
  stopEcho(true);
  resetPlayback();
  if (synth) synth.cancel();

  const session = ++echoSession;
  echoFinal = '';
  echoInterim = '';
  echoFirstResultAt = 0;
  echoLastResultAt = 0;
  echoNetworkRetries = 0;
  echoHangRestarted = false;
  echoRetryingNotice = false;
  practiceState.lastVolume = null;
  practiceState.echoActive = true;
  const recall = item.mode !== 'echo' && !item.revealed;
  const maxSeconds = Math.round(maxMs / 1000);
  echoBasePrompt = recall
    ? '正在听……请用英文说出这个意思（最多 ' + maxSeconds + ' 秒，说完可点「停止并评分」）'
    : '正在听……请朗读上面的英文句子（最多可读 ' + maxSeconds + ' 秒，读完可点「停止并评分」）';
  byId('practice-heard').textContent = echoBasePrompt;
  byId('practice-diff').innerHTML = '';
  byId('practice-score').hidden = true;
  byId('practice-pron').hidden = true;
  byId('practice-pron').innerHTML = '';
  byId('practice-knowledge').hidden = true;
  byId('practice-retry').hidden = true;
  byId('practice-skip').hidden = false;
  byId('practice-next').hidden = true;
  byId('practice-record').textContent = '停止并评分';

  beginEchoRecognition(session);

  clearTimeout(echoMaxTimer);
  echoMaxTimer = setTimeout(() => {
    if (session !== echoSession || !practiceState.echoActive) return;
    const rec = practiceState.echoRec;
    if (!rec) {
      finishEchoSession(session);
      return;
    }
    try {
      rec.stop();
    } catch (err) {
      finishEchoSession(session);
    }
  }, maxMs);

  setTimeout(() => {
    if (session === echoSession && practiceState.echoActive) startEchoCapture();
  }, 150);
}

function stopEchoAndScore() {
  if (!practiceState.echoActive) {
    startEcho();
    return;
  }
  const session = echoSession;
  const rec = practiceState.echoRec;
  if (!rec) {
    finishEchoSession(session);
    return;
  }
  try {
    rec.stop();
  } catch (err) {
    finishEchoSession(session);
  }
}

function stopEcho(silent) {
  echoSession += 1;
  clearEchoTimers();
  stopStandardAudio();
  stopEchoCapture();
  practiceState.echoActive = false;
  if (practiceState.echoRec) {
    const rec = practiceState.echoRec;
    practiceState.echoRec = null;
    try {
      rec.abort();
    } catch (err) {
      /* ignore */
    }
  }
  if (!silent) byId('practice-record').textContent = practiceRecordLabel();
}

function practiceRecordLabel() {
  const item = learn.queue[learn.qIndex];
  if (item && item.mode && item.mode !== 'echo' && !item.revealed) return '说英文';
  return '跟读';
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u2019]/g, "'")
    .replace(/[^a-z0-9' ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/* ---------- pronunciation assessment ---------- */

const PRON_FILLERS = ['um', 'uh', 'er', 'ah', 'hmm', 'emm', 'uhh', 'umm', 'eh', 'en'];

const PRON_GENERIC_RULE = {
  id: 'clear',
  label: '读清楚每个音',
  tip: '放慢一点，把元音读饱满、词尾辅音读完整，再逐渐恢复正常语速。',
  drills: [],
};

const PRON_RULES = [
  {
    id: 'th',
    label: '咬舌音 th',
    test: (w) => /th/.test(w),
    tip: 'th 要咬舌：舌尖轻轻放在上下齿之间再送气。/θ/ 声带不振动（think），/ð/ 声带振动（this），不要读成 s、t 或 f。',
    drills: [['think', 'sink'], ['three', 'tree'], ['thin', 'sin']],
  },
  {
    id: 'silent',
    label: '不发音字母',
    test: (w) => /(kn|wr|mb$|gh$)/.test(w),
    tip: '有些字母不发音：kn- 只读 n（know 像 no），wr- 只读 r（write 像 right），-mb 只读 m（climb），gh 在词尾常不发音（high）。',
    drills: [['know', 'no'], ['write', 'right']],
  },
  {
    id: 'ed',
    label: '-ed 结尾',
    test: (w) => /ed$/.test(w) && w.length > 4,
    tip: '-ed 有三种读法：清辅音后读 /t/（worked），浊辅音和元音后读 /d/（played），t/d 后读 /ɪd/（wanted、needed）。',
    drills: [['worked', 'work'], ['played', 'play'], ['wanted', 'want']],
  },
  {
    id: 'cluster',
    label: '辅音连缀',
    test: (w) => /(str|spr|spl|scr|thr|shr)/.test(w),
    tip: '几个辅音连在一起要一口气滑过去，中间不要加“额”的音，例如 street = /str/ + /iːt/。',
    drills: [['street', 'seat'], ['spring', 'ring']],
  },
  {
    id: 'ing',
    label: '-ing 鼻音',
    test: (w) => /ing$/.test(w) && w.length >= 4,
    tip: '-ing 结尾是后鼻音 /ŋ/：舌根抬起抵住软腭，不要读成 /n/（sing 不是 sin）。',
    drills: [['sing', 'sin'], ['thing', 'thin'], ['wing', 'win']],
  },
  {
    id: 'v',
    label: '唇齿音 v',
    test: (w) => /v/.test(w),
    tip: 'v 是唇齿音：上牙轻咬下唇再出声，别读成 w。',
    drills: [['vest', 'west'], ['vine', 'wine'], ['very', 'wary']],
  },
  {
    id: 'w',
    label: '圆唇音 w',
    test: (w) => /w/.test(w),
    tip: 'w 要圆唇：双唇收圆向前突出，牙齿不要碰嘴唇，别读成 v。',
    drills: [['west', 'vest'], ['wine', 'vine']],
  },
  {
    id: 'r',
    label: '卷舌音 r',
    test: (w) => /r/.test(w),
    tip: 'r 要卷舌：舌尖向上卷但不碰到上颚，嘴唇略收圆，别读成 l。',
    drills: [['right', 'light'], ['road', 'load'], ['rice', 'lice']],
  },
  {
    id: 'l',
    label: '舌侧音 l',
    test: (w) => /l/.test(w),
    tip: 'l 要抵舌尖：舌尖顶住上齿龈；词尾的 l（ball、milk）也要把舌尖抬起来。',
    drills: [['light', 'right'], ['glass', 'grass'], ['low', 'row']],
  },
];

function pronRulesForWord(word) {
  const w = String(word || '').toLowerCase();
  return PRON_RULES.filter((rule) => rule.test(w));
}

function primaryPronRule(word) {
  const rules = pronRulesForWord(word);
  return rules[0] || PRON_GENERIC_RULE;
}

function collapseRepeats(word) {
  return String(word || '').replace(/(.)\1+/g, '$1');
}

function pronEditDistance(a, b) {
  const m = a.length;
  const n = b.length;
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    cur[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[n];
}

function pronSoundKey(word) {
  return String(word || '')
    .replace(/ph/g, 'f')
    .replace(/th/g, 's')
    .replace(/wh/g, 'w')
    .replace(/ck|qu|q/g, 'k')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c/g, 'k')
    .replace(/v/g, 'w')
    .replace(/r/g, 'l')
    .replace(/z/g, 's')
    .replace(/(.)\1+/g, '$1');
}

function isConfusableWord(target, spoken) {
  if (!target || !spoken || target === spoken) return false;
  const a = collapseRepeats(target);
  const b = collapseRepeats(spoken);
  if (a === b) return true;
  if (Math.min(a.length, b.length) >= 2) {
    const maxDist = Math.max(a.length, b.length) >= 7 ? 2 : 1;
    if (pronEditDistance(a, b) <= maxDist) return true;
  }
  if (/th/.test(target)) {
    for (const rep of ['s', 'z', 't', 'f', 'd', '']) {
      if (spoken === target.replace(/th/g, rep)) return true;
    }
  }
  return pronSoundKey(target) === pronSoundKey(spoken);
}

function alignPronWords(targetWords, spokenWords) {
  const m = targetWords.length;
  const n = spokenWords.length;
  const dp = [];
  for (let i = 0; i <= m; i += 1) dp.push(new Array(n + 1).fill(0));
  for (let i = 1; i <= m; i += 1) dp[i][0] = i;
  for (let j = 1; j <= n; j += 1) dp[0][j] = j;
  const subCost = (i, j) => {
    const t = targetWords[i - 1];
    const s = spokenWords[j - 1];
    if (t === s) return 0;
    return isConfusableWord(t, s) ? 0.35 : 0.95;
  };
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const del = dp[i - 1][j] + 1;
      const ins = dp[i][j - 1] + 1;
      const sub = dp[i - 1][j - 1] + subCost(i, j);
      dp[i][j] = Math.min(del, ins, sub);
    }
  }
  const ops = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const cost = subCost(i, j);
      if (Math.abs(dp[i][j] - (dp[i - 1][j - 1] + cost)) < 1e-9) {
        ops.push({ type: 'pair', ti: i - 1, sj: j - 1 });
        i -= 1;
        j -= 1;
        continue;
      }
    }
    if (i > 0 && Math.abs(dp[i][j] - (dp[i - 1][j] + 1)) < 1e-9) {
      ops.push({ type: 'miss', ti: i - 1 });
      i -= 1;
    } else if (j > 0) {
      ops.push({ type: 'extra', sj: j - 1 });
      j -= 1;
    } else {
      break;
    }
  }
  ops.reverse();
  const words = [];
  const extras = [];
  ops.forEach((op) => {
    if (op.type === 'pair') {
      const t = targetWords[op.ti];
      const s = spokenWords[op.sj];
      if (t === s) {
        words.push({ word: t, status: 'ok' });
      } else if (isConfusableWord(t, s)) {
        words.push({ word: t, status: 'near', heard: s });
      } else {
        words.push({ word: t, status: 'miss', heard: s });
      }
    } else if (op.type === 'miss') {
      words.push({ word: targetWords[op.ti], status: 'miss' });
    } else {
      extras.push(spokenWords[op.sj]);
    }
  });
  return { words, extras };
}

function computePronFluency(spokenCount, fillers, durationMs) {
  let wpm = null;
  let score = 100;
  if (durationMs && durationMs >= 300 && spokenCount > 0) {
    wpm = Math.round(spokenCount / (durationMs / 60000));
    if (wpm < 70) {
      score = Math.round(Math.max(45, 100 - (70 - wpm) * 1.1));
    } else if (wpm > 170) {
      score = Math.round(Math.max(45, 100 - (wpm - 170)));
    }
  }
  if (fillers > 0) score = Math.max(35, score - Math.min(24, fillers * 8));
  return { score, wpm, fillers };
}

function computePronVolume(avgRms) {
  if (typeof avgRms !== 'number' || !(avgRms > 0)) {
    return { level: 'unknown', label: '—', score: null };
  }
  if (avgRms < 0.012) return { level: 'too-low', label: '太小', score: 50 };
  if (avgRms < 0.03) return { level: 'low', label: '偏小', score: 80 };
  if (avgRms > 0.32) return { level: 'high', label: '偏大', score: 80 };
  return { level: 'ok', label: '合适', score: 100 };
}

function assessPronunciation(targetText, spokenText, meta = {}) {
  const targetWords = tokenize(targetText);
  const spokenWords = tokenize(spokenText);
  const aligned = alignPronWords(targetWords, spokenWords);
  const words = aligned.words;
  const extras = aligned.extras;
  const total = words.length;
  let okCount = 0;
  let nearCount = 0;
  let missCount = 0;
  words.forEach((w) => {
    if (w.status === 'ok') okCount += 1;
    else if (w.status === 'near') nearCount += 1;
    else missCount += 1;
  });
  const spokeAny = spokenWords.length > 0;
  const accuracy = total ? Math.round(((okCount + nearCount * 0.5) / total) * 100) : 0;
  const completeness = total ? Math.round(((okCount + nearCount) / total) * 100) : 0;
  let fillers = 0;
  spokenWords.forEach((w) => {
    if (PRON_FILLERS.indexOf(w) >= 0) fillers += 1;
  });
  const fluency = computePronFluency(spokenWords.length, fillers, meta.durationMs);
  const volume = computePronVolume(meta.avgRms);
  let score = 0;
  if (spokeAny) {
    score = Math.round(accuracy * 0.65 + completeness * 0.20 + fluency.score * 0.15);
    score = Math.max(0, Math.min(100, score));
  }
  return {
    words,
    extras,
    total,
    okCount,
    nearCount,
    missCount,
    spokenWords,
    accuracy,
    completeness,
    fluency,
    volume,
    score,
    passed: score >= PASS_SCORE,
    problems: words.filter((w) => w.status !== 'ok'),
  };
}

function pronNode(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = text;
  return el;
}

function renderDiff(words) {
  const box = byId('practice-diff');
  box.innerHTML = '';
  words.forEach((w) => {
    const span = pronNode('span', 'w w-' + w.status, w.word);
    if (w.status === 'near' && w.heard) span.title = '发音偏差，听起来像：' + w.heard;
    else if (w.status === 'miss' && w.heard) span.title = '读成了：' + w.heard;
    else if (w.status === 'miss') span.title = '没有读出这个词';
    box.appendChild(span);
  });
}

function pronScoreClass(value) {
  if (value >= 80) return 'good';
  if (value >= 60) return 'mid';
  return 'bad';
}

function renderPronunciationPanel(result) {
  const host = byId('practice-pron');
  if (!host) return;
  host.innerHTML = '';
  if (!result.spokenWords.length) {
    host.hidden = true;
    return;
  }
  host.hidden = false;

  const head = pronNode('div', 'pron-head');
  head.appendChild(pronNode('b', '', '发音诊断'));
  head.appendChild(pronNode('span', 'pron-legend', '绿色读对 · 黄色偏差 · 红色漏读'));
  host.appendChild(head);

  const metrics = pronNode('div', 'pron-metrics');
  const addMetric = (value, label, note, cls) => {
    const cell = pronNode('div', 'pron-metric' + (cls ? ' ' + cls : ''));
    cell.appendChild(pronNode('b', '', value));
    cell.appendChild(pronNode('span', '', label));
    if (note) cell.appendChild(pronNode('em', '', note));
    metrics.appendChild(cell);
  };
  const fluency = result.fluency;
  const fluencyKnown = fluency.wpm != null || fluency.fillers > 0;
  const fluencyNote = fluency.wpm != null ? '语速 ' + fluency.wpm + ' 词/分' : '语速 —';
  const volume = result.volume;
  let volumeCls = '';
  if (volume.level === 'ok') volumeCls = 'good';
  else if (volume.level !== 'unknown') volumeCls = 'mid';
  addMetric(String(result.accuracy), '准确度', '', pronScoreClass(result.accuracy));
  addMetric(String(result.completeness), '完整度', '', pronScoreClass(result.completeness));
  addMetric(fluencyKnown ? String(fluency.score) : '—', '流利度', fluencyNote, fluencyKnown ? pronScoreClass(fluency.score) : '');
  addMetric(volume.label, '音量', '', volumeCls);
  host.appendChild(metrics);

  const advice = [];
  if (fluency.wpm != null && fluency.wpm < 70) {
    advice.push('语速偏慢（' + fluency.wpm + ' 词/分）：可以按意群连起来读，不必一个词一个词蹦。');
  }
  if (fluency.wpm != null && fluency.wpm > 170) {
    advice.push('语速偏快（' + fluency.wpm + ' 词/分）：说清楚比说快更重要，先放慢一点。');
  }
  if (fluency.fillers > 0) {
    advice.push('有 ' + fluency.fillers + ' 个犹豫词（um/uh 等），试着直接说出下一个词。');
  }
  if (volume.level === 'low' || volume.level === 'too-low') {
    advice.push('声音偏小：靠近麦克风或提高音量，系统会听得更准。');
  } else if (volume.level === 'high') {
    advice.push('声音偏大：离麦克风稍微远一点，避免喷麦。');
  }
  if (advice.length) {
    const ul = pronNode('ul', 'pron-advice');
    advice.forEach((text) => ul.appendChild(pronNode('li', '', text)));
    host.appendChild(ul);
  }

  const problems = result.problems;
  if (!problems.length) {
    host.appendChild(pronNode('p', 'pron-good', '逐词都读对了，发音很清楚！'));
    if (result.extras.length) host.appendChild(pronNode('div', 'pron-extras', '多读出的词：' + result.extras.join('、')));
    return;
  }

  const problemBox = pronNode('div', 'pron-problems');
  problemBox.appendChild(pronNode('div', 'pron-subtitle', '需要注意的词（' + problems.length + '）'));
  problems.slice(0, 8).forEach((w) => {
    const row = pronNode('div', 'pron-problem ' + w.status);
    row.appendChild(pronNode('b', 'pron-problem-word', w.word));
    let label;
    if (w.status === 'near') label = '发音偏差' + (w.heard ? ' · 听成 ' + w.heard : '');
    else label = w.heard ? '读错 · 听成 ' + w.heard : '漏读';
    row.appendChild(pronNode('span', 'pron-flag ' + w.status, label));
    row.appendChild(pronNode('span', 'pron-rule-tag', primaryPronRule(w.word).label));
    const say = pronNode('button', 'pron-say-btn', '标准发音');
    say.type = 'button';
    say.dataset.word = w.word;
    say.title = '听 ' + w.word + ' 的标准发音';
    say.setAttribute('aria-label', '听 ' + w.word + ' 的标准发音');
    row.appendChild(say);
    problemBox.appendChild(row);
  });
  if (problems.length > 8) problemBox.appendChild(pronNode('div', 'pron-more', '还有 ' + (problems.length - 8) + ' 个词…'));
  if (result.extras.length) problemBox.appendChild(pronNode('div', 'pron-extras', '多读出的词：' + result.extras.join('、')));
  host.appendChild(problemBox);

  const ruleMap = new Map();
  problems.forEach((w) => {
    pronRulesForWord(w.word).forEach((rule) => {
      if (!ruleMap.has(rule.id)) ruleMap.set(rule.id, { rule, count: 0 });
      ruleMap.get(rule.id).count += 1;
    });
  });
  const rules = Array.from(ruleMap.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 3)
    .map((x) => x.rule);
  if (!rules.length) rules.push(PRON_GENERIC_RULE);

  const ruleBox = pronNode('div', 'pron-rules');
  ruleBox.appendChild(pronNode('div', 'pron-subtitle', '针对性纠正'));
  let hasDrills = false;
  rules.forEach((rule) => {
    const block = pronNode('div', 'pron-rule');
    block.appendChild(pronNode('b', 'pron-rule-title', rule.label));
    block.appendChild(pronNode('p', 'pron-rule-tip', rule.tip));
    if (rule.drills && rule.drills.length) {
      const drills = pronNode('div', 'pron-drills');
      rule.drills.forEach((pair) => {
        const pairRow = pronNode('div', 'pron-drill-pair');
        pair.forEach((word, idx) => {
          if (idx > 0) pairRow.appendChild(pronNode('span', 'pron-vs', 'vs'));
          const btn = pronNode('button', 'pron-word-btn', word);
          btn.type = 'button';
          btn.dataset.word = word;
          btn.title = '点击听 ' + word + ' 的标准发音';
          btn.setAttribute('aria-label', '听标准发音 ' + word);
          pairRow.appendChild(btn);
        });
        drills.appendChild(pairRow);
        hasDrills = true;
      });
      block.appendChild(drills);
    }
    ruleBox.appendChild(block);
  });
  if (hasDrills) ruleBox.appendChild(pronNode('div', 'pron-drill-note', '点单词可听标准发音，再跟读对比两边的区别（标准录音取不到时会自动改用慢速语音）。'));
  host.appendChild(ruleBox);

  host.querySelectorAll('.pron-word-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const word = btn.dataset.word;
      if (word) playStandardAudio(word, { fallbackRate: 0.75 });
    });
  });
  host.querySelectorAll('.pron-say-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const word = btn.dataset.word;
      if (word) playStandardAudio(word, { fallbackRate: 0.8 });
    });
  });
}

function updateWeakWords(item, result) {
  if (!learn.progress || !result || !result.spokenWords.length) return;
  if (!learn.progress.pron || typeof learn.progress.pron !== 'object') learn.progress.pron = {};
  const words = learn.progress.pron.words && typeof learn.progress.pron.words === 'object' && !Array.isArray(learn.progress.pron.words)
    ? learn.progress.pron.words
    : {};
  const today = todayStr();
  const phraseId = item.phrase.id;
  result.words.forEach((w) => {
    const key = w.word;
    if (!key || key.length < 2 || !/[a-z]/.test(key)) return;
    if (w.status === 'near' || w.status === 'miss') {
      const cur = words[key] && typeof words[key] === 'object' ? words[key] : { count: 0, near: 0, miss: 0 };
      cur.count = (Number(cur.count) || 0) + 1;
      if (w.status === 'near') cur.near = (Number(cur.near) || 0) + 1;
      else cur.miss = (Number(cur.miss) || 0) + 1;
      cur.last = today;
      cur.phraseId = phraseId;
      words[key] = cur;
    } else if (w.status === 'ok' && words[key]) {
      const cur = words[key];
      cur.count = (Number(cur.count) || 0) - 1;
      if (cur.count <= 0) {
        delete words[key];
      } else {
        cur.last = today;
        cur.phraseId = phraseId;
      }
    }
  });
  const keys = Object.keys(words);
  if (keys.length > 80) {
    keys.sort((a, b) => {
      const ca = Number(words[a] && words[a].count) || 0;
      const cb = Number(words[b] && words[b].count) || 0;
      if (ca !== cb) return ca - cb;
      return String((words[a] && words[a].last) || '').localeCompare(String((words[b] && words[b].last) || ''));
    });
    keys.slice(0, keys.length - 80).forEach((k) => { delete words[k]; });
  }
  learn.progress.pron.words = words;
  learn.progress.pron.updatedAt = new Date().toISOString();
}

function renderWeakWords() {
  const list = byId('weak-list');
  if (!list) return;
  list.innerHTML = '';
  const words = (learn.progress && learn.progress.pron && learn.progress.pron.words) || {};
  const entries = Object.keys(words)
    .map((word) => {
      const w = words[word] || {};
      return {
        word,
        count: Number(w.count) || 0,
        phraseId: w.phraseId || '',
        last: w.last || '',
      };
    })
    .filter((e) => e.count > 0)
    .sort((a, b) => (b.count - a.count) || String(b.last).localeCompare(String(a.last)) || a.word.localeCompare(b.word));
  const countEl = byId('weak-count');
  if (countEl) countEl.textContent = entries.length ? '(' + entries.length + ')' : '';
  if (!entries.length) {
    list.appendChild(pronNode('p', 'list-empty', '还没有发音记录。跟读评分后，读不准的词会自动收进这里，可听标准发音、重练原句。'));
    return;
  }
  const hasPhrase = (phraseId) => allPhrases().some((x) => x.phrase.id === phraseId);
  entries.slice(0, 8).forEach((entry) => {
    const row = pronNode('div', 'weak-item');
    const main = pronNode('div', 'weak-main');
    main.appendChild(pronNode('b', 'weak-word', entry.word));
    main.appendChild(pronNode('span', 'weak-meta', primaryPronRule(entry.word).label + ' · 需注意 ' + entry.count + ' 次'));
    const actions = pronNode('div', 'weak-actions');
    const listen = pronNode('button', 'ghost-btn small', '标准发音');
    listen.type = 'button';
    listen.title = '听 ' + entry.word + ' 的标准发音';
    listen.setAttribute('aria-label', '听 ' + entry.word + ' 的标准发音');
    listen.addEventListener('click', () => playStandardAudio(entry.word, { fallbackRate: 0.8 }));
    actions.appendChild(listen);
    if (entry.phraseId && hasPhrase(entry.phraseId)) {
      const again = pronNode('button', 'ghost-btn small', '重练原句');
      again.type = 'button';
      again.addEventListener('click', () => startPhrasePractice(entry.phraseId));
      actions.appendChild(again);
    }
    row.appendChild(main);
    row.appendChild(actions);
    list.appendChild(row);
  });
}

function evaluateEcho(spoken, meta = {}) {
  const item = learn.queue[learn.qIndex];
  if (!item) return;
  if (item.mode !== 'echo' && !item.revealed) revealAnswer(item);
  const avgRms = practiceState.lastVolume && typeof practiceState.lastVolume.avgRms === 'number'
    ? practiceState.lastVolume.avgRms
    : null;
  const result = assessPronunciation(item.phrase.en, spoken, {
    durationMs: meta.durationMs || 0,
    avgRms,
  });

  byId('practice-heard').textContent = spoken
    ? '听到：' + spoken
    : '没有听到声音，再试一次吧。';
  renderDiff(result.words);

  const box = byId('practice-score');
  box.hidden = false;
  box.className = 'practice-score ' + (result.passed ? 'good' : 'bad');
  box.textContent = result.passed
    ? '综合 ' + result.score + ' 分 — 很好，过关！'
    : '综合 ' + result.score + ' 分 — 再读一次试试（' + PASS_SCORE + ' 分过关）';

  renderPronunciationPanel(result);

  const hasKnowledge = (item.phrase.knowledge || []).length > 0;
  byId('practice-knowledge').hidden = !hasKnowledge;
  if (hasKnowledge) renderKnowledge(byId('practice-knowledge'), item.phrase);

  if (result.passed) {
    markResult(item, true, result.score, !!spoken);
  } else if (spoken) {
    markResult(item, false, result.score, !!spoken);
  }
  if (result.spokenWords.length) updateWeakWords(item, result);

  if (!practiceState.audioUrl) restoreCurrentTake();
  updatePlaybackUI();
  byId('practice-retry').hidden = false;
  byId('practice-next').hidden = !(result.passed || item.passed);
  byId('practice-skip').hidden = result.passed || item.passed;
  renderPracticeExtras(item);
  saveProgress();
}

/* ---------- output task + knowledge quiz (new phrases) ---------- */

function renderPracticeExtras(item) {
  renderOutputTask(item);
  renderQuiz(item);
}

function renderOutputTask(item) {
  const box = byId('practice-output');
  box.innerHTML = '';
  box.hidden = true;
  if (!item.passed || item.kind !== 'learn') return;

  const label = document.createElement('div');
  label.className = 'output-label';
  label.textContent = '输出小任务';
  const task = document.createElement('div');
  task.className = 'output-task';
  task.textContent = '用刚学的表达说一句你自己的话（10 秒内），AI 教练会看你有没有用上。';
  const hint = document.createElement('div');
  hint.className = 'output-hint';
  const points = (item.phrase.knowledge || []).map((k) => k.title).filter(Boolean);
  hint.textContent = points.length ? '提示：' + points.slice(0, 2).join('；') : '提示：尽量用上刚学的句子结构';

  const actions = document.createElement('div');
  actions.className = 'output-actions';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'ghost-btn small';
  btn.textContent = '开口说一句';
  btn.addEventListener('click', () => {
    if (outputState.active) {
      stopOutput(false);
    } else {
      startOutputRec(item);
    }
  });
  const cost = document.createElement('span');
  cost.className = 'output-cost';
  cost.textContent = 'AI 点评约 0.001 元 / 次';
  actions.appendChild(btn);
  actions.appendChild(cost);

  const heard = document.createElement('p');
  heard.className = 'output-heard';
  const result = document.createElement('div');
  result.className = 'output-result';

  box.appendChild(label);
  box.appendChild(task);
  box.appendChild(hint);
  box.appendChild(actions);
  box.appendChild(heard);
  box.appendChild(result);
  box.hidden = false;
}

function startOutputRec(item) {
  if (!SpeechRecognition) {
    toast('当前浏览器不支持语音识别，请用 Chrome 或 Edge');
    return;
  }
  stopEcho(true);
  stopOutput(true);
  if (synth) synth.cancel();
  outputState.active = true;
  outputState.final = '';
  outputState.interim = '';
  outputState.item = item;

  const box = byId('practice-output');
  const heard = box.querySelector('.output-heard');
  const result = box.querySelector('.output-result');
  const btn = box.querySelector('.output-actions button');
  if (heard) heard.textContent = '正在听……说一句完整的英文（10 秒内）';
  if (result) {
    result.textContent = '';
    result.className = 'output-result';
  }
  if (btn) btn.textContent = '停止并点评';

  const rec = new SpeechRecognition();
  outputState.rec = rec;
  rec.lang = 'en-US';
  rec.interimResults = true;
  rec.continuous = true;
  rec.maxAlternatives = 1;

  rec.onresult = (event) => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const t = event.results[i][0].transcript;
      if (event.results[i].isFinal) outputState.final += t + ' ';
      else interim += t;
    }
    outputState.interim = interim;
    const text = (outputState.final + outputState.interim).trim();
    if (heard) heard.textContent = text || '正在听……';
    if (text) armOutputSilence(rec);
  };

  rec.onerror = (event) => {
    if (event.error === 'no-speech' || event.error === 'aborted') return;
    finishOutputRec();
    if (heard) heard.textContent = '语音识别出错：' + event.error;
  };

  rec.onend = () => {
    if (!outputState.active) return;
    const spoken = (outputState.final + ' ' + outputState.interim).trim();
    finishOutputRec();
    if (!spoken) {
      if (heard) heard.textContent = '没有听到声音，再试一次吧。';
      return;
    }
    if (heard) heard.textContent = '听到：' + spoken;
    requestCoach(item, spoken);
  };

  try {
    rec.start();
  } catch (err) {
    finishOutputRec();
    if (heard) heard.textContent = '麦克风启动失败，再试一次吧。';
  }

  clearTimeout(outputMaxTimer);
  outputMaxTimer = setTimeout(() => {
    if (outputState.active) {
      try {
        rec.stop();
      } catch (err) {
        /* ignore */
      }
    }
  }, 10000);
}

function armOutputSilence(rec) {
  clearTimeout(outputSilenceTimer);
  outputSilenceTimer = setTimeout(() => {
    try {
      rec.stop();
    } catch (err) {
      /* ignore */
    }
  }, 1800);
}

function finishOutputRec() {
  clearTimeout(outputSilenceTimer);
  clearTimeout(outputMaxTimer);
  if (outputState.rec) {
    outputState.active = false;
    try {
      outputState.rec.abort();
    } catch (err) {
      /* ignore */
    }
    outputState.rec = null;
  }
  outputState.active = false;
  const box = byId('practice-output');
  const btn = box.querySelector('.output-actions button');
  if (btn) btn.textContent = '开口说一句';
}

function stopOutput(silent) {
  clearTimeout(outputSilenceTimer);
  clearTimeout(outputMaxTimer);
  if (outputState.rec) {
    outputState.active = false;
    try {
      outputState.rec.abort();
    } catch (err) {
      /* ignore */
    }
    outputState.rec = null;
  }
  outputState.active = false;
  if (!silent) {
    const box = byId('practice-output');
    const btn = box.querySelector('.output-actions button');
    if (btn) btn.textContent = '开口说一句';
  }
}

async function requestCoach(item, said) {
  const box = byId('practice-output');
  const result = box.querySelector('.output-result');
  if (!result) return;
  result.className = 'output-result';
  result.textContent = 'AI 教练点评中…';
  try {
    const res = await fetch('/api/coach', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: item.phrase.en,
        said,
        points: (item.phrase.knowledge || []).map((k) => k.title).slice(0, 3),
      }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (learn.queue[learn.qIndex] !== item) return;
    const lines = [];
    if (data.used) lines.push('用上了目标表达，很棒！');
    else lines.push('这次还没用上目标表达，再想想怎么用。');
    if (data.feedback) lines.push(data.feedback);
    if (data.sample) lines.push('参考说法：' + data.sample);
    result.textContent = lines.join('\n');
    result.className = 'output-result ' + (data.used ? 'good' : 'bad');
  } catch (err) {
    if (learn.queue[learn.qIndex] !== item) return;
    result.className = 'output-result bad';
    result.textContent = 'AI 点评暂时不可用（' + err.message + '），可以点「下一句」继续。';
  }
}

const QUIZ_TYPE_NAMES = { grammar: '语法', collocation: '搭配', usage: '用法', listening: '听力', speaking: '口语' };

function collectKnowledgePool() {
  const pool = [];
  allPhrases().forEach(({ phrase }) => {
    (phrase.knowledge || []).forEach((k) => {
      if (k && k.title && k.explain) pool.push(k);
    });
  });
  return pool;
}

function shuffleList(arr) {
  const copy = arr.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

function buildQuiz(phrase) {
  const list = (phrase.knowledge || []).filter((k) => k && k.title && k.explain);
  if (!list.length) return null;
  const correct = list[0];
  const pool = collectKnowledgePool();
  const same = pool.filter((k) => k.type === correct.type && k.explain !== correct.explain && k.title !== correct.title);
  const other = pool.filter((k) => k.type !== correct.type && k.explain !== correct.explain && k.title !== correct.title);
  const distractors = shuffleList(same).concat(shuffleList(other)).slice(0, 2);
  if (distractors.length < 2) return null;
  return { correct, options: shuffleList([correct].concat(distractors)) };
}

function renderQuiz(item) {
  const box = byId('practice-quiz');
  box.innerHTML = '';
  box.hidden = true;
  if (!item.passed || item.kind !== 'learn') return;
  const quiz = buildQuiz(item.phrase);
  if (!quiz) return;
  item.quizAnswered = false;

  const label = document.createElement('div');
  label.className = 'quiz-label';
  label.textContent = '知识点小测';
  const question = document.createElement('div');
  question.className = 'quiz-question';
  question.textContent = '「' + quiz.correct.title + '」（' +
    (QUIZ_TYPE_NAMES[quiz.correct.type] || quiz.correct.type) + '）对应下面哪种解释？';

  const options = document.createElement('div');
  options.className = 'quiz-options';
  const result = document.createElement('div');
  result.className = 'quiz-result';

  quiz.options.forEach((k) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'quiz-option';
    btn.textContent = k.explain;
    btn.addEventListener('click', () => {
      if (item.quizAnswered) return;
      item.quizAnswered = true;
      const right = k === quiz.correct;
      Array.from(options.children).forEach((el, idx) => {
        el.disabled = true;
        const opt = quiz.options[idx];
        if (opt === quiz.correct) el.classList.add('correct');
        else if (opt === k) el.classList.add('wrong');
      });
      result.textContent = right ? '答对了，重难点记得很牢。' : '答错了，已把这句话记入错句本，之后会再遇到。';
      result.className = 'quiz-result ' + (right ? 'good' : 'bad');
      if (!right) {
        const st = learn.progress.phrases[item.phrase.id];
        if (st) {
          st.mistakes = (st.mistakes || 0) + 1;
          saveProgress();
        }
      }
    });
    options.appendChild(btn);
  });

  box.appendChild(label);
  box.appendChild(question);
  box.appendChild(options);
  box.appendChild(result);
  box.hidden = false;
}

function markResult(item, passed, score, spoke) {
  const id = item.phrase.id;
  const st = learn.progress.phrases[id] || { status: 'new', stage: 0, attempts: 0, bestScore: 0 };
  if (spoke) {
    const day = learn.progress.days[todayStr()] || { learned: 0, reviewed: 0 };
    day.spoken = (day.spoken || 0) + 1;
    learn.progress.days[todayStr()] = day;
  }
  st.attempts = (st.attempts || 0) + 1;
  if (typeof score === 'number') st.bestScore = Math.max(st.bestScore || 0, score);
  if ((!st.status || st.status === 'new') && !st.firstSeen) st.firstSeen = todayStr();
  st.lastReview = todayStr();

  if (passed && !item.passed) {
    item.passed = true;
    st.stage = Math.min((st.stage || 0) + 1, SRS_INTERVALS.length);
    st.status = st.stage >= SRS_INTERVALS.length ? 'mastered' : 'learning';
    st.nextReview = addDays(todayStr(), SRS_INTERVALS[Math.min(st.stage - 1, SRS_INTERVALS.length - 1)]);
    const day = learn.progress.days[todayStr()] || { learned: 0, reviewed: 0 };
    if (item.kind === 'learn') {
      day.learned = (day.learned || 0) + 1;
      learn.sessionCounts.learned += 1;
    } else {
      day.reviewed = (day.reviewed || 0) + 1;
      learn.sessionCounts.reviewed += 1;
    }
    learn.progress.days[todayStr()] = day;
  } else if (!passed && !item.passed) {
    st.status = 'learning';
    st.nextReview = addDays(todayStr(), 1);
  }
  if (passed) {
    st.mistakes = 0;
  } else if (!item.passed) {
    st.mistakes = (st.mistakes || 0) + 1;
  }
  learn.progress.phrases[id] = st;
}

function advancePractice() {
  learn.qIndex += 1;
  renderCurrentPhrase();
}

function showPracticeDone() {
  stopEcho(true);
  resetPlayback();
  stopOutput(true);
  if (synth) synth.cancel();
  byId('practice-body').hidden = true;
  byId('practice-done').hidden = false;
  const c = learn.sessionCounts;
  const day = learn.progress.days[todayStr()] || {};
  const todayTotal = todaySpoken(day);
  const streak = computeStreak();
  let cheer = '先开口一句，比完美更重要。';
  if (todayTotal > 0) {
    cheer = streak >= 3
      ? '连续开口，节奏稳住了，明天见。'
      : '今天开口了，明天再来一句就成习惯。';
  }
  byId('practice-summary').textContent =
    '本次新学 ' + c.learned + ' 句，复习 ' + c.reviewed + ' 句。\n' +
    '今日已开口 ' + todayTotal + ' 次，连续 ' + streak + ' 天。\n' + cheer;
}

function closePractice() {
  byId('practice').hidden = true;
  stopEcho(true);
  resetPlayback();
  stopOutput(true);
  if (synth) synth.cancel();
  renderToday();
  renderLibrary();
  renderRoute();
}

/* ---------- knowledge ---------- */

function renderKnowledge(container, phrase) {
  container.innerHTML = '';
  (phrase.knowledge || []).forEach((k) => {
    const row = document.createElement('div');
    row.className = 'knowledge-item';

    if (k.level && Object.prototype.hasOwnProperty.call(LEVEL_LABELS, k.level)) {
      const level = document.createElement('span');
      level.className = 'k-level ' + k.level;
      level.textContent = LEVEL_LABELS[k.level];
      level.title = LEVEL_TIPS[k.level] || '';
      row.appendChild(level);
    }

    const type = document.createElement('span');
    type.className = 'k-type ' + k.type;
    type.textContent = TYPE_LABELS[k.type] || k.type;

    const body = document.createElement('div');
    body.className = 'k-body';
    const title = document.createElement('div');
    title.className = 'k-title';
    title.textContent = k.title;
    const explain = document.createElement('div');
    explain.className = 'k-explain';
    explain.textContent = k.explain;
    body.appendChild(title);
    body.appendChild(explain);
    if (k.example) {
      const exampleRow = document.createElement('div');
      exampleRow.className = 'k-example-row';
      const example = document.createElement('div');
      example.className = 'k-example';
      example.textContent = '例：' + k.example;
      exampleRow.appendChild(example);
      const say = document.createElement('button');
      say.type = 'button';
      say.className = 'dict-say-btn k-say-btn';
      say.textContent = '听';
      say.title = '听例句的标准发音';
      say.setAttribute('aria-label', '听例句 ' + k.example);
      say.addEventListener('click', () => playStandardAudio(k.example, { fallbackRate: 0.85 }));
      exampleRow.appendChild(say);
      body.appendChild(exampleRow);
      if (k.exampleZh) {
        const exampleZh = document.createElement('div');
        exampleZh.className = 'k-example-zh';
        exampleZh.textContent = '译：' + k.exampleZh;
        body.appendChild(exampleZh);
      }
    }
    row.appendChild(type);
    row.appendChild(body);
    container.appendChild(row);
  });
}

/* ---------- library ---------- */

function renderArticleBar() {
  const bar = byId('lib-article-bar');
  if (!bar) return;
  const show = learn.filter === 'custom' && customPhrases.length > 0;
  bar.hidden = !show;
  if (!show) return;
  const select = byId('lib-article');
  const practiceBtn = byId('lib-article-practice');
  const groups = customArticleGroups();
  if (learn.article && !groups.some((g) => g.title === learn.article)) learn.article = '';
  select.innerHTML = '';
  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = '全部内容（' + customPhrases.length + ' 句）';
  select.appendChild(allOpt);
  groups.forEach((group) => {
    const opt = document.createElement('option');
    opt.value = group.title;
    opt.textContent = group.title + '（' + group.phrases.length + ' 句）';
    select.appendChild(opt);
  });
  select.value = learn.article;
  const current = groups.find((g) => g.title === learn.article);
  const viewToggle = byId('lib-view-toggle');
  const renameBtn = byId('lib-article-rename');
  const deleteBtn = byId('lib-article-delete');
  const regenBtn = byId('lib-article-regen');
  const activeCount = current ? current.phrases.filter((p) => !p.skipped).length : 0;
  practiceBtn.hidden = !current || activeCount === 0;
  renameBtn.hidden = !current;
  deleteBtn.hidden = !current;
  if (regenBtn) regenBtn.hidden = !current;
  if (viewToggle) {
    viewToggle.hidden = !current;
    viewToggle.querySelectorAll('[data-view]').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === learn.articleView);
    });
  }
  if (current) {
    practiceBtn.textContent = '连续练习本篇（' + activeCount + ' 句）';
    practiceBtn.title = '按顺序连续练习《' + current.title + '》的 ' + activeCount + ' 句（自动跳过已标记跳过的句子）';
    renameBtn.title = '修改《' + current.title + '》的标题';
    deleteBtn.title = '删除《' + current.title + '》的 ' + current.phrases.length + ' 句';
    if (regenBtn) {
      const busyHere = regenState.busy && regenState.title === current.title;
      regenBtn.disabled = regenState.busy;
      regenBtn.textContent = busyHere ? 'AI 重新生成中…' : '重新生成知识点';
      regenBtn.title = busyHere
        ? 'AI 正在重新提炼《' + current.title + '》的知识点，请稍等'
        : regenState.busy
          ? '正在为另一篇文章重新生成知识点，请稍等'
          : '用 AI 重新提炼《' + current.title + '》的全部核心知识点并分级（句子和练习进度不变）';
    }
  }
}

function renderLibrary() {
  if (!learn.progress || !learn.curriculum) return;
  renderArticleBar();
  renderCoursePanel();
  const list = byId('lib-list');
  const keyword = learn.search.trim().toLowerCase();

  if (learn.filter === 'custom' && learn.article && learn.articleView === 'sentences') {
    renderSentenceView(list, keyword);
    return;
  }

  const items = allPhrases({ includeSkipped: true }).filter(({ phrase, stage, unit }) => {
    if (learn.filter === 'custom') {
      if (stage.kind !== 'custom') return false;
      if (learn.article && customArticleTitle(phrase) !== learn.article) return false;
    } else if (learn.filter === 'daily' || learn.filter === 'workplace') {
      if (stage.kind !== learn.filter) return false;
    } else if (learn.filter !== 'all' && statusOf(phrase.id) !== learn.filter) {
      return false;
    }
    if (!keyword) return true;
    const hay = [phrase.en, phrase.zh, phrase.scene, phrase.source, phrase.articleTitle, unit.title, stage.title]
      .concat((phrase.knowledge || []).flatMap((k) => [k.title, k.explain, k.example, k.exampleZh]))
      .join(' ')
      .toLowerCase();
    return hay.indexOf(keyword) !== -1;
  });

  list.innerHTML = '';
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'list-empty';
    empty.textContent = '没有匹配的句子';
    list.appendChild(empty);
    return;
  }
  items.forEach((entry) => list.appendChild(buildLibItem(entry)));
}

function buildLibItem({ phrase, stage, unit }) {
  const status = statusOf(phrase.id);
  const isCustom = stage.kind === 'custom';
  const item = document.createElement('div');
  item.className = 'lib-item';

  const head = document.createElement('div');
  head.className = 'lib-head';
  const left = document.createElement('div');
  const en = document.createElement('div');
  en.className = 'lib-en';
  en.textContent = phrase.en;
  left.appendChild(en);
  if (phrase.zh) {
    const zh = document.createElement('div');
    zh.className = 'lib-zh';
    zh.textContent = phrase.zh;
    left.appendChild(zh);
  }

  const badges = document.createElement('div');
  badges.className = 'lib-badges';
  if (isCustom) {
    const imported = document.createElement('span');
    imported.className = 'badge custom';
    imported.textContent = '导入';
    badges.appendChild(imported);
  }
  if (phrase.skipped) {
    const skippedBadge = document.createElement('span');
    skippedBadge.className = 'badge skipped';
    skippedBadge.textContent = '已跳过';
    badges.appendChild(skippedBadge);
  }
  const badge = document.createElement('span');
  badge.className = 'badge' + (status === 'learning' ? ' learning' : status === 'mastered' ? ' mastered' : '');
  badge.textContent = status === 'learning' ? '学习中' : status === 'mastered' ? '已掌握' : '未学';
  badges.appendChild(badge);
  head.appendChild(left);
  head.appendChild(badges);
  item.appendChild(head);

  const meta = document.createElement('div');
  meta.className = 'lib-meta';
  const metaParts = isCustom
    ? ['我的导入', unit.title]
    : [stage.title, unit.title];
  if (phrase.scene) metaParts.push(phrase.scene);
  meta.textContent = metaParts.join(' · ');
  item.appendChild(meta);

  const detail = document.createElement('div');
  detail.className = 'lib-detail';
  detail.hidden = true;
  renderKnowledge(detail, phrase);

  const actions = document.createElement('div');
  actions.className = 'lib-actions';
  const playBtn = document.createElement('button');
  playBtn.type = 'button';
  playBtn.className = 'ghost-btn';
  playBtn.textContent = '听示范';
  playBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    speakText(phrase.en);
  });
  const tail = phrasePracticeScope(phrase.id);
  const practiceBtn = document.createElement('button');
  practiceBtn.type = 'button';
  practiceBtn.className = 'ghost-btn';
  if (phrase.skipped) {
    practiceBtn.textContent = '已跳过';
    practiceBtn.disabled = true;
    practiceBtn.title = '已跳过练习，可在「导入语句」视图点「恢复」';
  } else {
    practiceBtn.textContent = tail.length > 1 ? '从这里开始练（' + tail.length + ' 句）' : '跟读练习';
    practiceBtn.title = tail.length > 1 ? '从本句起按顺序连续练习，不想练的句子可点「跳过本句」' : '跟读练习本句';
  }
  practiceBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    startPhrasePractice(phrase.id);
  });
  actions.appendChild(playBtn);
  actions.appendChild(practiceBtn);
  if (isCustom) {
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'ghost-btn';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openEditPhrase(phrase.id);
    });
    actions.appendChild(editBtn);
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'ghost-btn';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteCustomPhrase(phrase.id);
    });
    actions.appendChild(delBtn);
  }
  detail.appendChild(actions);
  item.appendChild(detail);

  head.addEventListener('click', () => {
    detail.hidden = !detail.hidden;
  });
  meta.addEventListener('click', () => {
    detail.hidden = !detail.hidden;
  });
  return item;
}

/* ---------- imported sentence view ---------- */

function renderSentenceView(list, keyword) {
  list.innerHTML = '';
  const group = customArticleGroups().find((g) => g.title === learn.article);
  if (!group) {
    const empty = document.createElement('p');
    empty.className = 'list-empty';
    empty.textContent = '没有匹配的句子';
    list.appendChild(empty);
    return;
  }

  const phrases = group.phrases;
  const activeCount = phrases.filter((p) => !p.skipped).length;
  const skipCount = phrases.length - activeCount;
  const summary = document.createElement('div');
  summary.className = 'article-summary';
  const text = document.createElement('span');
  text.textContent = '《' + group.title + '》共 ' + phrases.length + ' 句，将练 ' + activeCount + ' 句' +
    (skipCount ? '，已跳过 ' + skipCount + ' 句（点「恢复」可重新加入）' : '。');
  summary.appendChild(text);
  if (activeCount > 0) {
    const startAll = document.createElement('button');
    startAll.type = 'button';
    startAll.className = 'primary-btn small';
    startAll.textContent = '从第一句开始练（' + activeCount + ' 句）';
    startAll.addEventListener('click', () => startArticlePractice(group.title));
    summary.appendChild(startAll);
  }
  list.appendChild(summary);

  let shown = 0;
  phrases.forEach((phrase, idx) => {
    const hay = [phrase.en, phrase.zh, phrase.scene, phrase.source, phrase.articleTitle]
      .concat((phrase.knowledge || []).flatMap((k) => [k.title, k.explain, k.example, k.exampleZh]))
      .join(' ')
      .toLowerCase();
    if (keyword && hay.indexOf(keyword) === -1) return;
    shown += 1;
    list.appendChild(buildSentenceCard(phrase, idx, group.title));
  });
  if (!shown) {
    const empty = document.createElement('p');
    empty.className = 'list-empty';
    empty.textContent = '没有匹配的句子';
    list.appendChild(empty);
  }
}

function buildSentenceCard(phrase, index, articleTitle) {
  const status = statusOf(phrase.id);
  const statusText = status === 'learning' ? '学习中' : status === 'mastered' ? '已掌握' : '未学';
  const item = document.createElement('div');
  item.className = 'lib-item article-sentence-card' + (phrase.skipped ? ' skipped' : '');

  const head = document.createElement('div');
  head.className = 'lib-head';
  const left = document.createElement('div');
  left.className = 'article-sentence-left';
  const num = document.createElement('span');
  num.className = 'article-num';
  num.textContent = String(index + 1).padStart(2, '0');
  const texts = document.createElement('div');
  const en = document.createElement('div');
  en.className = 'lib-en';
  en.textContent = phrase.en;
  texts.appendChild(en);
  if (phrase.zh) {
    const zh = document.createElement('div');
    zh.className = 'lib-zh';
    zh.textContent = phrase.zh;
    texts.appendChild(zh);
  }
  left.appendChild(num);
  left.appendChild(texts);

  const badges = document.createElement('div');
  badges.className = 'lib-badges';
  const imported = document.createElement('span');
  imported.className = 'badge custom';
  imported.textContent = '导入';
  badges.appendChild(imported);
  if (phrase.skipped) {
    const skippedBadge = document.createElement('span');
    skippedBadge.className = 'badge skipped';
    skippedBadge.textContent = '已跳过';
    badges.appendChild(skippedBadge);
  }
  const badge = document.createElement('span');
  badge.className = 'badge' + (status === 'learning' ? ' learning' : status === 'mastered' ? ' mastered' : '');
  badge.textContent = statusText;
  badges.appendChild(badge);
  head.appendChild(left);
  head.appendChild(badges);
  item.appendChild(head);

  const meta = document.createElement('div');
  meta.className = 'lib-meta';
  const metaParts = ['我的导入', articleTitle];
  if (phrase.scene) metaParts.push(phrase.scene);
  meta.textContent = metaParts.join(' · ');
  item.appendChild(meta);

  const actions = document.createElement('div');
  actions.className = 'lib-actions';
  const tail = phrasePracticeScope(phrase.id);
  const startBtn = document.createElement('button');
  startBtn.type = 'button';
  startBtn.className = 'ghost-btn small';
  if (phrase.skipped) {
    startBtn.textContent = '已跳过';
    startBtn.disabled = true;
    startBtn.title = '点「恢复」后可从这句开始练';
  } else {
    startBtn.textContent = tail.length > 1 ? '从这句开始练（' + tail.length + ' 句）' : '从这句开始练';
    startBtn.title = '从本句起按顺序连续练习，不想练的句子可点「跳过本句」';
    startBtn.addEventListener('click', () => startPhrasePractice(phrase.id));
  }
  actions.appendChild(startBtn);

  const playBtn = document.createElement('button');
  playBtn.type = 'button';
  playBtn.className = 'ghost-btn small';
  playBtn.textContent = '听示范';
  playBtn.addEventListener('click', () => speakText(phrase.en));
  actions.appendChild(playBtn);

  const skipBtn = document.createElement('button');
  skipBtn.type = 'button';
  skipBtn.className = 'ghost-btn small';
  skipBtn.textContent = phrase.skipped ? '恢复' : '跳过本句';
  skipBtn.title = phrase.skipped ? '恢复这句话，重新加入练习' : '跳过这句话，不删除卡片，可随时恢复';
  skipBtn.addEventListener('click', () => togglePhraseSkipped(phrase.id));
  actions.appendChild(skipBtn);

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'ghost-btn small';
  editBtn.textContent = '编辑';
  editBtn.addEventListener('click', () => openEditPhrase(phrase.id));
  actions.appendChild(editBtn);

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'ghost-btn small';
  delBtn.textContent = '删除';
  delBtn.addEventListener('click', () => deleteCustomPhrase(phrase.id));
  actions.appendChild(delBtn);

  item.appendChild(actions);
  return item;
}

async function togglePhraseSkipped(id) {
  const phrase = customPhrases.find((p) => p.id === id);
  if (!phrase) return;
  const wasSkipped = !!phrase.skipped;
  if (wasSkipped) delete phrase.skipped;
  else phrase.skipped = true;
  try {
    await saveCustom();
  } catch (err) {
    if (wasSkipped) phrase.skipped = true;
    else delete phrase.skipped;
    toast('保存失败：' + err.message);
    return;
  }
  renderLibrary();
  renderToday();
  renderRoute();
}

/* ---------- document import ---------- */

const MAX_IMPORT_SENTENCES = 20;
const ANALYZE_BATCH = 8;

function openImport() {
  importState.fileName = '';
  importState.fileText = '';
  importState.articleTitle = '';
  importState.sentences = [];
  importState.selected = 0;
  importState.mode = 'ai';
  byId('import-step1').hidden = false;
  byId('import-step2').hidden = true;
  byId('import-filename').textContent = '';
  byId('import-paste').value = '';
  byId('import-title').value = '';
  byId('import-article-name').textContent = '';
  const titleList = byId('import-title-list');
  if (titleList) {
    titleList.innerHTML = '';
    customArticleGroups().forEach((group) => {
      if (group.title === '未命名文章') return;
      const opt = document.createElement('option');
      opt.value = group.title;
      opt.label = group.phrases.length + ' 句';
      titleList.appendChild(opt);
    });
  }
  byId('import-msg').textContent = '';
  byId('import-msg').className = 'import-msg';
  byId('import-msg2').textContent = '';
  byId('import-msg2').className = 'import-msg';
  byId('import-file').value = '';
  byId('import-use-ai').checked = true;
  byId('import-generate').disabled = false;
  byId('import-extract').disabled = false;
  updateGenerateButton();
  applyImportMode();
  byId('import').hidden = false;
}

function closeImport() {
  if (importState.busy) return;
  byId('import').hidden = true;
}

function setImportMsg(id, text, isError) {
  const el = byId(id);
  el.textContent = text;
  el.className = 'import-msg' + (isError ? ' error' : '');
}

async function importReadFile(file) {
  const name = file.name.toLowerCase();
  if (name.endsWith('.ppt')) {
    throw new Error('旧版 .ppt 文件不能直接读取，请在 PowerPoint / WPS / Keynote 里「另存为」.pptx，或导出为 PDF 后再导入。');
  }
  if (name.endsWith('.pptx')) return importReadPptx(file);
  if (name.endsWith('.pdf')) return importReadPdf(file);
  if (name.endsWith('.docx')) return importReadDocx(file);
  return importReadPlain(file);
}

async function importReadPlain(file) {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (err) {
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch (err2) {
      return new TextDecoder().decode(buf);
    }
  }
}

async function importReadPdf(file) {
  const pdfjs = window.pdfjsLib;
  if (!pdfjs) throw new Error('PDF 解析库未加载，请刷新页面重试');
  pdfjs.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.min.js';
  const buf = await file.arrayBuffer();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
  let out = '';
  try {
    for (let p = 1; p <= doc.numPages; p += 1) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      content.items.forEach((it) => {
        if (!it.str) return;
        out += it.str;
        out += it.hasEOL ? '\n' : ' ';
      });
      out += '\n';
    }
  } finally {
    try {
      await doc.destroy();
    } catch (err) {
      /* ignore */
    }
  }
  return out;
}

async function importReadDocx(file) {
  const res = await fetch('/api/import-docx', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: await file.arrayBuffer(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'HTTP ' + res.status);
  return data.text || '';
}

async function importReadPptx(file) {
  const res = await fetch('/api/import-pptx', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: await file.arrayBuffer(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'HTTP ' + res.status);
  return data.text || '';
}

function applyImportMode() {
  const mode = importState.mode === 'pick' ? 'pick' : 'ai';
  Array.from(document.querySelectorAll('input[name="import-mode"]')).forEach((radio) => {
    radio.checked = radio.value === mode;
  });
  const btn = byId('import-extract');
  if (!importState.busy) {
    btn.textContent = mode === 'ai' ? 'AI 生成知识点和语句练习' : '提取句子';
  }
  const tip = byId('import-mode-tip');
  if (tip) {
    tip.textContent = mode === 'ai'
      ? 'AI 会通读整份内容：像艾力老师一样提炼准确的知识点，像孙志立老师一样给出听力和口语点拨，并自动生成配套的语句练习。'
      : '只把内容拆成句子，不调用 AI；下一步由你勾选要学的句子。';
  }
}

function setImportBusy(busy) {
  importState.busy = busy;
  byId('import-extract').disabled = busy;
  byId('import-generate').disabled = busy;
  byId('import-back').disabled = busy;
  if (!busy) applyImportMode();
}

function readImportInput() {
  const title = normalizeArticleTitle(byId('import-title').value);
  if (!title) {
    setImportMsg('import-msg', '请先给这份内容起个标题（例如：Unit 3 旅游英语课件）。', true);
    byId('import-title').focus();
    return null;
  }
  byId('import-title').value = title;
  const pasted = byId('import-paste').value.trim();
  if (pasted) return { title, text: pasted, source: '粘贴文本' };
  if (importState.fileText && importState.fileText.trim()) {
    return { title, text: importState.fileText, source: importState.fileName || '导入文件' };
  }
  setImportMsg(
    'import-msg',
    importState.fileName
      ? '文件内容还没有读取成功，请换一个文件，或把文字粘贴到上面的输入框里。'
      : '请先选择文件（文章 / 课件 / 教学 PPT）或粘贴英文内容。',
    true
  );
  return null;
}

function upsertCourse(entry) {
  const title = normalizeArticleTitle(entry && entry.title);
  if (!title) return;
  const idx = customCourses.findIndex((c) => normalizeArticleTitle(c && c.title) === title);
  if (idx < 0) {
    customCourses.push({
      title,
      overview: entry.overview || '',
      knowledgePoints: Array.isArray(entry.knowledgePoints) ? entry.knowledgePoints : [],
      source: entry.source || '',
      createdAt: entry.createdAt || new Date().toISOString(),
    });
    return;
  }
  const prev = customCourses[idx] || {};
  const merged = [];
  const seen = new Set();
  const incoming = Array.isArray(entry.knowledgePoints) ? entry.knowledgePoints : [];
  const existing = Array.isArray(prev.knowledgePoints) ? prev.knowledgePoints : [];
  incoming.concat(existing).forEach((k) => {
    if (!k || !k.title || !k.explain) return;
    const key = normalizeSentenceKey(k.title) + '|' + String(k.explain);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(k);
  });
  customCourses[idx] = Object.assign({}, prev, entry, {
    title,
    overview: entry.overview || prev.overview || '',
    knowledgePoints: merged,
  });
}

function replaceCourse(entry) {
  const title = normalizeArticleTitle(entry && entry.title);
  if (!title) return;
  const idx = customCourses.findIndex((c) => normalizeArticleTitle(c && c.title) === title);
  const prev = idx >= 0 ? customCourses[idx] || {} : null;
  const next = {
    title,
    overview: entry.overview || '',
    knowledgePoints: Array.isArray(entry.knowledgePoints) ? entry.knowledgePoints : [],
    source: entry.source || (prev && prev.source) || '',
    createdAt: (prev && prev.createdAt) || entry.createdAt || new Date().toISOString(),
  };
  if (idx >= 0) customCourses[idx] = Object.assign({}, prev, next);
  else customCourses.push(next);
}

function currentCourse() {
  if (learn.filter !== 'custom' || !learn.article) return null;
  return customCourses.find((c) => c && normalizeArticleTitle(c.title) === learn.article) || null;
}

function renderCoursePanel() {
  const box = byId('lib-course');
  if (!box) return;
  if (learn.filter === 'custom' && learn.article && learn.articleView === 'sentences') {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  const course = currentCourse();
  const overview = course && typeof course.overview === 'string' ? course.overview.trim() : '';
  const points = course && Array.isArray(course.knowledgePoints)
    ? course.knowledgePoints.filter((k) => k && k.title && k.explain)
    : [];
  if (!course || (!overview && !points.length)) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.innerHTML = '';
  box.hidden = false;
  const head = document.createElement('div');
  head.className = 'lib-course-head';
  const title = document.createElement('span');
  title.className = 'lib-course-title';
  title.textContent = '本课知识点 · 《' + normalizeArticleTitle(course.title) + '》';
  const tag = document.createElement('span');
  tag.className = 'lib-course-tag';
  tag.textContent = 'AI 备课：艾力式严谨知识点 + 孙志立式听说点拨';
  head.appendChild(title);
  head.appendChild(tag);
  box.appendChild(head);
  if (overview) {
    const p = document.createElement('p');
    p.className = 'lib-course-overview';
    p.textContent = overview;
    box.appendChild(p);
  }
  if (points.length) {
    const sorted = points.slice().sort((a, b) => knowledgeLevelRank(a) - knowledgeLevelRank(b));
    const counts = { must: 0, key: 0, extra: 0 };
    let ungraded = 0;
    points.forEach((k) => {
      if (k.level && Object.prototype.hasOwnProperty.call(counts, k.level)) counts[k.level] += 1;
      else ungraded += 1;
    });
    const leveled = counts.must + counts.key + counts.extra;
    let subText = '核心知识点（' + points.length + ' 条）';
    if (leveled) {
      const parts = [];
      if (counts.must) parts.push('必会 ' + counts.must);
      if (counts.key) parts.push('重点 ' + counts.key);
      if (counts.extra) parts.push('拓展 ' + counts.extra);
      if (ungraded) parts.push('未分级 ' + ungraded);
      subText = '核心知识点（共 ' + points.length + ' 条：' + parts.join(' · ') + '）';
    }
    const sub = document.createElement('div');
    sub.className = 'lib-course-sub';
    sub.textContent = subText;
    box.appendChild(sub);
    const list = document.createElement('div');
    list.className = 'lib-course-list';
    box.appendChild(list);
    renderKnowledge(list, { knowledge: sorted });
  }
}

function splitSentences(text) {
  const cleaned = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ');
  const paragraphs = cleaned
    .split(/\n\s*\n+/)
    .map((p) => p.replace(/\n/g, ' ').replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);

  const results = [];
  const seen = new Set();
  paragraphs.forEach((para) => {
    const guarded = para
      .replace(/\b(Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|a\.m|p\.m|No|Fig|Inc|Ltd)\./gi, (m) => m.replace(/\./g, '\u0001'))
      .replace(/(\d)\.(\d)/g, '$1\u0002$2');
    const parts = guarded.split(/(?<=[.!?]["')\]]*)\s+(?=[A-Z0-9"'(])/);
    parts.forEach((piece) => {
      const s = piece
        .replace(/\u0001/g, '.')
        .replace(/\u0002/g, '.')
        .replace(/^[-•*·–—]+\s*/, '')
        .replace(/^\d+[.)]\s+/, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!s) return;
      const words = s.split(/\s+/).filter(Boolean);
      if (words.length < 3 || words.length > 60) return;
      if (!/[A-Za-z]{2}/.test(s)) return;
      const key = s.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      results.push(s);
    });
  });
  return results.slice(0, 300);
}

async function handleGenerateCourse() {
  if (importState.busy) return;
  const input = readImportInput();
  if (!input) return;
  importState.articleTitle = input.title;
  setImportBusy(true);
  byId('import-extract').textContent = 'AI 生成中，请稍等…';
  setImportMsg('import-msg', 'AI 正在通读内容、提炼知识点并编写语句练习…（约 20–60 秒，请稍等）');
  try {
    const res = await fetch('/api/generate-course', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: input.title, text: input.text.slice(0, 120000), source: input.source }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data.code === 'NO_API_KEY'
        ? '服务器没有配置 API Key，无法调用 AI 生成内容'
        : data.message || 'HTTP ' + res.status;
      throw new Error(msg);
    }
    const sentences = Array.isArray(data.sentences) ? data.sentences : [];
    if (!sentences.length) throw new Error('AI 没有生成可用的语句练习，请重试一次。');
    const stamp = Date.now().toString(36);
    const existing = new Set(customPhrases.map((p) => normalizeSentenceKey(p.en)));
    const fresh = [];
    let skipped = 0;
    sentences.forEach((it) => {
      const en = String((it && it.en) || '').trim();
      if (!en) return;
      const key = normalizeSentenceKey(en);
      if (existing.has(key)) {
        skipped += 1;
        return;
      }
      existing.add(key);
      fresh.push({
        id: 'c' + stamp + '-' + fresh.length,
        en,
        zh: String((it && it.zh) || '').trim(),
        scene: String((it && it.scene) || '').trim(),
        knowledge: it && Array.isArray(it.knowledge) ? it.knowledge : [],
        source: input.source,
        articleTitle: input.title,
        createdAt: new Date().toISOString(),
      });
    });
    if (!fresh.length) {
      setImportMsg('import-msg', 'AI 生成的语句都已经导入过了，没有新增练习卡片。可以换个标题或换一份内容再试。', true);
      return;
    }
    const phraseBackup = customPhrases.slice();
    const courseBackup = customCourses.slice();
    fresh.forEach((p) => customPhrases.push(p));
    const overview = String(data.overview || '').trim();
    const knowledgePoints = Array.isArray(data.knowledgePoints) ? data.knowledgePoints : [];
    upsertCourse({
      title: input.title,
      overview,
      knowledgePoints,
      source: input.source,
      createdAt: new Date().toISOString(),
    });
    try {
      await saveCustom();
    } catch (err) {
      customPhrases = phraseBackup;
      customCourses = courseBackup;
      throw err;
    }
    setImportBusy(false);
    byId('import').hidden = true;
    showTab('library');
    learn.filter = 'custom';
    learn.article = input.title;
    Array.from(byId('lib-filters').children).forEach((c) => c.classList.toggle('active', c.dataset.filter === 'custom'));
    renderLibrary();
    const pointCount = (currentCourse() && currentCourse().knowledgePoints ? currentCourse().knowledgePoints.length : knowledgePoints.length);
    toast(
      'AI 已为《' + input.title + '》生成 ' + fresh.length + ' 句语句练习和 ' + pointCount + ' 个知识点' +
      (skipped ? '，跳过 ' + skipped + ' 句已导入过的' : '') + '，可点「连续练习本篇」'
    );
  } catch (err) {
    setImportMsg('import-msg', '生成失败：' + err.message, true);
  } finally {
    setImportBusy(false);
  }
}

function handleExtract() {
  if (importState.mode === 'ai') {
    handleGenerateCourse();
    return;
  }
  const input = readImportInput();
  if (!input) return;
  importState.articleTitle = input.title;
  importState.fileName = input.source;
  const sentences = splitSentences(input.text.slice(0, 300000));
  if (!sentences.length) {
    setImportMsg('import-msg', '没有提取到合适的英文句子。换一个文档，或检查内容是否为英文。', true);
    return;
  }
  importState.sentences = sentences;
  byId('import-article-name').textContent = input.title;
  setImportMsg('import-msg', '');
  renderImportList();
  byId('import-step1').hidden = true;
  byId('import-step2').hidden = false;
}

function normalizeSentenceKey(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function renderImportList() {
  const list = byId('import-list');
  list.innerHTML = '';
  const existing = new Set(customPhrases.map((p) => normalizeSentenceKey(p.en)));
  let checked = 0;
  importState.sentences.forEach((s, idx) => {
    const dup = existing.has(normalizeSentenceKey(s));
    const row = document.createElement('label');
    row.className = 'import-item' + (dup ? ' is-dup' : '');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.dataset.idx = String(idx);
    if (dup) cb.disabled = true;
    if (!dup && checked < MAX_IMPORT_SENTENCES) {
      cb.checked = true;
      checked += 1;
    }
    const text = document.createElement('span');
    text.textContent = s;
    const meta = document.createElement('span');
    meta.className = 'imp-meta';
    meta.textContent = dup ? '已导入' : s.split(/\s+/).length + '词';
    row.appendChild(cb);
    row.appendChild(text);
    row.appendChild(meta);
    cb.addEventListener('change', onImportCheck);
    list.appendChild(row);
  });
  byId('import-total').textContent = String(importState.sentences.length);
  importState.selected = checked;
  updateGenerateButton();
}

function onImportCheck(e) {
  const boxes = Array.from(byId('import-list').querySelectorAll('input[type=checkbox]'));
  const count = boxes.filter((b) => b.checked).length;
  if (count > MAX_IMPORT_SENTENCES) {
    e.target.checked = false;
    toast('每次最多选择 ' + MAX_IMPORT_SENTENCES + ' 句');
    return;
  }
  importState.selected = count;
  updateGenerateButton();
}

function updateGenerateButton() {
  byId('import-generate').textContent = '生成学习卡片（' + importState.selected + '）';
}

function collectSelected() {
  const boxes = Array.from(byId('import-list').querySelectorAll('input[type=checkbox]'));
  return boxes.filter((b) => b.checked).map((b) => importState.sentences[Number(b.dataset.idx)]);
}

async function handleGenerate() {
  if (importState.busy) return;
  const selected = collectSelected();
  if (!selected.length) {
    const boxes = Array.from(byId('import-list').querySelectorAll('input[type=checkbox]'));
    const allDup = boxes.length > 0 && boxes.every((b) => b.disabled);
    setImportMsg('import-msg2', allDup ? '这些句子都已经导入过了，没有新增卡片。' : '先勾选要生成的句子。', true);
    return;
  }
  const useAi = byId('import-use-ai').checked;
  importState.busy = true;
  byId('import-generate').disabled = true;
  byId('import-back').disabled = true;
  setImportMsg('import-msg2', useAi ? 'AI 正在生成翻译和知识点…' : '正在保存…');

  try {
    let items;
    if (useAi) {
      items = await analyzeSentences(selected);
    } else {
      items = selected.map((en) => ({ en, zh: '', scene: '', knowledge: [] }));
    }
    const stamp = Date.now().toString(36);
    const source = importState.fileName || '粘贴文本';
    const articleTitle = normalizeArticleTitle(importState.articleTitle) || normalizeArticleTitle(byId('import-title').value) || '未命名文章';
    const existing = new Set(customPhrases.map((p) => normalizeSentenceKey(p.en)));
    const phraseBackup = customPhrases.slice();
    let added = 0;
    let skipped = 0;
    items.forEach((it, i) => {
      const en = String((it && it.en) || selected[i] || '').trim();
      if (!en) return;
      const key = normalizeSentenceKey(en);
      if (existing.has(key)) {
        skipped += 1;
        return;
      }
      existing.add(key);
      customPhrases.push({
        id: 'c' + stamp + '-' + i,
        en,
        zh: String((it && it.zh) || '').trim(),
        scene: String((it && it.scene) || '').trim(),
        knowledge: it && Array.isArray(it.knowledge) ? it.knowledge : [],
        source,
        articleTitle,
        createdAt: new Date().toISOString(),
      });
      added += 1;
    });
    if (!added) {
      setImportMsg('import-msg2', skipped ? '选中的句子都已经导入过了，没有新增卡片。' : '没有可导入的句子。', true);
      return;
    }
    try {
      await saveCustom();
    } catch (err) {
      customPhrases = phraseBackup;
      throw err;
    }
    importState.busy = false;
    byId('import').hidden = true;
    showTab('library');
    learn.filter = 'custom';
    learn.article = articleTitle;
    Array.from(byId('lib-filters').children).forEach((c) => c.classList.toggle('active', c.dataset.filter === 'custom'));
    renderLibrary();
    toast('已导入 ' + added + ' 句到《' + articleTitle + '》' + (skipped ? '，跳过 ' + skipped + ' 句已导入过的' : '') + '，可点「连续练习本篇」');
  } catch (err) {
    setImportMsg('import-msg2', '生成失败：' + err.message, true);
  } finally {
    importState.busy = false;
    byId('import-generate').disabled = false;
    byId('import-back').disabled = false;
  }
}

async function analyzeSentences(sentences) {
  const out = [];
  const total = sentences.length;
  for (let i = 0; i < total; i += ANALYZE_BATCH) {
    const chunk = sentences.slice(i, i + ANALYZE_BATCH);
    setImportMsg('import-msg2', 'AI 生成中… ' + Math.min(i + chunk.length, total) + ' / ' + total);
    const res = await fetch('/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sentences: chunk.map((en) => ({ en })) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data.code === 'NO_API_KEY'
        ? '服务器没有配置 API Key，无法生成知识点'
        : data.message || 'HTTP ' + res.status;
      throw new Error(msg);
    }
    const items = Array.isArray(data.items) ? data.items : [];
    for (let k = 0; k < chunk.length; k += 1) {
      const it = items[k];
      if (it && it.en) out.push(it);
      else out.push({ en: chunk[k], zh: '', scene: '', knowledge: [] });
    }
  }
  return out;
}

let editingPhraseId = null;

function setEditMsg(text, isError) {
  const el = byId('edit-msg');
  el.textContent = text || '';
  el.className = 'import-msg' + (isError ? ' error' : '');
}

function openEditPhrase(id) {
  const phrase = customPhrases.find((p) => p.id === id);
  if (!phrase) return;
  editingPhraseId = id;
  byId('edit-en').value = phrase.en || '';
  byId('edit-zh').value = phrase.zh || '';
  byId('edit-scene').value = phrase.scene || '';
  setEditMsg('');
  byId('edit').hidden = false;
  byId('edit-zh').focus();
}

function closeEditPhrase() {
  editingPhraseId = null;
  byId('edit').hidden = true;
  setEditMsg('');
}

async function saveEditPhrase() {
  if (!editingPhraseId) return;
  const phrase = customPhrases.find((p) => p.id === editingPhraseId);
  if (!phrase) {
    closeEditPhrase();
    return;
  }
  const en = byId('edit-en').value.replace(/\s+/g, ' ').trim();
  const zh = byId('edit-zh').value.trim();
  const scene = byId('edit-scene').value.trim();
  if (!en) {
    setEditMsg('英文句子不能为空。', true);
    return;
  }
  const key = normalizeSentenceKey(en);
  if (customPhrases.some((p) => p.id !== phrase.id && normalizeSentenceKey(p.en) === key)) {
    setEditMsg('已经有一张相同的英文卡片了，请直接修改那一张。', true);
    return;
  }
  const btn = byId('edit-save');
  btn.disabled = true;
  try {
    phrase.en = en;
    phrase.zh = zh;
    phrase.scene = scene;
    await saveCustom();
    closeEditPhrase();
    renderToday();
    renderLibrary();
    toast('卡片已更新');
  } catch (err) {
    setEditMsg('保存失败：' + err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function deleteCustomPhrase(id) {
  const ok = window.confirm('删除这张导入的学习卡片？练习记录也会一并清除。');
  if (!ok) return;
  const target = customPhrases.find((p) => p.id === id);
  const title = target ? customArticleTitle(target) : '';
  const backup = customPhrases;
  const courseBackup = customCourses;
  customPhrases = customPhrases.filter((p) => p.id !== id);
  if (title && title !== '未命名文章' && !customPhrases.some((p) => customArticleTitle(p) === title)) {
    customCourses = customCourses.filter((c) => !(c && normalizeArticleTitle(c.title) === title));
  }
  try {
    await saveCustom();
  } catch (err) {
    customPhrases = backup;
    customCourses = courseBackup;
    toast('删除失败：' + err.message);
    return;
  }
  if (learn.progress && learn.progress.phrases[id]) {
    delete learn.progress.phrases[id];
    saveProgress();
    renderToday();
  }
  renderLibrary();
  toast('已删除');
}

async function deleteArticle(title) {
  const key = normalizeArticleTitle(title);
  const targets = customPhrases.filter((p) => customArticleTitle(p) === key);
  if (!targets.length) return;
  const label = '《' + key + '》的 ' + targets.length + ' 张学习卡片';
  const ok = window.confirm('删除' + label + '？这些句子的练习记录也会一并清除，删除后无法恢复。');
  if (!ok) return;
  const ids = new Set(targets.map((p) => p.id));
  const backup = customPhrases;
  const courseBackup = customCourses;
  customPhrases = customPhrases.filter((p) => !ids.has(p.id));
  customCourses = customCourses.filter((c) => !(c && normalizeArticleTitle(c.title) === key));
  try {
    await saveCustom();
  } catch (err) {
    customPhrases = backup;
    customCourses = courseBackup;
    toast('删除失败：' + err.message);
    return;
  }
  let cleared = false;
  if (learn.progress && learn.progress.phrases) {
    ids.forEach((id) => {
      if (learn.progress.phrases[id]) {
        delete learn.progress.phrases[id];
        cleared = true;
      }
    });
  }
  if (cleared) saveProgress();
  learn.article = '';
  renderToday();
  renderLibrary();
  toast('已删除' + label);
}

const regenState = { busy: false, title: '' };

function knowledgeLevelCounts(points) {
  const counts = { must: 0, key: 0, extra: 0 };
  let ungraded = 0;
  (points || []).forEach((k) => {
    if (k && k.level && Object.prototype.hasOwnProperty.call(counts, k.level)) counts[k.level] += 1;
    else ungraded += 1;
  });
  return { counts, ungraded };
}

async function regenerateArticleKnowledge(title) {
  if (regenState.busy) return;
  const key = normalizeArticleTitle(title);
  const group = customArticleGroups().find((g) => g.title === key);
  const targets = group ? group.phrases : [];
  if (!targets.length) return;
  const ok = window.confirm(
    '用 AI 重新为《' + key + '》生成知识点？\n\n' +
    'AI 会重新通读这 ' + targets.length + ' 句，提炼全部核心知识点（按必会 / 重点 / 拓展分级），并更新每句的知识点卡片。\n' +
    '原有的英文句子、中文翻译、场景和练习进度都不会变；旧的知识点会被新结果替换。'
  );
  if (!ok) return;
  regenState.busy = true;
  regenState.title = key;
  renderArticleBar();
  try {
    const res = await fetch('/api/regenerate-knowledge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: key,
        sentences: targets.map((p) => ({ en: p.en, zh: p.zh || '', scene: p.scene || '' })),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data.code === 'NO_API_KEY'
        ? '服务器没有配置 API Key，无法调用 AI 重新生成知识点'
        : data.message || 'HTTP ' + res.status;
      throw new Error(msg);
    }
    const knowledgePoints = Array.isArray(data.knowledgePoints)
      ? data.knowledgePoints.filter((k) => k && k.title && k.explain)
      : [];
    if (!knowledgePoints.length) throw new Error('AI 没有返回可用的知识点，请重试一次。');
    const returnedByKey = new Map();
    (Array.isArray(data.sentences) ? data.sentences : []).forEach((s) => {
      if (s && typeof s.en === 'string' && Array.isArray(s.knowledge)) {
        returnedByKey.set(normalizeSentenceKey(s.en), s.knowledge);
      }
    });
    const previousKnowledge = targets.map((p) => ({
      phrase: p,
      had: Object.prototype.hasOwnProperty.call(p, 'knowledge'),
      knowledge: p.knowledge,
    }));
    const courseBackup = customCourses.slice();
    let updatedSentences = 0;
    let keptSentences = 0;
    targets.forEach((p) => {
      const fresh = returnedByKey.get(normalizeSentenceKey(p.en));
      if (Array.isArray(fresh) && fresh.length) {
        p.knowledge = fresh;
        updatedSentences += 1;
      } else {
        keptSentences += 1;
      }
    });
    const existing = customCourses.find((c) => c && normalizeArticleTitle(c.title) === key);
    const phraseSource = targets[0] && targets[0].source ? targets[0].source : '';
    replaceCourse({
      title: key,
      overview: typeof data.overview === 'string' && data.overview.trim()
        ? data.overview.trim()
        : (existing && existing.overview) || '',
      knowledgePoints,
      source: (existing && existing.source) || phraseSource || '重新生成',
    });
    try {
      await saveCustom();
    } catch (err) {
      previousKnowledge.forEach(({ phrase, had, knowledge }) => {
        if (had) phrase.knowledge = knowledge;
        else delete phrase.knowledge;
      });
      customCourses = courseBackup;
      throw err;
    }
    const { counts, ungraded } = knowledgeLevelCounts(knowledgePoints);
    const parts = [];
    if (counts.must) parts.push('必会 ' + counts.must);
    if (counts.key) parts.push('重点 ' + counts.key);
    if (counts.extra) parts.push('拓展 ' + counts.extra);
    if (ungraded) parts.push('未分级 ' + ungraded);
    let summary = '已为《' + key + '》重新生成 ' + knowledgePoints.length + ' 条核心知识点';
    if (parts.length) summary += '（' + parts.join(' · ') + '）';
    if (keptSentences) summary += '；其中 ' + keptSentences + ' 句 AI 未返回新内容，已保留原知识点';
    summary += '，句子和进度不变';
    toast(summary);
  } catch (err) {
    toast('重新生成知识点失败：' + err.message);
  } finally {
    regenState.busy = false;
    regenState.title = '';
    if (learn.filter === 'custom' && learn.article === key) renderLibrary();
    else renderArticleBar();
  }
}

let renamingArticle = null;

function setRenameMsg(text, isError) {
  const el = byId('rename-msg');
  el.textContent = text || '';
  el.className = 'import-msg' + (isError ? ' error' : '');
}

function openRenameArticle(title) {
  const key = normalizeArticleTitle(title);
  const group = customArticleGroups().find((g) => g.title === key);
  if (!group) return;
  renamingArticle = key;
  byId('rename-title').value = key;
  byId('rename-hint').textContent =
    '会把这份内容的 ' + group.phrases.length + ' 句卡片一起改到新标题下，练习进度不受影响。';
  setRenameMsg('');
  byId('rename').hidden = false;
  const input = byId('rename-title');
  input.focus();
  input.select();
}

function closeRenameArticle() {
  renamingArticle = null;
  byId('rename').hidden = true;
  setRenameMsg('');
}

async function saveRenameArticle() {
  if (!renamingArticle) return;
  const oldTitle = renamingArticle;
  const newTitle = normalizeArticleTitle(byId('rename-title').value);
  if (!newTitle) {
    setRenameMsg('标题不能为空。', true);
    byId('rename-title').focus();
    return;
  }
  if (newTitle === oldTitle) {
    closeRenameArticle();
    return;
  }
  if (newTitle === '未命名文章') {
    setRenameMsg('“未命名文章”是旧卡片的默认分组名，请换一个标题。', true);
    return;
  }
  const targets = customPhrases.filter((p) => customArticleTitle(p) === oldTitle);
  if (!targets.length) {
    closeRenameArticle();
    return;
  }
  if (customArticleGroups().some((g) => g.title === newTitle)) {
    setRenameMsg('已经有同名的内容《' + newTitle + '》了，请换一个标题。', true);
    return;
  }
  const btn = byId('rename-save');
  btn.disabled = true;
  const previous = targets.map((p) => ({
    phrase: p,
    hadTitle: Object.prototype.hasOwnProperty.call(p, 'articleTitle'),
    title: p.articleTitle,
  }));
  const courseTargets = customCourses.filter((c) => c && normalizeArticleTitle(c.title) === oldTitle);
  const previousCourseTitles = courseTargets.map((c) => c.title);
  try {
    targets.forEach((p) => { p.articleTitle = newTitle; });
    courseTargets.forEach((c) => { c.title = newTitle; });
    await saveCustom();
  } catch (err) {
    previous.forEach(({ phrase, hadTitle, title }) => {
      if (hadTitle) phrase.articleTitle = title;
      else delete phrase.articleTitle;
    });
    courseTargets.forEach((c, i) => { c.title = previousCourseTitles[i]; });
    btn.disabled = false;
    setRenameMsg('保存失败：' + err.message, true);
    return;
  }
  btn.disabled = false;
  closeRenameArticle();
  learn.article = newTitle;
  renderLibrary();
  toast('已改名为《' + newTitle + '》');
}

/* ---------- backup ---------- */

function exportProgress() {
  if (!learn.progress) return;
  const blob = new Blob([JSON.stringify(learn.progress, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'english-progress-' + todayStr() + '.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  setBackupMsg('已导出 ' + a.download);
}

function importProgressFile(file) {
  if (!file) return;
  file
    .text()
    .then((text) => {
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object' || !data.phrases || typeof data.phrases !== 'object') {
        throw new Error('不是有效的进度文件');
      }
      learn.progress = normalizeProgress(data);
      saveProgress();
      renderToday();
      renderLibrary();
      setBackupMsg('导入成功');
    })
    .catch((err) => {
      setBackupMsg('导入失败：' + err.message);
    });
}

function setBackupMsg(msg) {
  const elMsg = byId('backup-msg');
  elMsg.textContent = msg;
  clearTimeout(setBackupMsg.timer);
  setBackupMsg.timer = setTimeout(() => {
    elMsg.textContent = '';
  }, 4000);
}

/* ---------- toast ---------- */

function toast(msg) {
  const t = byId('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.hidden = true;
  }, 2400);
}

/* ---------- learn events ---------- */

function bindLearnEvents() {
  byId('start-practice').addEventListener('click', startSession);
  byId('practice-one').addEventListener('click', startOnePhrase);
  byId('more-new').addEventListener('click', addMoreNew);
  byId('practice-mistakes').addEventListener('click', startMistakesPractice);
  byId('practice-play').addEventListener('click', speakPhrase);
  byId('practice-audio').addEventListener('play', () => {
    if (synth) synth.cancel();
  });
  byId('practice-speed').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-rate]');
    if (btn) setLearnRate(btn.dataset.rate);
  });
  byId('practice-record').addEventListener('click', stopEchoAndScore);
  byId('practice-retry').addEventListener('click', () => {
    renderCurrentPhrase();
  });
  byId('practice-skip').addEventListener('click', () => {
    const item = learn.queue[learn.qIndex];
    if (!item) return;
    stopEcho(true);
    stopOutput(true);
    if (synth) synth.cancel();
    advancePractice();
    toast('已跳过本句，不计入错句本');
  });
  byId('practice-next').addEventListener('click', advancePractice);
  byId('practice-close').addEventListener('click', closePractice);
  byId('practice-finish').addEventListener('click', closePractice);
  byId('practice').addEventListener('click', (e) => {
    if (e.target === byId('practice')) closePractice();
  });
  byId('word-pop-close').addEventListener('click', closeWordLookup);
  byId('word-pop').addEventListener('click', (e) => {
    if (e.target === byId('word-pop')) closeWordLookup();
  });
  byId('edit-close').addEventListener('click', closeEditPhrase);
  byId('edit-cancel').addEventListener('click', closeEditPhrase);
  byId('edit-save').addEventListener('click', saveEditPhrase);
  byId('edit').addEventListener('click', (e) => {
    if (e.target === byId('edit')) closeEditPhrase();
  });
  byId('word-pop-speak').addEventListener('click', () => {
    if (wordLookupState.word) playStandardAudio(wordLookupState.word, { accent: 'us', fallbackRate: 0.85 });
  });
  const wordPopSpeakUk = byId('word-pop-speak-uk');
  if (wordPopSpeakUk) {
    wordPopSpeakUk.addEventListener('click', () => {
      if (wordLookupState.word) playStandardAudio(wordLookupState.word, { accent: 'uk', fallbackRate: 0.85 });
    });
  }
  document.addEventListener('dblclick', handleWordDblClick);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!byId('word-pop').hidden) closeWordLookup();
    else if (!byId('edit').hidden) closeEditPhrase();
    else if (!byId('rename').hidden) closeRenameArticle();
  });
  byId('lib-search').addEventListener('input', (e) => {
    learn.search = e.target.value;
    renderLibrary();
  });
  byId('lib-filters').addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-chip');
    if (!btn) return;
    learn.filter = btn.dataset.filter;
    learn.article = '';
    Array.from(byId('lib-filters').children).forEach((c) => c.classList.toggle('active', c === btn));
    renderLibrary();
  });
  byId('lib-article').addEventListener('change', (e) => {
    learn.article = e.target.value;
    renderLibrary();
  });
  byId('lib-article-practice').addEventListener('click', () => {
    startArticlePractice(learn.article);
  });
  byId('lib-article-delete').addEventListener('click', () => {
    deleteArticle(learn.article);
  });
  byId('lib-article-rename').addEventListener('click', () => {
    openRenameArticle(learn.article);
  });
  byId('lib-article-regen').addEventListener('click', () => {
    regenerateArticleKnowledge(learn.article);
  });
  const viewToggle = byId('lib-view-toggle');
  if (viewToggle) {
    viewToggle.querySelectorAll('[data-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        learn.articleView = btn.dataset.view;
        renderLibrary();
      });
    });
  }
  byId('rename-close').addEventListener('click', closeRenameArticle);
  byId('rename-cancel').addEventListener('click', closeRenameArticle);
  byId('rename-save').addEventListener('click', saveRenameArticle);
  byId('rename-title').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveRenameArticle();
    }
  });
  byId('rename').addEventListener('click', (e) => {
    if (e.target === byId('rename')) closeRenameArticle();
  });
  byId('export-progress').addEventListener('click', exportProgress);
  byId('import-progress').addEventListener('change', (e) => {
    importProgressFile(e.target.files[0]);
    e.target.value = '';
  });
  byId('import-open').addEventListener('click', openImport);
  byId('import-close').addEventListener('click', closeImport);
  byId('import').addEventListener('click', (e) => {
    if (e.target === byId('import')) closeImport();
  });
  Array.from(document.querySelectorAll('input[name="import-mode"]')).forEach((radio) => {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      importState.mode = radio.value === 'pick' ? 'pick' : 'ai';
      applyImportMode();
      if (!importState.busy) setImportMsg('import-msg', '');
    });
  });
  byId('import-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    importState.fileName = file.name;
    importState.fileText = '';
    byId('import-filename').textContent = file.name;
    const titleInput = byId('import-title');
    if (!titleInput.value.trim()) {
      titleInput.value = file.name.replace(/\.[^.]+$/, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    }
    setImportMsg('import-msg', '正在读取…');
    try {
      importState.fileText = await importReadFile(file);
      const action = importState.mode === 'pick' ? '提取句子' : 'AI 生成知识点和语句练习';
      setImportMsg('import-msg', '已读取 ' + file.name + '，点「' + action + '」继续。');
    } catch (err) {
      setImportMsg('import-msg', '读取失败：' + err.message, true);
    }
  });
  byId('import-extract').addEventListener('click', handleExtract);
  byId('import-back').addEventListener('click', () => {
    byId('import-step2').hidden = true;
    byId('import-step1').hidden = false;
  });
  byId('import-generate').addEventListener('click', handleGenerate);
  byId('route-jump').addEventListener('click', () => showTab('route'));
  byId('route-list').addEventListener('click', (e) => {
    const practiceBtn = e.target.closest('.route-practice');
    if (practiceBtn) {
      startStagePractice(practiceBtn.dataset.stage);
      return;
    }
    const chatBtn = e.target.closest('.route-chat');
    if (chatBtn) openStageChat(chatBtn.dataset.stage);
  });
}

/* ================= boot ================= */
tabButtons.forEach((btn) => {
  btn.addEventListener('click', () => showTab(btn.dataset.tab));
});
initChat();
initLearn();
initSpeechKeepAlive();
