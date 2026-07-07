# RAK RUI Web Serial + YMODEM Uploader

![RAK RUI Web Serial + YMODEM Uploader](web-serial-firmware-upgrade.jpeg)

Vanilla web app for:

1. Serial monitor over Web Serial
2. RAK RUI firmware upload over YMODEM (browser implementation mirroring [tools/uploader_ymodem.py](https://github.com/ScholliYT/RAK-STM32-RUI/blob/RUI_4.2-branch/tools/uploader_ymodem.py) flow)

## Run

Web Serial requires a secure context, so do not open `index.html` directly as a `file://` URL.

Use localhost:

```bash
python3 -m http.server 8080
```

Then open:

- http://localhost:8080

