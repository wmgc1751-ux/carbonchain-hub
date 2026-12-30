/* =====================================================================
   brand-page.js —— 瀚海 · 碳链通 V3.1 门户页（1:1 像素级复刻 Siemens Xcelerator /offering/1）
   ---------------------------------------------------------------------
   严格对齐 HP-V3.1-Siemens-Pixel-Parity.md 全部 11 条像素级规格：
     · 1440px 主容器（1260px 主列 + 45px gap + 135px 吸顶目录轨）
     · 50px 无底边面包屑 + Hero（左 770px + 单行 45.6px×4 CTA，右 630×472.5px 透明底等距 3D SVG）
     · 概览下方独立 border-y 主题/行业胶囊区
     · 1260×60px 均分 4-Tab 吸顶栏 + 全生命周期架构图 + 3 档对比矩阵 + 3×2 工业优势网格
     · 两个独立 #00af8e 石油青卡片（获益 | 特点）
     · 横向矩形 8 SKU 芯片选配器 + 112×32px 数量步进器 + 双 136×44px 直角 CTA
     · 4 列 297px 案例卡（16:9 封面 + 底部 #00cccc 动作栏）+ 4 列 #07183c 生态伙伴卡（186px 白底徽标）
     · 右下角 3 个 48×48px 纯白圆形 FABs + Logo 置顶的 4 列 #000028 深蓝 Footer
   ===================================================================== */
