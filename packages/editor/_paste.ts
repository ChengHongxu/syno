import { schema } from "./src/extensions.js";
import { DOMParser } from "@tiptap/pm/model";

function probe(label: string, html: string) {
  const dom = new DOMParser(document.implementation.createHTMLDocument(""), {
    elementFromPoint: () => document.body,
  });
  const el = document.implementation.createHTMLDocument("").createElement("div");
  el.innerHTML = html;
  const doc = dom.parse(el, { preserveWhitespace: false });
  console.log(`\n=== ${label} ===`);
  const dump = (n: any, d = 0): string[] => {
    const pad = "  ".repeat(d);
    let line = `${pad}${n.type.name}`;
    if (n.attrs && Object.keys(n.attrs).length) {
      const a = Object.entries(n.attrs).filter(([, v]) => v !== null && v !== undefined && v !== "" && v !== false);
      if (a.length) line += ` ${JSON.stringify(Object.fromEntries(a)).slice(0, 70)}`;
    }
    if (n.isText) line += ` «${n.text}»`;
    const kids: string[] = [];
    n.forEach((c: any) => kids.push(...dump(c, d + 1)));
    return [line, ...kids];
  };
  console.log(dump(doc).join("\n"));
}
