// ハードウェア連動（MQTT）。compass-ui.js が毎描画で出す 'planetes:needle' を受け、
// 明示的に接続・送信を有効化したときだけ、間引いて ATOM Lite へ角度を送る。
// 方式：Mark 1（全方位の回転文字盤、nav-mapping.js）／旧版（正面±30°、mqtt-mapping.js。11/24 の動作確認済み）
import { DEFAULT_SETTINGS, decide, shouldSend, validSettings } from './mqtt-mapping.js?v=nav3-std1';
import * as N from './nav-mapping.js?v=nav3-std1';
import * as C from './calib-store.js?v=nav3-std1';

// 接続情報（秘密ではない）。パスワードはここにもどこにも保存しない。
const BROKER_URL = 'wss://rd6ce23e.ala.asia-southeast1.emqxsl.com:8084/mqtt';
const USERNAME = 'planetes-web';
const TOPIC = 'planetes/01/angle';
const MIN_INTERVAL_MS = 200;   // 全メッセージ共通で最大5Hz
const DEADBAND_DEG = 2;        // 旧版：前回送信からの変化がこれ未満なら送らない
// Mark 1 の校正値の保存先は calib-store.js（v3 に保存。v2・v1 は読むだけで書き換えない。上書きの前に履歴へ退避）
const DIAL_STORAGE_KEY = 'planetes-dial360-settings-v1'; // 試験アプリ（同じ GitHub Pages）の校正値
const MODE_STORAGE_KEY = 'planetes-nav-mode-v1';

const byId = (id) => document.getElementById(id);
const ui = {
  status: byId('mqtt-status'),
  summary: byId('mqtt-summary'),
  quick: byId('hw-quick'),
  quickToggle: byId('hw-toggle'),
  quickStop: byId('hw-stop'),
  password: byId('mqtt-password'),
  connect: byId('mqtt-connect'),
  disconnect: byId('mqtt-disconnect'),
  enable: byId('mqtt-enable'),
  mode: byId('hw-mode'),
  legacy: byId('legacy-settings'),
  nav: byId('nav-settings'),
  range: byId('mqtt-range'),
  center: byId('mqtt-center'),
  scale: byId('mqtt-scale'),
  invert: byId('mqtt-invert'),
  navImport: byId('nav-import'),
  navApply: byId('nav-apply'),
  navReset: byId('nav-reset'),
  navMsg: byId('nav-msg'),
  navCoverage: byId('nav-coverage'),
  last: byId('mqtt-last'),
};
const NAV_FIELDS = {
  originCmd: byId('nav-origin'), invert: byId('nav-invert'), frontOffsetDeg: byId('nav-front'),
  calCmdA: byId('nav-cal-a'), calCmdB: byId('nav-cal-b'), calSpanDeg: byId('nav-cal-span'),
  cmdMin: byId('nav-cmd-min'), cmdMax: byId('nav-cmd-max'),
  speedDegS: byId('nav-speed'), smoothingMs: byId('nav-smoothing'),
};

const randomId = () => {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
};
const clientId = 'planetes-app-' + randomId();

let client = null;
let closing = null;      // 利用者が切断を要求したクライアント
let connected = false;
let enabled = false;
let latest = null;       // 最新の 'planetes:needle' の detail（保留は常にこの1件だけ）
let timer = null;
let lastSentAt = 0;
let lastSent = null;     // 最後に送ったメッセージ
let rangeState = { inRange: false };   // 旧版のヒステリシス
let navState = null;                    // Mark 1 の平滑化・直前の指令値
let pendingCenter = false;              // Mark 1：送信開始時にまず中央（指令 90）を送る
let dialEstimate = null;                // Mark 1：文字盤の推定位置（nav-mapping.js の estimateAt）
let sentCount = 0;
let activeMode = null;                  // 送信を有効にした時点の方式と設定。送信中は入力欄の値を読まない
let activeSettings = null;
let stored = C.pickStored(storageGet);   // { settings, source, label, meta }
let navSettings = stored.settings;
let persistGranted = null;

// ---------- 設定 ----------
function storageGet(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; }
}
function storageSet(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}

