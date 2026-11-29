-- 0.6.0：自助注册免审批开关。
-- 1 = /p/enroll 落库后立即批准并签发（token 由客户端本地生成，服务端只存 sha256）；
-- 0 = 保持原行为，等管理台批准。默认 0，避免任何项目被无意开放。
ALTER TABLE projects ADD COLUMN auto_enroll INTEGER NOT NULL DEFAULT 0;
