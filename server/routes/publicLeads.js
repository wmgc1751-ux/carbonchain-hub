/**
 * routes/publicLeads.js —— V3.2 免登录 B2B 商业留资与预约接口（HP-V3.2-02）
 * ==================================================================================
 * 挂载点：`/api/public`（位于 routes/public.js 之前，完全免登录）
 *   POST /api/public/leads   接收官网门户 SKU 选配/模式 A 试跑/Demo 预约留资，返回 LEAD-xxxx 回执
 *   GET  /api/public/leads   （仅 ADMIN/REGULATOR 登录态）查询已收到的 B2B 留资线索
 *
 * @module routes/publicLeads
 */
'use strict';

const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const { authRequired, requireRole, ok, fail, wrap } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rate-limit');

const router = express.Router();

const leadsRateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 10,
  message: '留资提交过于频繁（单 IP 10 分钟最多 10 次），请稍后再试',
});

const PHONE_RE = /^(?:\+?\d{1,4}[-\s]?)?(?:1[3-9]\d{9}|0\d{2,3}[-\s]?\d{7,8}|\d{7,15})$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const memLeads = [];
let schemaReady = false;

const VALID_MODES = new Set(['PURCHASE', 'TRIAL_MODE_A', 'DEMO']);

async function ensureSchema() {
  if (schemaReady) return true;
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS b2b_commercial_lead (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        lead_id VARCHAR(40) NOT NULL UNIQUE,
        company_name VARCHAR(160) NOT NULL,
        contact_name VARCHAR(80) NOT NULL,
        phone VARCHAR(40) NOT NULL,
        email VARCHAR(120) NULL,
        sku_code VARCHAR(64) NULL,
        sku_name VARCHAR(120) NULL,
        quantity INT NOT NULL DEFAULT 1,
        estimated_price_text VARCHAR(120) NULL,
        industry VARCHAR(80) NULL,
        mode VARCHAR(32) NOT NULL DEFAULT 'TRIAL_MODE_A',
        note VARCHAR(500) NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'RECEIVED',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_lead_created (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
    schemaReady = true;
    return true;
  } catch (e) {
    return false;
  }
}

function generateLeadId() {
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `LEAD-${d}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

/**
 * V3.3 Top 1：异步无阻塞推送线索至企微 / 飞书 Webhook（3 秒超时，失败仅打 warn，绝不影响留资 200）。
 */
function dispatchLeadWebhook(record) {
  const webhookUrl = String(process.env.LEAD_WEBHOOK_URL || '').trim();
  if (!webhookUrl || typeof fetch !== 'function') return Promise.resolve({ skipped: true });

  const modeLabel = record.mode === 'PURCHASE' ? '正式采购咨询'
    : (record.mode === 'DEMO' ? '产品演示预约' : '模式A免费试跑');
  const summaryLines = [
    `[瀚海碳链通 · 新B2B留资] ${record.leadId}`,
    `企业：${record.companyName}${record.industry ? `（${record.industry}）` : ''}`,
    `联系人：${record.contactName} / ${record.phone}${record.email ? ` / ${record.email}` : ''}`,
    `意向SKU：${record.skuName} (${record.skuCode}) × ${record.quantity}${record.estimatedPriceText ? ` | ${record.estimatedPriceText}` : ''}`,
    `意向类型：${modeLabel}`,
    record.note ? `备注：${record.note}` : null,
  ].filter(Boolean);
  const plainText = summaryLines.join('\n');
  const mdText = [
    `### 瀚海碳链通 · 新 B2B 留资（${record.leadId}）`,
    `> **企业**：${record.companyName}${record.industry ? `（${record.industry}）` : ''}`,
    `> **联系人**：${record.contactName}（${record.phone}${record.email ? ` / ${record.email}` : ''}）`,
    `> **意向 SKU**：${record.skuName} \`${record.skuCode}\` × ${record.quantity}${record.estimatedPriceText ? `（${record.estimatedPriceText}）` : ''}`,
    `> **类型**：${modeLabel}`,
    record.note ? `> **备注**：${record.note}` : null,
  ].filter(Boolean).join('\n');

  const lowerUrl = webhookUrl.toLowerCase();
  let body;
  if (lowerUrl.includes('feishu.cn') || lowerUrl.includes('larksuite.com')) {
    body = { msg_type: 'text', content: { text: plainText } };
  } else if (lowerUrl.includes('qyapi.weixin.qq.com') || lowerUrl.includes('wechat')) {
    body = { msgtype: 'markdown', markdown: { content: mdText } };
  } else {
    body = { msgtype: 'markdown', markdown: { content: mdText }, msg_type: 'text', content: { text: plainText } };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  if (timer.unref) timer.unref();

  return fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: controller.signal,
  })
    .then((res) => {
      clearTimeout(timer);
      if (!res.ok) console.warn(`[publicLeads] webhook HTTP ${res.status} (${record.leadId})`);
      return { ok: res.ok, status: res.status };
    })
    .catch((err) => {
      clearTimeout(timer);
      console.warn(`[publicLeads] webhook dispatch failed (${record.leadId}):`, err && err.message ? err.message : err);
      return { ok: false, error: err && err.message ? err.message : String(err) };
    });
}

