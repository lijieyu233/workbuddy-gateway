import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('服务器部署：管理登录、跨站保护、外网地址和独立 Bearer API', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wbgw-deploy-'));
  const names = ['WORKBUDDY_GATEWAY_HOME', 'WORKBUDDY_GATEWAY_PANEL_AUTH_URL', 'WORKBUDDY_GATEWAY_PUBLIC_URL'];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const auth = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('set-cookie', 'navi_session=renewed; Path=/; HttpOnly');
    res.end(JSON.stringify({ authenticated: req.headers.cookie === 'navi_session=valid' }));
  });
  await new Promise((resolve) => auth.listen(0, '127.0.0.1', resolve));
  process.env.WORKBUDDY_GATEWAY_HOME = home;
  process.env.WORKBUDDY_GATEWAY_PANEL_AUTH_URL = `http://127.0.0.1:${auth.address().port}/auth/status`;
  process.env.WORKBUDDY_GATEWAY_PUBLIC_URL = 'http://gateway.example/workbuddy-gateway/';
  let server;
  try {
    const { normalizeConfig } = await import('../src/config.js');
    const { Pool } = await import('../src/pool.js');
    const { createGateway } = await import('../src/server.js');
    const config = normalizeConfig({ allowPanelFromLan: true });
    const pool = new Pool(config);
    pool.catalog = [];
    ({ server } = createGateway({ config, pool }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const page = await fetch(`${base}/`, { redirect: 'manual' });
    assert.equal(page.status, 302);
    assert.equal(page.headers.get('location'), '/login?next=%2Fworkbuddy-gateway%2F');
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    for (const [assetPath, expectedType] of [
      ['/favicon.svg', /^image\/svg\+xml\b/],
      ['/favicon.ico', /^image\/x-icon\b/],
      ['/favicon-32.png', /^image\/png\b/],
      ['/apple-touch-icon.png', /^image\/png\b/],
      ['/icon-192.png', /^image\/png\b/],
      ['/icon-512.png', /^image\/png\b/],
      ['/manifest.webmanifest', /^application\/manifest\+json;\s*charset=utf-8$/i],
    ]) {
      const asset = await fetch(`${base}${assetPath}`);
      assert.equal(asset.status, 200, assetPath);
      assert.match(asset.headers.get('content-type') || '', expectedType, assetPath);
      assert.ok((await asset.arrayBuffer()).byteLength > 0, assetPath);
      const head = await fetch(`${base}${assetPath}`, { method: 'HEAD' });
      assert.equal(head.status, 200, `HEAD ${assetPath}`);
      assert.match(head.headers.get('content-type') || '', expectedType, `HEAD ${assetPath}`);
    }
    const headers = { cookie: 'navi_session=valid' };
    const state = await fetch(`${base}/api/state`, { headers });
    assert.equal(state.status, 200);
    assert.match(state.headers.get('set-cookie'), /navi_session=renewed/);
    const data = await state.json();
    assert.equal(data.endpoint.baseUrl, 'http://gateway.example/workbuddy-gateway/v1');
    assert.equal(data.endpoint.public, true);
    assert.deepEqual(data.endpoint.lanUrls, []);
    const panelRes = await fetch(`${base}/`, { headers });
    assert.equal(panelRes.status, 200);
    const panelHtml = await panelRes.text();
    assert.match(panelHtml, /\/panel-static\/pet\/loader\.js/);
    assert.match(panelHtml, /KIRAKIRA_PET_CONFIG/);
    assert.match(panelHtml, /window\.desktopWindow/);
    assert.match(panelHtml, /\/workbuddy-gateway/);
    const forged = await fetch(`${base}/api/keys/reveal`, {
      method: 'POST', headers: { ...headers, origin: 'http://other.example' }, body: '{}',
    });
    assert.equal(forged.status, 403);
    const allowed = await fetch(`${base}/api/config`, {
      method: 'POST', headers: { ...headers, origin: 'http://gateway.example', 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(allowed.status, 200);
    assert.equal((await fetch(`${base}/v1/models`)).status, 401);
    const models = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${config.apiKeys[0].key}` } });
    assert.equal(models.status, 200);
    assert.deepEqual((await models.json()).data, []);
  } finally {
    for (const instance of [server, auth]) {
      if (instance) {
        instance.closeAllConnections();
        await new Promise((resolve) => instance.close(resolve));
      }
    }
    for (const name of names) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
    rmSync(home, { recursive: true, force: true });
  }
});
