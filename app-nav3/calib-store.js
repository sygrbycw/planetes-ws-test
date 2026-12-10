// Mark 1 の校正データ：保存先の選択・履歴・JSON の書き出しと読み込み。DOM・localStorage に依存しない純粋関数。
// （tests/calib-store.test.mjs で検証）
//
// 値の区分
//   design   設計で決まる（Mark 1 r5 共通）：歯車比、パルス幅、指令の上下限
//   unit     サーボの個体差に依存：指令 1 あたりの角度、回転方向、区分補正の形（非直線性）
//   assembly 組み立てるたびに変わる：正面を指す指令値（ホーンの差し込み位置・小歯車の噛み合わせ）、正面オフセット
//   preferences 使い心地：回転速度・平滑化・デッドバンド
// 標準プロファイルとして他の組み立て・個体に使えるのは design と unit の直線部分（倍率・方向）だけ。
import * as N from './nav-mapping.js?v=nav3-std1';
import * as D from './dial-mapping.js';

export const FORMAT = 'planetes-mark1-calibration';
export const SCHEMA = 1;
export const KEY_CURRENT = 'planetes-nav-settings-v3';
// 以前の版の保存値。読むだけで書き換えない（新しい順）
export const KEYS_LEGACY = [
  { key: 'planetes-nav-settings-v2', label: 'Nav2（app-nav2）から引き継ぎ' },
  { key: 'planetes-nav-settings-v1', label: 'Nav（app-nav）から引き継ぎ' },
];
export const KEY_HISTORY = 'planetes-nav-calib-history-v3';
export const HISTORY_MAX = 20;

export const HARDWARE = Object.freeze({ model: 'Mark 1', revision: 'r5', servo: 'SG92R', gear: '60:18', firmware: 'PLANETES_MQTT_Dial360' });

const r3 = (x) => Math.round(x * 1000) / 1000;

export function subset(s) {
  return Object.fromEntries(N.NAV_KEYS.map((k) => [k, Array.isArray(s[k]) ? s[k].map((p) => ({ ...p })) : s[k]]));
}

// 保存値を選ぶ：v3 → v2 → v1 → 既定値。read(key) は JSON を返す関数（無ければ null）。
export function pickStored(read) {
  const tryOne = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const s = N.mergeNav(N.NAV_DEFAULTS, raw);
    return N.validateNav(s).length ? null : s;
  };
  const cur = read(KEY_CURRENT);
  const s3 = tryOne(cur);
  if (s3) return { settings: s3, source: 'current', label: 'この版（Nav3）で保存', meta: cur._meta ?? null };
  for (const { key, label } of KEYS_LEGACY) {
    const s = tryOne(read(key));
    if (s) return { settings: s, source: key, label: label + '（この版ではまだ保存していません）', meta: null };
  }
  return { settings: { ...N.NAV_DEFAULTS }, source: 'default', label: '標準値（Mark 1 r5 の実測。この端末ではまだ校正していません）', meta: null, invalidCurrent: Boolean(cur) };
}

// 保存する内容（_meta 付き）。
export function storedValue(s, source, now = new Date()) {
  return { ...subset(s), _meta: { savedAt: now.toISOString(), source, app: 'app-nav3', schema: SCHEMA } };
}

// 上書きの前の値を履歴に足す（新しい順、最大 HISTORY_MAX 件）。同じ内容が続くときは足さない。
export function pushHistory(list, settings, reason, now = new Date()) {
  const arr = Array.isArray(list) ? list.filter((e) => e && e.settings) : [];
  const entry = { savedAt: now.toISOString(), reason, settings: subset(settings) };
  if (arr.length && JSON.stringify(arr[0].settings) === JSON.stringify(entry.settings)) return arr;
  return [entry, ...arr].slice(0, HISTORY_MAX);
}

// 表示・書き出し用の要約（実際にナビで使われる値）
export function summarize(s) {
  const slope = N.slopeOf(s);                       // 指令値 / 度（符号＝回転方向）
  const frontCmd = N.dirToCmd(0, s);                // 目印が正面を指す指令値
  const c = N.coverageInfo(s);
  const pw = s.usePiecewise ? N.piecewiseTable(s.calPoints, slope) : null;
  return {
    frontCmd: r3(frontCmd),
    degPerCmd: r3(1 / Math.abs(slope)),
    invert: slope < 0,
    piecewise: Boolean(pw?.ok),
    points: (s.calPoints ?? []).length,
    cmdMin: s.cmdMin,
    cmdMax: s.cmdMax,
    reachDeg: [r3(c.lo), r3(c.hi)],
    seamDeg: r3(c.seamDeg),
    frontOffsetDeg: s.frontOffsetDeg,
  };
}

