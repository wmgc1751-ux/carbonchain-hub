/**
 * tools/verify-contracts.mjs —— 自动化 JSON Schema 契约门禁（零外部依赖，纯 Node 22）
 * ==================================================================================
 * 职责（HO-20261226-15）：
 *   1. 加载 `02-平台与小程序源码/contracts/schemas/` 下全部 5 份 `.schema.json`，
 *      验证其 JSON 合法性与 Draft 2020-12 结构完整性；
 *   2. 运行内置轻量 JSON Schema Draft 2020-12 核心验证器（支持 $ref / $defs / type /
 *      required / properties / additionalProperties / enum / const / pattern /
 *      minLength / maxLength / minimum / maximum / items / oneOf / anyOf）；
 *   3. 对每份 Schema 执行正向合法样本（必须 PASS）与负向违规样本（必须 FAIL）双检验，
 *      确保契约规范不是纸面文档，而是可机器执法的 CI 门禁。
 *
 * 用法：npm run verify:contracts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCHEMAS_DIR = path.resolve(__dirname, '../../../contracts/schemas');

const EXPECTED_SCHEMAS = [
  'api-envelope.schema.json',
  'chain-block.schema.json',
  'chain-tx-evidence.schema.json',
  'jwt-claims.schema.json',
  'internal-biz-sync.schema.json',
];

/* ==================================================================
 * 一、零依赖 JSON Schema Draft 2020-12 核心验证器
 * ================================================================== */
function resolveRef(rootSchema, ref) {
  if (!ref || !ref.startsWith('#/')) {
    throw new Error(`不支持的外部 $ref：${ref}`);
  }
  const parts = ref.slice(2).split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = rootSchema;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object' || !(part in cur)) {
      throw new Error(`无法解析 $ref：${ref}`);
    }
    cur = cur[part];
  }
  return cur;
}

function checkType(val, expected) {
  if (Array.isArray(expected)) return expected.some((t) => checkType(val, t));
  if (expected === 'null') return val === null;
  if (expected === 'array') return Array.isArray(val);
  if (expected === 'object') return val !== null && typeof val === 'object' && !Array.isArray(val);
  if (expected === 'integer') return typeof val === 'number' && Number.isInteger(val);
  if (expected === 'number') return typeof val === 'number' && Number.isFinite(val);
  if (expected === 'string') return typeof val === 'string';
  if (expected === 'boolean') return typeof val === 'boolean';
  return true;
}

function validate(schema, value, rootSchema = schema, loc = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;

  if (schema.$ref) {
    const target = resolveRef(rootSchema, schema.$ref);
    return validate(target, value, rootSchema, loc);
  }

  if (schema.oneOf) {
    const matches = schema.oneOf.map((sub) => validate(sub, value, rootSchema, loc));
    const passCount = matches.filter((errs) => errs.length === 0).length;
    if (passCount !== 1) {
      errors.push(`${loc}: oneOf 期望恰好匹配 1 个分支，实际匹配 ${passCount} 个`);
    }
    return errors;
  }

  if (schema.anyOf) {
    const matches = schema.anyOf.map((sub) => validate(sub, value, rootSchema, loc));
    if (!matches.some((errs) => errs.length === 0)) {
      errors.push(`${loc}: anyOf 未匹配任何分支`);
    }
    return errors;
  }

  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${loc}: 期望常量 ${JSON.stringify(schema.const)}，实际 ${JSON.stringify(value)}`);
  }

  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${loc}: 值 ${JSON.stringify(value)} 不在枚举 ${JSON.stringify(schema.enum)} 中`);
  }

  if (schema.type !== undefined && !checkType(value, schema.type)) {
    errors.push(`${loc}: 类型不匹配，期望 ${JSON.stringify(schema.type)}，实际 ${value === null ? 'null' : (Array.isArray(value) ? 'array' : typeof value)}`);
    return errors;
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${loc}: 长度 ${value.length} 小于 minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${loc}: 长度 ${value.length} 大于 maxLength ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined) {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        errors.push(`${loc}: 字符串 "${value}" 不匹配正则 ${schema.pattern}`);
      }
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${loc}: 数值 ${value} 小于 minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${loc}: 数值 ${value} 大于 maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      errors.push(...validate(schema.items, value[i], rootSchema, `${loc}[${i}]`));
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!(reqKey in value) || value[reqKey] === undefined) {
          errors.push(`${loc}: 缺少必填字段 "${reqKey}"`);
        }
      }
    }
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(value)) {
      if (k in props) {
        errors.push(...validate(props[k], v, rootSchema, `${loc}.${k}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${loc}: 禁止未声明字段 "${k}"`);
      }
    }
  }

  return errors;
}

/* ==================================================================
 * 二、现网契约正向 + 负向测试样本（覆盖全部 5 份 Schema）
 * ================================================================== */
const HEX64_A = 'a'.repeat(64);
const HEX64_B = 'b'.repeat(64);
const HEX64_C = 'c'.repeat(64);

