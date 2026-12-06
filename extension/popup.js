const $ = (id) => document.getElementById(id);
const DEFAULT_ACCENT = "#d97757";
const DEFAULT_SETTINGS = { autoListen: true, stopOnMatch: false };
const YT_PATH = "M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.6 12 3.6 12 3.6s-7.5 0-9.4.5A3 3 0 0 0 .5 6.2C0 8.1 0 12 0 12s0 3.9.5 5.8a3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1c.5-1.9.5-5.8.5-5.8s0-3.9-.5-5.8zM9.6 15.6V8.4l6.2 3.6-6.2 3.6z";
const NS = "http://www.w3.org/2000/svg";
const accentCache = new Map();
const vizBars = () => [...document.querySelectorAll("#viz i")];
let currentSongKey = null;
let initialized = false;
let clearConfirmTimer = null;

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

function ytIcon() {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  const p = document.createElementNS(NS, "path");
  p.setAttribute("d", YT_PATH);
  svg.append(p);
  return svg;
}

const ytUrl = (s) => `https://www.youtube.com/results?search_query=${encodeURIComponent(`${s.title} ${s.artist}`)}`;
const spotifyUrl = (s) => `https://open.spotify.com/search/${encodeURIComponent(`${s.title} ${s.artist}`)}`;

function link(cls, href, ...children) {
  const a = el("a", cls);
  a.href = href;
  a.target = "_blank";
  a.append(...children);
  return a;
}

async function accentOf(url) {
  if (!url) return DEFAULT_ACCENT;
  if (accentCache.has(url)) return accentCache.get(url);
  let color = DEFAULT_ACCENT;
  try {
    const blob = await (await fetch(url)).blob();
    const bmp = await createImageBitmap(blob, { resizeWidth: 24, resizeHeight: 24 });
    const ctx = new OffscreenCanvas(24, 24).getContext("2d");
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, 24, 24).data;
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) {
      const mx = Math.max(d[i], d[i + 1], d[i + 2]);
      const mn = Math.min(d[i], d[i + 1], d[i + 2]);
      if (mx - mn < 40 || mx < 50 || mn > 215) continue;
      r += d[i]; g += d[i + 1]; b += d[i + 2]; n++;
    }
    if (n > 8) color = `rgb(${Math.round(r / n)}, ${Math.round(g / n)}, ${Math.round(b / n)})`;
  } catch {
    // keep default
  }
  accentCache.set(url, color);
  return color;
}

function heroHtml(s) {
  const stage = el("div", "song-stage");
  const row = el("div", "unfold-row");
  const img = el("img", "cover-art");
  if (s.cover) img.src = s.cover;

  const info = el("div", "info-col");
  info.title = "Click to copy song title & artist";
  const titleEl = el("div", "song-title", s.title);
  const artistEl = el("div", "song-artist", s.artist);
  const badge = el("span", "copy-badge", "Copied!");
  artistEl.append(badge);
  info.append(titleEl, artistEl);
  if (s.remixOf) info.append(el("div", "song-remix", `Heard: ${s.remixOf}`));

  info.addEventListener("click", () => {
    navigator.clipboard.writeText(`${s.title} - ${s.artist}`).catch(() => {});
    badge.classList.add("on");
    setTimeout(() => badge.classList.remove("on"), 1200);
  });

  row.append(img, info);

  const actions = el("div", "song-actions");
  const yt = link("yt", ytUrl(s), ytIcon(), document.createTextNode("Search on YouTube"));
  actions.append(yt, link("ghost", spotifyUrl(s), "Spotify"));
  stage.append(row, actions);

  accentOf(s.cover).then((c) => document.documentElement.style.setProperty("--accent", c));
  return stage;
}

function itemHtml(s) {
  const item = el("div", "item");
  item.title = "Click to view song details";
  const img = el("img");
  if (s.cover) img.src = s.cover;
  const info = el("div", "info");
  info.append(el("div", "t", s.title), el("div", "a", s.artist));
  const yt = link("icon yt-i", ytUrl(s), ytIcon());
  yt.title = "Search on YouTube";
  yt.addEventListener("click", (e) => e.stopPropagation());
  const del = el("button", "icon", "×");
  del.title = "Remove";
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    removeAt(s.at);
  });
  item.addEventListener("click", async () => {
    const { state = {} } = await chrome.storage.session.get("state");
    await chrome.storage.session.set({ state: { ...state, song: s } });
  });
  item.append(img, info, yt, del);
  return item;
}

async function removeAt(at) {
  const { history = [] } = await chrome.storage.local.get("history");
  await chrome.storage.local.set({ history: history.filter((s) => s.at !== at) });
}

async function renderHistory() {
  const { history = [] } = await chrome.storage.local.get("history");
  const q = $("search").value.trim().toLowerCase();
  const shown = history.filter((s) => `${s.title} ${s.artist}`.toLowerCase().includes(q));
  $("clear").style.display = history.length ? "" : "none";
  $("search").style.display = history.length ? "" : "none";
  $("history").replaceChildren(...(shown.length ? shown.map(itemHtml) : [el("div", "empty", history.length ? "No matches." : "No songs yet.")]));
}

