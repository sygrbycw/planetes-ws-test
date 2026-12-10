// Mark 1 の目視校正。実物の目印を見ながら指令値を微調整し、合った位置を記録して原点・回転倍率を算出する。
// 送信は mqtt-link.js の手動送信（最大 5 回/秒）を使う。連動（自動送信）中は使えない。
import { hw } from './mqtt-link.js?v=nav3-std1';
import * as N from './nav-mapping.js?v=nav3-std1';
import * as D from './dial-mapping.js';
import * as C from './calib-store.js?v=nav3-std1';
import { openSheet, closeSheet } from './sheet.js?v=ui1-8-full1';

const CAL_SPEED_DEG_S = 60;     // 校正中の文字盤の速さ（°/秒）。ナビより遅く
const DWELL_MS = 2500;          // 確認テスト：到着後に止まって見せる時間
const STEPS = [0.25, 0.5, 1, 2];

const byId = (id) => document.getElementById(id);
const el = {
  dialog: byId('cal-dialog'), title: byId('cal-title'), open: byId('nav-calibrate'), close: byId('cal-close'),
  settingsDialog: byId('settings-dialog'),
  state: byId('cal-state'), stop: byId('cal-stop'),
  route: byId('cal-route'), angles: [...document.querySelectorAll('#cal-dialog button[data-angle]')],
  minus: byId('cal-minus'), plus: byId('cal-plus'), step: byId('cal-step'),
  readout: byId('cal-readout'), record: byId('cal-record'), points: byId('cal-points'), clear: byId('cal-clear'),
  flip: byId('cal-flip'), fit: byId('cal-fit'), piecewise: byId('cal-piecewise'), save: byId('cal-save'), revert: byId('cal-revert'),
  tests: [...document.querySelectorAll('#cal-dialog button[data-test]')], testMsg: byId('cal-test-msg'),
  msg: byId('cal-msg'),
};

let saved = hw.settings();     // 保存済みの設定（元に戻す用）
let trial = { ...saved };      // 試用中の設定（記録するたびにあてはめ直す。保存するまで本体には効かない）
let points = [];               // 記録した点 [{ dir, cmd }]
let cmd = null;                // 最後に送った指令値
let est = null;                // 推定位置
let target = null;             // { label, dir } 最後に選んだ目標の向き（連続角）
let test = null;               // 確認テストの実行状態 { abort }
let centered = false;
let delayed = null;            // 中央へを送った後、目標を送るまでのタイマー
let invertOverride = null;     // 「回転方向が逆」で反転した向き（記録が足りないときの計画用）
let fitButtons = { save: false, clear: false, piecewise: false };   // 算出結果に応じたボタンの状態
let testSettings = null;       // 確認テスト中は開始時の設定で計画する（途中で校正が変わっても動きを変えない）

const f1 = (x) => (Number.isFinite(x) ? (Math.round(x * 10) / 10).toFixed(1) : '—');
const f2 = (x) => (Number.isFinite(x) ? (Math.round(x * 100) / 100).toFixed(2) : '—');
const spdOf = (s) => Math.min(200, Math.max(1, Math.round((CAL_SPEED_DEG_S / D.degPerCmd(s)) * 100) / 100));

function setText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

// ---------- 送信 ----------
function sendCmd(next, info, keep = false) {
  const s = testSettings ?? trial;
  // 安全な可動範囲の外には出さない（丸めた後も範囲内になるよう、内側の 0.01 刻みで制限）
  const lo = Math.ceil(s.cmdMin * 100) / 100;
  const hi = Math.floor(s.cmdMax * 100) / 100;
  const a = Math.min(hi, Math.max(lo, Math.round(next * 100) / 100));
  const spd = spdOf(s);
  const msg = { v: 1, s: 'ok', a, spd };
  if (target) msg.h = Math.round(target.dir * 10) / 10;
  if (!hw.send(msg, info, { keep })) {
    setText(el.msg, '送れません。接続して、針の連動を止めてください。');
    return false;
  }
  est = N.retarget(est, msg.a, spd, performance.now());
  cmd = msg.a;
  render();
  return true;
}

function sendCenter() {
  target = null;
  est = null;
  centered = sendCmd(N.CENTER_CMD, ' · 校正：中央へ', true);   // 後の指令で上書きさせない
}

