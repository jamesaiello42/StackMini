// The app servers' forwarded ports that the runner listens on (fronts.js).
import './scratch-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { args } from './qemu-args.js';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
/** Send bytes, and resolve with all that came back until the connection ended or broke. */
const talk = (port, bytes) => new Promise((resolve) => {
  let got = '';
  const s = net.connect(port, '127.0.0.1', () => bytes && s.write(bytes));
  s.on('data', (d) => { got += d; });
  s.on('error', () => {});
  s.on('close', () => resolve(got));
});
/** A server that resets its first `resets` connections after the visitor's bytes came, then answers. */
async function flaky(resets) {
  const seen = [];
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.once('data', (d) => {
      seen.push(String(d));
      if (seen.length <= resets) s.resetAndDestroy();
      else s.end(`hello ${seen.length}`);
    });
  });
  return { seen, server, inner: await listen(server) };
}
async function front(inner) {
  const { openFront, withInnerPorts } = await import('../src/fronts.js');
  const [{ inner: port }] = await withInnerPorts([{}]);
  return { port, ...(await openFront({ port, inner })) };
}

test('fronts: only the TCP ports of an app server on NAT, without SSH', async () => {
  const { frontedForwards, withInnerPorts, withoutFronts } = await import('../src/fronts.js');
  const portForwards = [{ proto: 'tcp', host: 2222, guest: 22 }, { proto: 'tcp', host: 8096, guest: 8096 }, { proto: 'udp', host: 53, guest: 53 }, { proto: 'tcp', host: 8081, guest: 80 }];
  const spec = { os: 'linux', arch: 'aarch64', portForwards, steadyForwards: true };
  assert.deepEqual(frontedForwards(spec), [{ port: 8096, guest: 8096 }, { port: 8081, guest: 80 }]);
  for (const s of [{ ...spec, steadyForwards: false }, { ...spec, network: { mode: 'bridged' } }, { ...spec, network: { mode: 'nat', restrict: true } }]) assert.deepEqual(frontedForwards(s), []);
  const list = await withInnerPorts(frontedForwards(spec));
  assert.notEqual(list[0].inner, list[1].inner);
  // the saved state of a suspended VM must fit whatever the free ports are this time
  const withFronts = [`user,id=net0,hostfwd=tcp::2222-:22,hostfwd=tcp:127.0.0.1:${list[0].inner}-:8096,hostfwd=udp::53-:53,hostfwd=tcp:127.0.0.1:${list[1].inner}-:80`];
  const plain = args(spec).match(/user,id=net0\S*/)[0];
  assert.deepEqual(withoutFronts(withFronts, list), [plain]);
});

test('fronts: a page that was reset before it answered is asked for again, a POST never', async () => {
  const get = await flaky(2);
  const a = await front(get.inner);
  const ask = 'GET / HTTP/1.1\r\n\r\n';
  assert.equal(await talk(a.port, ask), 'hello 3');
  assert.deepEqual(get.seen, [ask, ask, ask]);
  const post = await flaky(1);
  const b = await front(post.inner);
  assert.equal(await talk(b.port, 'POST /pay HTTP/1.1\r\n\r\n'), '');
  assert.equal(post.seen.length, 1);
  // an app that isn't there: the connection ends, it doesn't hang
  post.server.close();
  assert.equal(await talk(b.port, ask), '');
  for (const x of [a, b]) x.close();
  get.server.close();
});

test('fronts: connections reach QEMU one at a time, and big answers and uploads come through whole', async () => {
  const big = Buffer.alloc(5_000_000, 'abcdefg');
  const app = http.createServer((req, res) => {
    let n = 0;
    req.on('data', (d) => { n += d.length; }).on('end', () => (req.method === 'POST' ? res.end(String(n)) : res.end(big)));
  });
  const f = await front(await listen(app));
  const url = `http://127.0.0.1:${f.port}/`;
  const pages = await Promise.all(Array.from({ length: 20 }, () => fetch(url).then((r) => r.arrayBuffer())));
  for (const p of pages) assert.ok(Buffer.from(p).equals(big));
  assert.equal(await (await fetch(url, { method: 'POST', body: big })).text(), String(big.length));
  f.close();
  app.closeAllConnections();
  app.close();
});

