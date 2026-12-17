import { stableStringify } from "../../lib/idb-cache.ts";
import type { ViewQueryProps } from "./CollectionPane.tsx";
import type { QueryFilters } from "./FilterPanel.tsx";
import type { Field, RecordRow } from "./RecordPeek.tsx";

// These scalar operators have the same string semantics in both collection query paths.
// For other field types, let the server recompute the window when a filtered value changes.
const STRING_FIELDS = new Set(["text", "url", "select", "status", "person", "createdBy", "lastEditedBy"]);
function matchesStringFilter(value: unknown, { op, value: filterValue }: QueryFilters[number]): boolean | undefined {
  const text = String(value ?? "");
  const target = String(filterValue ?? "");
  switch (op) {
    case "eq": return text !== "" && text === target;
    case "neq": return text !== target;
    case "empty": return text === "";
    case "notEmpty": return text !== "";
    case "contains": return text !== "" && text.includes(target);
    case "notContains": return text === "" || !text.includes(target);
    case "in":
    case "not_in": {
      if (!Array.isArray(filterValue)) return undefined;
      const hit = text !== "" && filterValue.map(String).includes(text);
      return op === "in" ? hit : !hit;
    }
  }
  return undefined;
}

export function recordChangesQuery(
  before: RecordRow, after: RecordRow, fields: Field[], rules: QueryFilters,
  fixedRules: QueryFilters, sorts: ViewQueryProps["sorts"], combinator: ViewQueryProps["filterCombinator"],
): boolean {
  const changed = ({ field }: { field: string }) => {
    const previous = before.props[field];
    const next = after.props[field];
    return !Object.is(previous, next) && stableStringify(previous) !== stableStringify(next);
  };
  if (sorts.some(changed)) return true;
  const stillMatches = (rule: QueryFilters[number]) => {
    const type = fields.find(({ id }) => id === rule.field)?.type;
    return type && STRING_FIELDS.has(type) && matchesStringFilter(after.props[rule.field], rule) === true;
  };
  if (fixedRules.some((rule) => changed(rule) && !stillMatches(rule))) return true;
  return combinator === "or"
    ? rules.some(changed) && !rules.some(stillMatches)
    : rules.some((rule) => changed(rule) && !stillMatches(rule));
}
