// Mark 1（全方位の回転文字盤）用：本体アプリの「針の相対角」→ ATOM Lite への指令値。
// DOM・MQTT に依存しない純粋関数（tests/nav-mapping.test.mjs で検証）。
//
// 角度の定義
//   相対角 δ   : 本体アプリの針。端末上端（＝箱の正面）を 0°、時計回りが正。
//   文字盤角 φ : 文字盤の目印が、筐体の指標から時計回りに何度回ったか（dial-mapping.js と同じ。360° を超えてもよい）。
//   正面オフセット f : 筐体の指標が、箱の正面から時計回りに何度の位置にあるか（既定 0 ＝ 指標が正面）。
//   目印の向き（正面基準）＝ φ + f  →  目標の φ ＝ δ − f （＋360 の整数倍）
//
// 文字盤は有限の可動範囲（約 387°）なので、同じ向きを指す φ が 1 つか 2 つ（重なり部分）ある。
// 範囲内に候補が 2 つあるときは、今の位置に近い方を選ぶ（＝連続して追従し、端に来たときだけ巻き戻す）。
import * as D from './dial-mapping.js';
import { MAX_ACCURACY, MAX_SENSOR_AGE_MS, MAX_POSITION_AGE_MS } from './mqtt-mapping.js';

export const CENTER_CMD = D.CENTER_CMD;

// 本体アプリ側の既定値。校正値（cmdMin〜pulseMaxUs・originCmd・invert）は試験アプリと同じ意味。
// originCmd の既定 90：「指令 90 で目印が指標を指す」と仮定（未校正）。試験アプリの校正値を読み込むと置き換わる。
export const NAV_DEFAULTS = Object.freeze({
  ...D.DEFAULTS,
  originCmd: 90,
  stage: 5,               // 本体アプリは試験段階を使わない（全範囲。上下限は cmdMin〜cmdMax）
  overlap: 'nearest',
  frontOffsetDeg: 0,
  speedDegS: 120,         // 文字盤の回転速度（度/秒）
  deadbandDeg: 1.5,       // 送信を省く変化量（文字盤の度）
  smoothingMs: 150,       // 方位の平滑化の時定数（0 で平滑化なし）
});

// 校正値として保存・読み込みする項目（試験アプリの保存内容と共通の名前）
export const CAL_KEYS = ['cmdMin', 'cmdMax', 'calCmdA', 'calCmdB', 'calSpanDeg', 'originCmd', 'invert', 'gain', 'trimDeg', 'pulseMinUs', 'pulseMaxUs'];
export const NAV_KEYS = [...CAL_KEYS, 'frontOffsetDeg', 'speedDegS', 'deadbandDeg', 'smoothingMs'];

const mod360 = (x) => ((x % 360) + 360) % 360;
export const signed180 = (x) => mod360(x + 180) - 180;   // → [-180, 180)

export function validateNav(s) {
  const errs = D.validateSettings({ ...s, stage: 5, overlap: 'nearest' });
  if (!(Number.isFinite(s.frontOffsetDeg) && Math.abs(s.frontOffsetDeg) <= 180)) errs.push('正面オフセットは −180〜180°');
  if (!(Number.isFinite(s.smoothingMs) && s.smoothingMs >= 0 && s.smoothingMs <= 1000)) errs.push('平滑化は 0〜1000 ms');
  if (s.originCmd === null || s.originCmd === undefined) errs.push('原点の指令値を入力してください');
  if (errs.length) return errs;
  // 送信開始時の「中央へ」（指令 90）が上下限の内側にあること
  if (!(s.cmdMin <= CENTER_CMD && CENTER_CMD <= s.cmdMax)) errs.push('指令の下限〜上限に 90 を含めてください');
  // ファームウェアの速度の受付範囲（1〜200 指令/秒）に収まること
  const spd = D.speedCmdPerSec(s);
  if (!(spd >= 1 && spd <= 200)) errs.push(`回転速度が指令値で ${spd.toFixed(2)}/秒になり、ファームウェアの範囲（1〜200）外です`);
  return errs;
}

// 保存値・試験アプリの値を、本体アプリの設定に変換する（足りない項目は既定値）。
export function mergeNav(base, saved, keys = NAV_KEYS) {
  const out = { ...base };
  if (saved && typeof saved === 'object') {
    for (const k of keys) if (k in saved) out[k] = saved[k];
  }
  // 試験アプリの「自動（null）」原点は、φ=180 を指令 90 に置く計算値に変換して固定する。
  if (out.originCmd === null || out.originCmd === undefined) out.originCmd = D.originCmd({ ...out, originCmd: null });
  return out;
}

// 文字盤が届く「目印の向き（正面基準、時計回り）」の範囲と、巻き戻しが起きる向き。
export function coverageInfo(s) {
  const a = D.cmdToPhi(s.cmdMin, s) + s.frontOffsetDeg;
  const b = D.cmdToPhi(s.cmdMax, s) + s.frontOffsetDeg;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const span = hi - lo;
  // 端（可動範囲の両端）の向きの中間 ＝ 巻き戻しが起きる向き
  const seam = signed180((lo + hi) / 2 + 180);
  const center = signed180(D.cmdToPhi(CENTER_CMD, s) + s.frontOffsetDeg);
  return { lo, hi, span, full360: span >= 360 - 1e-6, overlapDeg: Math.max(0, span - 360), seamDeg: seam, centerDeg: center };
}