// JSON の書き出し
export function buildExport(s, { meta = null, source = '', label = '', now = new Date() } = {}) {
  const sum = summarize(s);
  const frontCmd = N.dirToCmd(0, s);
  return {
    format: FORMAT,
    schema: SCHEMA,
    exportedAt: now.toISOString(),
    app: 'app-nav3',
    hardware: { ...HARDWARE, unitLabel: label },
    stored: { source, savedAt: meta?.savedAt ?? null },
    summary: sum,
    notes: {
      design: '設計で決まる値（Mark 1 r5 共通）。標準プロファイルとして使える',
      unit: 'サーボの個体差に依存する値。同じ型のサーボなら近い値になる見込み（未検証）。shape は区分補正の形（正面の指令値からの差）',
      assembly: '組み立てるたびに変わる値。分解・ホーンの差し直し・小歯車の噛み合わせ直しの後は 0° を合わせ直す',
      preferences: '使い心地の設定',
      raw: '本体アプリの設定そのもの。同じ端末・同じ組み立てで完全に復元するときに使う',
    },
    design: {
      gear: HARDWARE.gear,
      pulseMinUs: s.pulseMinUs,
      pulseMaxUs: s.pulseMaxUs,
      cmdMin: s.cmdMin,
      cmdMax: s.cmdMax,
      nominalDegPerCmd: r3(D.degPerCmd(D.DEFAULTS)),   // 歯車比からの理論値
      standardDegPerCmd: N.MARK1_R5_STANDARD.degPerCmd,   // Mark 1 r5 の実測標準
    },
    unit: {
      degPerCmd: sum.degPerCmd,
      invert: sum.invert,
      usePiecewise: sum.piecewise,
      shape: (s.calPoints ?? []).map((p) => ({ dir: r3(p.dir), offsetCmd: r3(p.cmd - frontCmd) })),
    },
    assembly: { frontCmd: r3(frontCmd), frontOffsetDeg: s.frontOffsetDeg },
    preferences: { speedDegS: s.speedDegS, smoothingMs: s.smoothingMs, deadbandDeg: s.deadbandDeg },
    raw: subset(s),
  };
}

// JSON の読み込み。戻り値 { ok, errors, data, full, standard }
//   full：raw をそのまま復元した設定（同じ組み立て用）
//   standard：current の正面（組み立て）と使い心地を保ち、design と unit の直線部分だけを使った設定
export function parseImport(text, current) {
  let data;
  try { data = typeof text === 'string' ? JSON.parse(text) : text; } catch { return { ok: false, errors: ['JSON として読めません'] }; }
  if (!data || typeof data !== 'object') return { ok: false, errors: ['JSON の中身がありません'] };
  if (data.format !== FORMAT) return { ok: false, errors: [`PLANETES の校正データではありません（format が ${FORMAT} ではない）`] };
  if (!(Number.isInteger(data.schema) && data.schema >= 1 && data.schema <= SCHEMA)) return { ok: false, errors: [`この版が読めない形式です（schema ${data.schema}）`] };
  const errors = [];
  let full = null;
  if (data.raw && typeof data.raw === 'object') {
    const s = N.mergeNav(N.NAV_DEFAULTS, data.raw);
    const errs = N.validateNav(s);
    if (errs.length) errors.push('完全な復元はできません: ' + errs[0]);
    else full = s;
  }
  let standard = null;
  const u = data.unit;
  const g = data.design;
  if (u && Number.isFinite(u.degPerCmd) && typeof u.invert === 'boolean' && current) {
    const front = N.dirToCmd(0, current);
    const s = {
      ...current,
      originCmd: r3(front),
      invert: u.invert,
      calCmdA: 0,
      calCmdB: 180,
      calSpanDeg: r3(180 * u.degPerCmd),
      gain: 1,
      trimDeg: 0,
      frontOffsetDeg: 0,
      calPoints: [],          // 区分補正の形は個体・組み立てに依存するので持ち込まない
      usePiecewise: false,
    };
    if (g && Number.isFinite(g.cmdMin) && Number.isFinite(g.cmdMax)) { s.cmdMin = g.cmdMin; s.cmdMax = g.cmdMax; }
    if (g && Number.isFinite(g.pulseMinUs) && Number.isFinite(g.pulseMaxUs)) { s.pulseMinUs = g.pulseMinUs; s.pulseMaxUs = g.pulseMaxUs; }
    const errs = N.validateNav(s);
    if (errs.length) errors.push('標準プロファイルとして使えません: ' + errs[0]);
    else standard = s;
  }
  if (!full && !standard) return { ok: false, errors: errors.length ? errors : ['使える値がありません'] };
  return { ok: true, errors, data, full, standard };
}

// 正面（0°）だけを合わせ直す：倍率・方向は今の値のまま、正面の指令値を cmd0 にする（区分補正は外す）。
export function withFront(s, cmd0) {
  const slope = N.slopeOf(s);
  return {
    ...s,
    originCmd: r3(cmd0),
    invert: slope < 0,
    calCmdA: 0,
    calCmdB: 180,
    calSpanDeg: r3(180 / Math.abs(slope)),
    gain: 1,
    trimDeg: 0,
    frontOffsetDeg: 0,
    calPoints: [{ dir: 0, cmd: r3(cmd0) }],
    usePiecewise: false,
  };
}

export function fileName(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `planetes-mark1-r5-calibration-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.json`;
}