// 向き a（0〜360）の目標を、回り方に合わせて可動範囲内の連続角にする。
function planAngle(a, route) {
  const s = testSettings ?? trial;
  const cands = [];
  for (let k = -2; k <= 2; k++) {
    const dir = (a % 360) + 360 * k;
    const c = N.dirToCmd(dir, s);
    if (c >= s.cmdMin - 1e-9 && c <= s.cmdMax + 1e-9) cands.push({ dir, cmd: c });
  }
  if (!cands.length) return null;
  const want = route === 'cw' ? a : route === 'ccw' ? a - 360 : null;
  const ref = Number.isFinite(est?.target) ? N.cmdToDir(est.target, s) : 0;
  const key = (c) => (want === null ? Math.abs(c.dir - ref) : Math.abs(c.dir - want));
  // 同じ距離なら右回り側（dir が大きい方）を選ぶ
  const pick = cands.reduce((b, c) => (key(c) < key(b) - 1e-9 || (Math.abs(key(c) - key(b)) <= 1e-9 && c.dir > b.dir) ? c : b));
  const note = want !== null && Math.abs(pick.dir - want) > 0.5 ? `（${f1(want)}° は届かないため ${f1(pick.dir)}° の位置）` : '';
  return { ...pick, note };
}

function goAngle(a, label, route = el.route.value) {
  if (!centered) {
    // ファームウェアは起動後の最初の指令を 90±10 だけ受け付ける。中央へを確実に送ってから目標へ。
    sendCenter();
    if (!centered) return null;
    clearTimeout(delayed);
    delayed = setTimeout(() => { delayed = null; goAngle(a, label, route); }, 450);
    return planAngle(a, route);
  }
  // 中央へを待っている間に別の向きが押されたら、最後に押した向きを優先する
  clearTimeout(delayed);
  delayed = null;
  const p = planAngle(a, route);
  if (!p) {
    setText(el.msg, `${label} は可動範囲の外です。`);
    return null;
  }
  target = { label, dir: p.dir };
  sendCmd(p.cmd, ' · 校正：' + label);
  setText(el.msg, p.note ? label + ' ' + p.note : '');
  return p;
}

// ---------- 記録とあてはめ ----------
function refit(note) {
  const fit = N.fitCalibration(points);
  // 0° の 1 点だけ：倍率・方向は今の値（標準プロファイルなど）のまま、正面だけを合わせ直す
  if (!fit.ok && points.length === 1 && Math.abs(points[0].dir) < 0.5) {
    const next = C.withFront(saved, points[0].cmd);
    if (!N.validateNav(next).length) {
      trial = next;
      renderFit({ ok: false, originOnly: true, reason: '' }, note);
      return;
    }
  }
  if (!fit.ok) {
    trial = { ...saved, invert: invertOverride ?? saved.invert, calPoints: points, usePiecewise: false };
    renderFit(fit, note);
    return;
  }
  const usePw = el.piecewise.checked && N.piecewiseTable(points, fit.slope).ok;
  const next = N.applyFit(saved, fit, points, usePw);
  const errs = N.validateNav(next);
  if (errs.length) {
    renderFit({ ok: false, reason: errs[0] }, note);
    return;
  }
  trial = next;
  // 0° と ±180° だけでは回転方向が決まらない（180° はどちら回りでも同じ位置）
  const ambiguous = points.every((p) => Math.abs(((p.dir % 180) + 180) % 180) < 0.5 || Math.abs(((p.dir % 180) + 180) % 180 - 180) < 0.5);
  renderFit(fit, (note ? note + ' ' : '') + (ambiguous ? '90° を押して、目印が右（時計回り）へ動くか確かめてください。左へ動いたら「回転方向が逆」を押します。' : ''));
}

// 回転方向を取り違えていたとき：±180° の記録だけ符号を入れ替える（0°・90° などは目視で合わせた正しい向き）
function flipDirection() {
  const is180 = (d) => Math.abs(Math.abs(((d + 180) % 360 + 360) % 360 - 180) - 180) < 0.5;
  points = points.map((p) => (is180(p.dir) ? { dir: -p.dir, cmd: p.cmd } : p)).sort((a, b) => a.dir - b.dir);
  invertOverride = !(trial.invert);
  target = null;
  refit('回転方向を反転しました。もう一度 90° で確かめてください。');
}

function record() {
  if (!target || !Number.isFinite(cmd)) {
    setText(el.msg, '先に 0°・180° などの向きを選び、目印を合わせてください。');
    return;
  }
  const dir = Math.round(target.dir * 1000) / 1000;
  points = points.filter((p) => Math.abs(p.dir - dir) > 0.01).concat({ dir, cmd });
  points.sort((a, b) => a.dir - b.dir);
  refit(`${target.label}（${f1(dir)}°）を指令 ${f2(cmd)} として記録しました。`);
}

