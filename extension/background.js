const HOST = "com.tabshazam.host";
const DEFAULT_SETTINGS = { autoListen: true, stopOnMatch: false };

let opQueue = Promise.resolve();

// Persistent Native Messaging port so Python + shazamio stay warm in memory
let nativePort = null;
let reqSeq = 0;
const pendingNative = new Map();

function getNativePort() {
  if (nativePort) return nativePort;
  const port = chrome.runtime.connectNative(HOST);
  port.onMessage.addListener((msg) => {
    const cb = pendingNative.get(msg.id);
    if (cb) {
      pendingNative.delete(msg.id);
      cb.resolve(msg);
    }
  });
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError?.message || "Native host disconnected";
    nativePort = null;
    for (const [, cb] of pendingNative) cb.reject(new Error(err));
    pendingNative.clear();
  });
  nativePort = port;
  return port;
}

function callNativeHost(payload) {
  return new Promise((resolve, reject) => {
    try {
      const id = ++reqSeq;
      const port = getNativePort();
      pendingNative.set(id, { resolve, reject });
      port.postMessage({ ...payload, id });
    } catch (e) {
      reject(e);
    }
  });
}

function serialize(fn) {
  opQueue = opQueue.then(fn, fn);
  return opQueue;
}

async function getState() {
  return (await chrome.storage.session.get("state")).state || {};
}

async function setState(patch, replace = false) {
  const state = replace ? patch : { ...(await getState()), ...patch };
  await chrome.storage.session.set({ state });
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["USER_MEDIA"],
    justification: "Record tab audio to identify the song",
  });
}

async function closeOffscreen() {
  if (await chrome.offscreen.hasDocument()) {
    await chrome.offscreen.closeDocument();
  }
}

function isCapturableUrl(url = "") {
  return /^https?:\/\//i.test(url) || /^file:\/\//i.test(url);
}

async function sendToCaptureTarget(state, payload) {
  if (state && state.source === "element" && state.tabId) {
    await chrome.tabs.sendMessage(state.tabId, { target: "element-capture", ...payload }).catch(() => {});
  } else {
    await chrome.runtime.sendMessage({ target: "offscreen", ...payload }).catch(() => {});
  }
}

// Mode B: Attempt zero-stutter HTMLMediaElement.captureStream() inside the active tab.
async function tryElementCapture(tabId, sessionId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["capture-core.js", "element-capture.js"],
    });
    const res = await chrome.tabs.sendMessage(tabId, {
      target: "element-capture",
      type: "probe-and-start",
      sessionId,
    });
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
}

// Track element-capture page lifecycle so full-page navigation cleanly resets listening state
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "element-capture") return;
  const tabId = port.sender?.tab?.id;
  let portSessionId = 0;

  port.onMessage.addListener((msg) => {
    if (msg && msg.type === "hello") {
      portSessionId = msg.sessionId || 0;
    }
  });

  port.onDisconnect.addListener(async () => {
    const s = await getState();
    if (
      s.listening &&
      s.source === "element" &&
      ((portSessionId && s.sessionId === portSessionId) || (!portSessionId && s.tabId === tabId))
    ) {
      await setState(
        {
          listening: false,
          tabId: null,
          source: null,
          sessionId: Date.now(),
          song: s.song || null,
          hint: null,
          error: null,
        },
        true
      );
    }
  });
});

function start(tabId, tabUrl) {
  return serialize(async () => {
    const sessionId = Date.now();
    try {
      const prev = await getState();
      if (tabUrl && !isCapturableUrl(tabUrl)) {
        if (prev.source === "element" && prev.tabId) {
          await chrome.tabs.sendMessage(prev.tabId, { target: "element-capture", type: "stop-all" }).catch(() => {});
        }
        await chrome.runtime.sendMessage({ target: "offscreen", type: "stop-all" }).catch(() => {});
        await setState(
          {
            listening: false,
            tabId: null,
            source: null,
            sessionId,
            song: prev.song || null,
            hint: "Open a tab playing music to start.",
            error: null,
          },
          true
        );
        return;
      }

      try { getNativePort(); } catch {}

      // 1. If already actively listening on this exact same tab, do NOT interrupt an ongoing
      //    5s/9s recording slice (only wake up if it's resting in the 20s post-match sleep).
      if (prev.listening && prev.tabId === tabId) {
        if (prev.source === "element") {
          const status = await chrome.tabs
            .sendMessage(tabId, { target: "element-capture", type: "check-or-wake", sessionId: prev.sessionId })
            .catch(() => null);
          if (status && status.alive) return;
        } else if (await chrome.offscreen.hasDocument()) {
          const status = await chrome.runtime
            .sendMessage({ target: "offscreen", type: "check-or-wake", tabId, sessionId: prev.sessionId })
            .catch(() => null);
          if (status && status.alive) return;
        }
      }

      // Stop any previous element-capture session on another tab
      if (prev.tabId && prev.tabId !== tabId && prev.source === "element") {
        await chrome.tabs.sendMessage(prev.tabId, { target: "element-capture", type: "stop-all" }).catch(() => {});
      }

      // 2. Check if offscreen already holds a warm, live tabCapture stream for this exact tab.
      //    If so, reusing it is instant and produces zero audio interruption.
      let canReuseTabStream = false;
      if (prev.tabId === tabId && (await chrome.offscreen.hasDocument())) {
        try {
          const status = await chrome.runtime.sendMessage({ target: "offscreen", type: "check-stream", tabId });
          canReuseTabStream = Boolean(status && status.alive);
        } catch {
          canReuseTabStream = false;
        }
      }

      const keepSong = prev.tabId === tabId ? prev.song || null : null;

      // 3. Mode B first: Try zero-stutter direct media element capture (<video>/<audio>.captureStream).
      if (!canReuseTabStream) {
        // Release any previous tab's tabCapture stream in offscreen so its native audio is restored
        if (await chrome.offscreen.hasDocument()) {
          await chrome.runtime.sendMessage({ target: "offscreen", type: "stop-all" }).catch(() => {});
        }

        await setState(
          { listening: true, tabId, source: "element", sessionId, song: keepSong, misses: 0, hint: null, error: null },
          true
        );

        const elementOk = await tryElementCapture(tabId, sessionId);
        if (elementOk) {
          return;
        }
      }

      // 4. Mode A fallback: Optimized tabCapture (pre-warmed offscreen + 65ms fade-in).
      await ensureOffscreen();

      let streamId = null;
      if (!canReuseTabStream) {
        await chrome.runtime.sendMessage({ target: "offscreen", type: "stop-all" }).catch(() => {});
        try {
          streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
        } catch {
          // Fallback if TabCaptureRegistry still held a lock on the tab
          await closeOffscreen();
          await ensureOffscreen();
          streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
        }
      }

      await setState(
        { listening: true, tabId, source: "tab", sessionId, song: keepSong, misses: 0, hint: null, error: null },
        true
      );
      await chrome.runtime.sendMessage({ target: "offscreen", type: "start", tabId, streamId, sessionId });
    } catch (e) {
      const msg = String(e.message || e);
      const isRestricted = /cannot capture|chrome:\/\/|activeTab|extension/i.test(msg);
      await setState(
        {
          listening: false,
          tabId: null,
          source: null,
          sessionId,
          hint: isRestricted ? "Open a web page playing music, then click Tab Shazam." : null,
          error: isRestricted ? null : msg,
        },
        true
      );
    }
  });
}

