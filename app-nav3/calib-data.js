// 校正データの確認・JSON の書き出しと読み込み・履歴。保存は mqtt-link.js の hw.save（上書き前に履歴へ退避）。
import { hw } from './mqtt-link.js?v=nav3-std1';
import * as C from './calib-store.js?v=nav3-std1';

const LABEL_KEY = 'planetes-nav-unit-label-v1';
const byId = (id) => document.getElementById(id);
const el = {
  box: byId('calib-data'), current: byId('calib-current'), source: byId('calib-source'),
  label: byId('calib-label'), exportBtn: byId('calib-export'), copyBtn: byId('calib-copy'),
  text: byId('calib-text'), file: byId('calib-file'), preview: byId('calib-preview'),
  applyFull: byId('calib-apply-full'), applyStd: byId('calib-apply-std'),
  history: byId('calib-history'), msg: byId('calib-msg'),
};
let parsed = null;

const fmt = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '—');
const when = (iso) => {
  if (!iso) return '—';
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? '—' : t.toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' });
};
const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };

function describe(sum) {
  return [
    ['正面の指令値', fmt(sum.frontCmd)],
    ['指令 1 あたり', fmt(sum.degPerCmd, 3) + '°'],
    ['回転方向', sum.invert ? '指令↑で反時計回り' : '指令↑で時計回り'],
    ['区分補正', sum.piecewise ? `使う（${sum.points} 点）` : `使わない（記録 ${sum.points} 点）`],
    ['指令の範囲', `${sum.cmdMin}〜${sum.cmdMax}`],
    ['届く範囲', `${fmt(sum.reachDeg[0], 1)}〜${fmt(sum.reachDeg[1], 1)}°`],
    ['巻き戻しの向き', fmt(sum.seamDeg, 1) + '°'],
    ['正面オフセット', fmt(sum.frontOffsetDeg, 1) + '°'],
  ];
}

function renderCurrent() {
  const info = hw.info();
  const sum = C.summarize(info.settings);
  el.current.replaceChildren(...describe(sum).map(([k, v]) => {
    const div = document.createElement('div');
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = k;
    dd.textContent = v;
    div.append(dt, dd);
    return div;
  }));
  const persist = info.persistGranted === true ? ' · 自動削除しないよう許可済み' : '';
  setText(el.source, `保存元：${info.label}` + (info.meta?.savedAt ? ` · 保存 ${when(info.meta.savedAt)}` : '') + persist);
  renderHistory();
}

function renderHistory() {
  const list = hw.history();
  if (!list.length) {
    const li = document.createElement('li');
    li.textContent = '履歴はまだありません（保存するたびに、上書き前の値を最大 20 件残します）。';
    el.history.replaceChildren(li);
    return;
  }
  el.history.replaceChildren(...list.map((entry) => {
    const li = document.createElement('li');
    const span = document.createElement('span');
    let text = when(entry.savedAt) + ' · ' + (entry.reason ?? '');
    try { const s = C.summarize(hw.merge(entry.settings)); text += ` · 正面 ${fmt(s.frontCmd)} · ${fmt(s.degPerCmd, 3)}°/指令`; } catch { /* 表示だけ省く */ }
    span.textContent = text;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '戻す';
    btn.addEventListener('click', () => {
      const errs = hw.save(hw.merge(entry.settings), '履歴から戻す');
      setText(el.msg, errs.length ? '戻せません：' + errs[0] : '履歴の値に戻しました（直前の値も履歴に残っています）。');
      renderCurrent();
    });
    li.append(span, btn);
    return li;
  }));
}

function exportJson() {
  const info = hw.info();
  const label = el.label.value.trim().slice(0, 60);
  try { localStorage.setItem(LABEL_KEY, label); } catch { /* 保存できなくても書き出しはできる */ }
  return C.buildExport(info.settings, { meta: info.meta, source: info.source, label });
}

function download() {
  const json = JSON.stringify(exportJson(), null, 2);
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = C.fileName();
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  setText(el.msg, `書き出しました：${a.download}（iPhone では「ファイル」アプリの「ダウンロード」に保存されます）`);
}

async function copy() {
  const json = JSON.stringify(exportJson(), null, 2);
  try {
    // 許可待ちなどで終わらないときは 1.5 秒で諦め、欄に表示する
    await Promise.race([
      navigator.clipboard.writeText(json),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1500)),
    ]);
    setText(el.msg, 'JSON をクリップボードにコピーしました。メモやメッセージに貼り付けて保管できます。');
  } catch {
    el.text.value = json;
    el.text.select();
    setText(el.msg, 'コピーできなかったため、下の欄に JSON を表示しました。選択してコピーしてください。');
  }
}

function preview(text) {
  parsed = null;
  el.applyFull.disabled = true;
  el.applyStd.disabled = true;
  if (!text.trim()) { setText(el.preview, ''); return; }
  const r = C.parseImport(text, hw.settings());
  if (!r.ok) { setText(el.preview, '読み込めません：' + r.errors.join(' / ')); return; }
  parsed = r;
  const src = r.data.hardware?.unitLabel ? `「${r.data.hardware.unitLabel}」` : '';
  const head = `読み込んだ校正データ${src}（書き出し ${when(r.data.exportedAt)}）：`;
  const parts = [];
  if (r.full) {
    const s = C.summarize(r.full);
    parts.push(`完全な復元＝正面 ${fmt(s.frontCmd)}、${fmt(s.degPerCmd, 3)}°/指令、${s.invert ? '反時計回り' : '時計回り'}、区分補正 ${s.piecewise ? 'あり' : 'なし'}`);
  }
  if (r.standard) {
    const s = C.summarize(r.standard);
    parts.push(`標準プロファイル＝${fmt(s.degPerCmd, 3)}°/指令・方向を使い、正面 ${fmt(s.frontCmd)} はこの端末の今の値のまま（適用後に 0° を合わせ直す）`);
  }
  setText(el.preview, head + parts.join('。 ') + '。' + (r.errors.length ? ' ' + r.errors.join(' / ') : ''));
  el.applyFull.disabled = !r.full;
  el.applyStd.disabled = !r.standard;
}

function apply(kind) {
  if (!parsed) return;
  const next = kind === 'full' ? parsed.full : parsed.standard;
  const errs = hw.save({ ...next }, kind === 'full' ? 'JSONから完全に復元' : '標準プロファイルの適用');
  if (errs.length) { setText(el.msg, '適用できません：' + errs[0]); return; }
  setText(el.msg, kind === 'full'
    ? 'JSON の値に復元しました（前の値は履歴に退避）。'
    : '標準プロファイルを適用しました（前の値は履歴に退避）。「実物を見ながら校正する」で 0° を合わせて保存してください。');
  renderCurrent();
}

el.exportBtn.addEventListener('click', download);
el.copyBtn.addEventListener('click', copy);
el.text.addEventListener('input', () => preview(el.text.value));
el.file.addEventListener('change', async () => {
  const f = el.file.files?.[0];
  if (!f) return;
  if (f.size > 200_000) { setText(el.preview, 'ファイルが大きすぎます（校正データではない可能性）。'); return; }
  const text = await f.text();
  el.text.value = text;
  preview(text);
});
el.applyFull.addEventListener('click', () => apply('full'));
el.applyStd.addEventListener('click', () => apply('std'));
el.box.addEventListener('toggle', () => { if (el.box.open) renderCurrent(); });
window.addEventListener('planetes:calib-changed', () => { if (el.box.open) renderCurrent(); });
try { el.label.value = localStorage.getItem(LABEL_KEY) ?? ''; } catch { /* 読めなくても動く */ }
