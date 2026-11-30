import {
  COLORS, COLOR, TOLERANCE_IDS, DEFAULT_SETTINGS, generateResistor, makeOptions, breakdown,
  parseAnswer, sameValue, pointsFor, PENALTY, multiplierLabel, toleranceLabel, decodeBands,
} from './core.js';
import { resistorSVG, DEFS } from './render.js';
import { sfx, unlock, configure as configureAudio, haptic } from './audio.js';
import { initFind } from './find-ui.js';
import { setZoomLock } from './zoom-guard.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

/* ---------- storage (every access guarded: private mode can throw) ---------- */
const store = {
  get(k, fallback) {
    try { const v = localStorage.getItem(k); return v ? { ...fallback, ...JSON.parse(v) } : { ...fallback }; }
    catch { return { ...fallback }; }
  },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } },
};
const K = { settings: 'hom.settings.v1', stats: 'hom.stats.v1', game: 'hom.game.v1' };

const settings = store.get(K.settings, {
  ...DEFAULT_SETTINGS,
  timer: false, timerSecs: 15, answerMode: 'choice',
  sound: true, volume: 0.7, haptics: true, codes: false, play: 'sim', allowZoom: false,
});
const stats = store.get(K.stats, { played: 0, correct: 0, bestStreak: 0, best: 0 });
const game = store.get(K.game, { score: 0, streak: 0 });

const state = {
  r: null, options: [], answered: false, unit: 'Ω',
  startBest: stats.best, celebrated: false, dirty: false,
  timer: { raf: 0, start: 0, duration: 0, remaining: 0, lastTick: null, running: false },
};

/* ---------- elements ---------- */
const el = {
  score: $('#score'), streak: $('#streak'), best: $('#best'),
  holder: $('#rz-holder'), drop: $('#rz-drop'), react: $('#rz-react'), shadow: $('#rz-shadow'),
  stage: $('#stage'), verdict: $('#verdict'), points: $('#points'), live: $('#live'),
  ask: $('#ask'), choices: $('#choices'), typed: $('#typed'), input: $('#typed-input'), err: $('#typed-err'),
  reveal: $('#reveal'), revealVerdict: $('#reveal-verdict'), revealValue: $('#reveal-value'),
  bands: $('#bands'), formula: $('#formula'), next: $('#next'),
  timer: $('#timer'), timerFill: $('#timer-fill'),
  photoWrap: $('#photo-wrap'), photo: $('#photo'), photoMsg: $('#photo-msg'), credit: $('#credit'), prompt: $('#prompt'),
};

document.body.insertAdjacentHTML('afterbegin', DEFS);

/* ---------- helpers ---------- */
function restartAnim(node, cls) {
  node.classList.remove(cls);
  void node.offsetWidth;            // force reflow so the animation replays
  node.classList.add(cls);
}
function swatch(id) {
  if (id === 'gold') return 'linear-gradient(180deg,#6e5212,#f6e08f 35%,#c9a13b 60%,#5f460f)';
  if (id === 'silver') return 'linear-gradient(180deg,#5b5f63,#f5f7f9 35%,#b6b9bd 60%,#4b4f52)';
  return COLOR[id].hex;
}
function renderHud(bump) {
  el.score.textContent = game.score;
  el.streak.textContent = game.streak;
  el.best.textContent = stats.best;
  el.streak.classList.toggle('hot', game.streak >= 5);
  if (bump) restartAnim(el.score, 'bump');
}
const save = () => { store.set(K.game, game); store.set(K.stats, stats); };

/* ---------- rounds ---------- */
function drawResistor(reveal = false) {
  el.holder.innerHTML = resistorSVG(state.r, { reveal, codes: settings.codes });
}

