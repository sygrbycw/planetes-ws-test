// 現在地のかんたんな地名（例「練馬区、東京都」）。純正コンパスの「Nerima, Tokyo」に当たる表示。
// OpenStreetMap の逆ジオコーディング（Nominatim）を使う。利用規約に合わせ、
// 前回の取得地点から 300 m 以上動き、かつ 60 秒以上たったときだけ問い合わせる。
const endpoint = 'https://nominatim.openstreetmap.org/reverse';
const minMoveMeters = 300;
const minIntervalMs = 60_000;
const element = globalThis.document?.getElementById('place-name') ?? null;
let last = null; // { latitude, longitude, at }
let pending = false;

function distanceMeters(a, b) {
  const r = 6371008.8;
  const rad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * rad;
  const dLon = (b.longitude - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Nominatim は日本の都道府県名を返さないことがあるため、ISO 3166-2 のコードから引く。
const prefectures = ['北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県', '茨城県', '栃木県', '群馬県',
  '埼玉県', '千葉県', '東京都', '神奈川県', '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県', '静岡県',
  '愛知県', '三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県', '鳥取県', '島根県', '岡山県', '広島県',
  '山口県', '徳島県', '香川県', '愛媛県', '高知県', '福岡県', '佐賀県', '長崎県', '熊本県', '大分県', '宮崎県', '鹿児島県', '沖縄県'];

export function formatPlace(address) {
  if (!address) return '';
  const local = address.city ?? address.town ?? address.village ?? address.municipality ?? address.county ?? '';
  const code = /^JP-(\d{2})$/.exec(address['ISO3166-2-lvl4'] ?? '');
  const region = address.province ?? address.state ?? (code ? prefectures[Number(code[1]) - 1] ?? '' : '');
  return [local, region].filter((part, index, parts) => part && parts.indexOf(part) === index).join('、');
}

export async function updatePlaceName(latitude, longitude) {
  if (!element || !Number.isFinite(latitude) || !Number.isFinite(longitude) || pending) return;
  const here = { latitude, longitude };
  const now = Date.now();
  if (last && now - last.at < minIntervalMs) return;
  if (last && !last.failed && distanceMeters(last, here) < minMoveMeters) return;
  pending = true;
  last = { ...here, at: now };
  try {
    const url = endpoint + '?format=jsonv2&zoom=12&addressdetails=1&accept-language=ja' +
      '&lat=' + latitude.toFixed(5) + '&lon=' + longitude.toFixed(5);
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const text = formatPlace((await response.json()).address);
    element.textContent = text;
    element.hidden = text === '';
  } catch {
    // 地名は補助情報なので、取れないときは行ごと隠す。次の条件を満たしたら再挑戦する。
    element.hidden = true;
    last.failed = true;
  } finally {
    pending = false;
  }
}
