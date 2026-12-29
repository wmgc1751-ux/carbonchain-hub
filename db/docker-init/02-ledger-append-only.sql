-- 碳链通 L3 独立账本库只追加账号初始化（物理禁止 UPDATE / DELETE / DROP）
CREATE USER IF NOT EXISTS 'cch_ledger_append'@'%' IDENTIFIED BY 'REPLACE_LEDGER_APP_PWD';
GRANT SELECT, INSERT, CREATE ON carbon_chain_ledger.* TO 'cch_ledger_append'@'%';
FLUSH PRIVILEGES;