(function () {
  'use strict';
  const { defineComponent, ref, computed, onMounted, onUnmounted } = Vue;
  const h = App.h;

  const RAIL_ITEMS = [
    { id: 'sec-overview', label: '概览', sub: false },
    { id: 'sec-offering', label: '产品详情', sub: false },
    { id: 'sec-intro', label: '产品介绍', sub: true },
    { id: 'sec-scenes', label: '应用场景', sub: true },
    { id: 'sec-adv', label: '产品优势', sub: true },
    { id: 'sec-value', label: '价值', sub: true },
    { id: 'sec-sku', label: '购买与试用', sub: false },
    { id: 'sec-cases', label: '客户案例', sub: false },
    { id: 'sec-partners', label: '生态与白皮书', sub: false },
    { id: 'sec-contact', label: '联系我们', sub: false },
  ];

  const TOPICS = ['EU CBAM 碳关税', 'ZK-DPP 碳护照', 'MEE 2025-47', 'SM2/SM3 零知识', 'GUM 不确定度', '私有化部署', '供应链 Tier-N'];
  const INDUSTRIES = ['钢铁冶炼', '电解铝与型材', '水泥与建材', '化工与化肥', '电力与新能源', '紧固件与装备出口'];

  const COMPARE_ROWS = [
    ['单机内网私有化 Docker 部署（数据不出厂）', '✓', '可选', '无状态内核'],
    ['多 Sheet .xlsx 脏表容错导入 + FILE_ANCHOR 上链', '✓', '✓', 'API'],
    ['产线级 CBAM 分摊 + 前体 + Annex II Scope 1/2 门控', '✓', '✓', 'API'],
    ['一键导出欧盟官方 XML / CSV / 核查证据包 ZIP (XSD 校验)', '✓', '✓', 'API'],
    ['纯英文免登录 H5 ZK-DPP 买方核验页 + 1 页英文背书 PDF', '✓', '✓', '白牌集成'],
    ['Bulletproofs v2 IPA (SM3) + 核查员授权解盲陷门', '✓', '✓', '✓'],
    ['第三方核查只读 Verifier Sandbox (ISO 14064-3)', '✓', '✓', '可选'],
    ['180 天转年单全额抵扣 + 7 日不续约数据销毁证明', '✓', '✓', '按协议'],
  ];

  const SCENES = [
    {
      tag: 'EU 2023/956 · 正式征收期',
      title: '欧盟 CBAM 产线级申报与省税举证',
      desc: '针对钢铁、铝、水泥、化肥、氢、电力出口企业，按出口产线与前体材料精准计算 SEE，自动执行 Annex II 仅 Scope 1 边界与 Art.9 有效已付碳价校准，规避 +10%/+20%/+30% 默认值惩罚。',
    },
    {
      tag: 'EU Battery Reg. · DPP',
      title: '欧盟电池法案与产品数字碳护照',
      desc: '签发带 Pedersen 承诺与权威链锚定的 ZK-DPP 碳护照，生成纯英文免登录 H5 核验页与 1 页英文合规背书 PDF，直印对外报价单与报关单据。',
    },
    {
      tag: '全国碳市场扩围 · MEE 2025-47',
      title: '控排企业月度动态核算与核查排雷',
      desc: '内置 MEE 2025-47 (0.5306 tCO₂/MWh) 双版本电网因子与 GUM/MC 蒙特卡洛五级不确定度门控，提前锁定 5% 实质性偏差，压缩第三方核查人天 60%。',
    },
    {
      tag: 'Tier-N Roll-up · 零泄密',
      title: '出口链主供应链多级隐含碳隐私采集',
      desc: '上游供应商断网双击纯浏览器离线算碳器本地生成零知识证明包，链主按公开用量权重同态聚合前体排放，上下游互不泄露工艺单耗与配方。',
    },
  ];

  const ADVANTAGES = [
    { code: '01', title: '商业机密 100% 零泄露', desc: '基于 SM2 椭圆曲线 Pedersen 承诺与 Bulletproofs v2 IPA (SM3) 范围证明，买家与链主仅验达标结论，绝不触碰原始产量与单耗。' },
    { code: '02', title: '合规红线代码级硬校验', desc: '内置 EU 2023/956 Annex II 边界（钢/铝/氢禁绿电抵扣）、Art.9 paidQuotaShare 实付比例校准与 XSD 结构校验。' },
    { code: '03', title: '工业现场脏表原生容错', desc: '零重依赖 OOXML 多 Sheet .xlsx 解析，自动跳过标题合并行、剔除小计/合计行并完成 kg→t 单位换算，原件 SHA-256 锚定。' },
    { code: '04', title: '核查员可授权解盲复核', desc: '独创 Audit Trapdoor 核查员授权解盲陷门与 7 天只读 Verifier Sandbox，兼顾对外商密保护与 EU 法定核查合规要求。' },
    { code: '05', title: '企业生产纯净版 7 菜单', desc: '一线业务员一键切换 7 菜单生产工作台（含绿色金融评级），将科研演示菜单极致收敛为核心干活入口，零科研干扰，开箱即用。' },
    { code: '06', title: '零外链内网私有化交付', desc: '提供单机 Docker Compose 私有化交付包与双 MySQL L3 物理隔离账本，零公网出境依赖，满足国央企与涉密工厂等保要求。' },
  ];

  const FAQS = [
    { q: '欧盟买家打开英文 ZK-DPP 验真链接，能看到我们的工厂配料或单位电耗吗？', a: '绝不会。买方仅能验证“产品隐含碳强度 ≤ 欧盟基准阈值”的 Bulletproofs v2 IPA (SM3) 零知识范围证明与权威链区块锚定，全程不传输也不暴露原始工艺单耗；法定核查时可由企业定向授权持牌核查员解盲复核。' },
    { q: '14 天 PoC 试跑后如果不转年单，企业上传的台账数据怎么处理？', a: '签署标准 NDA：不转年单 7 个工作日内彻底销毁全部原始台账并出具可核验的销毁证明；180 天内转年单，2.8 万元 PoC 费用 100% 全额抵扣首年合同款。' },
    { q: '导出的欧盟 CBAM 官方模板（XML / CSV / ZIP）包含哪些核查材料？', a: '一键导出包包含通过 XSD 结构校验的欧盟官方 XML、UTF-8 BOM CSV、manifest.json、原件哈希清单 evidence_hashes.csv 与不确定度摘要 uncertainty_summary.json。' },
  ];

  const SKU_CHIPS = [
    { id: 'edge', code: 'HH-Edge-Private', label: 'HH-Edge-Private 生产纯净版', unitPrice: 98000, unitLabel: '年', price: '¥98,000 / 年', note: '单机内网 Docker 私有化交付 · 双 MySQL L3 隔离 · 7 菜单生产工作台（含绿色金融评级）' },
    { id: 'cbam', code: 'HH-CBAM-Passport', label: 'HH-CBAM-Passport 欧盟抢单版', unitPrice: 28000, unitLabel: 'PoC', price: '¥28,000 / PoC', note: '14 天跑通产线 SEE + 欧盟官方包 + 英文 ZK-DPP · 180 天转年单全额抵扣' },
    { id: 'dossier', code: 'HH-CBAM-Dossier', label: 'CBAM 核查卷宗包', unitPrice: 18000, unitLabel: '批次', price: '¥18,000 / 批次', note: '欧盟官方 XML/CSV/ZIP + 结构预检 + 7 天核查员 Verifier Sandbox' },
    { id: 'tiern', code: 'HH-TierN-Rollup', label: '链主 Tier-N 隐私报碳套件', unitPrice: 128000, unitLabel: '年', price: '¥128,000 / 年', note: 'Pedersen 前体同态聚合 + 无限量供应商零安装离线算碳器' },
    { id: 'sdk-lite', code: 'Hanhai-Trust-SDK-Lite', label: 'Hanhai-Trust-SDK OEM-Lite', unitPrice: 200000, unitLabel: '年', price: '¥200,000 / 年', note: '无状态 Bulletproofs v2 SM3 + GUM 不确定度 Docker/NPM 内核授权' },
    { id: 'sdk-pro', code: 'Hanhai-Trust-SDK-Pro', label: 'Hanhai-Trust-SDK OEM-Pro', unitPrice: 480000, unitLabel: '年', price: '¥480,000 / 年', note: '全栈密码学与 CBAM 引擎 OEM 授权 + 原厂架构师联合集成' },
    { id: 'oracle', code: 'HH-GreenFinance-Oracle', label: '绿色金融风控预言机', unitPrice: 150000, unitLabel: '年', price: '¥150,000 / 年', note: 'L1–L5 置信评级接口，对接银行 SLL 利率优惠（20–50 bps）与配额质押' },
    { id: 'mode-a', code: 'HH-Trial-ModeA', label: '0元模式A 脱敏试跑', unitPrice: 0, unitLabel: '14天', price: '¥0 / 14 天', note: '企业提供脱敏脏表，2 周内出 1 份完整 CBAM 省税账单 + 核查老师联席听评' },
  ];

  const CASES = [
    {
      tag: '钢铁热轧 · CN 7208',
      title: '华北某大型钢企热轧出口 CBAM 省税 34%',
      desc: '以产线实测直接排放替代 EU 默认惩罚加成，14 天完成欧盟官方 XML 申报包与英文 ZK-DPP 护照交付。',
      accent: '#00ffb9',
      skuId: 'cbam',
      metrics: ['年出口量 10,000 t 热轧钢卷', '实测 SEE 1.42 vs EU 默认惩罚 2.04 tCO₂e/t', '预计直省 CBAM 税负 34% · 14 天 PoC 交付'],
      detail: '通过多 Sheet .xlsx 脏表原生清洗导入高炉/转炉燃料台账，启用产线级分摊并严格锁定 EU 2023/956 Annex II 仅 Scope 1 边界，一键导出欧盟官方 XML/ZIP 核查证据包与英文免登录 ZK-DPP 护照。',
    },
    {
      tag: '原铝型材 · CN 7601',
      title: '欧洲汽车供应链零知识碳护照扫码验真',
      desc: '向德系车企采购部提供免登录英文 H5 核验页与 1 页合规背书 PDF，实现 0 单耗泄露通过审核。',
      accent: '#00cccc',
      skuId: 'cbam',
      metrics: ['0 工艺单耗与配料信息泄露', 'Bulletproofs v2 IPA (SM3) 10ms 级验真', '支持 EU 核查员授权解盲复核'],
      detail: '针对欧洲主机厂要求披露铝锭及型材隐含碳强度的合规压力，企业使用碳链通签发 ZK-DPP 碳护照并将英文免登录验真链接附于报价单，欧洲采购商即时验证达标并下载 1 页英文技术背书 PDF。',
    },
    {
      tag: '水泥熟料 · GB/T 32150',
      title: '窑线 CEMS 实测与台账五级不确定度排雷',
      desc: '采用 MEE 2025-47 (0.5306) 因子与蒙特卡洛外推，提前消除 5% 实质性偏差，核查人天压缩 60%。',
      accent: '#00af8e',
      skuId: 'edge',
      metrics: ['MEE 2025-47 (0.5306) 双版本因子锁定', 'GUM + JCGM 101 蒙特卡洛五级门控', '核查员 7 天只读沙箱压缩人天 60%'],
      detail: '单机内网私有化部署 HH-Edge-Private，接入窑线 CEMS 实测数据与原煤化验单，由系统自动计算 5% 实质性阈值并通过 Verifier Sandbox 交付持牌核查员免注册抽审与 CAR 闭环。',
    },
    {
      tag: '多级供应链 · Tier-N',
      title: '紧固件出口链主 42 家上游零安装报碳',
      desc: '上游小厂断网双击离线 HTML 算碳器提交零知识证明包，链主一键同态聚合生成成品隐含碳。',
      accent: '#38bdf8',
      skuId: 'tiern',
      metrics: ['42 家上游供应商零安装开箱即用', 'Pedersen 同态聚合上下游互不泄密', '成品隐含碳自动对接 CBAM 前体申报'],
      detail: '向全部上游钢厂与线材厂分发纯浏览器离线算碳器（supplier-zk-offline.html），各供应商本地断网算碳并导出 dpp-bundle.json，链主上传至平台一键同态聚合合成成品隐含碳承诺。',
    },
  ];

  const PARTNERS = [
    { code: 'ISO 14065', name: '持牌第三方核查协同', sub: 'Verifier Sandbox 0 元只读效率工具', desc: '不设商业返佣、严守 ISO 14065 独立性红线，免费为核查员提供 7 天只读抽审与 CAR/CL 留痕沙箱。' },
    { code: 'EU CBAM', name: '外贸综服与报关生态', sub: '2023/956 & 2023/1773 标准对齐', desc: '深度对接外贸综合服务平台与对欧出口链主采购部，标准 XML/CSV 卷宗直连清关与买方门户。' },
    { code: 'GREEN SLL', name: '转型金融与银行风控', sub: 'Carbon-Credit-Oracle 置信评级', desc: '向商业银行输出可验证的碳数据置信评级（L1–L5），支撑可持续发展挂钩贷款与碳配额质押融资。' },
    { code: 'WHITEPAPER', name: 'V3.0 技术与合规白皮书', sub: 'SM2/SM3 + Bulletproofs v2 IPA', desc: '开放密码学自检套件、端侧 CLI 源码与 MEE 2025-47 核算口径对照表，接受全球专家独立复核。' },
  ];

  /** Hero 右侧 630×472.5px 无边框透明底 3D 等距工业碳足迹 + CO₂ 脉冲 + ZK-DPP SVG 主视觉 */
  function renderHeroSvg(chainHeight, txCount) {
    return h('svg', {
      viewBox: '0 0 630 472.5',
      width: '630',
      height: '472.5',
      style: 'width:100%;height:auto;display:block;overflow:visible',
      role: 'img',
      'aria-label': 'CarbonChain Hub Industrial Carbon Footprint & ZK-DPP Architecture',
    }, [
      h('defs', {}, [
        h('linearGradient', { id: 'xc-g1', x1: '0%', y1: '0%', x2: '100%', y2: '100%' }, [
          h('stop', { offset: '0%', 'stop-color': '#00ffb9', 'stop-opacity': '0.95' }),
          h('stop', { offset: '100%', 'stop-color': '#00af8e', 'stop-opacity': '0.35' }),
        ]),
        h('linearGradient', { id: 'xc-g2', x1: '0%', y1: '0%', x2: '0%', y2: '100%' }, [
          h('stop', { offset: '0%', 'stop-color': '#00cccc', 'stop-opacity': '0.32' }),
          h('stop', { offset: '100%', 'stop-color': '#000028', 'stop-opacity': '0.02' }),
        ]),
        h('radialGradient', { id: 'xc-glow', cx: '50%', cy: '50%', r: '50%' }, [
          h('stop', { offset: '0%', 'stop-color': '#00ffb9', 'stop-opacity': '0.26' }),
          h('stop', { offset: '65%', 'stop-color': '#00cccc', 'stop-opacity': '0.06' }),
          h('stop', { offset: '100%', 'stop-color': '#000028', 'stop-opacity': '0' }),
        ]),
      ]),
      /* 背景极淡脉冲光晕与等距网格底板（完全无边框，融入 #000028） */
      h('circle', { cx: '320', cy: '236', r: '215', fill: 'url(#xc-glow)' }),
      h('polygon', { points: '315,392 85,274 315,156 545,274', fill: 'rgba(35,35,60,0.45)', stroke: 'rgba(0,204,204,0.32)', 'stroke-width': '1' }),
      h('polygon', { points: '315,362 135,270 315,178 495,270', fill: 'none', stroke: 'rgba(0,255,185,0.22)', 'stroke-width': '1', 'stroke-dasharray': '4 4' }),
      /* 等距连接光路 */
      h('path', { d: 'M165 256 L260 208 M465 256 L370 208 M315 110 L315 186 M315 292 L315 352', stroke: '#00cccc', 'stroke-width': '1.6', 'stroke-dasharray': '5 4', fill: 'none' }),
      /* 中心 3D 等距立方体：ZK-DPP 核心引擎 */
      h('polygon', { points: '315,148 395,190 315,232 235,190', fill: '#00af8e', opacity: '0.92' }),
      h('polygon', { points: '235,190 315,232 315,316 235,274', fill: '#17365c', stroke: '#00cccc', 'stroke-width': '1' }),
      h('polygon', { points: '395,190 315,232 315,316 395,274', fill: '#23233c', stroke: '#00ffb9', 'stroke-width': '1' }),
      /* 顶部悬浮 CO2 脉冲环 */
      h('ellipse', { cx: '315', cy: '112', rx: '74', ry: '26', fill: 'none', stroke: '#00ffb9', 'stroke-width': '1.5' }),
      h('ellipse', { cx: '315', cy: '112', rx: '46', ry: '15', fill: 'rgba(0,255,185,0.14)', stroke: '#00cccc', 'stroke-width': '1' }),
      h('text', { x: '315', y: '118', 'text-anchor': 'middle', fill: '#ffffff', 'font-size': '18', 'font-weight': '800', 'font-family': 'Consolas, monospace' }, 'CO₂ · ZK-DPP'),
      /* 左节点：CEMS / .xlsx 工业现场 */
      h('polygon', { points: '155,228 210,256 155,284 100,256', fill: '#23233c', stroke: '#00cccc', 'stroke-width': '1.2' }),
      h('polygon', { points: '100,256 155,284 155,320 100,292', fill: '#111138', stroke: 'rgba(0,204,204,0.45)', 'stroke-width': '1' }),
      h('polygon', { points: '210,256 155,284 155,320 210,292', fill: '#1a2748', stroke: 'rgba(0,204,204,0.45)', 'stroke-width': '1' }),
      h('text', { x: '155', y: '260', 'text-anchor': 'middle', fill: '#00ffb9', 'font-size': '11', 'font-weight': '700' }, 'CEMS / XLSX'),
      h('text', { x: '155', y: '342', 'text-anchor': 'middle', fill: '#ccccd4', 'font-size': '11' }, 'Scope 1 & 2 源端'),
      /* 右节点：EU CBAM / Buyer Verify */
      h('polygon', { points: '475,228 530,256 475,284 420,256', fill: '#23233c', stroke: '#00ffb9', 'stroke-width': '1.2' }),
      h('polygon', { points: '420,256 475,284 475,320 420,292', fill: '#111138', stroke: 'rgba(0,255,185,0.45)', 'stroke-width': '1' }),
      h('polygon', { points: '530,256 475,284 475,320 530,292', fill: '#1a2748', stroke: 'rgba(0,255,185,0.45)', 'stroke-width': '1' }),
      h('text', { x: '475', y: '260', 'text-anchor': 'middle', fill: '#00ffb9', 'font-size': '11', 'font-weight': '700' }, 'EU CBAM XML'),
      h('text', { x: '475', y: '342', 'text-anchor': 'middle', fill: '#ccccd4', 'font-size': '11' }, '英文免登录验真'),
      /* 中心文字 */
      h('text', { x: '315', y: '194', 'text-anchor': 'middle', fill: '#000028', 'font-size': '12', 'font-weight': '800' }, 'SM2 + SM3'),
      h('text', { x: '315', y: '210', 'text-anchor': 'middle', fill: '#000028', 'font-size': '10', 'font-weight': '700' }, 'Bulletproofs v2'),
      /* 底部极简悬浮实时遥测指标（无边框方框） */
      h('line', { x1: '95', y1: '418', x2: '535', y2: '418', stroke: 'rgba(255,255,255,0.14)', 'stroke-width': '1' }),
      h('text', { x: '110', y: '442', fill: '#00ffb9', 'font-size': '16', 'font-weight': '700', 'font-family': 'Consolas, monospace' }, `#${chainHeight}`),
      h('text', { x: '110', y: '458', fill: '#ccccd4', 'font-size': '11' }, '权威链高度'),
      h('text', { x: '265', y: '442', fill: '#00ffb9', 'font-size': '16', 'font-weight': '700', 'font-family': 'Consolas, monospace' }, String(txCount)),
      h('text', { x: '265', y: '458', fill: '#ccccd4', 'font-size': '11' }, '可信存证笔数'),
      h('text', { x: '420', y: '442', fill: '#00ffb9', 'font-size': '16', 'font-weight': '700', 'font-family': 'Consolas, monospace' }, '0.5306'),
      h('text', { x: '420', y: '458', fill: '#ccccd4', 'font-size': '11' }, 'MEE 2025-47 因子'),
    ]);
  }

  /** 案例卡顶部 16:9 工业可视化 SVG 封面 */
  function renderCaseCover(accent, tag) {
    return h('svg', { viewBox: '0 0 320 180', class: 'xcel-card-cover' }, [
      h('rect', { width: '320', height: '180', fill: '#111138' }),
      h('path', { d: 'M0 140 L80 112 L150 124 L235 66 L320 82 L320 180 L0 180 Z', fill: accent, opacity: '0.14' }),
      h('path', { d: 'M0 140 L80 112 L150 124 L235 66 L320 82', fill: 'none', stroke: accent, 'stroke-width': '2' }),
      h('line', { x1: '0', y1: '45', x2: '320', y2: '45', stroke: 'rgba(255,255,255,0.06)' }),
      h('line', { x1: '0', y1: '90', x2: '320', y2: '90', stroke: 'rgba(255,255,255,0.06)' }),
      h('line', { x1: '0', y1: '135', x2: '320', y2: '135', stroke: 'rgba(255,255,255,0.06)' }),
      h('circle', { cx: '235', cy: '66', r: '5', fill: accent }),
      h('text', { x: '16', y: '28', fill: accent, 'font-size': '11', 'font-weight': '700', 'font-family': 'Consolas, monospace' }, tag),
    ]);
  }

  const BrandPage = defineComponent({
    name: 'brand-page',
    props: { autoAuth: Boolean },
    setup() {
      const activeRail = ref('sec-overview');
      const activeDetailTab = ref('sec-intro');
      const fav = ref(false);
      const selectedSkuId = ref('cbam');
      const buyQty = ref(1);
      const faqOpen = ref(0);
      const dash = ref(null);
      const chain = ref(null);
      let observer = null;

      /* 免登录 B2B 留资抽屉与案例详情弹窗 */
      const leadOpen = ref(false);
      const leadBusy = ref(false);
      const leadReceipt = ref(null);
      const leadErr = ref('');
      const leadForm = Vue.reactive({
        mode: 'PURCHASE',
        companyName: '',
        contactName: '',
        phone: '',
        email: '',
        industry: '钢铁冶炼',
        note: '',
        captchaA: 3,
        captchaB: 5,
        captchaAnswer: '',
        website: '',
      });
      function refreshLeadCaptcha() {
        leadForm.captchaA = Math.floor(Math.random() * 8) + 2;
        leadForm.captchaB = Math.floor(Math.random() * 8) + 1;
        leadForm.captchaAnswer = '';
        leadForm.website = '';
      }
      const activeCase = ref(null);

      /* Top 1: 30 秒欧盟 CBAM 税负试算钩子（免登录、零留资即时出数） */
      const CBAM_HOOK_SECTORS = [
        { key: 'steel', label: '钢铁（CN 7208 热轧钢卷）', euBench: 1.370, defaultSee: 1.98, defaultActual: 1.48 },
        { key: 'aluminum', label: '原铝（CN 7601 未锻轧铝）', euBench: 1.464, defaultSee: 6.70, defaultActual: 4.95 },
        { key: 'cement', label: '水泥（CN 2523 熟料）', euBench: 0.766, defaultSee: 0.88, defaultActual: 0.68 },
        { key: 'fertilizer', label: '化肥（CN 3102 尿素）', euBench: 1.619, defaultSee: 2.35, defaultActual: 1.72 },
        { key: 'hydrogen', label: '工业氢（CN 2804）', euBench: 6.840, defaultSee: 10.40, defaultActual: 7.20 },
      ];
      const cbamHook = Vue.reactive({
        sector: 'steel',
        exportTon: 10000,
        actualSee: 1.48,
        euaPriceEur: 75,
      });
      const cbamHookCalc = computed(() => {
        const s = CBAM_HOOK_SECTORS.find((x) => x.key === cbamHook.sector) || CBAM_HOOK_SECTORS[0];
        const qty = Math.max(0, Number(cbamHook.exportTon) || 0);
        const actual = Math.max(0, Number(cbamHook.actualSee) || 0);
        const eua = Math.max(1, Number(cbamHook.euaPriceEur) || 75);
        /* 2026 EU CBAM 正式征收首年：免费配额保留 97.5%（CBAM 系数 0.975），默认值惩罚加成 +10%（化肥 +1%） */
        const markup = s.key === 'fertilizer' ? 1.01 : 1.10;
        const cbamFactor2026 = 0.975;
        const freeAllocPerTon = s.euBench * cbamFactor2026;
        const punitiveSee = s.defaultSee * markup;
        const payableDefault = Math.max(0, punitiveSee - freeAllocPerTon) * qty;
        const payableActual = Math.max(0, actual - freeAllocPerTon) * qty;
        const taxDefaultEur = payableDefault * eua;
        const taxActualEur = payableActual * eua;
        const savingEur = Math.max(0, taxDefaultEur - taxActualEur);
        const savingCny = savingEur * 7.85;
        return {
          sectorLabel: s.label,
          punitiveSee,
          taxDefaultEur,
          taxActualEur,
          savingEur,
          savingCny,
          markupPct: Math.round((markup - 1) * 100),
          summaryText: `${s.label} · 年出口 ${qty.toLocaleString('zh-CN')} t · 预估实测 ${actual.toFixed(2)} tCO₂e/t · 2026 预估直省 €${Math.round(savingEur).toLocaleString('zh-CN')}（约 ¥${Math.round(savingCny).toLocaleString('zh-CN')}）`,
        };
      });
      function onHookSectorChange(key) {
        cbamHook.sector = key;
        const s = CBAM_HOOK_SECTORS.find((x) => x.key === key);
        if (s) cbamHook.actualSee = s.defaultActual;
      }
      function openTrialWithCbamHook() {
        leadForm.note = `[30秒CBAM试算带入] ${cbamHookCalc.value.summaryText}`;
        openLeadDrawer('TRIAL_MODE_A', 'mode-a');
      }

      const selectedSku = computed(() => SKU_CHIPS.find((x) => x.id === selectedSkuId.value) || SKU_CHIPS[1]);
      const estimatedTotalText = computed(() => {
        const sku = selectedSku.value;
        const q = Math.max(1, Number(buyQty.value) || 1);
        if (!sku.unitPrice) return '¥0（14 天免费脱敏试跑 · 含核查老师联席听评）';
        const total = sku.unitPrice * q;
        return `¥${total.toLocaleString('zh-CN')} / ${sku.unitLabel}（单价 ¥${sku.unitPrice.toLocaleString('zh-CN')} × ${q}）`;
      });

      function openLeadDrawer(mode, skuId) {
        if (skuId) selectedSkuId.value = skuId;
        leadForm.mode = mode || 'PURCHASE';
        leadErr.value = '';
        leadReceipt.value = null;
        refreshLeadCaptcha();
        leadOpen.value = true;
      }

      async function submitLead() {
        if (!leadForm.companyName.trim() || !leadForm.contactName.trim() || !leadForm.phone.trim()) {
          leadErr.value = '请填写企业名称、联系人姓名与联系电话';
          return;
        }
        if (!/^[0-9+\-\s()]{7,20}$/.test(leadForm.phone.trim())) {
          leadErr.value = '请输入有效的手机或座机号码（7–20 位数字）';
          return;
        }
        if (Number(leadForm.captchaAnswer) !== (leadForm.captchaA + leadForm.captchaB)) {
          leadErr.value = `人机校验计算错误，请重新计算 ${leadForm.captchaA} + ${leadForm.captchaB} 的结果`;
          refreshLeadCaptcha();
          return;
        }
        leadBusy.value = true; leadErr.value = '';
        try {
          const sku = selectedSku.value;
          const r = await App.API.request('POST', '/public/leads', {
            companyName: leadForm.companyName.trim(),
            contactName: leadForm.contactName.trim(),
            phone: leadForm.phone.trim(),
            email: leadForm.email.trim() || undefined,
            skuCode: sku.code,
            skuName: sku.label,
            quantity: Math.max(1, Number(buyQty.value) || 1),
            estimatedPriceText: estimatedTotalText.value,
            industry: leadForm.industry,
            note: leadForm.note.trim() || undefined,
            mode: leadForm.mode,
            captchaA: leadForm.captchaA,
            captchaB: leadForm.captchaB,
            captchaAnswer: Number(leadForm.captchaAnswer),
            website: leadForm.website || '',
          }, { noAuth: true });
          leadReceipt.value = r;
          App.notify.ok(`预约留资已提交，回执编号 ${r.leadId}`);
        } catch (e) {
          leadErr.value = (e && e.message) || '提交失败，请稍后重试';
        } finally {
          leadBusy.value = false;
        }
      }

      function downloadWhitepaper() {
        const md = [
          '# HANHAI | CarbonChain Hub V3.2 技术与欧盟合规白皮书（摘要）',
          '',
          '1. 零知识密码学引擎：SM2（GB/T 32918.5）+ SM3（GB/T 32905）+ Bulletproofs v2 IPA 对数级范围证明',
          '2. 欧盟 CBAM 合规校准：EU 2023/956 Annex II 边界（钢/铝/氢仅 Scope 1 禁绿电）、Art.9 有效已付碳价比例 paidQuotaShare、欧盟官方 XML/CSV/ZIP 核查证据包',
          '3. 国内核算基准：默认内置 MEE 2025-47（0.5306 tCO2/MWh），双版本因子锁定零漂移',
          '4. 核查与金融生态：ISO 14064-3 核查员 7 天只读沙箱（Verifier Sandbox）+ 核查员授权解盲陷门（Audit Trapdoor）+ Carbon-Credit-Oracle 绿色金融置信评级',
          '',
          `下载时间：${new Date().toISOString()}`,
        ].join('\n');
        const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'HANHAI-CarbonChainHub-V3.2-Whitepaper.md';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        App.notify.ok('已下载 V3.2 技术与合规白皮书摘要');
      }

      function jumpTo(id) {
        activeRail.value = id;
        if (['sec-intro', 'sec-scenes', 'sec-adv', 'sec-value'].includes(id)) activeDetailTab.value = id;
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

      function sharePage() {
        App.copyText(location.href);
        App.notify.ok('已复制当前 Offering 页面链接');
      }

      function openAiConsultant() {
        openLeadDrawer('DEMO');
      }

      function onEscClose(e) {
        if (e.key === 'Escape') {
          if (leadOpen.value) leadOpen.value = false;
          if (activeCase.value) activeCase.value = null;
        }
      }
      Vue.watch([leadOpen, activeCase], ([l, c]) => {
        document.body.style.overflow = (l || c) ? 'hidden' : '';
      });

      onMounted(async () => {
        window.addEventListener('keydown', onEscClose);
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
              if (en.isIntersecting) {
                activeRail.value = en.target.id;
                if (['sec-intro', 'sec-scenes', 'sec-adv', 'sec-value'].includes(en.target.id)) {
                  activeDetailTab.value = en.target.id;
                }
              }
            }
          }, { rootMargin: '-22% 0px -65% 0px' });
          RAIL_ITEMS.forEach((it) => {
            const el = document.getElementById(it.id);
            if (el) observer.observe(el);
          });
        }
      });

      onUnmounted(() => {
        if (observer) observer.disconnect();
        window.removeEventListener('keydown', onEscClose);
        document.body.style.overflow = '';
      });

      return () => {
        const k = (dash.value && dash.value.kpi) || {};
        const c = chain.value || App.Store.chain || {};
        const chainHeight = c.height !== undefined && Number(c.height) >= 0 ? String(c.height) : '—';
        const txCount = c.txCount !== undefined ? String(c.txCount) : (k.chainAnchors !== undefined ? String(k.chainAnchors) : '—');

        return h('div', { class: 'xcel-page' }, [
          /* ── Gap #4: 50px 无底边面包屑栏 ── */
          h('div', { class: 'xcel-crumb-bar' }, [
            h('div', { class: 'xcel-crumb' }, [
              h('span', {}, '产品与解决方案'),
              h('span', { class: 'sep' }, '>'),
              h('span', {}, '工业碳足迹'),
              h('span', { class: 'sep' }, '>'),
              h('b', {}, '碳链通 CarbonChain Hub'),
            ]),
            h('div', { class: 'xcel-crumb-acts' }, [
              h('button', {
                class: ['xcel-icon-btn', fav.value && 'is-fav'],
                title: fav.value ? '已收藏' : '收藏此方案',
                onClick: () => { fav.value = !fav.value; App.notify.ok(fav.value ? '已收藏方案' : '已取消收藏'); },
              }, fav.value ? '★' : '☆'),
              h('button', { class: 'xcel-icon-btn', title: '复制分享链接', onClick: sharePage }, '↗'),
            ]),
          ]),

          h('div', { class: 'xcel-container' }, [
            /* ── Gap #5: Hero 区块（左 770px + 右 630×472.5px 无边框 3D 等距主视觉） ── */
            h('section', { class: 'xcel-hero', id: 'sec-overview' }, [
              h('div', { class: 'xcel-hero-left' }, [
                h('div', { class: 'xcel-hero-kicker' }, '瀚海工业数字碳足迹与出海可信合规全景服务'),
                h('h1', {}, '碳链通 CarbonChain Hub — 工业碳足迹与 ZK-DPP 可信生态解决方案'),
                h('p', { class: 'xcel-hero-tagline' }, '零知识密码学与计量级 MRV，加速中国制造绿色出海'),
                h('p', { class: 'xcel-hero-desc' },
                  '集成多 Sheet 工业脏表原生导入、MEE 2025-47（0.5306）双版本电网因子、产线级 EU CBAM 官方模板导出及国密 SM2 + Bulletproofs v2 IPA + SM3 零知识数字产品碳护照。商业机密不出厂，14 天跑通对欧出口可信合规闭环。'),
                /* 单行横向 4 按钮（45.6px × 4，18px/28px，0px 直角） */
                h('div', { class: 'xcel-hero-ctas' }, [
                  h('button', { class: 'xcel-hero-btn primary', onClick: enterWorkspace }, '进入工作台'),
                  h('button', { class: 'xcel-hero-btn outline', onClick: () => openLeadDrawer('TRIAL_MODE_A', 'mode-a') }, '申请免费试用'),
                  h('button', { class: 'xcel-hero-btn outline', onClick: () => App.go('/zk/dpp/en') }, '英文 ZK-DPP 验真'),
                  h('button', { class: 'xcel-hero-btn outline', onClick: () => openLeadDrawer('DEMO') }, '联系我们'),
                ]),
              ]),
              h('div', { class: 'xcel-hero-visual' }, [renderHeroSvg(chainHeight, txCount)]),
            ]),

            /* ── Top 1: 30 秒欧盟 CBAM 税负试算钩子（免登录、不强制留手机号即时出数） ── */
            h('section', { style: 'background:#141436;border:1px solid #262648;border-left:4px solid #00af8e;padding:24px 28px;margin-top:36px' }, [
              h('div', { class: 'flex between wrap gap-12', style: 'align-items:center;margin-bottom:16px' }, [
                h('div', {}, [
                  h('div', { style: 'font-family:var(--mono);font-size:12px;color:#00ffb9;letter-spacing:.06em' }, 'FREE 30-SECOND EU CBAM SELF-ASSESSMENT · NO LOGIN REQUIRED'),
                  h('h2', { style: 'margin:4px 0 0;font-size:22px;color:#ffffff' }, '30 秒欧盟 CBAM 税负试算（2026 正式征收首年）'),
                ]),
                h('span', { style: 'font-size:12px;color:#ccccd4' }, '依据 EU 2023/956 2026 基准（97.5% 免费配额）与 +10% 默认值惩罚加成'),
              ]),
              h('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;align-items:end;margin-bottom:18px' }, [
                h('div', {}, [
                  h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '出口行业与 CN 编码'),
                  h('select', {
                    class: 'input',
                    value: cbamHook.sector,
                    onChange: (e) => onHookSectorChange(e.target.value),
                  }, CBAM_HOOK_SECTORS.map((s) => h('option', { value: s.key }, s.label))),
                ]),
                h('div', {}, [
                  h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '年对欧出口吨数（t）'),
                  h('input', {
                    class: 'input', type: 'number', min: '0', step: '100', value: cbamHook.exportTon,
                    onInput: (e) => { cbamHook.exportTon = e.target.value; },
                  }),
                ]),
                h('div', {}, [
                  h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '企业预估实测碳强度（tCO₂e/t）'),
                  h('input', {
                    class: 'input', type: 'number', min: '0', step: '0.01', value: cbamHook.actualSee,
                    onInput: (e) => { cbamHook.actualSee = e.target.value; },
                  }),
                ]),
                h('div', {}, [
                  h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, 'EUA 碳价参考（EUR/t）'),
                  h('input', {
                    class: 'input', type: 'number', min: '1', step: '1', value: cbamHook.euaPriceEur,
                    onInput: (e) => { cbamHook.euaPriceEur = e.target.value; },
                  }),
                ]),
              ]),
              h('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;background:#0d0d33;border:1px solid #262648;padding:16px 18px;margin-bottom:14px' }, [
                h('div', {}, [
                  h('div', { class: 'tiny dim' }, `欧盟默认值惩罚税负（+${cbamHookCalc.value.markupPct}% 加成后 ${cbamHookCalc.value.punitiveSee.toFixed(2)} tCO₂e/t）`),
                  h('div', { style: 'font-family:var(--mono);font-size:22px;font-weight:700;color:#fda4af;margin-top:4px' },
                    `€${Math.round(cbamHookCalc.value.taxDefaultEur).toLocaleString('zh-CN')}`),
                ]),
                h('div', {}, [
                  h('div', { class: 'tiny dim' }, '企业实测举证预估税负'),
                  h('div', { style: 'font-family:var(--mono);font-size:22px;font-weight:700;color:#00cccc;margin-top:4px' },
                    `€${Math.round(cbamHookCalc.value.taxActualEur).toLocaleString('zh-CN')}`),
                ]),
                h('div', {}, [
                  h('div', { class: 'tiny dim' }, '2026 年度预估直省欧元差额'),
                  h('div', { style: 'font-family:var(--mono);font-size:24px;font-weight:800;color:#00ffb9;margin-top:4px' },
                    `€${Math.round(cbamHookCalc.value.savingEur).toLocaleString('zh-CN')}（约 ¥${Math.round(cbamHookCalc.value.savingCny).toLocaleString('zh-CN')}）`),
                ]),
              ]),
              h('div', { class: 'flex between wrap gap-12', style: 'align-items:center' }, [
                h('span', { style: 'font-size:12px;color:#ccccd4' }, '免责声明：以上为企业自查估算，不替代 ISO 14065 独立核查与欧盟法定清关核定。'),
                h('button', { class: 'xcel-hero-btn primary', style: 'height:40px;font-size:14px;padding:0 20px', onClick: openTrialWithCbamHook },
                  '带本次试算参数预约 0 元模式 A 试跑 →'),
              ]),
            ]),

            /* ── Gap #5 下半部分：概览下方独立 border-y 主题 / 行业胶囊区 ── */
            h('section', { class: 'xcel-taxonomy', 'aria-label': '适用主题与行业' }, [
              h('div', { class: 'xcel-tax-row' }, [
                h('span', { class: 'xcel-tax-lbl' }, '主题'),
                h('div', { class: 'xcel-tax-chips' }, TOPICS.map((t) => h('span', { class: 'xcel-tax-chip' }, t))),
              ]),
              h('div', { class: 'xcel-tax-row' }, [
                h('span', { class: 'xcel-tax-lbl' }, '行业'),
                h('div', { class: 'xcel-tax-chips' }, INDUSTRIES.map((t) => h('span', { class: 'xcel-tax-chip' }, t))),
              ]),
            ]),

            /* ── Gap #2 & #6: 双栏内容区（1260px 主列 + 45px gap + 135px 右侧吸顶目录轨） ── */
            h('div', { class: 'xcel-body-grid' }, [
              h('div', { class: 'xcel-main-col', id: 'sec-offering' }, [
                /* ── Gap #7: 1260×60px 均分 4-Tab 吸顶横条 ── */
                h('div', { class: 'xcel-sticky-tabs', role: 'tablist' }, [
                  ['sec-intro', '产品介绍'],
                  ['sec-scenes', '应用场景'],
                  ['sec-adv', '产品优势'],
                  ['sec-value', '价值'],
                ].map(([id, lbl]) => h('button', {
                  class: ['xcel-sticky-tab', activeDetailTab.value === id && 'on'],
                  role: 'tab',
                  onClick: () => jumpTo(id),
                }, lbl))),

                /* ① 产品介绍：全生命周期架构图 + 3 档服务包对比矩阵 */
                h('section', { class: 'xcel-sec', id: 'sec-intro' }, [
                  h('h2', { class: 'xcel-sec-title' }, '产品介绍 · 全生命周期碳足迹与零知识可信闭环'),
                  h('p', { class: 'xcel-sub-p' },
                    '碳链通将工业现场计量与国际合规标准统一到同一套权威账本之上：源端采集 CEMS 烟气与多 Sheet 能耗台账 → 引擎按 MEE 2025-47 与 EU 2023/956 Annex II 边界正向核算 → 国密零知识证明签发 ZK-DPP 护照 → 一键导出欧盟官方 XML/CSV/ZIP 核查证据包。'),
                  /* Scope 1/2/3 + ZK-DPP 生命周期架构图 */
                  h('div', { style: 'background:#141436;border:1px solid #262648;padding:20px' }, [
                    h('svg', { viewBox: '0 0 1160 156', style: 'width:100%;height:auto;display:block' }, [
                      ...[
                        { x: 10, t: '01 · 工业源端采集', s: 'CEMS HJ 212 / .xlsx 脏表清洗 / FILE_ANCHOR', c: '#23233c', b: '#00cccc' },
                        { x: 300, t: '02 · 计量级 MRV 核算', s: 'MEE 2025-47 (0.5306) / GUM + MC 不确定度', c: '#23233c', b: '#00cccc' },
                        { x: 590, t: '03 · 零知识隐私举证', s: 'SM2 Pedersen + Bulletproofs v2 IPA (SM3)', c: '#00af8e', b: '#00ffb9', dark: true },
                        { x: 880, t: '04 · 全球合规交付', s: 'EU CBAM XML/ZIP / 英文 H5 验真 / 核查沙箱', c: '#23233c', b: '#00ffb9' },
                      ].map((n, idx) => h('g', {}, [
                        h('rect', { x: n.x, y: 24, width: 264, height: 104, fill: n.c, stroke: n.b, 'stroke-width': 1.4 }),
                        h('text', { x: n.x + 18, y: 64, fill: n.dark ? '#000028' : '#ffffff', 'font-size': 16, 'font-weight': 700 }, n.t),
                        h('text', { x: n.x + 18, y: 94, fill: n.dark ? '#000028' : '#ccccd4', 'font-size': 12 }, n.s),
                        idx < 3 ? h('path', { d: `M${n.x + 266} 76 L${n.x + 296} 76`, stroke: '#00ffb9', 'stroke-width': 2, 'marker-end': 'none' }) : null,
                      ])),
                    ]),
                  ]),
                  /* 3 档服务包对比矩阵 */
                  h('table', { class: 'xcel-matrix-tbl' }, [
                    h('thead', {}, [h('tr', {}, [
                      h('th', { style: 'width:46%' }, '核心能力与合规交付项'),
                      h('th', { style: 'text-align:center' }, 'HH-Edge-Private'),
                      h('th', { style: 'text-align:center;color:#00ffb9' }, 'HH-CBAM-Passport'),
                      h('th', { style: 'text-align:center' }, 'Hanhai-Trust-SDK'),
                    ])]),
                    h('tbody', {}, COMPARE_ROWS.map((row) => h('tr', {}, [
                      h('td', {}, row[0]),
                      h('td', { class: 'ok' }, row[1]),
                      h('td', { class: 'ok' }, row[2]),
                      h('td', { class: 'ok' }, row[3]),
                    ]))),
                  ]),
                ]),

                /* ② 应用场景 */
                h('section', { class: 'xcel-sec', id: 'sec-scenes' }, [
                  h('h2', { class: 'xcel-sec-title' }, '应用场景'),
                  h('div', { class: 'xcel-value-grid' }, SCENES.map((sc) => h('div', {
                    style: 'background:#23233c;border:1px solid hsla(0,0%,100%,.12);padding:24px',
                  }, [
                    h('div', { style: 'font-family:var(--mono);font-size:12px;color:#00ffb9;margin-bottom:8px' }, sc.tag),
                    h('h3', { style: 'margin:0 0 10px;font-size:20px;line-height:28px;color:#ffffff' }, sc.title),
                    h('p', { style: 'margin:0;font-size:14px;line-height:22px;color:rgba(255,255,255,.78)' }, sc.desc),
                  ]))),
                ]),

                /* ③ 产品优势（3×2 工业优势网格 + 常见问题） */
                h('section', { class: 'xcel-sec', id: 'sec-adv' }, [
                  h('h2', { class: 'xcel-sec-title' }, '产品优势'),
                  h('div', { class: 'xcel-adv-grid' }, ADVANTAGES.map((a) => h('div', { class: 'xcel-adv-card' }, [
                    h('div', { class: 'xcel-adv-ico' }, a.code),
                    h('h4', {}, a.title),
                    h('p', {}, a.desc),
                  ]))),
                  h('h3', { style: 'margin:40px 0 16px;font-size:18px;color:#ccccd4' }, '常见问题'),
                  h('div', { style: 'display:flex;flex-direction:column;gap:8px' }, FAQS.map((f, i) => h('div', {
                    style: 'background:#141436;border:1px solid #262648',
                  }, [
                    h('button', {
                      style: 'width:100%;text-align:left;background:transparent;border:0;padding:14px 18px;color:#ffffff;font-size:15px;font-weight:600;cursor:pointer;display:flex;justify-content:space-between;align-items:center',
                      onClick: () => { faqOpen.value = faqOpen.value === i ? -1 : i; },
                    }, [h('span', {}, f.q), h('span', { style: 'color:#00cccc;font-family:var(--mono)' }, faqOpen.value === i ? '−' : '+')]),
                    faqOpen.value === i ? h('div', {
                      style: 'padding:12px 18px 16px;border-top:1px solid #262648;font-size:14px;line-height:22px;color:rgba(255,255,255,.78)',
                    }, f.a) : null,
                  ]))),
                ]),

                /* ④ Gap #8: 价值双栏（两个独立 #00af8e 石油青卡片：获益 | 特点） */
                h('section', { class: 'xcel-sec', id: 'sec-value' }, [
                  h('h2', { class: 'xcel-sec-title' }, '价值'),
                  h('div', { class: 'xcel-value-grid' }, [
                    h('div', { class: 'xcel-value-card' }, [
                      h('h3', {}, '获益'),
                      h('ul', {}, [
                        h('li', {}, '直降 30%–45% 欧盟 CBAM 碳税支出：以产线实测 SEE 替代欧盟默认值 +10%/+20%/+30% 阶梯惩罚。'),
                        h('li', {}, '100% 保护工厂商业机密：向欧盟买方出具零知识达标证明，绝不暴露配料、能耗与工艺单耗。'),
                        h('li', {}, '核查人天压缩 60%：7 天只读 Verifier Sandbox + XSD 预检卷宗，提前排除 5% 实质性偏差。'),
                        h('li', {}, '零风险试用承诺：2.8 万 PoC 180 天内转年单全额抵扣，不续约 7 日内出具原始数据销毁证明。'),
                      ]),
                    ]),
                    h('div', { class: 'xcel-value-card' }, [
                      h('h3', {}, '特点'),
                      h('ul', {}, [
                        h('li', {}, '全链路纯国密零知识引擎：SM2 曲线 + SM3 杂凑 + Bulletproofs v2 IPA 对数级范围证明，拦截有限域负数抵消漏洞。'),
                        h('li', {}, '欧盟合规边界硬编码：强制校验 EU 2023/956 Annex II（钢/铝/氢禁绿电抵扣）与 Art.9 有效已付碳价比例（paidQuotaShare）。'),
                        h('li', {}, '双版本电网因子零漂移：存量批次锁定历史口径，新建批次默认启用 MEE 2025-47（0.5306 tCO₂/MWh）。'),
                        h('li', {}, '双态全覆盖：支持单机内网 Docker 私有化交付与供应商零安装纯浏览器离线算碳器。'),
                      ]),
                    ]),
                  ]),
                ]),

                /* ── Gap #9: 购买与试用（西门子同款横向矩形 SKU 芯片选配器） ── */
                h('section', { class: 'xcel-sec', id: 'sec-sku' }, [
                  h('h2', { class: 'xcel-sec-title' }, '商品购买'),
                  h('div', { class: 'xcel-buy-box' }, [
                    h('div', { class: 'xcel-buy-row' }, [
                      h('div', { class: 'xcel-buy-lbl' }, '版本'),
                      h('div', { class: 'xcel-sku-chips' }, SKU_CHIPS.map((sk) => h('button', {
                        class: ['xcel-sku-chip', selectedSkuId.value === sk.id && 'is-on'],
                        onClick: () => { selectedSkuId.value = sk.id; },
                      }, sk.label))),
                    ]),
                    h('div', { class: 'xcel-buy-row', style: 'align-items:center' }, [
                      h('div', { class: 'xcel-buy-lbl' }, '购买数量（套/产线）'),
                      h('div', { class: 'xcel-stepper' }, [
                        h('button', { onClick: () => { if (buyQty.value > 1) buyQty.value--; }, 'aria-label': '减少数量' }, '−'),
                        h('span', {}, String(buyQty.value)),
                        h('button', { onClick: () => { buyQty.value++; }, 'aria-label': '增加数量' }, '+'),
                      ]),
                    ]),
                    h('div', { class: 'xcel-buy-foot' }, [
                      h('div', { class: 'xcel-buy-summary' }, [
                        h('div', {}, [
                          h('span', { style: 'color:#ccccd4' }, `已选：${selectedSku.value.label} × ${buyQty.value}　|　实时总价：`),
                          h('b', { style: 'color:#00ffb9;font-family:var(--mono);font-size:18px' }, estimatedTotalText.value),
                          h('button', { class: 'xcel-buy-link', onClick: enterWorkspace }, '登录查看企业协议价'),
                        ]),
                        h('div', { style: 'color:rgba(255,255,255,.72);margin-top:4px' }, selectedSku.value.note),
                      ]),
                      h('div', { class: 'xcel-buy-ctas' }, [
                        h('button', {
                          class: 'xcel-buy-cta primary',
                          onClick: () => openLeadDrawer('PURCHASE', selectedSku.value.id),
                        }, '立即购买/预约'),
                        h('button', {
                          class: 'xcel-buy-cta outline',
                          onClick: () => openLeadDrawer('TRIAL_MODE_A', 'mode-a'),
                        }, '申请 0 元试跑'),
                      ]),
                    ]),
                  ]),
                ]),

                /* ── Gap #10A: 客户案例（4 列 297px 卡片网格 + 16:9 封面 + 底部 #00cccc 动作栏） ── */
                h('section', { class: 'xcel-sec', id: 'sec-cases' }, [
                  h('h2', { class: 'xcel-sec-title' }, '客户案例'),
                  h('div', { class: 'xcel-grid-4' }, CASES.map((cs) => h('article', { class: 'xcel-card-4' }, [
                    renderCaseCover(cs.accent, cs.tag),
                    h('div', { class: 'xcel-card-body' }, [
                      h('h3', { class: 'xcel-card-title' }, cs.title),
                      h('p', { class: 'xcel-card-desc' }, cs.desc),
                      h('div', { class: 'xcel-card-act' }, [
                        h('button', { title: '查看案例详情（免登录）', onClick: () => { activeCase.value = cs; } }, '→'),
                        h('div', { style: 'display:flex;gap:14px' }, [
                          h('button', { title: '收藏', onClick: () => App.notify.ok('已收藏案例') }, '☆'),
                          h('button', { title: '复制链接', onClick: sharePage }, '↗'),
                        ]),
                      ]),
                    ]),
                  ]))),
                ]),

                /* ── Gap #10B: 生态伙伴与白皮书（4 列 #07183c + 186px 纯白徽标区） ── */
                h('section', { class: 'xcel-sec', id: 'sec-partners' }, [
                  h('h2', { class: 'xcel-sec-title' }, '生态伙伴与合规白皮书'),
                  h('div', { class: 'xcel-grid-4' }, PARTNERS.map((pt) => h('article', { class: 'xcel-partner-card' }, [
                    h('div', { class: 'xcel-partner-logo' }, [
                      h('div', { style: 'font-family:var(--mono);font-size:22px;font-weight:900;letter-spacing:.06em;color:#000028' }, pt.code),
                      h('div', { style: 'width:36px;height:3px;background:#00af8e;margin:10px 0' }),
                      h('div', { style: 'font-size:12px;font-weight:700;color:#475569' }, pt.sub),
                    ]),
                    h('div', { class: 'xcel-partner-body' }, [
                      h('h3', { class: 'xcel-card-title', style: 'font-size:18px;margin-bottom:6px' }, pt.name),
                      h('p', { class: 'xcel-card-desc', style: 'margin-bottom:10px' }, pt.desc),
                      pt.code === 'WHITEPAPER'
                        ? h('button', { class: 'btn sm primary', onClick: downloadWhitepaper }, '下载白皮书摘要 (.md)')
                        : (pt.code === 'ISO 14065'
                          ? h('button', { class: 'btn sm', onClick: () => App.go('/verifier-sandbox') }, '进入核查沙箱 ↗')
                          : null),
                    ]),
                  ]))),
                ]),

                /* ── V3.7 核查机构生态合作 & 2.8 万 CBAM 极速 PoC 10 日交付 SLA ── */
                h('section', { class: 'xcel-sec', id: 'sec-eco-sla' }, [
                  h('h2', { class: 'xcel-sec-title' }, '核查机构生态合作 & 2.8 万 CBAM 极速 PoC 交付模式'),
                  h('div', { class: 'xcel-value-grid' }, [
                    /* 左侧：CNAS 第三方核查机构渠道共生 */
                    h('div', { style: 'background:#23233c;border:1px solid hsla(0,0%,100%,.16);border-top:3px solid #00cccc;padding:24px;display:flex;flex-direction:column;justify-content:space-between;gap:14px' }, [
                      h('div', {}, [
                        h('div', { style: 'font-family:var(--mono);font-size:12px;color:#00ffb9;letter-spacing:.06em;margin-bottom:6px' }, 'CNAS / ISO 14065 ECOSYSTEM CO-OPERATION'),
                        h('h3', { style: 'margin:0 0 12px;font-size:21px;line-height:30px;color:#ffffff' }, 'CNAS 第三方核查机构渠道共生'),
                        h('ul', { style: 'margin:0;padding-left:18px;display:flex;flex-direction:column;gap:10px;font-size:14.5px;line-height:23px;color:rgba(255,255,255,.84)' }, [
                          h('li', {}, '免登录 VSB- 只读核查沙盒永久免费开放：持牌核查员无需注册账号，凭 7 天访问码直接审阅 5% 实质性阈值、分源底稿与不确定度快照。'),
                          h('li', {}, '严格 ISO 14065 独立性防火墙：零商业返佣导流、核查员浏览器本地自生 SM2 密钥对独立认领（私钥永不上传），CAR 发现项仅核查员可销项，严禁企业自关。'),
                          h('li', {}, '联合防篡改二维码核查报告：导出 CAR 闭环核查底稿（JSON）与带标准 ISO/IEC 18004 QR 码的英文背书简报，支持全球买家扫码独立复核。'),
                        ]),
                      ]),
                      h('div', { class: 'flex gap-12 wrap' }, [
                        h('button', { class: 'xcel-hero-btn outline', style: 'height:40px;font-size:14px;padding:0 18px', onClick: () => App.go('/verifier-sandbox') }, '体验免登录核查沙箱 →'),
                      ]),
                    ]),

                    /* 右侧：2.8 万 CBAM 省税预检 PoC 10 日标准交付 SLA */
                    h('div', { style: 'background:#00af8e;color:#000028;padding:24px;display:flex;flex-direction:column;justify-content:space-between;gap:14px' }, [
                      h('div', {}, [
                        h('div', { style: 'font-family:var(--mono);font-size:12px;font-weight:700;color:#000028;letter-spacing:.06em;margin-bottom:6px' }, 'STANDARD 10-DAY POC SLA · 100% ANNUAL DEDUCTION'),
                        h('h3', { style: 'margin:0 0 12px;font-size:21px;line-height:30px;color:#000028;font-weight:800' }, '2.8 万 CBAM 省税预检 PoC · 10 日标准交付 SLA'),
                        h('ul', { style: 'margin:0;padding-left:18px;display:flex;flex-direction:column;gap:10px;font-size:14.5px;line-height:23px;color:#000028' }, [
                          h('li', {}, [h('b', {}, 'T+1（数据接入）：'), '导入用友/金蝶/SAP 多 Sheet .xlsx 脏表或向供应商分发零安装离线算碳器，自动完成异常离群标红与原件 SHA-256 锚定。']),
                          h('li', {}, [h('b', {}, 'T+5（合规体检与省税测算）：'), '完成 31 项 EU 2023/1773 TAXUD 结构预检、Annex II 边界校准与欧盟默认值 vs 实测值省税对比 [测算示例，不替代法定核查]。']),
                          h('li', {}, [h('b', {}, 'T+10（全套交付物出件）：'), '交付欧盟官方 XML/ZIP 证据包 + WBCSD PACT v2.1 JSON + W3C VC 2.0 英文碳护照 + 银行绿色金融预言机评级；180 天内转年单 2.8 万 100% 全额抵扣。']),
                        ]),
                      ]),
                      h('div', { class: 'flex gap-12 wrap' }, [
                        h('button', {
                          class: 'xcel-hero-btn',
                          style: 'height:40px;font-size:14px;padding:0 18px;background:#000028;color:#00ffb9;border:1px solid #000028',
                          onClick: () => openLeadDrawer('PURCHASE', 'cbam'),
                        }, '预约 10 日 PoC 标准交付 →'),
                      ]),
                    ]),
                  ]),
                ]),

                /* ── 底部独立「需要更多信息？」联系我们横幅 ── */
                h('section', { class: 'xcel-sec', id: 'sec-contact', style: 'margin-bottom:0' }, [
                  h('div', { class: 'xcel-contact-banner' }, [
                    h('div', {}, [
                      h('h2', { style: 'margin:0 0 8px;font-size:24px;line-height:32px;color:#ffffff' }, '需要更多信息？'),
                      h('p', { style: 'margin:0;font-size:15px;color:rgba(255,255,255,.78)' },
                        '预约瀚海工业碳合规架构师 1 对 1 演示，或直接提交 1 份脱敏能耗台账启动 0 元模式 A 试跑。'),
                    ]),
                    h('div', { style: 'display:flex;gap:16px;flex-wrap:wrap' }, [
                      h('button', { class: 'xcel-hero-btn primary', onClick: () => openLeadDrawer('DEMO') }, '立即预约演示'),
                      h('a', { class: 'xcel-hero-btn outline', href: './tools/supplier-zk-offline.html', target: '_blank', rel: 'noopener' }, '下载离线算碳器'),
                    ]),
                  ]),
                ]),
              ]),

              /* ── Gap #6: 右侧吸顶目录锚点轨（135px，4px 轨道，无任何按钮） ── */
              h('aside', { class: 'xcel-rail', 'aria-label': '页面目录导航' }, RAIL_ITEMS.map((it) => h('button', {
                class: ['xcel-rail-btn', it.sub && 'is-sub', activeRail.value === it.id && 'active'],
                onClick: () => jumpTo(it.id),
              }, it.label))),
            ]),
          ]),

          /* ── Gap #11A: 右下角 3 个 48×48px 纯白圆形悬浮工具按钮组（FABs） ── */
          h('div', { class: 'xcel-fabs', 'aria-label': '快捷工具' }, [
            h('button', { class: 'xcel-fab', title: 'AI 合规咨询', 'aria-label': 'AI 合规咨询', onClick: openAiConsultant }, '💬'),
            h('button', { class: 'xcel-fab', title: '申请免费试用 / 留资预约', 'aria-label': '留资预约', onClick: () => openLeadDrawer('DEMO') }, '✉'),
            h('button', { class: 'xcel-fab', title: '返回顶部', 'aria-label': '返回顶部', onClick: () => window.scrollTo({ top: 0, behavior: 'smooth' }) }, '↑'),
          ]),

          /* ── 免登录 B2B 留资与预约抽屉（POST /api/public/leads） ── */
          leadOpen.value ? h('div', { class: 'xcel-modal-mask', onClick: () => { leadOpen.value = false; } }, [
            h('div', { class: 'xcel-lead-drawer', onClick: (e) => e.stopPropagation() }, [
              h('div', { class: 'flex between', style: 'align-items:center;border-bottom:1px solid #262648;padding-bottom:14px' }, [
                h('div', {}, [
                  h('div', { style: 'font-size:11px;color:#00ffb9;font-family:var(--mono)' }, 'HANHAI B2B CONSULTATION · NO LOGIN REQUIRED'),
                  h('h3', { style: 'margin:4px 0 0;font-size:20px;color:#ffffff' },
                    leadForm.mode === 'TRIAL_MODE_A' ? '申请 0 元模式 A 脱敏试跑' : (leadForm.mode === 'PURCHASE' ? '工业 SKU 采购与 PoC 预约' : '预约碳合规架构师演示')),
                ]),
                h('button', { class: 'btn sm ghost', onClick: () => { leadOpen.value = false; } }, '✕'),
              ]),
              h('div', { style: 'background:#141436;border:1px solid #262648;padding:12px 14px;font-size:13px' }, [
                h('div', { style: 'color:#ccccd4' }, `已选版本：${selectedSku.value.label} × ${buyQty.value}`),
                h('div', { style: 'color:#00ffb9;font-family:var(--mono);font-weight:700;margin-top:4px' }, estimatedTotalText.value),
              ]),
              leadReceipt.value ? h('div', { style: 'background:#00af8e;color:#000028;padding:18px;display:flex;flex-direction:column;gap:8px' }, [
                h('b', { style: 'font-size:16px' }, '✓ 预约留资已成功登记！'),
                h('div', { style: 'font-family:var(--mono);font-size:15px;font-weight:800' }, `回执编号：${leadReceipt.value.leadId}`),
                h('div', { style: 'font-size:13px' }, '瀚海工业碳合规顾问将在 2 个工作小时内联系您签署 NDA 并开通试跑通道。'),
                h('button', { class: 'btn sm', style: 'background:#000028;color:#ffffff;align-self:flex-start;margin-top:6px', onClick: () => { leadOpen.value = false; } }, '完成并关闭'),
              ]) : h('div', { class: 'col gap-12' }, [
                h('div', {}, [
                  h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '企业名称 *'),
                  h('input', { class: 'input', value: leadForm.companyName, placeholder: '如：某出口钢铁/铝业有限公司', onInput: (e) => { leadForm.companyName = e.target.value; } }),
                ]),
                h('div', { class: 'flex gap-10' }, [
                  h('div', { style: 'flex:1' }, [
                    h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '联系人 *'),
                    h('input', { class: 'input', value: leadForm.contactName, placeholder: '姓名/称呼', onInput: (e) => { leadForm.contactName = e.target.value; } }),
                  ]),
                  h('div', { style: 'flex:1' }, [
                    h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '联系电话 *'),
                    h('input', { class: 'input', value: leadForm.phone, placeholder: '手机或座机', onInput: (e) => { leadForm.phone = e.target.value; } }),
                  ]),
                ]),
                h('div', { class: 'flex gap-10' }, [
                  h('div', { style: 'flex:1' }, [
                    h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '企业邮箱（选填）'),
                    h('input', { class: 'input', value: leadForm.email, placeholder: 'name@company.com', onInput: (e) => { leadForm.email = e.target.value; } }),
                  ]),
                  h('div', { style: 'flex:1' }, [
                    h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '所属行业'),
                    h('select', { class: 'input', value: leadForm.industry, onChange: (e) => { leadForm.industry = e.target.value; } },
                      INDUSTRIES.map((x) => h('option', { value: x }, x))),
                  ]),
                ]),
                h('div', {}, [
                  h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' }, '补充需求（如出口欧盟品类/CN 编码/私有化要求）'),
                  h('textarea', { class: 'input', style: 'width:100%;height:78px', value: leadForm.note, onInput: (e) => { leadForm.note = e.target.value; } }),
                ]),
                /* 轻量算术人机校验 + 隐藏蜜罐字段防机器人灌水 */
                h('div', { style: 'display:flex;gap:10px;align-items:flex-end' }, [
                  h('div', { style: 'flex:1' }, [
                    h('label', { class: 'tiny dim', style: 'display:block;margin-bottom:4px' },
                      `人机安全校验：${leadForm.captchaA} + ${leadForm.captchaB} = ? *`),
                    h('input', {
                      class: 'input mono',
                      type: 'number',
                      placeholder: '请输入计算结果',
                      value: leadForm.captchaAnswer,
                      onInput: (e) => { leadForm.captchaAnswer = e.target.value; },
                    }),
                  ]),
                  h('button', { class: 'btn sm ghost', type: 'button', onClick: refreshLeadCaptcha }, '换一题'),
                  h('input', {
                    type: 'text',
                    tabindex: -1,
                    autocomplete: 'off',
                    'aria-hidden': 'true',
                    style: 'position:absolute;left:-9999px;width:1px;height:1px;opacity:0',
                    value: leadForm.website,
                    onInput: (e) => { leadForm.website = e.target.value; },
                  }),
                ]),
                leadErr.value ? h('div', { class: 'alertbar err' }, leadErr.value) : null,
                h('button', { class: 'xcel-hero-btn primary', style: 'width:100%', disabled: leadBusy.value, onClick: submitLead },
                  leadBusy.value ? '提交中…' : '提交预约并生成回执号'),
              ]),
            ]),
          ]) : null,

          /* ── 免登录案例详情弹窗 ── */
          activeCase.value ? h('div', { class: 'xcel-modal-mask is-center', onClick: () => { activeCase.value = null; } }, [
            h('div', { class: 'xcel-case-modal', onClick: (e) => e.stopPropagation() }, [
              h('div', { class: 'flex between mb-12', style: 'align-items:flex-start;gap:12px' }, [
                h('div', {}, [
                  h('div', { style: 'font-family:var(--mono);font-size:12px;color:#00ffb9' }, activeCase.value.tag),
                  h('h3', { style: 'margin:6px 0 0;font-size:22px;color:#ffffff' }, activeCase.value.title),
                ]),
                h('button', { class: 'btn sm ghost', onClick: () => { activeCase.value = null; } }, '✕'),
              ]),
              h('div', { style: 'background:#00af8e;color:#000028;padding:16px;margin-bottom:16px;display:flex;flex-direction:column;gap:6px;font-weight:700;font-size:14px' },
                (activeCase.value.metrics || []).map((m) => h('div', {}, '▪ ' + m))),
              h('p', { style: 'font-size:14.5px;line-height:1.78;color:rgba(255,255,255,.86);margin:0 0 20px' }, activeCase.value.detail),
              h('div', { class: 'flex gap-12 wrap' }, [
                h('button', {
                  class: 'xcel-hero-btn primary',
                  onClick: () => { const sk = activeCase.value.skuId; activeCase.value = null; openLeadDrawer('TRIAL_MODE_A', sk); },
                }, '预约同类方案 0 元试跑'),
                h('button', { class: 'xcel-hero-btn outline', onClick: () => { activeCase.value = null; } }, '关闭'),
              ]),
            ]),
          ]) : null,

          /* ── Gap #11B: Logo 置顶的 4 列 #000028 深蓝 Footer ── */
          h('footer', { class: 'xcel-footer' }, [
            h('div', { class: 'xcel-container' }, [
              h('div', { class: 'xcel-footer-logo-row' }, [
                h('img', { src: './img/logo-hanhai.svg', alt: 'HANHAI | CarbonChain Hub', style: 'height:36px;width:auto;display:block' }),
              ]),
              h('div', { class: 'xcel-footer-grid' }, [
                h('div', {}, [
                  h('h5', {}, '产品与解决方案'),
                  h('button', { onClick: () => jumpTo('sec-intro') }, '工业碳足迹 MRV 平台'),
                  h('button', { onClick: () => jumpTo('sec-sku') }, 'HH-Edge-Private 私有化版'),
                  h('button', { onClick: () => jumpTo('sec-sku') }, 'HH-CBAM-Passport 欧盟抢单版'),
                  h('button', { onClick: () => jumpTo('sec-sku') }, 'Hanhai-Trust-SDK OEM 授权'),
                ]),
                h('div', {}, [
                  h('h5', {}, '可信核验与工具'),
                  h('button', { onClick: () => App.go('/zk/dpp/en') }, '英文 ZK-DPP 欧盟买方核验页'),
                  h('a', { href: './tools/supplier-zk-offline.html', target: '_blank', rel: 'noopener' }, '供应商零安装离线算碳器 (HTML)'),
                  h('button', { onClick: () => App.go('/mrv/factor') }, '公开排放因子台账 (MEE 2025-47)'),
                  h('button', { onClick: () => App.go('/verify') }, '核查验证与密码学自检中心'),
                ]),
                h('div', {}, [
                  h('h5', {}, '公开数据与大屏'),
                  h('button', { onClick: () => App.go('/screen') }, '全国碳排放数据公示大屏'),
                  h('button', { onClick: () => App.go('/explorer') }, '权威联盟链浏览器'),
                  h('button', { onClick: () => App.go('/real') }, '国内公开真实数据层'),
                  h('button', { onClick: () => App.go('/notice') }, '平台通知与政策公告'),
                ]),
                h('div', {}, [
                  h('h5', {}, '法规参考与支持'),
                  h('a', { href: 'https://www.mee.gov.cn', target: '_blank', rel: 'noopener noreferrer' }, '生态环境部 (MEE 2025-47)'),
                  h('a', { href: 'https://taxation-customs.ec.europa.eu/carbon-border-adjustment-mechanism_en', target: '_blank', rel: 'noopener noreferrer' }, 'EU CBAM (Reg. 2023/956)'),
                  h('button', { onClick: enterWorkspace }, '登录 / 进入生产工作台'),
                  h('button', { onClick: () => jumpTo('sec-contact') }, '预约架构师与 0 元试跑'),
                ]),
              ]),
              h('div', { style: 'padding-top:20px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:12px;font-size:12px;color:rgba(255,255,255,.56)' }, [
                h('span', {}, `© ${new Date().getFullYear()} HANHAI · CarbonChain Hub. All rights reserved.`),
                h('span', {}, '工业碳足迹核算与零知识存证基础设施 · 正式清关与履约结论以法定持牌核查机构审定为准'),
              ]),
            ]),
          ]),
        ]);
      };
    },
  });

  App.BrandPage = BrandPage;
})();