/* ---------- real photos (beta) ---------- */
const photos = { list: [], bag: [], last: null, loading: null };
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function loadPhotos() {
  photos.loading ??= fetch('photos/photos.json')
    .then((res) => { if (!res.ok) throw new Error(res.status); return res.json(); })
    .then((data) => {
      photos.list = data.photos.filter((p) => { try { decodeBands(p.bands); return true; } catch { return false; } });
      $('#photo-count').textContent = `${photos.list.length} real resistor photos from Wikimedia Commons, each labeled by hand. Labels may contain mistakes; this mode is in beta.`;
      return photos.list;
    })
    .catch((e) => { photos.loading = null; throw e; });
  return photos.loading;
}

/** Photos that match the 4 / 5 / mixed band choice (all of them if none match). */
function photoPool() {
  if (settings.bands === 'mixed') return photos.list;
  const n = Number(settings.bands);
  const pool = photos.list.filter((p) => p.bands.length === n);
  return pool.length ? pool : photos.list;
}

function nextPhoto() {
  const pool = photoPool();
  photos.bag = photos.bag.filter((p) => pool.includes(p));
  if (!photos.bag.length) {
    photos.bag = pool.slice().sort(() => Math.random() - 0.5);
    if (photos.bag.length > 1 && photos.bag.at(-1) === photos.last) photos.bag.unshift(photos.bag.pop());
  }
  photos.last = photos.bag.pop();
  return photos.last;
}

function showPhoto(p) {
  el.stage.classList.add('loading');
  el.photo.classList.toggle('loaded', false);
  el.photo.alt = 'Photo of a real resistor. Read its color bands.';
  el.photo.onload = () => { el.photo.style.setProperty('--nat-w', `${el.photo.naturalWidth}px`); el.stage.classList.toggle('loading', false); el.photo.classList.add('loaded'); sfx.land(); };
  el.photo.onerror = () => {
    el.stage.classList.toggle('loading', false);
    el.photoMsg.hidden = false;
    el.photoMsg.textContent = navigator.onLine
      ? "This photo didn't load. Tap a choice or Next to move on."
      : "You're offline and this photo isn't saved yet. Next time you're online, use Settings, Save all photos for offline use.";
  };
  el.photoMsg.hidden = true;
  el.photo.src = `photos/${p.file}`;
  const lic = p.licenseUrl ? `<a href="${esc(p.licenseUrl)}" target="_blank" rel="noopener">${esc(p.license)}</a>` : esc(p.license);
  el.credit.innerHTML = `Photo: <a href="${esc(p.source)}" target="_blank" rel="noopener">${esc(p.author)}</a>, ${lic}${p.cropped ? ', cropped' : ''}`;
}

