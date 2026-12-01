// PLANETES Dial 360 開発者用ページ。接続・送信はすべて手動。パスワードは保存しない。
import * as M from './dial-mapping.js';

// 接続情報（秘密ではない）。既存の PLANETES_MQTT_Web_Test と同じ。
const BROKER_URL = 'wss://rd6ce23e.ala.asia-southeast1.emqxsl.com:8084/mqtt';
const USERNAME = 'planetes-web';
const TOPIC = 'planetes/01/angle';
const STATUS_TOPIC = 'planetes/01/status';
const CONNECT_TIMEOUT_MS = 10000;
const MIN_INTERVAL_MS = 200;          // 送信は最大 5 Hz
const DWELL_MS = 800;                 // 自動運転：到達後の待ち時間
const STORAGE_KEY = 'planetes-dial360-settings-v1';

const $ = (id) => document.getElementById(id);
const el = {
  status: $('status'), password: $('password'), connect: $('connect'), disconnect: $('disconnect'),
  subStatus: $('sub-status'), stop: $('stop'), stage: $('stage'), windowNote: $('window-note'),
  center: $('center'), stepMinus: $('step-minus'), stepPlus: $('step-plus'), stepSize: $('step-size'),
  azSlider: $('az-slider'), azSliderVal: $('az-slider-val'), azBtns: [...document.querySelectorAll('button.az')],
  azInput: $('az-input'), azSend: $('az-send'), azMsg: $('az-msg'),
  speed: $('speed'), speedVal: $('speed-val'), arm: $('arm'), sweep: $('sweep'), roundtrip: $('roundtrip'),
  rtA: $('rt-a'), rtB: $('rt-b'), rtN: $('rt-n'), autoMsg: $('auto-msg'),
  calApply: $('cal-apply'), calOrigin: $('cal-origin'), calReset: $('cal-reset'), calMsg: $('cal-msg'), invert: $('c-invert'),
  log: $('log'),
  rTarget: $('r-target'), rPhi: $('r-phi'), rCmd: $('r-cmd'), rUs: $('r-us'), rEst: $('r-est'),
  estNeedle: $('est-needle'), targetMark: $('target-mark'), ticks: $('ticks'),
};
const CAL_KEYS = ['cmdMin', 'cmdMax', 'calCmdA', 'calCmdB', 'calSpanDeg', 'originCmd', 'gain', 'trimDeg', 'deadbandDeg', 'pulseMinUs', 'pulseMaxUs'];

// ---------- 状態 ----------
let S = loadSettings();
let client = null;
let connected = false;
let centered = false;          // この接続で「中央へ」を送ったか
let lastCmd = null;            // 最後に送った指令値
let lastSendAt = 0;
let target = { az: null, phi: null };
let estCmd = null;             // 推定の指令値（計算のみ）
let estTarget = null;
let estRate = M.speedCmdPerSec(S);
let auto = null;               // { abort: boolean, label }
let sentCount = 0;

const randomId = () => {
  const b = new Uint8Array(4);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
};
const clientId = 'planetes-dial-dev-' + randomId();
$('client-id').textContent = clientId;

// ---------- 設定の保存（この端末のブラウザーだけ。失敗しても動く） ----------
function loadSettings() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
  } catch { saved = {}; }
  const s = { ...M.DEFAULTS, ...saved, stage: 1 };     // 試験段階は毎回 1 から
  return M.validateSettings(s).length ? { ...M.DEFAULTS } : s;
}
function saveSettings() {
  try {
    const { stage, ...rest } = S;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(rest));
  } catch { /* 保存できなくても続行 */ }
}

// ---------- ログ ----------
function log(text, kind = '') {
  const now = new Date();
  const stamp = now.toTimeString().slice(0, 8) + '.' + String(now.getMilliseconds()).padStart(3, '0');
  const line = document.createElement('span');
  if (kind) line.className = kind;
  line.textContent = `[${stamp}] ${text}\n`;
  el.log.append(line);
  while (el.log.childNodes.length > 400) el.log.firstChild.remove();
  el.log.scrollTop = el.log.scrollHeight;
}

