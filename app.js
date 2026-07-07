const SOH = 0x01;
const STX = 0x02;
const EOT = 0x04;
const ACK = 0x06;
const NAK = 0x15;
const CAN = 0x18;
const CRC = 0x43; // 'C'

const DEFAULT_BAUD = 115200;

const BAUD_SCAN_ORDER = [
  115200,
  9600,
  921600,
  57600,
  38400,
  19200,
  230400,
  460800,
  76800,
  56000,
  31250,
  28800,
  14400,
  4800,
  250000,
  1000000,
  2400,
  1200,
];

// Browser port of the original Python uploader flow:
// https://github.com/ScholliYT/RAK-STM32-RUI/blob/RUI_4.2-branch/tools/uploader_ymodem.py

class ByteQueue {
  constructor() {
    this.buffer = [];
    this.waiters = [];
  }

  push(chunk) {
    for (const byte of chunk) {
      this.buffer.push(byte);
    }
    this._flushWaiters();
  }

  clear() {
    this.buffer.length = 0;
  }

  get length() {
    return this.buffer.length;
  }

  async readByte(timeoutMs = 1000) {
    if (this.buffer.length > 0) {
      return this.buffer.shift();
    }

    return new Promise((resolve) => {
      const waiter = { resolve };
      this.waiters.push(waiter);

      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) {
          this.waiters.splice(idx, 1);
        }
        resolve(null);
      }, timeoutMs);

      waiter.timer = timer;
    });
  }

  async readExact(length, timeoutMs = 2000) {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
      const b = await this.readByte(timeoutMs);
      if (b === null) {
        return null;
      }
      out[i] = b;
    }
    return out;
  }

  _flushWaiters() {
    while (this.waiters.length > 0 && this.buffer.length > 0) {
      const waiter = this.waiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(this.buffer.shift());
    }
  }
}

class SerialManager {
  constructor(onBytes) {
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.readLoopActive = false;
    this.byteQueue = new ByteQueue();
    this.onBytes = onBytes;
  }

  async requestPort() {
    if (!('serial' in navigator)) {
      throw new Error('Web Serial not supported by this browser.');
    }
    this.port = await navigator.serial.requestPort();
    return this.port;
  }

  async open(options) {
    if (!this.port) {
      throw new Error('No port selected.');
    }
    if (this.port.readable || this.port.writable) {
      await this.close();
    }

    await this.port.open(options);
    this.writer = this.port.writable.getWriter();
    this.reader = this.port.readable.getReader();
    this.readLoopActive = true;
    this._startReadLoop();
  }

  async close() {
    this.readLoopActive = false;

    if (this.reader) {
      try {
        await this.reader.cancel();
      } catch (_) {
        // no-op
      }
      this.reader.releaseLock();
      this.reader = null;
    }

    if (this.writer) {
      this.writer.releaseLock();
      this.writer = null;
    }

    if (this.port) {
      try {
        await this.port.close();
      } catch (_) {
        // no-op
      }
    }

    this.byteQueue.clear();
  }

  async reopenWithBaud(baudRate, currentUiOptions) {
    await this.close();
    await this.open({
      baudRate,
      dataBits: Number(currentUiOptions.dataBits),
      stopBits: Number(currentUiOptions.stopBits),
      parity: currentUiOptions.parity,
      flowControl: 'none',
    });
  }

  async writeBytes(bytes) {
    if (!this.writer) {
      throw new Error('Port is not open.');
    }
    await this.writer.write(bytes);
  }

  async writeText(text) {
    const bytes = new TextEncoder().encode(text);
    await this.writeBytes(bytes);
  }

  async writeSlowAscii(text, delayMs = 100) {
    for (const ch of text) {
      await this.writeText(ch);
      await sleep(delayMs);
    }
  }

  flushRxBuffer() {
    this.byteQueue.clear();
  }

  async readByte(timeoutMs = 1000) {
    return this.byteQueue.readByte(timeoutMs);
  }

  async readExact(length, timeoutMs = 2000) {
    return this.byteQueue.readExact(length, timeoutMs);
  }

  async readUntilSilence(silenceMs = 200, maxMs = 2000) {
    const out = [];
    const start = performance.now();
    let lastDataAt = performance.now();

    while (performance.now() - start < maxMs) {
      const b = await this.readByte(50);
      if (b !== null) {
        out.push(b);
        lastDataAt = performance.now();
      }

      if (out.length > 0 && performance.now() - lastDataAt >= silenceMs) {
        break;
      }
    }

    return new Uint8Array(out);
  }

