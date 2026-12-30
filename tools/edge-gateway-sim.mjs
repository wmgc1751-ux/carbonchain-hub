#!/usr/bin/env node
/**
 * tools/edge-gateway-sim.mjs —— 工厂边缘数采 Sidecar 零依赖模拟器（HP-V3.7-BE）
 * ==================================================================================
 * 用法：
 *   node tools/edge-gateway-sim.mjs --dry-run                             # 本地离线自测（验签200 + 篡改401 + 重放401）
 *   node tools/edge-gateway-sim.mjs --url http://127.0.0.1:8300/api/edge/webhook/ingest --ent 65 --protocol MQTT
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const gm = require(path.resolve(__dirname, '../server/blockchain/gm-crypto.js'));
const edgeIngest = require(path.resolve(__dirname, '../server/routes/edgeIngest.js'));

function parseArgs(argv) {
  const args = {
    dryRun: argv.includes('--dry-run'),
    url: 'http://127.0.0.1:8300/api/edge/webhook/ingest',
    entId: 65,
    deviceId: 'EDGE-GW-HB-001',
    protocol: 'MQTT_BRIDGE',
    period: new Date().toISOString().slice(0, 7),
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url' && argv[i + 1]) args.url = argv[++i];
    else if (argv[i] === '--ent' && argv[i + 1]) args.entId = Number(argv[++i]);
    else if (argv[i] === '--device' && argv[i + 1]) args.deviceId = argv[++i];
    else if (argv[i] === '--protocol' && argv[i + 1]) args.protocol = argv[++i];
    else if (argv[i] === '--period' && argv[i + 1]) args.period = argv[++i];
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log('════════ 瀚海边缘数采 Sidecar 模拟器（SM2-with-SM3） ════════');

  // 1. 生成边缘硬件 SM2 密钥对
  const wallet = gm.generateSm2Wallet();
  console.log(`  设备 ID：${args.deviceId} | 协议：${args.protocol}`);
  console.log(`  SM2 地址：${wallet.address}`);

  // 2. 构造模拟工厂电表 + CEMS 载荷
  const basePayload = {
    deviceId: args.deviceId,
    entId: args.entId,
    period: args.period,
    timestamp: Date.now(),
    protocol: args.protocol,
    metrics: [
      { sourceCode: 'POWER', sourceName: '1号主变关口智能电表', value: 128.45, unit: 'MWh' },
      { sourceCode: 'COAL', sourceName: '2号锅炉皮带秤入炉煤', value: 42.8, unit: 't' },
    ],
  };

  const { signature, attestationHash } = edgeIngest.signEdgePayload(basePayload, wallet.privateKey);
  const signedBody = {
    ...basePayload,
    publicKey: wallet.publicKey,
    signature,
  };
  console.log(`  载荷 SM3 摘要：${attestationHash}`);

  if (args.dryRun) {
    console.log('  模式：--dry-run（本地离线三项攻防自测）');
    // ① 合法签名应返回 200
    const rOk = await edgeIngest.verifyAndIngestPayload(signedBody);
    if (!rOk.verified || rOk.status !== 200) {
      throw new Error(`合法签名未通过：${JSON.stringify(rOk)}`);
    }
    console.log(`  ✔ [1/3] 合法 SM2 签名入账通过（HTTP 200, ingestId=${rOk.entry.ingestId}）`);

    // ② 重放同一签名包应拦截 401
    const rReplay = await edgeIngest.verifyAndIngestPayload(signedBody);
    if (rReplay.verified || rReplay.status !== 401) {
      throw new Error(`重放攻击未被拦截：${JSON.stringify(rReplay)}`);
    }
    console.log(`  ✔ [2/3] 重放攻击已拦截（HTTP 401: ${rReplay.entry.reason}）`);

    // ③ 篡改 1 位数值应拦截 401
    const tampered = {
      ...signedBody,
      timestamp: Date.now() + 1,
      metrics: [
        { sourceCode: 'POWER', sourceName: '1号主变关口智能电表', value: 12.845, unit: 'MWh' },
        { sourceCode: 'COAL', sourceName: '2号锅炉皮带秤入炉煤', value: 42.8, unit: 't' },
      ],
    };
    const rTamper = await edgeIngest.verifyAndIngestPayload(tampered);
    if (rTamper.verified || rTamper.status !== 401) {
      throw new Error(`载荷篡改未被拦截：${JSON.stringify(rTamper)}`);
    }
    console.log(`  ✔ [3/3] 载荷篡改已拦截（HTTP 401: ${rTamper.entry.reason}）`);
    console.log('  ✔ EDGE GATEWAY SIDECAR DRY-RUN PASS (3/3)');
    return;
  }

  console.log(`  正在推送至：${args.url}`);
  const resp = await fetch(args.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(signedBody),
  });
  const json = await resp.json().catch(() => ({}));
  console.log(`  HTTP ${resp.status}:`, JSON.stringify(json, null, 2));
  if (!resp.ok) process.exit(1);
}

main().catch((e) => {
  console.error('[edge-gateway-sim] 失败：', e && e.message ? e.message : e);
  process.exit(1);
});
