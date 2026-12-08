// PLANETES 回転文字盤：方位角（0〜360°）⇔ サーボ指令値（0〜180）の変換。DOM・MQTT に依存しない純粋関数。
// Node で単体テストできる（../tests/dial-mapping.test.mjs）。
//
// 用語
//   指令値 cmd : ATOM Lite へ送る a（0〜180）。ファームウェアがパルス幅に直線変換する。
//   文字盤角 φ : 文字盤の北の目印が、筐体の指標から時計回りに何度回っているか（360° を超えてもよい）。
//   方位角 az  : 表示したい方位 0〜360°（φ を 360 で割った余り）。
// 機構：サーボ 116°（指令 0〜180、実測）× 歯数比 60/18 ＝ 文字盤 約 386.7°。回転方向・原点は未確認（校正で決める）。

export const CENTER_CMD = 90;
export const CMD_ABS_MIN = 0;
export const CMD_ABS_MAX = 180;

export const DEFAULTS = Object.freeze({
  cmdMin: 2,             // 方位制御で使う指令値の下限（両端に余裕を残す）
  cmdMax: 178,           // 同 上限
  calCmdA: 0,            // 校正点 A の指令値
  calCmdB: 180,          // 校正点 B の指令値
  calSpanDeg: 386.7,     // A→B で文字盤が回った角度（実測で置き換える。既定は理論値）
  invert: false,         // false: 指令値を増やすと文字盤が時計回り（未確認）
  originCmd: null,       // 北の目印が指標に合う指令値。null なら 360° の範囲が指令 90 を中心に来るよう自動
  gain: 1.0,             // 角度補正（倍率）
  trimDeg: 0,            // 角度補正（加算、度）
  speedDegS: 30,         // 文字盤の回転速度（度/秒）
  deadbandDeg: 1.0,      // これ未満の変化は送らない（文字盤の度）
  overlap: 'fixed',      // 'fixed'：0〜360 の決まった範囲だけ使う ／ 'nearest'：重なり部分では近い側を使う
  pulseMinUs: 900,       // ファームウェアの設定と合わせる（表示用）
  pulseMaxUs: 2100,
  stage: 1,
});

// 試験段階：指令 90 を中心に、使ってよい指令値の幅を段階的に広げる。
export const STAGES = Object.freeze([
  { id: 1, label: '段階1：中央 ±5', half: 5 },
  { id: 2, label: '段階2：±15', half: 15 },
  { id: 3, label: '段階3：±30', half: 30 },
  { id: 4, label: '段階4：±60', half: 60 },
  { id: 5, label: '段階5：全範囲', half: Infinity },
]);

const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;

export function normalizeAz(h) {
  return ((h % 360) + 360) % 360;
}

// 指令 1 あたりの文字盤の角度（正の値）
export function degPerCmd(s) {
  return Math.abs(s.calSpanDeg / (s.calCmdB - s.calCmdA));
}

export function dirSign(s) {
  return s.invert ? -1 : 1;
}

export function originCmd(s) {
  if (s.originCmd !== null && s.originCmd !== undefined && Number.isFinite(s.originCmd)) return s.originCmd;
  return CENTER_CMD - dirSign(s) * (180 * s.gain + s.trimDeg) / degPerCmd(s);   // φ=180 を指令 90 に置く
}

export function phiToCmd(phi, s) {
  return originCmd(s) + dirSign(s) * (phi * s.gain + s.trimDeg) / degPerCmd(s);
}

export function cmdToPhi(cmd, s) {
  return ((cmd - originCmd(s)) * dirSign(s) * degPerCmd(s) - s.trimDeg) / s.gain;
}

export function stageOf(s) {
  return STAGES.find((st) => st.id === s.stage) ?? STAGES[0];
}

// 今使ってよい指令値の範囲（試験段階 ∩ 方位制御の上下限）
export function cmdWindow(s) {
  const st = stageOf(s);
  return {
    lo: Math.max(s.cmdMin, CMD_ABS_MIN, CENTER_CMD - st.half),
    hi: Math.min(s.cmdMax, CMD_ABS_MAX, CENTER_CMD + st.half),
  };
}

export function inWindow(cmd, s) {
  const w = cmdWindow(s);
  return Number.isFinite(cmd) && cmd >= w.lo - 1e-9 && cmd <= w.hi + 1e-9;
}

// 指令値の上下限（段階を無視、cmdMin〜cmdMax）で届く文字盤角の範囲
export function coverage(s) {
  const a = cmdToPhi(s.cmdMin, s);
  const b = cmdToPhi(s.cmdMax, s);
  const phiMin = Math.min(a, b);
  const phiMax = Math.max(a, b);
  return { phiMin, phiMax, full360: phiMin <= 1e-6 && phiMax >= 360 - 1e-6, overlapDeg: Math.max(0, phiMax - phiMin - 360) };
}

// 文字盤角 φ を直接指定（スイープ用）
export function planPhi(phi, s) {
  const cmd = phiToCmd(phi, s);
  if (!inWindow(cmd, s)) return { ok: false, phi, cmd, reason: 'out_of_window' };
  return { ok: true, phi, cmd, az: normalizeAz(phi) };
}