function renderFit(fit, note) {
  el.points.replaceChildren(...points.map((p) => {
    const li = document.createElement('li');
    const r = fit.ok ? fit.residuals.find((x) => Math.abs(x.dir - p.dir) < 1e-6) : null;
    const span = document.createElement('span');
    span.textContent = `${f1(p.dir)}° → 指令 ${f2(p.cmd)}` + (r ? `（直線とのずれ ${r.errDeg >= 0 ? '+' : ''}${f1(r.errDeg)}°）` : '');
    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = '削除';
    del.addEventListener('click', () => {
      points = points.filter((x) => x !== p);
      refit(`${f1(p.dir)}° の記録を削除しました。`);
    });
    li.append(span, del);
    return li;
  }));
  const distinct = new Set(points.map((p) => p.dir)).size;
  fitButtons = { save: Boolean(fit.ok || fit.originOnly), clear: points.length > 0, piecewise: fit.ok && distinct >= 3 };
  el.piecewise.disabled = !fitButtons.piecewise;
  if (el.piecewise.disabled) el.piecewise.checked = false;
  if (fit.ok) {
    const c = N.coverageInfo(trial);
    setText(el.fit, `算出結果（試用中・未保存）：原点（正面）＝指令 ${f2(fit.originCmd)}、指令 1 あたり ${fit.degPerCmd.toFixed(3)}°`
      + `（以前 ${D.degPerCmd(saved).toFixed(3)}°）、${fit.invert ? '指令を増やすと反時計回り' : '指令を増やすと時計回り'}。`
      + `記録点の最大のずれ ${f1(fit.maxErrDeg)}°${trial.usePiecewise ? '（区分補正で 0° にします）' : ''}。`
      + `届く範囲 ${f1(c.lo)}〜${f1(c.hi)}°、巻き戻しの向き ${f1(c.seamDeg)}°。`);
  } else if (fit.originOnly) {
    setText(el.fit, `正面だけを合わせます（試用中・未保存）：正面＝指令 ${f2(points[0].cmd)}、指令 1 あたり ${D.degPerCmd(trial).toFixed(3)}°（今の値のまま）。`
      + '倍率も測り直すときは 180° も記録します。');
  } else {
    setText(el.fit, points.length ? '算出できません：' + fit.reason : '0° と 180° で目印を合わせて記録すると、原点と回転倍率を算出します。');
  }
  el.save.disabled = !(fit.ok || fit.originOnly);
  el.clear.disabled = points.length === 0;
  setText(el.msg, note ?? '');
  render();
}

