#!/bin/sh
set -eu
# 碳链通 L3 独立账本库只追加账号初始化（动态读取环境变量）
# 物理禁止 DELETE / DROP 及改写任何区块、交易、哈希与签名字段；
# 仅对 chain_tx 批量锚定状态列开放受控列级 UPDATE (anchor_status, anchor_batch_id)。
LEDGER_USER="${LEDGER_DB_USER:-cch_ledger_append}"
LEDGER_PWD="${LEDGER_DB_PASSWORD:?LEDGER_DB_PASSWORD must be set}"
LEDGER_DB="${MYSQL_DATABASE:-carbon_chain_ledger}"

mysql -uroot -p"${MYSQL_ROOT_PASSWORD}" <<SQL
CREATE DATABASE IF NOT EXISTS \`${LEDGER_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS '${LEDGER_USER}'@'%' IDENTIFIED BY '${LEDGER_PWD}';
ALTER USER '${LEDGER_USER}'@'%' IDENTIFIED BY '${LEDGER_PWD}';
REVOKE ALL PRIVILEGES, GRANT OPTION FROM '${LEDGER_USER}'@'%';
GRANT SELECT, INSERT, CREATE ON \`${LEDGER_DB}\`.* TO '${LEDGER_USER}'@'%';
FLUSH PRIVILEGES;
SQL
