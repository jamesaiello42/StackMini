// The console: typing, the screen size and who sets it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bodies, api } from './web-app.js';

test('console info: an emulated VM (x86-64 on an ARM64 Mac) says so, so typing slows down', async () => {
  const x = await (await api('POST', '/api/vms', { name: 'emu-x64', os: 'windows', arch: 'x86_64' })).json();
  const a = await (await api('POST', '/api/vms', { name: 'native-arm', os: 'windows', arch: 'aarch64' })).json();
  const cx = await (await api('GET', `/api/vms/${x.id}/console`)).json();
  const ca = await (await api('GET', `/api/vms/${a.id}/console`)).json();
  assert.equal(cx.arch, 'x86_64');
  assert.equal(cx.emulated, true);
  assert.equal(ca.emulated, false);
});

test('console typing: shifted characters press Shift with the right physical key', async () => {
  const { keyEvents, typeInto } = await import('../public/typekeys.js');
  assert.deepEqual(keyEvents(':'), [[0xffe1, 'ShiftLeft', true], [0x3a, 'Semicolon', true], [0x3a, 'Semicolon', false], [0xffe1, 'ShiftLeft', false]]);
  assert.deepEqual(keyEvents(';'), [[0x3b, 'Semicolon', true], [0x3b, 'Semicolon', false]]);
  assert.deepEqual(keyEvents('B').map((e) => e[1]), ['ShiftLeft', 'KeyB', 'KeyB', 'ShiftLeft']);
  assert.deepEqual(keyEvents('(').map((e) => e[1]), ['ShiftLeft', 'Digit9', 'Digit9', 'ShiftLeft']);
  assert.deepEqual(keyEvents('\n'), [[0xff0d, 'Enter', true], [0xff0d, 'Enter', false]]);
  assert.deepEqual(keyEvents('\t')[0], [0xff09, 'Tab', true]);
  const sent = [];
  await typeInto({ sendKey: (...a) => sent.push(a) }, 'a:B"?');
  const downs = sent.filter((e) => e[2]).map((e) => e[1]);
  assert.deepEqual(downs, ['KeyA', 'ShiftLeft', 'Semicolon', 'ShiftLeft', 'KeyB', 'ShiftLeft', 'Quote', 'ShiftLeft', 'Slash']);
  assert.equal(sent.filter((e) => e[1] === 'ShiftLeft' && e[2]).length, sent.filter((e) => e[1] === 'ShiftLeft' && !e[2]).length);
  // QEMU keeps a short queue of keys and drops what doesn't fit: long text needs a wait after every key event
  const many = [], from = Date.now();
  await typeInto({ sendKey: () => many.push(Date.now() - from) }, 'abcdefghij');
  assert.ok(many.at(-1) >= 19 * 10, `20 key events in ${many.at(-1)} ms`);
  // two texts at once are typed one after the other
  const both = [];
  const rfb = { sendKey: (key, code, down) => { if (down) both.push(String.fromCharCode(key)); } };
  await Promise.all([typeInto(rfb, 'abc'), typeInto(rfb, 'xyz')]);
  assert.equal(both.join(''), 'abcxyz');
  // an emulated guest gets each key held and more time between keys, with the same key presses
  const slow = [], at = [];
  const t0 = Date.now();
  await typeInto({ sendKey: (...a) => { slow.push(a); at.push(Date.now() - t0); } }, 'ab', { slow: true });
  assert.deepEqual(slow, [...keyEvents('a'), ...keyEvents('b')]);
  assert.ok(at[1] - at[0] >= 25, `key held ${at[1] - at[0]} ms`);
  assert.ok(at[2] - at[1] >= 45, `gap ${at[2] - at[1]} ms`);
});

