import { parseYmd } from "./local-date.ts";

const DAY_MS = 86_400_000;

const LUNAR_DAYS = "初一 初二 初三 初四 初五 初六 初七 初八 初九 初十 十一 十二 十三 十四 十五 十六 十七 十八 十九 二十 廿一 廿二 廿三 廿四 廿五 廿六 廿七 廿八 廿九 三十".split(" ");
let lunarFormatter: Intl.DateTimeFormat | null | undefined;
export function formatLunarDay(ymd: string, includeMonth = false): string {
  const date = parseYmd(ymd);
  if (!date) return "";
  try {
    lunarFormatter ??= new Intl.DateTimeFormat("zh-CN-u-ca-chinese", { month: "long", day: "numeric" });
    if (lunarFormatter.resolvedOptions().calendar !== "chinese") return "";
    const parts = lunarFormatter.formatToParts(date);
    const day = Number(parts.find(({ type }) => type === "day")?.value);
    const month = parts.find(({ type }) => type === "month")?.value ?? "";
    if (includeMonth) return `${month}${LUNAR_DAYS[day - 1] ?? ""}`;
    return day === 1 ? month.replace(/十一月$/, "冬月").replace(/十二月$/, "腊月") : LUNAR_DAYS[day - 1] ?? "";
  } catch {
    return "";
  }
}

const SOLAR_TERMS = "小寒 大寒 立春 雨水 惊蛰 春分 清明 谷雨 立夏 小满 芒种 夏至 小暑 大暑 立秋 处暑 白露 秋分 寒露 霜降 立冬 小雪 大雪 冬至".split(" ");
const solarTermYears = new Map<number, Map<string, string>>();

// Solve for the apparent solar longitude with a low-order solar ephemeris. Term dates use China Standard Time.
function solarTermsForYear(year: number) {
  const dates = new Map<string, string>();
  const radians = Math.PI / 180;
  const century = 36_525 * DAY_MS;
  const epoch = Date.UTC(2000, 0, 1, 12);
  SOLAR_TERMS.forEach((name, index) => {
    const target = (285 + index * 15) % 360;
    let time = Date.parse(`${year}-01-06T00:00:00Z`) + index * (365.2422 / 24) * DAY_MS;
    for (let i = 0; i < 4; i++) {
      const t = (time - epoch) / century;
      const mean = 280.46646 + 36_000.76983 * t + 0.0003032 * t * t;
      const anomaly = (357.52911 + 35_999.05029 * t - 0.0001537 * t * t) * radians;
      const center = (1.914602 - 0.004817 * t) * Math.sin(anomaly)
        + (0.019993 - 0.000101 * t) * Math.sin(2 * anomaly) + 0.000289 * Math.sin(3 * anomaly);
      const apparent = mean + center - 0.00569 - 0.00478 * Math.sin((125.04 - 1934.136 * t) * radians);
      const error = ((apparent - target + 180) % 360 + 360) % 360 - 180;
      time -= error / 0.985647 * DAY_MS;
    }
    dates.set(new Date(time + DAY_MS / 3).toISOString().slice(0, 10), name);
  });
  return dates;
}

export function getSolarTerm(ymd: string): string {
  const year = parseYmd(ymd)?.getFullYear();
  if (!year || year < 1900 || year > 2100) return "";
  if (!solarTermYears.has(year)) solarTermYears.set(year, solarTermsForYear(year));
  return solarTermYears.get(year)?.get(ymd) ?? "";
}
