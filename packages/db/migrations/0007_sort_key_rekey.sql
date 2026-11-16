-- 重排含重复键的兄弟组。
--
-- 0006 把 sort_key 列改成 collate "C"，和 keyBetween 的字节序对齐，
-- 新行不再撞键。但库里还留着重复键：node.restore 会原样写回 sort_key，
-- 已删除的行一旦恢复，又会和同级的行撞上。
--
-- 重复键都堆在各组末尾（"l"，en_US 规则下的最大值），后面没有更大的键可做上界，
-- 用中点算法逐个插入会把键堆到几百字符。这里改为整组重新编号：
-- 只重排「含重复键」的兄弟组，组内按 id（ULID，即创建顺序）排开，
-- 键用 base62 的两位定长编码（62^2 = 3844，覆盖现有最大的 338 行的组）。
-- 键唯一的兄弟组一行不动，它们的相对顺序不变。
-- 已删除的行也参与编号：恢复时原样写回，不能和活兄弟撞键。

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