test("console colors: red and blue of Apple's VNC server are put right, once", async () => {
  const { appleColors } = await import('../public/console-colors.js');
  const drawn = [];
  // as noVNC's display: what can't be drawn yet is kept, and drawn later through the same functions
  const display = {
    kept: null,
    blitImage(x, y, w, h, arr, offset, fromQueue) { if (this.kept && !fromQueue) this.kept.push([...arr]); else drawn.push([...arr].slice(offset, offset + w * h * 4)); },
    fillRect(x, y, w, h, color, fromQueue) { if (this.kept && !fromQueue) this.kept.push(color); else drawn.push(color); },
  };
  appleColors({ _display: display });
  const sent = new Uint8Array([9, 9, 9, 9, 0, 0, 255, 255, 1, 2, 3, 255]); // 4 bytes of something else, red, a mix
  display.blitImage(0, 0, 2, 1, sent, 4);
  display.fillRect(0, 0, 5, 5, [0, 0, 255]);
  assert.deepEqual(drawn.splice(0), [[255, 0, 0, 255, 3, 2, 1, 255], [255, 0, 0]]);
  assert.deepEqual([...sent.slice(4, 8)], [0, 0, 255, 255], "noVNC's own bytes are left alone");
  display.kept = [];
  display.blitImage(0, 0, 1, 1, new Uint8Array([0, 0, 255, 255]), 0);
  display.fillRect(0, 0, 5, 5, [0, 0, 255]);
  const [picture, color] = display.kept;
  display.blitImage(0, 0, 1, 1, new Uint8Array(picture), 0, true);
  display.fillRect(0, 0, 5, 5, color, true);
  assert.deepEqual(drawn, [[255, 0, 0, 255], [255, 0, 0]], 'not turned back when it is drawn later');
  // the parts of noVNC this leans on: an update that renames them would bring the wrong colors back
  const novnc = await (await api('GET', '/vendor/novnc/core/display.js')).text();
  assert.match(novnc, /\n    blitImage\(x, y, width, height, arr, offset, fromQueue\)/);
  assert.match(novnc, /\n    fillRect\(x, y, width, height, color, fromQueue\)/);
  assert.match(await (await api('GET', '/vendor/novnc/core/rfb.js')).text(), /this\._display = new Display\(/);
  assert.match(await (await api('GET', '/console.html')).text(), /c\.engine === 'tart'\) appleColors\(rfb\)/);
});