const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '—');
const f2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : '—');

// ---------- 表示 ----------
function drawTicks() {
  const NS = 'http://www.w3.org/2000/svg';
  for (let d = 0; d < 360; d += 10) {
    const major = d % 90 === 0;
    const r0 = major ? 86 : 92;
    const t = (d * Math.PI) / 180;
    const line = document.createElementNS(NS, 'line');
    line.setAttribute('x1', String(r0 * Math.sin(t)));
    line.setAttribute('y1', String(-r0 * Math.cos(t)));
    line.setAttribute('x2', String(99 * Math.sin(t)));
    line.setAttribute('y2', String(-99 * Math.cos(t)));
    line.setAttribute('class', major ? 'tick major' : 'tick');
    el.ticks.append(line);
    if (major) {
      const label = document.createElementNS(NS, 'text');
      label.setAttribute('x', String(74 * Math.sin(t)));
      label.setAttribute('y', String(-74 * Math.cos(t)));
      label.setAttribute('class', 'tick-label');
      label.textContent = { 0: 'N', 90: 'E', 180: 'S', 270: 'W' }[d];
      el.ticks.append(label);
    }
  }
}

function render() {
  el.rTarget.textContent = target.az === null ? '—' : `${f1(target.az)}°`;
  el.rPhi.textContent = target.phi === null ? '—' : `${f1(target.phi)}°`;
  el.rCmd.textContent = lastCmd === null ? '—' : f2(lastCmd);
  el.rUs.textContent = lastCmd === null ? '—' : `${Math.round(M.cmdToPulseUs(lastCmd, S))} µs`;
  const estPhi = estCmd === null ? null : M.cmdToPhi(estCmd, S);
  el.rEst.textContent = estPhi === null ? '—' : `${f1(estPhi)}°（方位 ${f1(M.normalizeAz(estPhi))}°）`;
  el.estNeedle.setAttribute('transform', `rotate(${estPhi === null ? 0 : estPhi})`);
  el.estNeedle.setAttribute('opacity', estPhi === null ? '0.25' : '1');
  el.targetMark.setAttribute('transform', `rotate(${target.phi === null ? 0 : target.phi})`);
  el.targetMark.setAttribute('opacity', target.phi === null ? '0' : '1');
}

function updateWindowNote() {
  const w = M.cmdWindow(S);
  const a = M.cmdToPhi(w.lo, S), b = M.cmdToPhi(w.hi, S);
  el.windowNote.textContent = `使える指令値 ${f1(w.lo)}〜${f1(w.hi)}（文字盤角 ${f1(Math.min(a, b))}〜${f1(Math.max(a, b))}°）`;
}

function updateEnable() {
  const busy = client !== null;
  const running = auto !== null;
  const ready = connected && centered && !running;
  el.connect.disabled = busy;
  el.disconnect.disabled = !busy;
  el.password.disabled = busy;
  el.subStatus.disabled = busy;
  el.stop.disabled = !connected;
  el.center.disabled = !connected || running;
  el.stepMinus.disabled = !ready;
  el.stepPlus.disabled = !ready;
  el.azSlider.disabled = !ready;
  el.azBtns.forEach((b) => { b.disabled = !ready; });
  el.azSend.disabled = !ready;
  el.stage.disabled = running;
  const canArm = ready && S.stage === 5;
  if (!canArm && !running) el.arm.checked = false;
  el.arm.disabled = !canArm;
  el.sweep.disabled = !(canArm && el.arm.checked);
  el.roundtrip.disabled = !(canArm && el.arm.checked);
  el.calOrigin.disabled = !(ready && lastCmd !== null);
  el.calApply.disabled = running;
  el.calReset.disabled = running;
}

function setStatus(state, text) {
  el.status.dataset.state = state;
  el.status.textContent = text;
  updateEnable();
}

