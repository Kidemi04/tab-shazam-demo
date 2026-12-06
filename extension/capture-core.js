// Shared audio level meter, MediaRecorder slicer, and Shazam recognition loop.
// Used by both offscreen.js (Mode A: tabCapture) and element-capture.js (Mode B: HTMLMediaElement.captureStream).
(() => {
  if (globalThis.TabShazamCore) return;

  const FIRST_SLICE_MS = 5000;  // 5s quick first check
  const FULL_SLICE_MS = 9000;   // 9s full window
  const RECHECK_MS = 20000;     // pause after a match before checking for a new song
  const MIN_AUDIO_BYTES = 4000; // skip calling Shazam if recorded slice is purely silent

  function createController({ sendAudio, sendSilentSlice, sendRecordError, sendLevels }) {
    let activeSessionId = 0;
    let idleSleeping = false;
    let levelTimer = null;
    let currentRecorder = null;
    let resolveResult = null;
    let resolveSleep = null;

    function interruptibleSleep(ms, isRecheck = false) {
      idleSleeping = isRecheck;
      return new Promise((resolve) => {
        const done = () => {
          idleSleeping = false;
          resolveSleep = null;
          resolve();
        };
        const t = setTimeout(done, ms);
        resolveSleep = () => {
          clearTimeout(t);
          done();
        };
      });
    }

    function pause() {
      activeSessionId = 0;
      idleSleeping = false;
      if (levelTimer) {
        clearInterval(levelTimer);
        levelTimer = null;
      }
      if (resolveSleep) {
        resolveSleep();
      }
      if (resolveResult) {
        resolveResult({ found: false, cancelled: true });
        resolveResult = null;
      }
      if (currentRecorder && currentRecorder.state !== "inactive") {
        try { currentRecorder.stop(); } catch {}
      }
      currentRecorder = null;
    }

    function wakeIfSleeping() {
      if (idleSleeping && resolveSleep) {
        resolveSleep();
        return true;
      }
      return false;
    }

    function handleResult(msg) {
      if (msg && msg.sessionId === activeSessionId && resolveResult) {
        const r = resolveResult;
        resolveResult = null;
        r(msg);
      }
    }

    function startLevelMeter(getAnalyser, sessionId) {
      if (levelTimer) clearInterval(levelTimer);

      const bands = [
        { range: [22, 42], weight: 1.25, maxScale: 0.68 },
        { range: [4, 10],  weight: 0.82, maxScale: 0.88 },
        { range: [2, 7],   weight: 0.78, maxScale: 1.00 },
        { range: [10, 22], weight: 1.05, maxScale: 0.86 },
        { range: [32, 60], weight: 1.45, maxScale: 0.64 },
      ];

      let agcPeak = 0.35;
      const prev = [0.14, 0.14, 0.14, 0.14, 0.14];
      let freq = null;
      let time = null;

      levelTimer = setInterval(() => {
        if (sessionId !== activeSessionId) return;
        const analyser = typeof getAnalyser === "function" ? getAnalyser() : getAnalyser;
        if (!analyser) return;

        if (!freq || freq.length !== analyser.frequencyBinCount) {
          freq = new Uint8Array(analyser.frequencyBinCount);
          time = new Uint8Array(analyser.fftSize);
        }

        analyser.getByteTimeDomainData(time);
        let sumSq = 0;
        for (let i = 0; i < time.length; i++) {
          const v = (time[i] - 128) / 128;
          sumSq += v * v;
        }
        const rms = Math.sqrt(sumSq / time.length);

        if (rms < 0.004) {
          for (let i = 0; i < 5; i++) prev[i] = 0.14;
          sendLevels(prev, true);
          return;
        }

        analyser.getByteFrequencyData(freq);
        const raw = bands.map(({ range: [a, b], weight }) => {
          let sum = 0;
          for (let i = a; i < b; i++) sum += freq[i];
          return (sum / ((b - a) * 255)) * weight;
        });

        const framePeak = Math.max(...raw, 0.08);
        if (framePeak > agcPeak) {
          agcPeak = agcPeak * 0.7 + framePeak * 0.3;
        } else {
          agcPeak = Math.max(0.22, agcPeak * 0.96 + framePeak * 0.04);
        }

        const bars = raw.map((val, i) => {
          const norm = Math.min(1, val / (agcPeak * 1.08));
          const target = Math.max(0.16, Math.pow(norm, 1.35) * bands[i].maxScale);
          const next = target > prev[i]
            ? prev[i] * 0.35 + target * 0.65
            : prev[i] * 0.55 + target * 0.45;
          prev[i] = next;
          return next;
        });

        sendLevels(bars, false);
      }, 55);
    }

    function recordSlice(getStream, ms, sessionId) {
      return new Promise((resolve) => {
        const stream = typeof getStream === "function" ? getStream() : getStream;
        const audioTracks = stream
          ? stream.getAudioTracks().filter((t) => t.readyState === "live")
          : [];
        if (!audioTracks.length) {
          resolve({ b64: "", byteLength: 0, cancelled: false, noTrack: true });
          return;
        }

        // Always construct an audio-only MediaStream so <video>.captureStream()
        // video tracks never cause MediaRecorder(audio/webm) to fail.
        const audioStream = new MediaStream(audioTracks);
        const chunks = [];
        let rec;
        try {
          rec = new MediaRecorder(audioStream, { mimeType: "audio/webm;codecs=opus" });
        } catch {
          rec = new MediaRecorder(audioStream);
        }
        currentRecorder = rec;
        rec.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };
        rec.onerror = () => {
          resolve({ b64: "", byteLength: 0, cancelled: false, noTrack: true });
        };
        rec.onstop = async () => {
          if (sessionId !== activeSessionId) {
            resolve({ b64: "", byteLength: 0, cancelled: true });
            return;
          }
          const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
          let bin = "";
          for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
          }
          resolve({ b64: btoa(bin), byteLength: bytes.length, cancelled: false });
        };
        rec.start();
        setTimeout(() => {
          if (rec.state !== "inactive") {
            try { rec.stop(); } catch {}
          }
        }, ms);
      });
    }

    async function runLoop({ sessionId, getStream, getAnalyser, ensureLiveStream }) {
      startLevelMeter(getAnalyser, sessionId);

      let firstAttempt = true;
      while (sessionId === activeSessionId) {
        if (ensureLiveStream) {
          const ok = await ensureLiveStream();
          if (!ok || sessionId !== activeSessionId) return;
        } else {
          const s = typeof getStream === "function" ? getStream() : getStream;
          if (!s || !s.active) return;
        }

        const sliceMs = firstAttempt ? FIRST_SLICE_MS : FULL_SLICE_MS;
        firstAttempt = false;

        const { b64, byteLength, cancelled, noTrack } = await recordSlice(getStream, sliceMs, sessionId);
        if (cancelled || sessionId !== activeSessionId) return;

        if (noTrack) {
          await interruptibleSleep(500, false);
          firstAttempt = true;
          continue;
        }

        if (byteLength < MIN_AUDIO_BYTES) {
          sendSilentSlice(sessionId);
          firstAttempt = true;
          continue;
        }

        const answer = new Promise((r) => {
          resolveResult = r;
          setTimeout(() => r({ found: false, retryMs: 0 }), 25000);
        });
        sendAudio(b64, sessionId);
        const res = await answer;
        if (sessionId !== activeSessionId || res.cancelled) return;

        if (res.found) {
          await interruptibleSleep(RECHECK_MS, true);
          firstAttempt = true;
        } else {
          const waitMs = Math.min(8000, Math.max(1500, res.retryMs || 0));
          await interruptibleSleep(waitMs, false);
        }
      }
    }

    return {
      getSessionId: () => activeSessionId,
      setSessionId: (id) => { activeSessionId = id; },
      pause,
      wakeIfSleeping,
      handleResult,
      runLoop,
       notifyError: (err, sessionId) => {
        if (sessionId === activeSessionId) {
          sendRecordError(String(err?.message || err), sessionId);
        }
      },
    };
  }

  globalThis.TabShazamCore = { createController };
})();