test('console paste with ⌘: the VM never sees the Windows key pressed and let go by itself', async () => {
  const { LET_GO_OF_META } = await import('../public/typekeys.js');
  const at = (code, down) => LET_GO_OF_META.findIndex((e) => e[1] === code && e[2] === down);
  assert.ok(at('ControlLeft', true) >= 0 && at('ControlLeft', true) < at('MetaLeft', false), 'another key goes down before it comes up');
  assert.ok(at('MetaRight', false) >= 0 && at('ControlLeft', false) > at('MetaRight', false), 'and nothing stays pressed');
  const src = await (await api('GET', '/console-tools.js')).text();
  const [, pressed, pasted] = src.match(/e\.code !== 'KeyV'([\s\S]*?)addEventListener\('paste'([\s\S]*?)\/\/ -+ files/);
  assert.match(pressed, /LET_GO_OF_META/, 'at once: the ⌘ key can come up while the clipboard is copied');
  assert.match(pasted, /await metaUp;[\s\S]*typeText\(text\)/, 'typed letters wait until it is up');
});

test('VM screen size: start size is checked, sent to the runner, and needs a restart; Retina only for macOS', async () => {
  let r = await api('POST', '/api/vms', { name: 'screen-vm', os: 'linux', arch: 'aarch64', diskGB: 8, screen: '1920x1080' });
  const vm = await r.json();
  assert.equal(r.status, 200, JSON.stringify(vm));
  assert.equal(vm.screen, '1920x1080');
  for (const screen of ['1920x1080@2x', '100x100', '9999x9999', '1920*1080', '1920x1080;rm', 1920]) {
    r = await api('PATCH', `/api/vms/${vm.id}`, { screen });
    assert.equal(r.status, 400, `refused: ${screen}`);
  }
  r = await api('PATCH', `/api/vms/${vm.id}`, { screen: '2560x1440' });
  assert.equal((await r.json()).screen, '2560x1440');
  await api('POST', `/api/vms/${vm.id}/start`);
  assert.equal(JSON.parse(bodies[`POST /api/vms/${vm.id}/start`]).screen, '2560x1440');
  r = await api('PATCH', `/api/vms/${vm.id}`, { screen: '1280x800' });
  assert.equal(r.status, 409, 'a new start size needs the VM shut down');
  await api('POST', `/api/vms/${vm.id}/stop`);
  r = await api('PATCH', `/api/vms/${vm.id}`, { screen: null });
  assert.equal((await r.json()).screen, null);
  r = await api('POST', '/api/vms', { name: 'screen-mac', os: 'macos', engine: 'tart', screen: '1440x900@2x' });
  const mac = await r.json();
  assert.equal(r.status, 200, JSON.stringify(mac));
  assert.equal(mac.screen, '1440x900@2x');
  for (const id of [vm.id, mac.id]) await api('DELETE', `/api/vms/${id}?permanent=1`);
});

test('console: the VM follows the window (VirtIO GPU), or says where its size is set', async () => {
  const { targetSize, cannotResize, PRESETS } = await import('../public/console-resize.js');
  assert.deepEqual(targetSize('fit', { w: 1023, h: 701 }), { w: 1022, h: 700 }, 'even sizes');
  assert.deepEqual(targetSize('fit-hidpi', { w: 800, h: 600 }, 2), { w: 1600, h: 1200 }, 'device pixels for HiDPI');
  assert.deepEqual(targetSize('fit', { w: 300, h: 200 }), { w: 640, h: 480 }, 'never tiny (a phone in portrait)');
  assert.deepEqual(targetSize('fit', { w: 375, h: 756 }), { w: 640, h: 1290 }, 'a phone held upright: the window\'s shape, filled');
  assert.deepEqual(targetSize('fit', { w: 375, h: 756 }, 1, false), { w: 640, h: 756 }, 'the fallback when the guest refuses to grow');
  assert.deepEqual(targetSize('fit-hidpi', { w: 3000, h: 2000 }, 3), { w: 5120, h: 2880 }, 'never huge');
  assert.deepEqual(targetSize('1920x1080', { w: 10, h: 10 }), { w: 1920, h: 1080 });
  assert.equal(targetSize('keep', { w: 800, h: 600 }), null);
  assert.equal(targetSize('fit', { w: 0, h: 0 }), null, 'hidden console: leave the VM alone');
  assert.equal(targetSize('1920x1080;x', {}), null);
  assert.ok(PRESETS.some(([w, h]) => w === 1920 && h === 1080));
  assert.equal(cannotResize({ engine: 'qemu', os: 'linux' }, true), null);
  assert.equal(cannotResize({ engine: 'qemu', os: 'linux', perm: 'view' }, false), null, 'no settings advice on a view-only share link');
  assert.match(cannotResize({ engine: 'tart', os: 'macos' }, false), /settings/);
  assert.doesNotMatch(cannotResize({ engine: 'tart', os: 'linux' }, false), /macOS/);
  assert.match(cannotResize({ engine: 'qemu', os: 'windows' }, false), /firmware/);
  assert.match(cannotResize({ engine: 'qemu', os: 'windows', arch: 'aarch64' }, false), /ramfb/);
  // x86-64 Windows has no ramfb: its size is set in Windows
  const x64 = cannotResize({ engine: 'qemu', os: 'windows', arch: 'x86_64' }, false);
  assert.match(x64, /Display resolution/);
  assert.doesNotMatch(x64, /ramfb|ARM/);
  // Windows 95, 98 and Me (winVersion '9x') use the old Control Panel; every other Windows version keeps its text
  const win9x = cannotResize({ engine: 'qemu', os: 'windows', arch: 'x86_64', winVersion: '9x' }, false);
  const win10 = cannotResize({ engine: 'qemu', os: 'windows', arch: 'x86_64', winVersion: '10' }, false);
  assert.deepEqual([win9x.includes('Screen area'), win10.includes('Display resolution'), !win9x.includes('Display resolution'), !win10.includes('Screen area')], [true, true, true, true], 'Windows 9x uses the old Control Panel path; Windows 10 keeps the Settings path');
  for (const winVersion of ['xp', '7']) {
    const old = cannotResize({ engine: 'qemu', os: 'windows', arch: 'x86_64', winVersion }, false);
    assert.match(old, /right-click the desktop/, `Windows ${winVersion} has no Settings app`);
    assert.doesNotMatch(old, /Settings › System/);
  }
  assert.match(cannotResize({ engine: 'qemu', os: 'linux' }, false), /VirtIO GPU/);
  // QEMU's VNC offers SetDesktopSize for every display: the server says which ones follow it
  const mk = async (body) => (await (await api('POST', '/api/vms', { arch: 'aarch64', diskGB: 8, ...body })).json()).id;
  const lin = await mk({ name: 'rs-linux', os: 'linux' });
  const win = await mk({ name: 'rs-win', os: 'windows' });
  const winVirtio = await mk({ name: 'rs-win-virtio', os: 'windows', display: 'virtio' });
  assert.equal((await (await api('GET', `/api/vms/${lin}/console`)).json()).resize, true);
  assert.equal((await (await api('GET', `/api/vms/${win}/console`)).json()).resize, false, 'ramfb has one size');
  assert.equal((await (await api('GET', `/api/vms/${winVirtio}/console`)).json()).resize, true);
  for (const x of [lin, win, winVirtio]) await api('DELETE', `/api/vms/${x}?permanent=1`);
  const src = await (await api('GET', '/console-resize.js')).text();
  assert.match(src, /info\(\)\?\.resize !== false/);
  const html = await (await api('GET', '/console.html')).text();
  assert.match(html, /initResize\(/);
  assert.match(html, /canSend: \(\) => !viewOnly\(\) && \(head > 0 \|\| sizeOwner\.owner\)/, "view-only links never resize the VM; an extra monitor sets its own size, or it stays off");
});

test('console size: one console sets it, the next in line gets it, share links never take it from an admin', async () => {
  const { SizeOwners } = await import('../src/sizeowner.js');
  const o = new SizeOwners();
  o.join('vm1', 'macclient01', { kind: 'admin', label: 'a Mac' });
  o.join('vm1', 'phoneclient1', { kind: 'admin', label: 'an iPhone' });
  assert.equal(o.state('vm1', 'macclient01').owner, true, 'the first console sets the size');
  assert.equal(o.state('vm1', 'phoneclient1').owner, false);
  assert.equal(o.state('vm1', 'phoneclient1').ownerLabel, 'a Mac');
  assert.equal(o.take('vm1', 'phoneclient1'), true, 'another admin console can take over');
  assert.equal(o.isOwner('vm1', 'macclient01'), false);
  o.join('vm1', 'guestclient1', { kind: 'share', shareId: 's1', label: 'Sam' });
  assert.equal(o.take('vm1', 'guestclient1'), false, 'a share link cannot take it from an admin');
  assert.equal(o.state('vm1', 'guestclient1').canTake, false);
  // a reconnect (new connection before the old one closed) keeps the place
  o.join('vm1', 'phoneclient1', { kind: 'admin' });
  o.leave('vm1', 'phoneclient1');
  assert.equal(o.isOwner('vm1', 'phoneclient1'), true);
  o.leave('vm1', 'phoneclient1');
  assert.equal(o.isOwner('vm1', 'macclient01'), true, 'passes to the longest-connected admin console');
  o.leave('vm1', 'macclient01');
  assert.equal(o.isOwner('vm1', 'guestclient1'), true, 'with no admin left, the share link gets it');
  o.leave('vm1', 'guestclient1');
  assert.equal(o.state('vm1', 'nobody1234').consoles, 0);
  o.join('vm1', 'bad id!', { kind: 'admin' });
  assert.equal(o.state('vm1', 'x').consoles, 0, 'malformed ids are ignored');
  // a share console that doesn't own the size has its resize requests dropped
  const { RfbInputFilter } = await import('../src/shares.js');
  let own = false;
  const f = new RfbInputFilter({ viewOnly: false, dropResize: () => !own });
  const hello = Buffer.concat([Buffer.from('RFB 003.008\n'), Buffer.from([1]), Buffer.from([1])]);
  const resize = Buffer.alloc(24); resize[0] = 251; resize[6] = 1;
  const key = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x41]);
  let out = f.push(Buffer.concat([hello, resize, key]));
  assert.equal(out.pass.length, 4, 'handshake and key pass, the resize is dropped');
  own = true;
  out = f.push(resize);
  assert.equal(out.pass.length, 1, 'the size owner can resize');
  const r = await api('GET', '/api/vms/nosuchvm/console-size?client=abcdefgh1');
  assert.equal(r.status, 404);
});