const SUITE = {
  'api-envelope.schema.json': {
    positive: [
      {
        name: '标准成功信封（code=0）',
        sample: { code: 0, message: 'ok', data: { height: 2468 } },
      },
      {
        name: '标准错误信封（权威链 503 降级）',
        sample: { code: 503, message: '权威链暂不可用，请稍后重试', data: null },
      },
    ],
    negative: [
      {
        name: '非法错误码（code=200 且无 data）',
        sample: { code: 200, message: 'bad envelope' },
      },
      {
        name: '错误信封泄露额外调试字段（additionalProperties=false）',
        sample: { code: 500, message: '服务器内部错误', data: null, stack: 'Error: SQL syntax' },
      },
    ],
  },
  'chain-block.schema.json': {
    positive: [
      {
        name: '权威链 PoA 区块实体（整秒 timestamp）',
        sample: {
          index: 2468,
          hash: HEX64_A,
          prevHash: HEX64_B,
          merkleRoot: HEX64_C,
          nonce: 0,
          difficulty: 0,
          consensus: 'POA',
          proposer: 'node-regulator-01',
          proposerSig: '3045022100...',
          txCount: 2,
          timestamp: 1766678400,
          blockTime: '2026-12-25 16:00:00',
        },
      },
      {
        name: '小程序 chainProxy 适配区块详情',
        sample: {
          height: 2468,
          hash: HEX64_A,
          prevHash: HEX64_B,
          merkleRoot: HEX64_C,
          nonce: 0,
          proposer: 'node-regulator-01',
          timestamp: 1766678400,
          txHashes: [HEX64_A, HEX64_B],
          hashInput: `2468|1766678400|${HEX64_C}|${HEX64_B}|POA|node-regulator-01|0`,
          prevHashActual: HEX64_B,
          linkOk: true,
          merkleRootMatches: true,
          txCount: 2,
          txs: [{ txId: HEX64_A }],
        },
      },
    ],
    negative: [
      {
        name: '浮点 timestamp 违反整秒契约',
        sample: {
          index: 10,
          hash: HEX64_A,
          prevHash: HEX64_B,
          merkleRoot: HEX64_C,
          nonce: 0,
          consensus: 'POA',
          txCount: 1,
          timestamp: 1766678400.5,
        },
      },
      {
        name: '非 64 位 hex 区块哈希',
        sample: {
          index: 10,
          hash: 'short-hash',
          prevHash: HEX64_B,
          merkleRoot: HEX64_C,
          nonce: 0,
          consensus: 'POA',
          txCount: 1,
          timestamp: 1766678400,
        },
      },
    ],
  },
  'chain-tx-evidence.schema.json': {
    positive: [
      {
        name: '内部锚定请求（FILE_ANCHOR）',
        sample: {
          txType: 'FILE_ANCHOR',
          bizNo: 'DOC202612250001',
          payload: { sourceSha256: HEX64_A },
          fromLabel: 'ent:65',
        },
      },
      {
        name: '匿名访问权威链交易详情（明文已脱敏 payload=null）',
        sample: {
          tx: {
            txId: HEX64_A,
            txType: 'EMISSION_REPORT',
            bizNo: 'ER2026120001',
            blockIndex: 2468,
            payloadHash: HEX64_B,
            status: 'CONFIRMED',
          },
          payload: null,
          payloadRedacted: true,
          payloadRedactedReason: '匿名访客仅可查哈希验真，登录后可查看明文',
          verify: { signatureValid: true, payloadIntact: true },
          merkle: { leafIndex: 0, leafHash: HEX64_A, root: HEX64_C, path: [], rootMatches: true, verified: true },
        },
      },
    ],
    negative: [
      {
        name: '未知 txType 枚举值',
        sample: { txType: 'FAKE_TYPE', bizNo: 'DOC001' },
      },
      {
        name: '内部锚定请求包含未声明字段（additionalProperties=false）',
        sample: { txType: 'FILE_ANCHOR', bizNo: 'DOC001', hackField: true },
      },
    ],
  },
  'jwt-claims.schema.json': {
    positive: [
      {
        name: '双端归一 JWT Claims（含 id/uid & orgId/entId & jti）',
        sample: {
          id: 101,
          uid: 101,
          username: 'ent_zjbd',
          role: 'ENTERPRISE',
          realName: '保定焚烧案例A填报员',
          name: '保定焚烧案例A填报员',
          orgId: 65,
          entId: 65,
          orgName: '保定焚烧案例 A',
          org: '保定焚烧案例 A',
          jti: 'jti-20261225-abcdef',
          iat: 1766670000,
          exp: 1766698800,
        },
      },
    ],
    negative: [
      {
        name: '非法角色枚举（SUPER_ROOT）',
        sample: {
          id: 1,
          username: 'hacker',
          role: 'SUPER_ROOT',
          iat: 1766670000,
          exp: 1766698800,
        },
      },
      {
        name: '缺少必填字段 exp',
        sample: {
          id: 1,
          username: 'ent001',
          role: 'ENTERPRISE',
          iat: 1766670000,
        },
      },
    ],
  },
  'internal-biz-sync.schema.json': {
    positive: [
      {
        name: 'ADR-0002 企业月报同步请求',
        sample: {
          entId: 65,
          entName: '保定焚烧案例 A',
          period: '2026-12',
          scope1: 1200.5,
          scope2: 457.38,
          total: 1657.88,
          energy: null,
          actorUser: 'ent_zjbd',
          actorRole: 'ENTERPRISE',
        },
      },
      {
        name: 'ADR-0002 监管预警处置请求',
        sample: {
          actorUser: 'reg001',
          actorName: '监管员',
          actorRole: 'REGULATOR',
          action: 'CLOSED',
          note: '已下发整改通知',
        },
      },
      {
        name: 'ADR-0002 核查接单请求',
        sample: {
          actorUser: 'ver001',
          actorOrg: '大连碳中和技术研究院有限公司',
          actorRole: 'VERIFIER',
        },
      },
      {
        name: 'ADR-0002 核查结论提交请求（校验 $defs.verifySubmitRequest）',
        def: '#/$defs/verifySubmitRequest',
        sample: {
          actorUser: 'ver001',
          actorOrg: '大连碳中和技术研究院有限公司',
          actorRole: 'VERIFIER',
          conclusion: '基本符合',
          deviationPct: 1.25,
          note: '现场核验一致',
          checklist: ['source', 'cems'],
        },
      },
    ],
    negative: [
      {
        name: 'ADMIN 越权冒充企业提交月报（违反 actorRole const=ENTERPRISE）',
        sample: {
          entId: 65,
          period: '2026-12',
          scope1: 100,
          scope2: 50,
          total: 150,
          actorUser: 'admin',
          actorRole: 'ADMIN',
        },
      },
      {
        name: 'period 格式非法（非 YYYY-MM）',
        sample: {
          entId: 65,
          period: '2026Q4',
          scope1: 100,
          scope2: 50,
          total: 150,
          actorUser: 'ent001',
          actorRole: 'ENTERPRISE',
        },
      },
    ],
  },
};

