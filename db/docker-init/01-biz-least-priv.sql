-- 碳链通 L3 业务库最小权限账号初始化（禁止应用层使用 root 直连）
CREATE USER IF NOT EXISTS 'cch_biz_rw'@'%' IDENTIFIED BY 'REPLACE_BIZ_APP_PWD';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX ON carbon_chain.* TO 'cch_biz_rw'@'%';
FLUSH PRIVILEGES;
