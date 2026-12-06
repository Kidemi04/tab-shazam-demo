# Tab Shazam (Public Demo Edition)

A Chrome Manifest V3 extension that identifies music playing in the active browser tab using Chrome `tabCapture` + an `offscreen` audio recorder paired with a local Python (`shazamio`) Native Messaging host.

## How It Works

1. Click the extension icon while audio is playing in any Chrome tab.
2. The MV3 service worker (`extension/background.js`) captures tab audio via `extension/offscreen.js`.
3. Captured audio is sent over Chrome Native Messaging to the local Python host (`host.py`), which identifies the track via `shazamio` and returns the match (title, artist, cover art) to `extension/popup.js`.

## Setup (Local)

1. Install Python dependencies (`shazamio`, `ffmpeg` on PATH).
2. Update `host-manifest.json` with your local path to `host.bat` (or a shell wrapper on macOS/Linux) and register the native messaging host (`install.ps1` on Windows).
3. Open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked** pointing to the `extension/` folder.

## License

MIT License — see [LICENSE](LICENSE).