function setVizLevels(bars, silent) {
  const nodes = vizBars();
  $("viz").classList.toggle("silent", Boolean(silent));
  nodes.forEach((node, i) => {
    const val = bars && bars[i] != null ? bars[i] : 0.14;
    node.style.transform = `scaleY(${val.toFixed(3)})`;
  });
}

function render(state = {}, animateIfNew = false) {
  const listening = Boolean(state.listening);
  const btn = $("live");
  const island = $("island");

  btn.classList.toggle("listening", listening);
  $("btn-text").textContent = listening ? "Listening…" : "Start listening";
  if (!listening) setVizLevels([0.14, 0.14, 0.14, 0.14, 0.14], true);

  // Subtle notice when a slice couldn't identify a song or tab is silent/uncapturable
  const hintBar = $("hint-bar");
  if (state.hint) {
    $("hint-text").textContent = state.hint;
    hintBar.classList.add("show");
  } else {
    hintBar.classList.remove("show");
  }

  const err = $("error");
  if (state.error) {
    err.textContent = state.error;
    err.classList.add("on");
  } else {
    err.textContent = "";
    err.classList.remove("on");
  }

  const song = state.song;
  const songKey = song ? `${song.title}|${song.artist}|${song.at}` : null;

  if (!song) {
    currentSongKey = null;
    island.classList.remove("has-song", "animate-reveal");
    document.documentElement.style.setProperty("--accent", DEFAULT_ACCENT);
    $("current").replaceChildren();
    return;
  }

  if (songKey !== currentSongKey) {
    const shouldAnimate = animateIfNew && (Date.now() - (song.at || 0) < 4000);
    currentSongKey = songKey;
    $("current").replaceChildren(heroHtml(song));

    if (shouldAnimate) {
      island.classList.remove("has-song", "animate-reveal");
      void island.offsetWidth;
      island.classList.add("has-song", "animate-reveal");
    } else {
      island.classList.remove("animate-reveal");
      island.classList.add("has-song");
    }
  }
}

async function resolveTargetTab() {
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return activeTab;
}

async function startListening() {
  const targetTab = await resolveTargetTab();
  if (targetTab) {
    chrome.runtime.sendMessage({
      target: "background",
      type: "start",
      tabId: targetTab.id,
      tabUrl: targetTab.url || "",
    });
  }
}

$("live").addEventListener("click", async () => {
  const { state = {} } = await chrome.storage.session.get("state");
  if (state.listening) {
    chrome.runtime.sendMessage({ target: "background", type: "stop" });
  } else {
    startListening();
  }
});

$("gear").addEventListener("click", () => {
  const inSettings = document.body.classList.toggle("in-settings");
  $("gear").classList.toggle("active", inSettings);
  $("title").textContent = inSettings ? "Settings" : "Tab Shazam";
});

async function initSettingsAndState() {
  const [{ settings }, { state = {} }] = await Promise.all([
    chrome.storage.local.get("settings"),
    chrome.storage.session.get("state"),
  ]);
  const cfg = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  $("opt-auto").checked = Boolean(cfg.autoListen);
  $("opt-stop-match").checked = Boolean(cfg.stopOnMatch);

  const saveSettings = () => {
    chrome.storage.local.set({
      settings: {
        autoListen: $("opt-auto").checked,
        stopOnMatch: $("opt-stop-match").checked,
      },
    });
  };
  $("opt-auto").addEventListener("change", saveSettings);
  $("opt-stop-match").addEventListener("change", saveSettings);

  render(state, false);
  initialized = true;
  const targetTab = await resolveTargetTab();
  // Whenever popup opens with Auto-listen enabled, immediately start a fresh 5s slice
  // on the current active tab (waking up any 20s sleep and discarding half-recorded old slices).
  if (cfg.autoListen && targetTab) {
    chrome.runtime.sendMessage({
      target: "background",
      type: "start",
      tabId: targetTab.id,
      tabUrl: targetTab.url || "",
    });
  }
}

// Inline two-step confirmation instead of ugly browser confirm() dialog
$("clear").addEventListener("click", () => {
  const btn = $("clear");
  if (btn.classList.contains("confirm")) {
    clearTimeout(clearConfirmTimer);
    btn.classList.remove("confirm");
    btn.textContent = "Clear all";
    chrome.storage.local.set({ history: [] });
  } else {
    btn.classList.add("confirm");
    btn.textContent = "Confirm?";
    clearConfirmTimer = setTimeout(() => {
      btn.classList.remove("confirm");
      btn.textContent = "Clear all";
    }, 3000);
  }
});
$("search").addEventListener("input", renderHistory);

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.target === "popup" && msg.type === "levels") {
    setVizLevels(msg.bars, msg.silent);
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes.state) render(changes.state.newValue, initialized);
  if (area === "local" && changes.history) renderHistory();
});

initSettingsAndState();
renderHistory();
