#!/bin/sh
set -eu
# 碳链通 L3 独立账本库初始化账号脚本（动态读取环境变量，物理禁止 DELETE / DROP）
# 说明：
#  1. MySQL 8 要求列级 GRANT 时目标表必须已存在，故首次建库阶段授予 SELECT, INSERT, CREATE, UPDATE（严禁 DELETE / DROP / ALTER）。
#  2. 首次启动完成建表后，运维可执行同目录 03-ledger-lockdown.sh 将 UPDATE 进一步收紧至
#     chain_tx(block_index, status, confirmed_at, anchor_status, anchor_batch_no) 与 chain_node 统计列，
#     实现 chain_block 及所有交易载荷/哈希/签名字段 100% 物理不可修改。
LEDGER_USER="${LEDGER_DB_USER:-cch_ledger_append}"
LEDGER_PWD="${LEDGER_DB_PASSWORD:?LEDGER_DB_PASSWORD must be set}"
LEDGER_DB="${MYSQL_DATABASE:-carbon_chain_ledger}"

mysql -uroot -p"${MYSQL_ROOT_PASSWORD}" <<SQL
CREATE DATABASE IF NOT EXISTS \`${LEDGER_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS '${LEDGER_USER}'@'%' IDENTIFIED BY '${LEDGER_PWD}';
ALTER USER '${LEDGER_USER}'@'%' IDENTIFIED BY '${LEDGER_PWD}';
REVOKE ALL PRIVILEGES, GRANT OPTION FROM '${LEDGER_USER}'@'%';
GRANT SELECT, INSERT, CREATE, UPDATE ON \`${LEDGER_DB}\`.* TO '${LEDGER_USER}'@'%';
FLUSH PRIVILEGES;
SQL
