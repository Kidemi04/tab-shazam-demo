// Mode B: Zero-stutter capture directly from playing <video>/<audio> elements via captureStream().
// Never mutes or reroutes the tab's native audio output.
(() => {
  if (globalThis.__tabShazamElementAgent) return;
  globalThis.__tabShazamElementAgent = true;

  const toBackground = (m) => chrome.runtime.sendMessage({ target: "background", ...m }).catch(() => {});

  const core = globalThis.TabShazamCore.createController({
    sendAudio: (audio, sessionId) => toBackground({ type: "audio", audio, sessionId }),
    sendSilentSlice: (sessionId) => toBackground({ type: "silent-slice", sessionId }),
    sendRecordError: (error, sessionId) => toBackground({ type: "record-error", error, sessionId }),
    sendLevels: (bars, silent) => {
      chrome.runtime.sendMessage({ target: "popup", type: "levels", bars, silent }).catch(() => {});
    },
  });

  let sharedCtx = null;
  let currentElement = null;
  let currentStream = null;
  let currentSource = null;
  let currentAnalyser = null;
  let currentZeroGain = null;
  let lifePort = null;

  function ensureLifePort(sessionId) {
    try {
      if (lifePort) {
        try { lifePort.disconnect(); } catch {}
      }
      lifePort = chrome.runtime.connect({ name: "element-capture" });
      lifePort.postMessage({ type: "hello", sessionId });
      lifePort.onDisconnect.addListener(() => {
        lifePort = null;
      });
    } catch {}
  }

  function collectMediaElements(root = document, out = []) {
    try {
      const els = root.querySelectorAll ? root.querySelectorAll("video, audio") : [];
      for (const el of els) out.push(el);
      const all = root.querySelectorAll ? root.querySelectorAll("*") : [];
      for (const el of all) {
        if (el.shadowRoot) collectMediaElements(el.shadowRoot, out);
      }
    } catch {}
    return out;
  }

  function isElementPlaying(el) {
    return Boolean(
      el &&
      !el.paused &&
      !el.ended &&
      !el.muted &&
      el.volume > 0 &&
      el.readyState >= 2
    );
  }

  function pickBestPlayingElement() {
    const all = collectMediaElements().filter(isElementPlaying);
    if (!all.length) return null;
    all.sort((a, b) => {
      const ra = a.getBoundingClientRect ? a.getBoundingClientRect() : { width: 0, height: 0 };
      const rb = b.getBoundingClientRect ? b.getBoundingClientRect() : { width: 0, height: 0 };
      return rb.width * rb.height - ra.width * ra.height;
    });
    return all[0];
  }

  function detachNodes() {
    if (currentSource) {
      try { currentSource.disconnect(); } catch {}
      currentSource = null;
    }
    if (currentAnalyser) {
      try { currentAnalyser.disconnect(); } catch {}
      currentAnalyser = null;
    }
    if (currentZeroGain) {
      try { currentZeroGain.disconnect(); } catch {}
      currentZeroGain = null;
    }
    currentStream = null;
    currentElement = null;
  }

  function stopAll() {
    core.pause();
    detachNodes();
    if (lifePort) {
      try { lifePort.disconnect(); } catch {}
      lifePort = null;
    }
  }

  async function bindElement(el) {
    if (!el) return false;
    try {
      const raw = el.captureStream
        ? el.captureStream()
        : el.mozCaptureStream
        ? el.mozCaptureStream()
        : null;
      if (!raw) return false;

      const audioTracks = raw.getAudioTracks().filter((t) => t.readyState === "live" && t.enabled);
      if (!audioTracks.length) return false;

      const audioStream = new MediaStream(audioTracks);

      if (!sharedCtx || sharedCtx.state === "closed") {
        sharedCtx = new AudioContext({ latencyHint: "interactive" });
      }
      if (sharedCtx.state === "suspended") {
        await sharedCtx.resume().catch(() => {});
      }

      const source = sharedCtx.createMediaStreamSource(audioStream);
      const analyser = sharedCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.minDecibels = -85;
      analyser.maxDecibels = -10;
      analyser.smoothingTimeConstant = 0.45;

      // Connect through a 0-gain node to destination so Chromium's Web Audio clock
      // actively pulls samples for AnalyserNode without adding any sound to speakers.
      const zeroGain = sharedCtx.createGain();
      zeroGain.gain.value = 0;

      source.connect(analyser);
      analyser.connect(zeroGain);
      zeroGain.connect(sharedCtx.destination);

      detachNodes();
      currentElement = el;
      currentStream = audioStream;
      currentSource = source;
      currentAnalyser = analyser;
      currentZeroGain = zeroGain;
      return true;
    } catch {
      return false;
    }
  }

  // Automatically follow new media elements when playlist/video switches inside the page
  document.addEventListener(
    "play",
    (e) => {
      if (!core.getSessionId()) return;
      const t = e.target;
      if (t && (t.tagName === "VIDEO" || t.tagName === "AUDIO")) {
        if (t !== currentElement || !isElementPlaying(currentElement)) {
          bindElement(t);
        }
      }
    },
    true
  );

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function probeAndStart(sessionId) {
    core.pause();
    core.setSessionId(sessionId);

    // 1. Find a currently playing <video> or <audio> (wait up to 200ms in case play just started)
    let el = pickBestPlayingElement();
    if (!el) {
      for (let i = 0; i < 4; i++) {
        await sleep(50);
        if (sessionId !== core.getSessionId()) return { ok: false, reason: "cancelled" };
        el = pickBestPlayingElement();
        if (el) break;
      }
    }
    if (!el) {
      stopAll();
      return { ok: false, reason: "no-playing-element" };
    }

    const bound = await bindElement(el);
    if (!bound || !currentAnalyser) {
      stopAll();
      return { ok: false, reason: "capture-failed" };
    }

    // 2. Verify non-silent audio within 1500ms (resolves in ~50-100ms when music is playing;
    //    detects CORS-silenced streams or DRM silence and falls back to Mode A tabCapture).
    const timeBuf = new Uint8Array(currentAnalyser.fftSize);
    let audible = false;
    const maxChecks = 30; // 30 * 50ms = 1500ms max
    for (let i = 0; i < maxChecks; i++) {
      if (sessionId !== core.getSessionId()) return { ok: false, reason: "cancelled" };
      if (!isElementPlaying(currentElement)) {
        const nextEl = pickBestPlayingElement();
        if (!nextEl || !(await bindElement(nextEl))) {
          stopAll();
          return { ok: false, reason: "element-stopped" };
        }
      }

      currentAnalyser.getByteTimeDomainData(timeBuf);
      let sumSq = 0;
      let maxDiff = 0;
      for (let j = 0; j < timeBuf.length; j++) {
        const diff = Math.abs(timeBuf[j] - 128);
        if (diff > maxDiff) maxDiff = diff;
        const v = (timeBuf[j] - 128) / 128;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / timeBuf.length);
      if (rms >= 0.0015 || maxDiff >= 2) {
        audible = true;
        break;
      }
      await sleep(50);
    }

    if (!audible) {
      stopAll();
      return { ok: false, reason: "silent-or-cors" };
    }

    // 3. Confirmed working! Start keepalive port and recognition loop immediately.
    ensureLifePort(sessionId);
    core
      .runLoop({
        sessionId,
        getStream: () => currentStream,
        getAnalyser: () => currentAnalyser,
        ensureLiveStream: async () => {
          const hasLiveTrack =
            currentStream &&
            currentStream.getAudioTracks().some((t) => t.readyState === "live" && t.enabled);
          if (isElementPlaying(currentElement) && hasLiveTrack) return true;
          const next = pickBestPlayingElement();
          if (next) {
            const ok = await bindElement(next);
            if (ok) return true;
          }
          return Boolean(hasLiveTrack);
        },
      })
      .catch((e) => {
        core.notifyError(e, sessionId);
        stopAll();
      });

    return { ok: true };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== "element-capture") return;

    if (msg.type === "check-or-wake") {
      const alive = Boolean(
        core.getSessionId() &&
        (!msg.sessionId || core.getSessionId() === msg.sessionId) &&
        currentStream &&
        currentStream.getAudioTracks().some((t) => t.readyState === "live")
      );
      if (alive) {
        core.wakeIfSleeping();
      }
      sendResponse({ alive });
      return true;
    }

    if (msg.type === "probe-and-start") {
      probeAndStart(msg.sessionId).then(sendResponse);
      return true;
    }

    if (msg.type === "pause" || msg.type === "stop-all") {
      stopAll();
      sendResponse({ ok: true });
      return true;
    }

    if (msg.type === "result") {
      core.handleResult(msg);
      sendResponse({ ok: true });
      return true;
    }
  });
})();
