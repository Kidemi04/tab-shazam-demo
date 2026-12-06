"""Persistent Native Messaging host: keeps shazamio + aiohttp warm in memory for instant recognition."""
import asyncio
import base64
import json
import os
import re
import struct
import sys

# Chrome speaks over stdout; keep it clean by sending library prints to stderr.
OUT = sys.stdout.buffer
IN = sys.stdin.buffer
sys.stdout = sys.stderr
if os.name == "nt":
    import msvcrt
    msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
    msvcrt.setmode(OUT.fileno(), os.O_BINARY)

LOG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "host.log")


def log(msg):
    try:
        import datetime
        ts = datetime.datetime.now().strftime("%H:%M:%S.%f")[:-3]
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(f"[{ts}] {msg}\n")
    except Exception:
        pass


def read_message():
    raw = IN.read(4)
    if len(raw) < 4:
        return None
    size = struct.unpack("<I", raw)[0]
    data = b""
    while len(data) < size:
        chunk = IN.read(size - len(data))
        if not chunk:
            return None
        data += chunk
    return json.loads(data.decode("utf-8"))


def send_message(obj):
    data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    OUT.write(struct.pack("<I", len(data)) + data)
    OUT.flush()


REMIX_WORDS = r"remix|mix|edit|bootleg|flip|vip|rework|re-?fix|mashup|rmx|version|dub|cover|live|acoustic|slowed|sped up|nightcore"
REMIX_RE = re.compile(rf"\s*[\(\[\-–—]\s*[^\)\]]*\b({REMIX_WORDS})\b[^\)\]]*[\)\]]?\s*$", re.I)
FEAT_RE = re.compile(r"\s*[\(\[]\s*(feat|ft|with)\b[^\)\]]*[\)\]]", re.I)


def base_title(title):
    return REMIX_RE.sub("", title).strip()


def norm(s):
    return re.sub(r"[^a-z0-9]+", " ", FEAT_RE.sub("", s).lower()).strip()


async def find_original(http_session, title, artist):
    """Look up the non-remix version on iTunes; None if no confident match."""
    import aiohttp

    base = base_title(title)
    if base == title:
        return None
    main_artist = norm(re.split(r",|&| feat\.?| ft\.?| x ", artist, flags=re.I)[0])
    params = {"term": f"{base} {artist}", "entity": "song", "limit": 10}
    async with http_session.get(
        "https://itunes.apple.com/search",
        params=params,
        timeout=aiohttp.ClientTimeout(total=2.5),
    ) as r:
        data = json.loads(await r.text())
    for hit in data.get("results", []):
        name = hit.get("trackName", "")
        if norm(name) == norm(base) and not REMIX_RE.search(name) and main_artist in norm(hit.get("artistName", "")):
            return {
                "title": name,
                "artist": hit["artistName"],
                "cover": hit.get("artworkUrl100", "").replace("100x100", "300x300"),
                "url": hit.get("trackViewUrl", ""),
            }
    return None


async def recognize(shazam, http_session, audio_b64):
    raw = base64.b64decode(audio_b64)
    log(f"recognize called: audio bytes={len(raw)}")
    result = await shazam.recognize(raw)

    track = result.get("track")
    retry_ms = result.get("retryms")
    log(f"shazam result: found={bool(track)} retryms={retry_ms} title={(track or {}).get('title')}")
    if not track:
        return {"ok": True, "found": False, "retry_ms": retry_ms or 0}
    song = {
        "title": track.get("title", ""),
        "artist": track.get("subtitle", ""),
        "cover": (track.get("images") or {}).get("coverart", ""),
        "url": track.get("url", ""),
    }
    out = {"ok": True, "found": True, **song, "remix_of": None}
    try:
        original = await find_original(http_session, song["title"], song["artist"])
    except Exception as e:
        log(f"original lookup failed: {e!r}")
        original = None
    if original:
        out.update(original)
        out["remix_of"] = f"{song['title']} - {song['artist']}"
    return out


async def serve_loop():
    import aiohttp
    from shazamio import Shazam

    loop = asyncio.get_running_loop()
    async with Shazam(segment_duration_seconds=12) as shazam, aiohttp.ClientSession() as http_session:
        while True:
            msg = await loop.run_in_executor(None, read_message)
            if msg is None:
                break
            req_id = msg.get("id")
            if msg.get("type") == "ping":
                send_message({"id": req_id, "ok": True, "pong": True})
                continue
            try:
                res = await recognize(shazam, http_session, msg["audio"])
                res["id"] = req_id
                send_message(res)
            except Exception as e:
                log(f"error: {e!r}")
                send_message({"id": req_id, "ok": False, "error": str(e)})


if __name__ == "__main__":
    try:
        asyncio.run(serve_loop())
    except Exception as e:
        log(f"fatal: {e!r}")
