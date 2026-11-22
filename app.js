import { Stm32Recovery, applicationOnly, parseRecoveryHex } from './stm32-recovery.js';
import { RuiAt, validateProvisioning } from './lorawan-provisioning.js';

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
    this.readTask = null;
    this.options = null;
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
    this.options = options;
    this.writer = this.port.writable.getWriter();
    this.reader = this.port.readable.getReader();
    this.readLoopActive = true;
    this.readTask = this._startReadLoop();
  }

  async close() {
    this.readLoopActive = false;

    if (this.reader) {
      try {
        await this.reader.cancel();
      } catch (_) {
        // no-op
      }
      await this.readTask;
      this.reader.releaseLock();
      this.reader = null;
      this.readTask = null;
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
    this.options = null;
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

    return run();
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
  uploadBtn: document.getElementById('uploadBtn'),
  uploadProgress: document.getElementById('uploadProgress'),
  uploadStatus: document.getElementById('uploadStatus'),
  updateMethod: document.getElementById('updateMethod'),
  ruiUpdate: document.getElementById('ruiUpdate'),
  stm32Update: document.getElementById('stm32Update'),
  automaticBoot: document.getElementById('automaticBoot'),
  recoveryInstructions: document.getElementById('recoveryInstructions'),
  recoveryFile: document.getElementById('recoveryFile'),
  includeRakBootloader: document.getElementById('includeRakBootloader'),
  recoveryBtn: document.getElementById('recoveryBtn'),
  startFirmwareBtn: document.getElementById('startFirmwareBtn'),
  recoveryProgress: document.getElementById('recoveryProgress'),
  recoveryStatus: document.getElementById('recoveryStatus'),
  provisionForm: document.getElementById('provisionForm'),
  provisionFields: document.getElementById('provisionFields'),
  loadSettingsBtn: document.getElementById('loadSettingsBtn'),
  provisionBtn: document.getElementById('provisionBtn'),
  provisionStatus: document.getElementById('provisionStatus'),
  devEui: document.getElementById('devEui'),
  joinEui: document.getElementById('joinEui'),
  appKey: document.getElementById('appKey'),
  showAppKey: document.getElementById('showAppKey'),
  provisionBand: document.getElementById('provisionBand'),
  provisionClass: document.getElementById('provisionClass'),
  provisionAdr: document.getElementById('provisionAdr'),
  provisionConfirmed: document.getElementById('provisionConfirmed'),
  provisionRate: document.getElementById('provisionRate'),
  provisionInterval: document.getElementById('provisionInterval'),
  provisionAttempts: document.getElementById('provisionAttempts'),
  provisionLbt: document.getElementById('provisionLbt'),
  provisionLbtRssi: document.getElementById('provisionLbtRssi'),
  provisionLbtScanTime: document.getElementById('provisionLbtScanTime'),
};

const provisionInputs = {
  devEui: ui.devEui,
  joinEui: ui.joinEui,
  appKey: ui.appKey,
  band: ui.provisionBand,
  deviceClass: ui.provisionClass,
  adr: ui.provisionAdr,
  confirmed: ui.provisionConfirmed,
  dataRate: ui.provisionRate,
  joinPeriod: ui.provisionInterval,
  joinAttempts: ui.provisionAttempts,
  lbt: ui.provisionLbt,
  lbtRssi: ui.provisionLbtRssi,
  lbtScanTime: ui.provisionLbtScanTime,
};

let busy = false;
let romSession = false;
let recoveryVerified = false;
let automaticRecoveryDetected = false;
let recoveryImage = null;
let suppressMonitor = false;

const serial = new SerialManager((chunk) => {
  if (!romSession && !suppressMonitor) appendMonitor(chunkToDisplay(chunk));
});

const ymodem = new YModemSender(serial, (msg) => appendMonitor(`[${timestamp()}] ${msg}\n`));
const stm32 = new Stm32Recovery(serial);
const ruiAt = new RuiAt(serial);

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

function updateControls() {
  const supported = 'serial' in navigator;
  const connected = Boolean(serial.port?.readable && serial.writer);
  const application = connected && !romSession;
  if (connected) {
    ui.connectionStatus.textContent = romSession ? 'Serial open at 115200 8E1' : 'Connected';
  } else {
    ui.connectionStatus.textContent = supported ? 'Disconnected' : 'Web Serial unsupported in this browser';
  }
  ui.selectPortBtn.disabled = busy || connected || !supported;
  ui.connectBtn.disabled = busy || connected || !serial.port;
  ui.disconnectBtn.disabled = busy || !connected;
  ui.sendBtn.disabled = busy || !application;
  ui.firmwareFile.disabled = busy;
  ui.uploadBtn.disabled = busy || !application;
  ui.updateMethod.disabled = busy;
  ui.automaticBoot.disabled = busy || (romSession && recoveryVerified);
  ui.recoveryFile.disabled = busy;
  ui.includeRakBootloader.disabled = busy || !recoveryImage?.includesBootloader;
  ui.recoveryBtn.disabled = busy || !serial.port || !recoveryImage;
  ui.startFirmwareBtn.hidden = !automaticRecoveryDetected;
  ui.startFirmwareBtn.disabled = busy || !connected || !romSession || !recoveryVerified || !automaticRecoveryDetected;
  ui.provisionFields.disabled = busy;
  ui.loadSettingsBtn.disabled = busy || !application;
  ui.provisionBtn.disabled = busy || !application;
}

function setBusy(value) {
  busy = value;
  updateControls();
}

function fixedSerialOptions(parity) {
  return { baudRate: DEFAULT_BAUD, dataBits: 8, stopBits: 1, parity, flowControl: 'none', bufferSize: 4096 };
}

function showSerialOptions(parity) {
  ui.baudRate.value = String(DEFAULT_BAUD);
  ui.dataBits.value = '8';
  ui.stopBits.value = '1';
  ui.parity.value = parity;
}

async function idleControlSignals() {
  try {
    await serial.port.setSignals({ requestToSend: true }); // RTS# low: BOOT low.
    await serial.port.setSignals({ dataTerminalReady: false }); // DTR# high: release Reset.
  } catch (_) {
    // Adapters without modem outputs can still be used with manual buttons.
  }
}

async function resetWithBoot(bootHigh) {
  await serial.port.setSignals({ dataTerminalReady: true });
  await serial.port.setSignals({ requestToSend: !bootHigh });
  await sleep(50);
  serial.flushRxBuffer();
  await serial.port.setSignals({ dataTerminalReady: false });
  await sleep(100);
  await serial.port.setSignals({ requestToSend: true });
}

async function useRuiPort(baudRate) {
  const options = { ...fixedSerialOptions('none'), baudRate };
  if (serial.options && ['baudRate', 'dataBits', 'parity', 'stopBits'].every((key) => serial.options[key] === options[key])) {
    return; // Reopening the FTDI port can toggle Reset and interrupt the RUI bootloader.
  }
  await serial.open(options);
  if (ui.automaticBoot.checked) await idleControlSignals();
}

async function checkBootMode() {
  serial.flushRxBuffer();
  await serial.writeText('AT+BOOTSTATUS\r\n');
  const status = new TextDecoder().decode(await serial.readUntilSilence(200, 900));
  if (/\bboot mode\b|AT not support/i.test(status)) {
    appendMonitor(`[${timestamp()}] Device is in boot mode\n`);

    serial.flushRxBuffer();
    await serial.writeText('AT+VERSION\r\n');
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

    await useRuiPort(baud);
    serial.flushRxBuffer();

    await serial.writeText('\r\n\r\n');
    await sleep(500);
    await serial.writeText('AT\r\n');
    await sleep(1000);

    const rx = await serial.readUntilSilence(300, 1500);
    const text = new TextDecoder().decode(rx);

    if (text.includes('OK') || text.includes('AT_ERROR')) {
      appendMonitor(`[${timestamp()}] Baud detected: ${baud}. Sending AT+BOOT...\n`);
      await serial.writeText('AT+BOOT\r\n');
      await sleep(800);

      await useRuiPort(DEFAULT_BAUD);
      return true;
    }
  }

  return false;
}

async function ensureBootMode() {
  await useRuiPort(DEFAULT_BAUD);

  if (await checkBootMode()) {
    return true;
  }

  const detected = await detectBaudrateAndEnterBoot();
  if (!detected) {
    return false;
  }

  return checkBootMode();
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
  setBusy(true);
  try {
    await serial.requestPort();
    updatePortInfo();
  } catch (err) {
    appendMonitor(`[${timestamp()}] Port selection cancelled or failed: ${err.message}\n`);
  } finally {
    setBusy(false);
  }
});

