/* =====================================================================
   building3d.js —— 建筑级 3D 孪生渲染内核（v2 样板导入版）
   ---------------------------------------------------------------------
   与 plant3d.js（方块示意渲染器）的关系：
     · plant3d.js 按 services/plantGeometry.js 的实测 footprint 画"体块"，
       覆盖保定四家（尚无建筑立面细节）——仍是未建模企业的兜底渲染器；
     · 本文件渲染"建筑级模型"：立面构件级几何（幕墙分格/卸料门/雨棚/
       标识/勒脚/落水管/坡道/烟囱/冷却塔…），当前仅保定案例 A 一家，
       由 /plant3d/mine 返回体里的 buildingModel.url 指向
       /data/twin/mainhall.json（tools/model-mainhall.mjs 生成的同一份
       几何，与 GLB 导出同源）。
     · twin.js v4 按返回体自动选择渲染器：有 buildingModel → 本内核，
       否则回退 plant3d.js，两家口径都不掺假。

   数据口径（与 JSON meta/source 字段一致，页面逐构件展示）：
     measured   平面尺寸=卫星影像量测/程序化分割
     typical    高度=工程典型值（正射影像读不出）
     inferred   构造排布=工程通行做法推断
     simplified 简化表达（小型五金/整排光伏等，清单见样板文档 docs/03）

   交互：OrbitControls 近距（minDistance 2m）+ 预设机位 + WASD/QE 走行 +
         Raycaster 按构件拾取（onPick 回调交由页面渲染信息卡）。
   ===================================================================== */