  _startReadLoop() {
    const run = async () => {
      while (this.readLoopActive && this.reader) {
        try {
          const { value, done } = await this.reader.read();
          if (done) {
            break;
          }
          if (value && value.length > 0) {
            this.byteQueue.push(value);
            this.onBytes(value);
          }
        } catch (err) {
          console.error(err);
          break;
        }
      }
      this.readLoopActive = false;
    };

    run();
  }
}

class YModemSender {
  constructor(serial, log) {
    this.serial = serial;
    this.log = log;
  }

  async waitForModeRequest(retry = 30, timeoutMs = 1000) {
    let cancelSeen = false;

    for (let i = 0; i < retry; i += 1) {
      const char = await this.serial.readByte(timeoutMs);
      if (char === null) {
        continue;
      }

      if (char === NAK) {
        this.log('YMODEM: receiver requested checksum mode (NAK)');
        return { crcMode: false };
      }
      if (char === CRC) {
        this.log('YMODEM: receiver requested CRC mode (C)');
        return { crcMode: true };
      }
      if (char === CAN) {
        if (cancelSeen) {
          throw new Error('YMODEM cancelled by receiver (2x CAN).');
        }
        cancelSeen = true;
      } else if (char === EOT) {
        throw new Error('YMODEM cancelled by receiver (EOT).');
      }
    }

    throw new Error('YMODEM mode request timeout.');
  }

  makeHeader(packetSize, sequence) {
    if (packetSize !== 128 && packetSize !== 1024) {
      throw new Error(`Invalid packet size: ${packetSize}`);
    }
    const leader = packetSize === 128 ? SOH : STX;
    return new Uint8Array([leader, sequence & 0xff, (0xff - sequence) & 0xff]);
  }

  makeChecksum(crcMode, payload) {
    if (crcMode) {
      const crc = crc16Ccitt(payload);
      return new Uint8Array([(crc >> 8) & 0xff, crc & 0xff]);
    }
    const sum = payload.reduce((acc, b) => (acc + b) & 0xff, 0);
    return new Uint8Array([sum]);
  }

  makeInfoBlock(fileName, fileSize, packetSize, crcMode) {
    const nameBytes = new TextEncoder().encode(fileName);
    const sizeBytes = new TextEncoder().encode(String(fileSize));

    const payload = new Uint8Array(packetSize);
    payload.fill(0x00);

    let idx = 0;
    payload.set(nameBytes, idx);
    idx += nameBytes.length;

    payload[idx] = 0x00;
    idx += 1;

    payload.set(sizeBytes, idx);

    const header = this.makeHeader(packetSize, 0);
    const checksum = this.makeChecksum(crcMode, payload);
    return concatBytes(header, payload, checksum);
  }

  makeDataBlock(dataSlice, packetSize, sequence, crcMode) {
    const payload = new Uint8Array(packetSize);
    payload.fill(0x1a);
    payload.set(dataSlice, 0);

    const header = this.makeHeader(packetSize, sequence);
    const checksum = this.makeChecksum(crcMode, payload);
    return concatBytes(header, payload, checksum);
  }

  makeNullBlock(packetSize, crcMode) {
    const payload = new Uint8Array(packetSize);
    payload.fill(0x00);

    const header = this.makeHeader(packetSize, 0);
    const checksum = this.makeChecksum(crcMode, payload);
    return concatBytes(header, payload, checksum);
  }

  async send(file, onProgress) {
    const packetSize = 1024;
    const fileBytes = new Uint8Array(await file.arrayBuffer());

    this.log('YMODEM: waiting for info-block mode request...');
    const { crcMode: infoCrcMode } = await this.waitForModeRequest();

    const infoBlock = this.makeInfoBlock(file.name, file.size, packetSize, infoCrcMode);
    await this.serial.writeBytes(infoBlock);

    const infoAck = await this.serial.readByte(5000);
    if (infoAck !== ACK) {
      throw new Error(`YMODEM: expected ACK after info block, got ${byteToHex(infoAck)}`);
    }
    this.log('YMODEM: info block ACKed');

    this.log('YMODEM: waiting for data-block mode request...');
    const { crcMode } = await this.waitForModeRequest();

    let offset = 0;
    let sequence = 1;
    let sentBlocks = 0;
    const totalBlocks = Math.ceil(fileBytes.length / packetSize) || 1;

    while (offset < fileBytes.length) {
      const end = Math.min(offset + packetSize, fileBytes.length);
      const slice = fileBytes.slice(offset, end);
      const block = this.makeDataBlock(slice, packetSize, sequence, crcMode);

      let acked = false;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        await this.serial.writeBytes(block);
        const response = await this.serial.readByte(5000);
        if (response === ACK) {
          acked = true;
          break;
        }
        if (response === CAN) {
          const next = await this.serial.readByte(1000);
          if (next === CAN) {
            throw new Error('YMODEM cancelled by receiver while sending data block.');
          }
        }
      }

      if (!acked) {
        throw new Error(`YMODEM: block ${sequence} not ACKed after retries.`);
      }

      offset = end;
      sequence = (sequence + 1) & 0xff;
      sentBlocks += 1;

      if (typeof onProgress === 'function') {
        onProgress({
          sentBlocks,
          totalBlocks,
          sentBytes: offset,
          totalBytes: fileBytes.length,
        });
      }
    }