ui.connectBtn.addEventListener('click', async () => {
  setBusy(true);
  try {
    await serial.open(currentSerialOptions());
    if (ui.automaticBoot.checked) await idleControlSignals();
    appendMonitor(`[${timestamp()}] Connected at ${ui.baudRate.value} baud\n`);
  } catch (err) {
    await serial.close();
    appendMonitor(`[${timestamp()}] Connect failed: ${err.message}\n`);
  } finally {
    setBusy(false);
  }
});

ui.disconnectBtn.addEventListener('click', async () => {
  setBusy(true);
  try {
    await serial.close();
    romSession = false;
    recoveryVerified = false;
    automaticRecoveryDetected = false;
    ui.provisionForm.reset();
    showAppKey();
    ui.provisionStatus.textContent = 'Connect to the running firmware.';
    appendMonitor(`[${timestamp()}] Disconnected\n`);
  } catch (err) {
    appendMonitor(`[${timestamp()}] Disconnect failed: ${err.message}\n`);
  } finally {
    setBusy(false);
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

ui.uploadBtn.addEventListener('click', async () => {
  const file = ui.firmwareFile.files?.[0];
  if (!file) {
    ui.uploadStatus.textContent = 'Select a .bin file.';
    return;
  }

  setBusy(true);
  try {
    ui.uploadStatus.textContent = 'Preparing…';
    ui.uploadProgress.value = 0;
    appendMonitor(`[${timestamp()}] Upload starting for ${file.name} (${humanReadableBytes(file.size)})\n`);

    const inBootMode = await ensureBootMode();
    if (!inBootMode) {
      throw new Error('RUI bootloader did not respond.');
    }

    await enterUpdateMode();

    await ymodem.send(file, ({ sentBytes, totalBytes }) => {
      const pct = totalBytes === 0 ? 100 : Math.round((sentBytes / totalBytes) * 100);
      ui.uploadProgress.value = pct;
      ui.uploadStatus.textContent = `Uploading... ${pct}%`;
    });

    ui.uploadProgress.value = 100;
    ui.uploadStatus.textContent = 'Upload complete';
    appendMonitor(`[${timestamp()}] Upgrade Complete\n`);

    showSerialOptions('none');
  } catch (err) {
    ui.uploadStatus.textContent = `Failed: ${err.message}`;
    appendMonitor(`[${timestamp()}] Upload failed: ${err.message}\n`);
  } finally {
    setBusy(false);
  }
});

function showUpdateMethod() {
  const useRecovery = ui.updateMethod.value === 'stm32';
  ui.ruiUpdate.hidden = useRecovery;
  ui.stm32Update.hidden = !useRecovery;
}

function showBootInstructions() {
  ui.recoveryInstructions.textContent = ui.automaticBoot.checked ?
    'Use the web controls while RTS and DTR are wired.' :
    'Disconnect RTS and DTR. Hold BOOT, press RESET once, then release BOOT. The bootloader is silent.';
}

ui.updateMethod.addEventListener('change', showUpdateMethod);
ui.automaticBoot.addEventListener('change', showBootInstructions);
ui.recoveryFile.addEventListener('change', async () => {
  const file = ui.recoveryFile.files?.[0];
  recoveryImage = null;
  ui.includeRakBootloader.checked = false;
  ui.recoveryProgress.value = 0;
  ui.recoveryStatus.textContent = file ? 'Checking HEX…' : 'Select a recovery HEX.';
  updateControls();
  if (!file) return;

  try {
    if (file.size > 4 * 1024 * 1024) throw new Error('The recovery HEX exceeds the Fencyboy v2 flash image size.');
    const text = await file.text();
    if (ui.recoveryFile.files?.[0] !== file) return;
    recoveryImage = parseRecoveryHex(text);
    ui.includeRakBootloader.checked = recoveryImage.includesBootloader;
    ui.recoveryStatus.textContent = recoveryImage.includesBootloader ?
      'Combined HEX selected.' : 'Application-only HEX selected.';
  } catch (err) {
    if (ui.recoveryFile.files?.[0] !== file) return;
    ui.recoveryStatus.textContent = `Invalid recovery HEX. ${err.message}`;
  }
  updateControls();
});

async function enterStm32Recovery(tryAutomatic) {
  try {
    await stm32.synchronize();
    return false; // The STM32 was already in ROM mode.
  } catch (err) {
    if (!tryAutomatic) throw err;
  }

  ui.recoveryStatus.textContent = 'Detecting automatic BOOT and RESET…';
  try {
    await resetWithBoot(true);
    await stm32.synchronize();
    appendMonitor(`[${timestamp()}] Automatic BOOT and RESET detected.\n`);
    return true;
  } catch (_) {
    await idleControlSignals();
    ui.automaticBoot.checked = false;
    showBootInstructions();
    throw new Error('Automatic boot unavailable. Follow the button sequence above and retry.');
  }
}

ui.recoveryBtn.addEventListener('click', async () => {
  if (!recoveryImage || busy || !serial.port) return;

  const image = ui.includeRakBootloader.checked ? recoveryImage : applicationOnly(recoveryImage);
  const automatic = ui.automaticBoot.checked;
  setBusy(true);
  ui.recoveryProgress.value = 0;
  try {
    recoveryVerified = false;
    automaticRecoveryDetected = false;
    romSession = true;
    ui.recoveryStatus.textContent = 'Connecting to the STM32 ROM bootloader…';
    await serial.open(fixedSerialOptions('even'));
    automaticRecoveryDetected = await enterStm32Recovery(automatic);
    await stm32.connect(image.includesBootloader);
    appendMonitor(`[${timestamp()}] STM32WL ROM bootloader connected. ${image.pages.size} firmware pages to program.\n`);
    await stm32.flash(image, (stage, completed, total) => {
      const percent = Math.floor(completed * 100 / total);
      ui.recoveryProgress.value = percent;
      const status = `${stage} (${percent}%)`;
      if (ui.recoveryStatus.textContent !== status) ui.recoveryStatus.textContent = status;
    });
    recoveryVerified = true;
    appendMonitor(`[${timestamp()}] STM32 recovery image verified.\n`);
    if (automaticRecoveryDetected) {
      ui.recoveryStatus.textContent = 'Verified. Click Start Firmware.';
    } else {
      showSerialOptions('none');
      await serial.open(fixedSerialOptions('none'));
      romSession = false;
      ui.recoveryStatus.textContent = 'Verified. Press RESET once with BOOT released. Check the serial monitor.';
    }
  } catch (err) {
    if (romSession && serial.port?.readable && automatic) await idleControlSignals();
    ui.recoveryStatus.textContent = recoveryVerified ?
      `Verified. Reconnect at 115200 8N1 and press RESET with BOOT released. ${err.message}` :
      `Recovery failed. ${err.message}`;
    appendMonitor(`[${timestamp()}] ${ui.recoveryStatus.textContent}\n`);
  } finally {
    if (!serial.port?.readable) romSession = false;
    setBusy(false);
  }
});

ui.startFirmwareBtn.addEventListener('click', async () => {
  if (busy || !romSession || !recoveryVerified || !automaticRecoveryDetected) return;
  setBusy(true);
  try {
    await serial.open(fixedSerialOptions('none'));
    showSerialOptions('none');
    romSession = false;
    recoveryVerified = false;
    automaticRecoveryDetected = false;
    ui.recoveryStatus.textContent = 'Starting the firmware…';
    await resetWithBoot(false);
    await ruiAt.waitForApplication();
    ui.recoveryStatus.textContent = 'Firmware started. Load settings in Step 3.';
  } catch (err) {
    ui.recoveryStatus.textContent = `Start failed. ${err.message}`;
  } finally {
    if (!serial.port?.readable) romSession = false;
    setBusy(false);
  }
});

function showAppKey() {
  ui.appKey.type = ui.showAppKey.checked ? 'text' : 'password';
}

function clearAppKey() {
  ui.appKey.value = '';
  ui.showAppKey.checked = false;
  showAppKey();
}

ui.showAppKey.addEventListener('change', showAppKey);

async function withDeviceSettings(operation, errorPrefix) {
  setBusy(true);
  suppressMonitor = true; // Readbacks and command echoes can contain the AppKey.
  try {
    const current = serial.options;
    if (current.baudRate !== DEFAULT_BAUD || current.dataBits !== 8 || current.stopBits !== 1 || current.parity !== 'none') {
      await serial.open(fixedSerialOptions('none'));
      if (ui.automaticBoot.checked) await idleControlSignals();
      showSerialOptions('none');
    }
    await operation();
  } catch (err) {
    clearAppKey();
    // Close with logging muted so a delayed credential response stays private.
    await serial.close();
    ui.provisionStatus.textContent = `${errorPrefix} ${err.message} Reconnect to retry.`;
  } finally {
    serial.flushRxBuffer();
    suppressMonitor = false;
    setBusy(false);
  }
}

const joinedStatus = 'Joined. Disconnect, unplug the adapter, then reconnect the battery.';

ui.loadSettingsBtn.addEventListener('click', async () => {
  if (busy || romSession || !serial.port?.readable) return;
  clearAppKey();
  ui.provisionStatus.textContent = 'Reading LoRaWAN settings…';
  await withDeviceSettings(async () => {
    const settings = await ruiAt.readSettings();
    if (!settings) {
      ui.provisionStatus.textContent = 'LoRaWAN is off. Enter settings, then save.';
      return;
    }
    for (const [name, input] of Object.entries(provisionInputs)) {
      if (input.type === 'checkbox') input.checked = settings[name] === '1';
      else input.value = settings[name];
    }
    if (settings.joinMode !== '1') {
      ui.provisionStatus.textContent = 'Review OTAA credentials. Saving switches to OTAA.';
      return;
    }
    if (settings.joined) {
      ui.provisionStatus.textContent = `Settings loaded. ${joinedStatus}`;
    } else if (settings.autoJoin) {
      ui.provisionStatus.textContent = 'Settings loaded. Auto-join is on. Check the network server.';
    } else {
      ui.provisionStatus.textContent = 'Settings loaded. Auto-join is off. Save to enable it.';
    }
  }, 'Could not load device settings.');
});

ui.provisionForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy || romSession || !serial.port?.readable) return;

  let profile;
  try {
    profile = validateProvisioning(Object.fromEntries(
      Object.entries(provisionInputs).map(([name, input]) => [name, input.type === 'checkbox' ? String(Number(input.checked)) : input.value]),
    ));
  } catch (err) {
    ui.provisionStatus.textContent = err.message;
    return;
  }

  clearAppKey();
  await withDeviceSettings(async () => {
    const joined = await ruiAt.provision(profile, (status) => { ui.provisionStatus.textContent = status; });
    ui.provisionStatus.textContent = joined ? `Settings saved. ${joinedStatus}` :
      'Settings saved. Check the monitor or server for a join.';
  }, 'Could not save device settings.');
});

(function init() {
  updatePortInfo();
  updateControls();
  showUpdateMethod();
  showBootInstructions();
  showAppKey();
  if (!('serial' in navigator)) {
    appendMonitor('Web Serial API is not available. Use a Chromium-based browser.\n');
  }
})();
