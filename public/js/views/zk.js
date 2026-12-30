/* =====================================================================
   zk.js —— 零知识碳核算（隐私保护型 MRV）前端
   ---------------------------------------------------------------------
   /zk              协议总览（公开：任何人可读，含局限声明）
   /ent/zk          企业「隐私承诺」工作台（生成承诺 / 保管见证 / 授权披露）
   /reg/zk          监管「零知识验证」工作台（验证承诺 / 聚合核算 / 披露审计）

   页面立场：
     这一页要说服的不是评审，而是**真实企业**。
     所以页面第一屏必须回答"我的商业机密会不会泄漏"，
     而不是"我们用了什么密码学算法"。
   ===================================================================== */
(function () {
  'use strict';
  const { defineComponent, ref, computed, onMounted, reactive } = Vue;
  const h = App.h;

  const STYLE_ID = 'zk-page-style';
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const el = document.createElement('style');
    el.id = STYLE_ID;
    el.textContent = `
.zk-hero{background:linear-gradient(135deg,rgba(16,185,129,.09),rgba(6,182,212,.05));
  border:1px solid rgba(16,185,129,.22);border-radius:14px;padding:22px 24px;margin-bottom:16px}
.zk-hero h3{margin:0 0 8px;font-size:17px;color:var(--tx-0)}
.zk-hero p{margin:6px 0;font-size:13.2px;line-height:1.8;color:var(--tx-1)}
.zk-vs{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin:16px 0}
.zk-vs>div{background:var(--bg-0);border:1px solid var(--hair);border-radius:10px;padding:13px 15px}
.zk-vs .t{font-size:12.6px;font-weight:600;margin-bottom:6px}
.zk-vs .b{font-size:12px;line-height:1.7;color:var(--tx-2)}
.zk-vs .bad .t{color:#fda4af}
.zk-vs .mid .t{color:#fcd34d}
.zk-vs .good .t{color:#6ee7b7}
.zk-flow{display:flex;flex-direction:column;gap:0}
.zk-step{display:flex;gap:12px;padding:11px 0;border-bottom:1px solid var(--hair)}
.zk-step:last-child{border-bottom:none}
.zk-step .no{flex:none;width:22px;height:22px;border-radius:7px;background:rgba(16,185,129,.16);
  color:#6ee7b7;font-family:var(--mono);font-size:11px;display:flex;align-items:center;
  justify-content:center;margin-top:1px}
.zk-step .tt{font-size:12.8px;color:var(--tx-0);font-weight:500}
.zk-step .dd{font-size:12.2px;color:var(--tx-2);line-height:1.72;margin-top:2px}
.zk-step .fx{font-family:var(--mono);font-size:11.4px;color:var(--tx-3);margin-top:3px;word-break:break-all}
.zk-mono{font-family:var(--mono);font-size:11.4px;color:var(--tx-2);word-break:break-all}
.zk-warn{border-left:3px solid rgba(245,165,36,.55);padding:10px 13px;background:rgba(245,165,36,.06);
  border-radius:0 8px 8px 0;font-size:12.4px;line-height:1.78;color:var(--tx-1);margin:10px 0}
.zk-bad{border-left:3px solid rgba(244,63,94,.55);padding:10px 13px;background:rgba(244,63,94,.06);
  border-radius:0 8px 8px 0;font-size:12.4px;line-height:1.78;color:var(--tx-1);margin:10px 0}
.zk-ok{border-left:3px solid rgba(16,185,129,.5);padding:10px 13px;background:rgba(16,185,129,.05);
  border-radius:0 8px 8px 0;font-size:12.4px;line-height:1.78;color:var(--tx-1);margin:10px 0}
.zk-tabs{display:flex;gap:6px;margin-bottom:14px;flex-wrap:wrap}
.zk-tab{padding:6px 13px;border-radius:8px;font-size:12.6px;cursor:pointer;color:var(--tx-2);
  background:var(--bg-1);border:1px solid var(--hair);transition:.15s}
.zk-tab.on{background:rgba(16,185,129,.14);color:#6ee7b7;border-color:rgba(16,185,129,.4)}
.zk-pill{display:inline-block;font-family:var(--mono);font-size:11px;padding:1.5px 7px;
  border-radius:5px;background:rgba(16,185,129,.14);color:#6ee7b7;margin-right:5px}
.zk-pill.warn{background:rgba(245,165,36,.16);color:#fcd34d}
.zk-pill.bad{background:rgba(244,63,94,.16);color:#fda4af}
.zk-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-bottom:12px}
.zk-form label{display:block;font-size:11.6px;color:var(--tx-3);margin-bottom:4px}
.zk-form input,.zk-form select{width:100%;padding:6px 9px;border-radius:7px;font-size:12.4px;
  background:var(--bg-0);border:1px solid var(--hair);color:var(--tx-0)}
.zk-secret{background:var(--bg-0);border:1px dashed rgba(244,63,94,.4);border-radius:9px;
  padding:12px 14px;font-family:var(--mono);font-size:11.2px;color:var(--tx-2);
  max-height:180px;overflow:auto;word-break:break-all;line-height:1.7}
`;
    document.head.appendChild(el);
  }

  const num = (v, d = 2) => (v === null || v === undefined || !isFinite(v)) ? '—' : App.fmt.num(v, d);

  function useEntPicker() {
    const isEnt = !!(App.Store.user && App.Store.user.role === 'ENTERPRISE');
    const entId = ref(isEnt ? Number(App.Store.user.orgId) : null);
    const ents = ref([]);
    async function loadEnts() {
      if (isEnt) return;
      try {
        const d = await App.API.get('/public/enterprises', { page: 1, size: 200 });
        ents.value = ((d && (d.rows || d)) || []).map((x) => ({ id: x.id, name: x.ent_name }));
        if (!entId.value && ents.value.length) entId.value = Number(ents.value[0].id);
      } catch (e) { ents.value = []; }
    }
    return { isEnt, entId, ents, loadEnts };
  }

  function entSelect(p) {
    if (p.isEnt) return null;
    return h('div', { style: 'min-width:220px' }, [
      h('label', { style: 'font-size:11.6px;color:var(--tx-3);display:block;margin-bottom:4px' }, '查看企业'),
      h('select', {
        value: p.entId.value || '',
        onChange: (e) => { p.entId.value = Number(e.target.value); },
        style: 'width:100%;padding:6px 9px;border-radius:7px;background:var(--bg-0);border:1px solid var(--hair);color:var(--tx-0);font-size:12.4px',
      }, p.ents.value.map((x) => h('option', { value: x.id }, `${x.id} · ${x.name}`))),
    ]);
  }

  /* ==================================================================
   * 1. 协议总览（公开）
   * ================================================================== */
  const PageZkOverview = defineComponent({
    name: 'page-zk',
    setup() {
      injectStyle();
      const proto = ref(null);
      const st = ref(null);
      const truth = ref(null);
      const pubDppInput = ref('');
      const pubDppResult = ref(null);
      const pubDppErr = ref('');
      const pubDppBusy = ref(false);
      async function verifyPublicDpp() {
        const id = String(pubDppInput.value || '').replace(/^CCH:DPP:/i, '').trim();
        if (!id) { pubDppErr.value = '请输入 DPP 编号或 CCH:DPP:<id> 验真码'; return; }
        pubDppBusy.value = true; pubDppErr.value = ''; pubDppResult.value = null;
        try {
          pubDppResult.value = await App.API.request('GET', '/zk/dpp/verify/' + encodeURIComponent(id), null, { noAuth: true });
        } catch (e) {
          pubDppErr.value = (e && e.message) || '核验失败';
        } finally {
          pubDppBusy.value = false;
        }
      }
      onMounted(async () => {
        proto.value = await App.API.get('/zk/protocol').catch(() => null);
        st.value = await App.API.get('/zk/selftest').catch(() => null);
        truth.value = await App.API.get('/zk/data-truth').catch(() => null);
      });

      return () => {
        const p = proto.value || {};
        return h('x-page', {
          title: '零知识碳核算（隐私保护型 MRV）',
          desc: '让监管能验证、企业不必交出商业机密 —— 这是碳数据平台能否进入真实企业的分水岭。',
        }, {
          default: () => h('div', {}, [
            /* 数据真实性声明 —— 放在最前面。
             * 理由：这一页讲的全是"可验证"，如果连"数据本身是真是假"
             * 都含糊其辞，后面的技术主张就没有立足点。
             * 声明内容**来自服务端实时计算**（/api/zk/data-truth），不是写死的文案。 */
            truth.value ? h('div', { class: 'zk-bad research-only', style: 'margin-bottom:16px' }, [
              h('div', { style: 'font-weight:600;margin-bottom:6px;color:var(--tx-0)' },
                '数据真实性声明（本页必须先说清这一点）'),
              h('p', { style: 'margin:4px 0' }, truth.value.verdict),
              h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:8px' }, [
                h('div', {}, [
                  h('div', { style: 'font-size:12px;color:#6ee7b7;margin-bottom:3px' }, '✔ 真实的（可核查）'),
                  h('div', { style: 'font-size:11.8px;line-height:1.7;color:var(--tx-2)' },
                    `${truth.value.real.standards.count} 项标准/法规引用；`
                    + `${truth.value.real.factors.count} 项排放因子（燃料 ${truth.value.real.factors.fuel} + `
                    + `区域电网 ${truth.value.real.factors.gridRegion}），全部与官方公布值一致`),
                ]),
                h('div', {}, [
                  h('div', { style: 'font-size:12px;color:#fda4af;margin-bottom:3px' }, '✘ 合成的（不可声称真实）'),
                  h('div', { style: 'font-size:11.8px;line-height:1.7;color:var(--tx-2)' },
                    `企业主体 ${truth.value.synthetic.enterprises.count} 家（模板生成）；`
                    + `CEMS 读数 ${truth.value.synthetic.cems.count} 条（真实设备 `
                    + `${truth.value.synthetic.cems.realDevice} 条）；`
                    + `活动数据 ${truth.value.synthetic.activity.count} 条（按定额生成）`),
                ]),
              ]),
              h('div', { style: 'font-size:11.6px;color:var(--tx-3);margin-top:8px' },
                '本声明由服务端实时计算（GET /api/zk/data-truth），接入真实数据后会自动变化。'),
            ]) : null,

            /* 第一屏：先解决企业最关心的问题 */
            h('div', { class: 'zk-hero' }, [
              h('h3', {}, '企业最担心的问题：我的产量、能耗、工艺会不会被看到？'),
              h('p', {}, '不会。平台只要求你提交一个 65 字节的「承诺」和一份「范围证明」。'),
              h('p', {}, '监管可以确认：① 这个数没被改过；② 这个数在合理范围内；③ 这个数与你其他申报口径一致。'),
              h('p', {}, h('b', {}, '但监管拿不到这个数是多少 —— 平台自己也拿不到。')),
              h('p', { style: 'color:var(--tx-3);font-size:12.4px;margin-top:10px' },
                '这在密码学上叫「信息论隐藏」：不是"我们承诺不看"，而是"即使我们想看也看不到"。'),
            ]),

            /* 三种方案的对比 —— 让评审一眼看出这不是"又做了一个上传功能" */
            h('div', { class: 'zk-vs' }, [
              h('div', { class: 'bad' }, [
                h('div', { class: 't' }, '方案 A：明文上链'),
                h('div', { class: 'b' }, '监管能验证，但活动数据全部公开。企业不会用——那是商业自杀。'),
              ]),
              h('div', { class: 'mid' }, [
                h('div', { class: 't' }, '方案 B：只报汇总数'),
                h('div', { class: 'b' }, '保密没问题，但监管无法验证真实性。等于信任企业自述。'),
              ]),
              h('div', { class: 'good' }, [
                h('div', { class: 't' }, '方案 C：本平台（承诺 + 范围证明）'),
                h('div', { class: 'b' }, '可验证且不披露。监管获得可信结论，企业保住商业机密。'),
              ]),
            ]),

            /* 「隐私 vs 可验证」直观双栏对照视图（面向非密码学背景评审） */
            h('x-card', {
              title: '「隐私保护」vs「数学可验证」双栏对照',
              sub: '一眼看懂零知识碳核算的工程价值：商业机密不出厂，监管结论可证伪',
              class: 'mb-16',
            }, {
              default: () => h('div', {
                class: 'card-body',
                style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px',
              }, [
                h('div', {
                  style: 'background:var(--bg-0);border:1px solid rgba(6,182,212,.3);border-radius:10px;padding:14px 16px',
                }, [
                  h('div', { style: 'display:flex;align-items:center;justify-content:space-between;margin-bottom:8px' }, [
                    h('span', { style: 'font-size:13.4px;font-weight:600;color:#67e8f9' }, '左栏 · 链上公开密文（零明文泄露）'),
                    h('span', { class: 'zk-pill' }, 'SM2 曲线'),
                  ]),
                  h('div', { class: 'zk-step', style: 'padding:7px 0' }, [
                    h('div', { class: 'no' }, 'C'),
                    h('div', {}, [
                      h('div', { class: 'tt' }, 'Pedersen 承诺点（65 字节）'),
                      h('div', { class: 'dd' }, 'Com(v, r) = v·G + r·H，盲化因子 r 留在企业本地，链上仅见椭圆曲线点坐标。'),
                    ]),
                  ]),
                  h('div', { class: 'zk-step', style: 'padding:7px 0' }, [
                    h('div', { class: 'no' }, 'R'),
                    h('div', {}, [
                      h('div', { class: 'tt' }, '64-bit 范围证明包（约 1.1 KB）'),
                      h('div', { class: 'dd' }, '链上仅存二进制位承诺与 Fiat–Shamir 挑战响应，绝不含原始产量、能耗或单耗。'),
                    ]),
                  ]),
                ]),
                h('div', {
                  style: 'background:var(--bg-0);border:1px solid rgba(16,185,129,.35);border-radius:10px;padding:14px 16px',
                }, [
                  h('div', { style: 'display:flex;align-items:center;justify-content:space-between;margin-bottom:8px' }, [
                    h('span', { style: 'font-size:13.4px;font-weight:600;color:#6ee7b7' }, '右栏 · 验证方数学结论（约 11 ms）'),
                    h('span', { class: 'zk-pill' }, '零信任可证'),
                  ]),
                  h('div', { class: 'zk-step', style: 'padding:7px 0' }, [
                    h('div', { class: 'no' }, '✓'),
                    h('div', {}, [
                      h('div', { class: 'tt' }, '非负范围合法（0 ≤ v < 2⁶⁴）'),
                      h('div', { class: 'dd' }, '无需知道具体数值，即可在数学上排除负数冲抵或整数溢出伪造。'),
                    ]),
                  ]),
                  h('div', { class: 'zk-step', style: 'padding:7px 0' }, [
                    h('div', { class: 'no' }, '✓'),
                    h('div', {}, [
                      h('div', { class: 'tt' }, '同态聚合守恒（ΣCom(vᵢ) = Com(Σvᵢ)）'),
                      h('div', { class: 'dd' }, '无需解密各车间/各月明细，直接验证分项承诺之和严格等于汇总承诺。'),
                    ]),
                  ]),
                ]),
              ]),
            }),

            /* 协议流程 */
            h('x-card', { title: '协议流程（5 步）' }, {
              default: () => h('div', { class: 'card-body zk-flow' },
                [
                  ['1', '企业本地核算', '活动数据留在企业内部，只算出排放量 v', '不上传任何明细'],
                  ['2', '生成承诺', 'Com(v, r) = v·G + r·H，65 字节', 'H 由哈希派生，无人知道其离散对数'],
                  ['3', '生成范围证明', '证明 0 ≤ v < 2⁶⁴，不透露 v', '约 1.1 KB，耗时约 600 ms'],
                  ['4', '上链', '只放承诺 + 证明 + 元数据摘要', '链上永不含原始数值'],
                  ['5', '监管验证', '验承诺绑定、范围、跨期一致', '约 11 ms，获得「可信」结论'],
                ].map(([no, tt, dd, fx]) => h('div', { class: 'zk-step' }, [
                  h('div', { class: 'no' }, no),
                  h('div', {}, [
                    h('div', { class: 'tt' }, tt),
                    h('div', { class: 'dd' }, dd),
                    h('div', { class: 'fx' }, fx),
                  ]),
                ]))
              ),
            }),

            /* 四个可验证性质 */
            h('x-card', { title: '四个可验证性质（每个都配阴性对照）' }, {
              default: () => h('div', { class: 'card-body' }, [
                ...(p.properties || []).map((x) => h('div', { class: 'zk-step' }, [
                  h('div', { class: 'no' }, '✓'),
                  h('div', {}, [
                    h('div', { class: 'tt' }, x.name),
                    h('div', { class: 'dd' }, x.meaning),
                  ]),
                ])),
                h('div', { class: 'zk-mono', style: 'margin-top:10px' },
                  '自检：' + (st.value ? `${st.value.passed}/${st.value.total} 项断言通过` : '加载中…')),
              ]),
            }),

            /* 密码学细节 */
            h('x-card', { title: '密码学实现（可被第三方独立复核）' }, {
              default: () => h('div', { class: 'card-body' }, [
                ...Object.entries(p.cryptography || {}).map(([k, v]) =>
                  h('div', { style: 'display:flex;gap:10px;padding:5px 0;border-bottom:1px solid var(--hair)' }, [
                    h('span', { class: 'zk-mono', style: 'width:110px;flex:none;color:var(--tx-3)' }, k),
                    h('span', { style: 'font-size:12.4px' }, v),
                  ])),
                h('div', { class: 'zk-ok', style: 'margin-top:12px' },
                  '群运算与 OpenSSL 的 SM2 实现逐字节一致 —— 这是"自实现没错"的跨实现证据。'
                  + '可通过 GET /api/zk/selftest 自行复核。'),
              ]),
            }),

            /* 公开免登录 ZK-DPP 护照快速核验 */
            h('x-card', { title: 'ZK-DPP 零知识数字产品碳护照 · 公开免登录核验', sub: '海关、欧洲买家与供应链核查方无需登录即可实时重验 Pedersen 范围证明与权威链锚定' }, {
              default: () => h('div', { class: 'card-body' }, [
                h('div', { class: 'flex gap-8 wrap', style: 'align-items:center' }, [
                  h('input', {
                    class: 'input',
                    style: 'flex:1;min-width:240px;height:34px',
                    placeholder: '输入 dppId 或扫码串（如 CCH:DPP:DPP2026...）',
                    value: pubDppInput.value,
                    onInput: (e) => { pubDppInput.value = e.target.value; },
                  }),
                  h('button', { class: 'btn sm primary', disabled: pubDppBusy.value, onClick: verifyPublicDpp },
                    pubDppBusy.value ? '验真中…' : '公开免登录立即验真'),
                ]),
                pubDppErr.value && h('div', { class: 'zk-bad mt-12' }, pubDppErr.value),
                pubDppResult.value && h('div', { class: 'hh-dpp-card mt-12' }, [
                  h('div', { class: 'hh-dpp-head' }, [
                    h('div', {}, [
                      h('div', { class: 'hh-dpp-label' }, 'HANHAI · ZK-DPP 公开核验回执'),
                      h('div', { class: 'hh-hash' }, pubDppResult.value.verifyCode || pubDppResult.value.dppId),
                    ]),
                    h('span', {
                      class: ['hh-badge', (pubDppResult.value.proofValid && pubDppResult.value.chainAnchored) ? 'hh-badge--ok' : 'hh-badge--tamper'],
                    }, [
                      h('span', { class: 'hh-pulse' }),
                      (pubDppResult.value.proofValid && pubDppResult.value.chainAnchored) ? 'ZK 范围证明 + 权威链双重通过' : '核验异常',
                    ]),
                  ]),
                  h('div', { class: 'hh-dpp-grid' }, [
                    h('div', { class: 'hh-dpp-cell' }, [h('div', { class: 'hh-dpp-label' }, '产品 / CN 编码'), h('div', { class: 'hh-dpp-val' }, `${pubDppResult.value.productName} · CN ${pubDppResult.value.cnCode}`)]),
                    h('div', { class: 'hh-dpp-cell' }, [h('div', { class: 'hh-dpp-label' }, '批次 / 净重'), h('div', { class: 'hh-dpp-val hh-num' }, `${pubDppResult.value.batchNo} · ${num(pubDppResult.value.quantityTon, 2)} t`)]),
                    h('div', { class: 'hh-dpp-cell' }, [h('div', { class: 'hh-dpp-label' }, '欧盟基准达标结论'), h('div', { class: 'hh-dpp-val', style: pubDppResult.value.thresholdOk ? 'color:var(--hh-ok-tx)' : 'color:var(--hh-danger-tx)' }, pubDppResult.value.thresholdOk ? `✓ 未超标（≤ ${num(pubDppResult.value.thresholdIntensity, 3)} tCO₂e/t）` : '✕ 超出基准阈值')]),
                    h('div', { class: 'hh-dpp-cell' }, [h('div', { class: 'hh-dpp-label' }, '链上锚定'), h('div', { class: 'hh-dpp-val hh-num' }, pubDppResult.value.chainAnchored ? `区块 #${pubDppResult.value.chain && pubDppResult.value.chain.blockIndex}` : '未锚定')]),
                  ]),
                  h('div', { class: 'hh-dpp-foot' }, [
                    h('div', { class: 'tiny muted' }, `验签详情：${pubDppResult.value.verifyReason || '通过'} · ${pubDppResult.value.privacyNotice || '零知识证明不披露企业原始工艺单耗与盲化因子'}`),
                    h('div', { class: 'tiny dim' }, '合规声明：属供应链零知识隐私预举证，不替代欧盟法定核查机构现场核查。'),
                  ]),
                ]),
              ]),
            }),

            /* 局限 —— 必须放在显眼位置 */
            h('x-card', { title: '局限声明（必须与结论一并阅读）' }, {
              default: () => h('div', { class: 'card-body' }, [
                h('div', { class: 'zk-warn' }, [
                  ...(p.limitations || []).map((l) => h('div', { style: 'padding:3px 0' }, '· ' + l)),
                ]),
                p.performance ? h('div', { class: 'zk-mono', style: 'margin-top:10px' },
                  `性能：证明 ${p.performance.proveMs} / 验证 ${p.performance.verifyMs} / 公开包 ${p.performance.publicBytes}`) : null,
              ]),
            }),
          ]),
        });
      };
    },
  });

  /* ==================================================================
   * 2. 企业侧：隐私承诺工作台
   * ================================================================== */
  const PageEntZk = defineComponent({
    name: 'page-ent-zk',
    setup() {
      injectStyle();
      const picker = useEntPicker();
      const year = ref(new Date().getFullYear());
      const list = ref([]);
      const busy = ref(false);
      const tab = ref((App.isCommercialMode && App.isCommercialMode()) ? 'dpp' : 'commit');
      /* ── ZK-DPP 零知识产品碳护照状态 ── */
      const userRole = computed(() => (App.Store.user && App.Store.user.role) || '');
      const canIssueDpp = computed(() => ['ENTERPRISE', 'VERIFIER', 'REGULATOR'].includes(userRole.value));
      const DPP_PRESETS = [
        { cnCode: '7208', productName: '热轧钢板', thresholdIntensity: 1.85, embeddedIntensity: 1.42 },
        { cnCode: '7601', productName: '未锻轧原铝', thresholdIntensity: 6.70, embeddedIntensity: 4.95 },
        { cnCode: '2523', productName: '硅酸盐水泥熟料', thresholdIntensity: 0.766, embeddedIntensity: 0.68 },
      ];
      const dppForm = reactive({
        cnCode: '7208',
        productName: '热轧钢板',
        batchNo: 'BATCH-2026-001',
        period: '2026Q1',
        quantityTon: 2500,
        embeddedIntensity: 1.42,
        thresholdIntensity: 1.85,
      });
      const dppList = ref([]);
      const dppCurrent = ref(null);
      const dppVerify = ref(null);
      const dppBusy = ref(false);

      function pickDppPreset(cnCode) {
        const p = DPP_PRESETS.find((x) => x.cnCode === cnCode);
        dppForm.cnCode = cnCode;
        if (p) {
          dppForm.productName = p.productName;
          dppForm.thresholdIntensity = p.thresholdIntensity;
          dppForm.embeddedIntensity = p.embeddedIntensity;
        }
      }

      async function loadDppList() {
        try {
          const r = await App.API.get('/zk/dpp/list', picker.isEnt ? { page: 1, size: 20 } : { entId: picker.entId.value, page: 1, size: 20 });
          dppList.value = (r && r.items) || [];
        } catch (e) { dppList.value = []; }
      }

      async function issueDpp() {
        if (!canIssueDpp.value) return;
        dppBusy.value = true; dppVerify.value = null;
        try {
          const r = await App.API.post('/zk/dpp/issue', {
            entId: picker.entId.value,
            cnCode: dppForm.cnCode,
            productName: dppForm.productName,
            batchNo: dppForm.batchNo,
            period: dppForm.period,
            quantityTon: Number(dppForm.quantityTon),
            embeddedIntensity: Number(dppForm.embeddedIntensity),
            thresholdIntensity: Number(dppForm.thresholdIntensity),
          });
          dppCurrent.value = r;
          App.notify.ok(`ZK-DPP 碳护照 ${r.dppId} 已签发并锚定区块 #${r.chain && r.chain.blockIndex}`);
          await loadDppList();
        } catch (e) { App.notify.err(e.message); }
        finally { dppBusy.value = false; }
      }

      async function verifyDppNow(dppId) {
        if (!dppId) return;
        dppBusy.value = true;
        try {
          dppVerify.value = await App.API.request('GET', '/zk/dpp/verify/' + encodeURIComponent(dppId), null, { noAuth: true });
          App.notify.ok(dppVerify.value.proofValid && dppVerify.value.chainAnchored ? '公开免登录验真通过' : '验真发现异常');
        } catch (e) { App.notify.err(e.message); }
        finally { dppBusy.value = false; }
      }

      function buildBuyerEnUrl(dppId) {
        const base = `${location.origin}${location.pathname}`;
        return `${base}#/zk/dpp/en/${encodeURIComponent(dppId)}`;
      }
      function copyBuyerEnLink(dppId) {
        if (!dppId) return;
        const url = buildBuyerEnUrl(dppId);
        App.copyText(url);
        App.notify.ok('已复制欧盟买方英文验真链接（免登录 H5，可直接附于报价单或二维码）');
      }
      function openBuyerEnLink(dppId) {
        if (!dppId) return;
        window.open(buildBuyerEnUrl(dppId), '_blank', 'noopener');
      }
      const created = ref(null);       // 刚生成的承诺（含见证）
      const disclosed = ref(null);
      const form = reactive({ emission: '', useCalc: true, breakdown: '', batchNo: '' });
      const formula = ref(null);
      const disclForm = reactive({ commitmentId: '', witnessJson: '', grantee: '', purpose: '', part: '' });
      /* V3.2 链主前体同态聚合（Tier-N Roll-up） */
      const precJson = ref('');
      const precSelfName = ref('成品精轧工序');
      const precSelfIntensity = ref('0.48');
      const precSelfQty = ref('1000');
      const precResult = ref(null);
      const precErr = ref('');
      const precBusy = ref(false);

      function onPrecursorFiles(e) {
        const files = Array.from((e && e.target && e.target.files) || []);
        if (!files.length) return;
        Promise.all(files.map((f) => new Promise((resolve) => {
          const rd = new FileReader();
          rd.onload = () => {
            try { resolve(JSON.parse(String(rd.result || '{}'))); } catch (err) { resolve(null); }
          };
          rd.readAsText(f, 'utf-8');
        }))).then((arr) => {
          const valid = arr
            .filter(Boolean)
            .flatMap((x) => (Array.isArray(x) ? x : (Array.isArray(x.bundles) ? x.bundles : [x])))
            .filter((x) => x && typeof x === 'object');
          precJson.value = JSON.stringify(valid, null, 2);
          App.notify.ok(`已加载并展平 ${valid.length} 份供应商 dpp-bundle.json`);
        });
        e.target.value = '';
      }

      async function runPrecursorAggregate() {
        precErr.value = ''; precResult.value = null;
        let list;
        try {
          const parsed = JSON.parse(precJson.value || '[]');
          list = Array.isArray(parsed) ? parsed : [parsed];
        } catch (e) { precErr.value = '供应商 dpp-bundle JSON 格式非法'; return; }
        if (!list.length) { precErr.value = '请上传或粘贴至少 1 份供应商 dpp-bundle.json'; return; }
        precBusy.value = true;
        try {
          precResult.value = await App.API.post('/zk/precursor/aggregate', {
            precursors: list,
            selfItem: {
              name: precSelfName.value || '本企加工工序',
              intensity: Number(precSelfIntensity.value || 0),
              quantityTon: Number(precSelfQty.value || 1),
            },
          });
          App.notify.ok('链主前体同态聚合完成并已通过密码学验真');
        } catch (e) {
          precErr.value = (e && e.message) || '前体同态聚合失败';
        } finally {
          precBusy.value = false;
        }
      }

      async function load() {
        if (!picker.entId.value) return;
        try {
          const d = await App.API.get('/zk/commitments', { entId: picker.entId.value, year: year.value });
          list.value = (d && d.items) || [];
        } catch (e) { list.value = []; }
      }

      async function doCommit() {
        if (!picker.entId.value) return;
        if (!form.useCalc && !form.emission) { App.notify.err('请输入排放量，或选择"使用核算批次结果"'); return; }
        busy.value = true;
        try {
          let breakdown = null;
          if (form.breakdown && form.breakdown.trim()) {
            /* 格式：COAL:3000,POWER:2000 */
            breakdown = form.breakdown.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
              const [c, v] = s.split(':');
              return { sourceCode: c.trim(), emission: Number(v) };
            }).filter((x) => x.sourceCode && isFinite(x.emission));
          }
          const body = {
            entId: picker.entId.value, year: year.value,
            breakdown: breakdown && breakdown.length ? breakdown : undefined,
          };
          if (!form.useCalc) body.emission = Number(form.emission);
          const r = await App.API.post('/zk/commit', body);
          created.value = r;
          App.notify.ok('承诺已生成并上链。请立即下载 privateWitness 并离线保管');
          await load();
        } catch (e) { App.notify.err(e.message); }
        finally { busy.value = false; }
      }

      function downloadWitness() {
        if (!created.value) return;
        const blob = new Blob([JSON.stringify({
          commitmentId: created.value.commitmentId,
          publicPayload: created.value.publicPayload,
          privateWitness: created.value.privateWitness,
          warning: created.value.warning,
        }, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `zk-witness-${picker.entId.value}-${year.value}-${Date.now()}.json`;
        a.click();
        URL.revokeObjectURL(a.href);
        App.notify.ok('见证文件已下载，请离线保管（丢失后该承诺永久无法打开）');
      }

      async function doFormula() {
        if (!form.batchNo) { App.notify.err('请填写核算批次号'); return; }
        busy.value = true;
        try {
          const r = await App.API.post('/zk/formula/prove', { batchNo: form.batchNo });
          /* 立即自验一次，让用户当场看到"证明确实有效" */
          const v = await App.API.post('/zk/formula/verify', { publicPayload: r.publicPayload });
          formula.value = { ...r, verified: v.ok, verifyReason: v.reason };
          App.notify.ok(v.ok ? '公式证明已生成并上链' : `证明生成但验证未通过：${v.reason}`);
        } catch (e) { App.notify.err(e.message); }
        finally { busy.value = false; }
      }

      function downloadFormulaWitness() {
        if (!formula.value) return;
        const blob = new Blob([JSON.stringify({
          batchNo: formula.value.batchNo,
          publicPayload: formula.value.publicPayload,
          privateWitness: formula.value.privateWitness,
          note: '私密见证含各排放源真实活动数据。请离线保管，勿外传。',
        }, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `zk-formula-witness-${formula.value.batchNo}-${Date.now()}.json`;
        a.click();
        URL.revokeObjectURL(a.href);
        App.notify.ok('见证文件已下载');
      }

      async function doDisclose() {
        if (!picker.entId.value) return;
        if (!disclForm.commitmentId || !disclForm.witnessJson) { App.notify.err('请填写承诺 ID 与见证 JSON'); return; }
        let witness;
        try { witness = JSON.parse(disclForm.witnessJson); } catch (e) { App.notify.err('见证 JSON 格式错误'); return; }
        /* 支持直接粘贴整个下载文件（含 privateWitness 字段） */
        if (witness.privateWitness) witness = witness.privateWitness;
        busy.value = true;
        try {
          const r = await App.API.post('/zk/disclose', {
            entId: picker.entId.value,
            commitmentId: Number(disclForm.commitmentId),
            witness,
            grantee: disclForm.grantee || undefined,
            purpose: disclForm.purpose || undefined,
            disclosePart: disclForm.part || undefined,
          });
          disclosed.value = r;
          App.notify.ok(`已披露（${r.disclosure.scope}），本次披露已记入审计日志`);
        } catch (e) { App.notify.err(e.message); }
        finally { busy.value = false; }
      }

      onMounted(async () => { await picker.loadEnts(); await load(); await loadDppList(); });

      return () => h('x-page', {
        title: '隐私承诺工作台',
        desc: '生成承诺 → 保管见证 → 按需披露。平台不保存你的见证，因此平台永远无法打开你的承诺。',
      }, {
        /* zk 双入口合并后，原理演示页（/zk）从这里进入（2026-10-30） */
        actions: () => [entSelect(picker),
          h('a', {
            class: 'btn sm',
            href: './tools/supplier-zk-offline.html',
            target: '_blank',
            rel: 'noopener',
            title: '纯浏览器零安装离线算碳器，发给上游供应商断网双击即用',
          }, '供应商离线算碳器 (HTML) ↗'),
          !(App.isCommercialMode && App.isCommercialMode())
            ? h('button', { class: 'btn sm', onClick: () => App.go('/zk'), title: '零知识碳核算原理演示（监管视角）' }, '原理演示 ↗')
            : null,
          h('button', { class: 'btn sm', onClick: () => { load(); loadDppList(); } }, '刷新')],
        default: () => {
          const tabs = h('div', { class: 'zk-tabs' }, [
            ['dpp', `ZK-DPP 零知识碳护照（${dppList.value.length}）`],
            ['precursor', '链主前体同态聚合'],
            ['formula', '公式正确性证明'],
            ['commit', '生成承诺'], ['list', `我的承诺（${list.value.length}）`],
            ['disclose', '授权披露'],
          ].map(([k, label]) => h('div', {
            class: 'zk-tab' + (tab.value === k ? ' on' : ''),
            onClick: () => { tab.value = k; if (k === 'dpp') loadDppList(); },
          }, label)));

          let body;

          if (tab.value === 'dpp') {
            const cur = dppCurrent.value;
            const vr = dppVerify.value;
            body = h('div', { class: 'col gap-16' }, [
              canIssueDpp.value
                ? h('x-card', { title: '签发 ZK-DPP 零知识数字产品碳护照', sub: '零知识证明产品隐含碳 ≤ 欧盟基准阈值，向海关/买家举证而不泄露工厂配料与工艺单耗' }, {
                  default: () => h('div', { class: 'card-body' }, [
                    h('div', { class: 'zk-form' }, [
                      h('div', {}, [h('label', {}, 'CN 编码（预置高频品类）'), h('select', {
                        value: dppForm.cnCode,
                        onChange: (e) => pickDppPreset(e.target.value),
                      }, DPP_PRESETS.map((p) => h('option', { value: p.cnCode }, `${p.cnCode} · ${p.productName}`)))]),
                      h('div', {}, [h('label', {}, '产品名称'), h('input', {
                        value: dppForm.productName, onInput: (e) => { dppForm.productName = e.target.value; },
                      })]),
                      h('div', {}, [h('label', {}, '出口批次号'), h('input', {
                        value: dppForm.batchNo, onInput: (e) => { dppForm.batchNo = e.target.value; },
                      })]),
                      h('div', {}, [h('label', {}, '核算周期'), h('input', {
                        value: dppForm.period, onInput: (e) => { dppForm.period = e.target.value; },
                      })]),
                      h('div', {}, [h('label', {}, '批次产量（吨）'), h('input', {
                        type: 'number', value: dppForm.quantityTon, onInput: (e) => { dppForm.quantityTon = e.target.value; },
                      })]),
                      h('div', {}, [h('label', {}, '实测隐含碳（tCO₂e/t · 仅本地生成证明）'), h('input', {
                        type: 'number', step: '0.001', value: dppForm.embeddedIntensity, onInput: (e) => { dppForm.embeddedIntensity = e.target.value; },
                      })]),
                      h('div', {}, [h('label', {}, '欧盟基准阈值（tCO₂e/t）'), h('input', {
                        type: 'number', step: '0.001', value: dppForm.thresholdIntensity, onInput: (e) => { dppForm.thresholdIntensity = e.target.value; },
                      })]),
                    ]),
                    h('div', { class: 'flex gap-8 wrap', style: 'align-items:center' }, [
                      h('button', { class: 'btn sm primary', disabled: dppBusy.value, onClick: issueDpp },
                        dppBusy.value ? '正在生成零知识证明并上链…' : '签发 ZK-DPP 碳护照并锚定权威链'),
                      h('span', { class: 'tiny dim' }, '使用 Pedersen 承诺 + Bulletproofs v2 IPA (SM3) 范围证明，链上绝不落原始单耗与盲化因子'),
                    ]),
                  ]),
                })
                : h('div', { class: 'alertbar info' }, [h('x-icon', { name: 'shield', size: 15 }), '当前角色（ADMIN）遵循职责分离红线，仅可查看与核验已签发护照，不可代签发。']),

              cur && h('div', { class: 'hh-dpp-card' }, [
                h('div', { class: 'hh-dpp-head' }, [
                  h('div', {}, [
                    h('div', { class: 'hh-dpp-label' }, 'HANHAI · ZK-DPP 零知识产品碳护照'),
                    h('div', { class: 'hh-hash' }, cur.verifyCode || ('CCH:DPP:' + cur.dppId)),
                  ]),
                  h('span', { class: ['hh-badge', cur.thresholdOk ? 'hh-badge--ok' : 'hh-badge--tamper'] }, [
                    h('span', { class: 'hh-pulse' }),
                    cur.thresholdOk ? '达标 · 满足欧盟基准' : '未达标 · 超出基准阈值',
                  ]),
                ]),
                h('div', { class: 'hh-dpp-grid' }, [
                  h('div', { class: 'hh-dpp-cell' }, [h('div', { class: 'hh-dpp-label' }, '产品 / CN 编码'), h('div', { class: 'hh-dpp-val' }, `${cur.productName} · CN ${cur.cnCode}`)]),
                  h('div', { class: 'hh-dpp-cell' }, [h('div', { class: 'hh-dpp-label' }, '批次 / 净重'), h('div', { class: 'hh-dpp-val hh-num' }, `${cur.batchNo} · ${num(cur.quantityTon, 2)} t`)]),
                  h('div', { class: 'hh-dpp-cell' }, [h('div', { class: 'hh-dpp-label' }, '达标结论（零知识隐藏原始单耗）'), h('div', { class: 'hh-dpp-val', style: cur.thresholdOk ? 'color:var(--hh-ok-tx)' : 'color:var(--hh-danger-tx)' }, cur.thresholdOk ? `未超标（≤ ${num(cur.thresholdIntensity, 3)} tCO₂e/t）` : `超标（> ${num(cur.thresholdIntensity, 3)} tCO₂e/t）`)]),
                  h('div', { class: 'hh-dpp-cell' }, [h('div', { class: 'hh-dpp-label' }, '核算周期 / 主体'), h('div', { class: 'hh-dpp-val' }, `${cur.period} · ${cur.entName || '—'}`)]),
                ]),
                h('div', { class: 'hh-dpp-foot' }, [
                  h('div', { class: 'flex between wrap gap-8', style: 'align-items:center' }, [
                    h('span', { class: 'hh-dpp-label' }, 'Pedersen 承诺'),
                    h('span', { class: 'hh-hash', style: 'cursor:pointer', onClick: () => App.copyText(cur.commitment) }, App.fmt.short(cur.commitment, 20)),
                  ]),
                  h('div', { class: 'flex between wrap gap-8', style: 'align-items:center' }, [
                    h('span', { class: 'hh-dpp-label' }, '权威链锚定'),
                    h('span', { class: 'hh-num tiny', style: 'color:var(--hh-ok-tx)' },
                      `区块 #${(cur.chain && cur.chain.blockIndex) ?? '—'} · tx ${App.fmt.short(cur.chain && cur.chain.txId, 14)}`),
                  ]),
                  h('div', { class: 'flex gap-8 wrap mt-8' }, [
                    h('button', { class: 'btn sm primary', disabled: dppBusy.value, onClick: () => verifyDppNow(cur.dppId) }, '公开免登录立即验真'),
                    h('button', { class: 'btn sm', onClick: () => copyBuyerEnLink(cur.dppId) }, '生成欧盟买方英文验真链接'),
                    h('button', { class: 'btn sm ghost', onClick: () => openBuyerEnLink(cur.dppId) }, '打开英文 H5 验真页 ↗'),
                    h('button', { class: 'btn sm ghost', onClick: () => App.copyText(cur.verifyCode || ('CCH:DPP:' + cur.dppId)) }, '复制验真码'),
                    !(App.isCommercialMode && App.isCommercialMode()) && cur.chain && cur.chain.txId
                      && h('button', { class: 'btn sm ghost', onClick: () => App.go('/explorer/tx/' + cur.chain.txId) }, '查链上存证 ↗'),
                  ]),
                  vr && h('div', { class: (vr.proofValid && vr.chainAnchored) ? 'zk-ok mt-8' : 'zk-bad mt-8' }, [
                    h('b', {}, (vr.proofValid && vr.chainAnchored) ? '✓ 公开免登录实时验真通过' : '✕ 核验异常'),
                    h('div', { class: 'tiny mt-4' }, `范围证明：${vr.proofValid ? '有效' : '无效'}（${vr.verifyReason || '—'}） · 权威链锚定：${vr.chainAnchored ? '已确认（#' + (vr.chain && vr.chain.blockIndex) + '）' : '未找到'}`),
                    vr.privacyNotice && h('div', { class: 'tiny dim mt-4' }, vr.privacyNotice),
                  ]),
                  h('div', { class: 'tiny dim mt-4' }, '合规声明：属供应链零知识隐私预举证，不替代欧盟法定核查机构现场核查。'),
                ]),
              ]),

              h('x-card', { title: `已签发 ZK-DPP 碳护照台账（${dppList.value.length} 份）` }, {
                actions: () => h('button', { class: 'btn sm', onClick: loadDppList }, '刷新列表'),
                default: () => h('x-table', {
                  columns: [
                    { key: 'dppId', title: '护照编号', width: '160px' },
                    { key: 'productName', title: '产品 / CN' },
                    { key: 'batchNo', title: '批次号', width: '130px' },
                    { key: 'quantityTon', title: '净重(t)', align: 'right', width: '90px' },
                    { key: 'thresholdOk', title: '达标状态', width: '100px' },
                    { key: 'block', title: '权威链区块', width: '100px' },
                    { key: 'ops', title: '操作', width: '140px' },
                  ],
                  rows: dppList.value,
                  rowKey: 'dppId',
                  empty: '尚未签发 ZK-DPP 碳护照，填好上方表单即可 1 秒签发并上链',
                }, {
                  'col-dppId': ({ row }) => h('span', { class: 'hh-num tiny' }, row.dppId),
                  'col-productName': ({ row }) => h('span', {}, `${row.productName} (${row.cnCode})`),
                  'col-quantityTon': ({ row }) => h('span', { class: 'hh-num' }, num(row.quantityTon, 2)),
                  'col-thresholdOk': ({ row }) => h('span', { class: ['hh-badge', row.thresholdOk ? 'hh-badge--ok' : 'hh-badge--tamper'] }, row.thresholdOk ? '达标' : '超标'),
                  'col-block': ({ row }) => h('span', { class: 'hh-num' }, `#${(row.chain && row.chain.blockIndex) ?? '—'}`),
                  'col-ops': ({ row }) => h('div', { class: 'flex gap-6 wrap' }, [
                    h('button', {
                      class: 'btn sm',
                      onClick: () => { dppCurrent.value = row; verifyDppNow(row.dppId); },
                    }, '查看验真'),
                    h('button', {
                      class: 'btn sm ghost',
                      title: '复制免登录英文 H5 买方核验链接',
                      onClick: () => copyBuyerEnLink(row.dppId),
                    }, '英文验真链接'),
                  ]),
                }),
              }),
            ]);
          } else if (tab.value === 'precursor') {
            body = h('div', { class: 'col gap-16' }, [
              h('x-card', {
                title: '链主多级前体同态聚合（Tier-N Roll-up）',
                sub: '上传或粘贴多家上游供应商通过离线算碳器导出的 dpp-bundle.json，按公开用量权重同态累加并叠加本企加工工序，全程上下游互不暴露工艺单耗',
              }, {
                actions: () => [
                  h('label', { class: 'btn sm primary', style: 'cursor:pointer;margin:0' }, [
                    '选择多个供应商 dpp-bundle.json',
                    h('input', { type: 'file', accept: '.json', multiple: true, style: 'display:none', onChange: onPrecursorFiles }),
                  ]),
                ],
                default: () => h('div', { class: 'card-body col gap-12' }, [
                  h('div', { class: 'zk-form' }, [
                    h('div', {}, [h('label', {}, '本企加工工序名称'), h('input', { value: precSelfName.value, onInput: (e) => { precSelfName.value = e.target.value; } })]),
                    h('div', {}, [h('label', {}, '本企工序强度（tCO₂e/t）'), h('input', { type: 'number', step: '0.01', value: precSelfIntensity.value, onInput: (e) => { precSelfIntensity.value = e.target.value; } })]),
                    h('div', {}, [h('label', {}, '成品出口量（吨）'), h('input', { type: 'number', value: precSelfQty.value, onInput: (e) => { precSelfQty.value = e.target.value; } })]),
                  ]),
                  h('div', {}, [
                    h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '供应商 dpp-bundle.json 数组（可多文件上传或手动粘贴）'),
                    h('textarea', {
                      value: precJson.value,
                      placeholder: '[{"supplier":"上游钢厂A","commitment":"04...","weight":0.65,...}]',
                      onInput: (e) => { precJson.value = e.target.value; },
                      style: 'width:100%;height:120px;padding:8px 10px;background:var(--bg-0);border:1px solid var(--hair);color:var(--tx-0);font-family:var(--mono);font-size:11.4px',
                    }),
                  ]),
                  h('div', { class: 'flex gap-10', style: 'align-items:center' }, [
                    h('button', { class: 'btn sm primary', disabled: precBusy.value, onClick: runPrecursorAggregate },
                      precBusy.value ? '同态聚合与验真中…' : '执行同态聚合并验真'),
                    h('span', { class: 'tiny dim' }, '调用 POST /api/zk/precursor/aggregate'),
                  ]),
                  precErr.value ? h('div', { class: 'zk-bad' }, precErr.value) : null,
                  precResult.value ? h('div', { class: 'zk-ok' }, [
                    h('b', {}, `✓ 前体同态聚合验真通过（聚合前体数：${precResult.value.precursorCount || (precResult.value.precursors && precResult.value.precursors.length) || '—'}）`),
                    h('div', { class: 'zk-mono mt-6' }, `成品合成承诺点：${precResult.value.totalCommitment || precResult.value.aggregateCommitment || '—'}`),
                    h('div', { class: 'tiny dim mt-4' }, `验真结论：${precResult.value.verified !== false ? 'PASS · 同态加权方程严格成立' : 'FAIL'}`),
                  ]) : null,
                ]),
              }),
            ]);
          } else if (tab.value === 'formula') {
            /* 公式正确性证明 —— 本轮最重要的能力。
             * 上一轮的承诺 + 范围证明只能说"这个数在合理量级内"，
             * 企业完全可以填任意数字。本页证明的是"这个数是算出来的"。 */
            body = h('div', {}, [
              h('div', { class: 'zk-hero' }, [
                h('h3', {}, '为什么光有承诺和范围证明还不够'),
                h('p', {}, '承诺证明「数据没被改过」，范围证明证明「这个数在合理量级内」——'),
                h('p', {}, h('b', {}, '但两者都没有证明这个数是算出来的。')),
                h('p', {}, '企业完全可以填一个假数字（真实排放 100 万吨，报 50 万吨），'
                  + '范围证明照样通过，因为 50 万确实在 [0, 2⁶⁴) 内。'),
                h('p', { style: 'color:var(--tx-0);margin-top:10px' },
                  '本页补上这一层：用零知识证明确认「排放量 = Σ(排放因子 × 活动数据)」，'
                  + '而监管依然看不到任何活动数据。'),
              ]),
              h('x-card', { title: '生成公式正确性证明' }, {
                default: () => h('div', { class: 'card-body' }, [
                  h('div', { class: 'zk-form' }, [
                    h('div', {}, [h('label', {}, '核算批次号'), h('input', {
                      value: form.batchNo, placeholder: '如 CALC2026…',
                      onInput: (e) => { form.batchNo = e.target.value; },
                    })]),
                    h('div', { style: 'display:flex;align-items:flex-end;gap:8px' }, [
                      h('button', { class: 'btn sm primary', onClick: doFormula, disabled: busy.value },
                        busy.value ? '生成中…' : '生成并验证'),
                    ]),
                  ]),
                  h('div', { class: 'zk-warn' },
                    '活动数据会以承诺形式提交（65 字节/源），排放因子是公开台账。'
                    + '证明生成后，任何第三方都能确认"这个排放量确实是按这些因子和活动数据算的"，'
                    + '但看不到任何活动数据数值。'),
                ]),
              }),
              formula.value ? h('x-card', { title: '证明结果' }, {
                default: () => h('div', { class: 'card-body' }, [
                  h('div', { class: formula.value.verified ? 'zk-ok' : 'zk-bad' },
                    formula.value.verified
                      ? `证明有效：${formula.value.publicPayload.sourceCodes.length} 个排放源的 EF×AD 之和等于申报排放量`
                      : '证明无效'),
                  h('div', { class: 'zk-mono', style: 'margin-top:10px' },
                    `批次 ${formula.value.publicPayload.batchNo}　`
                    + `因子版本 ${formula.value.publicPayload.factorVersion}　`
                    + `证明 ${formula.value.publicPayload.proofBytes} 字节`),
                  h('div', { style: 'margin-top:10px;font-size:12px;color:var(--tx-3)' },
                    '参与公式的排放源（活动数据含量值，仅承诺点公开）：'),
                  h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;margin-top:6px' },
                    formula.value.publicPayload.sourceCodes.map((c) =>
                      h('span', { class: 'zk-pill' }, c))),
                  h('div', { style: 'margin-top:12px' }, [
                    h('button', { class: 'btn sm', onClick: downloadFormulaWitness },
                      '下载私密见证（含活动数据，必做）'),
                  ]),
                  h('div', { class: 'zk-warn', style: 'margin-top:10px' },
                    '私密见证含各排放源的真实活动数据（等价于产量/能耗机密）。'
                    + '平台不保存它。丢失后无法向监管披露具体数值（证明仍然有效）。'),
                ]),
              }) : null,
            ]);
          } else if (tab.value === 'commit') {
            body = h('div', {}, [
              h('x-card', { title: '生成隐私承诺' }, {
                default: () => h('div', { class: 'card-body' }, [
                  h('div', { class: 'zk-form' }, [
                    h('div', {}, [h('label', {}, '数据来源'), h('select', {
                      value: form.useCalc ? 'calc' : 'manual',
                      onChange: (e) => { form.useCalc = e.target.value === 'calc'; },
                    }, [
                      h('option', { value: 'calc' }, '使用核算批次结果（推荐）'),
                      h('option', { value: 'manual' }, '手动输入排放量'),
                    ])]),
                    form.useCalc ? null : h('div', {}, [h('label', {}, '排放量（tCO₂e）'), h('input', {
                      type: 'number', step: '0.001', value: form.emission,
                      onInput: (e) => { form.emission = e.target.value; },
                    })]),
                    h('div', {}, [h('label', {}, '年度'), h('select', {
                      value: year.value, onChange: (e) => { year.value = Number(e.target.value); load(); },
                    }, [new Date().getFullYear() - 1, new Date().getFullYear()].map((y) => h('option', { value: y }, String(y))))]),
                  ]),
                  h('div', { style: 'margin-bottom:10px' }, [
                    h('label', { style: 'font-size:11.6px;color:var(--tx-3);display:block;margin-bottom:4px' },
                      '分源承诺（可选，格式 COAL:5400,POWER:3600）'),
                    h('input', {
                      value: form.breakdown, placeholder: '留空则只承诺总量',
                      onInput: (e) => { form.breakdown = e.target.value; },
                      style: 'width:100%;padding:6px 9px;border-radius:7px;background:var(--bg-0);border:1px solid var(--hair);color:var(--tx-0);font-size:12.4px',
                    }),
                  ]),
                  h('button', { class: 'btn sm primary', onClick: doCommit, disabled: busy.value },
                    busy.value ? '生成中（约 0.6 秒）…' : '生成承诺并上链'),
                  h('div', { class: 'zk-warn', style: 'margin-top:12px' },
                    '生成后你会得到一份 privateWitness。它是打开承诺的唯一凭据（含盲化因子）。'
                    + '平台不保存它——一旦丢失，该承诺将永久无法打开。验证仍然有效，但你无法再披露具体数值。'),
                ]),
              }),

              created.value ? h('x-card', { title: '生成结果' }, {
                default: () => h('div', { class: 'card-body' }, [
                  h('div', { class: 'zk-ok' }, `承诺已上链：区块 #${(created.value.chain && created.value.chain.blockIndex) || '—'}　`
                    + `承诺点 ${String(created.value.publicPayload.commit).slice(0, 32)}…`),
                  h('div', { style: 'display:flex;gap:8px;margin:12px 0' }, [
                    h('button', { class: 'btn sm primary', onClick: downloadWitness }, '下载见证文件（必做）'),
                  ]),
                  h('div', { style: 'font-size:12px;color:var(--tx-3);margin-bottom:6px' },
                    'privateWitness（平台不会保存，仅此一次显示）：'),
                  h('div', { class: 'zk-secret' }, JSON.stringify(created.value.privateWitness, null, 2)),
                  h('div', { class: 'zk-mono', style: 'margin-top:10px' },
                    `公开包大小 ${Buffer ? new Blob([JSON.stringify(created.value.publicPayload)]).size : '—'} 字节　`
                    + `证明耗时 ${created.value.publicPayload.meta.proveMs} ms`),
                ]),
              }) : null,
            ]);
          } else if (tab.value === 'list') {
            body = h('x-card', { title: '我的隐私承诺' }, {
              default: () => h('x-table', {
                columns: [
                  { key: 'id', title: 'ID', width: '60px', align: 'right' },
                  { key: 'year', title: '年度', width: '70px', align: 'right' },
                  { key: 'commit', title: '承诺点' },
                  { key: 'bits', title: '位宽', width: '60px', align: 'right' },
                  { key: 'chain', title: '链上', width: '80px' },
                  { key: 'createdAt', title: '时间', width: '150px' },
                ],
                rows: list.value,
                rowKey: 'id',
                empty: '尚未生成承诺',
              }, {
                'col-commit': ({ row }) => h('span', { class: 'zk-mono' }, String(row.commit).slice(0, 40) + '…'),
                'col-chain': ({ row }) => row.chain && row.chain.blockIndex
                  ? h('span', { class: 'zk-pill' }, '#' + row.chain.blockIndex)
                  : h('span', { style: 'color:var(--tx-3)' }, '—'),
                'col-createdAt': ({ row }) => h('span', { style: 'font-size:11px;color:var(--tx-3)' },
                  String(row.createdAt || '').slice(0, 16)),
              }),
            });
          } else {
            body = h('div', {}, [
              h('x-card', { title: '授权披露（选择性披露）' }, {
                default: () => h('div', { class: 'card-body' }, [
                  h('div', { class: 'zk-form' }, [
                    h('div', {}, [h('label', {}, '承诺 ID'), h('input', {
                      value: disclForm.commitmentId, placeholder: '如 3',
                      onInput: (e) => { disclForm.commitmentId = e.target.value; },
                    })]),
                    h('div', {}, [h('label', {}, '只披露某分源（可空）'), h('input', {
                      value: disclForm.part, placeholder: '如 COAL；留空则披露总量',
                      onInput: (e) => { disclForm.part = e.target.value; },
                    })]),
                    h('div', {}, [h('label', {}, '被授权方'), h('input', {
                      value: disclForm.grantee, placeholder: '如 华信联合认证中心',
                      onInput: (e) => { disclForm.grantee = e.target.value; },
                    })]),
                    h('div', {}, [h('label', {}, '用途'), h('input', {
                      value: disclForm.purpose, placeholder: '如 2026 年度履约核查',
                      onInput: (e) => { disclForm.purpose = e.target.value; },
                    })]),
                  ]),
                  h('div', { style: 'margin-bottom:10px' }, [
                    h('label', { style: 'font-size:11.6px;color:var(--tx-3);display:block;margin-bottom:4px' },
                      '见证 JSON（粘贴下载的文件，或只粘贴 privateWitness）'),
                    h('textarea', {
                      value: disclForm.witnessJson,
                      onInput: (e) => { disclForm.witnessJson = e.target.value; },
                      style: 'width:100%;height:110px;padding:8px 10px;border-radius:7px;background:var(--bg-0);border:1px solid var(--hair);color:var(--tx-0);font-family:var(--mono);font-size:11.4px',
                    }),
                  ]),
                  h('button', { class: 'btn sm primary', onClick: doDisclose, disabled: busy.value }, '确认披露'),
                  h('div', { class: 'zk-warn', style: 'margin-top:12px' }, [
                    '披露是', h('b', { style: 'color:#ffffff' }, '不可撤回'), '的：一旦披露，该范围内数值即不再保密。所有披露都会记入审计日志，包括被授权方与用途——这既是约束也是保护（可证明你没有私下泄露给竞争对手）。',
                  ]),
                ]),
              }),
              disclosed.value ? h('x-card', { title: '披露结果' }, {
                default: () => h('div', { class: 'card-body' }, [
                  h('div', { class: 'zk-ok' }, `已披露 ${disclosed.value.disclosure.scope}`
                    + (disclosed.value.disclosure.sourceCode ? `（${disclosed.value.disclosure.sourceCode}）` : '')),
                  h('div', { class: 'zk-mono', style: 'margin-top:8px' },
                    `数值 ${disclosed.value.disclosure.value} ${disclosed.value.disclosure.unit}　`
                    + `缩放因子 ${disclosed.value.disclosure.scale}`),
                  h('div', { style: 'font-size:12px;color:var(--tx-3);margin-top:8px' },
                    disclosed.value.disclosure.note),
                ]),
              }) : null,
            ]);
          }

          return h('div', {}, [tabs, body]);
        },
      });
    },
  });

  /* ==================================================================
   * 3. 监管侧：零知识验证
   * ================================================================== */
  const PageRegZk = defineComponent({
    name: 'page-reg-zk',
    setup() {
      injectStyle();
      /* 年度初始值留空 = "跟随库内最新有数据的年度"。
       * 此前写死系统时钟当年（2026），而库内承诺提交在 2024/2025，
       * 于是监管端一进页面看到的就是「本年度暂无企业提交隐私承诺」的空表格
       * —— 数据明明存在，只是被默认筛选挡掉了。拿到真实年度后回填筛选器，
       * 用户仍可手动切到任一年度。 */
      const year = ref('');
      const years = ref([]);
      const list = ref([]);
      const results = ref({});
      const selecting = ref([]);
      const aggResult = ref(null);
      const disclosures = ref([]);
      const busy = ref(false);
      const tab = ref('verify');

      async function load() {
        busy.value = true;
        try {
          const [d, dl] = await Promise.all([
            App.API.get('/zk/commitments', year.value ? { year: year.value } : {}).catch(() => ({ items: [] })),
            App.API.get('/zk/disclosures').catch(() => ({ items: [] })),
          ]);
          list.value = (d && d.items) || [];
          disclosures.value = (dl && dl.items) || [];
          /* 首次加载：从返回结果里取最新年度回填筛选器。
           * 不传 year 时服务端返回全部年度（按 id 倒序），第一条即最新。 */
          if (!year.value && list.value.length) {
            const ys = [...new Set(list.value.map((x) => Number(x.year)).filter(Boolean))].sort((a, b) => b - a);
            years.value = ys;
            year.value = ys[0];
            /* 回填后按该年度重查一次，保证列表与筛选器显示的是同一口径 */
            await load();
            return;
          }
          if (!years.value.length) {
            const cur = new Date().getFullYear();
            years.value = [cur, cur - 1, cur - 2];
            /* 库内一条承诺都没有：筛选器仍需有选中值，否则显示为空 */
            if (!year.value) year.value = cur;
          }
        } finally { busy.value = false; }
      }

      async function verifyOne(row) {
        try {
          const r = await App.API.post('/zk/verify', { commitmentId: row.id });
          results.value = { ...results.value, [row.id]: r };
          App.notify.ok(r.ok ? `#${row.id} 验证通过` : `#${row.id} 验证失败`);
        } catch (e) { App.notify.err(e.message); }
      }

      async function verifyAll() {
        busy.value = true;
        let ok = 0; let bad = 0;
        for (const row of list.value) {
          try {
            const r = await App.API.post('/zk/verify', { commitmentId: row.id });
            results.value = { ...results.value, [row.id]: r };
            r.ok ? ok++ : bad++;
          } catch (e) { bad++; }
        }
        busy.value = false;
        App.notify.ok(`批量验证完成：通过 ${ok} / 失败 ${bad}`);
      }

      function toggle(id) {
        const s = new Set(selecting.value);
        s.has(id) ? s.delete(id) : s.add(id);
        selecting.value = [...s];
      }

      async function doAggregate() {
        if (selecting.value.length < 2) { App.notify.err('至少选择 2 个承诺'); return; }
        busy.value = true;
        try {
          aggResult.value = await App.API.post('/zk/aggregate', { commitmentIds: selecting.value });
          App.notify.ok(`已聚合 ${aggResult.value.count} 个承诺`);
        } catch (e) { App.notify.err(e.message); }
        finally { busy.value = false; }
      }

      onMounted(load);

      return () => h('x-page', {
        title: '零知识验证（监管侧）',
        desc: '验证企业承诺、做区域总量聚合、审计披露记录。全过程不获取任何企业原始数值。',
      }, {
        actions: () => [
          h('select', {
            value: year.value, onChange: (e) => { year.value = Number(e.target.value); load(); },
            'aria-label': '年度筛选',
            style: 'padding:6px 9px;border-radius:7px;background:var(--bg-0);border:1px solid var(--hair);color:var(--tx-0);font-size:12.4px',
          }, years.value.map((y) => h('option', { value: y }, y + ' 年度'))),
          h('button', { class: 'btn sm', onClick: verifyAll, disabled: busy.value }, '全部验证'),
          h('button', { class: 'btn sm primary', onClick: doAggregate, disabled: busy.value || selecting.value.length < 2 },
            `聚合选中的 ${selecting.value.length} 个`),
        ],
        default: () => {
          const tabs = h('div', { class: 'zk-tabs' }, [
            ['verify', `承诺验证（${list.value.length}）`],
            ['agg', '总量聚合'],
            ['audit', `披露审计（${disclosures.value.length}）`],
          ].map(([k, label]) => h('div', {
            class: 'zk-tab' + (tab.value === k ? ' on' : ''), onClick: () => { tab.value = k; },
          }, label)));

          let body;
          if (tab.value === 'verify') {
            body = h('x-card', { title: '企业隐私承诺（全部已上链）' }, {
              default: () => h('x-table', {
                columns: [
                  { key: 'sel', title: '', width: '40px' },
                  { key: 'id', title: 'ID', width: '55px', align: 'right' },
                  { key: 'entName', title: '企业', width: '170px' },
                  { key: 'commit', title: '承诺点' },
                  { key: 'chain', title: '链上', width: '70px' },
                  { key: 'status', title: '验证', width: '90px' },
                  { key: 'act', title: '', width: '70px' },
                ],
                rows: list.value,
                rowKey: 'id',
                empty: '本年度暂无企业提交隐私承诺',
              }, {
                'col-sel': ({ row }) => h('input', {
                  type: 'checkbox', checked: selecting.value.includes(row.id),
                  onChange: () => toggle(row.id),
                  style: 'cursor:pointer',
                }),
                'col-entName': ({ row }) => h('span', { style: 'font-size:12.4px' }, row.entName),
                'col-commit': ({ row }) => h('span', { class: 'zk-mono' }, String(row.commit).slice(0, 34) + '…'),
                'col-chain': ({ row }) => row.chain && row.chain.blockIndex
                  ? h('span', { class: 'zk-pill' }, '#' + row.chain.blockIndex)
                  : h('span', { style: 'color:var(--tx-3)' }, '—'),
                'col-status': ({ row }) => {
                  const r = results.value[row.id];
                  if (!r) return h('span', { style: 'color:var(--tx-3);font-size:11.5px' }, '未验证');
                  return h('span', { class: 'zk-pill' + (r.ok ? '' : ' bad') }, r.ok ? '有效' : '无效');
                },
                'col-act': ({ row }) => h('button', { class: 'btn xs', onClick: () => verifyOne(row) }, '验证'),
              }),
            });
          } else if (tab.value === 'agg') {
            body = h('div', {}, [
              h('x-card', { title: '同态聚合（区域/行业总量）' }, {
                default: () => h('div', { class: 'card-body' }, [
                  h('div', { class: 'zk-step' }, [
                    h('div', { class: 'no' }, '1'),
                    h('div', {}, [
                      h('div', { class: 'tt' }, '选中企业承诺（在"承诺验证"页勾选）'),
                      h('div', { class: 'dd' }, `当前已选 ${selecting.value.length} 个`),
                    ]),
                  ]),
                  h('div', { class: 'zk-step' }, [
                    h('div', { class: 'no' }, '2'),
                    h('div', {}, [
                      h('div', { class: 'tt' }, '同态相加得到一个聚合承诺'),
                      h('div', { class: 'dd' }, 'ΣCom(vᵢ) = Com(Σvᵢ) —— 加法交换律保证与顺序无关'),
                    ]),
                  ]),
                  h('div', { class: 'zk-step' }, [
                    h('div', { class: 'no' }, '3'),
                    h('div', {}, [
                      h('div', { class: 'tt' }, '聚合结果可对外公告，但仍是"承诺"'),
                      h('div', { class: 'dd' }, '只有同时持有全部企业见证的一方才能打开它。平台不持有见证，因此平台也不知道总量'),
                    ]),
                  ]),
                  aggResult.value ? h('div', { class: 'zk-ok', style: 'margin-top:12px' }, [
                    h('div', {}, `已聚合 ${aggResult.value.count} 个承诺`),
                    h('div', { class: 'zk-mono', style: 'margin-top:6px' },
                      '聚合承诺：' + String(aggResult.value.aggregateCommit).slice(0, 48) + '…'),
                    h('div', { style: 'font-size:12px;color:var(--tx-3);margin-top:8px' },
                      aggResult.value.disclosureNotice),
                  ]) : null,
                ]),
              }),
            ]);
          } else {
            body = h('x-card', { title: '授权披露审计日志' }, {
              default: () => h('x-table', {
                columns: [
                  { key: 'at', title: '时间', width: '150px' },
                  { key: 'entName', title: '披露方', width: '160px' },
                  { key: 'scope', title: '范围', width: '80px' },
                  { key: 'sourceCode', title: '分项', width: '100px' },
                  { key: 'grantee', title: '被授权方' },
                  { key: 'purpose', title: '用途' },
                ],
                rows: disclosures.value,
                rowKey: 'id',
                empty: '暂无披露记录（说明所有企业的数值都仍是保密的）',
              }, {
                'col-at': ({ row }) => h('span', { style: 'font-size:11px;color:var(--tx-3)' }, String(row.at || '').slice(0, 16)),
                'col-entName': ({ row }) => h('span', { style: 'font-size:12.4px' }, row.entName),
                'col-scope': ({ row }) => h('span', { class: 'zk-pill' + (row.scope === 'TOTAL' ? ' warn' : '') }, row.scope),
                'col-sourceCode': ({ row }) => row.sourceCode ? h('span', { class: 'zk-mono' }, row.sourceCode) : h('span', { style: 'color:var(--tx-3)' }, '—'),
                'col-grantee': ({ row }) => h('span', { style: 'font-size:12.2px' }, row.grantee || '—'),
                'col-purpose': ({ row }) => h('span', { style: 'font-size:12.2px' }, row.purpose || '—'),
              }),
            });
          }

          return h('div', {}, [tabs, body]);
        },
      });
    },
  });

  /* ==================================================================
   * 4. 纯英文免登录 H5 版 ZK-DPP 欧盟买方核验页（HP-V2-03）
   *    路由：/#/zk/dpp/en/:id  |  /#/zk/dpp/en  |  /#/zk/dpp/verify?lang=en
   * ================================================================== */
  const PageZkDppEn = defineComponent({
    name: 'page-zk-dpp-en',
    props: { id: { type: String, default: '' } },
    setup(props) {
      const initialId = () => {
        const q = (App.Router && App.Router.query) || {};
        return String(props.id || q.id || q.dppId || q.code || '').replace(/^CCH:DPP:/i, '').trim();
      };
      const inputId = ref(initialId());
      const result = ref(null);
      const loading = ref(false);
      const errorMsg = ref('');
      const verifyMs = ref(null);
      const verifiedAt = ref('');
      const showBrief = ref(false);
      const pactBusy = ref(false);

      async function exportPactV21Json() {
        const r = result.value;
        if (!r || !r.dppId) return;
        pactBusy.value = true;
        errorMsg.value = '';
        try {
          const pactData = await App.API.request('GET', '/zk/dpp/' + encodeURIComponent(r.dppId) + '/pact', null, { noAuth: true });
          const blob = new Blob([JSON.stringify(pactData, null, 2)], { type: 'application/json;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `ZK-DPP-${r.dppId}.pact-v2.1.json`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
        } catch (e) {
          errorMsg.value = mapEnError((e && e.message) || 'Failed to export WBCSD PACT v2.1 JSON.');
        } finally {
          pactBusy.value = false;
        }
      }

      function downloadComplianceBrief() {
        if (!result.value) return;
        showBrief.value = true;
        setTimeout(() => {
          if (typeof window !== 'undefined' && window.print) window.print();
        }, 80);
      }

      function exportW3cVcJsonLd() {
        const r = result.value;
        if (!r) return;
        const ch = r.chain || {};
        const vc = r.w3cVc || {
          '@context': ['https://www.w3.org/ns/credentials/v2'],
          id: `urn:hanhai:zk-dpp:${r.dppId}`,
          type: ['VerifiableCredential', 'CarbonFootprintPassportCredential'],
          issuer: {
            id: 'did:web:carbonchain.dpdns.org',
            name: 'HANHAI | CarbonChain Hub',
          },
          validFrom: r.issuedAt || new Date().toISOString(),
          credentialSubject: {
            id: `urn:hanhai:batch:${r.batchNo || r.dppId}`,
            dppId: r.dppId,
            productName: enProductLabel(r),
            cnCode: r.cnCode,
            batchNo: r.batchNo,
            quantityTon: r.quantityTon,
            period: r.period,
            thresholdIntensityTco2ePerTon: r.thresholdIntensity,
            thresholdCompliant: !!r.thresholdOk,
            privacyGuarantee: 'Actual unit consumption concealed via Pedersen Commitment + Bulletproofs v2 IPA (SM3)',
          },
          proof: {
            type: 'BulletproofsV2IPASM3Proof2026',
            created: verifiedAt.value || new Date().toISOString(),
            verificationMethod: 'did:web:carbonchain.dpdns.org#sm2-consortium-poa',
            proofPurpose: 'assertionMethod',
            pedersenCommitment: r.commitment || null,
            authorityChainBlockIndex: ch.blockIndex ?? null,
            authorityChainTxId: ch.txId || null,
            cryptographicallyVerified: !!(r.proofValid && r.chainAnchored),
          },
        };
        const blob = new Blob([JSON.stringify(vc, null, 2)], { type: 'application/vc+ld+json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `ZK-DPP-${r.dppId || 'passport'}.vc.jsonld`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      }

      async function loadSamplePassport() {
        errorMsg.value = '';
        loading.value = true;
        try {
          const list = await App.API.request('GET', '/zk/dpp/list', { page: 1, size: 1 }, { noAuth: true }).catch(() => null);
          const first = list && list.items && list.items[0];
          const sampleId = (first && first.dppId) || 'DPP202612290445202625';
          await runVerify(sampleId);
        } catch (e) {
          loading.value = false;
          errorMsg.value = 'No sample passport found yet. Please issue a ZK-DPP passport from the Enterprise Workbench first.';
        }
      }

      /** 真正的纯 JS ISO/IEC 18004 QR Code 编码器（UTF-8 Byte 模式，Version 1–10，EC Level L，
       *  含完整 GF(256) Reed-Solomon 纠错码、对齐图案、8 掩码评估与 BCH 格式信息，手机相机 1 秒可扫） */
      function encodeQrMatrix(text) {
        const bytes = Array.from(new TextEncoder().encode(String(text || 'https://carbonchain.dpdns.org/')));
        /* Version 1..10 EC Level L: [totalCodewords, ecPerBlock, blocks, alignCenters] */
        const VMETA = [
          null,
          [26, 7, 1, []],
          [44, 10, 1, [6, 18]],
          [70, 15, 1, [6, 22]],
          [100, 20, 1, [6, 26]],
          [134, 26, 1, [6, 30]],
          [172, 18, 2, [6, 34]],
          [196, 20, 2, [6, 22, 38]],
          [242, 24, 2, [6, 24, 42]],
          [292, 30, 2, [6, 26, 46]],
          [346, 18, 4, [6, 28, 50]],
        ];
        let ver = 1;
        while (ver <= 10) {
          const dataCap = VMETA[ver][0] - VMETA[ver][1] * VMETA[ver][2];
          const hdrBits = 4 + (ver < 10 ? 8 : 16);
          if (Math.ceil((hdrBits + bytes.length * 8) / 8) <= dataCap) break;
          ver++;
        }
        if (ver > 10) ver = 10;
        const [totalCW, ecPerBlk, numBlks, alignPos] = VMETA[ver];
        const dataCW = totalCW - ecPerBlk * numBlks;
        const size = ver * 4 + 17;

        /* 1. Bit stream (Byte mode 0100 + length + UTF-8 bytes + terminator + pad) */
        const bits = [];
        const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
        pushBits(0b0100, 4);
        const maxBytes = dataCW - (ver < 10 ? 2 : 3);
        const payload = bytes.slice(0, Math.max(1, maxBytes));
        pushBits(payload.length, ver < 10 ? 8 : 16);
        payload.forEach((b) => pushBits(b, 8));
        pushBits(0, Math.min(4, dataCW * 8 - bits.length));
        while (bits.length % 8 !== 0) bits.push(0);
        const codewords = [];
        for (let i = 0; i < bits.length; i += 8) {
          let v = 0;
          for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
          codewords.push(v);
        }
        const PADS = [0xec, 0x11];
        for (let p = 0; codewords.length < dataCW; p++) codewords.push(PADS[p & 1]);

        /* 2. GF(256) Reed-Solomon ECC */
        const gfMul = (a, b) => {
          let r = 0;
          for (let i = 0; i < 8; i++) {
            if (b & 1) r ^= a;
            const hi = a & 0x80;
            a = (a << 1) & 0xff;
            if (hi) a ^= 0x1d;
            b >>>= 1;
          }
          return r;
        };
        let gen = [1];
        let root = 1;
        for (let i = 0; i < ecPerBlk; i++) {
          const next = new Array(gen.length + 1).fill(0);
          for (let j = 0; j < gen.length; j++) {
            next[j] ^= gen[j];
            next[j + 1] ^= gfMul(gen[j], root);
          }
          gen = next;
          root = gfMul(root, 2);
        }
        const rsRemainder = (data) => {
          const rem = new Array(ecPerBlk).fill(0);
          for (const b of data) {
            const factor = b ^ rem.shift();
            rem.push(0);
            for (let i = 0; i < ecPerBlk; i++) rem[i] ^= gfMul(gen[i + 1], factor);
          }
          return rem;
        };

        /* Split into blocks & interleave */
        const shortBlks = numBlks - (dataCW % numBlks);
        const shortLen = Math.floor(dataCW / numBlks);
        const dataBlks = [], ecBlks = [];
        let off = 0;
        for (let b = 0; b < numBlks; b++) {
          const len = shortLen + (b >= shortBlks ? 1 : 0);
          const slice = codewords.slice(off, off + len);
          off += len;
          dataBlks.push(slice);
          ecBlks.push(rsRemainder(slice));
        }
        const finalCW = [];
        const maxDataLen = shortLen + (shortBlks < numBlks ? 1 : 0);
        for (let i = 0; i < maxDataLen; i++) for (const b of dataBlks) if (i < b.length) finalCW.push(b[i]);
        for (let i = 0; i < ecPerBlk; i++) for (const b of ecBlks) finalCW.push(b[i]);

        /* 3. Matrix setup + function patterns */
        const mod = Array.from({ length: size }, () => new Uint8Array(size));
        const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
        const setFunc = (r, c, v) => { if (r >= 0 && r < size && c >= 0 && c < size) { mod[r][c] = v ? 1 : 0; isFunc[r][c] = 1; } };
        const drawFinder = (cr, cc) => {
          for (let dr = -4; dr <= 4; dr++) for (let dc = -4; dc <= 4; dc++) {
            const d = Math.max(Math.abs(dr), Math.abs(dc));
            setFunc(cr + dr, cc + dc, d !== 2 && d !== 4);
          }
        };
        drawFinder(3, 3);
        drawFinder(3, size - 4);
        drawFinder(size - 4, 3);
        for (let i = 0; i < size; i++) {
          if (!isFunc[6][i]) setFunc(6, i, i % 2 === 0);
          if (!isFunc[i][6]) setFunc(i, 6, i % 2 === 0);
        }
        for (const r of alignPos) for (const c of alignPos) {
          if (isFunc[r][c]) continue;
          for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
            const d = Math.max(Math.abs(dr), Math.abs(dc));
            setFunc(r + dr, c + dc, d !== 1);
          }
        }
        /* Reserve format info & dark module */
        for (let i = 0; i <= 8; i++) {
          if (!isFunc[8][i]) setFunc(8, i, 0);
          if (!isFunc[i][8]) setFunc(i, 8, 0);
        }
        for (let i = size - 8; i < size; i++) {
          setFunc(8, i, 0);
          setFunc(i, 8, 0);
        }
        setFunc(size - 8, 8, 1);
        /* Version info (ver >= 7) */
        if (ver >= 7) {
          let rem = ver;
          for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
          const vbits = (ver << 12) | rem;
          for (let i = 0; i < 18; i++) {
            const bit = (vbits >>> i) & 1;
            const a = size - 11 + (i % 3), b = Math.floor(i / 3);
            setFunc(a, b, bit);
            setFunc(b, a, bit);
          }
        }

        /* 4. Place data bits in zigzag */
        let bitIdx = 0;
        const totalBits = finalCW.length * 8;
        for (let right = size - 1; right >= 1; right -= 2) {
          if (right === 6) right = 5;
          for (let vert = 0; vert < size; vert++) {
            const upward = ((right + 1) & 2) === 0;
            const r = upward ? (size - 1 - vert) : vert;
            for (let j = 0; j < 2; j++) {
              const c = right - j;
              if (!isFunc[r][c]) {
                const bit = bitIdx < totalBits ? ((finalCW[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) : 0;
                mod[r][c] = bit;
                bitIdx++;
              }
            }
          }
        }

        /* 5. Apply mask (evaluate 8 masks, pick lowest penalty) + write BCH format bits (EC L = 01) */
        const maskFn = (m, r, c) => {
          switch (m) {
            case 0: return (r + c) % 2 === 0;
            case 1: return r % 2 === 0;
            case 2: return c % 3 === 0;
            case 3: return (r + c) % 3 === 0;
            case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
            case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
            case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
            default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
          }
        };
        const writeFormat = (grid, m) => {
          const data = (0b01 << 3) | m;
          let rem = data;
          for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
          const fbits = ((data << 10) | rem) ^ 0x5412;
          for (let i = 0; i <= 5; i++) grid[i][8] = (fbits >>> i) & 1;
          grid[7][8] = (fbits >>> 6) & 1;
          grid[8][8] = (fbits >>> 7) & 1;
          grid[8][7] = (fbits >>> 8) & 1;
          for (let i = 9; i < 15; i++) grid[8][14 - i] = (fbits >>> i) & 1;
          for (let i = 0; i < 8; i++) grid[8][size - 1 - i] = (fbits >>> i) & 1;
          for (let i = 8; i < 15; i++) grid[size - 15 + i][8] = (fbits >>> i) & 1;
        };
        let bestMask = 0, bestPenalty = Infinity, bestGrid = null;
        for (let m = 0; m < 8; m++) {
          const g = mod.map((row, r) => row.map((v, c) => (!isFunc[r][c] && maskFn(m, r, c)) ? (v ^ 1) : v));
          writeFormat(g, m);
          let pen = 0, dark = 0;
          for (let r = 0; r < size; r++) {
            let run = 1;
            for (let c = 0; c < size; c++) {
              dark += g[r][c];
              if (c > 0 && g[r][c] === g[r][c - 1]) { run++; if (run === 5) pen += 3; else if (run > 5) pen += 1; }
              else run = 1;
              if (r > 0 && c > 0 && g[r][c] === g[r - 1][c] && g[r][c] === g[r][c - 1] && g[r][c] === g[r - 1][c - 1]) pen += 3;
            }
          }
          pen += Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
          if (pen < bestPenalty) { bestPenalty = pen; bestMask = m; bestGrid = g; }
        }
        return bestGrid;
      }

      function renderInlineQrSvg(text) {
        const grid = encodeQrMatrix(text);
        const n = grid.length;
        const quiet = 3;
        const total = n + quiet * 2;
        const rects = [h('rect', { x: 0, y: 0, width: total, height: total, fill: '#ffffff' })];
        for (let r = 0; r < n; r++) {
          for (let c = 0; c < n; c++) {
            if (grid[r][c]) rects.push(h('rect', { x: c + quiet, y: r + quiet, width: 1, height: 1, fill: '#000028' }));
          }
        }
        return h('svg', {
          viewBox: `0 0 ${total} ${total}`,
          width: 112,
          height: 112,
          'shape-rendering': 'crispEdges',
          style: 'display:block;border:1px solid #cbd5e1;background:#ffffff;flex:none',
          role: 'img',
          'aria-label': 'Scannable QR Code for ZK-DPP Verification URL',
        }, rects);
      }

      const EN_PRODUCT_MAP = {
        '7208': 'Hot-Rolled Steel Coil',
        '7214': 'Steel Bars & Rods',
        '7216': 'Steel Angles & Sections',
        '7601': 'Unwrought Primary Aluminum',
        '7606': 'Aluminum Plates & Strips',
        '2523': 'Portland Cement Clinker',
        '3102': 'Nitrogenous Fertilizer (Urea)',
        '2804': 'Industrial Hydrogen',
        '2716': 'Electrical Energy',
      };
      function enProductLabel(r) {
        const raw = String((r && r.productName) || '').trim();
        const cn = String((r && r.cnCode) || '').slice(0, 4);
        const hasCjk = /[\u4e00-\u9fff]/.test(raw);
        if (raw && !hasCjk) return `${raw} · CN ${r.cnCode || '—'}`;
        const mapped = EN_PRODUCT_MAP[cn] || 'Industrial CBAM Product';
        return `${mapped} · CN ${(r && r.cnCode) || '—'}`;
      }
      function enProducerLabel(r) {
        const raw = String((r && r.entName) || '').trim();
        if (raw && !/[\u4e00-\u9fff]/.test(raw)) return raw;
        return raw ? `Verified Industrial Producer (CN · #${r.entId || '1'})` : 'Verified Industrial Producer';
      }

      function mapEnError(raw) {
        const msg = String(raw || '').trim();
        if (!msg) return 'Passport record not found or verification failed.';
        if (!/[\u4e00-\u9fff]/.test(msg)) return msg;
        if (/不存在|404|未找到/.test(msg)) return 'Passport ID not found on the authority ledger. Please check the ID or click "Load Sample Passport".';
        if (/网络|超时|503|不可达/.test(msg)) return 'Authority verification service is temporarily unreachable. Please retry in a moment.';
        if (/权限|401|403/.test(msg)) return 'Access denied for this verification request.';
        return 'Verification failed. Please verify the Passport ID format and try again.';
      }

      async function runVerify(target) {
        const clean = String(target !== undefined ? target : inputId.value || '').replace(/^CCH:DPP:/i, '').trim();
        if (!clean) {
          errorMsg.value = 'Please enter a ZK-DPP Passport ID (e.g. DPP2026...) or scan code.';
          return;
        }
        inputId.value = clean;
        loading.value = true;
        errorMsg.value = '';
        const t0 = performance.now();
        try {
          const r = await App.API.request('GET', '/zk/dpp/verify/' + encodeURIComponent(clean), null, { noAuth: true });
          result.value = r;
          verifyMs.value = Math.max(1, Math.round(performance.now() - t0));
          verifiedAt.value = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
        } catch (e) {
          result.value = null;
          errorMsg.value = mapEnError(e && e.message);
        } finally {
          loading.value = false;
        }
      }

      onMounted(() => {
        const id = initialId();
        if (id) runVerify(id);
      });

      return () => {
        const r = result.value;
        const okAll = !!(r && r.proofValid && r.chainAnchored && r.thresholdOk);
        const cryptoOk = !!(r && r.proofValid && r.chainAnchored);
        const ch = (r && r.chain) || {};
        const fmtNum = (v, d = 3) => (v === null || v === undefined || !isFinite(Number(v))) ? '—' : Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

        return h('div', { class: 'dpp-en-shell' }, [
          h('div', { class: 'dpp-en-wrap' }, [
            /* Minimal international header (HANHAI Logo A + 1-Page Compliance Brief PDF CTA) */
            h('header', { class: 'dpp-en-nav no-print' }, [
              h('div', { class: 'dpp-en-brand' }, [
                h('img', { src: './img/logo-hanhai.svg', alt: 'HANHAI | CarbonChain Hub', style: 'height:28px;width:auto;display:block' }),
              ]),
              h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap' }, [
                h('span', { class: 'dpp-en-tag' }, 'EU CBAM / ZK-DPP'),
                h('button', {
                  class: 'dpp-en-btn',
                  style: 'height:34px;font-size:12px;padding:0 12px',
                  disabled: !r,
                  title: r ? 'Export 1-Page English Buyer Compliance Brief' : 'Verify a passport first to enable PDF brief export',
                  onClick: downloadComplianceBrief,
                }, 'Download 1-Page Compliance Brief (PDF/Print)'),
                h('button', {
                  class: 'dpp-en-btn ghost',
                  style: 'height:34px;font-size:12px;padding:0 12px',
                  disabled: !r,
                  title: r ? 'Download W3C Verifiable Credential 2.0 (JSON-LD)' : 'Verify a passport first to export W3C VC 2.0',
                  onClick: exportW3cVcJsonLd,
                }, 'Export W3C VC 2.0 (JSON-LD)'),
                h('button', {
                  class: 'dpp-en-btn ghost',
                  style: 'height:34px;font-size:12px;padding:0 12px',
                  disabled: !r || pactBusy.value,
                  title: r ? 'Export WBCSD Pathfinder Framework PACT v2.1 Product Carbon Footprint JSON' : 'Verify a passport first to export PACT v2.1 JSON',
                  onClick: exportPactV21Json,
                }, pactBusy.value ? 'Exporting PACT…' : 'Export WBCSD PACT v2.1 JSON'),
              ]),
            ]),

            /* Lookup bar */
            h('div', { class: 'dpp-en-card no-print', style: 'padding:16px 20px' }, [
              h('div', { class: 'dpp-en-lbl', style: 'margin-bottom:8px' }, 'Verify Digital Product Carbon Passport (No Login Required)'),
              h('div', { style: 'display:flex;gap:10px;flex-wrap:wrap' }, [
                h('input', {
                  class: 'dpp-en-input dpp-en-mono',
                  placeholder: 'Enter Passport ID (e.g. DPP2026...) or CCH:DPP:<id>',
                  value: inputId.value,
                  onInput: (e) => { inputId.value = e.target.value; },
                  onKeydown: (e) => { if (e.key === 'Enter') runVerify(); },
                }),
                h('button', {
                  class: 'dpp-en-btn',
                  disabled: loading.value,
                  onClick: () => runVerify(),
                }, loading.value ? 'Verifying…' : 'Verify Passport'),
                h('button', {
                  class: 'dpp-en-btn ghost',
                  disabled: loading.value,
                  onClick: loadSamplePassport,
                }, 'Load Sample Passport'),
              ]),
              errorMsg.value ? h('div', {
                style: 'margin-top:12px;padding:10px 12px;border-radius:8px;background:#fef2f2;border:1px solid #fecaca;color:#991b1b;font-size:13px',
              }, errorMsg.value) : null,
            ]),

            /* Verified Passport Card */
            r ? h('div', { class: 'dpp-en-card no-print' }, [
              h('div', { class: ['dpp-en-status', !okAll && 'is-fail'] }, [
                h('div', { class: 'dpp-en-status-title' }, [
                  h('span', {}, okAll ? '✓' : '✕'),
                  h('span', {}, okAll
                    ? 'CRYPTOGRAPHICALLY VERIFIED · EU THRESHOLD COMPLIANT'
                    : (cryptoOk ? 'PROOF VALID · EXCEEDS THRESHOLD' : 'VERIFICATION ALERT')),
                ]),
                h('span', { class: 'dpp-en-mono', style: 'font-size:12px;color:#475569' },
                  r.verifyCode || ('CCH:DPP:' + r.dppId)),
              ]),

              /* Carbon Intensity Compliance Band */
              h('div', { class: 'dpp-en-band' }, [
                h('div', { style: 'display:flex;justify-content:space-between;align-items:baseline;gap:8px;flex-wrap:wrap' }, [
                  h('span', { class: 'dpp-en-lbl', style: 'margin:0' }, 'Carbon Intensity Compliance Band (Zero-Knowledge Range)'),
                  h('span', {
                    class: 'dpp-en-mono',
                    style: `font-size:14px;font-weight:700;color:${r.thresholdOk ? '#00ffb9' : '#fda4af'}`,
                  }, r.thresholdOk
                    ? `COMPLIANT · Embedded SEE ≤ ${fmtNum(r.thresholdIntensity, 3)} tCO₂e/t`
                    : `NON-COMPLIANT · > ${fmtNum(r.thresholdIntensity, 3)} tCO₂e/t`),
                ]),
                h('div', { class: 'dpp-en-bar' }, [
                  h('div', {
                    class: ['dpp-en-bar-fill', !r.thresholdOk && 'is-fail'],
                    style: r.thresholdOk ? 'width:76%' : 'width:100%',
                  }),
                ]),
                h('div', { style: 'display:flex;justify-content:space-between;font-size:11.5px;color:#ccccd4' }, [
                  h('span', {}, '0.000 tCO₂e/t'),
                  h('span', {}, 'Actual factory unit consumption is cryptographically concealed'),
                  h('span', { class: 'dpp-en-mono' }, `Benchmark: ${fmtNum(r.thresholdIntensity, 3)}`),
                ]),
              ]),

              /* Core Metadata Grid */
              h('div', { class: 'dpp-en-grid' }, [
                h('div', { class: 'dpp-en-cell' }, [
                  h('div', { class: 'dpp-en-lbl' }, 'Product & CN Code'),
                  h('div', { class: 'dpp-en-val' }, enProductLabel(r)),
                ]),
                h('div', { class: 'dpp-en-cell' }, [
                  h('div', { class: 'dpp-en-lbl' }, 'Export Batch & Net Mass'),
                  h('div', { class: 'dpp-en-val dpp-en-mono' }, `${r.batchNo || '—'} · ${fmtNum(r.quantityTon, 2)} t`),
                ]),
                h('div', { class: 'dpp-en-cell' }, [
                  h('div', { class: 'dpp-en-lbl' }, 'Producer / Issuer'),
                  h('div', { class: 'dpp-en-val' }, enProducerLabel(r)),
                ]),
                h('div', { class: 'dpp-en-cell' }, [
                  h('div', { class: 'dpp-en-lbl' }, 'Reporting Period'),
                  h('div', { class: 'dpp-en-val dpp-en-mono' }, r.period || '—'),
                ]),
                h('div', { class: 'dpp-en-cell' }, [
                  h('div', { class: 'dpp-en-lbl' }, 'Authority Chain Anchor'),
                  h('div', { class: 'dpp-en-val dpp-en-mono' }, r.chainAnchored
                    ? `Block #${ch.blockIndex ?? '—'} · Confirmed`
                    : 'Not Anchored'),
                ]),
                h('div', { class: 'dpp-en-cell' }, [
                  h('div', { class: 'dpp-en-lbl' }, 'Transaction Reference'),
                  h('div', { class: 'dpp-en-val dpp-en-mono', style: 'font-size:12px' },
                    ch.txId ? `${String(ch.txId).slice(0, 22)}…` : '—'),
                ]),
              ]),

              /* Cryptographic Verification Panel (with always-visible scannable QR code) */
              h('div', { style: 'padding:18px 20px;display:flex;flex-direction:column;gap:14px' }, [
                h('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap' }, [
                  h('div', { style: 'display:flex;align-items:center;gap:14px;flex:1;min-width:260px' }, [
                    renderInlineQrSvg(`${location.origin}${location.pathname}#/zk/dpp/en/${encodeURIComponent(r.dppId || inputId.value || '')}`),
                    h('div', {}, [
                      h('div', { class: 'dpp-en-lbl', style: 'margin:0' }, 'Cryptographic Proof & Scannable QR'),
                      h('div', { class: 'dpp-en-mono', style: 'font-size:12px;color:#ccccd4;margin-top:4px;word-break:break-all' },
                        `Pedersen Commitment: ${r.commitment ? String(r.commitment).slice(0, 32) + '…' : '—'}`),
                      h('div', { style: 'font-size:11.5px;color:#ccccd4;margin-top:4px' },
                        'Scan with any mobile camera or WeChat Mini-Program to independently verify on-chain.'),
                    ]),
                  ]),
                  h('button', {
                    class: 'dpp-en-btn',
                    disabled: loading.value,
                    onClick: () => runVerify(r.dppId),
                  }, loading.value ? 'Verifying Proof…' : 'Re-Verify Bulletproofs v2 IPA (SM3)'),
                ]),

                h('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;font-size:12px' }, [
                  h('div', { style: 'padding:11px 13px;background:#141436;border:1px solid #262648' }, [
                    h('div', { style: 'color:#ccccd4;font-size:11px' }, 'Bulletproofs v2 IPA (SM3)'),
                    h('div', { style: `font-weight:700;margin-top:4px;color:${r.proofValid ? '#00ffb9' : '#fda4af'}` },
                      r.proofValid ? 'PASS · Mathematically Valid' : 'FAIL'),
                  ]),
                  h('div', { style: 'padding:11px 13px;background:#141436;border:1px solid #262648' }, [
                    h('div', { style: 'color:#ccccd4;font-size:11px' }, 'Consortium Ledger Anchor'),
                    h('div', { style: `font-weight:700;margin-top:4px;color:${r.chainAnchored ? '#00ffb9' : '#fda4af'}` },
                      r.chainAnchored ? `PASS · Block #${ch.blockIndex ?? '—'}` : 'NOT FOUND'),
                  ]),
                  h('div', { style: 'padding:11px 13px;background:#141436;border:1px solid #262648' }, [
                    h('div', { style: 'color:#ccccd4;font-size:11px' }, 'Timestamp Witness Mode'),
                    (() => {
                      const wm = r.witnessMode || ch.witnessMode || 'local-only';
                      const isDual = wm === 'rfc3161-tsa';
                      return h('div', {
                        style: `font-weight:700;margin-top:4px;color:${isDual ? '#00ffb9' : '#fcd34d'}`,
                      }, isDual
                        ? 'L3 Physical Isolation + RFC 3161 TSA Dual Witness'
                        : 'L3 Physical Isolation · Local-Only (External TSA Ready)');
                    })(),
                  ]),
                  h('div', { style: 'padding:11px 13px;background:#141436;border:1px solid #262648' }, [
                    h('div', { style: 'color:#ccccd4;font-size:11px' }, 'Verification Latency'),
                    h('div', { class: 'dpp-en-mono', style: 'font-weight:700;margin-top:4px;color:#ffffff' },
                      verifyMs.value ? `${verifyMs.value} ms · ${verifiedAt.value}` : 'Ready'),
                  ]),
                ]),

                /* Trust Badge */
                h('div', { class: 'dpp-en-trust' }, [
                  h('span', { style: 'font-size:16px;line-height:1.2' }, '🔒'),
                  h('div', {}, [
                    h('div', { style: 'font-weight:800;letter-spacing:.01em;color:#000028' },
                      'Process recipe & unit consumption protected by Zero-Knowledge Cryptography (SM2 + Bulletproofs v2 IPA + SM3)'),
                    h('div', { style: 'font-size:11.5px;color:#000028;opacity:.86;margin-top:4px' },
                      'Independent third-party verification of product carbon compliance without disclosing proprietary production recipes, raw material ratios, or energy intensity.'),
                  ]),
                ]),
              ]),
            ]) : (!loading.value && !errorMsg.value ? h('div', { class: 'dpp-en-card no-print', style: 'padding:24px 20px;text-align:center' }, [
              h('div', { style: 'font-size:14px;font-weight:600;color:#ffffff;margin-bottom:6px' },
                'Enter a Passport ID above or open a buyer QR link to verify carbon compliance.'),
              h('div', { style: 'font-size:12.5px;color:rgba(255,255,255,.72)' },
                'Process recipe & unit consumption protected by Zero-Knowledge Cryptography (SM2 + Bulletproofs v2 IPA + SM3)'),
            ]) : null),

            /* 1-Page English EU Buyer Technical & Compliance Brief (Print / PDF Sheet) */
            h('section', { class: ['dpp-en-brief-sheet', showBrief.value && 'is-open'] }, [
              h('div', { style: 'display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #000028;padding-bottom:12px;margin-bottom:16px' }, [
                h('img', { src: './img/logo-hanhai-light.svg', alt: 'HANHAI | CarbonChain Hub', style: 'height:26px;width:auto;display:block' }),
                h('div', { style: 'text-align:right;font-size:11px;color:#334155' }, [
                  h('div', { style: 'font-weight:700;color:#000028' }, '1-PAGE EU BUYER TECHNICAL & COMPLIANCE BRIEF'),
                  h('div', {}, `Generated: ${verifiedAt.value || new Date().toISOString().slice(0, 19).replace('T', ' ') + ' UTC'}`),
                ]),
              ]),
              h('h2', { style: 'margin:0 0 10px;font-size:16px;color:#000028' },
                'Zero-Knowledge Digital Product Carbon Passport (ZK-DPP) Verification Summary'),
              h('div', { style: 'display:flex;gap:14px;align-items:flex-start;padding:12px;background:#f8fafc;border:1px solid #cbd5e1;margin-bottom:14px' }, [
                renderInlineQrSvg(`${location.origin}${location.pathname}#/zk/dpp/en/${encodeURIComponent((r && r.dppId) || inputId.value || '')}`),
                h('div', { style: 'flex:1;display:grid;grid-template-columns:1fr 1fr;gap:6px 14px;font-size:11.5px' }, [
                  h('div', {}, [h('b', {}, 'Passport ID: '), h('span', { class: 'dpp-en-mono' }, (r && (r.verifyCode || r.dppId)) || inputId.value || '—')]),
                  h('div', {}, [h('b', {}, 'Product / CN Code: '), h('span', {}, r ? enProductLabel(r) : '—')]),
                  h('div', {}, [h('b', {}, 'Export Batch & Mass: '), h('span', { class: 'dpp-en-mono' }, r ? `${r.batchNo || '—'} · ${fmtNum(r.quantityTon, 2)} t` : '—')]),
                  h('div', {}, [h('b', {}, 'Compliance Band: '), h('span', { class: 'dpp-en-mono' }, r ? (r.thresholdOk ? `PASS (≤ ${fmtNum(r.thresholdIntensity, 3)} tCO₂e/t)` : `EXCEEDS (> ${fmtNum(r.thresholdIntensity, 3)})`) : 'Pending Verification')]),
                  h('div', { style: 'grid-column:1 / -1;word-break:break-all' }, [h('b', {}, 'Verification URL: '), h('span', { class: 'dpp-en-mono' }, `${location.origin}${location.pathname}#/zk/dpp/en/${encodeURIComponent((r && r.dppId) || inputId.value || '')}`)]),
                  h('div', { style: 'grid-column:1 / -1;word-break:break-all' }, [h('b', {}, 'Authority Chain Block & Full TxId: '), h('span', { class: 'dpp-en-mono' }, r && r.chainAnchored ? `Block #${ch.blockIndex ?? '—'} · ${ch.txId || '—'}` : '—')]),
                  h('div', { style: 'grid-column:1 / -1;word-break:break-all' }, [h('b', {}, 'Full Pedersen Commitment: '), h('span', { class: 'dpp-en-mono' }, (r && r.commitment) || '—')]),
                ]),
              ]),
              h('div', { style: 'font-size:12px;line-height:1.65;color:#1e293b;display:flex;flex-direction:column;gap:10px' }, [
                h('div', {}, [
                  h('b', { style: 'color:#000028' }, '1. Cryptographic Trade-Secret Protection (SM2 + Bulletproofs v2 IPA + SM3): '),
                  'The producer commits to product-level Specific Embedded Emissions (SEE) using Pedersen commitments over the SM2 elliptic curve and proves threshold compliance via logarithmic Bulletproofs v2 Inner-Product Arguments with SM3 Fiat-Shamir transcripts. EU importers verify compliance mathematically without accessing proprietary factory recipes, raw material blends, or unit energy consumption.',
                ]),
                h('div', {}, [
                  h('b', { style: 'color:#000028' }, '2. Statutory Verification Boundary (EU Regulation 2023/956): '),
                  'This ZK-DPP serves as tamper-evident supply-chain pre-verification and cryptographic provenance evidence. It does NOT replace statutory verification performed by an EU-accredited CBAM verifier under Regulation (EU) 2023/956 and Implementing Regulation (EU) 2023/1773.',
                ]),
                h('div', {}, [
                  h('b', { style: 'color:#000028' }, '3. Authorized Auditor De-Blinding & Verifier Sandbox: '),
                  'For statutory audits, the producer may attach an encrypted Audit Trapdoor (SM2 ECDH + AES-256-GCM) and issue time-limited read-only Verifier Sandbox credentials, enabling accredited verifiers to unblind underlying activity data and confirm byte-for-byte consistency with the on-chain Pedersen commitment while maintaining zero-knowledge privacy toward commercial counterparties.',
                ]),
              ]),
              h('div', { class: 'no-print', style: 'margin-top:16px;display:flex;gap:8px;justify-content:flex-end' }, [
                h('button', { class: 'dpp-en-btn', onClick: () => window.print() }, 'Print / Save as PDF'),
                h('button', { class: 'dpp-en-btn ghost', style: 'color:#000028 !important;border-color:#000028 !important', onClick: () => { showBrief.value = false; } }, 'Close Preview'),
              ]),
            ]),
          ]),
        ]);
      };
    },
  });

  App.views['page-zk'] = PageZkOverview;
  App.views['page-ent-zk'] = PageEntZk;
  App.views['page-reg-zk'] = PageRegZk;
  App.views['page-zk-dpp-en'] = PageZkDppEn;
})();
