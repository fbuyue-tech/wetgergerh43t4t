/* ============================================================
 * 文游皮肤 VN Skin —— SillyTavern 第三方扩展
 * 只做"皮肤 + 快捷键":把酒馆生成的文本转成文游演出,
 * 不注入任何剧情内容,生成失败只显示"生成失败/重试"。
 * ============================================================ */
(function () {
    'use strict';
    console.log('[VN Skin] index.js 已被酒馆加载,开始等待初始化…');

    const MODULE = 'vn_skin';
    const DB_NAME = 'vn_skin_db';
    const DB_VER = 1;
    const STORES = ['sprites', 'bgm', 'backgrounds'];

    /** @type {ReturnType<typeof SillyTavern.getContext>} */
    let ctx = null;

    // ------------------------------------------------------------------
    // 默认设置
    // ------------------------------------------------------------------
    const DEFAULTS = {
        protagonist: '',            // 主角名,空则用酒馆 persona 名
        charsPerTap: 50,            // 每次点击显示的字数上限
        typeSpeedMs: 22,            // 打字机速度(毫秒/字)
        textScale: 1.0,             // 正文字号倍率
        narratorPlate: false,       // 旁白是否显示【旁白】名牌
        stripAsterisks: true,       // 清除 markdown 星号
        bgmVolume: 0.6,
        characters: [],             // [{id, name}]  立绘 blob 存 IndexedDB(key=id)
        bgm: [],                    // [{id, name, state, isDefault}]  音频 blob 存 IndexedDB(key=id)
        locations: [],              // ['卧室', '酒馆', ...]
        nai: {
            enabled: false,
            model: 'nai-diffusion-4-5-full',
            width: 832,
            height: 1216,
            steps: 28,
            scale: 5,
            sampler: 'k_euler_ancestral',
            prefix: 'no humans, scenery, background, detailed',
            negative: 'lowres, bad quality, blurry, text, watermark, humans, 1girl, 1boy',
        },
    };

    function settings() {
        const es = ctx.extensionSettings;
        if (!es[MODULE]) es[MODULE] = {};
        const s = es[MODULE];
        for (const k of Object.keys(DEFAULTS)) {
            if (s[k] === undefined) s[k] = structuredClone(DEFAULTS[k]);
        }
        for (const k of Object.keys(DEFAULTS.nai)) {
            if (s.nai[k] === undefined) s.nai[k] = DEFAULTS.nai[k];
        }
        return s;
    }
    function saveSettings() { ctx.saveSettingsDebounced(); }

    // ------------------------------------------------------------------
    // IndexedDB(存放立绘 / BGM / 生成的背景图,避免撑爆 settings.json)
    // ------------------------------------------------------------------
    let dbPromise = null;
    function openDb() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, DB_VER);
            req.onupgradeneeded = () => {
                const db = req.result;
                for (const s of STORES) {
                    if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        return dbPromise;
    }
    async function idbPut(store, key, value) {
        const db = await openDb();
        return new Promise((res, rej) => {
            const tx = db.transaction(store, 'readwrite');
            tx.objectStore(store).put(value, key);
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error);
        });
    }
    async function idbGet(store, key) {
        const db = await openDb();
        return new Promise((res, rej) => {
            const tx = db.transaction(store, 'readonly');
            const rq = tx.objectStore(store).get(key);
            rq.onsuccess = () => res(rq.result);
            rq.onerror = () => rej(rq.error);
        });
    }
    async function idbDel(store, key) {
        const db = await openDb();
        return new Promise((res, rej) => {
            const tx = db.transaction(store, 'readwrite');
            tx.objectStore(store).delete(key);
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error);
        });
    }
    async function idbClear(store) {
        const db = await openDb();
        return new Promise((res, rej) => {
            const tx = db.transaction(store, 'readwrite');
            tx.objectStore(store).clear();
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error);
        });
    }

    // ------------------------------------------------------------------
    // 小工具
    // ------------------------------------------------------------------
    const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    function hashStr(s) {
        let h = 5381;
        for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
        return 'bg_' + h.toString(36);
    }
    function toast(msg, type) {
        try { (window.toastr?.[type || 'info'] || console.log)(msg, '文游皮肤'); }
        catch { console.log('[VN]', msg); }
    }
    function heroName() {
        const s = settings();
        return (s.protagonist || '').trim() || ctx.name1 || '我';
    }

    // ------------------------------------------------------------------
    // 文本解析器
    //   - 隐藏 <> 尖括号及其中一切内容(含思维链 <think>)
    //   - 提取 <bg:english prompt>、<bgm:状态>、<choice>选项</choice>
    //   - 按【角色名】切段,再按 charsPerTap 切片
    // ------------------------------------------------------------------
    function parseMessage(raw) {
        let src = String(raw || '');

        // 去掉 markdown 代码围栏符号(保留内容)与星号
        if (settings().stripAsterisks) src = src.replace(/\*+/g, '');
        src = src.replace(/```[a-z]*\n?/gi, '');

        // 闭合的思维链
        src = src.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
        // 流式过程中未闭合的思维链:从开标签截断
        const openThink = src.search(/<think(?:ing)?>/i);
        if (openThink !== -1) src = src.slice(0, openThink);

        // 选项(两种写法都支持)
        const choices = [];
        src = src.replace(/<choice>([\s\S]*?)<\/choice>/gi, (_, c) => { const t = c.trim(); if (t) choices.push(t); return '\n'; });
        src = src.replace(/<choice\s*[::]\s*([^<>]*?)>/gi, (_, c) => { const t = c.trim(); if (t) choices.push(t); return '\n'; });
        src = src.replace(/<\/?choices>/gi, '\n');

        // 逐 token 扫描:尖括号标签 / 【角色名】
        const blocks = []; // {speaker, text, bg, bgm}
        let cur = null;
        let pendingBg = null;
        let pendingBgm = null;
        // 流式时末尾可能有未闭合的尖括号 → 截断,视为未完成
        const openAngle = src.lastIndexOf('<');
        if (openAngle !== -1 && src.indexOf('>', openAngle) === -1) src = src.slice(0, openAngle);

        const flush = () => { if (cur && cur.text.trim()) blocks.push(cur); cur = null; };
        const start = (speaker) => {
            flush();
            cur = { speaker: speaker, text: '', bg: pendingBg, bgm: pendingBgm };
            pendingBg = null; pendingBgm = null;
        };
        const append = (t) => {
            if (!t) return;
            if (!cur || pendingBg || pendingBgm) start(cur ? cur.speaker : '旁白');
            cur.text += t;
        };

        const re = /<([^<>]*)>|【([^【】\n]{1,24})】/g;
        let last = 0, m;
        while ((m = re.exec(src)) !== null) {
            append(src.slice(last, m.index));
            last = re.lastIndex;
            if (m[2] !== undefined) {
                start(m[2].trim() || '旁白');
            } else {
                const inner = (m[1] || '').trim();
                let mt;
                if ((mt = inner.match(/^bg\s*[::]\s*(.+)$/i))) pendingBg = mt[1].trim();
                else if ((mt = inner.match(/^bgm\s*[::]\s*(.+)$/i))) pendingBgm = mt[1].trim();
                // 其他尖括号内容一律丢弃(隐藏)
            }
        }
        append(src.slice(last));
        flush();

        // 切片
        const n = Math.max(10, Number(settings().charsPerTap) || 50);
        const segments = [];
        for (const b of blocks) {
            const clean = b.text
                .replace(/[“”"]/g, '')          // 禁止双引号 → 直接清除
                .replace(/[ \t]+/g, ' ')
                .replace(/\n{2,}/g, '\n')
                .trim();
            if (!clean) continue;
            const chunks = chunkText(clean, n);
            chunks.forEach((c, i) => {
                segments.push({
                    speaker: b.speaker,
                    text: c,
                    bg: i === 0 ? b.bg : null,
                    bgm: i === 0 ? b.bgm : null,
                });
            });
        }
        return { segments, choices };
    }

    // 先按标点断句,再把句子贪心打包成 ≤n 字的片段(超长句硬切)
    function chunkText(text, n) {
        const sentences = [];
        let buf = '';
        for (const ch of text) {
            buf += ch;
            if (/[。!?!?…;;\n]/.test(ch)) { sentences.push(buf); buf = ''; }
        }
        if (buf) sentences.push(buf);

        const chunks = [];
        let pack = '';
        for (let s of sentences) {
            s = s.replace(/\n/g, ' ');
            while (s.length > n) {           // 单句超长 → 硬切
                if (pack) { chunks.push(pack); pack = ''; }
                chunks.push(s.slice(0, n));
                s = s.slice(n);
            }
            if ((pack + s).length > n && pack) { chunks.push(pack); pack = ''; }
            pack += s;
        }
        if (pack.trim()) chunks.push(pack);
        return chunks.map(c => c.trim()).filter(Boolean);
    }

    // ------------------------------------------------------------------
    // NovelAI 背景生成(走酒馆后端 /api/novelai/generate-image,
    // 密钥保存在酒馆 secrets 里,浏览器不直连 NAI,无跨域问题)
    // ------------------------------------------------------------------
    const bgJobs = new Map();     // hash -> 'pending' | 'done' | 'failed'
    const bgUrlCache = new Map(); // hash -> objectURL

    async function getBgUrl(hash) {
        if (bgUrlCache.has(hash)) return bgUrlCache.get(hash);
        const blob = await idbGet('backgrounds', hash).catch(() => null);
        if (blob instanceof Blob) {
            const url = URL.createObjectURL(blob);
            bgUrlCache.set(hash, url);
            return url;
        }
        return null;
    }

    function queueBackground(prompt) {
        const s = settings();
        if (!s.nai.enabled || !prompt) return;
        const hash = hashStr(prompt.toLowerCase().replace(/\s+/g, ' ').trim());
        if (bgJobs.get(hash) === 'pending' || bgJobs.get(hash) === 'done') return;
        bgJobs.set(hash, 'pending');
        updateBgIndicator();
        (async () => {
            try {
                if (await getBgUrl(hash)) {           // 数据库里已经有了
                    bgJobs.set(hash, 'done');
                    onBgReady(hash);
                    return;
                }
                const blob = await naiGenerate(prompt);
                await idbPut('backgrounds', hash, blob);
                bgUrlCache.set(hash, URL.createObjectURL(blob));
                bgJobs.set(hash, 'done');
                onBgReady(hash);
            } catch (err) {
                console.error('[VN] NovelAI 背景生成失败:', err);
                bgJobs.set(hash, 'failed');
                toast('背景生成失败:' + (err?.message || err), 'warning');
            } finally {
                updateBgIndicator();
            }
        })();
    }

    async function naiGenerate(prompt) {
        const s = settings().nai;
        const prefix = (s.prefix || '').trim().replace(/,\s*$/, '');
        const fullPrompt = (prefix ? prefix + ', ' : '') + prompt;
        const width = Number(s.width) || 832;
        const height = Number(s.height) || 1216;
        const steps = Number(s.steps) || 28;
        const scale = Number(s.scale) || 5;
        const model = s.model || 'nai-diffusion-4-5-full';
        const sampler = s.sampler || 'k_euler_ancestral';
        const isV4 = /diffusion-4|v4/i.test(model);

        // 酒馆后端 /api/novelai/generate-image 期望的结构:
        // 顶层含 prompt/model/action/parameters,parameters 里是 NovelAI 的图像参数。
        // V4 及以上还需要 v4_prompt / v4_negative_prompt 结构,否则后端 500。
        const parameters = {
            negative_prompt: s.negative || '',
            width, height,
            scale,
            sampler,
            steps,
            n_samples: 1,
            ucPreset: 0,
            qualityToggle: false,
            add_original_image: false,
            controlnet_strength: 1,
            dynamic_thresholding: false,
            legacy: false,
            sm: false,
            sm_dyn: false,
            seed: Math.floor(Math.random() * 9999999999),
        };
        if (isV4) {
            parameters.params_version = 3;
            parameters.use_coords = false;
            parameters.legacy_uc = false;
            parameters.v4_prompt = {
                caption: { base_caption: fullPrompt, char_captions: [] },
                use_coords: false,
                use_order: true,
            };
            parameters.v4_negative_prompt = {
                caption: { base_caption: s.negative || '', char_captions: [] },
            };
        }
        const body = { prompt: fullPrompt, model, action: 'generate', parameters };

        let res;
        try {
            res = await fetch('/api/novelai/generate-image', {
                method: 'POST',
                headers: ctx.getRequestHeaders(),
                body: JSON.stringify(body),
            });
        } catch (e) {
            throw new Error('网络请求失败,请检查酒馆是否在运行:' + (e?.message || e));
        }
        if (!res.ok) {
            const t = await res.text().catch(() => '');
            // 给出可操作的中文提示
            let hint = '';
            if (res.status === 500) hint = '(通常是 NovelAI 密钥未配置/失效,或该模型无权限。请在酒馆 API 页连接 NovelAI,或在下方重新保存密钥)';
            else if (res.status === 401 || res.status === 403) hint = '(密钥无效或无权限)';
            throw new Error(`HTTP ${res.status} ${hint} ${t.slice(0, 100)}`);
        }
        // 响应可能是 base64 纯文本、data URL、或 JSON({image}) —— 全部兼容
        let b64 = (await res.text()).trim();
        if (b64.startsWith('{')) {
            try { const j = JSON.parse(b64); b64 = j.image || (j.images && j.images[0]) || j.data || ''; } catch { /* ignore */ }
        }
        b64 = b64.replace(/^data:image\/\w+;base64,/, '').replace(/\s+/g, '');
        if (!b64) throw new Error('NovelAI 返回内容为空');
        const bin = atob(b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        return new Blob([arr], { type: 'image/png' });
    }

    async function saveNaiKey(key) {
        const res = await fetch('/api/secrets/write', {
            method: 'POST',
            headers: ctx.getRequestHeaders(),
            body: JSON.stringify({ key: 'api_key_novel', value: key }),
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
    }

    // ------------------------------------------------------------------
    // BGM 管理
    // ------------------------------------------------------------------
    const audio = new Audio();
    audio.loop = true;
    const bgmUrlCache = new Map(); // id -> objectURL
    let currentBgmId = null;
    let userPaused = false;

    async function getBgmUrl(id) {
        if (bgmUrlCache.has(id)) return bgmUrlCache.get(id);
        const blob = await idbGet('bgm', id).catch(() => null);
        if (blob instanceof Blob) {
            const url = URL.createObjectURL(blob);
            bgmUrlCache.set(id, url);
            return url;
        }
        return null;
    }

    async function playBgmTrack(track) {
        if (!track) return;
        const url = await getBgmUrl(track.id);
        if (!url) return;
        if (currentBgmId !== track.id) {
            audio.src = url;
            currentBgmId = track.id;
        }
        audio.volume = Number(settings().bgmVolume) || 0.6;
        if (!userPaused) audio.play().catch(() => { /* 需要用户手势,忽略 */ });
        updateBgmButton();
    }

    function switchBgmByState(state) {
        if (!state) return;
        const list = settings().bgm;
        const key = state.trim().toLowerCase();
        const track = list.find(t => (t.state || '').trim().toLowerCase() === key)
            || list.find(t => (t.name || '').trim().toLowerCase() === key);
        if (track) playBgmTrack(track);
    }

    function playDefaultBgm() {
        const list = settings().bgm;
        const track = list.find(t => t.isDefault) || list.find(t => (t.state || '').toLowerCase() === 'default');
        if (track) playBgmTrack(track);
    }

    function toggleBgmPause() {
        if (!audio.src) { playDefaultBgm(); userPaused = false; updateBgmButton(); return; }
        if (audio.paused) { userPaused = false; audio.play().catch(() => {}); }
        else { userPaused = true; audio.pause(); }
        updateBgmButton();
    }
    function stopBgm() { audio.pause(); }
    function updateBgmButton() {
        const btn = document.getElementById('vn-btn-bgm');
        if (!btn) return;
        const playing = audio.src && !audio.paused;
        btn.classList.toggle('vn-on', !!playing);
        btn.title = playing ? '暂停音乐' : '播放音乐';
    }

    // ------------------------------------------------------------------
    // 立绘
    // ------------------------------------------------------------------
    const spriteUrlCache = new Map(); // charId -> objectURL
    async function getSpriteUrl(charId) {
        if (spriteUrlCache.has(charId)) return spriteUrlCache.get(charId);
        const blob = await idbGet('sprites', charId).catch(() => null);
        if (blob instanceof Blob) {
            const url = URL.createObjectURL(blob);
            spriteUrlCache.set(charId, url);
            return url;
        }
        return null;
    }
    function matchCharacter(speaker) {
        if (!speaker || speaker === '旁白' || speaker === '系统') return null;
        const list = settings().characters;
        const sp = speaker.trim();
        return list.find(c => c.name === sp)
            || list.find(c => sp.includes(c.name) || c.name.includes(sp))
            || null;
    }

    // ------------------------------------------------------------------
    // 运行时状态
    // ------------------------------------------------------------------
    const state = {
        open: false,
        segments: [],
        choices: [],
        segIndex: -1,          // 当前显示到第几段
        isGenerating: false,
        cycleActive: false,    // 是否处于一轮"我方触发"的生成周期
        sawMessage: false,     // 本轮是否收到过 AI 消息
        waitingForMore: false, // 用户点到了流式末尾,等新片段自动前进
        typingTimer: null,
        typingFull: '',
        desiredBg: null,       // 当前应该显示的背景 hash
        currentBg: null,
        failed: false,
        activeBubbleSpeaker: null,
    };

    function availableCount() {
        if (!state.segments.length) return 0;
        // 流式时最后一段内容还会变,先不放出来
        return state.isGenerating ? Math.max(0, state.segments.length - 1) : state.segments.length;
    }

    // ------------------------------------------------------------------
    // UI 构建
    // ------------------------------------------------------------------
    let $overlay = null;

    function buildOverlay() {
        if ($overlay) return;
        const html = `
<div id="vn-overlay" class="vn-hidden">
  <div class="vn-bg-layer"><div class="vn-bg vn-bg-a"></div><div class="vn-bg vn-bg-b"></div><div class="vn-bg-vignette"></div></div>

  <div class="vn-frame" id="vn-frame">
    <div class="vn-topbar">
      <button class="vn-icon-btn" id="vn-btn-exit" title="退出文游模式">离开</button>
      <div class="vn-topbar-right">
        <span id="vn-bg-indicator" class="vn-bg-indicator vn-hidden" title="正在生成背景">◌ 背景</span>
        <button class="vn-icon-btn" id="vn-btn-bgm" title="播放/暂停音乐">♪</button>
        <button class="vn-icon-btn" id="vn-btn-settings" title="设置">设</button>
      </div>
    </div>

    <div class="vn-stage" id="vn-stage">
      <img class="vn-sprite" id="vn-sprite-a" alt="">
      <img class="vn-sprite" id="vn-sprite-b" alt="">
    </div>

    <div class="vn-bottom" id="vn-bottom">
      <div class="vn-nameplate vn-hidden" id="vn-nameplate">
        <span class="vn-name-seal" id="vn-name-seal"></span>
        <span class="vn-name-text" id="vn-name-text"></span>
      </div>
      <div class="vn-textbox" id="vn-textbox">
        <span class="vn-corner vn-corner-tl"></span><span class="vn-corner vn-corner-tr"></span>
        <span class="vn-corner vn-corner-bl"></span><span class="vn-corner vn-corner-br"></span>
        <span class="vn-quote vn-quote-open">&ldquo;</span><span class="vn-quote vn-quote-close">&rdquo;</span>
        <div class="vn-text-scroll" id="vn-text-scroll"><div class="vn-text" id="vn-text"></div></div>
        <div class="vn-continue vn-hidden" id="vn-continue">&#9661;</div>
        <div class="vn-loading vn-hidden" id="vn-loading"><div class="vn-loading-bar"></div><span class="vn-loading-label">SYNCING</span></div>
      </div>

      <div class="vn-menu vn-hidden" id="vn-menu">
        <div class="vn-choices" id="vn-choices"></div>
        <div class="vn-fail vn-hidden" id="vn-fail">
          <span>生成失败</span>
          <button class="vn-slat vn-slat-danger" id="vn-btn-retry">重试</button>
        </div>
        <div class="vn-actions">
          <button class="vn-action" id="vn-btn-say">自定义</button>
          <button class="vn-action" id="vn-btn-visit">拜访</button>
          <button class="vn-action" id="vn-btn-move">移动</button>
        </div>
      </div>
    </div>
  </div>

  <!-- 底部弹层:自定义发言 / 拜访 / 移动 -->
  <div class="vn-sheet-mask vn-hidden" id="vn-sheet-mask"></div>
  <div class="vn-sheet vn-hidden" id="vn-sheet">
    <div class="vn-sheet-head"><span id="vn-sheet-title"></span><button class="vn-icon-btn" id="vn-sheet-close">✕</button></div>
    <div class="vn-sheet-body" id="vn-sheet-body"></div>
  </div>

  <!-- 设置子界面(整页) -->
  <div class="vn-settings vn-hidden" id="vn-settings">
    <div class="vn-settings-head">
      <button class="vn-icon-btn" id="vn-settings-back">← 返回</button>
      <span>文游设置</span>
    </div>
    <div class="vn-tabs" id="vn-tabs">
      <button class="vn-tab vn-tab-active" data-tab="chars">角色</button>
      <button class="vn-tab" data-tab="bgm">音乐</button>
      <button class="vn-tab" data-tab="nai">背景AI</button>
      <button class="vn-tab" data-tab="map">地图</button>
      <button class="vn-tab" data-tab="general">通用</button>
      <button class="vn-tab" data-tab="format">格式</button>
    </div>
    <div class="vn-settings-body" id="vn-settings-body"></div>
  </div>
</div>`;
        document.body.insertAdjacentHTML('beforeend', html);
        $overlay = document.getElementById('vn-overlay');

        // ---- 事件绑定 ----
        document.getElementById('vn-btn-exit').addEventListener('click', (e) => { e.stopPropagation(); closeVN(); });
        document.getElementById('vn-btn-bgm').addEventListener('click', (e) => { e.stopPropagation(); toggleBgmPause(); });
        document.getElementById('vn-btn-settings').addEventListener('click', (e) => { e.stopPropagation(); openSettings(); });

        // 点击屏幕推进剧情
        document.getElementById('vn-stage').addEventListener('click', onTap);
        document.getElementById('vn-textbox').addEventListener('click', onTap);

        document.getElementById('vn-menu').addEventListener('click', e => e.stopPropagation());
        document.getElementById('vn-btn-say').addEventListener('click', openSaySheet);
        document.getElementById('vn-btn-visit').addEventListener('click', openVisitSheet);
        document.getElementById('vn-btn-move').addEventListener('click', openMoveSheet);
        document.getElementById('vn-btn-retry').addEventListener('click', doRetry);

        document.getElementById('vn-sheet-mask').addEventListener('click', closeSheet);
        document.getElementById('vn-sheet-close').addEventListener('click', closeSheet);
        document.getElementById('vn-sheet').addEventListener('click', e => e.stopPropagation());

        document.getElementById('vn-settings-back').addEventListener('click', closeSettings);
        document.getElementById('vn-settings').addEventListener('click', e => e.stopPropagation());
        document.getElementById('vn-tabs').addEventListener('click', (e) => {
            const btn = e.target.closest('.vn-tab');
            if (!btn) return;
            document.querySelectorAll('.vn-tab').forEach(t => t.classList.remove('vn-tab-active'));
            btn.classList.add('vn-tab-active');
            renderSettingsTab(btn.dataset.tab);
        });
    }

    // 所有入口的点击走 document 捕获阶段委托:
    // 1) 元素被其他扩展的 innerHTML+= 销毁重建后依然可点
    // 2) 酒馆菜单自身的关闭逻辑就算 stopPropagation 也拦不住捕获阶段
    let delegatedInstalled = false;
    function installDelegatedClicks() {
        if (delegatedInstalled) return;
        delegatedInstalled = true;
        document.addEventListener('click', (e) => {
            const el = e.target instanceof Element ? e.target : null;
            if (!el) return;
            if (el.closest('#vn-wand-launch, #vn-ext-open, #vn-float-launch')) {
                openVN();
            } else if (el.closest('#vn-ext-settings')) {
                openVN();
                openSettings();
            }
        }, true);
    }

    function openVN() {
        if (state.open) return; // 委托+兜底可能一次点击触发两回,这里保证幂等
        try {
            buildOverlay();
            state.open = true;
            $overlay.classList.remove('vn-hidden');
            document.body.classList.add('vn-noscroll');
            // style.css 没被酒馆加载时,界面会瘫在页面底部——直接把原因喊出来
            if (getComputedStyle($overlay).position !== 'fixed') {
                fatalBanner('style.css 未加载:请确认整个 vn-skin 文件夹(含 manifest.json / index.js / style.css)都在扩展目录里,然后刷新页面');
            }
            playDefaultBgm();
            loadLastMessage();
        } catch (e) {
            fatalBanner('打开文游界面失败:' + String(e?.message || e));
            throw e;
        }
    }
    function closeVN() {
        state.open = false;
        $overlay.classList.add('vn-hidden');
        document.body.classList.remove('vn-noscroll');
        stopBgm();
    }

    // ------------------------------------------------------------------
    // 背景显示(双层交叉淡入)
    // ------------------------------------------------------------------
    let bgFlip = false;
    async function applyBackground(hash) {
        state.desiredBg = hash;
        if (!hash || state.currentBg === hash) return;
        const url = await getBgUrl(hash);
        if (!url) return; // 还没生成好,onBgReady 会再调用
        if (state.desiredBg !== hash) return;
        state.currentBg = hash;
        const a = $overlay.querySelector('.vn-bg-a');
        const b = $overlay.querySelector('.vn-bg-b');
        const showEl = bgFlip ? a : b;
        const hideEl = bgFlip ? b : a;
        bgFlip = !bgFlip;
        showEl.style.backgroundImage = `url("${url}")`;
        showEl.classList.add('vn-bg-show');
        hideEl.classList.remove('vn-bg-show');
    }
    function onBgReady(hash) {
        if (state.open && state.desiredBg === hash) applyBackground(hash);
    }
    function updateBgIndicator() {
        const el = document.getElementById('vn-bg-indicator');
        if (!el) return;
        const pending = [...bgJobs.values()].some(v => v === 'pending');
        el.classList.toggle('vn-hidden', !pending);
    }

    // ------------------------------------------------------------------
    // 立绘显示(双 img 交叉淡入 + 上浮)
    // ------------------------------------------------------------------
    let spriteFlip = false;
    let currentSpriteCharId = null;
    async function showSprite(charId) {
        const a = document.getElementById('vn-sprite-a');
        const b = document.getElementById('vn-sprite-b');
        if (!charId) {
            currentSpriteCharId = null;
            a.classList.remove('vn-sprite-show');
            b.classList.remove('vn-sprite-show');
            return;
        }
        if (charId === currentSpriteCharId) return;
        const url = await getSpriteUrl(charId);
        if (!url) { showSprite(null); return; }
        currentSpriteCharId = charId;
        const showEl = spriteFlip ? a : b;
        const hideEl = spriteFlip ? b : a;
        spriteFlip = !spriteFlip;
        showEl.src = url;
        // 触发重排以重放入场动画
        showEl.classList.remove('vn-sprite-show');
        void showEl.offsetWidth;
        showEl.classList.add('vn-sprite-show');
        hideEl.classList.remove('vn-sprite-show');
    }

    // ------------------------------------------------------------------
    // 名牌 / 正文 / 打字机
    // ------------------------------------------------------------------
    function setNameplate(speaker) {
        const plate = document.getElementById('vn-nameplate');
        const seal = document.getElementById('vn-name-seal');
        const text = document.getElementById('vn-name-text');
        const isNarr = !speaker || speaker === '旁白';
        if (isNarr && !settings().narratorPlate) {
            plate.classList.add('vn-hidden');
            return;
        }
        const name = isNarr ? '旁白' : speaker;
        plate.classList.remove('vn-hidden');
        plate.classList.toggle('vn-narrator', isNarr);
        seal.textContent = name;                       // 主名字(全名)
        // 副标:优先用户为该角色填的罗马音/别名,否则用通用英文标签
        const ch = isNarr ? null : matchCharacter(name);
        text.textContent = (ch && ch.subtitle) ? ch.subtitle : (isNarr ? 'NARRATION' : 'CHARACTER');
        if (state.activeBubbleSpeaker !== name) {
            state.activeBubbleSpeaker = name;
            plate.classList.remove('vn-stamp');
            void plate.offsetWidth;
            plate.classList.add('vn-stamp');
        }
    }

    function typeText(full) {
        const el = document.getElementById('vn-text');
        const scroll = document.getElementById('vn-text-scroll');
        clearInterval(state.typingTimer);
        state.typingFull = full;
        el.textContent = '';
        if (scroll) scroll.scrollTop = 0; // 新一段从顶部开始
        let i = 0;
        const speed = Math.max(5, Number(settings().typeSpeedMs) || 22);
        state.typingTimer = setInterval(() => {
            i += 1;
            el.textContent = full.slice(0, i);
            if (scroll) scroll.scrollTop = scroll.scrollHeight; // 长文自动跟随
            if (i >= full.length) finishTyping();
        }, speed);
        document.getElementById('vn-continue').classList.add('vn-hidden');
    }
    function finishTyping() {
        clearInterval(state.typingTimer);
        state.typingTimer = null;
        const el = document.getElementById('vn-text');
        el.textContent = state.typingFull;
        updateContinueHint();
    }
    function isTyping() { return state.typingTimer !== null; }

    function updateContinueHint() {
        const hint = document.getElementById('vn-continue');
        const more = state.segIndex + 1 < availableCount();
        const atEndDone = !state.isGenerating && state.segIndex >= state.segments.length - 1;
        hint.classList.toggle('vn-hidden', isTyping() || (!more && !atEndDone));
    }

    // ------------------------------------------------------------------
    // 片段推进
    // ------------------------------------------------------------------
    function showSegment(i) {
        const seg = state.segments[i];
        if (!seg) return;
        state.segIndex = i;
        hideMenu();

        if (seg.bg) applyBackground(hashStr(seg.bg.toLowerCase().replace(/\s+/g, ' ').trim()));
        if (seg.bgm) switchBgmByState(seg.bgm);

        setNameplate(seg.speaker);
        const c = matchCharacter(seg.speaker);
        showSprite(c ? c.id : null);
        typeText(seg.text);
    }

    function onTap() {
        if (!state.open) return;
        if (!document.getElementById('vn-settings').classList.contains('vn-hidden')) return;
        if (!document.getElementById('vn-sheet').classList.contains('vn-hidden')) return;

        if (isTyping()) { finishTyping(); return; }

        const avail = availableCount();
        if (state.segIndex + 1 < avail) {
            showSegment(state.segIndex + 1);
            return;
        }
        if (state.isGenerating) {
            state.waitingForMore = true; // 新片段到达后自动前进
            return;
        }
        // 已到本轮结尾 → 打开回合菜单
        showMenu();
    }

    // ------------------------------------------------------------------
    // 回合菜单(开局界面 = 同一个菜单,只是没有三个选项)
    // ------------------------------------------------------------------
    function showMenu() {
        const menu = document.getElementById('vn-menu');
        const box = document.getElementById('vn-choices');
        const fail = document.getElementById('vn-fail');
        box.innerHTML = '';
        const list = state.choices.slice(0, 3);
        const idxLabels = ['LEFT', 'CLICK', 'RIGHT'];
        list.forEach((c, idx) => {
            const btn = document.createElement('button');
            btn.className = 'vn-choice-cell';
            btn.style.animationDelay = (idx * 70) + 'ms';
            const label = document.createElement('span');
            label.className = 'vn-choice-idx';
            label.textContent = idxLabels[idx] || String(idx + 1);
            const txt = document.createElement('span');
            txt.className = 'vn-choice-txt';
            txt.textContent = c;
            btn.appendChild(txt);
            btn.appendChild(label);
            btn.addEventListener('click', () => sendAsUser(c));
            box.appendChild(btn);
        });
        // 少于 3 个选项时,单列铺满更好看
        box.style.gridTemplateColumns = list.length === 3 ? 'repeat(3, 1fr)'
            : list.length === 2 ? 'repeat(2, 1fr)' : '1fr';
        fail.classList.toggle('vn-hidden', !state.failed);
        menu.classList.remove('vn-hidden');
        menu.classList.remove('vn-menu-in');
        void menu.offsetWidth;
        menu.classList.add('vn-menu-in');
    }
    function hideMenu() {
        document.getElementById('vn-menu')?.classList.add('vn-hidden');
    }

    // ------------------------------------------------------------------
    // 底部弹层
    // ------------------------------------------------------------------
    function openSheet(title, bodyBuilder) {
        document.getElementById('vn-sheet-title').textContent = title;
        const body = document.getElementById('vn-sheet-body');
        body.innerHTML = '';
        bodyBuilder(body);
        document.getElementById('vn-sheet-mask').classList.remove('vn-hidden');
        const sheet = document.getElementById('vn-sheet');
        sheet.classList.remove('vn-hidden');
        sheet.classList.remove('vn-sheet-in');
        void sheet.offsetWidth;
        sheet.classList.add('vn-sheet-in');
    }
    function closeSheet() {
        document.getElementById('vn-sheet-mask').classList.add('vn-hidden');
        document.getElementById('vn-sheet').classList.add('vn-hidden');
    }

    function openSaySheet(e) {
        e?.stopPropagation();
        openSheet('自定义发言', (body) => {
            body.innerHTML = `
              <textarea class="vn-input vn-textarea" id="vn-say-input" rows="3" placeholder="想说什么、想做什么……"></textarea>
              <button class="vn-slat vn-slat-primary" id="vn-say-send">发送</button>`;
            body.querySelector('#vn-say-send').addEventListener('click', () => {
                const v = body.querySelector('#vn-say-input').value.trim();
                if (!v) return;
                closeSheet();
                sendAsUser(v);
            });
        });
    }

    function openVisitSheet(e) {
        e?.stopPropagation();
        const chars = settings().characters;
        openSheet('拜访角色', (body) => {
            if (!chars.length) {
                body.innerHTML = '<div class="vn-empty">还没有设置角色。到「设置 → 角色」里添加角色和立绘。</div>';
                return;
            }
            let picked = null;
            const chipWrap = document.createElement('div');
            chipWrap.className = 'vn-chips';
            chars.forEach(c => {
                const chip = document.createElement('button');
                chip.className = 'vn-chip';
                chip.textContent = c.name;
                chip.addEventListener('click', () => {
                    chipWrap.querySelectorAll('.vn-chip').forEach(x => x.classList.remove('vn-chip-on'));
                    chip.classList.add('vn-chip-on');
                    picked = c.name;
                });
                chipWrap.appendChild(chip);
            });
            body.appendChild(chipWrap);

            const giftRow = document.createElement('input');
            giftRow.className = 'vn-input';
            giftRow.placeholder = '礼物名称(仅送礼时填写,可留空)';
            body.appendChild(giftRow);

            const acts = document.createElement('div');
            acts.className = 'vn-visit-acts';
            const me = () => heroName();
            const defs = [
                ['偶遇', n => `${me()}在路上偶遇了${n}`],
                ['送礼', n => giftRow.value.trim() ? `${me()}送给${n}一份礼物:${giftRow.value.trim()}` : `${me()}给${n}送了一份礼物`],
                ['挑战', n => `${me()}对${n}发起了挑战`],
                ['登门拜访', n => `${me()}登门拜访${n}`],
            ];
            defs.forEach(([label, tpl]) => {
                const b = document.createElement('button');
                b.className = 'vn-slat';
                b.textContent = label;
                b.addEventListener('click', () => {
                    if (!picked) { toast('先选一个角色', 'warning'); return; }
                    closeSheet();
                    sendAsUser(tpl(picked));
                });
                acts.appendChild(b);
            });
            body.appendChild(acts);
        });
    }

    function openMoveSheet(e) {
        e?.stopPropagation();
        const locs = settings().locations;
        openSheet('移动', (body) => {
            const chipWrap = document.createElement('div');
            chipWrap.className = 'vn-chips';
            locs.forEach(loc => {
                const chip = document.createElement('button');
                chip.className = 'vn-chip';
                chip.textContent = loc;
                chip.addEventListener('click', () => { closeSheet(); sendAsUser(`${heroName()}去${loc}`); });
                chipWrap.appendChild(chip);
            });
            body.appendChild(chipWrap);
            if (!locs.length) {
                const tip = document.createElement('div');
                tip.className = 'vn-empty';
                tip.textContent = '还没有设置地点。可以在「设置 → 地图」添加,或直接输入:';
                body.appendChild(tip);
            }
            const row = document.createElement('div');
            row.className = 'vn-row';
            row.innerHTML = `<input class="vn-input" id="vn-move-input" placeholder="自定义地点">
                             <button class="vn-slat vn-slat-primary" id="vn-move-go">前往</button>`;
            body.appendChild(row);
            row.querySelector('#vn-move-go').addEventListener('click', () => {
                const v = row.querySelector('#vn-move-input').value.trim();
                if (!v) return;
                closeSheet();
                sendAsUser(`${heroName()}去${v}`);
            });
        });
    }

    // ------------------------------------------------------------------
    // 发送 & 重试(只代替用户发提示词,不注入任何内容)
    // ------------------------------------------------------------------
    function sendViaTextarea(text) {
        const ta = document.getElementById('send_textarea');
        const btn = document.getElementById('send_but');
        if (!ta || !btn) { toast('找不到酒馆输入框', 'error'); return; }
        ta.value = text;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        btn.click();
    }
    function sendAsUser(text) {
        hideMenu();
        state.failed = false;
        showLoading(true);
        document.getElementById('vn-text').textContent = '';
        setNameplate('旁白');
        sendViaTextarea(text);
        toast('已发送:' + text, 'info');
    }
    function doRetry() {
        state.failed = false;
        hideMenu();
        showLoading(true);
        const btn = document.getElementById('option_regenerate');
        if (btn) btn.click();               // 酒馆原生"重新生成"
        else sendViaTextarea('/regenerate'); // 兜底
    }

    function showLoading(on) {
        document.getElementById('vn-loading')?.classList.toggle('vn-hidden', !on);
    }

    // ------------------------------------------------------------------
    // 与酒馆事件对接
    // ------------------------------------------------------------------
    function applyParsed(raw) {
        const before = availableCount();
        const parsed = parseMessage(raw);
        state.segments = parsed.segments;
        state.choices = parsed.choices;
        // 立刻为出现的 <bg:> 触发 NovelAI 生成并入库
        for (const seg of state.segments) if (seg.bg) queueBackground(seg.bg);
        const after = availableCount();

        if (state.segIndex === -1 && after > 0) {
            showSegment(0); // 第一段自动放出
        } else if (state.waitingForMore && after > before && state.segIndex + 1 < after) {
            state.waitingForMore = false;
            showSegment(state.segIndex + 1);
        }
        updateContinueHint();
    }

    function onGenerationStarted(type, _opts, dryRun) {
        if (!state.open) return;
        if (dryRun) return;
        if (type === 'quiet' || type === 'impersonate') return; // 静默/代写生成不影响演出
        state.cycleActive = true;
        state.isGenerating = true;
        state.sawMessage = false;
        state.failed = false;
        state.segments = [];
        state.choices = [];
        state.segIndex = -1;
        state.waitingForMore = false;
        hideMenu();
        showLoading(true);
        setNameplate('旁白');
        document.getElementById('vn-text').textContent = '';
        document.getElementById('vn-continue').classList.add('vn-hidden');
    }

    function onStreamToken(text) {
        if (!state.open || !state.isGenerating) return;
        if (typeof text !== 'string') return;
        applyParsed(text);
    }

    function onMessageReceived(id) {
        if (!state.open) return;
        const mes = ctx.chat?.[id];
        if (!mes || mes.is_user || mes.is_system) return;
        state.sawMessage = true;
        state.isGenerating = false;
        applyParsed(mes.mes);
        showLoading(false);
    }

    function onGenerationEnded() {
        if (!state.open) return;
        if (!state.cycleActive) return; // 静默生成等,不处理
        state.cycleActive = false;
        state.isGenerating = false;
        showLoading(false);

        if (state.sawMessage) {
            // 正常收到消息:用最终文本重解析(含选项)
            applyParsed(latestAiText() ?? '');
        } else if (!state.segments.length) {
            // 什么都没生成出来 → 失败,只提示重试,禁止模板兜底
            state.failed = true;
            showMenu();
            return;
        }
        // 中途手动停止:保留已流出的片段,最后一段此时视为完整
        if (state.segIndex === -1 && state.segments.length) showSegment(0);
        updateContinueHint();
    }

    function latestAiText() {
        const chat = ctx.chat || [];
        for (let i = chat.length - 1; i >= 0; i--) {
            const m = chat[i];
            if (m && !m.is_user && !m.is_system) return m.mes;
        }
        return null;
    }

    function loadLastMessage() {
        state.isGenerating = false;
        state.cycleActive = false;
        state.failed = false;
        state.segments = [];
        state.choices = [];
        state.segIndex = -1;
        state.waitingForMore = false;
        showLoading(false);
        const text = latestAiText();
        if (!text) { emptyStart(); return; } // 开局界面:同回合菜单,只是没有三个选项

        const parsed = parseMessage(text);
        state.segments = parsed.segments;
        state.choices = parsed.choices;
        for (const seg of state.segments) if (seg.bg) queueBackground(seg.bg);
        if (!state.segments.length) { emptyStart(); return; }

        const last = state.segments.length - 1;
        syncSceneToIndex(last);        // 把最近的一次 <bg>/<bgm> 状态补上
        showSegment(last);             // 停在最后一段,再点一下出菜单
    }

    // 跳转到第 i 段时,回溯应用最近一次出现的背景与 BGM
    function syncSceneToIndex(i) {
        let bg = null, bgm = null;
        for (let k = 0; k <= i && k < state.segments.length; k++) {
            if (state.segments[k].bg) bg = state.segments[k].bg;
            if (state.segments[k].bgm) bgm = state.segments[k].bgm;
        }
        if (bg) applyBackground(hashStr(bg.toLowerCase().replace(/\s+/g, ' ').trim()));
        if (bgm) switchBgmByState(bgm);
    }
    function emptyStart() {
        setNameplate('旁白');
        showSprite(null);
        document.getElementById('vn-text').textContent = '';
        state.choices = [];
        showMenu();
    }

    // ------------------------------------------------------------------
    // 设置子界面
    // ------------------------------------------------------------------
    function openSettings() {
        const page = document.getElementById('vn-settings');
        page.classList.remove('vn-hidden');
        page.classList.remove('vn-settings-in');
        void page.offsetWidth;
        page.classList.add('vn-settings-in');
        const active = document.querySelector('.vn-tab.vn-tab-active');
        renderSettingsTab(active ? active.dataset.tab : 'chars');
    }
    function closeSettings() {
        document.getElementById('vn-settings').classList.add('vn-hidden');
    }

    function renderSettingsTab(tab) {
        const body = document.getElementById('vn-settings-body');
        body.innerHTML = '';
        if (tab === 'chars') renderCharsTab(body);
        else if (tab === 'bgm') renderBgmTab(body);
        else if (tab === 'nai') renderNaiTab(body);
        else if (tab === 'map') renderMapTab(body);
        else if (tab === 'general') renderGeneralTab(body);
        else if (tab === 'format') renderFormatTab(body);
    }

    // ---- 角色 ----
    function renderCharsTab(body) {
        const s = settings();
        body.innerHTML = `
          <div class="vn-card">
            <div class="vn-card-title">添加角色</div>
            <input class="vn-input" id="vn-char-name" placeholder="角色全名(与正文【】里一致)">
            <input class="vn-input" id="vn-char-sub" placeholder="名牌副标(可选,如 ULYSSES / 尤利西斯)">
            <label class="vn-file-btn">选择立绘图片<input type="file" id="vn-char-file" accept="image/*" hidden></label>
            <div class="vn-file-name" id="vn-char-file-name">未选择图片</div>
            <button class="vn-slat vn-slat-primary" id="vn-char-add">添加角色</button>
          </div>
          <div class="vn-card-title">角色栏</div>
          <div id="vn-char-list" class="vn-grid"></div>`;
        let pickedFile = null;
        body.querySelector('#vn-char-file').addEventListener('change', (e) => {
            pickedFile = e.target.files?.[0] || null;
            body.querySelector('#vn-char-file-name').textContent = pickedFile ? pickedFile.name : '未选择图片';
        });
        body.querySelector('#vn-char-add').addEventListener('click', async () => {
            const name = body.querySelector('#vn-char-name').value.trim();
            if (!name) { toast('请填角色名', 'warning'); return; }
            if (!pickedFile) { toast('请选择立绘图片', 'warning'); return; }
            if (s.characters.some(c => c.name === name)) { toast('这个名字已存在', 'warning'); return; }
            const id = uid();
            const subtitle = body.querySelector('#vn-char-sub').value.trim();
            await idbPut('sprites', id, pickedFile);
            s.characters.push({ id, name, subtitle });
            saveSettings();
            toast(`已添加角色:${name}`, 'success');
            renderCharsTab(body);
        });
        const list = body.querySelector('#vn-char-list');
        if (!s.characters.length) list.innerHTML = '<div class="vn-empty">暂无角色。路人不会被自动加入,只有这里添加过的角色才有立绘。</div>';
        s.characters.forEach(async (c) => {
            const card = document.createElement('div');
            card.className = 'vn-char-card';
            card.innerHTML = `<div class="vn-char-thumb"></div>
                <div class="vn-char-name">${esc(c.name)}</div>
                <div class="vn-row">
                  <label class="vn-mini-btn">换图<input type="file" accept="image/*" hidden></label>
                  <button class="vn-mini-btn vn-mini-danger">删除</button>
                </div>`;
            list.appendChild(card);
            const url = await getSpriteUrl(c.id);
            if (url) card.querySelector('.vn-char-thumb').style.backgroundImage = `url("${url}")`;
            card.querySelector('input[type=file]').addEventListener('change', async (e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                await idbPut('sprites', c.id, f);
                if (spriteUrlCache.has(c.id)) { URL.revokeObjectURL(spriteUrlCache.get(c.id)); spriteUrlCache.delete(c.id); }
                toast('立绘已更新', 'success');
                renderCharsTab(body);
            });
            card.querySelector('.vn-mini-danger').addEventListener('click', async () => {
                await idbDel('sprites', c.id);
                s.characters = s.characters.filter(x => x.id !== c.id);
                saveSettings();
                renderCharsTab(body);
            });
        });
    }

    // ---- 音乐 ----
    function renderBgmTab(body) {
        const s = settings();
        body.innerHTML = `
          <div class="vn-card">
            <div class="vn-card-title">添加 BGM</div>
            <label class="vn-file-btn">选择音频文件<input type="file" id="vn-bgm-file" accept="audio/*" hidden></label>
            <div class="vn-file-name" id="vn-bgm-file-name">未选择音频</div>
            <input class="vn-input" id="vn-bgm-name" placeholder="曲名(可留空,自动用文件名)">
            <input class="vn-input" id="vn-bgm-state" placeholder="播放状态关键词,如:日常 / 战斗 / 悲伤(正文里用 &lt;bgm:日常&gt; 切换)">
            <label class="vn-check"><input type="checkbox" id="vn-bgm-default"> 设为默认曲(打开文游时循环播放)</label>
            <button class="vn-slat vn-slat-primary" id="vn-bgm-add">添加</button>
          </div>
          <div class="vn-card">
            <div class="vn-card-title">音量</div>
            <input type="range" id="vn-bgm-vol" min="0" max="1" step="0.05" value="${Number(s.bgmVolume) || 0.6}">
          </div>
          <div class="vn-card-title">曲目列表</div>
          <div id="vn-bgm-list"></div>`;
        let pickedFile = null;
        body.querySelector('#vn-bgm-file').addEventListener('change', (e) => {
            pickedFile = e.target.files?.[0] || null;
            body.querySelector('#vn-bgm-file-name').textContent = pickedFile ? pickedFile.name : '未选择音频';
        });
        body.querySelector('#vn-bgm-vol').addEventListener('input', (e) => {
            s.bgmVolume = Number(e.target.value);
            audio.volume = s.bgmVolume;
            saveSettings();
        });
        body.querySelector('#vn-bgm-add').addEventListener('click', async () => {
            if (!pickedFile) { toast('请选择音频文件', 'warning'); return; }
            const id = uid();
            const name = body.querySelector('#vn-bgm-name').value.trim() || pickedFile.name.replace(/\.[^.]+$/, '');
            const st = body.querySelector('#vn-bgm-state').value.trim();
            const isDefault = body.querySelector('#vn-bgm-default').checked;
            await idbPut('bgm', id, pickedFile);
            if (isDefault) s.bgm.forEach(t => t.isDefault = false);
            s.bgm.push({ id, name, state: st, isDefault });
            saveSettings();
            toast(`已添加 BGM:${name}`, 'success');
            renderBgmTab(body);
        });
        const list = body.querySelector('#vn-bgm-list');
        if (!s.bgm.length) list.innerHTML = '<div class="vn-empty">暂无曲目。</div>';
        s.bgm.forEach(t => {
            const row = document.createElement('div');
            row.className = 'vn-bgm-row';
            row.innerHTML = `
              <div class="vn-bgm-info">
                <div class="vn-bgm-name">${esc(t.name)} ${t.isDefault ? '<span class="vn-tag">默认</span>' : ''}</div>
                <input class="vn-input vn-input-sm vn-bgm-state-edit" value="${esc(t.state || '')}" placeholder="状态关键词">
              </div>
              <div class="vn-row">
                <button class="vn-mini-btn vn-bgm-play">试听</button>
                <button class="vn-mini-btn vn-bgm-def">默认</button>
                <button class="vn-mini-btn vn-mini-danger vn-bgm-del">删除</button>
              </div>`;
            list.appendChild(row);
            row.querySelector('.vn-bgm-state-edit').addEventListener('change', (e) => {
                t.state = e.target.value.trim();
                saveSettings();
            });
            row.querySelector('.vn-bgm-play').addEventListener('click', () => { userPaused = false; playBgmTrack(t); });
            row.querySelector('.vn-bgm-def').addEventListener('click', () => {
                s.bgm.forEach(x => x.isDefault = false);
                t.isDefault = true;
                saveSettings();
                renderBgmTab(body);
            });
            row.querySelector('.vn-bgm-del').addEventListener('click', async () => {
                await idbDel('bgm', t.id);
                if (currentBgmId === t.id) { stopBgm(); currentBgmId = null; }
                s.bgm = s.bgm.filter(x => x.id !== t.id);
                saveSettings();
                renderBgmTab(body);
            });
        });
    }

    // ---- 背景 AI ----
    function renderNaiTab(body) {
        const s = settings();
        const n = s.nai;
        body.innerHTML = `
          <div class="vn-card">
            <label class="vn-check"><input type="checkbox" id="vn-nai-en" ${n.enabled ? 'checked' : ''}> 启用 NovelAI 自动生成背景</label>
            <div class="vn-hint">酒馆 AI 在正文里输出 &lt;bg:english prompt&gt; 的瞬间,插件就调用 NovelAI 生成并存入本地数据库;当你读到那一段时自动淡入背景。提示词不会显示在正文里,已生成过的场景直接复用缓存。</div>
          </div>
          <div class="vn-card">
            <div class="vn-card-title">NovelAI 密钥</div>
            <input class="vn-input" id="vn-nai-key" type="password" placeholder="粘贴 NovelAI API Key(pst-…)">
            <button class="vn-slat" id="vn-nai-savekey">保存到酒馆密钥</button>
            <div class="vn-hint">密钥保存在酒馆服务端 secrets 里(与酒馆自带 NovelAI 接入共用),浏览器不会直连 NovelAI。已经在酒馆里配置过 NovelAI 的话可以跳过。</div>
          </div>
          <div class="vn-card">
            <div class="vn-card-title">生成参数</div>
            <label class="vn-field">模型
              <select class="vn-input" id="vn-nai-model">
                ${['nai-diffusion-4-5-full', 'nai-diffusion-4-full', 'nai-diffusion-3', 'nai-diffusion-furry-3']
                    .map(m => `<option value="${m}" ${n.model === m ? 'selected' : ''}>${m}</option>`).join('')}
              </select></label>
            <div class="vn-row">
              <label class="vn-field">宽<input class="vn-input" id="vn-nai-w" type="number" value="${n.width}"></label>
              <label class="vn-field">高<input class="vn-input" id="vn-nai-h" type="number" value="${n.height}"></label>
            </div>
            <div class="vn-row">
              <label class="vn-field">步数<input class="vn-input" id="vn-nai-steps" type="number" value="${n.steps}"></label>
              <label class="vn-field">引导<input class="vn-input" id="vn-nai-scale" type="number" step="0.5" value="${n.scale}"></label>
            </div>
            <label class="vn-field">固定前缀提示词<input class="vn-input" id="vn-nai-prefix" value="${esc(n.prefix)}"></label>
            <label class="vn-field">负面提示词<input class="vn-input" id="vn-nai-neg" value="${esc(n.negative)}"></label>
          </div>
          <div class="vn-row">
            <button class="vn-slat vn-slat-primary" id="vn-nai-test">测试生成(street, night)</button>
            <button class="vn-slat vn-slat-danger" id="vn-nai-clear">清空背景缓存</button>
          </div>
          <div class="vn-hint" id="vn-nai-status"></div>`;
        const bind = (id, key, num) => body.querySelector(id).addEventListener('change', (e) => {
            n[key] = num ? Number(e.target.value) : e.target.value;
            saveSettings();
        });
        body.querySelector('#vn-nai-en').addEventListener('change', (e) => { n.enabled = e.target.checked; saveSettings(); });
        bind('#vn-nai-model', 'model');
        bind('#vn-nai-w', 'width', true);
        bind('#vn-nai-h', 'height', true);
        bind('#vn-nai-steps', 'steps', true);
        bind('#vn-nai-scale', 'scale', true);
        bind('#vn-nai-prefix', 'prefix');
        bind('#vn-nai-neg', 'negative');
        body.querySelector('#vn-nai-savekey').addEventListener('click', async () => {
            const k = body.querySelector('#vn-nai-key').value.trim();
            if (!k) { toast('先粘贴密钥', 'warning'); return; }
            try { await saveNaiKey(k); toast('密钥已保存', 'success'); body.querySelector('#vn-nai-key').value = ''; }
            catch (err) { toast('保存失败:' + err.message, 'error'); }
        });
        body.querySelector('#vn-nai-test').addEventListener('click', async () => {
            const st = body.querySelector('#vn-nai-status');
            st.textContent = '生成中……';
            try {
                const blob = await naiGenerate('street, night, rain, neon lights');
                const hash = hashStr('street, night, rain, neon lights');
                await idbPut('backgrounds', hash, blob);
                bgUrlCache.set(hash, URL.createObjectURL(blob));
                st.innerHTML = '';
                const img = document.createElement('img');
                img.src = bgUrlCache.get(hash);
                img.className = 'vn-test-img';
                st.appendChild(img);
                toast('测试成功', 'success');
            } catch (err) {
                st.textContent = '测试失败:' + (err?.message || err);
            }
        });
        body.querySelector('#vn-nai-clear').addEventListener('click', async () => {
            await idbClear('backgrounds');
            for (const url of bgUrlCache.values()) URL.revokeObjectURL(url);
            bgUrlCache.clear();
            bgJobs.clear();
            toast('背景缓存已清空', 'success');
        });
    }

    // ---- 地图 ----
    function renderMapTab(body) {
        const s = settings();
        body.innerHTML = `
          <div class="vn-card">
            <div class="vn-card-title">添加地点</div>
            <div class="vn-row">
              <input class="vn-input" id="vn-loc-input" placeholder="地点名,如:卧室 / 酒馆 / 城门">
              <button class="vn-slat vn-slat-primary" id="vn-loc-add">添加</button>
            </div>
            <div class="vn-hint">移动只是代替你发送提示词,例如:${esc(heroName())}去卧室。</div>
          </div>
          <div class="vn-card-title">地图地点</div>
          <div class="vn-chips" id="vn-loc-list"></div>`;
        body.querySelector('#vn-loc-add').addEventListener('click', () => {
            const v = body.querySelector('#vn-loc-input').value.trim();
            if (!v || s.locations.includes(v)) return;
            s.locations.push(v);
            saveSettings();
            renderMapTab(body);
        });
        const list = body.querySelector('#vn-loc-list');
        if (!s.locations.length) list.innerHTML = '<div class="vn-empty">暂无地点。</div>';
        s.locations.forEach(loc => {
            const chip = document.createElement('span');
            chip.className = 'vn-chip vn-chip-static';
            chip.innerHTML = `${esc(loc)} <button class="vn-chip-x">✕</button>`;
            chip.querySelector('.vn-chip-x').addEventListener('click', () => {
                s.locations = s.locations.filter(x => x !== loc);
                saveSettings();
                renderMapTab(body);
            });
            list.appendChild(chip);
        });
    }

    // ---- 通用 ----
    function renderGeneralTab(body) {
        const s = settings();
        body.innerHTML = `
          <div class="vn-card">
            <label class="vn-field">主角名(拜访/移动时使用,留空则用酒馆 persona 名)
              <input class="vn-input" id="vn-g-hero" value="${esc(s.protagonist)}" placeholder="${esc(ctx.name1 || '')}"></label>
            <label class="vn-field">每次点击显示字数(默认 50)
              <input class="vn-input" id="vn-g-chars" type="number" min="10" max="200" value="${s.charsPerTap}"></label>
            <label class="vn-field">打字机速度(毫秒/字,越小越快)
              <input class="vn-input" id="vn-g-speed" type="number" min="5" max="120" value="${s.typeSpeedMs}"></label>
            <label class="vn-field">正文字号倍率
              <input class="vn-input" id="vn-g-scale" type="number" min="0.7" max="1.6" step="0.05" value="${s.textScale}"></label>
            <label class="vn-check"><input type="checkbox" id="vn-g-narr" ${s.narratorPlate ? 'checked' : ''}> 旁白也显示【旁白】名牌</label>
            <label class="vn-check"><input type="checkbox" id="vn-g-ast" ${s.stripAsterisks ? 'checked' : ''}> 清除正文里的 markdown 星号</label>
          </div>`;
        body.querySelector('#vn-g-hero').addEventListener('change', e => { s.protagonist = e.target.value; saveSettings(); });
        body.querySelector('#vn-g-chars').addEventListener('change', e => { s.charsPerTap = Number(e.target.value) || 50; saveSettings(); });
        body.querySelector('#vn-g-speed').addEventListener('change', e => { s.typeSpeedMs = Number(e.target.value) || 22; saveSettings(); });
        body.querySelector('#vn-g-scale').addEventListener('change', e => {
            s.textScale = Number(e.target.value) || 1;
            saveSettings();
            document.documentElement.style.setProperty('--vn-text-scale', s.textScale);
        });
        body.querySelector('#vn-g-narr').addEventListener('change', e => { s.narratorPlate = e.target.checked; saveSettings(); });
        body.querySelector('#vn-g-ast').addEventListener('change', e => { s.stripAsterisks = e.target.checked; saveSettings(); });
    }

    // ---- 格式参考(缝进预设用)----
    const FORMAT_TEXT = `【文游输出格式】(把这段缝进你的预设/世界书,插件只负责按此格式演出)

1. 全文禁止使用任何双引号(“ ” "),台词直接书写,不加引号。
2. 每一段必须以说话者开头,格式为【角色全名】,旁白统一写【旁白】。
   【】内只能是角色全名,禁止加身份、称号或修饰,例如禁止【学生 小白】,只能写【小白】。
   未被用户设置过的路人尽量并入旁白叙述,不要给路人单独的【】段落。
3. 场景发生变化时,在该场景第一段文字之前,单独输出一个背景标签:
   <bg:场景的英文danbooru风格提示词>
   例如:<bg:street, night, rain, neon lights>
   只描述场景与氛围,禁止出现人物,英文,逗号分隔。同一场景不要重复输出。
4. 需要切换音乐氛围时输出:<bgm:状态名>,状态名必须与用户配置一致(例如 日常/战斗/悲伤)。没有合适状态就不输出。
5. 正文结束后,输出三个供主角选择的行动选项,格式:
   <choice>选项一的内容</choice>
   <choice>选项二的内容</choice>
   <choice>选项三的内容</choice>
6. 除 <bg:> <bgm:> <choice> 外,禁止输出任何其他尖括号内容;尖括号内的内容一律不会显示给读者。
7. 保持你原本的文风,以上仅为排版格式要求。`;

    function renderFormatTab(body) {
        body.innerHTML = `
          <div class="vn-hint">插件不改写模型输出,只按下面这套格式演出。把这段复制进你的预设(或世界书常驻条目),模型照着写,皮肤就能正确切段、换背景、切 BGM、生成选项。</div>
          <textarea class="vn-input vn-textarea vn-format-box" rows="18" readonly>${esc(FORMAT_TEXT)}</textarea>
          <button class="vn-slat vn-slat-primary" id="vn-fmt-copy">复制格式说明</button>`;
        body.querySelector('#vn-fmt-copy').addEventListener('click', async () => {
            try { await navigator.clipboard.writeText(FORMAT_TEXT); toast('已复制', 'success'); }
            catch {
                const ta = body.querySelector('textarea');
                ta.select();
                document.execCommand('copy');
                toast('已复制', 'success');
            }
        });
    }

    // ------------------------------------------------------------------
    // 启动入口:魔杖菜单 + 扩展设置面板里的按钮
    // ------------------------------------------------------------------
    function addLaunchers() {
        // 魔杖菜单
        const menu = document.getElementById('extensionsMenu');
        if (menu && !document.getElementById('vn-wand-launch')) {
            const item = document.createElement('div');
            item.id = 'vn-wand-launch';
            item.className = 'list-group-item flex-container flexGap5 interactable';
            item.tabIndex = 0;
            item.innerHTML = '<div class="fa-solid fa-masks-theater extensionsMenuExtensionButton"></div><span>文游模式</span>';
            menu.appendChild(item);
        }
        // 扩展设置页(只放入口按钮,真正的设置在文游子界面里)
        const panel = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (panel && !document.getElementById('vn-ext-block')) {
            const block = document.createElement('div');
            block.id = 'vn-ext-block';
            block.innerHTML = `
              <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                  <b>文游皮肤 VN Skin</b>
                  <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                  <div class="flex-container">
                    <div class="menu_button" id="vn-ext-open">打开文游界面</div>
                    <div class="menu_button" id="vn-ext-settings">打开文游设置</div>
                  </div>
                  <small>角色立绘、BGM、NovelAI 背景等都在文游界面内的整页设置里配置。</small>
                </div>
              </div>`;
            panel.appendChild(block);
            // 注意:这里不直接绑事件——其他扩展常用 innerHTML+= 往同一面板加内容,
            // 会把兄弟元素连同事件整个销毁重建。点击统一走 document 捕获委托。
        }
    }

    // ------------------------------------------------------------------
    // 初始化
    // ------------------------------------------------------------------
    // ------------------------------------------------------------------
    // 启动加固:失败必须可见,入口必须至少有一个
    // ------------------------------------------------------------------
    function fatalBanner(msg) {
        console.error('[VN Skin]', msg);
        try { if (window.toastr) toastr.error(msg, '文游皮肤'); } catch { /* ignore */ }
        if (document.getElementById('vn-fatal')) return;
        const div = document.createElement('div');
        div.id = 'vn-fatal';
        div.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:999999;background:#7a1f1f;color:#fff;padding:10px 12px;border-radius:8px;font-size:13px;line-height:1.5;';
        div.textContent = '文游皮肤加载失败:' + msg;
        div.addEventListener('click', () => div.remove());
        (document.body || document.documentElement).appendChild(div);
    }

    // 保证入口:魔杖菜单注入失败时,挂一个悬浮按钮兜底
    function ensureLauncher() {
        addLaunchers();
        if (document.getElementById('vn-wand-launch') || document.getElementById('vn-float-launch')) return;
        const btn = document.createElement('div');
        btn.id = 'vn-float-launch';
        btn.textContent = '文游';
        btn.title = '打开文游模式';
        btn.style.cssText = 'position:fixed;right:10px;bottom:120px;z-index:99989;width:44px;height:44px;border-radius:50%;'
            + 'background:#b8382d;color:#f4ecdc;display:flex;align-items:center;justify-content:center;'
            + 'font-size:13px;font-weight:700;box-shadow:0 2px 10px rgba(0,0,0,.45);cursor:pointer;';
        btn.addEventListener('click', openVN);
        document.body.appendChild(btn);
        console.warn('[VN Skin] 未找到魔杖菜单,已改用悬浮按钮入口');
    }

    function registerSlashCommand() {
        try {
            const P = ctx.SlashCommandParser, C = ctx.SlashCommand;
            if (P?.addCommandObject && C?.fromProps) {
                P.addCommandObject(C.fromProps({
                    name: 'vn',
                    callback: () => { openVN(); return ''; },
                    helpString: '打开文游模式(文游皮肤 VN Skin)',
                }));
            }
        } catch (e) { console.warn('[VN Skin] 斜杠命令注册失败(不影响使用)', e); }
    }

    function init() {
        try {
            ctx = SillyTavern.getContext();
            settings(); // 初始化默认值
            document.documentElement.style.setProperty('--vn-text-scale', settings().textScale);
            buildOverlay();
            installDelegatedClicks();
            registerSlashCommand();
        } catch (e) {
            fatalBanner(String(e?.message || e));
            throw e;
        }

        // 入口注入:菜单可能晚于扩展脚本出现,反复重试,最终兜底悬浮按钮
        addLaunchers();
        let tries = 0;
        const retry = setInterval(() => {
            tries++;
            addLaunchers();
            if (document.getElementById('vn-wand-launch') || tries >= 10) {
                clearInterval(retry);
                if (tries >= 10) ensureLauncher();
            }
        }, 1000);

        const et = ctx.event_types || {};
        const on = (name, fn) => { if (name) ctx.eventSource.on(name, fn); };

        on(et.APP_READY, addLaunchers);
        on(et.GENERATION_STARTED, onGenerationStarted);
        on(et.GENERATION_ENDED, onGenerationEnded);
        on(et.GENERATION_STOPPED, onGenerationEnded);
        on(et.STREAM_TOKEN_RECEIVED || 'stream_token_received', onStreamToken);
        on(et.MESSAGE_RECEIVED, onMessageReceived);
        on(et.MESSAGE_SWIPED, () => state.open && loadLastMessage());
        on(et.MESSAGE_EDITED, () => state.open && !state.isGenerating && loadLastMessage());
        on(et.MESSAGE_UPDATED, () => state.open && !state.isGenerating && loadLastMessage());
        on(et.CHAT_CHANGED, () => {
            bgJobs.clear();
            if (state.open) loadLastMessage();
        });

        console.log('[VN Skin] 文游皮肤已加载');
    }

    // 等酒馆就绪:轮询 SillyTavern 全局对象,超时则明确报错(而不是无声失败)
    (function waitReady() {
        if (window.SillyTavern?.getContext) {
            try { jQuery(() => init()); } catch { init(); }
            return;
        }
        let waited = 0;
        const t = setInterval(() => {
            waited += 500;
            if (window.SillyTavern?.getContext) { clearInterval(t); init(); return; }
            if (waited >= 30000) {
                clearInterval(t);
                fatalBanner('等不到 SillyTavern.getContext(),你的酒馆版本可能过旧,请升级到 1.10.5 以上');
            }
        }, 500);
    })();
})();
