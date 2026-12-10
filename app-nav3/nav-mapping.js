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

// Mark 1 r5 の標準校正（2026-12-09 に iPhone で目視校正した 4 回分・14 点の最小二乗。直線のみ）
//   正面 0°：指令 89.6〜90.0（全体の当てはめ 89.87）→ 90 のまま
//   指令 1 あたり 2.289 / 2.294 / 2.352 / 2.355°、全体 2.323°（理論値 2.148° より約 8% 大きい ＝ 以前の回りすぎの原因）
//   180° の指令値は回ごとに 166.3〜168.7 とばらつく（歯車の遊び・目視の誤差）ため、区分補正は標準に含めない
//   全 14 点に対する最大のずれ 約 3°
export const MARK1_R5_STANDARD = Object.freeze({
  degPerCmd: 2.323,
  originCmd: 90,
  invert: false,
  source: '2026-12-09 目視校正 4 回（14 点）の最小二乗',
});

// 本体アプリ側の既定値。校正値（cmdMin〜pulseMaxUs・originCmd・invert）は試験アプリと同じ意味。
// 既定は Mark 1 r5 の標準校正（上）。目視校正で保存するとその値に置き換わる。
export const NAV_DEFAULTS = Object.freeze({
  ...D.DEFAULTS,
  calSpanDeg: Math.round(MARK1_R5_STANDARD.degPerCmd * (D.DEFAULTS.calCmdB - D.DEFAULTS.calCmdA) * 100) / 100,   // 418.14
  originCmd: MARK1_R5_STANDARD.originCmd,
  invert: MARK1_R5_STANDARD.invert,
  stage: 5,               // 本体アプリは試験段階を使わない（全範囲。上下限は cmdMin〜cmdMax）
  overlap: 'nearest',
  frontOffsetDeg: 0,
  speedDegS: 120,         // 文字盤の回転速度（度/秒）
  deadbandDeg: 1.5,       // 送信を省く変化量（文字盤の度）
  smoothingMs: 150,       // 方位の平滑化の時定数（0 で平滑化なし）
  calPoints: [],          // 目視校正で記録した点 [{ dir, cmd }]（dir：正面から時計回りの連続角）
  usePiecewise: false,    // true：記録した点の間を直線でつなぐ補正（中間角度のずれを減らす）
});

// 校正値として保存・読み込みする項目（試験アプリの保存内容と共通の名前）
export const CAL_KEYS = ['cmdMin', 'cmdMax', 'calCmdA', 'calCmdB', 'calSpanDeg', 'originCmd', 'invert', 'gain', 'trimDeg', 'pulseMinUs', 'pulseMaxUs'];
export const NAV_KEYS = [...CAL_KEYS, 'frontOffsetDeg', 'speedDegS', 'deadbandDeg', 'smoothingMs', 'calPoints', 'usePiecewise'];

const mod360 = (x) => ((x % 360) + 360) % 360;
export const signed180 = (x) => mod360(x + 180) - 180;   // → [-180, 180)

