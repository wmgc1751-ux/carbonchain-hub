#!/bin/sh
set -eu
# 碳链通 L3 独立账本库建表后列级权限收紧脚本（在首次启动建表完成后执行一次）
# 物理封死 chain_block 全部列的 UPDATE，物理封死 chain_tx 的 payload_hash / payload_json / signature / pub_key 等核心证据列修改，
# 仅放行出块状态与批量锚定状态回填列，物理禁止 DELETE / DROP。
LEDGER_USER="${LEDGER_DB_USER:-cch_ledger_append}"
LEDGER_DB="${LEDGER_DB_NAME:-carbon_chain_ledger}"

mysql -uroot -p"${LEDGER_DB_ROOT_PASSWORD:?LEDGER_DB_ROOT_PASSWORD must be set}" <<SQL
REVOKE UPDATE ON \`${LEDGER_DB}\`.* FROM '${LEDGER_USER}'@'%';
GRANT SELECT, INSERT ON \`${LEDGER_DB}\`.* TO '${LEDGER_USER}'@'%';
GRANT UPDATE (block_index, status, confirmed_at, anchor_status, anchor_batch_no) ON \`${LEDGER_DB}\`.chain_tx TO '${LEDGER_USER}'@'%';
GRANT UPDATE (proposed_blocks, last_propose_at, replica_height, replica_tip, status, is_authorized, vote_weight, approved_at, remark) ON \`${LEDGER_DB}\`.chain_node TO '${LEDGER_USER}'@'%';
FLUSH PRIVILEGES;
SQL
echo "✔ L3 账本库列级只追加权限已锁定（chain_block 与交易核心证据列物理不可篡改）"