function setPlayMode(mode) {
  settings.play = mode;
  store.set(K.settings, settings);
  $$('.modebar [data-play]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.play === mode)));
}

async function switchPlay(mode) {
  if (mode === settings.play) return;
  if (mode === 'real') {
    try { await loadPhotos(); } catch {
      alert("Real photos couldn't load. Check your connection and try again.");
      return;
    }
    if (!photos.list.length) {
      alert('Real photos are coming soon. This beta has no photos yet.');
      return;
    }
  }
  setPlayMode(mode);
  newRound();
}

function newRound() {
  const real = settings.play === 'real' && photos.list.length > 0;
  state.photo = real ? nextPhoto() : null;
  state.r = real ? decodeBands(state.photo.bands) : generateResistor(settings);
  state.options = makeOptions(state.r);
  state.answered = false;
  state.dirty = false;

  el.stage.classList.toggle('real', real);
  el.photoWrap.hidden = !real;
  el.credit.hidden = !real;
  el.photoMsg.hidden = true;
  el.stage.classList.toggle('loading', false);
  el.prompt.textContent = real ? 'Read the bands. What is the value?' : "What is this resistor's value?";
  if (real) showPhoto(state.photo);
  else drawResistor(false);

  el.stage.classList.remove('ok', 'bad');
  el.verdict.className = 'verdict';
  el.points.className = 'points';
  el.react.className = 'rz-react';
  el.drop.classList.toggle('leave', false);
  el.photoWrap.classList.toggle('leave', false);
  if (real) restartAnim(el.photoWrap, 'enter');
  else {
    restartAnim(el.drop, 'enter');
    restartAnim(el.shadow, 'enter');
    setTimeout(() => sfx.land(), reducedMotion.matches ? 0 : 370);
  }

  el.reveal.hidden = true;
  el.ask.hidden = false;
  el.err.textContent = '';
  el.input.value = '';
  renderChoices();
  applyAnswerMode();
  startTimer();
}

function nextRound() {
  if (reducedMotion.matches) return newRound();
  const node = state.photo ? el.photoWrap : el.drop;
  node.classList.toggle('enter', false);
  node.classList.add('leave');
  setTimeout(newRound, 240);
}

function renderChoices() {
  el.choices.innerHTML = state.options.map((o, i) =>
    `<button type="button" class="choice" data-i="${i}" aria-keyshortcuts="${i + 1}">${o.label}</button>`).join('');
}

function applyAnswerMode() {
  const typed = settings.answerMode === 'type';
  el.choices.hidden = typed;
  el.typed.hidden = !typed;
  $$('#ask .seg button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === settings.answerMode)));
}

function answer(correct, given) {
  if (state.answered) return;
  state.answered = true;
  const frac = stopTimer();
  const r = state.r;

  stats.played += 1;
  let delta;
  if (correct) {
    game.streak += 1;
    delta = pointsFor({ streak: game.streak, bandCount: r.bandCount, timeFraction: settings.timer ? frac : 0 });
    game.score += delta;
    stats.correct += 1;
    stats.bestStreak = Math.max(stats.bestStreak, game.streak);
  } else {
    delta = -Math.min(PENALTY, game.score);
    game.score += delta;
    game.streak = 0;
  }
  let newBest = false;
  if (game.score > stats.best) {
    stats.best = game.score;
    if (state.startBest > 0 && !state.celebrated) { state.celebrated = true; newBest = true; }
  }
  save();
  renderHud(correct);

  // Feedback on the stage
  el.stage.classList.add(correct ? 'ok' : 'bad');
  el.verdict.textContent = correct ? 'OK' : (given === null ? "Time's up" : 'Not quite');
  el.verdict.className = `verdict show ${correct ? 'ok' : 'bad'}`;
  const pts = delta === 0 ? '' : `${delta > 0 ? '+' : ''}${delta}`;
  el.points.textContent = newBest ? `${pts} · New best` : pts;
  restartAnim(el.points, 'show');
  el.points.classList.add(correct ? 'ok' : 'bad');
  restartAnim(el.react, correct ? 'pop' : 'shake');

  if (correct) {
    sfx.correct();
    if (game.streak > 0 && game.streak % 5 === 0) sfx.streak();
  } else sfx.wrong();
  if (newBest) setTimeout(() => sfx.highScore(), game.streak % 5 === 0 ? 350 : 0);
  haptic(correct ? 'ok' : 'wrong', settings.haptics);

  if (!state.photo) drawResistor(true);
  showReveal(correct, given);
}

function showReveal(correct, given) {
  const r = state.r;
  const b = breakdown(r);
  const n = r.bandCount === 5 ? 3 : 2;
  el.revealVerdict.textContent = correct
    ? (game.streak >= 2 ? `Correct, streak ${game.streak}` : 'Correct')
    : given === null ? "Time's up" : `You said ${given}`;
  el.revealVerdict.className = `reveal-verdict ${correct ? 'ok' : 'bad'}`;
  el.revealValue.innerHTML = `${r.label}<small>±${r.tolerance}%</small>`;
  if (r.bandCount === 3) b.items.push({ id: null, name: 'No band', role: 'Tolerance', text: '±20%' });
  el.bands.innerHTML = b.items.map((it) =>
    `<li><span class="sw" style="background:${it.id ? swatch(it.id) : 'transparent'}"></span>` +
    `<span class="nm">${it.name}<span class="rl">${it.role}</span></span><span class="vl">${it.text}</span></li>`).join('');
  const digits = b.items.slice(0, n).map((it) => it.text).join('');
  el.formula.innerHTML = `${digits} ${multiplierLabel(r.exp)} → <b>${b.value}</b>`;

  el.ask.hidden = true;
  el.reveal.hidden = false;
  restartAnim(el.reveal, 'enter');
  if (state.photo?.note) el.formula.insertAdjacentHTML('beforeend', `<br><span class="your-answer">${esc(state.photo.note)}</span>`);
  el.live.textContent = `${correct ? 'Correct.' : 'Not quite.'} ${b.summary}`;
  el.next.focus({ preventScroll: true });
}

/* ---------- timer ---------- */
function startTimer() {
  cancelAnimationFrame(state.timer.raf);
  el.timer.hidden = !settings.timer;
  if (!settings.timer) return;
  state.timer.duration = settings.timerSecs * 1000;
  state.timer.remaining = state.timer.duration;
  state.timer.lastTick = null;
  resumeTimer();
}
function resumeTimer() {
  if (!settings.timer || state.answered || state.timer.running) return;
  state.timer.running = true;
  state.timer.start = performance.now() - (state.timer.duration - state.timer.remaining);
  const loop = (now) => {
    const left = Math.max(0, state.timer.duration - (now - state.timer.start));
    state.timer.remaining = left;
    const frac = left / state.timer.duration;
    el.timerFill.style.transform = `scaleX(${frac})`;
    const secs = Math.ceil(left / 1000);
    el.timerFill.classList.toggle('low', secs <= 5);
    if (secs <= 5 && secs > 0 && secs !== state.timer.lastTick) {
      state.timer.lastTick = secs;
      sfx.tick(secs <= 2);
    }
    if (left <= 0) { state.timer.running = false; answer(false, null); return; }
    state.timer.raf = requestAnimationFrame(loop);
  };
  state.timer.raf = requestAnimationFrame(loop);
}
function pauseTimer() {
  cancelAnimationFrame(state.timer.raf);
  state.timer.running = false;
}
function stopTimer() {
  pauseTimer();
  return settings.timer ? state.timer.remaining / state.timer.duration : 0;
}

/* ---------- events: play ---------- */
el.choices.addEventListener('click', (e) => {
  const btn = e.target.closest('.choice');
  if (!btn || state.answered) return;
  sfx.tap();
  const o = state.options[Number(btn.dataset.i)];
  $$('.choice', el.choices).forEach((b, i) => {
    b.disabled = true;
    if (state.options[i].correct) b.classList.add('is-correct');
  });
  if (!o.correct) btn.classList.add('is-wrong');
  answer(o.correct, o.label);
});

el.typed.addEventListener('submit', (e) => {
  e.preventDefault();
  if (state.answered) return;
  const raw = el.input.value;
  const ohms = parseAnswer(raw, state.unit);
  if (!Number.isFinite(ohms)) {
    el.err.textContent = 'Enter a number, such as 4.7, then pick a unit. Codes like 4k7 also work.';
    return;
  }
  el.err.textContent = '';
  sfx.tap();
  el.input.blur();
  const shown = /[a-zA-ZΩ]/.test(raw) ? raw.trim() : `${raw.trim()} ${state.unit}`;
  answer(sameValue(ohms, state.r), shown);
});

$$('.units button').forEach((b) => b.addEventListener('click', () => {
  state.unit = b.dataset.unit;
  $$('.units button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
  sfx.tap();
}));

$$('#ask .seg button').forEach((b) => b.addEventListener('click', () => {
  settings.answerMode = b.dataset.mode;
  store.set(K.settings, settings);
  applyAnswerMode();
  sfx.tap();
}));

el.next.addEventListener('click', () => { sfx.tap(); nextRound(); });
$$('.modebar [data-play]').forEach((b) => b.addEventListener('click', () => { sfx.tap(); switchPlay(b.dataset.play); }));

$('#save-photos').addEventListener('click', async () => {
  const status = $('#save-status');
  const btn = $('#save-photos');
  try {
    await loadPhotos();
    btn.disabled = true;
    let done = 0, failed = 0;
    const queue = photos.list.map((p) => `photos/${p.file}`);
    const worker = async () => {
      while (queue.length) {
        const url = queue.shift();
        try { const res = await fetch(url); if (!res.ok) failed++; } catch { failed++; }
        done++;
        status.textContent = `Saving photos: ${done} of ${photos.list.length}`;
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    status.textContent = failed ? `Saved ${done - failed} photos. ${failed} failed; try again on a better connection.`
      : `All ${done} photos are saved. Real photos mode now works offline.`;
  } catch {
    status.textContent = "Couldn't reach the photo list. Connect to the internet and try again.";
  } finally { btn.disabled = false; }
});

$('#restart').addEventListener('click', () => {
  if (game.score > 0 && !confirm('Start a new game? Your current score resets to 0. Your best score is kept.')) return;
  game.score = 0; game.streak = 0;
  state.startBest = stats.best; state.celebrated = false;
  save(); renderHud(); newRound();
});

document.addEventListener('keydown', (e) => {
  if (currentScreen !== 'play' || e.target.matches('input, select, textarea')) return;
  if (!state.answered && settings.answerMode === 'choice' && /^[1-4]$/.test(e.key)) {
    $$('.choice', el.choices)[Number(e.key) - 1]?.click();
  }
});

/* ---------- screens ---------- */
let currentScreen = 'play';
function showScreen(name) {
  currentScreen = name;
  $$('.screen').forEach((s) => {
    const on = s.id === `screen-${name}`;
    s.hidden = !on;
    s.classList.toggle('is-active', on);
  });
  $$('.tab').forEach((t) => {
    if (t.dataset.screen === name) t.setAttribute('aria-current', 'page');
    else t.removeAttribute('aria-current');
  });
  $('.screens').scrollTop = 0;
  if (name === 'play') {
    if (state.dirty && !state.answered) newRound();
    else resumeTimer();
  } else pauseTimer();
  if (name === 'settings') renderStats();
  if (name === 'find') onFindShow();
}
$$('.tab').forEach((t) => t.addEventListener('click', () => { sfx.tap(); showScreen(t.dataset.screen); }));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) pauseTimer(); else if (currentScreen === 'play') resumeTimer();
});

/* ---------- chart ---------- */
const compactMult = (e) => (e < 0 ? multiplierLabel(e) : `×${['1', '10', '100', '1k', '10k', '100k', '1M', '10M', '100M', '1G'][e]}`);
$('#chart-body').innerHTML = COLORS.map((c) => `<tr>
  <th scope="row"><span class="sw" style="background:${swatch(c.id)}"></span>${c.name}</th>
  <td>${c.digit ?? '<span class="na" aria-label="none">–</span>'}</td>
  <td>${compactMult(c.exp)}</td>
  <td>${c.tol != null ? toleranceLabel(c.tol) : '<span class="na" aria-label="none">–</span>'}</td>
</tr>`).join('');

/* ---------- settings ---------- */
const form = $('#settings');
$('#tol-chips').innerHTML = TOLERANCE_IDS.map((id) =>
  `<label class="chip"><input type="checkbox" name="tol" value="${id}"><span class="sw" style="background:${swatch(id)}"></span>` +
  `${COLOR[id].name} <span class="tol">${toleranceLabel(COLOR[id].tol)}</span></label>`).join('');

function fillForm() {
  for (const name of ['milli', 'kilo', 'mega', 'timer', 'sound', 'haptics', 'codes', 'allowZoom']) form.elements[name].checked = !!settings[name];
  form.elements.timerSecs.value = String(settings.timerSecs);
  form.elements.volume.value = String(settings.volume);
  $$('input[name="tol"]', form).forEach((i) => { i.checked = settings.tolerances.includes(i.value); });
  $$('[data-setting="bands"] button', form).forEach((b) => b.setAttribute('aria-checked', String(b.dataset.value === settings.bands)));
}

form.addEventListener('change', (e) => {
  const t = e.target;
  const difficulty = ['milli', 'kilo', 'mega', 'tol', 'timer', 'timerSecs'];
  if (t.name === 'tol') {
    const picked = $$('input[name="tol"]:checked', form).map((i) => i.value);
    if (!picked.length) { t.checked = true; return; }
    settings.tolerances = picked;
  } else if (t.type === 'checkbox') settings[t.name] = t.checked;
  else if (t.name === 'timerSecs') settings.timerSecs = Number(t.value);
  else if (t.name === 'volume') settings.volume = Number(t.value);
  if (difficulty.includes(t.name)) state.dirty = true;
  if (t.name === 'codes' && state.r) drawResistor(state.answered);
  if (t.name === 'allowZoom') setZoomLock(!settings.allowZoom);
  store.set(K.settings, settings);
  configureAudio(settings);
  if (t.name === 'sound' && t.checked) sfx.tap();
});
form.elements.volume.addEventListener('input', (e) => { settings.volume = Number(e.target.value); configureAudio(settings); });
form.elements.volume.addEventListener('change', () => sfx.correct());
form.addEventListener('submit', (e) => e.preventDefault());

function syncBandPick() {
  $$('#band-pick button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.value === settings.bands)));
}

function setBands(value) {
  if (value === settings.bands) return false;
  settings.bands = value;
  store.set(K.settings, settings);
  fillForm();
  syncBandPick();
  sfx.tap();
  return true;
}

$$('[data-setting="bands"] button', form).forEach((b) => b.addEventListener('click', () => {
  if (setBands(b.dataset.value)) state.dirty = true;
}));

// Quick 4 / 5 / mixed picker on the game screen: a fresh resistor right away
// if the current one hasn't been answered yet.
$$('#band-pick button').forEach((b) => b.addEventListener('click', () => {
  if (!setBands(b.dataset.value)) return;
  if (!state.answered) newRound();
  else state.dirty = true;
}));
syncBandPick();

function renderStats() {
  const acc = stats.played ? Math.round((stats.correct / stats.played) * 1000) / 10 : 0;
  $('#stats').innerHTML = [
    ['High score', stats.best], ['Best streak', stats.bestStreak],
    ['Answered', stats.played], ['Accuracy', stats.played ? `${acc}%` : '–'],
  ].map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('');
}
$('#reset-stats').addEventListener('click', () => {
  if (!confirm('Reset your high score and all stats? This cannot be undone.')) return;
  Object.assign(stats, { played: 0, correct: 0, bestStreak: 0, best: game.score });
  state.startBest = stats.best;
  save(); renderStats(); renderHud();
});

/* ---------- audio unlock on first gesture ---------- */
const onGesture = () => unlock();
document.addEventListener('pointerdown', onGesture, { passive: true });
document.addEventListener('keydown', onGesture);
configureAudio(settings);

/* ---------- service worker: offline cache + user-controlled updates ---------- */
// The page never reloads on its own: a new version installs in the background
// (fully cached, so it works offline) and only takes over when the player taps
// "Update now" / "Restart with the new version". Score and settings live in
// localStorage, so they survive the restart.
const upd = { reg: null, userAsked: false, busy: false };
const updEl = { status: $('#update-status'), check: $('#check-update'), apply: $('#apply-update'), version: $('#app-version') };
const setUpd = (msg, kind = '') => { updEl.status.textContent = msg; updEl.status.className = `note update-msg${kind ? ` is-${kind}` : ''}`; };
const timeout = (ms) => new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms));

function askVersion(worker) {
  if (!worker) return Promise.resolve(null);
  return Promise.race([
    new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = (e) => resolve(e.data?.version ?? null);
      worker.postMessage({ type: 'GET_VERSION' }, [ch.port2]);
    }),
    new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
  ]);
}

