#!/usr/bin/env node
const assert = require('node:assert/strict');
const express = require('express');
const db = require('../server/db');
const anchor = require('../server/services/anchor');

const original = {
  getChain: anchor.getChain,
  query: db.query,
  ledgerQuery: db.ledgerQuery,
  ledgerOne: db.ledgerOne,
};

anchor.getChain = async () => ({ stats: async () => ({ tipHeight: 3, blocks: 4, totalTxs: 5 }) });
db.query = async () => { throw new Error('chain stats must not query enterprise identities'); };
db.ledgerQuery = async (sql) => {
  assert.doesNotMatch(sql, /from_address/i);
  return [{ type: 'EMISSION_REPORT', cnt: 2 }];
};
db.ledgerOne = async () => ({ s: 256, t: 5 });

const app = express();
app.use('/api/chain', require('../server/routes/chain'));
const server = app.listen(0, async () => {
  try {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/api/chain/stats`);
    assert.equal(response.status, 200);
    const body = await response.json();
    const text = JSON.stringify(body);
    assert.equal(body.data.tipHeight, 3);
    assert.equal(body.data.totalTxInBlocks, 5);
    assert.doesNotMatch(text, /topAccounts|wallet_address|from_address|enterprise/i);
    console.log('anonymous chain stats: ok');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    server.close(() => {
      anchor.getChain = original.getChain;
      db.query = original.query;
      db.ledgerQuery = original.ledgerQuery;
      db.ledgerOne = original.ledgerOne;
    });
  }
});