test('USB: two equal devices are told apart, also when one is attached at every start', async () => {
  const { attachedAs } = await import('../public/usb-match.js');
  const at = (addr, more) => ({ vendorId: '0781', productId: '5581', bus: 1, addr, ...more });
  const host = [at(4), at(7), { vendorId: '2341', productId: '0043', bus: 2, addr: 3 }];
  const live = (id, attached = true) => ({ ...at(), id, attached });
  const seen = (list) => host.map((d) => attachedAs(d, host, list)?.id || null);
  const second = 'usbh-0781-5581-b1-a7', always = 'usbp-0781-5581-0';
  assert.deepEqual(seen([live(second)]), [null, second, null]);
  assert.deepEqual(seen([live(always)]), [always, null, null]);
  assert.deepEqual(seen([live(always), live(second)]), [always, second, null]);
  assert.deepEqual(seen([live(second, false)]), [null, null, null]);
  // the only one of its kind may have moved to another port since
  assert.equal(attachedAs(at(9), [at(9)], [live(second)]).id, second);
});

test("shared clipboard: a VM gets the text as its system writes it, without noVNC's zero byte at the end", async () => {
  const { plainClipboard } = await import('../public/console-clipboard.js');
  const { default: Deflator } = await import('../node_modules/@novnc/novnc/core/deflator.js');
  const { inflateSync, constants } = await import('node:zlib');
  const sent = [];
  const RFB = { messages: {
    _buildExtendedClipboardFlags: ([action], [format]) => new Uint8Array([action >>> 24, 0, 0, format]),
    clientCutText: (sock, data, extended) => sent.push([sock, data, extended]),
  } };
  let windows = false;
  plainClipboard(RFB, Deflator, () => windows);
  const got = (text) => {
    RFB.messages.extendedClipboardProvide('the socket', [1], [text]);
    const [sock, data, extended] = sent.pop();
    assert.deepEqual([sock, extended, [...data.slice(0, 4)]], ['the socket', true, [0x10, 0, 0, 1]]);
    const body = inflateSync(data.slice(4), { finishFlush: constants.Z_SYNC_FLUSH });
    assert.equal(body.readUInt32BE(0), body.length - 4);
    return body.toString('utf8', 4);
  };
  assert.equal(got('hello'), 'hello');
  assert.equal(got('a\r\nb\rc\n\tGrüße 日本 😀'), 'a\nb\nc\n\tGrüße 日本 😀');
  assert.equal(got('x'.repeat(300_000)).length, 300_000);
  windows = true;
  assert.equal(got('a\r\nb\rc\n'), 'a\r\nb\r\nc\r\n');
  // noVNC still has the parts that are replaced and used
  const rfb = await (await api('GET', '/vendor/novnc/core/rfb.js')).text();
  assert.match(rfb, /RFB\.messages\.extendedClipboardProvide\(this\._sock, \[extendedClipboardFormatText\], \[this\._clipboardText\]\)/);
  for (const part of [/\n    _buildExtendedClipboardFlags\(actions, formats\)/, /\n    clientCutText\(sock, data, extended = false\)/, /extendedClipboardActionProvide = 1 << 28/]) assert.match(rfb, part);
  assert.match(await (await api('GET', '/console.html')).text(), /plainClipboard\(RFB, Deflator, \(\) => lastInfo\?\.os === 'windows'\)/);
});