// 校正値を保存する。上書きの前に今の値を履歴に退避し、退避できなければ保存しない（校正データを失わないため）。
function persist(next, reason) {
  const history = C.pushHistory(storageGet(C.KEY_HISTORY), navSettings, '「' + reason + '」の前の値（' + stored.label + '）');
  if (!storageSet(C.KEY_HISTORY, history)) return { ok: false, note: '履歴に退避できなかったため、保存を中止しました（端末の空き容量を確認）。' };
  const value = C.storedValue(next, reason);
  if (!storageSet(C.KEY_CURRENT, value)) return { ok: false, note: '保存できませんでした（端末の空き容量を確認）。' };
  navSettings = next;
  stored = { settings: next, source: 'current', label: 'この版（Nav3）で保存', meta: value._meta };
  requestPersist();
  window.dispatchEvent(new CustomEvent('planetes:calib-changed'));
  return { ok: true };
}

// ブラウザーに、容量不足などで自動削除しないよう頼む（Safari は許可しないことがある）
function requestPersist() {
  try {
    navigator.storage?.persist?.().then((v) => { persistGranted = v; window.dispatchEvent(new CustomEvent('planetes:calib-changed')); }, () => {});
  } catch { /* 対応していない環境 */ }
}

function mode() {
  return ui.mode.value === 'legacy' ? 'legacy' : 'mark1';
}

function legacySettings() {
  return {
    range: Number(ui.range.value),
    center: Number(ui.center.value),
    scale: Number(ui.scale.value),
    invert: ui.invert.checked,
  };
}

function writeNavFields(s) {
  for (const [k, input] of Object.entries(NAV_FIELDS)) {
    if (input.type === 'checkbox') input.checked = Boolean(s[k]);
    else input.value = s[k] === null || s[k] === undefined ? '' : String(Math.round(s[k] * 100) / 100);
  }
}

function readNavFields() {
  const out = { ...navSettings };
  for (const [k, input] of Object.entries(NAV_FIELDS)) {
    out[k] = input.type === 'checkbox' ? input.checked : (input.value.trim() === '' ? NaN : Number(input.value));
  }
  return out;
}

const fmt = (x) => (Math.round(x * 10) / 10).toFixed(1).replace(/\.0$/, '');
function describeCoverage(s) {
  const c = N.coverageInfo(s);
  const seam = Math.abs(c.seamDeg);
  const where = seam >= 150 ? '後ろ側' : seam <= 30 ? '正面側（ナビでは巻き戻しが頻発します）' : '横側';
  const head = c.full360 ? `全周に届きます（重なり ${fmt(c.overlapDeg)}°）。` : `届く範囲は ${fmt(c.span)}° です。届かない向きでは針を止めます。`;
  return `${head}巻き戻しが起きる向き：正面から ${fmt(c.seamDeg)}°（${where}）。指令 90 のとき目印は正面から ${fmt(c.centerDeg)}°。`;
}

function renderNav(note) {
  writeNavFields(navSettings);
  setText(ui.navCoverage, describeCoverage(navSettings));
  setText(ui.navMsg, note ?? '');
}

function setText(element, text) {
  if (element && element.textContent !== text) element.textContent = text;
}

// ---------- 画面 ----------
function refresh(note) {
  const busy = client !== null;
  ui.connect.disabled = busy;
  ui.disconnect.disabled = !busy;
  ui.password.disabled = busy;
  ui.enable.disabled = !connected;
  ui.enable.checked = enabled;
  ui.legacy.hidden = mode() !== 'legacy';
  ui.nav.hidden = mode() !== 'mark1';
  const label = mode() === 'legacy' ? '旧版±30°' : 'Mark 1';
  const state = !busy ? '未接続' : closing === client ? '切断中…' : !connected ? '接続中…' : enabled ? '接続済み · 送信中' : '接続済み · 送信停止中';
  setText(ui.status, note ? state + ' · ' + note : state);
  ui.status.dataset.error = String(Boolean(note) && !connected);
  setText(ui.summary, client === null ? '' : 'ハードウェア連動（' + label + '）: ' + state.replace('接続済み · ', '') + (note ? ' · ' + note : ''));
  ui.summary.hidden = client === null;
  ui.quick.hidden = !connected;
  ui.quickToggle.textContent = enabled ? '連動を一時停止' : '針の連動を開始';
  ui.quickToggle.setAttribute('aria-pressed', String(enabled));
  window.dispatchEvent(new CustomEvent('planetes:hw-state', { detail: { connected, enabled } }));
}

// 送信を止め、保留中の送信と角度履歴を捨てる。
function disableSending(note) {
  enabled = false;
  activeMode = null;
  activeSettings = null;
  clearTimeout(timer);
  timer = null;
  lastSent = null;
  rangeState = { inRange: false };
  navState = null;
  pendingCenter = false;
  dialEstimate = null;
  refresh(note);
}

