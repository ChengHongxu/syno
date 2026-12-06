import test from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, keyBetween } from "./index.js";

test("keyBetween：连续向前插入 100 次保持严格递增且永不生成尾部 0", () => {
  let cur = keyBetween(null, null);
  for (let i = 0; i < 100; i++) {
    const prev = keyBetween(null, cur);
    assert.ok(prev < cur, `第 ${i} 次前插序反转: ${prev} !< ${cur}`);
    assert.ok(!prev.endsWith("0"), `生成的键不应以 '0' 结尾: ${prev}`);
    cur = prev;
  }
});

test("keyBetween：针对 0V / 01 / 00V 等边界严格单调，非法下界 \"0\" 显式报错", () => {
  const k1 = keyBetween(null, "0V");
  assert.ok(k1 < "0V" && k1 !== "0", `k1=${k1}`);
  const k2 = keyBetween(null, k1);
  assert.ok(k2 < k1, `${k2} !< ${k1}`);

  const k3 = keyBetween(null, "01");
  assert.ok(k3 < "01" && !k3.endsWith("0"), `k3=${k3}`);
  const k4 = keyBetween(null, k3);
  assert.ok(k4 < k3, `${k4} !< ${k3}`);

  assert.throws(() => keyBetween(null, "0"), /排序键区间非法/);
  assert.throws(() => keyBetween("b", "a"), /排序键区间非法/);
});

test("keyBetween：中间插入与尾部追加保持严格序", () => {
  const keys = [keyBetween(null, null)];
  for (let i = 0; i < 30; i++) {
    keys.push(keyBetween(keys[keys.length - 1]!, null));
  }
  for (let i = 1; i < keys.length; i++) {
    const mid = keyBetween(keys[i - 1]!, keys[i]!);
    assert.ok(keys[i - 1]! < mid && mid < keys[i]!, `${keys[i - 1]} < ${mid} < ${keys[i]}`);
  }
});

test("canonicalJson：键名稳定排序且忽略 undefined", () => {
  assert.equal(canonicalJson({ b: 1, a: undefined, c: { y: 2, x: 1 } }), '{"b":1,"c":{"x":1,"y":2}}');
});
