# LogStream 50K (Lite) — Zero-Jank Virtualized Terminal

A pure Vanilla HTML5, CSS3, and ES6 JavaScript SRE Observability Console capable of rendering **50,000 initial server logs** plus **25 live streaming logs/second** at 60 FPS while strictly guaranteeing `document.querySelectorAll('.log-row').length <= 60`.

## Completed Checkpoints

- [x] **Checkpoint 1 (100 pts) — Virtualized List & Hard DOM Cap**
  - Loads 50,000 initial logs and streams 25 new logs/second via batched intervals + `requestAnimationFrame`.
  - Enforces a strict hard cap of `<= 60` `.log-row` DOM nodes using a recycled node pool.
  - Includes Pause/Resume toggle (`P` shortcut) and live stats bar (Total Logs, Filtered Count, Active DOM Nodes, Visible Window).
- [x] **Checkpoint 2 (100 pts) — Sticky Auto-Scroll, Filtering & Jump-to-Match**
  - Sticky auto-scroll pinned to the bottom; immediately pauses on user upward scroll and reveals a frosted-glass **Jump to Latest** button.
  - Live severity filtering (`INFO`, `WARN`, `ERROR`, `DEBUG`) across both historical and incoming logs.
  - Live keyword search with **Regex mode (`.*`)**, invalid-regex error handling, XSS-safe DOM highlighting, and **Next / Previous Match** virtual viewport jumping.
- [x] **Bonus Polish**
  - Inline `<canvas>` rolling **ERR/s** sparkline in the header.

---

## Architecture & Judge Questions

### Question 01: How `.log-row` elements are updated on scroll & how the 60-node hard cap is guaranteed

We pre-allocate a **fixed pool of 60 recycled DOM nodes** (`CONFIG.MAX_DOM_NODES = 60`) in `initNodePool()`. On every `requestAnimationFrame` pass inside `render()`:
1. `getVisibleRange()` computes `{ start, end }` from `scrollTop`, `viewportHeight`, `ROW_HEIGHT` (`28px`), and `OVERSCAN` (`5`).
2. Before returning, `rawVisibleCount` is explicitly clamped with `Math.min(CONFIG.MAX_DOM_NODES, rawVisibleCount)`.
3. `syncPoolMountCount(renderCount)` also clamps the mounted node count to `[0, 60]`. Even if the user zooms out to 25% on a 4K monitor, the DOM will **never** contain more than 60 `.log-row` elements.
4. Existing pool nodes are repositioned via GPU-composited `translate3d(0, y, 0)` and updated via `textContent` (or `DocumentFragment` + `createTextNode` in `renderHighlightedText()` when search highlighting is active), preventing both layout thrashing and XSS.

### Question 02: Distinguishing user upward scroll from auto-scroll & exact `scrollTop` math for Next Match

- **Auto-Scroll vs. User Scroll-Up:** Whenever the app scrolls programmatically in `scrollToBottomProgrammatically()` or `jumpToMatch()`, it sets `state.isAutoScrolling = true` before mutating `dom.scroller.scrollTop` and clears it on the next animation frame. Inside `handleUserScroll()`, if `state.isAutoScrolling` is `true`, we ignore the event for pin-state changes. Otherwise, if `currentTop < state.lastScrollTop` and `distanceFromBottom > CONFIG.SCROLL_BOTTOM_THRESHOLD` (`36px`), `setPinnedState(false)` immediately detaches auto-scroll and reveals `#btn-jump-latest`.
- **Next Match `scrollTop` with Active Level Filters:** `rebuildMatches()` scans `state.filteredLogs` (not `state.allLogs`) and stores matching indices in `state.matchIndices`. Incoming logs that pass `state.activeLevels` are appended to `state.filteredLogs` and indexed identically. When `jumpToMatch(direction)` runs, it reads `filteredIndex = state.matchIndices[state.activeMatchCursor]` and computes the exact pixel offset:
  ```js
  const rowTop = filteredIndex * CONFIG.ROW_HEIGHT;
  const centeredTop = Math.max(0, rowTop - Math.floor(state.viewportHeight / 2) + CONFIG.ROW_HEIGHT);
  ```
  It then detaches sticky auto-scroll (`setPinnedState(false)`) and jumps `dom.scroller.scrollTop` directly to `centeredTop`.

## Screenshots / Demo

## Screenshots / Demo

### 1. Virtualized 50K+ Stream & Hard DOM Cap (Checkpoint 1)
![Checkpoint 1 — 50K+ Logs with <= 60 DOM Nodes](./assets/checkpoint-1-dom-cap.png)

### 2. Level Filtering, Search Highlight & Jump-to-Latest (Checkpoint 2)
![Checkpoint 2 — Filters Sticky Auto-Scroll](./assets/checkpoint-2-filter.png)
![Checkpoint 2 — Filters Sticky Auto-Scroll](./assets/checkpoint-2-search.png)

# Live Demo on Vercel:
[![Live Demo](https://img.shields.io/badge/Live%20Demo-Vercel-ff5e1a?style=for-the-badge&logo=vercel)](https://scriptwars-logstream50k-lite.vercel.app)