function enableSending() {
  if (!connected) return disableSending();
  const m = mode();
  if (m === 'legacy') {
    const snapshot = legacySettings();
    if (!validSettings(snapshot)) return disableSending('校正値が範囲外です。');
    activeSettings = Object.freeze(snapshot);
  } else {
    const errs = N.validateNav(navSettings);
    if (errs.length) return disableSending('Mark 1 の校正値が不正です: ' + errs[0]);
    activeSettings = Object.freeze({ ...navSettings });
    pendingCenter = true;
  }
  activeMode = m;
  enabled = true;
  lastSent = null;
  rangeState = { inRange: false };
  navState = null;
  refresh();
  schedule();
}

// 針をその場で止める（送信も止める）。接続中なら hold を送る。
function stopNeedle() {
  const wasConnected = connected && client?.connected;
  disableSending(wasConnected ? '針を止めました。' : undefined);
  if (wasConnected) {
    client.publish(TOPIC, JSON.stringify({ v: 1, s: 'hold' }), { qos: 0, retain: false });
    lastSentAt = performance.now();
    setText(ui.last, '最終送信: {"v":1,"s":"hold"}（停止）');
  }
}

// ---------- 接続 ----------
function forgetPassword(target) {
  if (target?.options) {
    target.options.password = undefined;
    if (target.options.wsOptions) target.options.wsOptions = undefined;
  }
}

function release(target, note) {
  forgetPassword(target);
  if (client !== target) return;
  client = null;
  connected = false;
  closing = null;
  disableSending(note);
}

function connect() {
  if (client) return;
  if (typeof window.mqtt?.connect !== 'function') {
    refresh('MQTT.jsを読み込めていません。');
    return;
  }
  const password = ui.password.value;
  if (password === '') {
    refresh('パスワードを入力してください。');
    ui.password.focus();
    return;
  }
  const target = window.mqtt.connect(BROKER_URL, {
    protocolVersion: 4,
    clientId,
    username: USERNAME,
    password,
    clean: true,
    keepalive: 30,
    connectTimeout: 10000,
    reconnectPeriod: 0,       // 自動再接続しない（パスワードを保持し続けないため）
    queueQoSZero: false,      // 切断中の角度を溜めて、再接続後に古い指令を送らない
    resubscribe: false,
    timerVariant: 'native',   // Workerを使わない（CSPを広げない）
  });
  client = target;
  ui.password.value = '';
  refresh();
  target.on('connect', () => {
    if (client !== target) return;
    connected = true;
    forgetPassword(target);   // 再接続しないので、接続後は参照を残さない
    refresh();
  });
  target.on('error', (error) => {
    const code = error?.code;
    const note = code === 4 || code === 5 ? '認証エラー（code ' + code + '）' : 'エラー: ' + (error?.message || String(error));
    target.end(true);
    release(target, note);
  });
  target.on('close', () => {
    if (closing === target) release(target);
    else release(target, connected ? '接続が切れました。再接続してください。' : '接続できませんでした。');
  });
  target.on('end', () => release(target));
}

function disconnect() {
  const target = client;
  if (!target) return;
  if (enabled && connected && target.connected) {
    // 切断前に針を止める（ファームウェアも切断で止まるが、明示しておく）
    target.publish(TOPIC, JSON.stringify({ v: 1, s: 'hold' }), { qos: 0, retain: false });
  }
  closing = target;
  disableSending();
  // 画面は 'close'／'end' を受けてから未接続に戻す（接続途中の切断で同じIDの接続が競合しないように）。
  target.end(!connected);
}

// ---------- 送信 ----------
function schedule() {
  if (!enabled || !connected || timer !== null) return;
  const wait = Math.max(0, Math.ceil(lastSentAt + MIN_INTERVAL_MS - performance.now()));
  timer = setTimeout(flush, wait);
}

function publish(message, info) {
  const payload = JSON.stringify(message);
  lastSentAt = performance.now();
  lastSent = message;
  client.publish(TOPIC, payload, { qos: 0, retain: false }, (error) => {
    if (error) {
      refresh('送信失敗: ' + (error.message || String(error)));
      return;
    }
    sentCount += 1;
    setText(ui.last, '最終送信（到達は未確認）: ' + payload + (info ?? '') + ' · ' + sentCount + '件');
  });
}