function showCurrentVersion() {
  askVersion(navigator.serviceWorker?.controller).then((v) => {
    updEl.version.textContent = v ? `You have version ${v}. It works offline.`
      : 'Offline support starts after the first full load. Reload once while online.';
  });
}

function applyUpdate(worker) {
  upd.userAsked = true;
  setUpd('Restarting with the new version…');
  worker.postMessage({ type: 'SKIP_WAITING' });
}

function offer(worker) {
  const toast = $('#toast');
  toast.hidden = false;
  $('#toast-reload').onclick = () => applyUpdate(worker);
  updEl.apply.hidden = false;
  updEl.apply.onclick = () => applyUpdate(worker);
  askVersion(worker).then((v) => setUpd(
    `Version ${v ?? 'update'} is downloaded and saved for offline use. Restart when you're ready; your score and settings are kept.`, 'ok'));
}

function waitInstalled(worker, ms) {
  return Promise.race([
    new Promise((resolve, reject) => {
      const check = () => {
        if (worker.state === 'installed' || worker.state === 'activated') resolve(worker);
        else if (worker.state === 'redundant') reject(new Error('install failed'));
      };
      worker.addEventListener('statechange', check);
      check();
    }),
    timeout(ms),
  ]);
}

async function checkForUpdates() {
  if (upd.busy) return;
  if (!upd.reg) {
    setUpd("Updates aren't available here. Open the app from its web address over HTTPS.", 'err');
    return;
  }
  if (upd.reg.waiting) { offer(upd.reg.waiting); return; }
  if (!navigator.onLine) {
    setUpd("You're offline. Connect to the internet and try again. You can keep playing offline in the meantime.", 'err');
    return;
  }
  upd.busy = true;
  updEl.check.disabled = true;
  setUpd('Checking for updates…');
  try {
    await Promise.race([upd.reg.update(), timeout(15000)]);
    const w = upd.reg.installing || upd.reg.waiting;
    if (!w) {
      const v = await askVersion(navigator.serviceWorker.controller);
      setUpd(`You have the latest version${v ? ` (${v})` : ''}.`, 'ok');
    } else {
      if (w.state !== 'installed') setUpd('Downloading the new version and saving it for offline use…');
      await waitInstalled(w, 60000);
      offer(w);
    }
    // Pick up any new real photos too (the list is fetched network-first).
    photos.loading = null;
    loadPhotos().catch(() => {});
  } catch (e) {
    setUpd(e.message === 'install failed'
      ? "The download stopped before it finished. Nothing changed, and this version still works offline. Try again on a steadier connection."
      : "Couldn't reach the update server. Nothing changed, and you can keep playing. Try again later.", 'err');
  } finally {
    upd.busy = false;
    updEl.check.disabled = false;
  }
}