// 相対角 δ を指令値にする。currentCmd は直前に送った指令値（不明なら null）。
export function planRelative(delta, s, currentCmd = null) {
  if (!Number.isFinite(delta)) return { ok: false, reason: 'invalid' };
  const base = signed180(delta - s.frontOffsetDeg);
  const cands = [];
  for (let k = -2; k <= 2; k++) {
    const phi = base + 360 * k;
    const cmd = D.phiToCmd(phi, s);
    if (cmd >= s.cmdMin - 1e-9 && cmd <= s.cmdMax + 1e-9) cands.push({ phi, cmd });
  }
  if (!cands.length) return { ok: false, reason: 'out_of_range', delta };
  const ref = Number.isFinite(currentCmd) ? currentCmd : CENTER_CMD;
  const pick = cands.reduce((best, c) => (Math.abs(c.cmd - ref) < Math.abs(best.cmd - ref) ? c : best));
  // 実際の移動量が、最短の向きの差より大きい＝巻き戻し
  let unwind = false;
  if (Number.isFinite(currentCmd)) {
    const travel = D.cmdToPhi(pick.cmd, s) - D.cmdToPhi(currentCmd, s);
    unwind = Math.abs(travel) > 180 + 1e-6;
  }
  return { ok: true, delta: signed180(delta), phi: pick.phi, cmd: pick.cmd, unwind };
}

// 角度の平滑化（円周上の指数移動平均）。prev = { angle, at } または null。
export function smoothAngle(prev, angle, now, tauMs) {
  if (!Number.isFinite(angle)) return null;
  if (!prev || !Number.isFinite(prev.angle) || !(tauMs > 0)) return { angle: mod360(angle), at: now };
  const dt = Math.max(0, now - prev.at);
  if (dt > 1000) return { angle: mod360(angle), at: now };    // 間が空いたら追従し直す
  const k = 1 - Math.exp(-dt / tauMs);
  const diff = signed180(angle - prev.angle);
  return { angle: mod360(prev.angle + k * diff), at: now };
}

// 文字盤の推定位置（ファームウェアと同じ速度制限で、最後に送った目標へ近づける計算。実測ではない）。
// est = { cmd, target, at, rate }（rate は指令値/秒）。目標を送るたびに retarget で更新する。
export function estimateAt(est, now) {
  if (!est || !Number.isFinite(est.cmd)) return null;
  const dt = Math.max(0, (now - est.at) / 1000);
  return D.stepEstimate(est.cmd, est.target, est.rate, dt);
}
export function retarget(est, target, rate, now) {
  const cmd = estimateAt(est, now);
  return { cmd: cmd ?? target, target, at: now, rate };
}

// 'planetes:needle' の detail から、送るメッセージを決める。
// state: { smooth, lastCmd } 呼び出し側が保持する。戻り値の state を次回に渡す。
// lastCmd には「最後に送った目標」ではなく「推定の現在位置」を渡す（巻き戻し途中に向きが戻ったとき、近い側を選べるように）。
export function decideNav(detail, s, state, now) {
  const st = state ?? { smooth: null, lastCmd: null };
  const status = (code) => ({ message: { v: 1, s: code }, state: { ...st, smooth: null }, plan: null });
  if (!detail) return status('no_heading');
  const { angle } = detail;
  if (angle === null || !Number.isFinite(angle)) {
    if (!detail.hasDestination) return status('no_destination');
    if (!detail.positionOk) return status('no_position');
    return status('no_heading');
  }
  const { accuracy } = detail;
  if (!(Number.isFinite(accuracy) && accuracy >= 0 && accuracy <= MAX_ACCURACY)) return status('low_accuracy');
  if (!Number.isFinite(detail.sensorTimestamp) || now - detail.sensorTimestamp > MAX_SENSOR_AGE_MS) return status('no_heading');
  if (!Number.isFinite(detail.positionTimestamp) || now - detail.positionTimestamp > MAX_POSITION_AGE_MS) return status('stale_position');
  if (detail.lowGpsAccuracy) return status('near_destination');

  const smooth = smoothAngle(st.smooth, angle, now, s.smoothingMs);
  const plan = planRelative(smooth.angle, s, st.lastCmd);
  if (!plan.ok) return { message: { v: 1, s: 'out_of_range' }, state: { ...st, smooth }, plan };
  const message = D.buildMessage(plan.cmd, s, plan.delta);
  return { message, state: { smooth, lastCmd: st.lastCmd }, plan };
}

// 前回送ったメッセージと比べて、送る必要があるか。
export function shouldSendNav(message, last, s) {
  if (!last) return true;
  if (message.s !== last.s) return true;
  if (message.s !== 'ok') return false;
  return D.shouldSend(message.a, last.a, s);
}

export function centerMessage(s) {
  return { v: 1, s: 'ok', a: CENTER_CMD, spd: Math.round(D.speedCmdPerSec(s) * 100) / 100 };
}
