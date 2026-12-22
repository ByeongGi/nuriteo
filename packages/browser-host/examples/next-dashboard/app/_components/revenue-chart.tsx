import { formatCompact, formatWon } from "@/lib/format";
import { getMonthlyRevenue } from "@/lib/orders";

const HEIGHT = 160;
const BAR = 44;
const GAP = 28;

/** 차트 라이브러리 없이 서버에서 SVG로 그립니다. 브라우저로 보내는 자바스크립트가 없습니다. */
export async function RevenueChart() {
  const months = await getMonthlyRevenue();
  const highest = Math.max(1, ...months.map((entry) => entry.revenue));
  const width = months.length * (BAR + GAP) + GAP;
  return (
    <svg className="chart" viewBox={`0 0 ${width} ${HEIGHT + 48}`} role="img" aria-label="월별 매출 막대그래프">
      {months.map(({ month, revenue }, index) => {
        const height = (revenue / highest) * HEIGHT;
        const x = GAP + index * (BAR + GAP);
        const y = 20 + HEIGHT - height;
        return (
          <g key={month}>
            <title>{`${month} ${formatWon(revenue)}`}</title>
            <rect x={x} y={y} width={BAR} height={height} rx={4} />
            <text x={x + BAR / 2} y={y - 6}>{formatCompact(revenue)}</text>
            <text className="chart-month" x={x + BAR / 2} y={HEIGHT + 40}>{`${Number(month.slice(5))}월`}</text>
          </g>
        );
      })}
    </svg>
  );
}
