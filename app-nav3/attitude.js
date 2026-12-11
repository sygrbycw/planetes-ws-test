import { normalizeAngle } from './heading.js';

const radians = Math.PI / 180;
export const maxCompassTilt = 60;

export function resolveAttitude(alpha, beta, gamma, screenAngle = 0) {
  if (![beta, gamma, screenAngle].every(Number.isFinite)) return null;
  const b = beta * radians;
  const g = gamma * radians;
  const screen = screenAngle * radians;
  // W3C Z-X′-Y″。Rの第3行は端末座標で表した地球の上方向。
  const upX = -Math.cos(b) * Math.sin(g);
  const upY = Math.sin(b);
  const upZ = Math.cos(b) * Math.cos(g);
  const rightX = Math.cos(screen);
  const rightY = Math.sin(screen);
  const topX = -rightY;
  const topY = rightX;
  let projectedHeading = null;
  if (Number.isFinite(alpha)) {
    // Rz(alpha) Rx(beta) Ry(gamma) を画面上端ベクトルへ適用し、地平面へ射影。
    const a = alpha * radians;
    const x = Math.cos(g) * topX;
    const y = Math.sin(b) * Math.sin(g) * topX + Math.cos(b) * topY;
    const east = Math.cos(a) * x - Math.sin(a) * y;
    const north = Math.sin(a) * x + Math.cos(a) * y;
    if (Math.hypot(east, north) > 0.2) projectedHeading = normalizeAngle(Math.atan2(east, north) / radians);
  }
  return {
    tilt: Math.atan2(Math.hypot(upX, upY), upZ) / radians,
    x: upX * rightX + upY * rightY,
    y: -(upX * topX + upY * topY),
    projectedHeading,
  };
}

// 端末をどれだけ傾けても使える方位（純正コンパスと同じ考え方）。
// 画面上端の向き y から、上向き成分 s に応じて画面の法線 z を引いた v = y − s·z の水平方向を使う。
// 水平なら上端の向き、立てると背面（カメラ側）の向きになり、横に傾けても向きは変わらない。
// 上下に約 130° を超えると v の水平成分が反転し、純正と同じく北と南が入れ替わる。
// 戻り値の azimuth は alpha の基準（iOS では起動時の向きなど任意）から時計回りの角度。
// strength（0〜1）が小さいときは向きが定まらない（入れ替わりの直前）。
export function poseHeading(alpha, beta, gamma, screenAngle = 0) {
  if (![alpha, beta, gamma, screenAngle].every(Number.isFinite)) return null;
  const [cA, sA] = [Math.cos(alpha * radians), Math.sin(alpha * radians)];
  const [cB, sB] = [Math.cos(beta * radians), Math.sin(beta * radians)];
  const [cG, sG] = [Math.cos(gamma * radians), Math.sin(gamma * radians)];
  const screen = screenAngle * radians;
  const topX = -Math.sin(screen);
  const topY = Math.cos(screen);
  // W3C の回転行列 R = Rz(alpha) Rx(beta) Ry(gamma)。列が端末の x・y・z 軸の地上座標（東・北・上）。
  const colX = [cA * cG - sA * sB * sG, sA * cG + cA * sB * sG, -cB * sG];
  const colY = [-sA * cB, cA * cB, sB];
  const z = [cA * sG + sA * sB * cG, sA * sG - cA * sB * cG, cB * cG];
  const y = [0, 1, 2].map(i => colX[i] * topX + colY[i] * topY);
  const s = y[2];
  const v = [0, 1, 2].map(i => y[i] - s * z[i]);
  const horizontal = Math.hypot(v[0], v[1]);
  return {
    azimuth: normalizeAngle(Math.atan2(v[0], v[1]) / radians),
    strength: Math.min(1, horizontal),
  };
}
