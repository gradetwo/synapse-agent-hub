-- 修复线上 settings 表结构漂移：schema.sql 里一直有 updated_at，
-- 但早期 D1 库是用旧版 schema 建的，CREATE TABLE IF NOT EXISTS 不会补列。
-- 缺列时所有 (key,value,updated_at) 写入都会被 catch 吞掉，applymain 水位、
-- basecheck / repo-main 缓存全部失效，cron 会每分钟重复扫补丁。
-- 单次执行；已经手工 ALTER 过的库不要再跑（D1 会报 duplicate column）。
ALTER TABLE settings ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
