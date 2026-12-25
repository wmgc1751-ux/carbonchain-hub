#!/usr/bin/env node
const assert = require('node:assert/strict');
const db = require('../server/db');
const consortium = require('../server/services/consortium');
const { Blockchain } = require('../server/blockchain/chain');

const original = {
  ledgerQuery: db.ledgerQuery,
  ledgerOne: db.ledgerOne,
  syncAll: consortium.syncAll,
};

const nodes = [
  { node_id: 'active-1', status: 'ACTIVE', replica_height: 0, replica_tip: 'g' },
  { node_id: 'active-2', status: 'ACTIVE', replica_height: 0, replica_tip: 'g' },
  { node_id: 'active-3', status: 'ACTIVE', replica_height: 0, replica_tip: 'g' },
  { node_id: 'active-4', status: 'ACTIVE', replica_height: 0, replica_tip: 'g' },
  { node_id: 'active-5', status: 'ACTIVE', replica_height: 0, replica_tip: 'g' },
  { node_id: 'revoked-1', status: 'REVOKED', replica_height: 0, replica_tip: 'g' },
];
const blocks = [
  { block_index: 0, block_hash: 'g' },
  { block_index: 1, block_hash: 'h1' },
  { block_index: 2, block_hash: 'h2' },
];
const replicaRows = new Map();
let failNextBlockRead = false;

db.ledgerQuery = async (sql, params = []) => {
  if (sql.includes("SELECT node_id FROM chain_node WHERE status = 'ACTIVE'")) {
    return nodes.filter((n) => n.status === 'ACTIVE').map((n) => ({ node_id: n.node_id }));
  }
  if (sql.includes('SELECT block_index, block_hash FROM chain_block WHERE block_index >= ?')) {
    if (failNextBlockRead) {
      failNextBlockRead = false;
      throw new Error('temporary ledger read failure');
    }
    return blocks.filter((b) => b.block_index >= Number(params[0]));
  }
  if (sql.includes('INSERT INTO chain_node_replica')) {
    for (let i = 0; i < params.length; i += 3) {
      const [nodeId, index, hash] = params.slice(i, i + 3);
      replicaRows.set(`${nodeId}:${index}`, hash);
    }
    return [];
  }
  if (sql.includes('UPDATE chain_node SET replica_height = ?')) {
    const node = nodes.find((n) => n.node_id === params[2]);
    node.replica_height = Number(params[0]);
    node.replica_tip = params[1];
    return [];
  }
  throw new Error(`Unexpected ledger query: ${sql}`);
};

db.ledgerOne = async (sql, params = []) => {
  if (sql.includes('SELECT * FROM chain_node WHERE node_id = ?')) {
    return nodes.find((n) => n.node_id === params[0]) || null;
  }
  throw new Error(`Unexpected ledger query: ${sql}`);
};

async function main() {
  try {
    const first = await consortium.syncAll();
    assert.equal(first.length, 5, 'all five active nodes are synchronized');
    assert.ok(nodes.slice(0, 5).every((n) => n.replica_height === 2 && n.replica_tip === 'h2'),
      'five active replicas reach the main-chain tip');
    assert.equal(nodes[5].replica_height, 0, 'revoked node remains excluded');

    blocks.push({ block_index: 3, block_hash: 'h3' });
    failNextBlockRead = true;
    await assert.rejects(consortium.syncAll(), /temporary ledger read failure/);
    const recovered = await consortium.syncAll();
    assert.equal(recovered.length, 5);
    assert.ok(nodes.slice(0, 5).every((n) => n.replica_height === 3 && n.replica_tip === 'h3'),
      'retry restores 5/5 active-node consistency');

    let syncCalls = 0;
    consortium.syncAll = async () => { syncCalls++; throw new Error('sync unavailable'); };
    const chain = new Blockchain({ query: async () => [] }, { consensusMode: 'POW' });
    chain.blocks = [{ index: 0, hash: 'g' }];
    chain.alignHeight = async () => {};
    chain._buildPowBlock = async () => ({
      index: 1, hash: 'h1', prevHash: 'g', merkleRoot: 'm1', timestamp: 1,
      nonce: 0, difficulty: 0, consensus: 'POW', proposer: null, proposerSig: null,
      txCount: 0, miner: 'test', sizeBytes: 1, mineTime: 1,
    });
    const block = await chain.mineBlock();
    assert.equal(block.index, 1);
    assert.equal(syncCalls, 1, 'a committed block attempts replica synchronization');
    console.log('replica sync selftest: 5/5 active consistency, revoked exclusion, retry recovery, and non-blocking post-commit sync passed');
  } finally {
    db.ledgerQuery = original.ledgerQuery;
    db.ledgerOne = original.ledgerOne;
    consortium.syncAll = original.syncAll;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
