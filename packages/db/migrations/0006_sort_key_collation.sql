-- sort_key 的比较规则必须和 keyBetween 一致。
--
-- keyBetween（packages/shared）按字节序生成键：'0-9' < 'A-Z' < 'a-z'。
-- 库的默认排序规则是 en_US.utf8，大小写交错，'l' < 'V'。于是
-- `order by sort_key desc limit 1` 取到的不是字节序最大的键，
-- nextSortKey 反复算出同一个键，同级节点的 sort_key 大量重复，
-- 新建的行不再排在末尾。
--
-- 列改成 collate "C" 之后，不带 COLLATE 子句的查询也按字节序比较。
-- 索引里的表达式和列的排序规则必须一致，所以一并重建。

alter table spaces alter column sort_key set data type text collate "C";
alter table nodes  alter column sort_key set data type text collate "C";

drop index if exists spaces_ws_idx;
drop index if exists nodes_ws_space_idx;
drop index if exists nodes_parent_idx;
create index spaces_ws_idx     on spaces(workspace_id, sort_key);
create index nodes_ws_space_idx on nodes(workspace_id, space_id, sort_key);
create index nodes_parent_idx   on nodes(parent_id, sort_key);

-- 重复键的重排在 0007。这里不放：迁移器按文件名跳过已记录的文件，
-- 而 0006 在写出重排语句之前就已经被执行过，补在这里不会再跑。
