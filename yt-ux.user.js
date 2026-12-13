// ==UserScript==
// @name         yT-UX
// @namespace    https://github.com/galacticmice/yT-UX
// @author       galacticmice
// @version      1.0.0
// @description  Remember YouTube quality, skip SponsorBlock segments, and expand theater mode.
// @homepageURL  https://github.com/galacticmice/yT-UX
// @supportURL   https://github.com/galacticmice/yT-UX/issues
// @updateURL    https://raw.githubusercontent.com/galacticmice/yT-UX/master/yt-ux.user.js
// @downloadURL  https://raw.githubusercontent.com/galacticmice/yT-UX/master/yt-ux.user.js
// @match        https://www.youtube.com/*
// @noframes
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM.xmlHttpRequest
// @grant        unsafeWindow
// @connect      sponsor.ajay.app
// ==/UserScript==

(() => {
  'use strict';

  // Edit in Tampermonkey, save, and reload YouTube.
  const sponsorBlock = {
    // Available: sponsor, selfpromo, interaction, intro, outro, preview, music_offtopic.
    skipCategories: ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'preview'],
    showHighlights: true,
    showWholeVideoLabels: true,
    highlightKey: 'Enter', // KeyboardEvent.key
    earlySeconds: 0.2,
    lateSeconds: 1,
    endpoint: 'https://sponsor.ajay.app',
  };

  const qualityKey = 'preferredResolution';
  const namedResolutions = { highres: 4320, large: 480, medium: 360, small: 240, tiny: 144 };
  const wholeVideoLabels = {
    sponsor: 'Sponsored video',
    selfpromo: 'Self-promotional video',
    exclusive_access: 'Exclusive access',
  };
  const watchSelector = 'ytd-watch-flexy, ytd-watch-grid';
  const root = document.documentElement;
  const page = unsafeWindow;
  let active;

  const style = document.createElement('style');
  style.textContent = `
    html:has([data-yt-ux-watch][theater]:not([fullscreen], [hidden])):not(:fullscreen):not(:has(:fullscreen)) {
      scrollbar-width: none;
    }
    html:has([data-yt-ux-watch][theater]:not([fullscreen], [hidden])):not(:has(:fullscreen)) #page-manager {
      margin-top: 0 !important;
    }
    html:not(:fullscreen):not(:has(:fullscreen))
      [data-yt-ux-watch][theater]:not([fullscreen], [hidden]) :is(#full-bleed-container, #player-full-bleed-container) {
      height: 100dvh;
      min-height: 100dvh;
      max-height: 100dvh;
    }
    html:has([data-yt-ux-watch][theater]:not([fullscreen], [hidden])):not(:has(:fullscreen)):not([data-yt-ux-header])
      #masthead-container:not(:hover, :focus-within) {
      transform: translateY(-100%);
    }
    .yt-ux-segment-labels {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-block: 4px;
      color: var(--yt-spec-text-secondary, inherit);
      font-size: 1.2rem;
    }
    .yt-ux-segment-labels > span {
      padding: 2px 6px;
      border: 1px solid currentColor;
      border-radius: 4px;
    }
  `;
  function videoId() {
    return location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : null;
  }

  function isCurrent(state) {
    return state === active && state.id === videoId();
  }

  function isAd(player) {
    return player.matches('.ad-showing, .ad-interrupting');
  }

  function isContent(state, video) {
    const player = state.player;
    if (!player?.contains(video) || video.readyState < 1 || isAd(player)) return false;
    try {
      const playingId = player.getVideoData?.()?.video_id;
      return !playingId || playingId === state.id;
    } catch {
      return false;
    }
  }

  function labelResolution(label) {
    const height = label?.match(/^(\d{2,5})\s*p/i);
    if (height) return Number(height[1]);
    const shorthand = label?.match(/^([2458])\s*k\b/i);
    return shorthand ? ({ 2: 1440, 4: 2160, 5: 2880, 8: 4320 })[shorthand[1]] : null;
  }

  function qualityData(player) {
    try {
      const options = player.getAvailableQualityData?.();
      return Array.isArray(options) ? options : [];
    } catch {
      // YouTube can expose the method before the player is initialized.
      return [];
    }
  }

  function resolution(option) {
    const fromId = /^hd(\d{2,5})$/.exec(option.quality);
    return (fromId ? Number(fromId[1]) : namedResolutions[option.quality]) ??
      labelResolution(option.qualityLabel?.trim());
  }

  // Return true only when another readiness check could help.
  function applyQuality(state, video) {
    const player = state.player;
    if (typeof player.setPlaybackQualityRange !== 'function' || !isContent(state, video)) return true;

    try {
      const playing = state.playingVideo === video || player.getPlayerState?.() === 1;
      if (!playing && state.preplayQualityApplied !== undefined) return false;

      let best;
      for (const option of qualityData(player)) {
        if (option?.isPlayable !== true || typeof option.quality !== 'string') continue;
        const height = resolution(option);
        if (!height || height > state.target) continue;
        const premium = Boolean(option.paygatedQualityDetails);
        const format = option.formatId;
        if (premium && !(typeof format === 'number' && format > 0 || typeof format === 'string' && format.trim())) continue;
        if (!best || height > best.height || height === best.height && premium && !best.premium) {
          best = { id: option.quality, height, premium, format };
        }
      }
      if (!best) return true;

      if (!playing && best.height < state.target) {
        state.preplayQualityApplied = false;
        return false;
      }
      if (!state.preplayQualityApplied || best.premium && best.height === state.target) {
        if (best.premium) player.setPlaybackQualityRange(best.id, best.id, best.format);
        else player.setPlaybackQualityRange(best.id, best.id);
      }
      if (playing || best.premium) state.qualityDone = true;
      else state.preplayQualityApplied = true;
      return false;
    } catch {
      // The setter can fail while the player is still getting ready.
      return true;
    }
  }

  const qualityRow = '.ytp-menuitem, [role="menuitemradio"]';

  function rememberQuality(event) {
    if (!active || !event.isTrusted || event.defaultPrevented || event.repeat ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
    const row = event.target instanceof Element && event.target.closest(qualityRow);
    const menu = row && row.closest('.ytp-quality-menu');
    if (!menu || !active.player?.contains(menu) || isAd(active.player) ||
        row.matches('[aria-disabled="true"], :disabled') || !isCurrent(active)) return;
    if (event.type === 'keydown' && event.target.closest('button, a[href], input')) return;

    const label = (row.querySelector('.ytp-menuitem-label') || row).textContent.trim();
    if (!label) return;
    let target = /^auto(?:\s*\([^)]*\))?$/i.test(label) ? 'auto' : labelResolution(label);
    if (!target) {
      const option = qualityData(active.player).find(item => item?.qualityLabel?.trim() === label);
      if (option) target = option.quality === 'auto' ? 'auto' : resolution(option);
    }
    active.qualityDone = true;
    active.manualQuality = true;
    if (target) {
      if (target !== GM_getValue(qualityKey, 'auto')) GM_setValue(qualityKey, target);
      return;
    }

    // Confirm localized Auto through the native setting after YouTube handles the selection.
    const state = active;
    const player = state.player;
    const before = player.getUserPlaybackQualityPreference?.();
    if (!before || before === 'auto' && row.getAttribute('aria-checked') !== 'true') return;
    setTimeout(() => {
      if (isCurrent(state) && state.player === player && player.getUserPlaybackQualityPreference?.() === 'auto' &&
          GM_getValue(qualityKey, 'auto') !== 'auto') GM_setValue(qualityKey, 'auto');
    }, 0);
  }

  async function requestSegments(url, signal) {
    if (url.origin !== 'https://sponsor.ajay.app') {
      const response = await fetch(url, { signal, credentials: 'omit' });
      return response.ok ? response.json() : null;
    }

    const request = GM.xmlHttpRequest({ method: 'GET', url: url.href, anonymous: true, responseType: 'json' });
    const abort = () => request.abort();
    signal.addEventListener('abort', abort, { once: true });
    try {
      const response = await request;
      return response.status === 200 ? response.response : null;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  async function loadSegments(state) {
    const actionTypes = [];
    if (sponsorBlock.skipCategories.length) actionTypes.push('skip');
    if (sponsorBlock.showHighlights) actionTypes.push('poi');
    if (sponsorBlock.showWholeVideoLabels) actionTypes.push('full');
    if (!actionTypes.length) return;

    function hasStartTime() {
      const params = new URLSearchParams(location.search);
      return params.has('t') || params.has('start');
    }

    let sought = hasStartTime();
    function onSeeking(event) {
      const video = event.target;
      if (video instanceof HTMLVideoElement && video.matches('#movie_player video.html5-main-video') &&
          isCurrent(state) && !isAd(video.closest('#movie_player'))) sought = true;
    }

    try {
      const url = new URL(sponsorBlock.endpoint);
      if (url.protocol !== 'https:') return;
      url.pathname = `${url.pathname.replace(/\/+$/, '')}/api/skipSegments`;
      const categories = new Set(sponsorBlock.skipCategories);
      if (sponsorBlock.showHighlights) categories.add('poi_highlight');
      if (sponsorBlock.showWholeVideoLabels) Object.keys(wholeVideoLabels).forEach(category => categories.add(category));
      url.search = new URLSearchParams({
        videoID: state.id,
        categories: JSON.stringify([...categories]),
        actionTypes: JSON.stringify(actionTypes),
      });
      const signal = AbortSignal.any([state.controller.signal, AbortSignal.timeout(8000)]);
      if (sponsorBlock.skipCategories.length) document.addEventListener('seeking', onSeeking, { capture: true, signal });
      const segments = await requestSegments(url, signal);
      if (!isCurrent(state) || !Array.isArray(segments)) return;

      for (const item of segments) {
        if (item?.actionType === 'full' && sponsorBlock.showWholeVideoLabels && Object.hasOwn(wholeVideoLabels, item.category)) {
          state.labels.add(wholeVideoLabels[item.category]);
          continue;
        }
        if (!Array.isArray(item?.segment)) continue;
        const [start, end] = item.segment;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) continue;
        if (item.actionType === 'skip' && end > start && sponsorBlock.skipCategories.includes(item.category)) {
          state.skips.push([start, end]);
        }
        if (item.actionType === 'poi' && sponsorBlock.showHighlights && item.category === 'poi_highlight') {
          state.highlight = Math.min(state.highlight ?? Infinity, end);
        }
      }
      state.skips.sort((first, second) => first[0] - second[0]);
      waitForPlayer(state);
      if (state.skips.length && !sought && !hasStartTime()) {
        skipSegment(state, state.player?.querySelector('video.html5-main-video'), true);
      }
      if (state.skips.length) {
        document.addEventListener('timeupdate', function onTimeUpdate(event) {
          skipSegment(state, event.target);
          if (!state.skips.length) document.removeEventListener('timeupdate', onTimeUpdate, true);
        }, { capture: true, signal: state.controller.signal });
      }
    } catch {
      // Missing data, navigation, and request failures leave native playback alone.
    } finally {
      document.removeEventListener('seeking', onSeeking, true);
    }
  }

  function skipSegment(state, video, catchUp = false) {
    if (!state.skips.length || !(video instanceof HTMLVideoElement) || video.paused || video.seeking) return;
    const time = video.currentTime;
    const duration = video.duration;
    const match = state.skips.find(([start, end]) => time < end && end <= duration &&
      (catchUp ? time >= start : time >= start - sponsorBlock.earlySeconds && time <= start + sponsorBlock.lateSeconds));
    if (!match || !isCurrent(state) || !isContent(state, video)) return;

    const start = match[0];
    let end = match[1];
    state.skips = state.skips.filter(([rangeStart, rangeEnd]) => {
      if (rangeEnd > duration || rangeEnd < start || rangeStart > end) return true;
      end = Math.max(end, rangeEnd);
      return false;
    });
    video.currentTime = end;
  }

  function hasPlayableHighlight(state, video) {
    return state.highlight !== undefined && Number.isFinite(video?.duration) &&
      state.highlight < video.duration && isContent(state, video);
  }

  function updateLabels(state, video) {
    const showHighlight = hasPlayableHighlight(state, video);
    if (!showHighlight && !state.labels.size) {
      state.labelNode?.remove();
      state.labelNode = undefined;
      return false;
    }
    if (state.labelNode?.isConnected && state.highlightShown === showHighlight) return false;
    const title = state.watch?.querySelector('#title h1, h1.ytd-watch-metadata, h1.title.ytd-video-primary-info-renderer');
    if (!title) return true;

    const wrapper = document.createElement('div');
    wrapper.className = 'yt-ux-segment-labels';
    for (const label of state.labels) {
      const badge = document.createElement('span');
      badge.textContent = label;
      wrapper.append(badge);
    }
    if (showHighlight) {
      const label = document.createElement('span');
      label.textContent = `Highlight · ${sponsorBlock.highlightKey}`;
      wrapper.append(label);
    }
    state.labelNode?.remove();
    title.after(wrapper);
    state.labelNode = wrapper;
    state.highlightShown = showHighlight;
    return false;
  }

  function jumpToHighlight(event) {
    if (event.key !== sponsorBlock.highlightKey || active?.highlight === undefined || event.defaultPrevented ||
        event.repeat || event.isComposing || event.ctrlKey || event.altKey || event.metaKey ||
        event.shiftKey && event.key.length !== 1 ||
        !isCurrent(active)) return;
    const focused = event.composedPath();
    if (focused.some(node => node instanceof HTMLElement && (node.isContentEditable || node.matches(
      'button, a[href], input, textarea, select, video[controls], [role="button"], [role="slider"], ' +
      '[role="textbox"], [role^="menu"], [role="combobox"], [role="listbox"], [role="dialog"], .ytp-settings-menu'
    )))) return;
    const video = active.player?.querySelector('video.html5-main-video');
    if (!hasPlayableHighlight(active, video)) return;

    const highlight = active.highlight;
    video.currentTime = highlight;
    // Honor the explicit jump through any segment that covers its landing point.
    active.skips = active.skips.filter(([start, end]) => end <= highlight || start - sponsorBlock.earlySeconds > highlight);
    active.highlight = undefined;
    updateLabels(active, video);
    event.preventDefault();
    event.stopPropagation();
  }

  function observeTheater(state, watch) {
    let theater = false;
    function notifyResize() {
      const next = watch.hasAttribute('theater');
      if (theater === next) return;
      theater = next;
      if (state.watch === watch && watch.isConnected && !watch.hidden && !watch.hasAttribute('fullscreen') &&
          !document.fullscreenElement && isCurrent(state)) {
        document.dispatchEvent(new Event('resize', { bubbles: true }));
      }
    }

    state.theaterObserver = new MutationObserver(notifyResize);
    state.theaterObserver.observe(watch, { attributeFilter: ['theater'] });
    notifyResize();
  }

  function refresh(state, playingVideo) {
    const watch = [...page.document.querySelectorAll(watchSelector)].find(node => !node.hidden &&
      (!node.hasAttribute('video-id') || node.getAttribute('video-id') === state.id));
    if (!watch) return true;
    if (state.watch !== watch) {
      state.theaterObserver?.disconnect();
      state.watch?.removeAttribute('data-yt-ux-watch');
      state.labelNode?.remove();
      state.watch = watch;
      watch.setAttribute('data-yt-ux-watch', '');
      observeTheater(state, watch);
    }
    const player = watch.querySelector('#movie_player.html5-video-player');
    if (state.player !== player) {
      state.player = player;
      state.playingVideo = undefined;
      state.preplayQualityApplied = undefined;
      state.qualityDone = state.manualQuality || !Number.isFinite(state.target);
    }
    const video = state.player?.querySelector('video.html5-main-video');
    if (!state.qualityDone && playingVideo && playingVideo === video &&
        state.playingVideo !== video && isContent(state, video)) state.playingVideo = video;
    if (!state.theaterDone && !watch.hasAttribute('fullscreen') && !document.fullscreenElement) {
      const button = state.player?.querySelector('.ytp-size-button');
      if (watch.hasAttribute('theater') || button && !button.disabled && button.getClientRects().length) {
        state.theaterDone = true;
        if (!watch.hasAttribute('theater')) button.click();
      }
    }
    const waitingForQuality = !state.qualityDone && (!video || applyQuality(state, video));
    return updateLabels(state, video) || !state.theaterDone || waitingForQuality;
  }

  function waitForPlayer(state, playingVideo) {
    clearTimeout(state.timer);
    const deadline = performance.now() + 5000;
    function check() {
      if (!isCurrent(state)) return;
      const waitingForPage = refresh(state, playingVideo);
      if (waitingForPage && performance.now() < deadline) {
        state.timer = setTimeout(check, 200);
      }
    }
    check();
  }

  function endWatch() {
    if (!active) return;
    active.theaterObserver?.disconnect();
    active.controller.abort();
    clearTimeout(active.timer);
    active.labelNode?.remove();
    active.watch?.removeAttribute('data-yt-ux-watch');
    root.removeAttribute('data-yt-ux-header');
    active = undefined;
  }

  function startWatch() {
    const id = videoId();
    if (active && id === active.id) {
      waitForPlayer(active);
      return;
    }
    endWatch();
    if (!id) return;
    if (!style.isConnected) document.head.append(style);

    const target = GM_getValue(qualityKey, 'auto');
    active = {
      id, target, qualityDone: !Number.isFinite(target), theaterDone: false,
      controller: new AbortController(), skips: [], labels: new Set(),
    };
    waitForPlayer(active);
    loadSegments(active);
  }

  function onMediaReady(event) {
    if (active && event.target instanceof HTMLVideoElement &&
        event.target.matches('#movie_player video.html5-main-video')) {
      waitForPlayer(active, event.type === 'playing' ? event.target : undefined);
    }
  }

  function onDurationChange(event) {
    if (active?.highlight !== undefined && active.player?.querySelector('video.html5-main-video') === event.target &&
        isCurrent(active)) updateLabels(active, event.target);
  }

  document.addEventListener('yt-navigate-finish', startWatch);
  document.addEventListener('loadedmetadata', onMediaReady, true);
  document.addEventListener('durationchange', onDurationChange, true);
  document.addEventListener('playing', onMediaReady, true);
  document.addEventListener('fullscreenchange', () => { if (active && isCurrent(active)) refresh(active); });
  document.addEventListener('click', rememberQuality, true);
  document.addEventListener('keydown', rememberQuality, true);
  document.addEventListener('keydown', jumpToHighlight, true);
  document.addEventListener('pointermove', event => {
    if (active) root.toggleAttribute('data-yt-ux-header', event.clientY <= 35 && active.watch?.hasAttribute('theater') === true);
  }, { passive: true });
  root.addEventListener('pointerleave', () => root.removeAttribute('data-yt-ux-header'));
  startWatch();
})();
