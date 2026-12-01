// AULA SC390. The official driver only configures it over the cable; the dongle is used when it
// answers the read-only query the same way (see attach).
import type { Device } from 'node-hid';
import type { DeviceModel, DeviceStatus, Link } from '@shared/types';
import * as P from '@shared/protocols/yxt';
import { HidPort, hex, pathIface, sleep } from '../transport';
import type { Driver, DriverContext } from './types';

export class YxtDriver implements Driver {
  readonly key: string;

  private constructor(readonly model: DeviceModel, private port: HidPort, private ctx: DriverContext, readonly link: Link) {
    this.key = `${model.id}:${link}`;
  }

  get productName(): string { return this.port.info.product ?? this.model.name; }
  get paths(): string[] { return [this.port.path]; }

  static async attach(model: DeviceModel, devices: Device[], ctx: DriverContext): Promise<YxtDriver | null> {
    const role = (d: Device): string | undefined => model.usb.find((u) => u.vendorId === d.vendorId && u.productId === d.productId)?.role;
    // cable first, interface 2 (where the cable answers) before the others
    const rank = (d: Device): number => (role(d) === 'usb' ? 0 : 2) + (pathIface(d) === 2 ? 0 : 1);
    const cands = devices.filter((d) => role(d)).sort((a, b) => rank(a) - rank(b));
    for (const d of cands) {
      let port: HidPort | null = null;
      try {
        port = await HidPort.open(d);
        const link: Link = role(d) === 'dongle' ? '2.4g' : 'usb';
        const drv = new YxtDriver(model, port, ctx, link);
        // read-only (mask 0); a receiver that does not forward it simply stays silent
        const st = await drv.send(P.queryFrame(), link === '2.4g').catch(() => null);
        if (!st) { await port.close(); continue; }
        ctx.log('i', `${model.name} attached over ${link === 'usb' ? 'USB' : '2.4G'}`);
        return drv;
      } catch { await port?.close(); }
    }
    if (cands.some((d) => role(d) === 'dongle')) {
      ctx.log('!', 'SC390 receiver found, but no matching settings reply was received');
    }
    return null;
  }

  async status(): Promise<DeviceStatus> {
    return { key: this.key, modelId: this.model.id, link: this.link, productName: this.productName, battery: null, charging: false };
  }

  async call(method: string, args: unknown[]): Promise<unknown> {
    const fn = (this as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method];
    if (typeof fn !== 'function' || ['call', 'close', 'send', 'query'].includes(method)) throw new Error(`Unknown method ${method}`);
    return fn.apply(this, args);
  }

  async close(): Promise<void> { await this.port.close(); }

  /** Sends a frame and returns the state the mouse answers with. */
  private async send(frame: Uint8Array, checkReceiver = false): Promise<P.State> {
    this.port.flushInput();
    this.ctx.log('→', hex(frame, 16));
    await this.port.write(frame[0], frame.subarray(1));
    const end = Date.now() + 400;
    while (Date.now() < end) {
      const r = await this.port.nextInput(end - Date.now());
      if (!r) break;
      if (checkReceiver && !P.isReceiverStatus(r)) continue;
      const st = P.parseState(r);
      if (st) { this.ctx.log('←', hex(r, 16)); return st; }
    }
    throw new Error('the mouse did not answer');
  }

  private query(): Promise<P.State> { return this.send(P.queryFrame()); }

  /** Profile shape used by pullFromDevice for mice. */
  readAll(): Promise<{ settings: Record<string, number> }> {
    return this.port.exclusive(async () => ({ settings: P.decodeSettings(await this.query()) }));
  }

  setSettings(s: Record<string, number>): Promise<void> {
    return this.port.exclusive(async () => {
      let st = await this.query();
      if ((s.usbRate != null && s.usbRate !== st.usbRate) || (s.dongleRate != null && s.dongleRate !== st.dongleRate)) {
        st = await this.send(P.ratesFrame(s.usbRate ?? st.usbRate, s.dongleRate ?? st.dongleRate));
        await sleep(20);
      }
      const b14 = P.patchByte14(st.b14, s);
      if (b14 !== st.b14) await this.send(P.section2Frame(st.b12, st.b13, b14));
    });
  }
}
