// STM32WLE5CC UART system bootloader (ST AN3155). Addresses are for Fencyboy v2.
const FLASH_BASE = 0x08000000;
const APPLICATION_BASE = 0x08006000;
const CONFIG_BASE = 0x08037000;
const PAGE_SIZE = 2048;
const APPLICATION_PAGE = (APPLICATION_BASE - FLASH_BASE) / PAGE_SIZE;
const BLOCK_SIZE = 256;
const DEVICE_ID = 0x0497;
const ROM_ACK = 0x79;
const ROM_NACK = 0x1f;

function addressLabel(address) {
  return `0x${address.toString(16).padStart(8, '0')}`;
}

function resetHandler(vector, start, end) {
  const view = new DataView(vector.buffer, vector.byteOffset, vector.byteLength);
  const stack = view.getUint32(0, true);
  const reset = view.getUint32(4, true);
  const handler = reset - 1;
  if (stack <= 0x20000000 || stack > 0x20010000 || stack % 4 !== 0 ||
      (reset & 1) === 0 || handler < start + 8 || handler + 1 >= end) {
    throw new Error(`Invalid STM32 vector table at ${addressLabel(start)}.`);
  }
  return handler;
}

export function parseRecoveryHex(text) {
  const pages = new Map();
  const seen = new Uint8Array(CONFIG_BASE - FLASH_BASE);
  let baseAddress = 0;
  let eof = false;
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    const location = `HEX line ${index + 1}`;
    if (eof || !/^:(?:[0-9a-f]{2}){5,260}$/i.test(line)) {
      throw new Error(`${location} is not a valid Intel HEX record.`);
    }
    const record = Uint8Array.from(line.slice(1).match(/../g), (pair) => parseInt(pair, 16));
    const [length, high, low, type] = record;
    const offset = (high << 8) | low;
    if (record.length !== length + 5 || (record.reduce((sum, byte) => sum + byte, 0) & 0xff) !== 0) {
      throw new Error(`${location} has an invalid length or checksum.`);
    }

    if (type === 0) {
      const start = baseAddress + offset;
      if (start < FLASH_BASE || start + length > CONFIG_BASE || offset + length > 0x10000) {
        throw new Error(`${location} writes outside the Fencyboy firmware area.`);
      }
      for (let i = 0; i < length; i += 1) {
        const address = start + i - FLASH_BASE;
        if (seen[address]) throw new Error(`${location} overlaps an earlier record.`);
        seen[address] = 1;
        const page = Math.floor(address / PAGE_SIZE);
        if (!pages.has(page)) pages.set(page, new Uint8Array(PAGE_SIZE).fill(0xff));
        pages.get(page)[address % PAGE_SIZE] = record[4 + i];
      }
    } else if (type === 1 && length === 0 && offset === 0) {
      eof = true;
    } else if ((type === 2 || type === 4) && length === 2 && offset === 0) {
      baseAddress = ((record[4] << 8) | record[5]) * (type === 2 ? 16 : 65536);
    } else if ((type !== 3 && type !== 5) || length !== 4 || offset !== 0) {
      throw new Error(`${location} has an unsupported record type or layout.`);
    }
  }
  if (!eof) throw new Error('The HEX file is missing its end-of-file record.');

  function checkImageVector(start, end) {
    const offset = start - FLASH_BASE;
    if (!seen.subarray(offset, offset + 8).every((present) => present)) {
      throw new Error(`The HEX file is missing a vector table at ${addressLabel(start)}.`);
    }
    const page = pages.get(offset / PAGE_SIZE);
    const handler = resetHandler(page, start, end) - FLASH_BASE;
    if (!seen[handler] || !seen[handler + 1]) {
      throw new Error(`The HEX file is missing the reset handler for ${addressLabel(start)}.`);
    }
  }

  checkImageVector(APPLICATION_BASE, CONFIG_BASE);
  const includesBootloader = [...pages.keys()].some((page) => page < APPLICATION_PAGE);
  if (includesBootloader) checkImageVector(FLASH_BASE, APPLICATION_BASE);
  return { includesBootloader, pages: new Map([...pages].sort(([a], [b]) => a - b)) };
}

export function applicationOnly(image) {
  return {
    includesBootloader: false,
    pages: new Map([...image.pages].filter(([page]) => page >= APPLICATION_PAGE)),
  };
}

function xorPacket(bytes) {
  const packet = new Uint8Array(bytes.length + 1);
  packet.set(bytes);
  packet[bytes.length] = bytes.reduce((xor, byte) => xor ^ byte, 0);
  return packet;
}

export class Stm32Recovery {
  constructor(serial) {
    this.serial = serial;
  }

