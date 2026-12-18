import type { Field } from "../editor/collection/RecordPeek.tsx";
import {
  extractDateStart, isDateObject, normalizeOptions,
} from "../editor/collection/optionUtils.ts";
import { localDate, parseYmd, toLocalYmd } from "./local-date.ts";

export { parseYmd, toLocalYmd } from "./local-date.ts";

export const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"] as const;
const DAY_MS = 86_400_000;

export function addDaysYmd(ymd: string, days: number): string {
  const date = parseYmd(ymd);
  if (!date) return ymd;
  date.setDate(date.getDate() + days);
  return toLocalYmd(date);
}

export function diffDaysYmd(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / DAY_MS;
}

export function getIsoWeekNumber(date: Date): number {
  const thursday = new Date(`${toLocalYmd(date)}T00:00:00Z`);
  thursday.setUTCDate(thursday.getUTCDate() + 3 - (thursday.getUTCDay() + 6) % 7);
  const first = new Date(`${String(thursday.getUTCFullYear()).padStart(4, "0")}-01-01T00:00:00Z`);
  return 1 + Math.floor((+thursday - +first) / (7 * DAY_MS));
}

export function monthDate(year: number, month: number, day = 1): string {
  return toLocalYmd(localDate(year, month, day));
}

export function monthGridRange(year: number, month: number) {
  const first = localDate(year, month, 1);
  const last = localDate(year, month + 1, 0);
  first.setDate(1 - (first.getDay() + 6) % 7);
  last.setDate(last.getDate() + (7 - last.getDay()) % 7);
  return { from: toLocalYmd(first), to: toLocalYmd(last) };
}

export function buildMonthGrid(year: number, month: number, today = toLocalYmd()) {
  const { from, to } = monthGridRange(year, month);
  const weeks = [];
  for (const date = parseYmd(from); date && toLocalYmd(date) <= to;) {
    const week = getIsoWeekNumber(date);
    const days = WEEKDAYS.map((weekdayLabel) => {
      const ymd = toLocalYmd(date);
      const day = { ymd, dayOfMonth: date.getDate(), weekdayLabel, outside: date.getMonth() !== month, isToday: ymd === today };
      date.setDate(date.getDate() + 1);
      return day;
    });
    weeks.push({ week, days });
  }
  return weeks;
}

export interface JournalConfigView {
  journalCollectionId: string | null;
  journalCollectionSpaceId: string | null;
  journalCollectionTitle: string | null;
  journalDateFieldId: string | null;
  journalSpaceId: string | null;
  journalTemplateId: string | null;
  journalTag: string;
  legacyJournalCount: number;
  taskCollectionId: string | null;
  taskCollectionSpaceId: string | null;
  taskCollectionTitle: string | null;
  taskStatusFieldId: string | null;
  taskDueDateFieldId: string | null;
  calendarShowLunar: boolean;
  calendarShowWeekNumbers: boolean;
}

export interface JournalListItem {
  id: string;
  spaceId: string;
  spaceName: string;
  parentId: string | null;
  title: string;
  journalDate: string;
  nodeType: "record" | "doc";
  collectionId: string | null;
  collectionTitle: string | null;
  isLegacy: boolean;
  tags: string[];
  reviewState: string;
  updatedAt: string;
  createdAt: string;
  excerpt?: string;
}

const COMPLETE_LABELS = /^(已完成|完成|done|complete|completed)$/i;
export function completionOptions(field?: Pick<Field, "type" | "options">) {
  const options = normalizeOptions(field?.options, field?.type === "status");
  const completed = options.filter((option) => field?.type === "status" ? option.group === "complete" : COMPLETE_LABELS.test(option.label));
  return { completed, incomplete: options.find((option) => option.group === "todo" && !completed.includes(option))
    ?? options.find((option) => !completed.includes(option)) };
}

export function taskDueYmd(value: unknown): string | null {
  const ymd = extractDateStart(value);
  return ymd && parseYmd(ymd) ? ymd : null;
}

export function shiftDateValue(value: unknown, targetYmd: string): unknown {
  if (typeof value === "string") return targetYmd + value.slice(10);
  if (!isDateObject(value)) return targetYmd;
  const shifted = { ...value, start: targetYmd + value.start.slice(10) };
  if (value.end) {
    const days = diffDaysYmd(value.start.slice(0, 10), targetYmd);
    shifted.end = addDaysYmd(value.end.slice(0, 10), days) + value.end.slice(10);
  }
  return shifted;
}
