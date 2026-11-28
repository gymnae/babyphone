// Shared by the tests: a cry-like microphone signal, and adding a phone the way people do it,
// with the code compared and approved.
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Opens "Add a device" on host and returns the join link from its QR code. */
export async function openInvite(host) {
    await host.evaluate(() => import('/js/ui.js').then(m => m.showPairSheet()));
    await host.waitForSelector('#pair-qr[data-link]', { state: 'attached', timeout: 10000 });
    return host.$eval('#pair-qr', el => el.dataset.link);
}

/** The guest asks to join with link; returns the code it shows. */
export async function askToJoin(guest, link, name) {
    await guest.goto(link);
    await guest.waitForSelector('#screen-join:not([hidden])');
    await guest.fill('#join-name', name);
    await guest.click('#btn-join');
    await guest.waitForFunction(() => /^\d{4}$/.test(document.querySelector('#join-code').textContent), null, { timeout: 20000 });
    return guest.$eval('#join-code', el => el.textContent);
}

/** The host's question: who asks, and which code it shows. */
export async function request(host) {
    await host.waitForSelector('#pair-ask:not([hidden])', { timeout: 20000 });
    return { name: await host.$eval('#pair-name', el => el.textContent), code: await host.$eval('#pair-code', el => el.textContent) };
}

/** The whole thing: host shows the code, guest asks, codes match, host allows. */
export async function pair(host, guest, name) {
    const link = await openInvite(host);
    const code = await askToJoin(guest, link, name);
    const req = await request(host);
    assert.equal(req.name, name);
    assert.equal(req.code, code, 'both phones show the same code');
    await host.click('#btn-pair-allow');
    await guest.waitForSelector('#screen-role:not([hidden])', { timeout: 15000 });
    await host.waitForSelector('#pair-done:not([hidden])');
    await host.click('#pair-done [data-close]');
}

export const storeOf = page => page.evaluate(() => JSON.parse(localStorage.getItem('babyphone.v1') || '{}'));

// A cry-like test signal: 12 s of quiet room hiss, then warbling tones of 1.5 s and 1.2 s, repeated.
export function cryWav() {
    const sr = 48000, samples = [];
    const seg = (sec, f = 0, amp = 0) => {
        for (let i = 0; i < sr * sec; i++) {
            const t = i / sr;
            let v = (Math.random() * 2 - 1) * 0.002;
            if (f) v += amp * Math.sin(2 * Math.PI * (f + 60 * Math.sin(2 * Math.PI * 5 * t)) * t) * Math.min(1, t * 10, (sec - t) * 10);
            samples.push(v);
        }
    };
    for (let i = 0; i < 8; i++) { seg(12); seg(1.5, 450, 0.3); seg(0.3); seg(1.2, 500, 0.3); }
    const buf = Buffer.alloc(44 + samples.length * 2);
    buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples.length * 2, 4); buf.write('WAVEfmt ', 8);
    buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
    buf.write('data', 36); buf.writeUInt32LE(samples.length * 2, 40);
    samples.forEach((v, i) => buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2));
    const file = join(mkdtempSync(join(tmpdir(), 'babyphone-')), 'cry.wav');
    writeFileSync(file, buf);
    return file;
}