function flush() {
  timer = null;
  if (!enabled || !activeSettings || !connected || !client?.connected || document.hidden) return;
  // タイマーの丸めで200 ms未満にならないよう、実際の経過時間を確かめる。
  if (performance.now() - lastSentAt < MIN_INTERVAL_MS) {
    schedule();
    return;
  }
  if (activeMode === 'legacy') {
    const result = decide(latest, activeSettings, rangeState, Date.now());
    rangeState = { inRange: result.inRange };
    if (!shouldSend(result.message, lastSent, DEADBAND_DEG)) return;
    publish(result.message, result.delta === null ? '' : ' · 相対 ' + Math.round(result.delta) + '°');
    return;
  }
  // Mark 1：まず中央へ（ファームウェアは起動後の最初の指令を 90±10 だけ受け付ける）
  const now = performance.now();
  if (pendingCenter) {
    pendingCenter = false;
    const m = N.centerMessage(activeSettings);
    navState = { smooth: null, lastCmd: m.a };
    dialEstimate = { cmd: m.a, target: m.a, at: now, rate: m.spd };   // 中央へは直接移動とみなす
    publish(m, ' · 中央へ');
    schedule();
    return;
  }
  // 計画の基準は「最後に送った目標」ではなく「推定の現在位置」（巻き戻しの途中で向きが戻ったら近い側を選ぶ）
  const estCmd = N.estimateAt(dialEstimate, now);
  const result = N.decideNav(latest, activeSettings, { ...(navState ?? { smooth: null }), lastCmd: estCmd }, Date.now());
  navState = result.state;
  if (!N.shouldSendNav(result.message, lastSent, activeSettings)) return;
  if (result.message.s === 'ok') {
    dialEstimate = N.retarget(dialEstimate, result.message.a, result.message.spd, now);
  } else if (Number.isFinite(estCmd)) {
    dialEstimate = { cmd: estCmd, target: estCmd, at: now, rate: dialEstimate.rate };   // ok 以外＝その場で停止
  }
  const info = result.plan?.ok ? ' · 相対 ' + Math.round(result.plan.delta) + '°' + (result.plan.unwind ? ' · 巻き戻し中' : '') : '';
  publish(result.message, info);
}

// ---------- 手動送信（校正画面用） ----------
// 連動（自動送信）が止まっているときだけ使える。最大 5 回/秒で、保留は常に最新の 1 件。
let manualPending = null;   // { message, info, keep }
let manualNext = null;      // keep の指令の後に送る最新の 1 件
let manualTimer = null;

function flushManual() {
  manualTimer = null;
  if (!manualPending) return;
  if (enabled || !connected || !client?.connected) {
    manualPending = null;
    manualNext = null;
    return;
  }
  const wait = lastSentAt + MIN_INTERVAL_MS - performance.now();
  if (wait > 0) {
    manualTimer = setTimeout(flushManual, Math.ceil(wait));
    return;
  }
  const m = manualPending;
  manualPending = manualNext;
  manualNext = null;
  publish(m.message, m.info);
  if (manualPending) manualTimer = setTimeout(flushManual, MIN_INTERVAL_MS);
}

export const hw = {
  isReady: () => connected && Boolean(client?.connected) && !enabled,
  isConnected: () => connected,
  // 連動中なら止める（hold を送る）
  stopTracking() { if (enabled) stopNeedle(); },
  // keep: true の指令（中央へ）は、後から来た指令で上書きしない（その次に送る）
  send(message, info = ' · 校正', { keep = false } = {}) {
    if (!hw.isReady()) return false;
    const item = { message, info, keep };
    if (manualPending?.keep) manualNext = item;
    else manualPending = item;
    if (manualTimer === null) flushManual();
    return true;
  },
  // 即時停止：保留中の指令を捨て、間隔を待たずに hold を送る
  hold() {
    manualPending = null;
    manualNext = null;
    clearTimeout(manualTimer);
    manualTimer = null;
    if (enabled) { stopNeedle(); return; }
    if (connected && client?.connected) publish({ v: 1, s: 'hold' }, ' · 停止');
  },
  settings: () => ({ ...navSettings, calPoints: [...(navSettings.calPoints ?? [])] }),
  save(next, reason = '目視校正') {
    const errs = N.validateNav(next);
    if (errs.length) return errs;
    if (enabled) stopNeedle();
    const r = persist(next, reason);
    if (!r.ok) return [r.note];
    renderNav(reason + 'の値を適用し、この端末に保存しました（前の値は履歴に退避）。');
    return [];
  },
  info: () => ({ ...stored, settings: hw.settings(), persistGranted }),
  merge: (raw) => N.mergeNav(N.NAV_DEFAULTS, raw),
  history: () => (Array.isArray(storageGet(C.KEY_HISTORY)) ? storageGet(C.KEY_HISTORY) : []),
};