// ---------- 確認テスト ----------
const TESTS = {
  cw: { label: '右回り一周', seq: [0, 90, 180, 270, 360], route: 'near' },
  ccw: { label: '左回り一周', seq: [0, 270, 180, 90, 0], route: 'near' },
  rt90: { label: '0°⇄90° 往復', seq: [0, 90, 0, 90, 0, 90, 0], route: 'near' },
  rt180: { label: '0°⇄180° 往復', seq: [0, 180, 0, 180, 0], route: 'near' },
  mid: { label: '中間角度 45°刻み', seq: [0, 45, 90, 135, 180, 225, 270, 315, 360], route: 'near' },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runTest(id) {
  const t = TESTS[id];
  if (!t || test) return;
  const run = { abort: false };
  test = run;
  testSettings = { ...trial };
  render();
  try {
    if (!centered) { sendCenter(); await sleep(1500); }
    for (let i = 0; i < t.seq.length; i++) {
      if (run.abort) return;
      const a = t.seq[i];
      const prevCmd = cmd;
      const p = goAngle(a, `${a}°`, t.route);
      if (!p) return;
      const travelMs = Number.isFinite(prevCmd) ? (Math.abs(p.cmd - prevCmd) / spdOf(trial)) * 1000 : 1500;
      setText(el.testMsg, `${t.label}：${i + 1}/${t.seq.length} ${a}° へ移動中…`);
      await sleep(travelMs + 300);
      if (run.abort) return;
      setText(el.testMsg, `${t.label}：${i + 1}/${t.seq.length} ${a}°（${f1(p.dir)}°）で停止中 — 目印と目盛りのずれを確認`);
      await sleep(DWELL_MS);
    }
    setText(el.testMsg, `${t.label}：完了。戻ったときの位置のずれ（往復の差）も確認してください。`);
  } finally {
    if (test === run) { test = null; testSettings = null; }
    render();
  }
}

function stopAll(note) {
  if (test) test.abort = true;
  test = null;
  testSettings = null;
  clearTimeout(delayed);
  delayed = null;
  hw.hold();
  if (est) {
    const now = performance.now();
    const c = N.estimateAt(est, now);
    est = { cmd: c, target: c, at: now, rate: est.rate };
    cmd = Math.round(c * 100) / 100;
  }
  setText(el.testMsg, note ?? '停止しました。');
  render();
}

// ---------- 表示 ----------
function render() {
  const ready = hw.isReady();
  const conn = hw.isConnected();
  setText(el.state, !conn ? '未接続：設定の「ハードウェア連動」で接続してください。'
    : !ready ? '針の連動中：校正を始めると連動を止めます。'
      : test ? '確認テスト中' : '接続済み · 校正できます');
  const busy = Boolean(test);
  for (const b of [...el.angles, el.minus, el.plus]) b.disabled = !ready || busy;
  for (const b of el.tests) b.disabled = !ready || busy;
  el.record.disabled = !ready || busy || !target || !Number.isFinite(cmd);
  el.stop.disabled = !conn;
  // 確認テスト中は校正値を変える操作をさせない
  for (const b of [el.clear, el.piecewise, el.save, el.revert, el.flip, ...el.points.querySelectorAll('button')]) {
    if (busy) b.disabled = true;
  }
  if (!busy) {
    el.save.disabled = !fitButtons.save;
    el.clear.disabled = !fitButtons.clear;
    el.piecewise.disabled = !fitButtons.piecewise;
    el.flip.disabled = false;
    el.revert.disabled = false;
    for (const b of el.points.querySelectorAll('button')) b.disabled = false;
  }
  const now = performance.now();
  const e = N.estimateAt(est, now);
  const dirNow = Number.isFinite(cmd) ? N.cmdToDir(cmd, trial) : null;
  setText(el.readout, Number.isFinite(cmd)
    ? `目標 ${target ? target.label + '（' + f1(target.dir) + '°）' : '中央'} · 指令 ${f2(cmd)}（${Math.round(D.cmdToPulseUs(cmd, trial))} µs） · 今の校正での角度 ${f1(dirNow)}°`
      + (Number.isFinite(e) && Math.abs(e - cmd) > 0.05 ? ' · 移動中' : '')
    : '向きのボタンを押すと、まず中央（指令 90）へ動かします。');
  setText(el.record, target ? `この位置を ${target.label}（${f1(target.dir)}°）として記録` : '位置を記録');
}

// ---------- イベント ----------
el.open.addEventListener('click', () => {
  saved = hw.settings();
  trial = { ...saved };
  points = [...(saved.calPoints ?? [])];
  el.piecewise.checked = Boolean(saved.usePiecewise);
  cmd = null; est = null; target = null; centered = false; invertOverride = null;
  hw.stopTracking();
  closeSheet(el.settingsDialog);
  setTimeout(() => openSheet(el.dialog, el.title), 240);
  refit();
});
el.close.addEventListener('click', () => {
  if (test || delayed) stopAll('閉じたため停止しました。');
  closeSheet(el.dialog);
});
el.dialog.addEventListener('cancel', () => { if (test || delayed) stopAll(); });
el.flip.addEventListener('click', flipDirection);
el.stop.addEventListener('click', () => stopAll());
for (const b of el.angles) {
  b.addEventListener('click', () => { const a = Number(b.dataset.angle); goAngle(a, `${a}°`); });
}
for (const b of el.tests) b.addEventListener('click', () => runTest(b.dataset.test));
el.step.replaceChildren(...STEPS.map((v) => {
  const o = document.createElement('option');
  o.value = String(v);
  o.textContent = `${v}（約 ${f1(v * D.degPerCmd(trial))}°）`;
  return o;
}));
el.step.value = '0.5';
const nudge = (sign) => {
  if (!Number.isFinite(cmd)) { setText(el.msg, '先に向きのボタンで動かしてください。'); return; }
  sendCmd(cmd + sign * Number(el.step.value), ` · 校正：${sign > 0 ? '+' : '−'}${el.step.value}`);
};
el.minus.addEventListener('click', () => nudge(-1));
el.plus.addEventListener('click', () => nudge(+1));
el.record.addEventListener('click', record);
el.clear.addEventListener('click', () => { points = []; refit('記録をすべて消しました（保存済みの値は変わりません）。'); });
el.piecewise.addEventListener('change', () => refit(el.piecewise.checked ? '区分補正を試用中です。中間角度で確かめてください。' : '直線の補正に戻しました。'));
el.save.addEventListener('click', () => {
  const errs = hw.save({ ...trial }, '目視校正');
  if (errs.length) { setText(el.msg, '保存できません：' + errs[0]); return; }
  saved = hw.settings();
  setText(el.msg, '保存しました。本体アプリのナビにこの校正値が使われます（前の値は「校正データ」の履歴に退避）。');
});
el.revert.addEventListener('click', () => {
  invertOverride = null;
  trial = { ...saved };
  points = [...(saved.calPoints ?? [])];
  el.piecewise.checked = Boolean(saved.usePiecewise);
  refit('保存済みの値に戻しました。');
});
window.addEventListener('planetes:hw-state', () => {
  if (!hw.isConnected()) {
    if (test) test.abort = true;
    clearTimeout(delayed);
    delayed = null;
    centered = false;
  }
  render();
});
setInterval(() => { if (el.dialog.open) render(); }, 300);
render();
