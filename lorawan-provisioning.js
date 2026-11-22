const radioSettings = Object.freeze({
  band: 'BAND',
  deviceClass: 'CLASS',
  adr: 'ADR',
  confirmed: 'CFM',
  dataRate: 'DR',
  lbt: 'LBT',
  lbtRssi: 'LBTRSSI',
  lbtScanTime: 'LBTSCANTIME',
});

function settingValue(command, value) {
  return command === 'CLASS' ? value.toUpperCase().split(':')[0] : value.toUpperCase();
}

export function validateProvisioning(values) {
  const devEui = values.devEui.trim().toUpperCase();
  const joinEui = values.joinEui.trim().toUpperCase();
  const appKey = values.appKey.trim().toUpperCase();
  if (!/^[\dA-F]{16}$/.test(devEui) || /^(0{16}|F{16})$/.test(devEui)) {
    throw new Error('Enter the device DevEUI as 16 hex digits.');
  }
  if (!/^[\dA-F]{16}$/.test(joinEui)) throw new Error('Enter the JoinEUI as 16 hex digits.');
  if (!/^[\dA-F]{32}$/.test(appKey) || /^(0{32}|F{32})$/.test(appKey)) {
    throw new Error('Enter the device AppKey as 32 hex digits.');
  }
  const { band, deviceClass, adr, confirmed, dataRate, lbt, lbtRssi, lbtScanTime, joinPeriod, joinAttempts } = values;
  if (!['4', '8'].includes(band)) throw new Error('Choose the region registered for this device.');
  if (!['A', 'B', 'C'].includes(deviceClass)) throw new Error('Choose a LoRaWAN class.');
  if (![adr, confirmed, lbt].every((value) => value === '0' || value === '1')) {
    throw new Error('Invalid ADR, confirmed uplink, or listen-before-talk setting.');
  }
  for (const [value, min, max, label] of [
    [dataRate, 0, 5, 'Initial data rate'],
    [joinPeriod, 7, 255, 'Join retry interval'],
    [joinAttempts, 0, 255, 'Join attempts'],
    [lbtRssi, -32768, 0, 'LBT RSSI threshold'],
    [lbtScanTime, 0, 4294967295, 'LBT scan time'],
  ]) {
    if (!/^-?\d+$/.test(value) || Number(value) < min || Number(value) > max) {
      throw new Error(`${label} must be an integer from ${min} to ${max}.`);
    }
  }
  return {
    devEui, joinEui, appKey, band, deviceClass, adr, confirmed, lbt,
    dataRate: Number(dataRate), joinPeriod: Number(joinPeriod), joinAttempts: Number(joinAttempts),
    lbtRssi: Number(lbtRssi), lbtScanTime: Number(lbtScanTime),
  };
}

export class RuiAt {
  constructor(serial) {
    this.serial = serial;
  }

  async command(command, timeout = 2500) {
    const name = command.split('=')[0];
    this.serial.flushRxBuffer();
    await this.serial.writeText(`${command}\r\n`);
    const deadline = performance.now() + timeout;
    let line = '';
    let value;
    while (performance.now() < deadline) {
      const byte = await this.serial.readByte(Math.max(1, deadline - performance.now()));
      if (byte === null) break;
      if (byte !== 10 && byte !== 13) {
        // RUI replies are ASCII. Limit incidental log lines collected here.
        if (line.length < 512) line += String.fromCharCode(byte);
        continue;
      }
      const response = line.trim();
      line = '';
      if (response === 'OK') return value;
      if (/^(?:AT_(?:\w*ERROR|MODE_NO_SUPPORT)|ERROR)\b/i.test(response)) {
        throw new Error(`${name} was rejected by the device.`);
      }
      const prefix = `${name}=`;
      if (response.startsWith(prefix) && response !== command) value = response.slice(prefix.length).trim();
    }
    throw new Error(`${name} timed out.`);
  }

  async query(name) {
    const value = await this.command(`AT+${name}=?`);
    if (value === undefined) throw new Error(`AT+${name} returned no setting.`);
    return value;
  }

  async waitForApplication() {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await this.command('AT', 1000);
        return;
      } catch (error) {
        if (attempt === 5) throw new Error('The RUI application did not answer AT at 115200 8N1.', { cause: error });
      }
    }
  }

  async readSettings() {
    await this.waitForApplication();
    if (await this.query('NWM') !== '1') return null;

    const join = await this.query('JOIN');
    if (!/^[01]:[01]:\d+:\d+$/.test(join)) throw new Error('The device returned an invalid join configuration.');
    const [joinStart, autoJoin, joinPeriod, joinAttempts] = join.split(':');
    const radio = {};
    for (const [field, command] of Object.entries(radioSettings)) {
      radio[field] = settingValue(command, await this.query(command));
    }
    return {
      devEui: (await this.query('DEVEUI')).toUpperCase(),
      joinEui: (await this.query('APPEUI')).toUpperCase(),
      appKey: (await this.query('APPKEY')).toUpperCase(),
      ...radio,
      joinMode: await this.query('NJM'),
      joinPeriod,
      joinAttempts,
      autoJoin: joinStart === '1' && autoJoin === '1',
      joined: await this.query('NJS') === '1',
    };
  }

  async provision(profile, onStatus) {
    onStatus('Connecting to the RUI application…');
    await this.waitForApplication();
    if (await this.query('NWM') !== '1') {
      onStatus('Switching to LoRaWAN mode…');
      // Switching from P2P can reboot before its reply arrives.
      await this.serial.writeText('AT+NWM=1\r\n');
      await new Promise((resolve) => setTimeout(resolve, 3000));
      await this.waitForApplication();
      if (await this.query('NWM') !== '1') throw new Error('The device did not enter LoRaWAN mode.');
    }

    const joinOptions = `${profile.joinPeriod}:${profile.joinAttempts}`;
    onStatus('Disabling joins while settings are written…');
    await this.command(`AT+JOIN=0:0:${joinOptions}`);
    if (await this.query('JOIN') !== `0:0:${joinOptions}`) {
      throw new Error('Could not verify that joining is disabled.');
    }

    const settings = Object.entries(radioSettings).map(([field, command]) => [command, String(profile[field])]);
    settings.push(['NJM', '1'], ['DEVEUI', profile.devEui], ['APPEUI', profile.joinEui], ['APPKEY', profile.appKey]);
    for (const [name, expected] of settings) {
      onStatus(`Checking ${name}…`);
      if (settingValue(name, await this.query(name)) === expected) continue;
      await this.command(`AT+${name}=${expected}`);
      if (settingValue(name, await this.query(name)) !== expected) throw new Error(`Could not verify ${name}.`);
    }

    onStatus('Enabling auto-join…');
    await this.command(`AT+JOIN=1:1:${joinOptions}`);
    if (await this.query('JOIN') !== `1:1:${joinOptions}`) throw new Error('Could not verify the auto-join settings.');
    onStatus('Restarting the device with the saved settings…');
    await this.serial.writeText('ATZ\r\n');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    try {
      await this.waitForApplication();
      return await this.query('NJS') === '1';
    } catch (_) {
      return false; // Settings were verified. The asynchronous join may still be in progress.
    }
  }
}