function stop() {
  return serialize(async () => {
    const sessionId = Date.now();
    const prev = await getState();
    await sendToCaptureTarget(prev, { type: "pause" });
    await setState(
      { listening: false, tabId: prev.tabId, source: prev.source || null, sessionId, song: prev.song || null, misses: 0, hint: null, error: null },
      true
    );
  });
}

async function saveToHistory(song) {
  const { history = [] } = await chrome.storage.local.get("history");
  const last = history[0];
  if (last && last.title === song.title && last.artist === song.artist) return;
  await chrome.storage.local.set({ history: [song, ...history].slice(0, 50) });
}

async function identify(audio, sessionId) {
  const initial = await getState();
  if (!initial.listening || initial.sessionId !== sessionId) return;

  let found = false;
  let retryMs = 0;
  try {
    const res = await callNativeHost({ type: "recognize", audio });
    const cur = await getState();
    if (!cur.listening || cur.sessionId !== sessionId) return;
    if (!res || !res.ok) throw new Error((res && res.error) || "host returned no result");

    retryMs = res.retry_ms || 0;
    if (res.found) {
      found = true;
      const prev = cur.song;
      const isSameSong = prev && prev.title === res.title && prev.artist === res.artist;
      const song = isSameSong
        ? prev
        : { title: res.title, artist: res.artist, cover: res.cover, url: res.url, remixOf: res.remix_of, at: Date.now() };
      await saveToHistory(song);
      const { stopOnMatch } = await getSettings();
      if (stopOnMatch) {
        await sendToCaptureTarget(cur, { type: "pause" });
        await setState({ listening: false, sessionId: Date.now(), song, misses: 0, hint: null });
        return;
      }
      await setState({ song, misses: 0, hint: null });
    } else {
      const misses = (cur.misses || 0) + 1;
      await setState({
        misses,
        hint: "Couldn’t catch the song yet — still listening…",
      });
    }
  } catch (e) {
    const cur = await getState();
    if (cur.sessionId !== sessionId) return;
    await sendToCaptureTarget(cur, { type: "pause" });
    await setState({ listening: false, error: String(e.message || e) });
    return;
  }

  const after = await getState();
  if (after.listening && after.sessionId === sessionId) {
    await sendToCaptureTarget(after, { type: "result", sessionId, found, retryMs });
  }
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const s = await getState();
  if (s.tabId === tabId) {
    if (s.source === "tab") {
      await chrome.runtime.sendMessage({ target: "offscreen", type: "stop-all" }).catch(() => {});
    }
    await setState({ listening: false, tabId: null, source: null, sessionId: Date.now(), song: s.song || null, hint: null, error: null }, true);
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.target !== "background") return;
  if (msg.type === "start") start(msg.tabId, msg.tabUrl);
  else if (msg.type === "stop") stop();
  else if (msg.type === "audio") identify(msg.audio, msg.sessionId);
  else if (msg.type === "stream-ended") {
    getState().then((s) => {
      if ((msg.sessionId && s.sessionId === msg.sessionId) || (!msg.sessionId && s.tabId === msg.tabId)) {
        setState({ listening: false, tabId: null, source: null, sessionId: Date.now(), song: s.song || null, hint: null, error: null }, true);
      }
    });
  } else if (msg.type === "silent-slice") {
    getState().then((cur) => {
      if (cur.listening && cur.sessionId === msg.sessionId) {
        setState({ hint: "No audio detected in this tab — play music louder." });
      }
    });
  } else if (msg.type === "record-error") {
    getState().then((cur) => {
      if (cur.sessionId === msg.sessionId) {
        setState({ listening: false, error: msg.error });
      }
    });
  }
});