    this.log('YMODEM: all data blocks sent, sending EOT...');

    let eotAcked = false;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await this.serial.writeBytes(new Uint8Array([EOT]));
      const response = await this.serial.readByte(5000);
      if (response === ACK) {
        eotAcked = true;
        break;
      }
    }

    if (!eotAcked) {
      throw new Error('YMODEM: EOT not ACKed.');
    }

    let nullAcked = false;
    const nullBlock = this.makeNullBlock(packetSize, crcMode);
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await this.serial.writeBytes(nullBlock);
      const response = await this.serial.readByte(5000);
      if (response === ACK) {
        nullAcked = true;
        break;
      }
    }

    if (!nullAcked) {
      throw new Error('YMODEM: final null block not ACKed.');
    }

    this.log('YMODEM: transfer completed.');
  }
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, arr) => sum + arr.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

function crc16Ccitt(data) {
  let crc = 0;
  for (const byte of data) {
    let x = ((crc >> 8) ^ byte) & 0xff;
    x ^= x >> 4;
    crc = ((crc << 8) ^ (x << 12) ^ (x << 5) ^ x) & 0xffff;
  }
  return crc & 0xffff;
}

function byteToHex(v) {
  if (v === null || v === undefined) {
    return 'null';
  }
  return `0x${v.toString(16).padStart(2, '0')}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const ui = {
  selectPortBtn: document.getElementById('selectPortBtn'),
  portInfo: document.getElementById('portInfo'),
  baudRate: document.getElementById('baudRate'),
  dataBits: document.getElementById('dataBits'),
  stopBits: document.getElementById('stopBits'),
  parity: document.getElementById('parity'),
  connectBtn: document.getElementById('connectBtn'),
  disconnectBtn: document.getElementById('disconnectBtn'),
  connectionStatus: document.getElementById('connectionStatus'),
  txInput: document.getElementById('txInput'),
  lineEnding: document.getElementById('lineEnding'),
  sendBtn: document.getElementById('sendBtn'),
  clearLogBtn: document.getElementById('clearLogBtn'),
  monitorLog: document.getElementById('monitorLog'),
  autoscroll: document.getElementById('autoscroll'),
  firmwareFile: document.getElementById('firmwareFile'),
  firmwareFileInfo: document.getElementById('firmwareFileInfo'),
  uploadBtn: document.getElementById('uploadBtn'),
  uploadProgress: document.getElementById('uploadProgress'),
  uploadStatus: document.getElementById('uploadStatus'),
};

let activeUpload = false;
let selectedPort = false;

const serial = new SerialManager((chunk) => {
  appendMonitor(chunkToDisplay(chunk));
});

const ymodem = new YModemSender(serial, (msg) => appendMonitor(`[${timestamp()}] ${msg}\n`));

function timestamp() {
  return new Date().toLocaleTimeString();
}

function appendMonitor(text) {
  ui.monitorLog.textContent += text;
  if (ui.autoscroll.checked) {
    ui.monitorLog.scrollTop = ui.monitorLog.scrollHeight;
  }
}

function chunkToDisplay(chunk) {
  const decoder = new TextDecoder();
  return decoder.decode(chunk);
}

function resolveLineEnding(value) {
  const map = {
    none: '',
    lf: '\n',
    cr: '\r',
    crlf: '\r\n',
    '\\n': '\n',
    '\\r': '\r',
    '\\r\\n': '\r\n',
  };

  return Object.prototype.hasOwnProperty.call(map, value) ? map[value] : value;
}

function humanReadableBytes(size) {
  if (!Number.isFinite(size) || size < 0) {
    return '0 B';
  }

  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = size;
  let unit = units[0];

  for (let i = 0; i < units.length; i += 1) {
    unit = units[i];
    if (value < 1024 || i === units.length - 1) {
      break;
    }
    value /= 1024;
  }

  const precision = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(precision)} ${unit}`;
}