// ---------- イベント ----------
window.addEventListener('planetes:needle', (event) => {
  latest = event.detail;   // ここでは値の差し替えと予約だけ行い、描画を重くしない
  schedule();
});

ui.connect.addEventListener('click', connect);
ui.disconnect.addEventListener('click', disconnect);
ui.password.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') connect();
});
ui.enable.addEventListener('change', () => {
  if (ui.enable.checked) enableSending();
  else stopNeedle();   // 送信を止めるだけでなく、動作中の針も止める（hold）
});
ui.quickToggle.addEventListener('click', () => {
  if (enabled) stopNeedle();
  else enableSending();
});
ui.quickStop.addEventListener('click', stopNeedle);
ui.mode.addEventListener('change', () => {
  if (enabled) stopNeedle();
  storageSet(MODE_STORAGE_KEY, mode());
  refresh();
});

// 反転・範囲・校正を変えると針が跳ぶため、変更したら送信を止める。
const stopOnEdit = () => {
  if (!enabled) return;
  stopNeedle();
  refresh('設定を変えたため針を止めました。');
};
[ui.range, ui.center, ui.scale, ui.invert, ...Object.values(NAV_FIELDS)].forEach((input) => {
  input.addEventListener('input', stopOnEdit);
  input.addEventListener('change', stopOnEdit);
});

ui.navApply.addEventListener('click', () => {
  const next = readNavFields();
  // 直線の校正値を手で変えたら、目視校正の区分補正は使わない（手入力の値をそのまま効かせる）
  const changed = (k) => (typeof next[k] === 'number' && typeof navSettings[k] === 'number'
    ? Math.abs(next[k] - navSettings[k]) > 0.006 : next[k] !== navSettings[k]);
  if (next.usePiecewise && N.CAL_KEYS.some(changed)) next.usePiecewise = false;
  // 表示用に丸めた値で、保存済みの細かい値を上書きしない
  for (const k of N.CAL_KEYS) if (!changed(k)) next[k] = navSettings[k];
  const errs = N.validateNav(next);
  if (errs.length) {
    setText(ui.navMsg, '適用できません: ' + errs.join(' / '));
    return;
  }
  if (enabled) stopNeedle();
  const r = persist(next, '手入力の校正値');
  renderNav(r.ok ? '適用し、この端末に保存しました（前の値は履歴に退避）。' : r.note);
});
ui.navReset.addEventListener('click', () => {
  if (enabled) stopNeedle();
  const r = persist({ ...N.NAV_DEFAULTS }, '標準値に戻す');   // 前の値は履歴に残る。以前の版の値に戻らないよう既定値を保存
  renderNav(r.ok ? 'Mark 1 r5 の標準値（指令 1 あたり 2.323°）に戻しました。前の値は「校正データ」の履歴から戻せます。' : r.note);
});
ui.navImport.addEventListener('click', () => {
  const dial = storageGet(DIAL_STORAGE_KEY);
  if (!dial) {
    setText(ui.navMsg, 'この端末のブラウザーに試験アプリの校正値が見つかりません。試験アプリ（/dial/）で校正した端末・ブラウザーで開いてください。');
    return;
  }
  // 校正値だけを取り込む（速度・平滑化・正面オフセットは本体アプリの値のまま）
  const next = N.mergeNav(navSettings, dial, N.CAL_KEYS);
  const errs = N.validateNav(next);
  if (errs.length) {
    setText(ui.navMsg, '試験アプリの値を使えません: ' + errs.join(' / '));
    return;
  }
  writeNavFields(next);
  setText(ui.navCoverage, describeCoverage(next));
  setText(ui.navMsg, '試験アプリの校正値を入力欄に読み込みました。内容を確かめて「適用」を押してください。');
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden && enabled) stopNeedle();
});
window.addEventListener('pagehide', () => {
  if (client) client.end(true);
});

// ---------- 初期化 ----------
ui.range.value = String(DEFAULT_SETTINGS.range);
ui.center.value = String(DEFAULT_SETTINGS.center);
ui.scale.value = String(DEFAULT_SETTINGS.scale);
ui.invert.checked = DEFAULT_SETTINGS.invert;
ui.mode.value = storageGet(MODE_STORAGE_KEY) === 'legacy' ? 'legacy' : 'mark1';
renderNav();
refresh();