  async expectAck(operation, timeoutMs = 2000) {
    const response = await this.serial.readByte(timeoutMs);
    if (response === ROM_ACK) return;
    const detail = response === null ? 'timed out' : response === ROM_NACK ? 'was rejected' : 'got an unexpected reply';
    throw new Error(`${operation} ${detail}.`);
  }

  async command(code, operation) {
    await this.serial.writeBytes(Uint8Array.of(code, code ^ 0xff));
    await this.expectAck(operation);
  }

  async response(operation) {
    const length = await this.serial.readByte(2000);
    if (length === null) throw new Error(`${operation} response timed out.`);
    const bytes = await this.serial.readExact(length + 1);
    if (!bytes) throw new Error(`${operation} response was incomplete.`);
    await this.expectAck(operation);
    return bytes;
  }

  async synchronize() {
    this.serial.flushRxBuffer();
    await this.serial.writeBytes(Uint8Array.of(0x7f));
    await this.expectAck('STM32 ROM sync (check BOOT and reset before retrying)', 1500);
  }

  async connect(includesBootloader) {
    await this.command(0x02, 'Get device ID');
    const id = await this.response('Get device ID');
    if (id.length !== 2 || ((id[0] << 8) | id[1]) !== DEVICE_ID) {
      throw new Error('The device is not an STM32WL with the expected chip ID (0x0497).');
    }
    await this.command(0x00, 'Get bootloader commands');
    const commands = (await this.response('Get bootloader commands')).subarray(1);
    if (![0x11, 0x31, 0x44].every((code) => commands.includes(code))) {
      throw new Error('This ROM bootloader does not support the required read, write, and page erase commands.');
    }

    const existingBootVector = await this.read(FLASH_BASE, 8);
    if (!includesBootloader) {
      try {
        resetHandler(existingBootVector, FLASH_BASE, APPLICATION_BASE);
      } catch (_) {
        throw new Error('The installed RAK bootloader has an invalid vector table. Use the combined recovery HEX.');
      }
    }
  }

  async setAddress(address) {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, address);
    await this.serial.writeBytes(xorPacket(bytes));
    await this.expectAck(`Address ${addressLabel(address)}`);
  }

  async erase(pages) {
    // Keep each request comfortably below the ROM loader's page-list limit.
    for (let offset = 0; offset < pages.length; offset += 16) {
      const batch = pages.slice(offset, offset + 16);
      const bytes = new Uint8Array(2 + 2 * batch.length);
      const view = new DataView(bytes.buffer);
      view.setUint16(0, batch.length - 1);
      batch.forEach((page, index) => view.setUint16(2 + index * 2, page));
      await this.command(0x44, 'Extended erase');
      await this.serial.writeBytes(xorPacket(bytes));
      await this.expectAck(`Erase pages ${batch.join(', ')}`, 12000);
    }
  }

  async write(address, data) {
    await this.command(0x31, 'Write memory');
    await this.setAddress(address);
    const bytes = new Uint8Array(data.length + 1);
    bytes[0] = data.length - 1;
    bytes.set(data, 1);
    await this.serial.writeBytes(xorPacket(bytes));
    await this.expectAck(`Write at ${addressLabel(address)}`);
  }

  async read(address, length) {
    await this.command(0x11, 'Read memory');
    await this.setAddress(address);
    const count = length - 1;
    await this.serial.writeBytes(Uint8Array.of(count, count ^ 0xff));
    await this.expectAck(`Read at ${addressLabel(address)}`);
    const bytes = await this.serial.readExact(length);
    if (!bytes) throw new Error(`Incomplete read at ${addressLabel(address)}.`);
    return bytes;
  }

  async flash(image, onProgress) {
    const blocks = [];
    for (const [page, data] of image.pages) {
      for (let offset = 0; offset < PAGE_SIZE; offset += BLOCK_SIZE) {
        blocks.push({ address: FLASH_BASE + page * PAGE_SIZE + offset, bytes: data.subarray(offset, offset + BLOCK_SIZE) });
      }
    }
    const writes = blocks.filter(({ bytes }) => bytes.some((byte) => byte !== 0xff));
    const total = writes.length + blocks.length;
    let completed = 0;
    onProgress('Erasing selected pages', completed, total);
    await this.erase([...image.pages.keys()]);
    for (const { address, bytes } of writes) {
      await this.write(address, bytes);
      onProgress('Writing firmware', ++completed, total);
    }
    for (const { address, bytes } of blocks) {
      const readBack = await this.read(address, bytes.length);
      const mismatch = readBack.findIndex((byte, index) => byte !== bytes[index]);
      if (mismatch !== -1) throw new Error(`Verification failed at ${addressLabel(address + mismatch)}.`);
      onProgress('Verifying firmware', ++completed, total);
    }
  }
}
