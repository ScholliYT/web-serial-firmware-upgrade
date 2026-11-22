# RAK RUI Web Serial + YMODEM Uploader

![RAK RUI Web Serial + YMODEM Uploader](web-serial-firmware-upgrade.jpeg)

Vanilla web app for:

1. Serial monitor over Web Serial
2. RAK RUI firmware upload over YMODEM (browser implementation mirroring [tools/uploader_ymodem.py](https://github.com/ScholliYT/RAK-STM32-RUI/blob/RUI_4.2-branch/tools/uploader_ymodem.py) flow)
3. Fencyboy v2 ROM recovery over the [STM32 UART bootloader](https://www.st.com/resource/en/application_note/an3155-usart-protocol-used-in-the-stm32-bootloader-stmicroelectronics.pdf) and OTAA provisioning over RUI AT commands

## Fencyboy v2 recovery and provisioning

1. Connect 3.3 V, RX, TX and GND. Select the USB serial port and click **Connect**. Step 2 defaults to **STM32 Bootloader (.hex)**. Select **RAK RUI (YMODEM, .bin)** for a regular RAK update.
2. BOOT and RESET wiring is optional. The web tool checks for ROM mode and tries automatic entry using 3.3 V `RTS#` wired to BOOT and `DTR#` to RESET. If it prompts for manual entry, hold BOOT, press and release RESET once, then release BOOT and retry. Use the web controls while RTS and DTR are attached.
3. Choose the Fencyboy v2 HEX. **Include flashing RAK bootloader** is checked automatically for a combined image. Clear it to flash only the application. Click **Flash and Verify** and allow about two minutes. The browser erases and verifies the selected firmware pages and preserves the LoRaWAN settings area at `0x08037000`.
4. Once the image is verified, press RESET once with BOOT released. The monitor is ready for startup logs at 115200 8N1. With automatic control enabled, use **Start Firmware** to reset the device.
5. Click **Load Device Settings** in Step 3 to read the credentials, region, class, radio, LBT and join settings. Compare them with the device’s network registration. **Save Settings and Join** writes and verifies changes, configures OTAA with auto-join, and restarts the device. The AppKey stays local and is masked by default.
6. Confirm the device has joined in the serial monitor or on your network server. Then click **Disconnect**, unplug the adapter, and reconnect the battery.

## Run

Web Serial requires a secure context, so do not open `index.html` directly as a `file://` URL.

Use localhost:

```bash
python3 -m http.server 8080
```

Then open:

- http://localhost:8080

