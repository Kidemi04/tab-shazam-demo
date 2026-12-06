// Mode A: Optimized tabCapture offscreen worker.
// Keeps a warm interactive AudioContext alive, uses a 65ms fade-in ramp when routing
// captured audio back to speakers, and delegates slicing/metering to TabShazamCore.

let sharedCtx = new AudioContext({ latencyHint: "interactive" });

let activeTabId = null;
let currentStream = null;
let currentSource = null;
let currentGain = null;
let currentAnalyser = null;

const toBackground = (m) => chrome.runtime.sendMessage({ target: "background", ...m }).catch(() => {});

const core = globalThis.TabShazamCore.createController({
  sendAudio: (audio, sessionId) => toBackground({ type: "audio", audio, sessionId }),
  sendSilentSlice: (sessionId) => toBackground({ type: "silent-slice", sessionId }),
  sendRecordError: (error, sessionId) => toBackground({ type: "record-error", error, sessionId }),
  sendLevels: (bars, silent) => {
    chrome.runtime.sendMessage({ target: "popup", type: "levels", bars, silent }).catch(() => {});
  },
});

function isStreamAliveForTab(tabId) {
  return Boolean(
    currentStream &&
    currentStream.active &&
    activeTabId === tabId &&
    currentAnalyser &&
    currentStream.getAudioTracks().some((t) => t.readyState === "live")
  );
}

// Tear down only the captured stream/audio nodes WITHOUT touching activeSessionId.
function releaseTracks() {
  activeTabId = null;
  if (currentSource) {
    try { currentSource.disconnect(); } catch {}
    currentSource = null;
  }
  if (currentGain) {
    try { currentGain.disconnect(); } catch {}
    currentGain = null;
  }
  if (currentAnalyser) {
    try { currentAnalyser.disconnect(); } catch {}
    currentAnalyser = null;
  }
  if (currentStream) {
    currentStream.getTracks().forEach((t) => t.stop());
    currentStream = null;
  }
}

function releaseStream() {
  core.pause();
  releaseTracks();
}

async function ensureStreamForTab(tabId, streamId) {
  // Reuse already-active stream for the same tab -> zero audio interruption!
  if (isStreamAliveForTab(tabId)) {
    if (sharedCtx.state === "suspended") await sharedCtx.resume();
    return { stream: currentStream, analyser: currentAnalyser };
  }

  if (!sharedCtx || sharedCtx.state === "closed") {
    sharedCtx = new AudioContext({ latencyHint: "interactive" });
  }
  if (sharedCtx.state === "suspended") {
    await sharedCtx.resume();
  }

  // Stop any previous tab's tracks right before acquiring the new stream
  releaseTracks();

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: streamId,
      },
    },
  });

  // Route to already-running destination immediately with a soft 65ms fade-in ramp
  // so re-attaching tab audio sounds smooth rather than clicking/popping.
  const source = sharedCtx.createMediaStreamSource(stream);
  const gain = sharedCtx.createGain();
  const now = sharedCtx.currentTime;
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(1.0, now + 0.065);
  source.connect(gain);
  gain.connect(sharedCtx.destination);

  const analyser = sharedCtx.createAnalyser();
  analyser.fftSize = 256;
  analyser.minDecibels = -85;
  analyser.maxDecibels = -10;
  analyser.smoothingTimeConstant = 0.45;
  source.connect(analyser);

  currentStream = stream;
  currentSource = source;
  currentGain = gain;
  currentAnalyser = analyser;
  activeTabId = tabId;

  const [track] = stream.getAudioTracks();
  if (track) {
    track.addEventListener("ended", () => {
      if (activeTabId === tabId) {
        const endedSessionId = core.getSessionId();
        releaseStream();
        toBackground({ type: "stream-ended", tabId, sessionId: endedSessionId });
      }
    });
  }

  return { stream, analyser };
}

async function run(tabId, streamId, sessionId) {
  core.pause();
  core.setSessionId(sessionId);
  try {
    const { stream, analyser } = await ensureStreamForTab(tabId, streamId);
    if (sessionId !== core.getSessionId()) return;

    await core.runLoop({
      sessionId,
      getStream: () => stream,
      getAnalyser: () => analyser,
    });
  } catch (e) {
    if (sessionId !== core.getSessionId()) return;
    releaseStream();
    core.notifyError(e, sessionId);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return;

  if (msg.type === "check-stream") {
    sendResponse({ alive: isStreamAliveForTab(msg.tabId), activeTabId });
    return true;
  }

  if (msg.type === "check-or-wake") {
    const alive = Boolean(
      isStreamAliveForTab(msg.tabId) &&
      core.getSessionId() &&
      (!msg.sessionId || core.getSessionId() === msg.sessionId)
    );
    if (alive) {
      core.wakeIfSleeping();
    }
    sendResponse({ alive, activeTabId });
    return true;
  }

  if (msg.type === "stop-all") {
    releaseStream();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "pause") {
    core.pause();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "start") {
    run(msg.tabId, msg.streamId, msg.sessionId);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "result") {
    core.handleResult(msg);
    sendResponse({ ok: true });
    return true;
  }
});