// ---------- 送信 ----------
function publish(message) {
  return new Promise((resolve) => {
    if (!client || !connected) {
      log('送信中止: 接続されていません', 'warn');
      resolve(false);
      return;
    }
    const payload = JSON.stringify(message);
    client.publish(TOPIC, payload, { qos: 0, retain: false }, (error) => {
      if (error) {
        log('送信失敗: ' + (error.message || String(error)), 'err');
        resolve(false);
        return;
      }
      sentCount++;
      log(`送信 #${sentCount} ${TOPIC} ${payload}`, 'ok');
      resolve(true);
    });
  });
}

// 指令値を送る。範囲（試験段階）外は送らない。
async function sendCmd(cmd, info = {}) {
  if (!M.inWindow(cmd, S)) {
    const w = M.cmdWindow(S);
    log(`送信中止: 指令 ${f2(cmd)} は試験段階の範囲 ${f1(w.lo)}〜${f1(w.hi)} の外です`, 'warn');
    return false;
  }
  if (!info.force && !M.shouldSend(cmd, lastCmd, S)) {
    log(`送らない: 変化がデッドバンド（${S.deadbandDeg}°）未満`, '');
    return false;
  }
  const now = performance.now();
  if (now - lastSendAt < MIN_INTERVAL_MS) {
    log('送信中止: 送信間隔が短すぎます（最大 5 回/秒）', 'warn');
    return false;
  }
  lastSendAt = now;
  const ok = await publish(M.buildMessage(cmd, S, info.az ?? null));
  if (!ok) return false;
  lastCmd = cmd;
  target = { az: info.az ?? M.normalizeAz(M.cmdToPhi(cmd, S)), phi: info.phi ?? M.cmdToPhi(cmd, S) };
  estRate = M.speedCmdPerSec(S);
  if (info.jump) estCmd = null;            // 起動直後など、位置が不明なときは即到達とみなす
  estTarget = cmd;
  render();
  updateEnable();
  return true;
}

async function sendCenter() {
  const first = !centered;
  const ok = await sendCmd(M.CENTER_CMD, { force: true, jump: first });
  if (ok) {
    centered = true;
    if (first) log('中央（指令 90）を送信。以後の操作が有効になります', 'ok');
    updateEnable();
  }
}

async function sendStep(sign) {
  if (lastCmd === null) return;
  const step = Number(el.stepSize.value);
  await sendCmd(lastCmd + sign * step, { force: true });
}

function parseAz(text) {
  const t = String(text).trim();
  if (!/^\d{1,3}(\.\d+)?$/.test(t)) return null;
  const v = Number(t);
  return v >= 0 && v <= 360 ? v : null;
}

async function sendAzimuth(az) {
  const p = M.planAzimuth(az, S, lastCmd);
  if (!p.ok) {
    el.azMsg.textContent = `方位 ${f1(az)}° は今の試験段階・指令範囲では送れません（指令 ${f2(p.cmd)}）。`;
    log(`送信中止: 方位 ${f1(az)}° → 指令 ${f2(p.cmd)} は範囲外`, 'warn');
    return false;
  }
  el.azMsg.textContent = p.unwind
    ? `0°/360° をまたぐため、逆回りで ${f1(Math.abs(p.travelDeg))}° 戻ります（最短は ${f1(Math.abs(p.shortestDeg))}°）。`
    : '';
  if (p.unwind) log(`注意: 境界をまたぐため巻き戻し ${f1(p.travelDeg)}°`, 'warn');
  return sendCmd(p.cmd, { az: p.az, phi: p.phi });
}

async function stopAll(reason = '停止ボタン') {
  if (auto) auto.abort = true;
  if (estCmd !== null) estTarget = estCmd;          // 推定もその場で止める
  if (connected) {
    await publish(M.HOLD_MESSAGE);
    if (estCmd !== null) lastCmd = estCmd;         // ATOM はほぼこの位置で止まる（推定）
  }
  log(`停止: ${reason}`, 'warn');
  render();
  updateEnable();
}

