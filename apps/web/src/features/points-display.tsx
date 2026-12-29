import { splitFormattedPoints } from './points.js';

/**
 * 积分余额数值呈现：提高小数点与小数部分的视觉辨识度，保持纯文本与数值含义完全不变。
 * 整数不补 .00；小数点前后通过样式留白与字级分层避免把 12.34 误看成 1234。
 */
export function PointsValue({
  value,
  unit = false,
}: {
  value: number | null | undefined;
  unit?: boolean;
}) {
  const { whole, decimal } = splitFormattedPoints(value);
  return (
    <span className="points-amount tabular">
      <span className="points-int">{whole}</span>
      {decimal !== null && (
        <>
          <span className="points-dot">.</span>
          <span className="points-frac">{decimal}</span>
        </>
      )}
      {unit ? ' 积分' : null}
    </span>
  );
}