async function createLead(b = {}) {
  /* V3.5.1 轻量人机校验：蜜罐字段 website 非空直接拦截；若传算术验证码则严格校验 */
  if (b.website !== undefined && b.website !== null && String(b.website).trim() !== '') {
    const e = new Error('检测到异常自动化提交，请求已被拦截');
    e.status = 400;
    throw e;
  }
  const hasCaptcha = b.captchaA !== undefined || b.captchaB !== undefined || b.captchaAnswer !== undefined;
  if (hasCaptcha) {
    const a = Number(b.captchaA);
    const c = Number(b.captchaB);
    const ans = Number(b.captchaAnswer);
    if (!Number.isFinite(a) || !Number.isFinite(c) || !Number.isFinite(ans) || (a + c !== ans)) {
      const e = new Error('人机算术校验未通过，请重新计算后提交');
      e.status = 400;
      throw e;
    }
  }

  const companyName = String(b.companyName || '').trim().slice(0, 160);
  const contactName = String(b.contactName || '').trim().slice(0, 80);
  const phone = String(b.phone || '').trim().slice(0, 40);
  if (!companyName) { const e = new Error('companyName（企业名称）必填'); e.status = 400; throw e; }
  if (!contactName) { const e = new Error('contactName（联系人）必填'); e.status = 400; throw e; }
  if (!phone) { const e = new Error('phone（联系电话）必填'); e.status = 400; throw e; }
  if (!PHONE_RE.test(phone)) { const e = new Error('phone 格式不正确，请填写有效的手机号或固定电话'); e.status = 400; throw e; }

  const email = b.email ? String(b.email).trim().slice(0, 120) : null;
  if (email && !EMAIL_RE.test(email)) { const e = new Error('email 格式不正确，请填写有效的电子邮箱'); e.status = 400; throw e; }
  const skuCode = String(b.skuCode || 'HH-CBAM-PASSPORT').trim().slice(0, 64);
  const skuName = String(b.skuName || skuCode).trim().slice(0, 120);
  const quantity = Math.max(1, Math.min(9999, Number(b.quantity) || 1));
  const estimatedPriceText = String(b.estimatedPriceText || '').trim().slice(0, 120) || null;
  const industry = b.industry ? String(b.industry).trim().slice(0, 80) : null;
  const rawMode = String(b.mode || 'TRIAL_MODE_A').trim().toUpperCase();
  const mode = VALID_MODES.has(rawMode) ? rawMode : 'TRIAL_MODE_A';
  const note = b.note ? String(b.note).trim().slice(0, 500) : null;

  const leadId = generateLeadId();
  const createdAt = new Date().toISOString();
  const record = {
    leadId,
    companyName,
    contactName,
    phone,
    email,
    skuCode,
    skuName,
    quantity,
    estimatedPriceText,
    industry,
    mode,
    note,
    status: 'RECEIVED',
    createdAt,
    storageMode: 'memory',
  };

  if (await ensureSchema()) {
    try {
      await db.query(
        `INSERT INTO b2b_commercial_lead
          (lead_id, company_name, contact_name, phone, email, sku_code, sku_name,
           quantity, estimated_price_text, industry, mode, note, status)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'RECEIVED')`,
        [leadId, companyName, contactName, phone, email, skuCode, skuName,
          quantity, estimatedPriceText, industry, mode, note]
      );
      record.storageMode = 'database';
    } catch (e) {
      memLeads.unshift(record);
    }
  } else {
    memLeads.unshift(record);
  }

  /* 异步无阻塞推送企微/飞书 Webhook，不阻塞 200 返回 */
  dispatchLeadWebhook(record);

  return record;
}

/** 免登录 B2B 留资提交（单 IP 10 分钟最多 10 次防刷） */
router.post('/leads', leadsRateLimiter, wrap(async (req, res) => {
  try {
    const r = await createLead(req.body || {});
    ok(res, {
      leadId: r.leadId,
      createdAt: r.createdAt,
      status: r.status,
      companyName: r.companyName,
      skuCode: r.skuCode,
      mode: r.mode,
    }, `预约留资已受理（回执号：${r.leadId}），专属顾问将于 1 个工作日内联系您`);
  } catch (e) {
    fail(res, e.message, e.status || 400);
  }
}));

/** 内部管理/监管端查留资列表（防匿名枚举客户隐私） */
router.get('/leads', authRequired, requireRole('ADMIN', 'REGULATOR'), wrap(async (req, res) => {
  if (await ensureSchema()) {
    try {
      const rows = await db.query('SELECT * FROM b2b_commercial_lead ORDER BY id DESC LIMIT 100');
      return ok(res, { count: rows.length, items: rows });
    } catch (e) { /* fallback */ }
  }
  ok(res, { count: memLeads.length, items: memLeads.slice(0, 100) });
}));

router.createLead = createLead;
router.dispatchLeadWebhook = dispatchLeadWebhook;
module.exports = router;