function currentSerialOptions() {
  return {
    baudRate: Number(ui.baudRate.value),
    dataBits: Number(ui.dataBits.value),
    stopBits: Number(ui.stopBits.value),
    parity: ui.parity.value,
    flowControl: 'none',
  };
}

function formatPortInfo(port) {
  if (!port || typeof port.getInfo !== 'function') {
    return 'No port selected';
  }

  const info = port.getInfo();
  const parts = [];

  

  if (typeof info.usbVendorId === 'number') {
    parts.push(`VID 0x${info.usbVendorId.toString(16).padStart(4, '0')}`);
  }
  if (typeof info.usbProductId === 'number') {
    parts.push(`PID 0x${info.usbProductId.toString(16).padStart(4, '0')}`);
  }

  return parts.length > 0 ? `Selected: ${parts.join(' / ')}` : 'Selected: Serial port';
}

function updatePortInfo() {
  ui.portInfo.textContent = formatPortInfo(serial.port);
}

function setConnectedUi(connected) {
  ui.connectionStatus.textContent = connected ? 'Connected' : 'Disconnected';
  ui.connectBtn.disabled = connected || !selectedPort;
  ui.disconnectBtn.disabled = !connected;
  ui.sendBtn.disabled = !connected;
  ui.uploadBtn.disabled = !connected || activeUpload;
}

function setUploadState(inProgress, statusText) {
  activeUpload = inProgress;
  ui.uploadStatus.textContent = statusText;
  ui.uploadBtn.disabled = inProgress || !serial.port || !serial.port.readable;
  ui.connectBtn.disabled = inProgress || (serial.port && serial.port.readable) || !selectedPort;
  ui.disconnectBtn.disabled = inProgress || !(serial.port && serial.port.readable);
  ui.sendBtn.disabled = inProgress || !(serial.port && serial.port.readable);
}

async function checkBootMode() {
  serial.flushRxBuffer();

  await serial.writeSlowAscii('at+\r\n', 100);
  await sleep(500);
  await serial.writeText('at+\r\n');

  const rx = await serial.readUntilSilence(300, 2500);
  const text = new TextDecoder().decode(rx);

  if (text.includes('AT not support')) {
    appendMonitor(`[${timestamp()}] Device is in boot mode\n`);

    serial.flushRxBuffer();
    await serial.writeSlowAscii('at+ver=?\r\n', 80);
    const versionRx = await serial.readUntilSilence(300, 2000);
    const version = new TextDecoder().decode(versionRx).trim();
    appendMonitor(`[${timestamp()}] Bootloader version: ${version || '(no response)'}\n`);
    return true;
  }

  appendMonitor(`[${timestamp()}] Device is not in boot mode\n`);
  return false;
}

async function detectBaudrateAndEnterBoot() {
  appendMonitor(`[${timestamp()}] Detecting baudrate...\n`);

  for (const baud of BAUD_SCAN_ORDER) {
    appendMonitor(`[${timestamp()}] Trying baud ${baud}...\n`);

    await serial.reopenWithBaud(baud, currentSerialOptions());
    serial.flushRxBuffer();

    await serial.writeText('\r\n\r\n');
    await sleep(500);
    await serial.writeText('at\r\n');
    await sleep(1000);

    const rx = await serial.readUntilSilence(300, 1500);
    const text = new TextDecoder().decode(rx);

    if (text.includes('OK') || text.includes('AT_ERROR')) {
      appendMonitor(`[${timestamp()}] Baud detected: ${baud}. Sending AT+BOOT...\n`);
      await serial.writeText('at+boot\r\n');
      await sleep(800);

      await serial.reopenWithBaud(DEFAULT_BAUD, currentSerialOptions());
      return true;
    }
  }

  return false;
}

async function ensureBootMode() {
  await serial.reopenWithBaud(DEFAULT_BAUD, currentSerialOptions());

  let bootMode = await checkBootMode();
  if (bootMode) {
    return true;
  }

  const detected = await detectBaudrateAndEnterBoot();
  if (!detected) {
    return false;
  }

  await serial.reopenWithBaud(DEFAULT_BAUD, currentSerialOptions());
  bootMode = await checkBootMode();
  return bootMode;
}