/* ==================================================================
 * 三、主执行流程
 * ================================================================== */
console.log('════════ 自动化 JSON Schema 契约门禁（verify:contracts） ════════');
console.log(`  契约目录：${SCHEMAS_DIR}\n`);

let totalChecks = 0;
let failedChecks = 0;

function report(ok, label, detail = '') {
  totalChecks++;
  if (ok) {
    console.log(`  ✔ ${label}${detail ? ' — ' + detail : ''}`);
  } else {
    failedChecks++;
    console.error(`  ✘ ${label}${detail ? ' — ' + detail : ''}`);
  }
}

for (const fileName of EXPECTED_SCHEMAS) {
  const fullPath = path.join(SCHEMAS_DIR, fileName);
  if (!fs.existsSync(fullPath)) {
    report(false, `${fileName} 存在性检查`, '文件不存在');
    continue;
  }

  let schema;
  try {
    schema = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  } catch (e) {
    report(false, `${fileName} JSON 语法解析`, e.message);
    continue;
  }

  const structOk = Boolean(
    schema &&
    typeof schema.$schema === 'string' &&
    schema.$schema.includes('json-schema.org') &&
    (schema.type || schema.oneOf || schema.anyOf) &&
    (schema.properties || schema.$defs || schema.oneOf || schema.anyOf)
  );
  report(structOk, `[结构] ${fileName}`, `${schema.title || '无标题'}`);
  if (!structOk) continue;

  const cases = SUITE[fileName];
  if (!cases || !cases.positive?.length || !cases.negative?.length) {
    report(false, `[用例覆盖] ${fileName}`, '缺少正向或负向测试样本');
    continue;
  }

  for (const pos of cases.positive) {
    const targetSchema = pos.def ? { $ref: pos.def } : schema;
    const errs = validate(targetSchema, pos.sample, schema);
    report(errs.length === 0, `[正向 PASS] ${fileName} :: ${pos.name}`, errs.length ? errs.join('; ') : '校验通过');
  }

  for (const neg of cases.negative) {
    const targetSchema = neg.def ? { $ref: neg.def } : schema;
    const errs = validate(targetSchema, neg.sample, schema);
    report(errs.length > 0, `[负向 FAIL] ${fileName} :: ${neg.name}`, errs.length ? `已拦截(${errs[0]})` : '未能拦截非法样本（缺陷）');
  }
}

console.log('\n────────────────────────────────────────────────────────────────');
console.log(`  总计：${totalChecks - failedChecks}/${totalChecks} 项通过，失败 ${failedChecks} 项`);
console.log('────────────────────────────────────────────────────────────────');

if (failedChecks > 0) process.exit(1);
