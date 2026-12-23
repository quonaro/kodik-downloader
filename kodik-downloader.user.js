// ==UserScript==
// @name         Kodik Downloader
// @namespace    https://github.com/quonaro/kodik-downloader
// @version      1.9.0
// @description  Кнопка скачивания для Kodik-плеера: HLS-серии сохраняются в .ts (max доступное качество, выбранная озвучка). Работает на любом сайте, умеет отмену и продолжение после прерывания.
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
        const store = tx.objectStore(STORE);
        const req = fn(store);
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
    let q = quality && links[quality] ? quality : String(qualities[0]);
    return { url: decodeSrc(links[q][0].src), quality: q, qualities: qualities.map(String) };
  }

  // ---------- UI ----------

  let ui = null;
  let job = null; // { cancelled, controller }
  let stopQueue = false;

  function ensureUI() {
    if (ui || !document.body) return ui;
    if (document.getElementById('kd-userscript')) return document.getElementById('kd-userscript');

    const root = document.createElement('div');
    root.id = 'kd-userscript';
    root.style.cssText =
      'position:fixed;z-index:2147483647;right:0;top:0;bottom:0;width:280px;max-width:85vw;' +
      'font:12px/1.35 system-ui,sans-serif;color:#eee;';

    const panel = document.createElement('div');
    panel.style.cssText =
      'box-sizing:border-box;height:100%;width:100%;overflow-y:auto;background:rgba(18,18,18,.96);' +
      'border-left:1px solid #333;box-shadow:-4px 0 16px rgba(0,0,0,.5);padding:10px;';

    panel.innerHTML = `
      <div style="font-weight:600;margin-bottom:10px;font-size:13px">Kodik Downloader</div>
      <div id="kd-body">
        <div id="kd-info" style="opacity:.75;margin-bottom:6px"></div>
        <label style="display:flex;gap:6px;align-items:center;margin-bottom:6px">Качество
          <select id="kd-q" style="flex:1;background:#111;color:#eee;border:1px solid #333;border-radius:4px">
            <option value="auto">максимум</option>
          </select>
        </label>
        <div style="display:flex;gap:6px">
          <button id="kd-cur" style="flex:1;background:#2b2b2b;color:#eee;border:1px solid #444;border-radius:4px;padding:4px 6px;cursor:pointer">Текущая серия</button>
          <button id="kd-all" style="flex:1;background:#2b2b2b;color:#eee;border:1px solid #444;border-radius:4px;padding:4px 6px;cursor:pointer">Все серии…</button>
        </div>
        <div style="display:flex;gap:6px;align-items:flex-start;margin-top:6px">
          <div id="kd-progress" style="flex:1;opacity:.75;white-space:pre-line"></div>
          <button id="kd-cancel" style="display:none;flex:none;background:#5a1f1f;color:#eee;border:1px solid #7a2b2b;border-radius:4px;padding:2px 8px;font-size:11px;cursor:pointer">Отменить</button>
        </div>
      </div>`;

    root.append(panel);
    document.body.appendChild(root);

    const info = panel.querySelector('#kd-info');
    const qSel = panel.querySelector('#kd-q');
    const progress = panel.querySelector('#kd-progress');
    const cancelBtn = panel.querySelector('#kd-cancel');
    const curBtn = panel.querySelector('#kd-cur');
    const allBtn = panel.querySelector('#kd-all');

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

    const updateQualityOptions = (list, current) => {
      if (!list || !list.length) return;
      const prev = qSel.value;
      const opts = ['auto', ...list];
      qSel.innerHTML = opts
        .map((q) => (q === 'auto' ? '<option value="auto">максимум</option>' : `<option value="${q}">${q}p</option>`))
        .join('');
      if (current && opts.includes(current)) qSel.value = current;
      else if (opts.includes(prev)) qSel.value = prev;
    };

    const qualityFetched = new Set();
    const syncQualities = () => {
      const fromPlayer = scanPlayerQualities();
      if (fromPlayer.qualities.length) return updateQualityOptions(fromPlayer.qualities, fromPlayer.current);

      const ep = currentEpisode();
      const opt = episodeOption(ep);
      if (!opt || qualityFetched.has(ep)) return;
      qualityFetched.add(ep);
      getStreamUrl(opt.dataset.hash, opt.dataset.id, null)
        .then((r) => updateQualityOptions(r.qualities, r.quality))
        .catch(() => {});
    };

    syncQualities();

    const refreshInfo = () => {
      const s = getEpisodeSelect();
      const ep = s ? `${currentEpisode()} / ${s.options.length}` : 'эпизод';
      info.textContent = `Сезон ${currentSeason()}, серия ${ep}${currentTranslation() ? ' · ' + currentTranslation() : ''}`;
    };
    refreshInfo();
    setInterval(refreshInfo, 2000);

    // Прячем интерфейс, когда идёт воспроизведение / полный экран.
    const hide = () => {
      root.style.display = 'none';
    };
    const show = () => {
      if (document.fullscreenElement) return;
      root.style.display = '';
      syncQualities();
    };
    document.addEventListener(
      'play',
      (e) => {
        if (e.target && e.target.tagName === 'VIDEO') hide();
      },
      true
    );
    document.addEventListener(
      'pause',
      (e) => {
        if (e.target && e.target.tagName === 'VIDEO') show();
      },
      true
    );
    document.addEventListener('fullscreenchange', () => (document.fullscreenElement ? hide() : show()));

    const setProgress = (t) => (progress.textContent = t);

    const saveBlob = (blob, name) => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    };

    cancelBtn.onclick = () => {
      if (!job) return;
      job.cancelled = true;
      stopQueue = true;
      job.controller.abort();
      setProgress('Отмена…');
    };

    async function downloadEpisode(ep, quality) {
      if (job) throw new Error('уже идёт скачивание');
      const opt = episodeOption(ep) || (getEpisodeSelect() ? null : { dataset: { hash: window.vInfo?.hash, id: window.vInfo?.id } });
      if (!opt) throw new Error('серия ' + ep + ' не найдена');

      job = { cancelled: false, controller: new AbortController() };
      cancelBtn.style.display = 'block';
      curBtn.disabled = true;
      allBtn.disabled = true;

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
        setProgress(`S${currentSeason()}E${ep}: ${done}/${segs.length} (${q}p)${resumed ? `, продолжение с ${resumed}` : ''}`);

        const worker = async () => {
          while (next < segs.length) {
            if (job.cancelled) return;
            const i = next++;
            if (parts[i]) continue;
            for (let attempt = 0; ; attempt++) {
              try {
                const r = await fetch(segs[i], { signal: job.controller.signal });
                if (!r.ok) throw new Error('HTTP ' + r.status);
                const buf = await r.arrayBuffer();
                parts[i] = buf;
                idb('readwrite', (s) => s.put(buf, segKey(prefix, i))).catch(() => {});
                break;
              } catch (e) {
                if (job.cancelled) return;
                if (attempt >= 3) throw e;
                await sleep(800 * (attempt + 1));
              }
            }
            done++;
            setProgress(`S${currentSeason()}E${ep}: ${done}/${segs.length} (${q}p)${resumed ? ` (+${resumed} из прошлого раза)` : ''}`);
          }
        };

        await Promise.all(Array.from({ length: 5 }, worker));

        if (job.cancelled) {
          setProgress(`S${currentSeason()}E${ep}: отменено на ${done}/${segs.length}. Скачано сохранится — нажмите снова, чтобы продолжить.`);
          return;
        }

        const blob = new Blob(parts, { type: 'video/mp2t' });
        const title = sanitize(document.title.replace(/\s*\[[^\]]*\]\s*$/, ''));
        saveBlob(blob, `${title} - S${currentSeason()}E${String(ep).padStart(2, '0')} [${sanitize(currentTranslation())}] ${q}p.ts`);
        setProgress(`S${currentSeason()}E${ep}: готово (${(blob.size / 1048576).toFixed(0)} МБ)`);
        for (let i = 0; i < segs.length; i++) idb('readwrite', (s) => s.delete(segKey(prefix, i))).catch(() => {});
      } finally {
        job = null;
        cancelBtn.style.display = 'none';
        curBtn.disabled = false;
        allBtn.disabled = false;
      }
    }

    panel.querySelector('#kd-cur').onclick = async () => {
      try {
        await downloadEpisode(currentEpisode(), qSel.value === 'auto' ? null : qSel.value);
      } catch (e) {
        setProgress('Ошибка: ' + e.message);
      }
    };

    panel.querySelector('#kd-all').onclick = async () => {
      const s = getEpisodeSelect();
      if (!s) return setProgress('Список серий не найден');
      const range = prompt('Диапазон серий (например 3-13, 5 или 2-):', '2-' + s.options.length);
      if (!range) return;
      let [from, to] = range.split('-');
      from = parseInt(from || '1', 10);
      to = parseInt(to || String(s.options.length), 10);
      const eps = [...s.options].map((o) => parseInt(o.value, 10)).filter((n) => n >= from && n <= to).sort((a, b) => a - b);
      if (!eps.length) return setProgress('Нет серий в диапазоне');
      if (!confirm(`Скачать ${eps.length} серий (${eps[0]}–${eps[eps.length - 1]}, ${currentTranslation() || 'текущая озвучка'})?`)) return;
      for (const ep of eps) {
        stopQueue = false;
        try {
          await downloadEpisode(ep, qSel.value === 'auto' ? null : qSel.value);
        } catch (e) {
          setProgress(`S${currentSeason()}E${ep}: ошибка — ${e.message}`);
        }
        if (stopQueue) {
          stopQueue = false;
          setProgress('Очередь остановлена');
          return;
        }
      }
      setProgress('Очередь завершена');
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