// ---------- 自動運転 ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitArrival(run) {
  const dist = Math.abs((estTarget ?? 0) - (estCmd ?? estTarget ?? 0));
  const limit = performance.now() + (dist / Math.max(estRate, 0.1)) * 1000 + 5000;
  while (!run.abort && connected) {
    if (estCmd === null || Math.abs(estCmd - estTarget) < 1e-6) break;
    if (performance.now() > limit) { log('自動運転: 到達の推定がタイムアウト', 'warn'); break; }
    await sleep(100);
  }
  for (let t = 0; t < DWELL_MS && !run.abort && connected; t += 100) await sleep(100);   // 待ち時間も中断できる
  return !run.abort && connected;
}

async function runAuto(label, steps) {
  if (auto) return;
  const run = { abort: false, label };
  auto = run;
  el.autoMsg.textContent = `${label} 実行中`;
  log(`自動運転開始: ${label}`, 'ok');
  updateEnable();
  try {
    for (const [i, step] of steps.entries()) {
      if (run.abort || !connected) break;
      el.autoMsg.textContent = `${label} ${i + 1}/${steps.length}：${step.text}`;
      const ok = await sendCmd(step.cmd, { az: step.az, phi: step.phi, force: true });
      if (!ok) { log('自動運転: 送信できなかったため中止', 'warn'); break; }
      if (!(await waitArrival(run))) break;
    }
  } finally {
    log(`自動運転終了: ${label}${run.abort ? '（中止）' : ''}`, run.abort ? 'warn' : 'ok');
    el.autoMsg.textContent = run.abort ? '中止しました' : '完了';
    auto = null;
    el.arm.checked = false;                        // 毎回、明示的に許可し直す
    updateEnable();
  }
}

function startSweep() {
  const phis = M.sweepPhis(S);
  if (!phis) { log('スイープ不可: 現在の校正では 0〜360° が指令値の範囲に入りません', 'err'); return; }
  const steps = [];
  for (const phi of phis) {
    const p = M.planPhi(phi, S);
    if (!p.ok) { log(`スイープ不可: 文字盤角 ${phi}° が範囲外`, 'err'); return; }
    steps.push({ cmd: p.cmd, az: p.az, phi, text: `文字盤角 ${phi}°` });
  }
  runAuto('360° スイープ', steps);
}

function startRoundTrip() {
  const a = parseAz(el.rtA.value), b = parseAz(el.rtB.value);
  const n = Number(el.rtN.value);
  if (a === null || b === null || !Number.isInteger(n) || n < 1 || n > 20) {
    log('往復運転: A・B は 0〜360、回数は 1〜20 の整数', 'warn');
    return;
  }
  const pa = M.planAzimuth(a, { ...S, overlap: 'fixed' }), pb = M.planAzimuth(b, { ...S, overlap: 'fixed' });
  if (!pa.ok || !pb.ok) { log('往復運転: A または B が範囲外', 'err'); return; }
  const steps = [];
  for (let i = 0; i < n; i++) {
    steps.push({ cmd: pa.cmd, az: pa.az, phi: pa.phi, text: `A ${a}°` });
    steps.push({ cmd: pb.cmd, az: pb.az, phi: pb.phi, text: `B ${b}°` });
  }
  runAuto(`往復 ${a}° ⇄ ${b}° ×${n}`, steps);
}

// ---------- 推定位置の更新（計算のみ） ----------
let lastTick = performance.now();
setInterval(() => {
  const now = performance.now();
  const dt = (now - lastTick) / 1000;
  lastTick = now;
  if (estTarget === null) return;
  const next = M.stepEstimate(estCmd, estTarget, estRate, dt);
  if (next !== estCmd) {
    estCmd = next;
    render();
  }
}, 50);

