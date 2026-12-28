/* =====================================================================
   brand-page.js —— 瀚海 · 碳链通 V3.0 工业数字碳足迹 Offering 门户页（/#/）
   ---------------------------------------------------------------------
   完全对标 Siemens Xcelerator Marketplace (/offering/1) 工业信息架构：
     1. 非对称 2 列 Hero（4 态直角 CTA + 右侧权威链实时遥测面板）
     2. 右侧吸顶目录锚点轨（Sticky Outline Rail）
     3. 4-Tab 产品详情（介绍 / 场景 / 优势 / 规格）+ #00af8e 石油青双栏价值块
     4. 3 大标准工业 SKU 配置器（HH-Edge-Private / HH-CBAM-Passport / Hanhai-Trust-SDK）
     5. 4 列实证案例与生态伙伴网格
     6. 深蓝工业 Footer（方案 A 字母 Logo HANHAI | CarbonChain Hub）
   ===================================================================== */
(function () {
  'use strict';
  const { defineComponent, ref, computed, onMounted, onUnmounted } = Vue;
  const h = App.h;

  const ANCHORS = [
    { id: 'sec-offering', label: '01 · 产品详情' },
    { id: 'sec-value', label: '02 · 核心价值' },
    { id: 'sec-sku', label: '03 · 工业 SKU 选配' },
    { id: 'sec-cases', label: '04 · 案例与生态' },
    { id: 'sec-faq', label: '05 · 合规与 FAQ' },
  ];

  const DETAIL_TABS = [
    {
      key: 'intro',
      label: '产品介绍',
      title: '面向工业制造与对欧出口的可信碳足迹数字基础设施',
      body: '瀚海·碳链通（CarbonChain Hub）将工业现场 CEMS 在线监测、多 Sheet `.xlsx` 原始台账与国密零知识密码学（SM2 + Bulletproofs v2 IPA + SM3）深度融合。企业在不向外部泄露产线配料、工艺单耗与商业机密的前提下，即可向欧盟买家、海关与核查机构出具数学可证的碳足迹合规证明，并一键导出符合 EU 2023/956 与 2023/1773 规范的官方 CBAM Communication Template 及核查证据包。',
      bullets: [
        '源头不可抵赖：HJ 212 边缘网关国密签名 + 原件 SHA-256 锚定（FILE_ANCHOR）',
        '双版本电网因子：默认内置 MEE 2025-47（0.5306 tCO₂/MWh），存量批次严格锁定历史版本零漂移',
        '全链路可审计：支持核查员只读 Verifier Sandbox 与授权解盲陷门（Audit Trapdoor）',
        '零外链私有化：支持单机 Docker Compose 内网交付，原始业务数据 100% 不出厂',
      ],
    },
    {
      key: 'scenes',
      label: '应用场景',
      title: '覆盖控排履约、对欧 CBAM 出口与供应链隐含碳协同三大刚需',
      body: '一套权威账本同时满足国内全国碳市场扩容（钢铁/水泥/电解铝）与欧盟 CBAM 正式征收期合规需求，避免企业重复建设多套烟囱式核算系统。',
      bullets: [
        '对欧出口 CBAM 申报：产线级分摊 + 前体材料（Precursors）+ Annex II Scope 1/2 边界强制校验',
        '欧盟买家免登录验真：生成纯英文 H5 ZK-DPP 碳护照链接与 1 页英文合规背书 PDF，直印对外报价单',
        '上游供应商隐含碳采集：供应商双击运行零安装纯浏览器离线算碳器，本地算完即加密出证',
        '第三方核查前置排雷：GUM + JCGM 101 蒙特卡洛五级不确定度门控，提前发现 5% 实质性偏差',
      ],
    },
    {
      key: 'adv',
      label: '核心优势',
      title: '用密码学与工程确定性替代“事后填表与人海核查”',
      body: '相比传统 SaaS 填报工具，碳链通在核心算法层解决“数据不敢交、单耗怕泄密、核查周期长、欧盟默认值惩罚高”四大行业卡点。',
      bullets: [
        '隐私与可验兼得：Bulletproofs v2 IPA (SM3) 零知识范围证明，拦截有限域负数抵消漏洞',
        '合规红线内嵌：CBAM Art.9 有效已付碳价校准（paidQuotaShare），严禁拿免费配额虚抵欧盟碳税',
        '工业脏表容错：原生 OOXML 解析多 Sheet `.xlsx`，自动过滤小计/合计行并完成 kg→t 单位换算',
        '企业生产纯净版：一线业务员界面收敛为 6 个核心干活菜单，零科研冗余干扰',
      ],
    },
    {
      key: 'specs',
      label: '技术规格',
      title: '国际与国内标准逐条对齐，密码学原语开放第三方独立复核',
      body: '全栈零外部 CDN 依赖、零重构建工具链，可在断网工业内网与云端混合态稳定运行。',
      bullets: [
        '核算标准：GB/T 32150-2025、ISO 14064-1/3、ISO 14067、EU 2023/956 (CBAM) & EU 2023/1773',
        '密码套件：SM2（GB/T 32918.5）、SM3（GB/T 32905）、Pedersen 承诺 + Bulletproofs v2 IPA',
        '统计引擎：JCGM 100 (GUM) + JCGM 101 蒙特卡洛（2000+ 抽样）+ 观测期实测外推不确定度',
        '交付形态：单机内网 Docker Compose / SaaS 轻量版 / 无状态 OEM SDK',
      ],
    },
  ];

  const SKUS = [
    {
      code: 'HH-Edge-Private',
      name: '工业内网私有化边缘版',
      badge: '数据不出厂 · 集团首选',
      priceStd: '¥98,000',
      pricePro: '¥168,000',
      unit: '/ 年（单机内网 Docker 交付）',
      desc: '面向高耗能大型制造基地与国央企集团，整套联盟链节点与核算引擎部署于企业内网机房，原始工艺与能耗数据 100% 物理隔离不出厂。',
      features: [
        '单机内网私有化 Docker Compose 一键交付（零公网出境依赖）',
        '双 MySQL L3 物理隔离账本 + HJ 212 CEMS 实时接入',
        '企业生产纯净版 6 菜单工作台 + 多 Sheet .xlsx 脏表容错导入',
        '免费开放第三方核查员只读 Verifier Sandbox（ISO 14064-3 审计轨迹）',
      ],
      cta: '预约私有化部署',
    },
    {
      code: 'HH-CBAM-Passport',
      name: '对欧出口 CBAM 碳护照版',
      badge: '推荐 · 2.8 万 PoC 180 天全额抵扣',
      priceStd: '¥28,000',
      pricePro: '¥68,000',
      unit: '/ PoC 试点（180 天转年单全额抵扣）',
      desc: '专为钢铁、铝、水泥、紧固件对欧出口企业打造，14 天跑通产线级 SEE 分摊、欧盟官方模板导出与英文免登录 ZK-DPP 买家验真。',
      features: [
        '产线级 + 前体材料 CBAM 分摊 + Annex II Scope 1/2 合规门控',
        '一键导出欧盟官方 XML / CSV 及核查证据包 ZIP（含 XSD 结构校验）',
        '纯英文免登录 H5 ZK-DPP 买方核验页 + 1 页英文买家背书 PDF',
        '含供应商零安装纯浏览器离线算碳器 + 7 日不续约原件销毁证明',
      ],
      cta: '启动 14 天 PoC 试用',
      recommended: true,
    },
    {
      code: 'Hanhai-Trust-SDK',
      name: '可信密码学内核 OEM 授权',
      badge: '生态伙伴 · 无状态内核',
      priceStd: '¥200,000',
      pricePro: '¥480,000',
      unit: '/ 年（或按终端客户数阶梯分成）',
      desc: '面向头部双碳 SaaS 平台、ERP/MES 厂商与外贸综服平台，将瀚海底层不确定度引擎与国密零知识证明封装为无状态 Docker/NPM 内核输出。',
      features: [
        '无状态 Bulletproofs v2 IPA (SM3) + 源头签名锚定 + 核查解盲陷门 API',
        'Pedersen 多级前体同态聚合（Tier-N Roll-up）供应链隐私核算引擎',
        'GUM + JCGM 101 蒙特卡洛不确定度与绿色金融置信评级 Oracle',
        '全套 OpenAPI / JSON Schema 契约文档 + 原厂架构师联合集成支持',
      ],
      cta: '申请 OEM 技术授权',
    },
  ];

  const CASES = [
    {
      tag: '钢铁热轧 · CN 7208',
      title: '产线级 SEE 实测替代欧盟默认值',
      metric: '直降 CBAM 税负 30%+',
      desc: '针对年出口 1 万吨热轧钢板场景，以产线实测直接排放 + 前体材料替代 EU 默认惩罚加成，自动校准 Annex II 仅 Scope 1 边界。',
    },
    {
      tag: '原铝与型材 · CN 7601',
      title: '英文 ZK-DPP 护照直附报价单',
      metric: '0 工艺单耗泄露',
      desc: '欧洲采购商扫码直达纯英文免登录 H5 核验页，10ms 级重验 Bulletproofs v2 范围证明并下载 1 页英文合规背书 PDF。',
    },
    {
      tag: '建材与电力 · GB/T 32150',
      title: 'CEMS 实测 + 台账双轨交叉验真',
      metric: 'MEE 2025-47 (0.5306)',
      desc: '采用最新 0.5306 全国电网因子与观测期实测外推不确定度模型，杜绝配额倒推，提前锁定 5% 实质性偏差风险。',
    },
    {
      tag: '核查机构与银行生态',
      title: 'Verifier Sandbox + 转型金融评级',
      metric: '核查人天压缩 60%',
      desc: '第三方核查员免建常规账号凭 7 天临时码只读抽审底稿并下发 CAR/CL；银行可基于 L1–L5 置信评级对接 SLL 利率优惠。',
    },
  ];

  const FAQS = [
    {
      q: '欧盟买家通过英文 ZK-DPP 链接能看到我们的工厂配料或电耗单耗吗？',
      a: '绝不会。买家侧仅能验证“产品隐含碳强度 ≤ 欧盟基准阈值”的 Bulletproofs v2 IPA (SM3) 零知识范围证明与权威链区块锚定，看不到任何原始能耗、配方或盲化因子；仅在法定核查时，企业可选择通过授权解盲陷门向持牌核查员定向披露。',
    },
    {
      q: '如果 14 天 PoC 试跑后决定不转年单，我们上传的原始台账怎么处理？',
      a: '所有商业 PoC 均签署正式 NDA：若试跑期满不转年单，平台在 7 个工作日内彻底清除原始台账并提供可核验的数据销毁证明；若选择转年单，2.8 万元 PoC 费用在 180 天内 100% 全额抵扣首年合同款。',
    },
    {
      q: '导出的欧盟 CBAM 官方模板（XML / CSV / ZIP）能直接用于欧盟过渡期/正式期申报吗？',
      a: '导出包严格对齐 EU 2023/956 与 Implementing Regulation (EU) 2023/1773 核心字段并内置 XSD 结构校验（包含 Installation、CN Code、SEE Direct/Indirect、Precursors、Art.9 有效已付碳价），同时附带原件哈希清单与不确定度摘要供 EU 认可核查机构复核。',
    },
    {
      q: '如何从「全功能科研演示版」切换到「企业生产纯净版」？',
      a: '企业账号登录后，点击顶栏右上角模式开关即可一键在「生产工作台（纯净版）」与「全功能科研演示版」之间切换，或在网址后追加 ?mode=commercial 自动锁定 6 菜单生产工作台。',
    },
  ];

  const BrandPage = defineComponent({
    name: 'brand-page',
    props: { autoAuth: Boolean },
    setup() {
      const detailTab = ref('intro');
      const skuTier = ref('std'); // std | pro
      const selectedSku = ref('HH-CBAM-Passport');
      const activeAnchor = ref('sec-offering');
      const faqOpen = ref(0);
      const dash = ref(null);
      const chain = ref(null);
      let observer = null;

      const currentTab = computed(() => DETAIL_TABS.find((t) => t.key === detailTab.value) || DETAIL_TABS[0]);

      function jumpTo(id) {
        activeAnchor.value = id;
        const el = document.getElementById(id);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }

      function enterWorkspace() {
        if (App.Store.user) {
          const home = (App.routeAccess && App.routeAccess.ROLE_HOME && App.routeAccess.ROLE_HOME[App.Store.user.role]) || '/ent/overview';
          App.go(home);
        } else if (window.__cchOpenAuth) {
          window.__cchOpenAuth('login');
        } else {
          App.go('/login');
        }
      }

      function requestTrial(skuCode) {
        selectedSku.value = skuCode || selectedSku.value;
        App.notify.ok(`已选定 ${selectedSku.value}：登录企业生产纯净版即可立即体验 14 天 PoC 流程`);
        enterWorkspace();
      }

      onMounted(async () => {
        try {
          const [d, c] = await Promise.all([
            App.API.request('GET', '/public/dashboard', null, { noAuth: true }).catch(() => null),
            App.API.request('GET', '/chain/stats', null, { noAuth: true }).catch(() => null),
          ]);
          dash.value = d;
          chain.value = c;
        } catch (e) { /* ignore */ }

        if ('IntersectionObserver' in window) {
          observer = new IntersectionObserver((entries) => {
            for (const en of entries) {
              if (en.isIntersecting) activeAnchor.value = en.target.id;
            }
          }, { rootMargin: '-25% 0px -60% 0px' });
          ANCHORS.forEach((a) => {
            const el = document.getElementById(a.id);
            if (el) observer.observe(el);
          });
        }
      });

      onUnmounted(() => {
        if (observer) observer.disconnect();
      });

      return () => {
        const k = (dash.value && dash.value.kpi) || {};
        const c = chain.value || App.Store.chain || {};
        const chainHeight = c.height !== undefined && Number(c.height) >= 0 ? String(c.height) : '—';
        const entCount = k.enterprises !== undefined ? String(k.enterprises) : '—';
        const txCount = c.txCount !== undefined ? String(c.txCount) : (k.chainAnchors !== undefined ? String(k.chainAnchors) : '—');

        return h('div', { class: 'xcel-page' }, [
          h('div', { class: 'xcel-container' }, [
            /* 面包屑 */
            h('div', { class: 'xcel-crumb' }, [
              h('span', {}, 'HANHAI Industrial Marketplace'),
              h('span', {}, '/'),
              h('span', {}, 'Digital Carbon & CBAM Compliance'),
              h('span', {}, '/'),
              h('b', {}, 'CarbonChain Hub · Offering V3.0'),
            ]),

            /* 非对称 2 列 Hero */
            h('section', { class: 'xcel-hero' }, [
              h('div', {}, [
                h('div', { class: 'xcel-kicker' }, [
                  h('span', {}, 'HANHAI INDUSTRIAL OFFERING'),
                  h('span', {}, '·'),
                  h('span', {}, 'ZERO-KNOWLEDGE CARBON INFRASTRUCTURE'),
                ]),
                h('h1', {}, '碳链通 · 工业数字碳足迹与 EU CBAM 可信合规平台'),
                h('p', { class: 'xcel-hero-sub' },
                  '把工业现场能耗台账、产线分摊与国密零知识密码学（SM2 + Bulletproofs v2 IPA + SM3）封装为可私有化部署的工业数字底座。商业机密不出厂，1 分钟生成欧盟官方 CBAM 申报包与英文免登录 ZK-DPP 碳护照。'),
                h('div', { class: 'xcel-pills' }, [
                  h('span', { class: 'xcel-pill accent' }, 'MEE 2025-47 · 0.5306 tCO₂/MWh'),
                  h('span', { class: 'xcel-pill' }, 'EU 2023/956 CBAM'),
                  h('span', { class: 'xcel-pill' }, 'SM2 + Bulletproofs v2 IPA + SM3'),
                  h('span', { class: 'xcel-pill' }, 'Docker 单机内网私有化'),
                ]),
                /* 4 态直角 CTA */
                h('div', { class: 'xcel-cta-grid' }, [
                  h('button', { class: 'xcel-cta primary', onClick: enterWorkspace }, [
                    h('span', {}, App.Store.user ? '进入工作台' : '登录 / 进入工作台'),
                    h('span', {}, '→'),
                  ]),
                  h('button', { class: 'xcel-cta petrol', onClick: () => jumpTo('sec-sku') }, [
                    h('span', {}, '申请免费试用 / SKU 选配'),
                    h('span', {}, '↓'),
                  ]),
                  h('button', { class: 'xcel-cta outline', onClick: () => App.go('/zk/dpp/en') }, [
                    h('span', {}, '英文 ZK-DPP 买家验真'),
                    h('span', {}, '↗'),
                  ]),
                  h('a', { class: 'xcel-cta outline', href: './tools/supplier-zk-offline.html', target: '_blank', rel: 'noopener' }, [
                    h('span', {}, '供应商离线算碳器 (HTML)'),
                    h('span', {}, '↗'),
                  ]),
                ]),
              ]),

              /* Hero 右侧实时权威链可信遥测面板 */
              h('aside', { class: 'xcel-hero-panel' }, [
                h('div', { class: 'flex between wrap gap-8', style: 'align-items:center' }, [
                  h('img', { src: './img/logo-hanhai.svg', alt: 'HANHAI | CarbonChain Hub', style: 'height:24px;width:auto' }),
                  h('span', { class: 'xcel-pill accent' }, 'AUTHORITY CHAIN LIVE'),
                ]),
                h('div', { class: 'xcel-metrics-2x2' }, [
                  h('div', { class: 'xcel-metric-cell' }, [
                    h('div', { class: 'xcel-metric-num' }, chainHeight),
                    h('div', { class: 'xcel-metric-lbl' }, '权威联盟链当前区块高度'),
                  ]),
                  h('div', { class: 'xcel-metric-cell' }, [
                    h('div', { class: 'xcel-metric-num' }, txCount),
                    h('div', { class: 'xcel-metric-lbl' }, '链上可信存证交易笔数'),
                  ]),
                  h('div', { class: 'xcel-metric-cell' }, [
                    h('div', { class: 'xcel-metric-num' }, '0.5306'),
                    h('div', { class: 'xcel-metric-lbl' }, 'MEE 2025-47 电网因子 (tCO₂/MWh)'),
                  ]),
                  h('div', { class: 'xcel-metric-cell' }, [
                    h('div', { class: 'xcel-metric-num' }, entCount),
                    h('div', { class: 'xcel-metric-lbl' }, '平台在册工业控排主体'),
                  ]),
                ]),
                h('div', { style: 'font-size:12px;line-height:1.65;color:rgba(255,255,255,.72);border-top:1px solid hsla(0,0%,100%,.14);padding-top:12px' },
                  '底层采用双 MySQL L3 物理隔离账本 + PoA 授权轮值出块 + 七道递进校验。支持直接切换「企业生产纯净版」（?mode=commercial）与「全功能科研演示版」。'),
              ]),
            ]),

            /* 主体内容 + 右侧吸顶目录轨 */
            h('div', { class: 'xcel-body-grid' }, [
              h('div', {}, [
                /* 01. 4-Tab 产品详情 */
                h('section', { class: 'xcel-sec', id: 'sec-offering' }, [
                  h('div', { class: 'xcel-sec-num' }, '01 · OFFERING DETAILS'),
                  h('h2', {}, '产品能力与工业合规架构'),
                  h('p', { class: 'xcel-sec-lead' }, '围绕工业碳资产“源头可信采集 → 产线精准核算 → 零知识隐私举证 → 欧盟官方模板交付”四段闭环设计。'),
                  h('div', { class: 'xcel-tabs' }, DETAIL_TABS.map((t) => h('button', {
                    class: ['xcel-tab', detailTab.value === t.key && 'on'],
                    onClick: () => { detailTab.value = t.key; },
                  }, t.label))),
                  h('div', { style: 'background:#23233c;border:1px solid hsla(0,0%,100%,.16);padding:26px' }, [
                    h('h3', { style: 'margin:0 0 10px;font-size:18px;font-weight:700;color:#ffffff' }, currentTab.value.title),
                    h('p', { style: 'margin:0 0 16px;font-size:13.8px;line-height:1.78;color:rgba(255,255,255,.82)' }, currentTab.value.body),
                    h('ul', { class: 'xcel-sku-list' }, currentTab.value.bullets.map((b) => h('li', {}, b))),
                  ]),
                ]),

                /* 02. #00af8e 石油青双栏核心价值块 */
                h('section', { class: 'xcel-sec', id: 'sec-value' }, [
                  h('div', { class: 'xcel-sec-num' }, '02 · INDUSTRIAL VALUE'),
                  h('h2', {}, '为什么出口制造企业与核查机构选择瀚海'),
                  h('div', { class: 'xcel-petrol-box' }, [
                    h('div', {}, [
                      h('div', { class: 'xcel-petrol-stat' }, '30% – 45%'),
                      h('h3', { style: 'margin-top:8px' }, '避免欧盟 CBAM 默认值惩罚加成'),
                      h('p', {}, '2026–2028 年欧盟对无实测举证的进口商实施 +10% / +20% / +30% 阶梯惩罚加成。碳链通通过产线级 SEE 分摊与原件哈希存证，将申报数据转化为可经核查机构复核的实测凭证，14 天 PoC 即可算清回本周期。'),
                    ]),
                    h('div', {}, [
                      h('div', { class: 'xcel-petrol-stat' }, '100% Zero-Leak'),
                      h('h3', { style: 'margin-top:8px' }, '商业机密零泄露 + 法定核查可解盲'),
                      h('p', {}, '对外采用 Pedersen 承诺 + Bulletproofs v2 IPA (SM3) 零知识碳护照，欧洲买家仅获知达标结论而看不到配方单耗；对内预留核查员授权解盲陷门与 7 天只读 Verifier Sandbox，兼顾保密与法定合规。'),
                    ]),
                  ]),
                ]),

                /* 03. 3 大工业 SKU 配置器 */
                h('section', { class: 'xcel-sec', id: 'sec-sku' }, [
                  h('div', { class: 'flex between wrap gap-12', style: 'align-items:flex-end;margin-bottom:18px' }, [
                    h('div', {}, [
                      h('div', { class: 'xcel-sec-num' }, '03 · STANDARD INDUSTRIAL SKUS'),
                      h('h2', { style: 'margin-bottom:4px' }, '3 大标准工业 SKU 选配'),
                      h('p', { class: 'xcel-sec-lead', style: 'margin-bottom:0' }, '透明报价、无捆绑交付：PoC 试点转年单享 180 天内 100% 全额抵扣，不续约 7 日内出具原始数据销毁证明。'),
                    ]),
                    h('div', { class: 'flex', style: 'border:1px solid hsla(0,0%,100%,.24)' }, [
                      h('button', {
                        class: 'btn sm',
                        style: skuTier.value === 'std' ? 'background:#00e6dc;color:#000028;border:0;font-weight:700' : 'background:transparent;color:#fff;border:0',
                        onClick: () => { skuTier.value = 'std'; },
                      }, '标准工业版'),
                      h('button', {
                        class: 'btn sm',
                        style: skuTier.value === 'pro' ? 'background:#00e6dc;color:#000028;border:0;font-weight:700' : 'background:transparent;color:#fff;border:0',
                        onClick: () => { skuTier.value = 'pro'; },
                      }, '集团增强版'),
                    ]),
                  ]),

                  h('div', { class: 'xcel-sku-grid' }, SKUS.map((sku) => h('article', {
                    class: ['xcel-sku-card', selectedSku.value === sku.code && 'is-selected'],
                    onClick: () => { selectedSku.value = sku.code; },
                  }, [
                    h('div', {}, [
                      h('div', { class: 'flex between wrap gap-6', style: 'align-items:center;margin-bottom:10px' }, [
                        h('span', { class: 'xcel-sku-code' }, sku.code),
                        h('span', { class: ['xcel-pill', sku.recommended && 'accent'] }, sku.badge),
                      ]),
                      h('h3', { style: 'margin:0 0 8px;font-size:17px;font-weight:700;color:#ffffff' }, sku.name),
                      h('div', { class: 'xcel-sku-price' }, skuTier.value === 'std' ? sku.priceStd : sku.pricePro),
                      h('div', { style: 'font-size:11.5px;color:rgba(255,255,255,.58);margin:4px 0 12px' }, sku.unit),
                      h('p', { style: 'font-size:12.6px;line-height:1.68;color:rgba(255,255,255,.78);margin:0 0 14px' }, sku.desc),
                      h('ul', { class: 'xcel-sku-list' }, sku.features.map((f) => h('li', {}, f))),
                    ]),
                    h('button', {
                      class: ['xcel-cta', sku.recommended ? 'primary' : 'outline'],
                      style: 'width:100%;margin-top:8px',
                      onClick: (e) => { e.stopPropagation(); requestTrial(sku.code); },
                    }, [h('span', {}, sku.cta), h('span', {}, '→')]),
                  ]))),
                ]),

                /* 04. 4 列实证案例与生态伙伴网格 */
                h('section', { class: 'xcel-sec', id: 'sec-cases' }, [
                  h('div', { class: 'xcel-sec-num' }, '04 · VERIFIED CASES & ECOSYSTEM'),
                  h('h2', {}, '行业实证与合规生态协同'),
                  h('p', { class: 'xcel-sec-lead' }, '覆盖钢铁、铝、水泥、电力与第三方核查及转型金融协同场景。'),
                  h('div', { class: 'xcel-grid-4' }, CASES.map((cs) => h('article', { class: 'xcel-case-card' }, [
                    h('span', { class: 'xcel-pill', style: 'align-self:flex-start' }, cs.tag),
                    h('h4', {}, cs.title),
                    h('div', { style: 'font-family:var(--mono);font-size:14px;font-weight:700;color:#00ffb9' }, cs.metric),
                    h('p', {}, cs.desc),
                  ]))),
                ]),

                /* 05. 合规与 FAQ */
                h('section', { class: 'xcel-sec', id: 'sec-faq' }, [
                  h('div', { class: 'xcel-sec-num' }, '05 · COMPLIANCE FAQ'),
                  h('h2', {}, '企业采购与欧盟合规高频问答'),
                  h('div', { style: 'display:flex;flex-direction:column;gap:8px' }, FAQS.map((f, i) => h('div', {
                    style: 'background:#23233c;border:1px solid hsla(0,0%,100%,.16)',
                  }, [
                    h('button', {
                      style: 'width:100%;text-align:left;background:transparent;border:0;padding:15px 18px;color:#ffffff;font-size:14px;font-weight:600;cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:12px',
                      onClick: () => { faqOpen.value = faqOpen.value === i ? -1 : i; },
                    }, [
                      h('span', {}, f.q),
                      h('span', { style: 'color:#00ffb9;font-family:var(--mono);font-size:16px' }, faqOpen.value === i ? '−' : '+'),
                    ]),
                    faqOpen.value === i ? h('div', {
                      style: 'padding:0 18px 16px;font-size:13.2px;line-height:1.75;color:rgba(255,255,255,.78);border-top:1px solid hsla(0,0%,100%,.10);padding-top:12px',
                    }, f.a) : null,
                  ]))),
                ]),
              ]),

              /* 右侧吸顶目录锚点轨 */
              h('aside', { class: 'xcel-rail', 'aria-label': '页面目录导航' }, [
                h('div', { class: 'xcel-rail-title' }, 'ON THIS PAGE'),
                ...ANCHORS.map((a) => h('button', {
                  class: ['xcel-rail-btn', activeAnchor.value === a.id && 'active'],
                  onClick: () => jumpTo(a.id),
                }, a.label)),
                h('div', { style: 'margin-top:22px;padding-top:16px;border-top:1px solid hsla(0,0%,100%,.14);display:flex;flex-direction:column;gap:8px' }, [
                  h('button', { class: 'xcel-cta primary', style: 'height:38px;font-size:12.5px', onClick: enterWorkspace }, [
                    h('span', {}, '进入工作台'), h('span', {}, '→'),
                  ]),
                  h('button', { class: 'xcel-cta outline', style: 'height:36px;font-size:12px', onClick: () => App.go('/zk/dpp/en') }, [
                    h('span', {}, 'EN ZK-DPP Verify'), h('span', {}, '↗'),
                  ]),
                ]),
              ]),
            ]),
          ]),

          /* 深蓝工业 Footer */
          h('footer', { class: 'xcel-footer' }, [
            h('div', { class: 'xcel-container' }, [
              h('div', { class: 'xcel-footer-grid' }, [
                h('div', {}, [
                  h('img', { src: './img/logo-hanhai.svg', alt: 'HANHAI | CarbonChain Hub', style: 'height:28px;width:auto;margin-bottom:12px;display:block' }),
                  h('p', { style: 'font-size:12.6px;line-height:1.7;color:rgba(255,255,255,.68);margin:0;max-width:340px' },
                    '瀚海 · 碳链通（CarbonChain Hub）—— 面向工业制造与对欧出口的零知识可信碳足迹与联盟链存证基础设施。'),
                ]),
                h('div', {}, [
                  h('h5', {}, '核心入口'),
                  h('button', { onClick: enterWorkspace }, '登录 / 进入工作台'),
                  h('button', { onClick: () => App.go('/zk/dpp/en') }, '英文 ZK-DPP 买家核验页'),
                  h('a', { href: './tools/supplier-zk-offline.html', target: '_blank', rel: 'noopener' }, '供应商零安装离线算碳器'),
                  h('button', { onClick: () => App.go('/mrv/factor') }, '公开排放因子台账'),
                ]),
                h('div', {}, [
                  h('h5', {}, '公开核验'),
                  h('button', { onClick: () => App.go('/screen') }, '数据公示大屏'),
                  h('button', { onClick: () => App.go('/explorer') }, '区块链浏览器'),
                  h('button', { onClick: () => App.go('/real') }, '国内公开真实数据层'),
                  h('button', { onClick: () => App.go('/notice') }, '通知公告'),
                ]),
                h('div', {}, [
                  h('h5', {}, '合规与标准参考'),
                  h('a', { href: 'https://www.mee.gov.cn', target: '_blank', rel: 'noopener noreferrer' }, '生态环境部 (MEE 2025-47)'),
                  h('a', { href: 'https://taxation-customs.ec.europa.eu/carbon-border-adjustment-mechanism_en', target: '_blank', rel: 'noopener noreferrer' }, 'EU CBAM (Reg. 2023/956)'),
                  h('button', { onClick: () => jumpTo('sec-sku') }, '工业 SKU 报价与 PoC 条款'),
                  h('button', { onClick: () => jumpTo('sec-faq') }, '常见问题 FAQ'),
                ]),
              ]),
              h('div', { style: 'padding-top:18px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:10px;font-size:11.5px;color:rgba(255,255,255,.52)' }, [
                h('span', {}, `© ${new Date().getFullYear()} HANHAI · CarbonChain Hub. All rights reserved.`),
                h('span', {}, '核算与存证辅助基础设施 · 正式清关与履约结论以法定持牌核查机构审定为准'),
              ]),
            ]),
          ]),
        ]);
      };
    },
  });

  App.BrandPage = BrandPage;
})();