export function validateNav(s) {
  const errs = D.validateSettings({ ...s, stage: 5, overlap: 'nearest' });
  if (!(Number.isFinite(s.frontOffsetDeg) && Math.abs(s.frontOffsetDeg) <= 180)) errs.push('正面オフセットは −180〜180°');
  if (!(Number.isFinite(s.smoothingMs) && s.smoothingMs >= 0 && s.smoothingMs <= 1000)) errs.push('平滑化は 0〜1000 ms');
  if (s.originCmd === null || s.originCmd === undefined) errs.push('原点の指令値を入力してください');
  if (!Array.isArray(s.calPoints ?? [])) errs.push('記録した点が不正です');
  if (errs.length) return errs;
  if (s.usePiecewise) {
    const pw = piecewiseTable(s.calPoints, slopeOf(s));
    if (!pw.ok) errs.push('区分補正を使えません: ' + pw.reason);
  }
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

// ---------- 向き ⇔ 指令値（直線の校正＋任意の区分補正） ----------
// dir：目印の向き（正面から時計回り、連続角。360 を超えてもよい）

// 直線の傾き（指令値 / 度）。符号は回転方向。
export function slopeOf(s) {
  return D.dirSign(s) * s.gain / D.degPerCmd(s);
}

// 記録した点から区分補正の表を作る。向きごとに平均し、指令値が単調でなければ使わない。
export function piecewiseTable(points, slope) {
  if (!Array.isArray(points)) return { ok: false, reason: '点がありません' };
  const byDir = new Map();
  for (const p of points) {
    if (!p || !Number.isFinite(p.dir) || !Number.isFinite(p.cmd)) return { ok: false, reason: '不正な点があります' };
    const key = Math.round(p.dir * 1000) / 1000;
    const e = byDir.get(key) ?? { dir: key, sum: 0, n: 0 };
    e.sum += p.cmd; e.n += 1;
    byDir.set(key, e);
  }
  const rows = [...byDir.values()].map((e) => ({ dir: e.dir, cmd: e.sum / e.n })).sort((a, b) => a.dir - b.dir);
  if (rows.length < 3) return { ok: false, reason: '異なる向きの点が 3 つ以上必要です' };
  const sign = Math.sign(slope);
  for (let i = 1; i < rows.length; i++) {
    if (Math.sign(rows[i].cmd - rows[i - 1].cmd) !== sign) return { ok: false, reason: '向きの順に指令値が並んでいません（回転方向や記録を確認）' };
  }
  return { ok: true, rows, slope };
}

function piecewiseOf(s) {
  if (!s.usePiecewise) return null;
  const pw = piecewiseTable(s.calPoints, slopeOf(s));
  return pw.ok ? pw : null;
}

// 区分補正の点は正面オフセット 0 で記録している。オフセットを後から変えたら、その分ずらして使う。
export function dirToCmd(dirFront, s) {
  const pw = piecewiseOf(s);
  if (!pw) return D.phiToCmd(dirFront - s.frontOffsetDeg, s);
  const dir = dirFront - s.frontOffsetDeg;
  const r = pw.rows;
  if (dir <= r[0].dir) return r[0].cmd + (dir - r[0].dir) * pw.slope;          // 端の外は直線の傾きで延長
  const last = r[r.length - 1];
  if (dir >= last.dir) return last.cmd + (dir - last.dir) * pw.slope;
  let i = 1;
  while (r[i].dir < dir) i++;
  const t = (dir - r[i - 1].dir) / (r[i].dir - r[i - 1].dir);
  return r[i - 1].cmd + t * (r[i].cmd - r[i - 1].cmd);
}

export function cmdToDir(cmd, s) {
  const pw = piecewiseOf(s);
  if (!pw) return D.cmdToPhi(cmd, s) + s.frontOffsetDeg;
  return cmdToDirPw(cmd, s, pw) + s.frontOffsetDeg;
}

function cmdToDirPw(cmd, s, pw) {
  const r = pw.rows;
  const first = r[0];
  const last = r[r.length - 1];
  const before = pw.slope > 0 ? cmd <= first.cmd : cmd >= first.cmd;
  const after = pw.slope > 0 ? cmd >= last.cmd : cmd <= last.cmd;
  if (before) return first.dir + (cmd - first.cmd) / pw.slope;
  if (after) return last.dir + (cmd - last.cmd) / pw.slope;
  for (let i = 1; i < r.length; i++) {
    const a = r[i - 1].cmd;
    const b = r[i].cmd;
    if ((cmd - a) * (cmd - b) <= 0) return r[i - 1].dir + ((cmd - a) / (b - a)) * (r[i].dir - r[i - 1].dir);
  }
  return D.cmdToPhi(cmd, s);
}

// 目視校正：記録した点 [{dir, cmd}] に直線 cmd = 原点 + 傾き × dir を最小二乗であてはめる。
export function fitCalibration(points) {
  const pts = (points ?? []).filter((p) => Number.isFinite(p?.dir) && Number.isFinite(p?.cmd));
  if (pts.length < 2) return { ok: false, reason: '点が 2 つ以上必要です（0° と 180° など）' };
  const n = pts.length;
  const mx = pts.reduce((a, p) => a + p.dir, 0) / n;
  const my = pts.reduce((a, p) => a + p.cmd, 0) / n;
  const sxx = pts.reduce((a, p) => a + (p.dir - mx) ** 2, 0);
  if (Math.sqrt(sxx / n) < 30) return { ok: false, reason: '向きが離れた点が必要です（例：0° と 180°）' };
  const slope = pts.reduce((a, p) => a + (p.dir - mx) * (p.cmd - my), 0) / sxx;
  const originCmd = my - slope * mx;
  if (!(Math.abs(slope) > 1e-6)) return { ok: false, reason: '指令値が変わっていません' };
  const degPerCmd = 1 / Math.abs(slope);
  const residuals = pts.map((p) => ({ dir: p.dir, cmd: p.cmd, errDeg: (p.cmd - originCmd) / slope - p.dir }));
  const maxErrDeg = Math.max(...residuals.map((r) => Math.abs(r.errDeg)));
  if (!(degPerCmd >= 0.8 && degPerCmd <= 3.5)) return { ok: false, reason: `指令 1 あたり ${degPerCmd.toFixed(3)}° は想定外です（記録を確認）` };
  return { ok: true, originCmd, slope, degPerCmd, invert: slope < 0, residuals, maxErrDeg };
}

// あてはめた結果を設定にする（正面基準で記録しているので、正面オフセット・補正は 0 に戻す）。
export function applyFit(s, fit, points, usePiecewise) {
  return {
    ...s,
    originCmd: Math.round(fit.originCmd * 1000) / 1000,
    invert: fit.invert,
    calCmdA: 0,
    calCmdB: 180,
    calSpanDeg: Math.round(180 * fit.degPerCmd * 1000) / 1000,
    gain: 1,
    trimDeg: 0,
    frontOffsetDeg: 0,
    calPoints: points.map((p) => ({ dir: Math.round(p.dir * 1000) / 1000, cmd: Math.round(p.cmd * 1000) / 1000 })),
    usePiecewise: Boolean(usePiecewise),
  };
}

// 文字盤が届く「目印の向き（正面基準、時計回り）」の範囲と、巻き戻しが起きる向き。
export function coverageInfo(s) {
  const a = cmdToDir(s.cmdMin, s);
  const b = cmdToDir(s.cmdMax, s);
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const span = hi - lo;
  // 端（可動範囲の両端）の向きの中間 ＝ 巻き戻しが起きる向き
  const seam = signed180((lo + hi) / 2 + 180);
  const center = signed180(cmdToDir(CENTER_CMD, s));
  return { lo, hi, span, full360: span >= 360 - 1e-6, overlapDeg: Math.max(0, span - 360), seamDeg: seam, centerDeg: center };
}

// 相対角 δ を指令値にする。currentCmd は直前に送った指令値（不明なら null）。
export function planRelative(delta, s, currentCmd = null) {
  if (!Number.isFinite(delta)) return { ok: false, reason: 'invalid' };
  const base = signed180(delta);
  const cands = [];
  for (let k = -2; k <= 2; k++) {
    const dir = base + 360 * k;
    const cmd = dirToCmd(dir, s);
    if (cmd >= s.cmdMin - 1e-9 && cmd <= s.cmdMax + 1e-9) cands.push({ dir, phi: dir - s.frontOffsetDeg, cmd });
  }
  if (!cands.length) return { ok: false, reason: 'out_of_range', delta };
  const ref = Number.isFinite(currentCmd) ? currentCmd : CENTER_CMD;
  const pick = cands.reduce((best, c) => (Math.abs(c.cmd - ref) < Math.abs(best.cmd - ref) ? c : best));
  // 実際の移動量が、最短の向きの差より大きい＝巻き戻し
  let unwind = false;
  if (Number.isFinite(currentCmd)) {
    const travel = cmdToDir(pick.cmd, s) - cmdToDir(currentCmd, s);
    unwind = Math.abs(travel) > 180 + 1e-6;
  }
  return { ok: true, delta: signed180(delta), dir: pick.dir, phi: pick.phi, cmd: pick.cmd, unwind };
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
  // 丸めで上下限を超えないよう、内側の 0.01 刻みに収める
  message.a = Math.min(Math.floor(s.cmdMax * 100) / 100, Math.max(Math.ceil(s.cmdMin * 100) / 100, message.a));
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