updEl.check.addEventListener('click', () => { sfx.tap(); checkForUpdates(); });

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    showCurrentVersion();
    if (!upd.userAsked || reloading) return;   // never reload unless the player asked
    reloading = true;
    location.reload();
  });
  navigator.serviceWorker.register('./sw.js').then((reg) => {
    upd.reg = reg;
    if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w);
      });
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && navigator.onLine) reg.update().catch(() => {});
    });
    showCurrentVersion();
  }).catch(() => { updEl.version.textContent = "Offline mode couldn't start in this browser."; });
} else {
  updEl.version.textContent = 'Offline mode and updates need the app to be opened from its web address.';
}

/* ---------- find a resistor ---------- */
const safeStorage = {
  getItem(k) { try { return localStorage.getItem(k); } catch { return null; } },
  setItem(k, v) { localStorage.setItem(k, v); },   // parts.js catches a full or blocked store
};
const onFindShow = initFind({ settings, save: () => store.set(K.settings, settings), sfx, storage: safeStorage });

/* ---------- start ---------- */
setZoomLock(!settings.allowZoom);
fillForm();
renderHud();
setPlayMode(settings.play);
if (settings.play === 'real') loadPhotos().catch(() => setPlayMode('sim')).finally(newRound);
else newRound();
loadPhotos().catch(() => {});
