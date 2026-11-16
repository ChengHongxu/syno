-- 补全 0007 未能覆盖的重复键组。
--
-- 0007 在写出完整逻辑之前就已被执行（schema_migrations 里已有记录），
-- 实际只修复了 2 个被删除行与活行共享 sort_key 的情况。
-- 库里仍有 7 个兄弟组存在重复键（全是已删除行，键均为 "l"）。
-- 恢复这些行时 node.restore 会原样写回 sort_key，导致和同级行再次撞键。
--
-- 策略与 0007 相同：只重排含重复键的兄弟组，组内按 id 排，
-- 两位 base62 定长编码（62^2 = 3844 覆盖现有最大 338 行的组）。
-- 键已唯一的组一行不动。

do $$
declare
  digits constant text := '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  g record;
  r record;
  n int;
  total int;
begin
  for g in
    select space_id, parent_id
      from nodes
     group by space_id, parent_id
    having count(*) > count(distinct sort_key)
  loop
    select count(*) into total
      from nodes
     where space_id = g.space_id
       and parent_id is not distinct from g.parent_id;
    if total > length(digits) * length(digits) then
      raise exception 'sibling group too large to rekey in 2 digits: % rows', total;
    end if;
    n := 0;
    for r in
      select id from nodes
       where space_id = g.space_id
         and parent_id is not distinct from g.parent_id
       order by id
    loop
      update nodes
         set sort_key = substr(digits, (n / length(digits))::int + 1, 1)
                     || substr(digits, (n % length(digits))::int + 1, 1)
       where id = r.id;
      n := n + 1;
    end loop;
  end loop;
end $$;
