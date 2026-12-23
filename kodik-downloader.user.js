// ==UserScript==
// @name         Kodik Downloader
// @namespace    https://github.com/quonaro/kodik-downloader
// @version      2.2.0
// @description  Кнопка скачивания для Kodik-плеера: HLS-серии сохраняются в .ts (max доступное качество, выбранная озвучка). Отмена и продолжение после прерывания.
// @author       quonaro
// @match        *://*/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ---------- helpers ----------

  const decodeSrc = (t) => {
    // Тот же алгоритм, что в app.player.js у Kodik: сдвиг букв на +18 и base64.
    let o = '';
    for (const ch of t) {
      if (/[A-Za-z]/.test(ch)) {
        let c = ch.charCodeAt(0) + 18;
        const lim = ch <= 'Z' ? 90 : 122;
        if (c > lim) c -= 26;
        o += String.fromCharCode(c);
      } else o += ch;
    }
    return atob(o);
  };

  const sanitize = (s) => (s || '').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- хранилище сегментов (для продолжения после прерывания) ----------

  const DB_NAME = 'kodik-downloader';
  const STORE = 'segments';
  let dbPromise = null;

  const openDB = () => {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }).catch(() => null);
    return dbPromise;
  };

  const idb = (mode, fn) =>
    openDB().then((db) => {
      if (!db) return null;
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req ? req.result : null);
        tx.onerror = () => reject(tx.error);
      });
    });

  const segKey = (prefix, i) => `${prefix}${i}`;

  // ---------- kodik page state ----------

  const getEpisodeSelect = () => document.querySelector('.serial-series-box select');
  const getSeasonSelect = () => document.querySelector('.serial-seasons-box select');
  const getTranslationSelect = () => document.querySelector('.serial-translations-box select');

  const currentTranslation = () => {
    const s = getTranslationSelect();
    return s ? s.options[s.selectedIndex]?.dataset.title || '' : '';
  };

  const currentSeason = () => {
    const s = getSeasonSelect();
    return s ? s.options[s.selectedIndex]?.value || '1' : '1';
  };

  const currentEpisode = () => {
    const s = getEpisodeSelect();
    return s ? s.options[s.selectedIndex]?.value || '1' : '1';
  };

  const episodeOption = (ep) => {
    const s = getEpisodeSelect();
    if (!s) return null;
    return [...s.options].find((o) => o.value === String(ep)) || null;
  };

  // качество берём из самого плеера: пункты меню вида «720p HD»
  const scanPlayerQualities = () => {
    const found = new Set();
    let current = null;
    const roots = [...document.querySelectorAll('.player_box, .fp-ui, .fp-controls, #kodik_player, [class*="player"]')];
    const scan = (root) => {
      root.querySelectorAll('*').forEach((el) => {
        if (el.children.length) return;
        const m = (el.textContent || '').trim().match(/^(\d{3,4})p(?:\s*(?:HD|FHD|SD|UHD))?$/i);
        if (!m) return;
        found.add(m[1]);
        if (/active|selected|current/i.test(el.className || '')) current = m[1];
      });
    };
    (roots.length ? roots : [document]).forEach(scan);
    return { qualities: [...found].sort((a, b) => b - a), current };
  };

  const knownQualities = new Set();

  async function getStreamUrl(hash, id, quality) {
    if (!hash || !id) throw new Error('нет hash/id серии (страница ещё не догрузилась?)');
    const body = new URLSearchParams({
      d: window.domain || location.hostname,
      d_sign: window.d_sign || '',
      pd: window.pd || location.hostname,
      pd_sign: window.pd_sign || '',
      ref: window.ref || '',
      ref_sign: window.ref_sign || '',
      bad_user: 'false',
      cdn_is_working: 'true',
      type: 'seria',
      hash,
      id,
    });
    const r = await fetch('/ftor', {
      method: 'POST',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      body,
    });
    if (!r.ok) throw new Error('ftor: HTTP ' + r.status);
    const j = await r.json();
    const links = j.links || {};
    const qualities = Object.keys(links).map(Number).sort((a, b) => b - a);
    if (!qualities.length) throw new Error('нет доступных качеств');
    qualities.forEach((q) => knownQualities.add(String(q)));
    let q = quality && links[quality] ? quality : String(qualities[0]);
    return { url: decodeSrc(links[q][0].src), quality: q, qualities: qualities.map(String) };
  }

  // ---------- ядро скачивания ----------

  let activeJob = null; // { cancelled, controller }
  let stopQueue = false;

  const isBusy = () => !!activeJob;

  function cancelActive() {
    if (!activeJob) return;
    activeJob.cancelled = true;
    stopQueue = true;
    activeJob.controller.abort();
  }

  const saveBlob = (blob, name) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  };

  async function downloadEpisode(ep, quality, onProgress = () => {}) {
    if (activeJob) throw new Error('уже идёт скачивание');
    const opt = episodeOption(ep) || (getEpisodeSelect() ? null : { dataset: { hash: window.vInfo?.hash, id: window.vInfo?.id } });
    if (!opt) throw new Error('серия ' + ep + ' не найдена');

    const season = currentSeason();
    activeJob = { cancelled: false, controller: new AbortController() };

    try {
      const { url, quality: q } = await getStreamUrl(opt.dataset.hash, opt.dataset.id, quality);
      const manifest = await (await fetch(url)).text();
      const base = url.slice(0, url.lastIndexOf('/') + 1);
      const segs = manifest.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => new URL(l, base).href);
      if (!segs.length) throw new Error('пустой манифест');

      const prefix = `e${opt.dataset.id}-${sanitize(currentTranslation())}-${q}-`;
      const parts = new Array(segs.length);
      let done = 0, next = 0;

      // поднимаем ранее скачанные сегменты из IndexedDB
      for (let i = 0; i < segs.length; i++) {
        const buf = await idb('readonly', (s) => s.get(segKey(prefix, i))).catch(() => null);
        if (buf) {
          parts[i] = buf;
          done++;
        }
      }
      const resumed = done;
      onProgress({ phase: 'download', season, ep, done, total: segs.length, q, resumed });

      const worker = async () => {
        while (next < segs.length) {
          if (activeJob.cancelled) return;
          const i = next++;
          if (parts[i]) continue;
          for (let attempt = 0; ; attempt++) {
            try {
              const r = await fetch(segs[i], { signal: activeJob.controller.signal });
              if (!r.ok) throw new Error('HTTP ' + r.status);
              const buf = await r.arrayBuffer();
              parts[i] = buf;
              idb('readwrite', (s) => s.put(buf, segKey(prefix, i))).catch(() => {});
              break;
            } catch (e) {
              if (activeJob.cancelled) return;
              if (attempt >= 3) throw e;
              await sleep(800 * (attempt + 1));
            }
          }
          done++;
          onProgress({ phase: 'download', season, ep, done, total: segs.length, q, resumed });
        }
      };

      await Promise.all(Array.from({ length: 5 }, worker));

      if (activeJob.cancelled) {
        onProgress({ phase: 'cancelled', season, ep, done, total: segs.length });
        return { cancelled: true };
      }

      const blob = new Blob(parts, { type: 'video/mp2t' });
      const title = sanitize(document.title.replace(/\s*\[[^\]]*\]\s*$/, ''));
      saveBlob(blob, `${title} - S${season}E${String(ep).padStart(2, '0')} [${sanitize(currentTranslation())}] ${q}p.ts`);
      onProgress({ phase: 'done', season, ep, mb: Math.round(blob.size / 1048576) });
      for (let i = 0; i < segs.length; i++) idb('readwrite', (s) => s.delete(segKey(prefix, i))).catch(() => {});
      return { ok: true };
    } finally {
      activeJob = null;
    }
  }

  async function runQueue(from, to, quality, onProgress = () => {}) {
    const s = getEpisodeSelect();
    if (!s) throw new Error('список серий не найден');
    const eps = [...s.options].map((o) => parseInt(o.value, 10)).filter((n) => n >= from && n <= to).sort((a, b) => a - b);
    if (!eps.length) throw new Error('нет серий в диапазоне');
    for (const ep of eps) {
      stopQueue = false;
      try {
        await downloadEpisode(ep, quality, onProgress);
      } catch (e) {
        onProgress({ phase: 'error', season: currentSeason(), ep, message: e.message });
      }
      if (stopQueue) {
        stopQueue = false;
        onProgress({ phase: 'queue-stopped' });
        return;
      }
    }
    onProgress({ phase: 'queue-done' });
  }

  const progressText = (p) => {
    switch (p.phase) {
      case 'download':
        return `S${p.season}E${p.ep}: ${p.done}/${p.total} (${p.q}p)${p.resumed ? ` (+${p.resumed} из прошлого раза)` : ''}`;
      case 'cancelled':
        return `S${p.season}E${p.ep}: отменено на ${p.done}/${p.total}. Скачано сохранится — нажмите снова, чтобы продолжить.`;
      case 'done':
        return `S${p.season}E${p.ep}: готово (${p.mb} МБ)`;
      case 'error':
        return `S${p.season}E${p.ep}: ошибка — ${p.message}`;
      case 'queue-stopped':
        return 'Очередь остановлена';
      case 'queue-done':
        return 'Очередь завершена';
      default:
        return '';
    }
  };

  // ---------- UI внутри плеера ----------

  const CSS = `
    #kd-userscript{position:fixed;z-index:2147483647;right:0;top:0;bottom:0;width:300px;max-width:85vw;
      font:12px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#e8e8ee}
    #kd-panel{box-sizing:border-box;height:100%;display:flex;flex-direction:column;gap:12px;padding:14px;overflow-y:auto;
      background:rgba(16,16,22,.82);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);
      border-left:1px solid rgba(255,255,255,.08);box-shadow:-8px 0 30px rgba(0,0,0,.45)}
    #kd-panel h1{font-size:14px;font-weight:600;margin:0;letter-spacing:.2px;display:flex;align-items:center;gap:8px}
    #kd-panel .kd-logo{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:7px;
      background:linear-gradient(135deg,#6d5efc,#8b5cf6);box-shadow:0 0 12px rgba(139,92,246,.45)}
    #kd-panel .kd-logo svg{width:13px;height:13px}
    #kd-panel svg{width:13px;height:13px;flex:none}
    #kd-panel .kd-label{display:flex;align-items:center;gap:5px}
    #kd-panel .kd-label svg{width:11px;height:11px;opacity:.7}
    #kd-info{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.06);border-radius:10px;
      padding:10px;font-size:11.5px;color:#a8a8b8;line-height:1.5}
    #kd-info b{color:#e8e8ee;font-weight:600}
    .kd-label{font-size:10px;text-transform:uppercase;letter-spacing:.8px;color:#7c7c8c;margin:0 0 6px 2px}
    .kd-select{width:100%;padding:7px 9px;border-radius:9px;background:#1a1a24;color:#e8e8ee;
      border:1px solid rgba(255,255,255,.1);font:inherit;outline:none}
    .kd-select:focus{border-color:#8b5cf6}
    .kd-row{display:flex;gap:8px}
    .kd-btn{flex:1;display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:8px 10px;border-radius:9px;
      border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.06);color:#e8e8ee;font:inherit;cursor:pointer;transition:.15s}
    .kd-btn:hover{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.2)}
    .kd-btn.primary{background:linear-gradient(135deg,#6d5efc,#8b5cf6);border-color:transparent}
    .kd-btn.primary:hover{filter:brightness(1.1)}
    .kd-btn:disabled{opacity:.4;cursor:default}
    #kd-progress{display:flex;flex-direction:column;gap:6px;font-size:11.5px;color:#a8a8b8}
    #kd-bar{height:4px;border-radius:2px;background:rgba(255,255,255,.08);overflow:hidden;display:none}
    #kd-bar > i{display:block;height:100%;width:0;background:linear-gradient(90deg,#6d5efc,#8b5cf6);transition:width .25s}
    #kd-cancel{align-self:flex-start;display:none;align-items:center;gap:5px;padding:5px 10px;border-radius:8px;border:1px solid rgba(255,80,80,.35);
      background:rgba(255,60,60,.12);color:#ff9a9a;cursor:pointer;font:inherit;display:none}
    #kd-cancel:hover{background:rgba(255,60,60,.2)}
  `;

  const updateQualityOptions = (qSel, list, current) => {
    if (!list || !list.length) return;
    const prev = qSel.value;
    const opts = ['auto', ...list];
    qSel.innerHTML = opts.map((q) => (q === 'auto' ? '<option value="auto">Максимум</option>' : `<option value="${q}">${q}p</option>`)).join('');
    if (current && opts.includes(current)) qSel.value = current;
    else if (opts.includes(prev)) qSel.value = prev;
  };

  let ui = null;

  function ensureUI() {
    if (ui || !document.body) return ui;
    if (document.getElementById('kd-userscript')) return document.getElementById('kd-userscript');

    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    const root = document.createElement('div');
    root.id = 'kd-userscript';

    const panel = document.createElement('div');
    panel.id = 'kd-panel';
    panel.innerHTML = `
      <h1><span class="kd-logo"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg></span>Kodik Downloader</h1>
      <div id="kd-info"></div>
      <div>
        <div class="kd-label"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 21v-7"/><path d="M4 10V3"/><path d="M12 21v-9"/><path d="M12 8V3"/><path d="M20 21v-5"/><path d="M20 12V3"/><path d="M1 14h6"/><path d="M9 8h6"/><path d="M17 16h6"/></svg>Качество</div>
        <select id="kd-q" class="kd-select"><option value="auto">Максимум</option></select>
      </div>
      <div class="kd-row">
        <button id="kd-cur" class="kd-btn primary"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>Текущая серия</button>
        <button id="kd-all" class="kd-btn"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/></svg>Все серии…</button>
      </div>
      <div id="kd-progress">
        <div id="kd-bar"><i></i></div>
        <div id="kd-text"></div>
      </div>
      <button id="kd-cancel"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>Отменить</button>`;

    root.append(panel);
    document.body.appendChild(root);

    const info = panel.querySelector('#kd-info');
    const qSel = panel.querySelector('#kd-q');
    const bar = panel.querySelector('#kd-bar');
    const barFill = bar.querySelector('i');
    const text = panel.querySelector('#kd-text');
    const cancelBtn = panel.querySelector('#kd-cancel');
    const curBtn = panel.querySelector('#kd-cur');
    const allBtn = panel.querySelector('#kd-all');

    const setProgress = (t, ratio) => {
      text.textContent = t;
      if (typeof ratio === 'number') {
        bar.style.display = 'block';
        barFill.style.width = Math.round(ratio * 100) + '%';
      } else {
        bar.style.display = 'none';
      }
    };

    const refreshInfo = () => {
      const s = getEpisodeSelect();
      const ep = s ? `${currentEpisode()} / ${s.options.length}` : '…';
      info.innerHTML = `Сезон <b>${currentSeason()}</b>, серия <b>${ep}</b>${
        currentTranslation() ? `<br>Озвучка: <b>${currentTranslation()}</b>` : ''
      }`;
    };
    refreshInfo();
    setInterval(refreshInfo, 2000);

    const syncQualities = () => {
      const fromPlayer = scanPlayerQualities();
      if (fromPlayer.qualities.length) return updateQualityOptions(qSel, fromPlayer.qualities, fromPlayer.current);
      if (knownQualities.size) updateQualityOptions(qSel, [...knownQualities].sort((a, b) => b - a));
    };
    syncQualities();

    // Прячем интерфейс, когда идёт воспроизведение / полный экран.
    const hide = () => {
      root.style.display = 'none';
    };
    const show = () => {
      if (document.fullscreenElement) return;
      root.style.display = '';
      syncQualities();
    };
    document.addEventListener('play', (e) => { if (e.target?.tagName === 'VIDEO') hide(); }, true);
    document.addEventListener('pause', (e) => { if (e.target?.tagName === 'VIDEO') show(); }, true);
    document.addEventListener('fullscreenchange', () => (document.fullscreenElement ? hide() : show()));

    cancelBtn.onclick = () => {
      cancelActive();
      setProgress('Отмена…');
    };

    const onProgress = (p) => {
      const ratio = p.phase === 'download' ? p.done / p.total : undefined;
      setProgress(progressText(p), ratio);
    };

    const run = async (fn) => {
      curBtn.disabled = allBtn.disabled = true;
      cancelBtn.style.display = 'block';
      try {
        await fn();
      } catch (e) {
        setProgress('Ошибка: ' + e.message);
      } finally {
        curBtn.disabled = allBtn.disabled = false;
        cancelBtn.style.display = 'none';
      }
    };

    curBtn.onclick = () => run(() => downloadEpisode(currentEpisode(), qSel.value === 'auto' ? null : qSel.value, onProgress));

    allBtn.onclick = () => {
      const s = getEpisodeSelect();
      if (!s) return setProgress('Список серий не найден');
      const range = prompt('Диапазон серий (например 3-13, 5 или 2-):', '2-' + s.options.length);
      if (!range) return;
      const [from, to] = range.split('-');
      const q = qSel.value === 'auto' ? null : qSel.value;
      if (!confirm(`Скачать серии ${from || 1}–${to || s.options.length} (${currentTranslation() || 'текущая озвучка'})?`)) return;
      run(() => runQueue(parseInt(from || '1', 10), parseInt(to || String(s.options.length), 10), q, onProgress));
    };

    ui = root;
    return ui;
  }

  // ---------- boot ----------

  const isKodikFrame = () => {
    if (/(^|\.)kodik(player)?\.(com|info|biz|cc|online|wtf)$/.test(location.hostname)) return true;
    // старый/нестандартный домен: у плеера всегда есть эти элементы
    return !!(document.querySelector('.serial-panel') || document.querySelector('.player_box') || document.querySelector('#kodik_player'));
  };

  let tries = 0;
  const boot = () => {
    tries++;
    if (!document.body) return setTimeout(boot, 1000);

    if (isKodikFrame()) {
      ensureUI(); // интерфейс показываем сразу, данные подтянутся по мере загрузки плеера
      return;
    }

    if (tries < 120) setTimeout(boot, 1500);
  };
  boot();
})();