// ---------- 校正 ----------
function fillCalForm() {
  for (const k of CAL_KEYS) $('c-' + k).value = S[k] === null || S[k] === undefined ? '' : String(S[k]);
  $('c-overlap').value = S.overlap;
  el.invert.checked = S.invert;
  el.speed.value = String(S.speedDegS);
  el.speedVal.textContent = `${S.speedDegS}°/s`;
  const cov = M.coverage(S);
  el.calMsg.textContent = `文字盤の届く範囲 ${f1(cov.phiMin)}〜${f1(cov.phiMax)}°（${cov.full360 ? '360° 可' : '360° に足りません'}、重なり ${f1(cov.overlapDeg)}°）。原点の指令値 ${f2(M.originCmd(S))}、指令 1 あたり ${M.degPerCmd(S).toFixed(3)}°`;
}

function applyCal(candidate, note) {
  const errs = M.validateSettings(candidate);
  if (errs.length) {
    el.calMsg.textContent = '適用できません: ' + errs.join(' / ');
    log('校正: ' + errs.join(' / '), 'err');
    return false;
  }
  S = candidate;
  saveSettings();
  fillCalForm();
  updateWindowNote();
  render();
  log(`校正を適用: ${note}`, 'ok');
  return true;
}

function readCalForm() {
  const c = { ...S };
  for (const k of CAL_KEYS) {
    const t = $('c-' + k).value.trim();
    c[k] = k === 'originCmd' && t === '' ? null : Number(t);
  }
  c.overlap = $('c-overlap').value;
  c.invert = el.invert.checked;
  return c;
}

// ---------- MQTT ----------
function forgetPassword(target) {
  if (target?.options) {
    target.options.password = undefined;
    if (target.options.wsOptions) target.options.wsOptions = undefined;
  }
}

function onLinkLost(why) {
  if (auto) { auto.abort = true; log('自動運転を中止（通信切断）', 'warn'); }
  connected = false;
  centered = false;                                  // 再接続後は「中央へ」からやり直す
  if (estCmd !== null) estTarget = estCmd;
  log(why, 'warn');
}

function connect() {
  if (client) return;
  if (typeof window.mqtt?.connect !== 'function') {
    log('MQTT.js を読み込めていません（vendor/ の配置を確認）', 'err');
    setStatus('error', 'エラー');
    return;
  }
  const password = el.password.value;
  if (password === '') { log('パスワードを入力してください', 'warn'); el.password.focus(); return; }
  setStatus('connecting', '接続中…');
  log(`接続開始 ${BROKER_URL} user=${USERNAME}`);
  const target = window.mqtt.connect(BROKER_URL, {
    protocolVersion: 4, clientId, username: USERNAME, password, clean: true, keepalive: 30,
    connectTimeout: CONNECT_TIMEOUT_MS, reconnectPeriod: 0, resubscribe: false, timerVariant: 'native',
  });
  client = target;
  let opened = false;
  target.on('connect', () => {
    opened = true;
    connected = true;
    el.password.value = '';
    setStatus('connected', '接続済み');
    log('接続成功。最初に「中央へ」を押してください', 'ok');
    if (el.subStatus.checked) {
      target.subscribe(STATUS_TOPIC, { qos: 0 }, (err, granted) => {
        const code = granted?.[0]?.qos;
        if (err || code === 128) log(`状態トピックを購読できません（ACL を確認）`, 'warn');
        else log(`購読 ${STATUS_TOPIC}`, 'ok');
      });
    }
  });
  target.on('message', (topic, payload) => {
    const text = new TextDecoder().decode(payload).slice(0, 300);
    log(`受信 ${topic} ${text}`, 'rx');
  });
  target.on('error', (error) => {
    const code = error?.code;
    log('エラー: ' + (code === 4 ? 'ユーザー名またはパスワードが正しくない（code 4）' : code === 5 ? '認可されていない（code 5）' : (error?.message || String(error))), 'err');
    setStatus('error', code === 4 || code === 5 ? '認証エラー' : 'エラー');
    target.end(true);
  });
  target.on('close', () => {
    const wasError = el.status.dataset.state === 'error';
    onLinkLost(opened ? '接続が切断されました。新しい動作は始めません' : '接続を確立できませんでした');
    forgetPassword(target);
    if (client === target) client = null;
    setStatus(wasError ? 'error' : 'idle', wasError ? el.status.textContent : '未接続');
  });
  target.on('end', () => { forgetPassword(target); if (client === target) client = null; updateEnable(); });
}