(function (global) {
  'use strict';

  const SRC_LABEL = {
    measured: '影像量测',
    typical: '工程典型值',
    inferred: '构造推断',
    simplified: '简化表达',
  };

  /* 预设机位（名称与页面按钮一致；坐标随保定案例 A v2 布局） */
  const PRESETS = [
    { key: 'overview', name: '鸟瞰全景', pos: [220, 150, 230], tgt: [-8, 12, -20] },
    { key: 'entrance', name: '入口近景', pos: [128, 5.5, -6], tgt: [94, 7, 0] },
    { key: 'doors', name: '卸料门特写', pos: [117, 13.5, -27], tgt: [94, 12.5, -27] },
    { key: 'canopy', name: '雨棚仰视', pos: [106, 2.5, 0], tgt: [97, 14.5, -29] },
    { key: 'curtain', name: '幕墙近观', pos: [102, 4.5, -5], tgt: [94, 5.5, 0] },
    { key: 'ramp', name: '坡道视角', pos: [124, 2.2, -112], tgt: [102, 9, -60] },
    { key: 'facade', name: '东立面全景', pos: [260, 22, -45], tgt: [94, 13, -45] },
  ];

  let threePromise = null;
  function loadThree() {
    if (threePromise) return threePromise;
    const urls = ['./vendor/three.min.js', './vendor/OrbitControls.js'];
    threePromise = urls.reduce((p, url) => p.then(() => new Promise((resolve, reject) => {
      if (document.querySelector(`script[data-src="${url}"]`)) return resolve();
      const s = document.createElement('script');
      s.src = url;
      s.async = false;
      s.dataset.src = url;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('加载失败：' + url));
      document.head.appendChild(s);
    })), Promise.resolve()).then(() => {
      if (!global.THREE) throw new Error('THREE 未挂载');
      if (!global.THREE.OrbitControls) throw new Error('OrbitControls 未挂载');
      return global.THREE;
    }).catch((e) => { threePromise = null; throw e; });
    return threePromise;
  }

  function hasWebGL() {
    try {
      const c = document.createElement('canvas');
      return !!(global.WebGLRenderingContext
        && (c.getContext('webgl2') || c.getContext('webgl') || c.getContext('experimental-webgl')));
    } catch (e) { return false; }
  }

  /* ---------- 贴图（仅标识/光伏用；纯色构件不贴图） ---------- */
  function makeSignTexture(THREE, lines) {
    const c = document.createElement('canvas');
    c.width = 1024; c.height = 256;
    const g = c.getContext('2d');
    g.fillStyle = '#1d2a35';
    g.fillRect(0, 0, c.width, c.height);
    g.strokeStyle = '#3d5266';
    g.lineWidth = 6;
    g.strokeRect(8, 8, c.width - 16, c.height - 16);
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const fitFont = (text, maxW, startPx, weight) => {
      let px = startPx;
      do {
        g.font = `${weight} ${px}px "Microsoft YaHei", sans-serif`;
        if (g.measureText(text).width <= maxW) break;
        px -= 4;
      } while (px > 18);
      return px;
    };
    if (lines.length >= 2) {
      fitFont(lines[0], c.width - 80, 92, 'bold');
      g.fillStyle = '#eef3f8';
      g.fillText(lines[0], c.width / 2, 92);
      fitFont(lines[1], c.width - 80, 44, '');
      g.fillStyle = '#9fc3e0';
      g.fillText(lines[1], c.width / 2, 186);
    } else {
      fitFont(lines[0], c.width - 80, 84, 'bold');
      g.fillStyle = '#eef3f8';
      g.fillText(lines[0], c.width / 2, c.height / 2);
    }
    const t = new THREE.CanvasTexture(c);
    t.encoding = THREE.sRGBEncoding;
    t.anisotropy = 4;
    return t;
  }

  function makePVTexture(THREE) {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 256;
    const g = c.getContext('2d');
    g.fillStyle = '#16345e';
    g.fillRect(0, 0, c.width, c.height);
    g.strokeStyle = '#0c2242';
    g.lineWidth = 4;
    for (let i = 0; i <= 6; i++) {
      g.beginPath(); g.moveTo(i * 42.6, 0); g.lineTo(i * 42.6, 256); g.stroke();
      g.beginPath(); g.moveTo(0, i * 42.6); g.lineTo(256, i * 42.6); g.stroke();
    }
    g.strokeStyle = '#2c5aa0';
    g.lineWidth = 1;
    for (let i = 0; i < 12; i++) {
      g.beginPath(); g.moveTo(i * 21.3, 0); g.lineTo(i * 21.3, 256); g.stroke();
    }
    const grd = g.createLinearGradient(0, 0, 256, 256);
    grd.addColorStop(0, 'rgba(180,210,255,0.10)');
    grd.addColorStop(0.5, 'rgba(180,210,255,0.02)');
    grd.addColorStop(1, 'rgba(180,210,255,0.12)');
    g.fillStyle = grd;
    g.fillRect(0, 0, 256, 256);
    const t = new THREE.CanvasTexture(c);
    t.encoding = THREE.sRGBEncoding;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(8, 3);
    t.anisotropy = 4;
    return t;
  }

  /* ---------- 场景构建 ---------- */
  function buildGroup(THREE, data, opts) {
    const group = new THREE.Group();
    const parts = [];
    const signTex = opts.signLines ? makeSignTexture(THREE, opts.signLines) : null;
    const pvTex = makePVTexture(THREE);
    const matCache = new Map();

    function getMaterial(matId, partId) {
      const def = data.materials[matId] || { color: 0xcccccc };
      let m = matCache.get(matId);
      if (!m) {
        m = new THREE.MeshStandardMaterial({
          color: new THREE.Color(def.color).convertSRGBToLinear(),
          roughness: def.roughness != null ? def.roughness : 0.5,
          metalness: def.metalness != null ? def.metalness : 0.1,
        });
        matCache.set(matId, m);
      }
      if (partId === 'east-sign' && signTex) {
        const m2 = m.clone();
        m2.map = signTex;
        m2.color = new THREE.Color(0xffffff).convertSRGBToLinear();
        m2.roughness = 0.4;
        return m2;
      }
      if (partId === 'roof-pv' && matId === 'pvPanel') {
        const m2 = m.clone();
        m2.map = pvTex;
        m2.color = new THREE.Color(0xffffff).convertSRGBToLinear();
        return m2;
      }
      return m;
    }

    const bbox = { minX: 1e9, maxX: -1e9, minY: 1e9, maxY: -1e9, minZ: 1e9, maxZ: -1e9 };
    for (const p of data.parts) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(p.positions, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(p.normals, 3));
      if (p.uvs) geo.setAttribute('uv', new THREE.Float32BufferAttribute(p.uvs, 2));
      geo.setIndex(p.indices);
      const mesh = new THREE.Mesh(geo, getMaterial(p.mat, p.id));
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      const entry = Object.assign({}, p, { mesh });
      mesh.userData.part = entry;   // 拾取路径拿到带 mesh 的副本（v1 踩过的坑）
      group.add(mesh);
      parts.push(entry);
      const pos = p.positions;
      for (let i = 0; i < pos.length; i += 3) {
        if (pos[i] < bbox.minX) bbox.minX = pos[i];
        if (pos[i] > bbox.maxX) bbox.maxX = pos[i];
        if (pos[i + 1] < bbox.minY) bbox.minY = pos[i + 1];
        if (pos[i + 1] > bbox.maxY) bbox.maxY = pos[i + 1];
        if (pos[i + 2] < bbox.minZ) bbox.minZ = pos[i + 2];
        if (pos[i + 2] > bbox.maxZ) bbox.maxZ = pos[i + 2];
      }
    }
    return { group, parts, bbox };
  }

  function createLights(THREE, bbox, sunDir) {
    const hemi = new THREE.HemisphereLight(0xbfd4e8, 0x8a8577, 0.62);
    const sun = new THREE.DirectionalLight(0xfff2df, 1.65);
    const dir = (sunDir || new THREE.Vector3(0.55, 1.0, 0.35)).normalize();
    const c = new THREE.Vector3(
      (bbox.minX + bbox.maxX) / 2,
      (bbox.minY + bbox.maxY) / 2,
      (bbox.minZ + bbox.maxZ) / 2);
    const r = Math.max(
      bbox.maxX - bbox.minX, bbox.maxY - bbox.minY, bbox.maxZ - bbox.minZ) * 0.75;
    sun.position.copy(c).addScaledVector(dir, r * 2.2);
    sun.target.position.copy(c);
    sun.castShadow = true;
    sun.shadow.mapSize.set(4096, 4096);
    sun.shadow.camera.near = r * 0.2;
    sun.shadow.camera.far = r * 5;
    sun.shadow.camera.left = -r; sun.shadow.camera.right = r;
    sun.shadow.camera.top = r; sun.shadow.camera.bottom = -r;
    sun.shadow.bias = -0.0002;
    sun.shadow.normalBias = 0.25;
    return { hemi, sun };
  }

  /**
   * 创建建筑级场景。
   * @param {HTMLElement} container 画布挂载容器
   * @param {object} data   mainhall.json 解析后的对象
   * @param {object} opts   { onPick(part|null), signLines:[...] }
   * @returns {object} {dispose, select, setPreset, presets, parts, stats}
   */
  async function createBuildingScene(container, data, opts = {}) {
    const THREE = await loadThree();
    if (!hasWebGL()) throw new Error('当前环境不支持 WebGL');

    const built = buildGroup(THREE, data, { signLines: opts.signLines });
    const group = built.group;
    const parts = built.parts;
    const bbox = built.bbox;

    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 0.98;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.setSize(container.clientWidth || 800, container.clientHeight || 500);
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.touchAction = 'none';
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xa8b8c8).convertSRGBToLinear();
    scene.fog = new THREE.Fog(0xa8b8c8, 600, 1600);
    scene.add(group);
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(1200, 1200),
      new THREE.MeshStandardMaterial({ color: 0x9aa394, roughness: 0.96, metalness: 0 }));
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.03;
    ground.receiveShadow = true;
    scene.add(ground);

    const camera = new THREE.PerspectiveCamera(52, 16 / 9, 0.1, 2500);
    camera.position.set(...PRESETS[0].pos);
    const controls = new THREE.OrbitControls(camera, renderer.domElement);
    controls.target.set(...PRESETS[0].tgt);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 2;          // 门窗雨棚可近观
    controls.maxDistance = 900;
    controls.maxPolarAngle = Math.PI * 0.497;
    controls.screenSpacePanning = true;

    const lights = createLights(THREE, bbox);
    scene.add(lights.hemi, lights.sun, lights.sun.target);

    /* 拾取 */
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let downXY = null;
    let selectedId = null;
    let boxHelper = null;
    function clearSelect(silent) {
      selectedId = null;
      if (boxHelper) { scene.remove(boxHelper); boxHelper.geometry.dispose(); boxHelper = null; }
      if (!silent && opts.onPick) opts.onPick(null);
    }
    function selectPart(p, point) {
      selectedId = p.id;
      if (boxHelper) { scene.remove(boxHelper); boxHelper.geometry.dispose(); boxHelper = null; }
      const g = p.mesh.geometry;
      g.computeBoundingBox();
      boxHelper = new THREE.Box3Helper(g.boundingBox.clone().translate(p.mesh.position), 0x6ee7b7);
      boxHelper.material.transparent = true;
      boxHelper.material.opacity = 0.85;
      scene.add(boxHelper);
      if (opts.onPick) opts.onPick(p, point);
    }
    function onDown(e) { downXY = [e.clientX, e.clientY]; }
    function onUp(e) {
      if (!downXY) return;
      const dx = e.clientX - downXY[0], dy = e.clientY - downXY[1];
      downXY = null;
      if (Math.hypot(dx, dy) > 5) return;
      pointer.set((e.clientX / global.innerWidth) * 2 - 1, -(e.clientY / global.innerHeight) * 2 + 1);
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(group.children, false);
      if (hits.length) selectPart(hits[0].object.userData.part, hits[0].point);
      else clearSelect();
    }
    renderer.domElement.addEventListener('mousedown', onDown);
    renderer.domElement.addEventListener('mouseup', onUp);
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointerup', onUp);

    /* WASD / QE 走行 */
    const keys = Object.create(null);
    const onKey = (e) => {
      keys[e.key.toLowerCase()] = e.type === 'keydown';
      if (e.type === 'keydown' && !e.repeat) {
        const n = Number(e.key);
        if (n >= 1 && n <= PRESETS.length) setPreset(PRESETS[n - 1].key);
      }
    };
    global.addEventListener('keydown', onKey);
    global.addEventListener('keyup', onKey);
    const moveDir = new THREE.Vector3();
    const fwd = new THREE.Vector3();
    const right = new THREE.Vector3();
    function stepKeys() {
      const speed = 0.35;
      camera.getWorldDirection(fwd);
      fwd.setY(0).normalize();
      right.crossVectors(fwd, new THREE.Vector3(0, 1, 0)).negate();
      moveDir.set(0, 0, 0);
      if (keys['w'] || keys['arrowup']) moveDir.add(fwd);
      if (keys['s'] || keys['arrowdown']) moveDir.sub(fwd);
      if (keys['a'] || keys['arrowleft']) moveDir.add(right);
      if (keys['d'] || keys['arrowright']) moveDir.sub(right);
      if (keys['q']) moveDir.y -= 1;
      if (keys['e']) moveDir.y += 1;
      if (moveDir.lengthSq() > 0) {
        moveDir.normalize().multiplyScalar(speed);
        camera.position.add(moveDir);
        controls.target.add(moveDir);
      }
    }

    /* 预设机位平滑过渡 */
    let tween = null;
    function setPreset(key) {
      const p = PRESETS.find((x) => x.key === key);
      if (!p) return;
      tween = {
        t0: performance.now(),
        dur: 750,
        p0: camera.position.clone(), p1: new THREE.Vector3(...p.pos),
        g0: controls.target.clone(), g1: new THREE.Vector3(...p.tgt),
      };
    }

    function resize() {
      const w = container.clientWidth || 800;
      const h = container.clientHeight || 500;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    let ro = null;
    if (global.ResizeObserver) { ro = new ResizeObserver(resize); ro.observe(container); }
    else global.addEventListener('resize', resize);
    resize();

    /* 主循环（帧率守卫：连续低于阈值时关阴影，建筑场景三角量小，一般不触发） */
    let raf = 0;
    let running = true;
    let frames = 0;
    let lowFrames = 0;
    let degraded = 0;
    let fps = 60;
    let lastT = performance.now();
    function tick(now) {
      if (!running) return;
      raf = requestAnimationFrame(tick);
      frames++;
      if (now - lastT >= 1000) {
        fps = Math.round(frames * 1000 / (now - lastT));
        frames = 0; lastT = now;
        if (fps < 22 && degraded === 0) {
          degraded = 1;
          renderer.shadowMap.enabled = false;
        }
      }
      stepKeys();
      controls.update();
      if (tween) {
        let k = (now - tween.t0) / tween.dur;
        if (k >= 1) k = 1;
        const e2 = 1 - Math.pow(1 - k, 3);
        camera.position.lerpVectors(tween.p0, tween.p1, e2);
        controls.target.lerpVectors(tween.g0, tween.g1, e2);
        if (k === 1) tween = null;
      }
      renderer.render(scene, camera);
    }
    raf = requestAnimationFrame(tick);
    const onVisibility = () => { running = !document.hidden; if (running) { lastT = performance.now(); raf = requestAnimationFrame(tick); } };
    document.addEventListener('visibilitychange', onVisibility);

    return {
      presets: PRESETS,
      parts,
      setPreset,
      select(id) {
        if (id == null) return clearSelect(true);
        const p = parts.find((x) => x.id === id);
        if (p) selectPart(p, null);
      },
      get fps() { return fps; },
      get degradedLevel() { return degraded; },
      dispose() {
        running = false;
        if (raf) cancelAnimationFrame(raf);
        document.removeEventListener('visibilitychange', onVisibility);
        global.removeEventListener('keydown', onKey);
        global.removeEventListener('keyup', onKey);
        renderer.domElement.removeEventListener('mousedown', onDown);
        renderer.domElement.removeEventListener('mouseup', onUp);
        renderer.domElement.removeEventListener('pointerdown', onDown);
        renderer.domElement.removeEventListener('pointerup', onUp);
        if (ro) ro.disconnect(); else global.removeEventListener('resize', resize);
        controls.dispose();
        scene.traverse((o) => {
          if (o.geometry) o.geometry.dispose();
          if (o.material) {
            if (Array.isArray(o.material)) o.material.forEach((mm) => mm.dispose());
            else o.material.dispose();
          }
        });
        renderer.dispose();
        if (renderer.domElement.parentNode) renderer.domElement.parentNode.removeChild(renderer.domElement);
      },
    };
  }

  global.App = global.App || {};
  global.App.Building3D = {
    hasWebGL, loadThree, createBuildingScene, SRC_LABEL, PRESETS,
    supported() { return hasWebGL(); },
  };
})(typeof window !== 'undefined' ? window : globalThis);
