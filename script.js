(() => {
  'use strict';

  // =========================================================================
  // 1. CONFIGURATION & CONSTANTS
  // =========================================================================
  const CONFIG = Object.freeze({
    INITIAL_LOGS: 50000,
    STREAM_LOGS_PER_SEC: 25,
    STREAM_TICK_MS: 200, // 5 logs every 200ms = exact 25 logs/sec
    ROW_HEIGHT: 28,
    MAX_DOM_NODES: 60, // Hard DOM cap guarantee
    OVERSCAN: 5,
    SCROLL_BOTTOM_THRESHOLD: 36, // px tolerance to consider pinned at bottom
    SPARKLINE_BUCKETS: 30, // 30 seconds rolling window
  });

  // =========================================================================
  // 2. LOG GENERATOR
  // =========================================================================
  const LEVELS = ['INFO', 'INFO', 'INFO', 'INFO', 'DEBUG', 'DEBUG', 'WARN', 'WARN', 'ERROR'];
  const SERVICES = [
    'api-gateway',
    'auth-service',
    'edge-proxy',
    'billing-worker',
    'search-indexer',
    'pg-primary',
    'redis-cache',
    'k8s-scheduler',
  ];

  const MESSAGES = {
    INFO: [
      'GET /v2/orders/status 200 OK (14ms)',
      'POST /v2/sessions/refresh token issued (9ms)',
      'Worker batch #4412 committed 128 records',
      'Health check passed on node us-east-1c-09',
      'TLS handshake completed via HTTP/3 QUIC',
      'Cache hit ratio steady at 98.4% across cluster',
      'Replica lag nominal at 2.1ms',
    ],
    DEBUG: [
      'Resolved upstream pool [10.42.0.14:8080, 10.42.0.19:8080]',
      'Payload sanitized: <script>alert("xss-test")</script> escaped safely',
      'JWT claims validated for sub=usr_928174 (exp +3600s)',
      'Connection keep-alive reused fd=842',
      'GC minor sweep freed 18.4MB in 1.2ms',
    ],
    WARN: [
      'High latency detected on /v2/checkout (842ms > 500ms SLA)',
      'Rate limiter nearing threshold for tenant_id=acme_corp (92%)',
      'Connection pool utilization at 86% (43/50 active)',
      'Retry attempt 2/3 for webhook delivery to https://hooks.example.io',
      'Disk IOPS spike observed on volume vol-09a8f1c',
    ],
    ERROR: [
      'ETIMEDOUT connecting to upstream payment-ledger:5432 after 5000ms',
      'Unhandled rejection: Deadlock found when trying to get lock',
      'HTTP 503 Service Unavailable from edge-proxy-04',
      'Circuit breaker OPEN for inventory-grpc (error rate 18.4%)',
      'OOMKilled container billing-worker-7c9f4 (limit 512Mi)',
    ],
  };

  function formatTimestamp(ms) {
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const mss = String(d.getMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${mss}`;
  }

  let nextLogId = 1;

  function createLogEntry(timestampMs) {
    const id = nextLogId++;
    const level = LEVELS[(id * 7 + (id >> 3)) % LEVELS.length];
    const service = SERVICES[(id * 13) % SERVICES.length];
    const pool = MESSAGES[level];
    const baseMsg = pool[id % pool.length];
    const reqId = ((id * 2654435761) >>> 0).toString(16).padStart(8, '0');
    const message = `[req_${reqId}] ${baseMsg}`;

    return {
      id,
      timestamp: formatTimestamp(timestampMs),
      level,
      service,
      message,
      // Pre-lowercased searchable text for fast live keyword filtering
      searchText: `${service} ${message}`.toLowerCase(),
    };
  }

  function generateInitialLogs(count) {
    const arr = new Array(count);
    const now = Date.now();
    const startMs = now - count * 40;
    for (let i = 0; i < count; i++) {
      arr[i] = createLogEntry(startMs + i * 40);
    }
    return arr;
  }

  // =========================================================================
  // 3. APPLICATION STATE & DOM REFERENCES
  // =========================================================================
  const state = {
    allLogs: [],
    filteredLogs: [],
    activeLevels: new Set(['INFO', 'WARN', 'ERROR', 'DEBUG']),

    // Search & match navigation
    searchQuery: '',
    searchLower: '',
    isRegex: false,
    regexObj: null,
    regexInvalid: false,
    matchIndices: [], // Indices inside filteredLogs!
    activeMatchCursor: -1, // Cursor inside matchIndices
    renderVersion: 0, // Bumped when search/highlight changes to force slot redraw

    // Streaming & sticky auto-scroll
    isStreaming: true,
    isPinnedToBottom: true,
    isAutoScrolling: false,
    lastScrollTop: 0,
    streamTimerId: null,
    sparklineTimerId: null,
    rafId: null,
    needsRender: false,
    viewportHeight: 0,
    mountedCount: 0,

    // Sparkline rolling error counts
    errorsThisSecond: 0,
    errorHistory: new Array(CONFIG.SPARKLINE_BUCKETS).fill(0),
  };

  const dom = {
    scroller: document.getElementById('log-scroller'),
    spacer: document.getElementById('log-spacer'),
    poolContainer: document.getElementById('log-pool'),
    btnToggle: document.getElementById('btn-toggle-stream'),
    toggleIcon: document.getElementById('toggle-icon'),
    toggleLabel: document.getElementById('toggle-label'),
    statusBadge: document.getElementById('stream-status-badge'),
    statusLabel: document.getElementById('stream-status-label'),
    statTotal: document.getElementById('stat-total'),
    statFiltered: document.getElementById('stat-filtered'),
    statDomNodes: document.getElementById('stat-dom-nodes'),
    statWindow: document.getElementById('stat-window'),
    levelPills: Array.from(document.querySelectorAll('.level-pill')),
    searchWrap: document.getElementById('search-input-wrap'),
    searchInput: document.getElementById('search-input'),
    btnRegex: document.getElementById('btn-regex'),
    btnClearSearch: document.getElementById('btn-clear-search'),
    matchCounter: document.getElementById('match-counter'),
    btnPrevMatch: document.getElementById('btn-prev-match'),
    btnNextMatch: document.getElementById('btn-next-match'),
    btnJumpLatest: document.getElementById('btn-jump-latest'),
    sparklineCanvas: document.getElementById('error-sparkline'),
    sparklineVal: document.getElementById('sparkline-val'),
  };

  // =========================================================================
  // 4. FIXED DOM NODE POOL (HARD CAP <= 60 .log-row ELEMENTS)
  // =========================================================================
  const nodePool = [];

  function initNodePool() {
    for (let i = 0; i < CONFIG.MAX_DOM_NODES; i++) {
      const row = document.createElement('div');
      row.className = 'log-row';
      row.setAttribute('role', 'listitem');

      const idxEl = document.createElement('span');
      idxEl.className = 'log-idx';

      const timeEl = document.createElement('span');
      timeEl.className = 'log-time';

      const levelEl = document.createElement('span');
      levelEl.className = 'log-level';

      const serviceEl = document.createElement('span');
      serviceEl.className = 'log-service';

      const msgEl = document.createElement('span');
      msgEl.className = 'log-msg';

      row.append(idxEl, timeEl, levelEl, serviceEl, msgEl);

      nodePool.push({
        el: row,
        idxEl,
        timeEl,
        levelEl,
        serviceEl,
        msgEl,
        lastLogId: -1,
        lastY: -1,
        lastRenderVersion: -1,
        lastIsActiveMatch: false,
      });
    }
  }

  function syncPoolMountCount(targetCount) {
    const clamped = Math.min(CONFIG.MAX_DOM_NODES, Math.max(0, targetCount));
    if (clamped === state.mountedCount) return;

    if (clamped > state.mountedCount) {
      const fragment = document.createDocumentFragment();
      for (let i = state.mountedCount; i < clamped; i++) {
        fragment.appendChild(nodePool[i].el);
      }
      dom.poolContainer.appendChild(fragment);
    } else {
      for (let i = state.mountedCount - 1; i >= clamped; i--) {
        nodePool[i].el.remove();
        nodePool[i].lastLogId = -1;
        nodePool[i].lastY = -1;
      }
    }
    state.mountedCount = clamped;
  }

  // =========================================================================
  // 5. FILTERING, SEARCH & XSS-SAFE HIGHLIGHTING
  // =========================================================================
  function matchesSearch(log) {
    if (!state.searchQuery || state.regexInvalid) return false;
    if (state.isRegex && state.regexObj) {
      state.regexObj.lastIndex = 0;
      return state.regexObj.test(log.message) || state.regexObj.test(log.service);
    }
    return log.searchText.includes(state.searchLower);
  }

  function compileSearchQuery() {
    state.regexInvalid = false;
    state.regexObj = null;
    state.searchLower = state.searchQuery.toLowerCase();

    if (state.isRegex && state.searchQuery.length > 0) {
      try {
        state.regexObj = new RegExp(state.searchQuery, 'gi');
      } catch {
        state.regexInvalid = true;
      }
    }

    dom.searchWrap.classList.toggle('is-invalid', state.regexInvalid);
    dom.btnClearSearch.hidden = state.searchQuery.length === 0;
  }

  function rebuildFilteredLogs() {
    const active = state.activeLevels;
    const allLevelsOn = active.size === 4;

    if (allLevelsOn) {
      state.filteredLogs = state.allLogs.slice();
    } else {
      const result = [];
      for (let i = 0; i < state.allLogs.length; i++) {
        if (active.has(state.allLogs[i].level)) {
          result.push(state.allLogs[i]);
        }
      }
      state.filteredLogs = result;
    }

    rebuildMatches();
    state.renderVersion++;
    scheduleRender();
  }

  function rebuildMatches() {
    state.matchIndices = [];
    state.activeMatchCursor = -1;

    if (state.searchQuery.length > 0 && !state.regexInvalid) {
      const logs = state.filteredLogs;
      for (let i = 0; i < logs.length; i++) {
        if (matchesSearch(logs[i])) {
          state.matchIndices.push(i);
        }
      }
    }

    updateMatchUI();
  }

  function updateMatchUI() {
    const count = state.matchIndices.length;
    dom.matchCounter.classList.toggle('is-error', state.regexInvalid);

    if (state.regexInvalid) {
      dom.matchCounter.textContent = 'Invalid regex';
      dom.btnPrevMatch.disabled = true;
      dom.btnNextMatch.disabled = true;
      return;
    }

    if (!state.searchQuery) {
      dom.matchCounter.textContent = '0 matches';
      dom.btnPrevMatch.disabled = true;
      dom.btnNextMatch.disabled = true;
      return;
    }

    if (count === 0) {
      dom.matchCounter.textContent = '0 matches';
      dom.btnPrevMatch.disabled = true;
      dom.btnNextMatch.disabled = true;
    } else {
      const displayIdx = state.activeMatchCursor >= 0 ? state.activeMatchCursor + 1 : 0;
      dom.matchCounter.textContent = `${displayIdx} / ${count.toLocaleString()}`;
      dom.btnPrevMatch.disabled = false;
      dom.btnNextMatch.disabled = false;
    }
  }

  /**
   * Renders highlighted text using pure DOM nodes (DocumentFragment + createTextNode).
   * Zero innerHTML -> completely immune to XSS payloads in log messages.
   */
  function renderHighlightedText(container, text) {
    if (!state.searchQuery || state.regexInvalid) {
      container.textContent = text;
      return;
    }

    const fragment = document.createDocumentFragment();
    let lastIndex = 0;

    if (state.isRegex && state.regexObj) {
      const re = new RegExp(state.regexObj.source, 'gi');
      let match;
      let safety = 0;
      while ((match = re.exec(text)) !== null && safety < 50) {
        safety++;
        if (match[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        if (match.index > lastIndex) {
          fragment.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
        }
        const mark = document.createElement('mark');
        mark.className = 'search-hl';
        mark.textContent = match[0];
        fragment.appendChild(mark);
        lastIndex = match.index + match[0].length;
      }
    } else {
      const lowerText = text.toLowerCase();
      const needle = state.searchLower;
      const needleLen = needle.length;
      let idx = lowerText.indexOf(needle, lastIndex);

      while (idx !== -1) {
        if (idx > lastIndex) {
          fragment.appendChild(document.createTextNode(text.slice(lastIndex, idx)));
        }
        const mark = document.createElement('mark');
        mark.className = 'search-hl';
        mark.textContent = text.slice(idx, idx + needleLen);
        fragment.appendChild(mark);
        lastIndex = idx + needleLen;
        idx = lowerText.indexOf(needle, lastIndex);
      }
    }

    if (lastIndex === 0) {
      container.textContent = text;
      return;
    }

    if (lastIndex < text.length) {
      fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
    }

    container.textContent = '';
    container.appendChild(fragment);
  }

  // =========================================================================
  // 6. VIRTUAL SCROLL MATH, STICKY AUTO-SCROLL & JUMP-TO-MATCH
  // =========================================================================
  function getVisibleRange(scrollTop, viewportHeight, rowHeight, totalCount, overscan = CONFIG.OVERSCAN) {
    if (totalCount === 0 || viewportHeight <= 0) {
      return { start: 0, end: 0, offsetY: 0 };
    }

    const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
    const rawVisibleCount = Math.ceil(viewportHeight / rowHeight) + overscan * 2;
    const clampedCount = Math.min(CONFIG.MAX_DOM_NODES, rawVisibleCount);
    const end = Math.min(totalCount, start + clampedCount);

    return { start, end, offsetY: start * rowHeight };
  }

  function scrollToBottomProgrammatically() {
    const maxScroll = Math.max(0, state.filteredLogs.length * CONFIG.ROW_HEIGHT - state.viewportHeight);
    state.isAutoScrolling = true;
    dom.scroller.scrollTop = maxScroll;
    state.lastScrollTop = dom.scroller.scrollTop;
    // Clear flag on next microtask/frame after scroll event fires
    requestAnimationFrame(() => {
      state.isAutoScrolling = false;
    });
  }

  function setPinnedState(pinned) {
    state.isPinnedToBottom = pinned;
    dom.btnJumpLatest.hidden = pinned;
  }

  function handleUserScroll() {
    const currentTop = dom.scroller.scrollTop;

    // Ignore scroll events triggered by our own programmatic auto-scroll
    if (state.isAutoScrolling) {
      state.lastScrollTop = currentTop;
      scheduleRender();
      return;
    }

    const maxScroll = Math.max(0, dom.scroller.scrollHeight - dom.scroller.clientHeight);
    const distanceFromBottom = maxScroll - currentTop;
    const scrolledUp = currentTop < state.lastScrollTop;

    if (scrolledUp && distanceFromBottom > CONFIG.SCROLL_BOTTOM_THRESHOLD) {
      setPinnedState(false);
    } else if (distanceFromBottom <= CONFIG.SCROLL_BOTTOM_THRESHOLD) {
      setPinnedState(true);
    }

    state.lastScrollTop = currentTop;
    scheduleRender();
  }

  function jumpToMatch(direction) {
    const totalMatches = state.matchIndices.length;
    if (totalMatches === 0) return;

    if (state.activeMatchCursor === -1) {
      state.activeMatchCursor = direction > 0 ? 0 : totalMatches - 1;
    } else {
      state.activeMatchCursor = (state.activeMatchCursor + direction + totalMatches) % totalMatches;
    }

    // Exact index inside the currently filtered array (respects active level filters)
    const filteredIndex = state.matchIndices[state.activeMatchCursor];
    const rowTop = filteredIndex * CONFIG.ROW_HEIGHT;
    const centeredTop = Math.max(0, rowTop - Math.floor(state.viewportHeight / 2) + CONFIG.ROW_HEIGHT);

    // Pause sticky auto-scroll so the live stream doesn't yank the user away from the match
    setPinnedState(false);
    state.isAutoScrolling = true;
    dom.scroller.scrollTop = centeredTop;
    state.lastScrollTop = dom.scroller.scrollTop;
    requestAnimationFrame(() => {
      state.isAutoScrolling = false;
    });

    updateMatchUI();
    state.renderVersion++;
    scheduleRender();
  }

  function render() {
    state.needsRender = false;
    state.rafId = null;

    const logs = state.filteredLogs;
    const totalCount = logs.length;
    const totalHeight = totalCount * CONFIG.ROW_HEIGHT;

    const heightStr = `${totalHeight}px`;
    if (dom.spacer.style.height !== heightStr) {
      dom.spacer.style.height = heightStr;
    }

    if (state.isPinnedToBottom) {
      scrollToBottomProgrammatically();
    }

    const scrollTop = dom.scroller.scrollTop;
    const { start, end } = getVisibleRange(
      scrollTop,
      state.viewportHeight,
      CONFIG.ROW_HEIGHT,
      totalCount,
      CONFIG.OVERSCAN
    );

    const renderCount = Math.min(CONFIG.MAX_DOM_NODES, Math.max(0, end - start));
    syncPoolMountCount(renderCount);

    const activeFilteredIdx =
      state.activeMatchCursor >= 0 ? state.matchIndices[state.activeMatchCursor] : -1;

    for (let i = 0; i < renderCount; i++) {
      const logIndex = start + i;
      const log = logs[logIndex];
      const slot = nodePool[i];
      const y = logIndex * CONFIG.ROW_HEIGHT;
      const isActiveMatch = logIndex === activeFilteredIdx;

      if (slot.lastY !== y) {
        slot.el.style.transform = `translate3d(0, ${y}px, 0)`;
        slot.lastY = y;
      }

      if (
        slot.lastLogId !== log.id ||
        slot.lastRenderVersion !== state.renderVersion ||
        slot.lastIsActiveMatch !== isActiveMatch
      ) {
        slot.el.dataset.level = log.level;
        slot.el.classList.toggle('is-active-match', isActiveMatch);
        slot.idxEl.textContent = String(log.id);
        slot.timeEl.textContent = log.timestamp;
        slot.levelEl.textContent = log.level;
        slot.levelEl.dataset.level = log.level;
        slot.serviceEl.textContent = log.service;
        renderHighlightedText(slot.msgEl, log.message);

        slot.lastLogId = log.id;
        slot.lastRenderVersion = state.renderVersion;
        slot.lastIsActiveMatch = isActiveMatch;
      }
    }

    dom.statTotal.textContent = state.allLogs.length.toLocaleString();
    dom.statFiltered.textContent = totalCount.toLocaleString();
    dom.statDomNodes.textContent = String(state.mountedCount);
    dom.statWindow.textContent =
      totalCount > 0 ? `${(start + 1).toLocaleString()} – ${end.toLocaleString()}` : '0 – 0';
  }

  function scheduleRender() {
    if (state.needsRender) return;
    state.needsRender = true;
    state.rafId = requestAnimationFrame(render);
  }

  // =========================================================================
  // 7. STREAMING ENGINE & CANVAS ERROR-RATE SPARKLINE
  // =========================================================================
  function ingestBatch() {
    if (!state.isStreaming) return;

    const batchSize = Math.round((CONFIG.STREAM_LOGS_PER_SEC * CONFIG.STREAM_TICK_MS) / 1000);
    const now = Date.now();
    const step = CONFIG.STREAM_TICK_MS / batchSize;
    let matchesAdded = false;

    for (let i = 0; i < batchSize; i++) {
      const entry = createLogEntry(now - (batchSize - 1 - i) * step);
      state.allLogs.push(entry);

      if (entry.level === 'ERROR') {
        state.errorsThisSecond++;
      }

      if (state.activeLevels.has(entry.level)) {
        const filteredIndex = state.filteredLogs.length;
        state.filteredLogs.push(entry);
        if (matchesSearch(entry)) {
          state.matchIndices.push(filteredIndex);
          matchesAdded = true;
        }
      }
    }

    if (matchesAdded) {
      updateMatchUI();
    }

    scheduleRender();
  }

  function drawSparkline() {
    const canvas = dom.sparklineCanvas;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const data = state.errorHistory;
    const maxVal = Math.max(5, ...data);

    ctx.clearRect(0, 0, w, h);

    // Subtle baseline
    ctx.strokeStyle = 'rgba(248, 81, 73, 0.18)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h - 1);
    ctx.lineTo(w, h - 1);
    ctx.stroke();

    // Sparkline path
    const stepX = w / (data.length - 1);
    ctx.beginPath();
    for (let i = 0; i < data.length; i++) {
      const x = i * stepX;
      const y = h - 3 - (data[i] / maxVal) * (h - 6);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#f85149';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Area fill
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fillStyle = 'rgba(248, 81, 73, 0.14)';
    ctx.fill();
  }

  function tickSparkline() {
    state.errorHistory.shift();
    state.errorHistory.push(state.errorsThisSecond);
    dom.sparklineVal.textContent = String(state.errorsThisSecond);
    state.errorsThisSecond = 0;
    drawSparkline();
  }

  function startStream() {
    if (state.streamTimerId !== null) return;
    state.isStreaming = true;
    state.streamTimerId = window.setInterval(ingestBatch, CONFIG.STREAM_TICK_MS);
    updateStreamUI();
  }

  function pauseStream() {
    state.isStreaming = false;
    if (state.streamTimerId !== null) {
      window.clearInterval(state.streamTimerId);
      state.streamTimerId = null;
    }
    updateStreamUI();
  }

  function toggleStream() {
    if (state.isStreaming) pauseStream();
    else startStream();
  }

  function updateStreamUI() {
    const live = state.isStreaming;
    dom.btnToggle.setAttribute('aria-pressed', String(!live));
    dom.toggleIcon.textContent = live ? '⏸' : '▶';
    dom.toggleLabel.textContent = live ? 'Pause Stream' : 'Resume Stream';
    dom.statusBadge.dataset.state = live ? 'live' : 'paused';
    dom.statusLabel.textContent = live ? `LIVE · ${CONFIG.STREAM_LOGS_PER_SEC}/s` : 'PAUSED';
  }

  // =========================================================================
  // 8. EVENT LISTENERS & BOOTSTRAP
  // =========================================================================
  function bindEvents() {
    dom.scroller.addEventListener('scroll', handleUserScroll, { passive: true });
    dom.btnToggle.addEventListener('click', toggleStream);

    // Jump to Latest
    dom.btnJumpLatest.addEventListener('click', () => {
      setPinnedState(true);
      scrollToBottomProgrammatically();
      scheduleRender();
    });

    // Level Filter Pills
    dom.levelPills.forEach((pill) => {
      pill.addEventListener('click', () => {
        const level = pill.dataset.level;
        const isActive = state.activeLevels.has(level);
        if (isActive) {
          state.activeLevels.delete(level);
          pill.setAttribute('aria-pressed', 'false');
        } else {
          state.activeLevels.add(level);
          pill.setAttribute('aria-pressed', 'true');
        }
        rebuildFilteredLogs();
      });
    });

    // Search Input (debounced 80ms for silky typing over 50K+ logs)
    let searchDebounceId = null;
    dom.searchInput.addEventListener('input', () => {
      state.searchQuery = dom.searchInput.value;
      window.clearTimeout(searchDebounceId);
      searchDebounceId = window.setTimeout(() => {
        compileSearchQuery();
        rebuildMatches();
        state.renderVersion++;
        scheduleRender();
      }, 80);
    });

    dom.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        jumpToMatch(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        dom.searchInput.blur();
      }
    });

    dom.btnRegex.addEventListener('click', () => {
      state.isRegex = !state.isRegex;
      dom.btnRegex.setAttribute('aria-pressed', String(state.isRegex));
      compileSearchQuery();
      rebuildMatches();
      state.renderVersion++;
      scheduleRender();
    });

    dom.btnClearSearch.addEventListener('click', () => {
      dom.searchInput.value = '';
      state.searchQuery = '';
      compileSearchQuery();
      rebuildMatches();
      state.renderVersion++;
      scheduleRender();
      dom.searchInput.focus();
    });

    dom.btnPrevMatch.addEventListener('click', () => jumpToMatch(-1));
    dom.btnNextMatch.addEventListener('click', () => jumpToMatch(1));

    // Global Keyboard Shortcuts ('P' pause/resume, '/' focus search)
    window.addEventListener('keydown', (e) => {
      const inInput = e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA');
      if (inInput) return;

      if (e.key === 'p' || e.key === 'P') {
        e.preventDefault();
        toggleStream();
      } else if (e.key === '/') {
        e.preventDefault();
        dom.searchInput.focus();
        dom.searchInput.select();
      }
    });

    // Track viewport resize & browser zoom changes
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver((entries) => {
        for (const entry of entries) {
          state.viewportHeight = entry.contentRect.height;
        }
        scheduleRender();
      });
      ro.observe(dom.scroller);
    } else {
      window.addEventListener('resize', () => {
        state.viewportHeight = dom.scroller.clientHeight;
        scheduleRender();
      });
    }
  }

  function init() {
    initNodePool();
    state.allLogs = generateInitialLogs(CONFIG.INITIAL_LOGS);
    state.filteredLogs = state.allLogs.slice();
    state.viewportHeight = dom.scroller.clientHeight;

    bindEvents();
    drawSparkline();
    render();
    startStream();
    state.sparklineTimerId = window.setInterval(tickSparkline, 1000);
  }

  init();
})();