function disconnect() {
  const target = client;
  if (!target) return;
  if (auto) auto.abort = true;
  log('切断を要求しました');
  target.end(false, () => {
    forgetPassword(target);
    if (client === target) client = null;
    onLinkLost('切断完了');
    setStatus('idle', '未接続');
  });
}

// ---------- イベント ----------
M.STAGES.forEach((st) => {
  const o = document.createElement('option');
  o.value = String(st.id);
  o.textContent = st.label;
  el.stage.append(o);
});
el.stage.value = String(S.stage);
el.stage.addEventListener('change', () => {
  S = { ...S, stage: Number(el.stage.value) };
  log(`試験段階: ${M.stageOf(S).label}`);
  updateWindowNote();
  updateEnable();
});
el.connect.addEventListener('click', connect);
el.disconnect.addEventListener('click', disconnect);
el.stop.addEventListener('click', () => stopAll());
el.center.addEventListener('click', sendCenter);
el.stepMinus.addEventListener('click', () => sendStep(-1));
el.stepPlus.addEventListener('click', () => sendStep(+1));
el.azSlider.addEventListener('input', () => { el.azSliderVal.textContent = `${el.azSlider.value}°`; });
el.azSlider.addEventListener('change', () => sendAzimuth(Number(el.azSlider.value)));
el.azBtns.forEach((b) => b.addEventListener('click', () => sendAzimuth(Number(b.dataset.az))));
el.azSend.addEventListener('click', () => {
  const v = parseAz(el.azInput.value);
  if (v === null) { el.azMsg.textContent = '0〜360 の数値を入力してください。'; return; }
  sendAzimuth(v);
});
el.azInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !el.azSend.disabled) el.azSend.click(); });
el.speed.addEventListener('input', () => { el.speedVal.textContent = `${el.speed.value}°/s`; });
el.speed.addEventListener('change', () => {
  const c = { ...S, speedDegS: Number(el.speed.value) };
  if (applyCal(c, `回転速度 ${c.speedDegS}°/s（次の指令から有効）`)) estRate = auto ? estRate : M.speedCmdPerSec(S);
});
el.arm.addEventListener('change', () => { log(el.arm.checked ? '自動運転を許可' : '自動運転の許可を解除', el.arm.checked ? 'warn' : ''); updateEnable(); });
el.sweep.addEventListener('click', startSweep);
el.roundtrip.addEventListener('click', startRoundTrip);
el.calApply.addEventListener('click', () => applyCal(readCalForm(), '入力値'));
el.calReset.addEventListener('click', () => applyCal({ ...M.DEFAULTS, stage: S.stage }, '初期値'));
el.calOrigin.addEventListener('click', () => {
  if (lastCmd === null) return;
  applyCal({ ...readCalForm(), originCmd: Math.round(lastCmd * 100) / 100 }, `原点＝指令 ${f2(lastCmd)}（北の目印が指標に合っている前提）`);
});
$('clear-log').addEventListener('click', () => { el.log.textContent = ''; });
window.addEventListener('pagehide', () => { if (client) client.end(true); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden && auto) { auto.abort = true; log('画面が非表示になったため自動運転を中止', 'warn'); }
});
document.addEventListener('securitypolicyviolation', (e) => log(`CSP によりブロック: ${e.violatedDirective} ${e.blockedURI}`, 'err'));

drawTicks();
fillCalForm();
updateWindowNote();
render();
setStatus('idle', '未接続');
log('ページ読込。接続・送信・自動運転はすべて手動です。');
