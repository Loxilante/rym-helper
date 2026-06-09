// ==UserScript==
// @name         rym-helper
// @namespace    rym-helper
// @version      0.3.0
// @description  Show track ratings on RYM release pages and add songs to lists by clicking track numbers.
// @author       you
// @match        https://rateyourmusic.com/release/*
// @icon         https://e.snmc.io/2.5/img/sonemic.png
// @grant        GM_getValue
// @grant        GM_setValue
// @license      MIT
// ==/UserScript==

(function () {
  "use strict";

  const CONFIG = {
    autoLoadRatings: true,
    showRatingButton: false,

    // Aggressive mode: request nearly every track at once.
    requestChunkSize: 99,
    requestDelayMs: 0,

    debug: true,
  };

  let ratingsAutoStarted = false;
  const LAST_LIST_ID_KEY = "rym_helper_last_list_id";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function log(...args) {
    if (CONFIG.debug) {
      console.log("[RYM Helper]", ...args);
    }
  }

  function normalizeUrl(url) {
    const u = new URL(url, location.origin);
    u.hash = "";
    return u.href;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (ch) => {
      return {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      }[ch];
    });
  }

  /******************************************************************
   * Track extraction
   ******************************************************************/

  function getTrackElements() {
    return $$("#tracks li.track, #tracks_mobile li.track");
  }

  function isBold(el) {
    const weight = getComputedStyle(el).fontWeight;
    return weight === "bold" || Number.parseInt(weight, 10) >= 600;
  }

  function extractTrackInfo(trackEl) {
    const songLink = $("a.song", trackEl) || $("a[href^='/song/']", trackEl);
    const numEl = $(".tracklist_num", trackEl) || $(".track_number", trackEl);
    const lineEl = $(".tracklist_line", trackEl) || trackEl;

    if (!songLink || !numEl) {
      return null;
    }

    return {
      element: trackEl,
      lineEl,
      numEl,
      title: songLink.textContent.trim(),
      titleBold: isBold(songLink),
      url: normalizeUrl(songLink.href),
      number: numEl.textContent.trim(),
    };
  }

  function getUniqueTracks() {
    const map = new Map();
    const nativeRatedUrls = new Set();

    for (const el of getTrackElements()) {
      const info = extractTrackInfo(el);

      if (!info) {
        continue;
      }

      if (!map.has(info.url)) {
        map.set(info.url, []);
      }

      map.get(info.url).push(info);

      const nativeRating = $$(".page_release_section_tracks_track_stats_scores", el).some(
        (ratingEl) => !ratingEl.closest(".rym-helper-track-rating"),
      );

      if (nativeRating) {
        nativeRatedUrls.add(info.url);
      }
    }

    for (const url of nativeRatedUrls) {
      map.delete(url);
    }

    return map;
  }

  /******************************************************************
   * Song page parsing: rating + song id
   ******************************************************************/

  async function fetchText(url) {
    const res = await fetch(url, {
      credentials: "include",
      cache: "force-cache",
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${url}`);
    }

    return await res.text();
  }

  function parseSongInfoFromHtml(html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    let assocId = null;

    const listRoot = $("#page_section_lists_root", doc);
    if (listRoot?.dataset?.assocId) {
      assocId = listRoot.dataset.assocId;
    }

    if (!assocId) {
      const addBtn = $("button[onclick*='onClickAddToList']", doc);
      const onclick = addBtn?.getAttribute("onclick") || "";

      assocId =
        onclick.match(/onClickAddToList\(['"]z['"]\s*,\s*['"](\d+)['"]\)/)?.[1] ||
        null;
    }

    if (!assocId) {
      const shortcut = $("input[aria-label='RYM Shortcut']", doc);
      const value = shortcut?.getAttribute("value") || "";
      assocId = value.match(/\[Song(\d+)\]/)?.[1] || null;
    }

    const ratingEl = $(".page_section_main_info_music_rating_value_rating", doc);
    const countEl = $(".page_section_main_info_music_rating_value_number", doc);

    let rating = null;
    let ratingCount = null;
    if (ratingEl) {
      rating = ratingEl.textContent.trim().match(/\d+\.\d+/)?.[0] || null;
    }

    if (countEl) {
      ratingCount = countEl.textContent.trim().match(/[\d,]+/)?.[0] || null;
    }

    return {
      assocId,
      rating,
      ratingCount,
    };
  }

  async function getSongInfo(songUrl) {
    const html = await fetchText(songUrl);
    return parseSongInfoFromHtml(html);
  }

  /******************************************************************
   * Rating display
   ******************************************************************/

  function appendRating(trackInfo, ratingEl) {
    if (trackInfo.numEl.parentNode === trackInfo.lineEl) {
      trackInfo.lineEl.insertBefore(ratingEl, trackInfo.numEl);
    } else {
      trackInfo.lineEl.appendChild(ratingEl);
    }
  }

  function formatRatingCount(value) {
    const count = Number(String(value).replace(/,/g, ""));

    if (!Number.isFinite(count) || count < 1000) {
      return value;
    }

    return new Intl.NumberFormat("en", {
      notation: "compact",
      maximumFractionDigits: 0,
    })
      .format(count)
      .toLowerCase();
  }

  function renderRating(trackInfo, songInfo) {
    const old = $(".rym-helper-track-rating", trackInfo.element);
    if (old) {
      old.remove();
    }

    if (!songInfo?.rating) {
      return;
    }

    const ratingEl = document.createElement("span");
    ratingEl.className =
      "rym-helper-track-rating has_tip page_release_section_tracks_songs_song_stats significant";
    ratingEl.dataset.tiptip = songInfo.ratingCount
      ? `${songInfo.rating} from ${songInfo.ratingCount} ratings`
      : songInfo.rating;
    ratingEl.innerHTML = `
      <span class="page_release_section_tracks_track_stats_scores">
        <span class="page_release_section_tracks_track_stats_score_star pipe_separated">
          <img
            alt="${trackInfo.titleBold ? "bold star" : "star"}"
            class="${trackInfo.titleBold ? "metadata-star-bold" : "metadata-star"}"
          >
          <div class="page_release_section_tracks_track_stats_rating pipe_separated">${escapeHtml(
            songInfo.rating,
          )}</div>
        </span>
        ${
          songInfo.ratingCount
            ? `<div class="page_release_section_tracks_track_stats_count pipe_separated">${escapeHtml(
                formatRatingCount(songInfo.ratingCount),
              )}</div>`
            : ""
        }
      </span>
    `;

    appendRating(trackInfo, ratingEl);
  }

  async function loadAllRatings(button) {
    const trackMap = getUniqueTracks();
    const entries = Array.from(trackMap.entries());

    if (entries.length === 0) {
      return;
    }

    button.disabled = true;

    let loaded = 0;

    for (let i = 0; i < entries.length; i += CONFIG.requestChunkSize) {
      const chunk = entries.slice(i, i + CONFIG.requestChunkSize);
      button.textContent = `Loading ratings ${loaded}/${entries.length}`;

      const results = await Promise.all(
        chunk.map(async ([url, infos]) => {
          try {
            const songInfo = await getSongInfo(url);
            return { infos, songInfo };
          } catch (err) {
            log("rating fetch failed:", url, err);
            return { infos, songInfo: null };
          }
        }),
      );

      for (const { infos, songInfo } of results) {
        for (const info of infos) {
          renderRating(info, songInfo);
        }

        loaded += 1;
      }

      if (i + CONFIG.requestChunkSize < entries.length) {
        await sleep(CONFIG.requestDelayMs);
      }
    }

    button.textContent = "Reload track ratings";
    button.disabled = false;
  }

  function insertRatingButton() {
    const tracks = $("#tracks");
    if (!tracks) return;

    if (CONFIG.autoLoadRatings && !ratingsAutoStarted) {
      ratingsAutoStarted = true;

      const silentButton = {
        disabled: false,
        textContent: "",
      };

      setTimeout(() => loadAllRatings(silentButton), 300);
    }

    if (!CONFIG.showRatingButton) return;
    if ($("#rym-helper-load-ratings")) return;

    const box = document.createElement("div");
    box.className = "rym-helper-toolbar";

    const btn = document.createElement("button");
    btn.id = "rym-helper-load-ratings";
    btn.className = "rym-helper-button";
    btn.textContent = "Load track ratings";
    btn.addEventListener("click", () => loadAllRatings(btn));

    box.appendChild(btn);
    tracks.parentNode.insertBefore(box, tracks);
  }

  /******************************************************************
   * Direct Add to List
   ******************************************************************/

  async function fetchMyLists() {
    const res = await fetch("/api/1/user/me/lists", {
      credentials: "include",
      cache: "no-store",
    });

    if (!res.ok) {
      throw new Error(`Failed to load lists: HTTP ${res.status}`);
    }

    const data = await res.json();
    return data.lists || [];
  }

  async function addSongToListDirect({ songUrl, listId, note }) {
    const songInfo = await getSongInfo(songUrl);

    if (!songInfo?.assocId) {
      throw new Error("Cannot find song assoc_id.");
    }

    const assocId = songInfo.assocId;

    // 这一步不是 iframe，只是获取 RYM 官方 new-item 表单，防止以后它增加 hidden fields。
    const newItemUrl = `/lists/new_item_a?type=z&assoc_id=${encodeURIComponent(
      assocId,
    )}&list_id=${encodeURIComponent(listId)}`;

    const newItemHtml = await fetchText(newItemUrl);
    const doc = new DOMParser().parseFromString(newItemHtml, "text/html");
    const formEl = $("form[action*='new_item_2']", doc);

    if (!formEl) {
      throw new Error("Cannot find official new_item_2 form.");
    }

    const params = new URLSearchParams();

    for (const el of $$("input[name], textarea[name], select[name]", formEl)) {
      const name = el.getAttribute("name");

      if (!name) {
        continue;
      }

      if (el.matches("input[type='checkbox'], input[type='radio']") && !el.checked) {
        continue;
      }

      params.set(name, el.value || "");
    }

    // HAR 里成功请求就是这些字段。
    params.set("page", params.get("page") || "1");
    params.set("list_id", String(listId));
    params.set("item_type", "z");
    params.set("item_assoc_id", String(assocId));
    params.set("item_id", params.get("item_id") || "0");

    // new_item_a 静态 HTML 里可能是 -50，但页面 JS 会 setOrder(0)，你的 HAR 里实际提交的是 0。
    params.set("insert_before", "0");

    params.set("item_name", params.get("item_name") || "");
    params.set("item_description", note || "");

    const action = new URL(formEl.getAttribute("action"), location.origin).href;

    const res = await fetch(action, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params.toString(),
      redirect: "follow",
    });

    if (!res.ok) {
      throw new Error(`Add failed: HTTP ${res.status}`);
    }

    return await res.text();
  }

  function enhanceTrackNumbers() {
    for (const el of getTrackElements()) {
      if (el.dataset.rymHelperTrackNumberEnhanced === "1") {
        continue;
      }

      const info = extractTrackInfo(el);

      if (!info) {
        continue;
      }

      el.dataset.rymHelperTrackNumberEnhanced = "1";

      const original = info.numEl.textContent.trim();
      const btn = document.createElement("button");

      btn.className = "rym-helper-tracknum-button";
      btn.textContent = original || "+";
      btn.title = `Add "${info.title}" to a list`;

      info.numEl.textContent = "";
      info.numEl.appendChild(btn);

      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openAddToListModal(info);
      });
    }
  }

  async function openAddToListModal(track) {
    const { overlay, body } = createModal(`Add to list: ${track.title}`);

    const status = document.createElement("div");
    status.className = "rym-helper-status";
    status.textContent = "Loading your lists…";

    const select = document.createElement("select");
    select.className = "rym-helper-select";
    select.disabled = true;

    const note = document.createElement("textarea");
    note.className = "rym-helper-textarea";
    note.placeholder = "Description / note, optional";
    note.disabled = true;

    const addBtn = document.createElement("button");
    addBtn.className = "rym-helper-button";
    addBtn.textContent = "Add";
    addBtn.disabled = true;

    body.append(status, select, note, addBtn);

    try {
      const lists = await fetchMyLists();

      if (lists.length === 0) {
        status.textContent = "No lists found. Are you logged in?";
        return;
      }

      select.textContent = "";

      for (const list of lists) {
        const opt = document.createElement("option");
        opt.value = String(list.list_id);

        // 你有重名 list，所以这里带上 URL 方便区分。
        opt.textContent = `${list.name} · ${list.url}`;

        select.appendChild(opt);
      }

      const lastListId = String(GM_getValue(LAST_LIST_ID_KEY, ""));
      if (lastListId && $(`option[value="${CSS.escape(lastListId)}"]`, select)) {
        select.value = lastListId;
      }

      select.disabled = false;
      note.disabled = false;
      addBtn.disabled = false;
      status.textContent = `Found ${lists.length} list(s).`;
    } catch (err) {
      status.textContent = `Failed to load lists: ${err.message || err}`;
      return;
    }

    addBtn.addEventListener("click", async () => {
      const listId = select.value;

      addBtn.disabled = true;
      select.disabled = true;
      note.disabled = true;
      addBtn.textContent = "Adding…";
      status.textContent = "Adding through /lists/new_item_2…";

      try {
        await addSongToListDirect({
          songUrl: track.url,
          listId,
          note: note.value,
        });

        GM_setValue(LAST_LIST_ID_KEY, listId);
        status.textContent = "Added. You can check the list page to confirm.";
        addBtn.textContent = "Added ✓";

        setTimeout(() => overlay.remove(), 1000);
      } catch (err) {
        log("add failed", err);

        status.textContent = `Add failed: ${err.message || err}`;
        addBtn.disabled = false;
        select.disabled = false;
        note.disabled = false;
        addBtn.textContent = "Add";
      }
    });
  }

  /******************************************************************
   * Modal + styles
   ******************************************************************/

  function createModal(title) {
    const overlay = document.createElement("div");
    overlay.className = "rym-helper-overlay";

    const modal = document.createElement("div");
    modal.className = "rym-helper-modal";

    const header = document.createElement("div");
    header.className = "rym-helper-modal-header";

    const titleEl = document.createElement("div");
    titleEl.className = "rym-helper-modal-title";
    titleEl.textContent = title;

    const closeBtn = document.createElement("button");
    closeBtn.className = "rym-helper-close";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => overlay.remove());

    header.append(titleEl, closeBtn);

    const body = document.createElement("div");
    body.className = "rym-helper-modal-body";

    modal.append(header, body);
    overlay.appendChild(modal);
    document.body.appendChild(overlay);

    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) {
        overlay.remove();
      }
    });

    return { overlay, modal, body };
  }

  function injectStyles() {
    if ($("#rym-helper-style")) {
      return;
    }

    const style = document.createElement("style");
    style.id = "rym-helper-style";
    style.textContent = `
      .rym-helper-toolbar {
        margin: 0.5em 0 0.8em 0;
      }

      .rym-helper-button {
        border: 1px solid #3c4a63;
        border-radius: 4px;
        padding: 0.35em 0.75em;
        font-size: 12px;
        cursor: pointer;
        background: #20283a;
        color: #d8e6ff;
      }

      .rym-helper-button:hover {
        filter: brightness(1.15);
      }

      .rym-helper-button:disabled {
        opacity: 0.55;
        cursor: wait;
      }

      .rym-helper-track-rating .page_release_section_tracks_track_stats_scores {
        display: inline-flex;
        align-items: center;
        position: relative;
      }

      .rym-helper-track-rating .page_release_section_tracks_track_stats_score_star {
        display: inline-flex;
        align-items: center;
        gap: 0.25em;
        position: relative;
        left: 0.4em;
      }

      .rym-helper-track-rating
        .page_release_section_tracks_track_stats_score_star.pipe_separated::after {
        margin-right: 0.3em;
      }

      .rym-helper-track-rating .page_release_section_tracks_track_stats_rating {
        min-width: 2.35em;
        font-variant-numeric: tabular-nums;
        text-align: left;
      }

      .rym-helper-track-rating img.metadata-star,
      .rym-helper-track-rating img.metadata-star-bold {
        width: 14px;
        height: 14px;
        object-fit: contain;
      }

      .rym-helper-track-rating .page_release_section_tracks_track_stats_count {
        margin-left: 0;
      }

      .rym-helper-tracknum-button {
        border: none;
        background: transparent;
        color: #78b9ff;
        cursor: pointer;
        padding: 0;
        font: inherit;
        text-decoration: none;
      }

      .rym-helper-tracknum-button:hover {
        color: #b9dcff;
        text-decoration: underline;
      }

      .rym-helper-overlay {
        position: fixed;
        inset: 0;
        z-index: 999999;
        background: rgba(0, 0, 0, 0.65);
        display: flex;
        align-items: center;
        justify-content: center;
      }

      .rym-helper-modal {
        width: 520px;
        max-width: calc(100vw - 32px);
        max-height: calc(100vh - 32px);
        overflow: auto;
        background: #111827;
        color: #dbeafe;
        border: 1px solid #39465f;
        border-radius: 8px;
        box-shadow: 0 12px 48px rgba(0, 0, 0, 0.5);
      }

      .rym-helper-modal-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 12px 14px;
        border-bottom: 1px solid #293449;
      }

      .rym-helper-modal-title {
        font-weight: 700;
        line-height: 1.35;
        padding-right: 1em;
      }

      .rym-helper-close {
        border: none;
        background: transparent;
        color: #dbeafe;
        cursor: pointer;
        font-size: 24px;
        line-height: 1;
      }

      .rym-helper-modal-body {
        padding: 14px;
        display: grid;
        gap: 10px;
      }

      .rym-helper-status {
        font-size: 12px;
        opacity: 0.82;
        line-height: 1.4;
      }

      .rym-helper-select,
      .rym-helper-textarea {
        width: 100%;
        box-sizing: border-box;
        background: #0b1220;
        color: #e5efff;
        border: 1px solid #334155;
        border-radius: 4px;
        padding: 0.55em;
      }

      .rym-helper-textarea {
        min-height: 88px;
        resize: vertical;
      }
    `;

    document.head.appendChild(style);
  }

  function init() {
    injectStyles();
    insertRatingButton();
    enhanceTrackNumbers();

    const observer = new MutationObserver(() => {
      insertRatingButton();
      enhanceTrackNumbers();
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
    });

    log("initialized");
  }

  window.addEventListener("load", init);
})();