test('fronts: a taken port says so, a VM that ended gives its port back, and a runner restart opens them again', async () => {
  const { openFronts, frontsReady, sweepFronts, restoreFronts, closeFronts, withInnerPorts } = await import('../src/fronts.js');
  const { paths } = await import('../src/qemu-paths.js');
  const app = net.createServer((s) => s.end('app'));
  const inner = await listen(app);
  const [{ inner: port }] = await withInnerPorts([{}]);
  const id = 'front123';
  const other = net.createServer();
  await new Promise((resolve) => other.listen(port, '0.0.0.0', resolve));
  await assert.rejects(openFronts(id, [{ port, guest: 80, inner }]), new RegExp(`Port ${port} is used by another program or VM`));
  await new Promise((resolve) => other.close(resolve));
  await openFronts(id, [{ port, guest: 80, inner }]);
  sweepFronts();
  assert.equal(await talk(port), 'app', 'stays open while QEMU starts');
  frontsReady(id);
  sweepFronts();
  assert.equal(await talk(port), '', 'the VM does not run, so it is closed');
  // a VM that kept running, with its fronts in net.json
  const p = paths(id);
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.pid, String(process.pid));
  fs.writeFileSync(p.net, JSON.stringify({ mode: 'nat', fronts: [{ port, guest: 80, inner }] }));
  await restoreFronts([id]);
  assert.equal(await talk(port), 'app');
  closeFronts(id);
  assert.equal(await talk(port), '');
  fs.rmSync(p.dir, { recursive: true });
  app.close();
});

test('ports of a running VM: opened and closed through the monitor, and a suspended VM still fits', async () => {
  const { forwardsLive } = await import('../src/liveforwards.js');
  const { closeFronts, withInnerPorts } = await import('../src/fronts.js');
  const { paths } = await import('../src/qemu-paths.js');
  const { argsHash, looseHashes } = await import('../src/qemu.js');
  const id = 'live1234', p = paths(id);
  fs.mkdirSync(p.dir, { recursive: true });
  const lines = [];
  let answer = '';
  const monitor = net.createServer((c) => {
    c.on('error', () => {});
    c.write('{"QMP":{}}\n');
    c.on('data', (d) => {
      for (const line of String(d).split('\n').filter(Boolean)) {
        const cmd = JSON.parse(line);
        if (cmd.arguments) lines.push(cmd.arguments['command-line']);
        c.write(`${JSON.stringify({ return: cmd.arguments && /^hostfwd_add/.test(cmd.arguments['command-line']) ? answer : '' })}\n`);
      }
    });
  });
  await new Promise((r) => monitor.listen(p.qmp, r));
  try {
    const web = (host) => ({ proto: 'tcp', host, guest: 8096 });
    const [{ inner: port }, { inner: other }] = await withInnerPorts([{}, {}]);
    await assert.rejects(forwardsLive(id, { add: [web(port)] }), /not running/);
    fs.writeFileSync(p.pid, String(process.pid));
    fs.writeFileSync(p.net, JSON.stringify({ mode: 'nat' }));
    fs.writeFileSync(`${p.stateInfo}.next`, '{"argsHash":"x"}');
    await assert.rejects(forwardsLive(id, { add: [web(port)] }), /Shut it down and start it again/, 'its saved state would no longer fit');
    fs.writeFileSync(`${p.stateInfo}.next`, '{"loose":{}}');
    for (const f of [{ ...web(port), host: '1-:2' }, { ...web(port), proto: 'tcp:x' }, { ...web(port), guest: 0 }]) await assert.rejects(forwardsLive(id, { add: [f] }), { status: 400 });
    assert.deepEqual(lines, []);

    await forwardsLive(id, { add: [web(port), { proto: 'udp', host: 7359, guest: 7359 }] });
    const [front] = JSON.parse(fs.readFileSync(p.net, 'utf8')).fronts;
    assert.deepEqual({ port: front.port, guest: front.guest }, { port, guest: 8096 }, 'a runner that restarts finds it');
    assert.deepEqual(lines.splice(0), [`hostfwd_add net0 tcp:127.0.0.1:${front.inner}-:8096`, 'hostfwd_add net0 udp::7359-:7359']);
    const app = net.createServer((s) => s.end('app'));
    await new Promise((r) => app.listen(front.inner, '127.0.0.1', r));
    assert.equal(await talk(port), 'app');
    app.close();

    answer = 'could not set up host forwarding rule';
    await assert.rejects(forwardsLive(id, { add: [web(other)] }), /couldn't be opened/);
    assert.equal(JSON.parse(fs.readFileSync(p.net, 'utf8')).fronts.length, 1, 'nothing is left of the one that failed');
    lines.length = 0;
    await forwardsLive(id, { remove: [web(port), { proto: 'tcp', host: 2222, guest: 22 }] });
    assert.deepEqual(lines, [`hostfwd_remove net0 tcp:127.0.0.1:${front.inner}`, 'hostfwd_remove net0 tcp::2222']);
    assert.equal(await talk(port), '');
  } finally {
    closeFronts(id);
    monitor.close();
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
  const line = (forwards, more = '') => ['-netdev', `user,id=net0${forwards}${more}`, '-device', 'virtio-net-pci,netdev=net0'];
  const one = line(',hostfwd=tcp::2222-:22'), two = line(',hostfwd=tcp::2222-:22,hostfwd=tcp::8096-:8096');
  assert.notEqual(argsHash(one), argsHash(two));
  assert.deepEqual(looseHashes(one), looseHashes(two));
  assert.notDeepEqual(looseHashes(one), looseHashes(line('', ',restrict=on')), 'only the ports may differ');
});