// 方位角 az を指令値にする。currentCmd は直前の指令値（不明なら null）。
// 0°/360° をまたぐときは、有限の可動範囲なので「逆回りで戻る（巻き戻し）」になる。連続回転はしない。
export function planAzimuth(h, s, currentCmd = null) {
  if (!Number.isFinite(h)) return { ok: false, reason: 'invalid' };
  const az = normalizeAz(h);
  const cands = [az - 360, az, az + 360]
    .map((phi) => ({ phi, cmd: phiToCmd(phi, s) }))
    .filter((c) => inWindow(c.cmd, s));
  let pick = null;
  if (s.overlap === 'nearest' && cands.length) {
    if (Number.isFinite(currentCmd)) {
      pick = cands.reduce((best, c) => (Math.abs(c.cmd - currentCmd) < Math.abs(best.cmd - currentCmd) ? c : best));
    } else {
      pick = cands.find((c) => c.phi === az) ?? cands[0];
    }
  } else {
    pick = cands.find((c) => c.phi === az) ?? null;
  }
  if (!pick) return { ok: false, az, reason: 'out_of_window', cmd: phiToCmd(az, s) };
  const fromPhi = Number.isFinite(currentCmd) ? cmdToPhi(currentCmd, s) : null;
  const travel = fromPhi === null ? null : pick.phi - fromPhi;
  // 短い向きの差（-180〜180）より実際の移動量が大きい＝境界をまたいで巻き戻す
  const shortest = fromPhi === null ? null : ((az - normalizeAz(fromPhi) + 540) % 360) - 180;
  const unwind = travel !== null && Math.abs(travel) > Math.abs(shortest) + 1e-6;
  return { ok: true, az, phi: pick.phi, cmd: pick.cmd, travelDeg: travel, shortestDeg: shortest, unwind };
}

export function cmdToPulseUs(cmd, s) {
  return s.pulseMinUs + (cmd / 180) * (s.pulseMaxUs - s.pulseMinUs);
}

export function speedCmdPerSec(s) {
  return s.speedDegS / degPerCmd(s);
}

export function deadbandCmd(s) {
  return s.deadbandDeg / degPerCmd(s);
}

export function shouldSend(cmd, lastCmd, s) {
  if (!Number.isFinite(lastCmd)) return true;
  return Math.abs(cmd - lastCmd) >= deadbandCmd(s) - 1e-9;
}

// 既存形式 {"v":1,"s":"ok","a":…} に、任意の spd（指令値/秒）と h（目標方位、記録用）を足す。
// 既存のファームウェアは知らないキーを読み飛ばすので互換がある。
export function buildMessage(cmd, s, az = null) {
  const m = { v: 1, s: 'ok', a: round(cmd, 2), spd: round(speedCmdPerSec(s), 2) };
  if (az !== null && Number.isFinite(az)) m.h = round(az, 1);
  return m;
}

export const HOLD_MESSAGE = Object.freeze({ v: 1, s: 'hold' });

// 推定位置：ファームウェアと同じ速度制限で、目標へ近づける（実測ではない）
export function stepEstimate(est, target, cmdPerSec, dtSec) {
  if (!Number.isFinite(est)) return target;
  const step = cmdPerSec * dtSec;
  const diff = target - est;
  return Math.abs(diff) <= step ? target : est + Math.sign(diff) * step;
}

export function validateSettings(s) {
  const errs = [];
  const num = (k) => Number.isFinite(s[k]);
  for (const k of ['cmdMin', 'cmdMax', 'calCmdA', 'calCmdB', 'calSpanDeg', 'gain', 'trimDeg', 'speedDegS', 'deadbandDeg', 'pulseMinUs', 'pulseMaxUs']) {
    if (!num(k)) errs.push(`${k} が数値ではありません`);
  }
  if (errs.length) return errs;
  if (!(s.cmdMin >= 0 && s.cmdMax <= 180 && s.cmdMin < s.cmdMax)) errs.push('指令値の上下限は 0 ≤ 下限 < 上限 ≤ 180');
  if (!(s.calCmdB - s.calCmdA >= 20)) errs.push('校正点は A < B、差 20 以上にしてください');
  if (!(s.calSpanDeg >= 100 && s.calSpanDeg <= 600)) errs.push('校正の回転角は 100〜600°');
  if (!(s.gain >= 0.8 && s.gain <= 1.2)) errs.push('補正倍率は 0.8〜1.2');
  if (!(Math.abs(s.trimDeg) <= 30)) errs.push('補正加算は ±30° 以内');
  if (!(s.speedDegS >= 1 && s.speedDegS <= 180)) errs.push('回転速度は 1〜180 °/s');
  if (!(s.deadbandDeg >= 0 && s.deadbandDeg <= 10)) errs.push('デッドバンドは 0〜10°');
  if (!(s.pulseMinUs >= 500 && s.pulseMaxUs <= 2500 && s.pulseMinUs < s.pulseMaxUs)) errs.push('パルス幅は 500〜2500 µs');
  if (s.originCmd !== null && s.originCmd !== undefined && !(Number.isFinite(s.originCmd) && s.originCmd >= 0 && s.originCmd <= 180)) errs.push('原点の指令値は 0〜180');
  if (!['fixed', 'nearest'].includes(s.overlap)) errs.push('重なりの扱いが不正です');
  if (!STAGES.some((st) => st.id === s.stage)) errs.push('試験段階が不正です');
  return errs;
}

// 往復運転・スイープの目標列（文字盤角）
export function sweepPhis(s) {
  const c = coverage(s);
  if (!c.full360) return null;
  return [0, 360, 0];
}