async function enterUpdateMode() {
  serial.flushRxBuffer();
  await serial.writeText('at+update\r\n');
  await sleep(600);

  const rx = await serial.readUntilSilence(250, 1200);
  const text = new TextDecoder().decode(rx);
  appendMonitor(`[${timestamp()}] Enter DFU response: ${text.trim() || '(none)'}\n`);
}

ui.selectPortBtn.addEventListener('click', async () => {
  try {
    await serial.requestPort();
    selectedPort = true;
    updatePortInfo();
    ui.connectionStatus.textContent = 'Ready to connect';
    ui.connectBtn.disabled = false;
  } catch (err) {
    appendMonitor(`[${timestamp()}] Port selection cancelled or failed: ${err.message}\n`);
  }
});

ui.connectBtn.addEventListener('click', async () => {
  try {
    await serial.open(currentSerialOptions());
    setConnectedUi(true);
    appendMonitor(`[${timestamp()}] Connected at ${ui.baudRate.value} baud\n`);
  } catch (err) {
    appendMonitor(`[${timestamp()}] Connect failed: ${err.message}\n`);
  }
});

ui.disconnectBtn.addEventListener('click', async () => {
  try {
    await serial.close();
    setConnectedUi(false);
    appendMonitor(`[${timestamp()}] Disconnected\n`);
  } catch (err) {
    appendMonitor(`[${timestamp()}] Disconnect failed: ${err.message}\n`);
  }
});

ui.sendBtn.addEventListener('click', async () => {
  const lineEnding = resolveLineEnding(ui.lineEnding.value);
  const payload = `${ui.txInput.value}${lineEnding}`;

  try {
    await serial.writeText(payload);
    appendMonitor(`[${timestamp()}] TX: ${JSON.stringify(payload)}\n`);
    ui.txInput.value = '';
    ui.txInput.focus();
  } catch (err) {
    appendMonitor(`[${timestamp()}] Send failed: ${err.message}\n`);
  }
});

ui.txInput.addEventListener('keydown', async (event) => {
  if (event.key === 'Enter' && !ui.sendBtn.disabled) {
    event.preventDefault();
    ui.sendBtn.click();
  }
});

ui.clearLogBtn.addEventListener('click', () => {
  ui.monitorLog.textContent = '';
});

ui.firmwareFile.addEventListener('change', () => {
  const file = ui.firmwareFile.files?.[0];
  if (!file) {
    ui.firmwareFileInfo.textContent = 'No firmware file selected';
    return;
  }

  ui.firmwareFileInfo.textContent = `${file.name} (${humanReadableBytes(file.size)})`;
});

ui.uploadBtn.addEventListener('click', async () => {
  const file = ui.firmwareFile.files?.[0];
  if (!file) {
    appendMonitor(`[${timestamp()}] Select a firmware file first.\n`);
    return;
  }

  try {
    setUploadState(true, 'Preparing...');
    ui.uploadProgress.value = 0;
    appendMonitor(`[${timestamp()}] Upload starting for ${file.name} (${humanReadableBytes(file.size)})\n`);

    const inBootMode = await ensureBootMode();
    if (!inBootMode) {
      throw new Error('Device did not enter boot mode.');
    }

    await enterUpdateMode();

    await ymodem.send(file, ({ sentBytes, totalBytes }) => {
      const pct = totalBytes === 0 ? 100 : Math.round((sentBytes / totalBytes) * 100);
      ui.uploadProgress.value = pct;
      ui.uploadStatus.textContent = `Uploading... ${pct}%`;
    });

    ui.uploadProgress.value = 100;
    setUploadState(false, 'Upload complete');
    appendMonitor(`[${timestamp()}] Upgrade Complete\n`);

    await serial.reopenWithBaud(currentSerialOptions().baudRate, currentSerialOptions());
  } catch (err) {
    setUploadState(false, `Failed: ${err.message}`);
    appendMonitor(`[${timestamp()}] Upload failed: ${err.message}\n`);
  }
});

(function init() {
  updatePortInfo();
  if (!('serial' in navigator)) {
    ui.connectionStatus.textContent = 'Web Serial unsupported in this browser';
    ui.selectPortBtn.disabled = true;
    ui.connectBtn.disabled = true;
    ui.uploadBtn.disabled = true;
    appendMonitor('Web Serial API is not available. Use a Chromium-based browser.\n');
  }
})();
